// The ask a pod makes when something inside it fetches (ADR-0053), both halves: the port that
// marks the Sandbox's pod template and waits on the Repo's report, and the route the Custodian
// reaches it through.
//
// What matters here is the TIMESTAMP discipline. The mark is a coalescer — however many fetches
// are in flight before one lands, the remote is fetched once — and the thing that makes a
// coalesced ask correct is that a fetch which STARTED before the ask does not satisfy it. So every
// verdict is `>= asked`.
//
// The other half is the stance ADR-0051 set and ADR-0053 keeps: freshness degrades, absence does
// not. A failed remote fetch and a budget that ran out are both `stale` with what the cache holds,
// answered 200, because the program falls through to the cache and warns. The one refusal is
// scope: a Sandbox may ask for the caches it mounts, and no others.
//
// Socket-free, like the neighbours: the fake API server (_fake-kube.ts) and the real watch for the
// port — the mark is a merge patch, the landing arrives as a watch event (ADR-0063) — and
// `app.request` for the route.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/http.ts";
import { kubeClient } from "../src/kube-client.ts";
import {
  fetchVerdict,
  kubeRepoFetches,
  UnmountedRepoError,
  type FetchAnswer,
  type KubeRepoFetchesOptions,
  type LfsAsk,
} from "../src/repo-fetch.ts";
import { repoIdentity } from "../src/repo-identity.ts";
import { RunHost } from "../src/run-host.ts";
import { watchSandboxes, type SandboxObject } from "../src/sandbox-watch.ts";
import { createAuthenticator, mintInstanceToken, sandboxToken } from "../src/tokens.ts";
import { fakeKube } from "./_fake-kube.ts";
import { playRepo } from "./_sandbox-play.ts";
import { mkStore, waitFor } from "./_fixtures.ts";

const APP = repoIdentity("git@github.com:acme/app.git");
const OTHER = repoIdentity("https://example.test/infra.git");

/** A fixed instant to ask at, the second it is raised to (the entry's own `asked`), and the two
 * stamps that straddle it. */
const ASKED = "2026-09-13T12:00:00.500Z";
const ASKED_AT = "2026-09-13T12:00:01Z";
const BEFORE = "2026-09-13T11:55:00Z";
const AFTER = "2026-09-13T12:00:07Z";

/** What the node's cache agent reports for one key on the pod's node (ADR-0053); `lfs.answered` is
 * the `at` of the mark it served for this pod. */
type Entry = {
  key: string;
  fetched?: string;
  attempted?: string;
  error?: string;
  lfs?: { answered: string; error?: string };
};

/** The pod's node. */
const NODE = "n1";

/** A Sandbox CR whose pod template mounts `mounts`, and its pod on {@link NODE}, recorded. */
function seedSandbox(
  api: ReturnType<typeof fakeKube>,
  name: string,
  mounts: string[],
  annotations?: Record<string, string>,
) {
  api.seed("sandboxes", {
    metadata: {
      name,
      uid: `cr-${name}`,
      labels: { "jr2.dev/run": "r" },
      annotations: { "jr2.dev/pod-uid": `uid-${name}`, ...annotations },
    },
    spec: {
      podTemplate: {
        metadata: { labels: { "sandbox.jr2.dev/name": name } },
        spec: { volumes: mounts.map((key) => ({ name: `repo-${key}`, hostPath: { path: `/view/${key}` } })) },
      },
    },
  } as never);
  api.seed("pods", {
    metadata: {
      name,
      uid: `uid-${name}`,
      labels: { "sandbox.jr2.dev/name": name },
      ownerReferences: [{ uid: `cr-${name}`, controller: true }],
    },
    spec: { nodeName: NODE },
    status: { phase: "Running", conditions: [{ type: "Ready", status: "True" }] },
  } as never);
}

/** The cache agent's report, one Repo status write per entry (`_sandbox-play.ts`). */
const report = (api: ReturnType<typeof fakeKube>, entries: Entry[], pod = "sb-1") => {
  for (const e of entries) {
    playRepo(
      api,
      {
        key: e.key,
        ...(e.fetched ? { fetched: e.fetched } : {}),
        ...(e.attempted ? { attempted: e.attempted } : {}),
        ...(e.error ? { error: e.error } : {}),
        ...(e.lfs ? { lfs: [{ asked: e.lfs.answered, ...(e.lfs.error ? { error: e.lfs.error } : {}) }] } : {}),
      },
      NODE,
      pod,
    );
  }
};

/**
 * A cluster holding Sandbox `sb-1`, whose pod mounts `mounts`, with `initial` as the cache's
 * standing report. Every report in `later` is written — one watch event each, in order — after the
 * port's mark lands, the way the cache agent answers an ask.
 */
function cluster(
  t: TestContext,
  mounts: string[],
  initial?: Entry[],
  later: Entry[][] = [],
  o: { annotations?: Record<string, string>; fetch?: (api: ReturnType<typeof fakeKube>) => typeof fetch } = {},
) {
  const api = fakeKube();
  seedSandbox(api, "sb-1", mounts, o.annotations);
  if (initial) report(api, initial);
  const client = kubeClient({
    baseUrl: "https://kube.test",
    fetch: o.fetch ? o.fetch(api) : api.fetch,
    token: async () => api.token,
  });
  const watch = watchSandboxes(client, { namespace: "inst", backoffMs: 5 });
  t.after(() => watch.stop());
  const publish = (entries: Entry[]) => report(api, entries);
  let queue = [...later];
  api.onWrite((plural) => {
    if (plural !== "sandboxes") return;
    const script = queue;
    queue = [];
    // After the patch has answered: the landing arrives as watch events, never in the answer.
    void (async () => {
      for (const entries of script) {
        await new Promise((r) => setTimeout(r, 2));
        publish(entries);
      }
    })();
  });
  /** Each mark the port wrote on the pod template: its annotations. */
  const marks = () =>
    api.calls
      .filter((c) => c.method === "PATCH" && c.target === "sandboxes/sb-1")
      .map((c) => c.body.spec.podTemplate.metadata.annotations as Record<string, string>);
  const port = (opts: Partial<KubeRepoFetchesOptions> = {}) =>
    kubeRepoFetches({ namespace: "inst", client, watch, now: () => new Date(ASKED), lfsMarkGapMs: 0, ...opts });
  return { api, port, publish, marks };
}

test("the ask marks the Sandbox's pod template per key, and the landing answers it", async (t) => {
  const c = cluster(t, [APP.key], undefined, [[], [{ key: APP.key, fetched: AFTER, attempted: AFTER }]]);
  assert.deepEqual(await c.port().fetch("sb-1", APP.identity), { fetched: AFTER });

  // The mark: one annotation of the pod template, named by the KEY (agent-sandbox copies it onto
  // the live pod, and the cache agent reads it there), valued with the instant of the ask — RFC3339
  // with milliseconds, because a second's truncation is a whole coalescing window. A merge patch,
  // so a later ask replaces an earlier one.
  assert.deepEqual(c.api.calls.find((x) => x.method === "PATCH")!.body, {
    spec: { podTemplate: { metadata: { annotations: { [`jr2.dev/asked-${APP.key}`]: ASKED } } } },
  });
  assert.equal(c.api.calls.find((x) => x.method === "PATCH")!.contentType, "application/merge-patch+json");
});

test("a landing already on the patched object answers at once, with no event to wait for", async (t) => {
  // The merge patch answers the object as it stands: a fetch that landed for an earlier ask in this
  // same second is already this ask's answer.
  const c = cluster(t, [APP.key], [{ key: APP.key, fetched: AFTER, attempted: AFTER }]);
  assert.deepEqual(await c.port({ budgetMs: 60_000 }).fetch("sb-1", APP.identity), { fetched: AFTER });
});

test("a fetch that landed BEFORE the ask does not answer it", async (t) => {
  // The whole reason the agent stamps `lastFetched` with the attempt's START: a fetch already in
  // flight when the ask arrived says nothing about the remote's now. The status may also simply be
  // the reconcile before the mark was seen — same shape, same answer: keep waiting.
  const c = cluster(t, [APP.key], undefined, [
    [{ key: APP.key, fetched: BEFORE, attempted: BEFORE }],
    [{ key: APP.key, fetched: BEFORE, attempted: BEFORE }],
    [{ key: APP.key, fetched: AFTER, attempted: AFTER }],
  ]);
  assert.deepEqual(await c.port().fetch("sb-1", APP.identity), { fetched: AFTER });
});

test("an entry judged before the watch saw this ask's mark settles nothing, though it landed after an older ask", () => {
  // The watch judges the CR in its cache when a Repo's or a pod's event comes, and those streams are
  // apart from the CR's: an event can come before the CR's event that holds this mark. The entry
  // then has the older ask (here a mark of 11:58:00.2, raised to the next second) and a landing
  // after it, from a fetch that began before this ask. That answers the older ask, not this one.
  const OLDER_AT = "2026-09-13T11:58:01Z";
  const BETWEEN = "2026-09-13T11:59:00Z";
  const judged = (entry: Record<string, string>): SandboxObject => ({
    metadata: { name: "sb-1" },
    status: { phase: "Ready", repos: [{ key: APP.key, ...entry }] },
  });
  assert.equal(
    fetchVerdict(judged({ asked: OLDER_AT, fetched: BETWEEN, attempted: BETWEEN }), APP.key, ASKED),
    undefined,
  );
  assert.equal(
    fetchVerdict(judged({ asked: OLDER_AT, attempted: BETWEEN, error: "fatal: no route to host" }), APP.key, ASKED),
    undefined,
    "an error of an attempt for the older ask is not this ask's verdict",
  );
  // The same landing, in an entry judged with this ask in hand, is still not a landing for it; a
  // later one is.
  assert.equal(
    fetchVerdict(judged({ asked: ASKED_AT, fetched: BETWEEN, attempted: BETWEEN }), APP.key, ASKED),
    undefined,
  );
  assert.deepEqual(fetchVerdict(judged({ asked: ASKED_AT, fetched: AFTER, attempted: AFTER }), APP.key, ASKED), {
    fetched: AFTER,
  });
});

test("a fetch begun in the ask's own second is not a landing", async (t) => {
  // The node stamps every attempt with its START, at the second — so the ask is raised to the NEXT
  // second, here and in the cache agent alike. A fetch that began at 12:00:00, half a second before
  // this ask, cannot hold what the ask is about; counting it would answer a `git fetch` with the
  // pushed commit still missing. The cost of rounding this way is one more fetch.
  const second = ASKED.replace(".500Z", "Z");
  const c = cluster(
    t,
    [APP.key],
    [{ key: APP.key, fetched: BEFORE, attempted: BEFORE }],
    [
      [{ key: APP.key, fetched: second, attempted: second }],
      [{ key: APP.key, fetched: ASKED_AT, attempted: ASKED_AT }],
    ],
  );
  assert.deepEqual(await c.port().fetch("sb-1", APP.identity), { fetched: ASKED_AT });
});

test("a failed remote fetch is STALE with git's own words, never an error", async (t) => {
  // ADR-0051's stance, kept: the program falls through to the objects the cache holds and writes
  // one warning line. So this is a 200 with a verdict, not a refusal — and `asOf` is whatever the
  // status says the cache holds, relayed as-is.
  const c = cluster(t, [APP.key], undefined, [
    [{ key: APP.key, attempted: AFTER, error: "fatal: Authentication failed" }],
  ]);
  assert.deepEqual(await c.port().fetch("sb-1", APP.identity), { stale: "fatal: Authentication failed", asOf: null });

  const older = cluster(t, [APP.key], undefined, [
    [{ key: APP.key, fetched: BEFORE, attempted: AFTER, error: "fatal: no route to host" }],
  ]);
  assert.deepEqual(await older.port().fetch("sb-1", APP.identity), { stale: "fatal: no route to host", asOf: BEFORE });
});

test("an attempt that predates the ask is not this ask's verdict", async (t) => {
  // A standing error from the last interval must not settle a fetch asked after it — the caller
  // would be told the remote is unreachable on the strength of a minutes-old attempt.
  const c = cluster(
    t,
    [APP.key],
    [{ key: APP.key, attempted: BEFORE, error: "fatal: Authentication failed" }],
    [[{ key: APP.key, fetched: AFTER, attempted: AFTER }]],
  );
  assert.deepEqual(await c.port().fetch("sb-1", APP.identity), { fetched: AFTER });
});

test("the wait ends with the budget, and answers the cache — the ask never fails a fetch", async (t) => {
  const c = cluster(t, [APP.key], [{ key: APP.key }]);
  assert.deepEqual(await c.port({ budgetMs: 5 }).fetch("sb-1", APP.identity), {
    stale: "timed out waiting for the node cache",
    asOf: null,
  });
});

test("a Sandbox deleted while its ask waits is a refusal, not an invented verdict", async (t) => {
  const c = cluster(t, [APP.key], [{ key: APP.key }]);
  const asked = c.port({ budgetMs: 60_000 }).fetch("sb-1", APP.identity);
  await waitFor(() => c.marks().length === 1);
  c.api.remove("sandboxes", "sb-1");
  await assert.rejects(asked, /is gone/);
});

test("a Repo the Sandbox does not mount is refused, and nothing is marked", async (t) => {
  // The Sandbox token's scope is the caches ITS pod mounts (ADR-0013/0053). Refused before the
  // mark, so an ask for someone else's Repo leaves no annotation behind on this CR.
  const c = cluster(t, [OTHER.key]);
  await assert.rejects(() => c.port().fetch("sb-1", APP.identity), UnmountedRepoError);
  assert.equal(c.marks().length, 0, "the refusal writes nothing");

  // The ask names the IDENTITY, and exactly: the url it was resolved from derives a different
  // string, so it derives a different key, and this Sandbox mounts no such Repo.
  const spelled = cluster(t, [APP.key]);
  await assert.rejects(() => spelled.port().fetch("sb-1", "git@github.com:acme/app.git"), /mounts no Repo/);
});

test("a Sandbox that is not there is refused, not waited on", async (t) => {
  const c = cluster(t, [APP.key]);
  await assert.rejects(() => c.port().fetch("sb-gone", APP.identity), UnmountedRepoError);
});

test("asks that raise the same bar share one mark and one wait", async (t) => {
  // The coalescer, one hop before the node's: the caller is inside an untrusted pod (ADR-0013),
  // and an Agent that loops on `git fetch` would otherwise cost this process one CR write and one
  // waiter per iteration — in the single process that serves every run in the instance. Two asks
  // that raise the same second cannot get different answers, so they get one answer.
  const c = cluster(t, [APP.key], [{ key: APP.key }]);
  const port = c.port({ budgetMs: 60_000 });

  const first = port.fetch("sb-1", APP.identity);
  await waitFor(() => c.marks().length === 1);
  const second = port.fetch("sb-1", APP.identity);
  c.publish([{ key: APP.key, fetched: AFTER, attempted: AFTER }]);

  assert.deepEqual(await first, { fetched: AFTER });
  assert.deepEqual(await second, { fetched: AFTER });
  assert.equal(c.marks().length, 1, "one ask, one mark");

  // And once it has answered, the seat is free: the next fetch is a new ask, with its own mark.
  assert.deepEqual(await port.fetch("sb-1", APP.identity), { fetched: AFTER });
  assert.equal(c.marks().length, 2);
});

test("an ask that raises a LATER bar waits on its own fetch", async (t) => {
  // Sharing is exact, not approximate: an ask a second later needs a fetch that began after IT,
  // which the wait already running cannot promise. So it marks the CR again and waits itself.
  let clock = ASKED;
  const later = "2026-09-13T12:00:02.000Z";
  const c = cluster(t, [APP.key], [{ key: APP.key }]);
  const port = c.port({ now: () => new Date(clock), budgetMs: 60_000 });

  const first = port.fetch("sb-1", APP.identity);
  await waitFor(() => c.marks().length === 1);
  clock = later;
  const second = port.fetch("sb-1", APP.identity);
  await waitFor(() => c.marks().length === 2);
  c.publish([{ key: APP.key, fetched: AFTER, attempted: AFTER }]);

  await Promise.all([first, second]);
  assert.deepEqual(c.marks()[1], { [`jr2.dev/asked-${APP.key}`]: later });
});

test("past the cap an ask is answered with the cache, and nothing is marked", async (t) => {
  // The flood's answer is the decision's own stance: freshness degrades, absence does not. The
  // interval keeps refreshing the cache, so what the caller loses is the round trip, not the
  // objects — and it is told, because the program warns on a stale answer.
  const c = cluster(t, [APP.key, OTHER.key], [{ key: APP.key }, { key: OTHER.key, fetched: BEFORE }]);
  const port = c.port({ maxInFlight: 1, budgetMs: 60_000 });

  const first = port.fetch("sb-1", APP.identity);
  await waitFor(() => c.marks().length === 1);
  assert.deepEqual(await port.fetch("sb-1", OTHER.identity), {
    stale: "the orchestrator is holding too many fetches at once",
    asOf: BEFORE,
  });
  assert.equal(c.marks().length, 1, "the refused ask marks nothing");
  c.publish([{ key: APP.key, fetched: AFTER, attempted: AFTER }]);
  assert.deepEqual(await first, { fetched: AFTER });
});

// --- the LFS ask (ADR-0053) -------------------------------------------------------------------
//
// The same port with an `lfs` part. Its mark is `jr2.dev/lfs-<key>`, never the fetch's, and its
// seat keeps the union of the open asks. The landing is `status.repos[key].lfs.answered` at or
// after the ask's `at`, carried by a watch event.

const OID = (n: number) => n.toString(16).padStart(64, "0");
const objs = (...ns: number[]): LfsAsk => ({ objects: ns.map((n) => ({ oid: OID(n), size: n })) });
const LFS_MARK = `jr2.dev/lfs-${APP.key}`;
type LfsMark = { at: string; base: string; objects: string[] };

/** Every LFS mark the port wrote, parsed, in order. */
const lfsMarks = (c: ReturnType<typeof cluster>): LfsMark[] =>
  c
    .marks()
    .map((b) => b[LFS_MARK])
    .filter((v): v is string => v !== undefined)
    .map((v) => JSON.parse(v) as LfsMark);

/** The cache agent's report once it served the mark `at`. */
const served = (at: string, error?: string): Entry[] => [
  { key: APP.key, lfs: { answered: at, ...(error ? { error } : {}) } },
];

test("an LFS ask marks jr2.dev/lfs-<key> with the objects, and the landing answers it", async (t) => {
  const c = cluster(t, [APP.key]);
  const asked = c.port({ lfsBudgetMs: 60_000 }).fetchLfs("sb-1", APP.identity, objs(1, 2));
  await waitFor(() => c.marks().length === 1);

  // One merge patch, one annotation: never the fetch's `asked-<key>`, so no git fetch.
  const [body] = c.marks();
  assert.deepEqual(Object.keys(body!), [LFS_MARK]);
  const [mark] = lfsMarks(c);
  // No base on the CR: the Binding names none, so the cache agent reads `.lfsconfig` at its HEAD.
  assert.deepEqual(mark, { at: ASKED, base: "", objects: [`${OID(1)} 1`, `${OID(2)} 2`] });

  // A landing for an EARLIER mark answers nothing.
  c.publish(served(BEFORE));
  await new Promise((r) => setTimeout(r, 10));
  c.publish(served(ASKED, "batch response: object not found"));
  assert.deepEqual(await asked, { lfs: { answered: ASKED, error: "batch response: object not found" } });
});

test("LFS asks open at the same time share one mark; a later ask with new objects marks the union again", async (t) => {
  const c = cluster(t, [APP.key]);
  const port = c.port({ lfsBudgetMs: 60_000 });

  const first = port.fetchLfs("sb-1", APP.identity, objs(1, 2));
  await waitFor(() => c.marks().length === 1);
  // Its objects are in the open mark: it joins the wait, and nothing is written.
  const joined = port.fetchLfs("sb-1", APP.identity, objs(2));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(c.marks().length, 1, "a held object writes nothing");

  // New objects: the union is marked again, with an `at` strictly later on the same clock.
  const later = port.fetchLfs("sb-1", APP.identity, objs(3));
  await waitFor(() => c.marks().length === 2);
  const [one, two] = lfsMarks(c);
  assert.ok(Date.parse(two!.at) > Date.parse(one!.at), "at increases strictly per seat");
  assert.deepEqual(two!.objects, [`${OID(1)} 1`, `${OID(2)} 2`, `${OID(3)} 3`]);

  // The first landing answers the asks of the first mark only; the second answers the rest.
  c.publish(served(one!.at));
  assert.deepEqual(await first, { lfs: { answered: one!.at } });
  assert.deepEqual(await joined, { lfs: { answered: one!.at } });
  c.publish(served(two!.at));
  assert.deepEqual(await later, { lfs: { answered: two!.at } });

  // The seat closed with its last ask; the next ask marks after every earlier `at`.
  const again = port.fetchLfs("sb-1", APP.identity, objs(1));
  await waitFor(() => c.marks().length === 3);
  const three = lfsMarks(c)[2]!;
  assert.ok(Date.parse(three.at) > Date.parse(two!.at));
  assert.deepEqual(three.objects, [`${OID(1)} 1`]);
  c.publish(served(three.at));
  assert.deepEqual(await again, { lfs: { answered: three.at } });
});

test("an LFS ask that would take the union past 256 objects waits until the open mark lands", async (t) => {
  const c = cluster(t, [APP.key]);
  const port = c.port({ lfsBudgetMs: 60_000 });
  const range = (from: number, n: number) => objs(...Array.from({ length: n }, (_, i) => from + i));

  const full = port.fetchLfs("sb-1", APP.identity, range(1, 200));
  await waitFor(() => c.marks().length === 1);
  const over = port.fetchLfs("sb-1", APP.identity, range(1000, 100));
  // A later ask that the open mark holds still joins, even behind a waiting ask.
  const held = port.fetchLfs("sb-1", APP.identity, range(1, 3));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(c.marks().length, 1, "the ask past the cap marks nothing while the mark is open");

  const one = lfsMarks(c)[0]!;
  c.publish(served(one.at));
  assert.deepEqual(await full, { lfs: { answered: one.at } });
  assert.deepEqual(await held, { lfs: { answered: one.at } });

  // The landing closed the union: the waiting ask marks its own objects alone.
  await waitFor(() => c.marks().length === 2);
  const two = lfsMarks(c)[1]!;
  assert.equal(two.objects.length, 100);
  assert.ok(Date.parse(two.at) > Date.parse(one.at));
  c.publish(served(two.at));
  assert.deepEqual(await over, { lfs: { answered: two.at } });
});

test("the mark names the Binding's base off the Sandbox CR, and a base that the pod sends changes nothing (ADR-0051)", async (t) => {
  // The base's .lfsconfig picks the LFS server, so the Orchestrator names it: an Agent that sends
  // another base cannot point the cache agent at an LFS server of its choice.
  const c = cluster(t, [APP.key], undefined, [], { annotations: { [`jr2.dev/base-${APP.key}`]: "release/2.x" } });
  const port = c.port({ lfsBudgetMs: 60_000 });
  const pods = { ...objs(1), base: "attacker" } as LfsAsk;
  const first = port.fetchLfs("sb-1", APP.identity, pods);
  await waitFor(() => c.marks().length === 1);
  // A second ask with yet another base joins the same mark: there is one base per Sandbox and key.
  const second = port.fetchLfs("sb-1", APP.identity, { ...objs(1), base: "" } as LfsAsk);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(c.marks().length, 1);
  const [mark] = lfsMarks(c);
  assert.equal(mark!.base, "release/2.x");
  c.publish(served(mark!.at));
  assert.deepEqual(await first, { lfs: { answered: mark!.at } });
  assert.deepEqual(await second, { lfs: { answered: mark!.at } });
});

test("a Binding base that the operator cannot parse is answered at once and marks nothing; its bytes count, not its characters", async (t) => {
  const base = `jr2.dev/base-${APP.key}`;
  // "é" is two bytes of UTF-8: 128 of them are 128 characters and 256 bytes.
  const over = cluster(t, [APP.key], undefined, [], { annotations: { [base]: "\u00e9".repeat(128) } });
  assert.deepEqual(await over.port().fetchLfs("sb-1", APP.identity, objs(1)), {
    lfs: { error: `the Binding's base ${JSON.stringify("\u00e9".repeat(128))} is longer than 255 bytes` },
  });
  assert.equal(over.marks().length, 0);
  // 127 of them and one ASCII letter are 255 bytes: the mark goes.
  const at = cluster(t, [APP.key], undefined, [], { annotations: { [base]: `${"\u00e9".repeat(127)}a` } });
  void at.port({ lfsBudgetMs: 50 }).fetchLfs("sb-1", APP.identity, objs(1));
  await waitFor(() => at.marks().length === 1);
  assert.equal(lfsMarks(at)[0]!.base, `${"\u00e9".repeat(127)}a`);
});

test("an LFS ask's wait ends with its budget, said in its answer", async (t) => {
  const c = cluster(t, [APP.key]);
  assert.deepEqual(await c.port({ lfsBudgetMs: 5 }).fetchLfs("sb-1", APP.identity, objs(1)), {
    lfs: { error: "timed out waiting for the node cache" },
  });
});

test("a Sandbox deleted while an LFS ask waits is a refusal; an unmounted Repo is refused and marks nothing", async (t) => {
  const c = cluster(t, [APP.key]);
  const asked = c.port({ lfsBudgetMs: 60_000 }).fetchLfs("sb-1", APP.identity, objs(1));
  await waitFor(() => c.marks().length === 1);
  c.api.remove("sandboxes", "sb-1");
  await assert.rejects(asked, /is gone/);

  const other = cluster(t, [OTHER.key]);
  await assert.rejects(() => other.port().fetchLfs("sb-1", APP.identity, objs(1)), UnmountedRepoError);
  assert.equal(other.marks().length, 0);
});

test("a fetch ask and an LFS ask on one key do not touch each other's mark or answer", async (t) => {
  const c = cluster(t, [APP.key], [{ key: APP.key }]);
  const port = c.port({ budgetMs: 60_000, lfsBudgetMs: 60_000 });
  const fetched = port.fetch("sb-1", APP.identity);
  const lfs = port.fetchLfs("sb-1", APP.identity, objs(1));
  await waitFor(() => c.marks().length === 2);
  const keys = c.marks().map((b) => Object.keys(b));
  assert.deepEqual(keys.sort(), [[`jr2.dev/asked-${APP.key}`], [LFS_MARK]]);

  // A git fetch landing answers the fetch alone; the LFS landing answers the LFS ask alone.
  const at = lfsMarks(c)[0]!.at;
  c.publish([{ key: APP.key, fetched: AFTER, attempted: AFTER }]);
  assert.deepEqual(await fetched, { fetched: AFTER });
  let settled = false;
  void lfs.then(() => (settled = true));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(settled, false);
  c.publish([{ key: APP.key, fetched: AFTER, attempted: AFTER, lfs: { answered: at } }]);
  assert.deepEqual(await lfs, { lfs: { answered: at } });
});

test("LFS lines have their own cap: a fetch is not stale while LFS asks wait", async (t) => {
  const c = cluster(t, [APP.key, OTHER.key], [{ key: OTHER.key, fetched: BEFORE }]);
  const port = c.port({ maxInFlight: 1, budgetMs: 60_000, lfsBudgetMs: 60_000 });
  const lfs = port.fetchLfs("sb-1", APP.identity, objs(1));
  await waitFor(() => c.marks().length === 1);
  const fetched = port.fetch("sb-1", OTHER.identity);
  await waitFor(() => c.marks().length === 2);
  c.publish([{ key: OTHER.key, fetched: AFTER, attempted: AFTER }]);
  assert.deepEqual(await fetched, { fetched: AFTER });
  c.publish(served(lfsMarks(c)[0]!.at));
  await lfs;
});

test("past the cap on LFS lines, an ask waits for a free line, then marks and is answered", async (t) => {
  // A cold cache and many Sandboxes: the ask of the Sandbox past the cap must not fail because
  // this process was busy (ADR-0053).
  const c = cluster(t, [APP.key]);
  seedSandbox(c.api, "sb-2", [APP.key]);
  const port = c.port({ maxLfsLines: 1, lfsBudgetMs: 60_000 });
  const marksOf = (sb: string) =>
    c.api.calls
      .filter((x) => x.method === "PATCH" && x.target === `sandboxes/${sb}`)
      .map((x) => JSON.parse(x.body.spec.podTemplate.metadata.annotations[LFS_MARK]!) as LfsMark);

  const first = port.fetchLfs("sb-1", APP.identity, objs(1));
  await waitFor(() => marksOf("sb-1").length === 1);
  const second = port.fetchLfs("sb-2", APP.identity, objs(2));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(marksOf("sb-2").length, 0, "the ask past the cap marks nothing while it waits");

  c.publish(served(marksOf("sb-1")[0]!.at));
  assert.deepEqual(await first, { lfs: { answered: marksOf("sb-1")[0]!.at } });
  await waitFor(() => marksOf("sb-2").length === 1);
  const mark = marksOf("sb-2")[0]!;
  assert.deepEqual(mark.objects, [`${OID(2)} 2`]);
  report(c.api, [{ key: APP.key, lfs: { answered: mark.at } }], "sb-2");
  assert.deepEqual(await second, { lfs: { answered: mark.at } });
});

test("an LFS ask that never got a line says so when its budget runs out", async (t) => {
  // A holds the one line from 0 ms, and B joins it at about 100 ms, so the line stays open until
  // about 1100 ms. C asks for another line after A's mark, and waits for it until its budget ends at
  // about 1000 ms. B must ask before A's budget ends: the budget is long, so that a slow computer
  // still does.
  const c = cluster(t, [APP.key, OTHER.key]);
  const port = c.port({ maxLfsLines: 1, lfsBudgetMs: 1_000 });
  const a = port.fetchLfs("sb-1", APP.identity, objs(1));
  await waitFor(() => c.marks().length === 1);
  const waiting = port.fetchLfs("sb-1", OTHER.identity, objs(1));
  await new Promise((r) => setTimeout(r, 100));
  const b = port.fetchLfs("sb-1", APP.identity, objs(1));
  assert.deepEqual(await waiting, { lfs: { error: "the orchestrator is holding too many LFS asks at once" } });
  assert.deepEqual(await a, { lfs: { error: "timed out waiting for the node cache" } });
  assert.deepEqual(await b, { lfs: { error: "timed out waiting for the node cache" } });
});

test("marks of one line go out at most once in the gap: asks in it share the next mark", async (t) => {
  const c = cluster(t, [APP.key]);
  // The gap's clock is the test's: the gap ends when the test moves the clock past it, and never
  // because the host was slow (ADR-0053).
  let clock = 0;
  const due: Array<{ at: number; fn: () => void; live: boolean }> = [];
  const lfsGapTimer = {
    now: () => clock,
    after: (ms: number, fn: () => void) => {
      const entry = { at: clock + ms, fn, live: true };
      due.push(entry);
      return { cancel: () => void (entry.live = false) };
    },
  };
  const advance = (ms: number) => {
    clock += ms;
    for (const entry of due.splice(0)) {
      if (!entry.live) continue;
      if (entry.at <= clock) entry.fn();
      else due.push(entry);
    }
  };
  const port = c.port({ lfsBudgetMs: 60_000, lfsMarkGapMs: 50, lfsGapTimer });
  const first = port.fetchLfs("sb-1", APP.identity, objs(1));
  await waitFor(() => c.marks().length === 1);
  advance(10);
  const two = port.fetchLfs("sb-1", APP.identity, objs(2));
  const three = port.fetchLfs("sb-1", APP.identity, objs(3));
  // An ask whose objects only the next mark holds joins it, and writes nothing.
  const joined = port.fetchLfs("sb-1", APP.identity, objs(2));
  await new Promise((r) => setTimeout(r, 10));
  advance(39);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(c.marks().length, 1, "no mark inside the gap");
  assert.equal(due.filter((e) => e.live).length, 1, "one next mark waits for the gap");
  advance(1);
  await waitFor(() => c.marks().length === 2);
  const [one, next] = lfsMarks(c);
  assert.deepEqual(next!.objects, [`${OID(1)} 1`, `${OID(2)} 2`, `${OID(3)} 3`]);
  c.publish(served(one!.at));
  assert.deepEqual(await first, { lfs: { answered: one!.at } });
  c.publish(served(next!.at));
  for (const p of [two, three, joined]) assert.deepEqual(await p, { lfs: { answered: next!.at } });
  assert.equal(c.marks().length, 2);
});

test("a refused re-mark fails its own asks only: an earlier mark on the CR can still land, and the next mark holds its objects", async (t) => {
  const c = cluster(t, [APP.key]);
  const port = c.port({ lfsBudgetMs: 60_000 });
  const first = port.fetchLfs("sb-1", APP.identity, objs(1));
  await waitFor(() => c.marks().length === 1);
  let refusing = true;
  c.api.refuse((call) =>
    refusing && call.method === "PATCH"
      ? new Response(JSON.stringify({ message: "no", reason: "Invalid" }), { status: 422 })
      : undefined,
  );
  // A 422 does not pass: the ask is told at once.
  await assert.rejects(port.fetchLfs("sb-1", APP.identity, objs(2)), /422/);
  refusing = false;
  // The first mark is still the one on the CR. The next mark replaces it, so it must hold the first
  // ask's object too: its landing answers both.
  const third = port.fetchLfs("sb-1", APP.identity, objs(3));
  // The fake API server lists each call, the refused one too.
  await waitFor(() => lfsMarks(c).length === 3);
  const [one, , two] = lfsMarks(c);
  assert.deepEqual(two!.objects, [`${OID(1)} 1`, `${OID(3)} 3`]);
  assert.ok(Date.parse(two!.at) > Date.parse(one!.at));
  c.publish(served(two!.at));
  assert.deepEqual(await first, { lfs: { answered: two!.at } });
  assert.deepEqual(await third, { lfs: { answered: two!.at } });
});

test("a mark that the API server refuses for a time (a 5xx) is sent again inside the ask's budget", async (t) => {
  const c = cluster(t, [APP.key]);
  let refusals = 2;
  c.api.refuse((call) =>
    call.method === "PATCH" && refusals-- > 0
      ? new Response(JSON.stringify({ message: "etcdserver: request timed out" }), { status: 503 })
      : undefined,
  );
  const asked = c.port({ lfsBudgetMs: 60_000, markRetryMs: 1 }).fetchLfs("sb-1", APP.identity, objs(1));
  await waitFor(() => lfsMarks(c).length === 3);
  const mark = lfsMarks(c)[2]!;
  assert.deepEqual(lfsMarks(c), [mark, mark, mark], "the same mark, sent again");
  c.publish(served(mark.at));
  assert.deepEqual(await asked, { lfs: { answered: mark.at } });
});

test("the marks of one Sandbox and key go out in order across lines: a closed line's mark never lands over a later one", async (t) => {
  // The first PATCH hangs until released. Its ask runs out of budget, so its line closes; a new
  // line's mark must wait for the hung one, or the hung one would replace it on the CR.
  let release!: () => void;
  const hung = new Promise<void>((r) => (release = r));
  let first = true;
  const order: string[] = [];
  const c = cluster(t, [APP.key], undefined, [], {
    fetch: (api) => async (input, init) => {
      if (init?.method === "PATCH") {
        const at = (
          JSON.parse(JSON.parse(String(init.body)).spec.podTemplate.metadata.annotations[LFS_MARK]) as LfsMark
        ).at;
        if (first) {
          first = false;
          await hung;
        }
        order.push(at);
      }
      return api.fetch(input, init);
    },
  });
  let now = Date.parse(ASKED);
  const port = c.port({ lfsBudgetMs: 30, now: () => new Date(now) });
  assert.deepEqual(await port.fetchLfs("sb-1", APP.identity, objs(1)), {
    lfs: { error: "timed out waiting for the node cache" },
  });
  now += 1_000;
  const second = port.fetchLfs("sb-1", APP.identity, objs(2));
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(order, [], "the new line's mark waits for the hung one");
  release();
  await waitFor(() => order.length === 2);
  assert.ok(Date.parse(order[0]!) < Date.parse(order[1]!), "the later mark goes last");
  await second;
});

test("a Sandbox past its own cap on open LFS asks is refused at once", async (t) => {
  const c = cluster(t, [APP.key]);
  const port = c.port({ lfsBudgetMs: 60_000 });
  const open = Array.from({ length: 256 }, () => port.fetchLfs("sb-1", APP.identity, objs(1)));
  await waitFor(() => c.marks().length === 1);
  assert.deepEqual(await port.fetchLfs("sb-1", APP.identity, objs(1)), {
    lfs: { error: 'Sandbox "sb-1" holds 256 LFS asks open at once' },
  });
  c.publish(served(lfsMarks(c)[0]!.at));
  await Promise.all(open);
});

// --- the route (`POST /sandboxes/:name/fetch`) ------------------------------------------------

const KEY = Buffer.alloc(32, 7);
const INSTANCE_TOKEN = mintInstanceToken();

async function mkApp(fetchRepo?: (sandbox: string, identity: string) => Promise<FetchAnswer>) {
  const host = new RunHost({ store: await mkStore() });
  const auth = createAuthenticator({ instanceToken: INSTANCE_TOKEN, signingKey: KEY });
  return createApp(host, auth, fetchRepo ? { fetchRepo } : {});
}

const ask = (identity: string, token?: string): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify({ identity }),
});

test("a Sandbox token asks for its OWN pod, and for no other", async () => {
  const asked: Array<[string, string]> = [];
  const app = await mkApp(async (sandbox, identity) => {
    asked.push([sandbox, identity]);
    return { fetched: AFTER };
  });
  const token = sandboxToken(KEY, "ws-1");

  const mine = await app.request("/sandboxes/ws-1/fetch", ask(APP.identity, token));
  assert.equal(mine.status, 200);
  assert.deepEqual(await mine.json(), { fetched: AFTER });
  assert.deepEqual(asked, [["ws-1", APP.identity]]);

  // The check that keeps one feature's Sandbox from spending the cluster's credential on another's.
  const theirs = await app.request("/sandboxes/ws-2/fetch", ask(APP.identity, token));
  assert.equal(theirs.status, 403);
  assert.equal(asked.length, 1, "and nothing was asked");

  // No token drives nothing here either — knowing a Sandbox's name is not holding its token.
  assert.equal((await app.request("/sandboxes/ws-1/fetch", ask(APP.identity))).status, 401);
  assert.equal((await app.request("/sandboxes/ws-1/fetch", ask(APP.identity, "ws-1"))).status, 401);

  // The Instance token may, on the same grounds it may deliver to any agent surface: it is the
  // operator, and it is never inside a pod (ADR-0013).
  assert.equal((await app.request("/sandboxes/ws-1/fetch", ask(APP.identity, INSTANCE_TOKEN))).status, 200);
});

test("the verdict is relayed unchanged — stale is a 200, because the program serves the cache", async () => {
  const app = await mkApp(async () => ({ stale: "fatal: Authentication failed", asOf: BEFORE }));
  const res = await app.request("/sandboxes/ws-1/fetch", ask(APP.identity, sandboxToken(KEY, "ws-1")));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { stale: "fatal: Authentication failed", asOf: BEFORE });
});

test("a Repo this Sandbox does not mount is a 404 naming the identity; a body with no identity is a 400", async () => {
  const app = await mkApp(async (sandbox, identity) => {
    throw new UnmountedRepoError(`Sandbox "${sandbox}" mounts no Repo for "${identity}"`);
  });
  const token = sandboxToken(KEY, "ws-1");

  const missing = await app.request("/sandboxes/ws-1/fetch", ask(OTHER.identity, token));
  assert.equal(missing.status, 404);
  assert.match(((await missing.json()) as { error: string }).error, /mounts no Repo for "example\.test\/infra"/);

  const empty = await app.request("/sandboxes/ws-1/fetch", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: "{}",
  });
  assert.equal(empty.status, 400);
});

test("an instance with no data plane has no cache to ask", async () => {
  // Nothing composes a Sandbox, so nothing holds a Repo cache — and the answer says which, rather
  // than hanging on a cluster the process is not in.
  const app = await mkApp();
  const res = await app.request("/sandboxes/ws-1/fetch", ask(APP.identity, sandboxToken(KEY, "ws-1")));
  assert.equal(res.status, 404);
  assert.match(((await res.json()) as { error: string }).error, /no Workspace/);
});
