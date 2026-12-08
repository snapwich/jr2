// The attach and the cut of a Harness in a Custodian (ADR-0051, ADR-0053, ADR-0075), on a
// filesystem that only the guest agent sees (the apart rig, ADR-0084): each Repo is cloned over the
// network from its own url, a cut's fetch is a plain `git fetch origin`, and `stale` comes from
// what `proxy` kept of the cache's word (`/_jr2/fetches`), by the count before the fetch and the
// results after it. A fake stands for `proxy` and the cache (`fake-proxy.ts`). Each process that
// the attach and the cut start is seen. git-lfs runs by its absolute path alone (ADR-0053): here the
// host's git-lfs stands for `/opt/jr2/bin/git-lfs`, and a fake `git-lfs` early on the Agents' PATH
// is never run.

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AttachFault, attacher } from "../src/attach.ts";
import { runIn, type ChildPolicy } from "../src/children.ts";
import { custodianCutPaths, cut, type CutAnswer, type CutPaths, type CutRequest } from "../src/cut.ts";
import { fetchesReaderOf } from "../src/proxy-reach.ts";
import { lfsHookText } from "../src/repo-network.ts";
import { guestStepIO } from "../src/step-io.ts";
import { apartChildren, type Apart } from "./support/children.ts";
import { fakeProxy, type FakeProxy } from "./support/fake-proxy.ts";

const GUEST = "/opt/jr2/bin/jr2-guest";

/** The host's git-lfs, which stands for jr2's static one at /opt/jr2/bin/git-lfs. */
const GIT_LFS = execFileSync("sh", ["-c", "command -v git-lfs"], { encoding: "utf8" }).trim();

/** A folder early on the Agents' PATH, with a fake `git-lfs` that leaves a mark when it runs. */
const shadow = mkdtempSync(join(tmpdir(), "jr2-egress-shadow-"));
const shadowMark = join(shadow, "ran");
mkdirSync(join(shadow, "bin"));
writeFileSync(join(shadow, "bin", "git-lfs"), `#!/bin/sh\necho "$@" >> '${shadowMark}'\nexit 97\n`);
chmodSync(join(shadow, "bin", "git-lfs"), 0o755);
/** The host's git, which stands for the image's git in a system folder. */
const HOST_GIT = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
/** A fake `git` in the same folder: it leaves a mark, then runs the real git, so an Agent's own
 * call still works. jr2's attach and cut, and the git calls of the git-lfs that they start, must
 * never run it (ADR-0037, ADR-0053). */
const shadowGitMark = join(shadow, "git-ran");
writeFileSync(
  join(shadow, "bin", "git"),
  // An Agent's own call (`inGuest`, marked) may run it: the PATH is the Agent's choice.
  `#!/bin/sh\n[ -n "$JR2_TEST_AGENT" ] || echo "$@" >> '${shadowGitMark}'\nexec '${HOST_GIT}' "$@"\n`,
);
chmodSync(join(shadow, "bin", "git"), 0o755);

let a: Apart;
let children: ChildPolicy;
let fake: FakeProxy;
let remotes: string;
let seed: string;
let bundle: string;
const seen: Array<{ argv: readonly string[]; env: Record<string, string> }> = [];

const hostGit = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

/** A Git LFS pointer of `data`, and its oid. */
function pointer(data: Buffer): { text: string; oid: string } {
  const oid = createHash("sha256").update(data).digest("hex");
  return { oid, text: `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${data.length}\n` };
}

/** A bare remote `name` in `remotes`, filled from the seed's branch `branch`. */
function remote(name: string): string {
  const bare = join(remotes, `${name}.git`);
  hostGit(remotes, "init", "-q", "--bare", "-b", "main", bare);
  hostGit(bare, "config", "uploadpack.allowFilter", "true");
  hostGit(bare, "config", "uploadpack.allowAnySHA1InWant", "true");
  hostGit(bare, "config", "http.receivepack", "false");
  return bare;
}

/** A process of an Agent: the Agents' env, marked so that the checks of jr2's own processes leave
 * it out. */
const inGuest = async (argv: string[], cwd = a.root): Promise<string> => {
  const r = await runIn(children, argv, { cwd, timeoutMs: 30_000, env: { ...children.env, JR2_TEST_AGENT: "1" } });
  assert.equal(r.code, 0, `${argv.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

before(async () => {
  remotes = mkdtempSync(join(tmpdir(), "jr2-egress-remotes-"));
  bundle = join(remotes, "bundle.crt");
  writeFileSync(bundle, "-----BEGIN CERTIFICATE-----\nnot a certificate of any use here\n-----END CERTIFICATE-----\n");
  // The Agents' PATH starts with the shadow folder, as an Agent's own `~/.local/bin` can.
  a = await apartChildren({
    env: { GIT_SSL_CAINFO: bundle, PATH: `${join(shadow, "bin")}:${process.env.PATH ?? "/usr/bin:/bin"}` },
  });
  children = a.children;
  const spawner = children.spawner as unknown as {
    spawn: (o: { argv: readonly string[]; env: Record<string, string> }, h: unknown) => unknown;
  };
  const spawn = spawner.spawn.bind(spawner);
  spawner.spawn = (o, h) => {
    seen.push({ argv: [...o.argv], env: { ...o.env } });
    return spawn(o, h);
  };

  seed = join(remotes, "seed");
  hostGit(remotes, "init", "-q", "-b", "main", seed);
  writeFileSync(join(seed, "a.txt"), "a\n");
  // A blob above 1 MiB: the filtered clone takes it only when a checkout needs it (ADR-0051).
  writeFileSync(join(seed, "big.bin"), Buffer.alloc(1_200_000, 7));
  hostGit(seed, "add", ".");
  hostGit(seed, "commit", "-qm", "one");
  hostGit(seed, "branch", "develop");
  writeFileSync(join(seed, "b.txt"), "b\n");
  hostGit(seed, "add", ".");
  hostGit(seed, "commit", "-qm", "two");
  remote("app");
  hostGit(seed, "push", "-q", join(remotes, "app.git"), "main", "develop");
  remote("late");
  hostGit(seed, "push", "-q", join(remotes, "late.git"), "main");

  // `media`: its base holds a Git LFS file whose object the cache gives; `broken`: one that it cannot.
  for (const [name, give] of [
    ["media", true],
    ["broken", false],
  ] as const) {
    const dir = join(remotes, `${name}-seed`);
    hostGit(remotes, "init", "-q", "-b", "main", dir);
    const data = Buffer.from(`the large file of ${name}\n`.repeat(50));
    const p = pointer(data);
    writeFileSync(join(dir, ".gitattributes"), "*.dat filter=lfs diff=lfs merge=lfs -text\n");
    writeFileSync(join(dir, "asset.dat"), p.text);
    hostGit(dir, "add", ".");
    hostGit(dir, "commit", "-qm", "lfs");
    remote(name);
    hostGit(dir, "push", "-q", join(remotes, `${name}.git`), "main");
    if (give) fakeLfs.set(p.oid, data);
  }

  fake = await fakeProxy(remotes, [
    { slot: "app", name: "app" },
    { slot: "late", name: "late" },
    { slot: "media", name: "media" },
    { slot: "broken", name: "broken" },
  ]);
  for (const [oid, data] of fakeLfs) fake.lfs.set(oid, data);
});

const fakeLfs = new Map<string, Buffer>();

after(async () => {
  await fake?.close();
  a?.close();
});

const attach = () =>
  attacher({
    children,
    paths: {
      workRoot: a.work,
      cloneUrl: (s) => fake.repoUrl(s.slot),
      gitLfs: GIT_LFS,
      fetches: fetchesReaderOf(fake.url),
    },
    log: () => {},
  });

const paths = (): CutPaths => ({
  ...custodianCutPaths(fetchesReaderOf(fake.url), a.work, GIT_LFS),
  staleWindowMs: 0,
});

const cutHere = (req: Omit<CutRequest, "id">, id = `cut-${Math.random()}`): Promise<CutAnswer> =>
  cut({ id, ...req }, paths(), guestStepIO(children));

test("the attach clones the Repo's own url over the network, filtered, and places default/ on the base", async () => {
  const slot = { slot: "app", url: "https://example.test/app.git", identity: "example.test/app", key: "k-app" };
  const res = await attach()({ slots: [slot] });
  const dflt = join(a.work, "app", "default");
  assert.deepEqual(res, { repos: { app: join(a.work, "app") }, bases: { app: "main" } });
  const git = (...args: string[]) => inGuest(["git", "-C", dflt, ...args]);
  assert.equal(await git("config", "remote.origin.url"), fake.repoUrl("app"), "origin is the Repo's url");
  assert.equal(await git("config", "remote.origin.promisor"), "true", "a filtered clone (ADR-0051)");
  assert.equal(await git("config", "remote.origin.partialclonefilter"), "blob:limit=1048576");
  assert.equal(await git("config", "gc.auto"), "0");
  assert.equal(await git("config", "http.sslCAInfo"), join(a.work, ".jr2", "bundle.crt"));
  assert.match(await inGuest(["cat", join(a.work, ".jr2", "bundle.crt")]), /not a certificate of any use here/);
  assert.equal(await git("branch", "--show-current"), "main");
  assert.equal(await inGuest(["cat", join(dflt, "b.txt")]), "b");
  assert.equal((await inGuest(["wc", "-c", join(dflt, "big.bin")])).split(" ")[0], "1200000", "the checkout got it");
  const r = await runIn(children, ["git", "-C", dflt, "config", "--get-all", "remote.origin.pushurl"], {
    cwd: "/",
    env: { ...children.env, JR2_TEST_AGENT: "1" },
  });
  assert.notEqual(r.code, 0, "no push url: a push from a seat gets proxy's 403 (ADR-0005)");
  assert.equal(await git("config", "lfs.url"), `${fake.repoUrl("app")}/info/lfs`, "git-lfs asks at origin's path");
  assert.equal(await git("config", "filter.lfs.process"), `${GIT_LFS} filter-process`, "git-lfs by its path");
  assert.equal(await git("config", "filter.lfs.clean"), `${GIT_LFS} clean -- %f`);
  assert.equal(await git("config", "filter.lfs.smudge"), `${GIT_LFS} smudge -- %f`);
  assert.equal(await git("config", "filter.lfs.required"), "true");
  for (const hook of ["post-checkout", "post-commit", "post-merge", "pre-push"] as const) {
    assert.equal(
      await inGuest(["cat", join(dflt, ".git", "hooks", hook)]),
      lfsHookText(hook, GIT_LFS).trim(),
      `the ${hook} hook calls git-lfs by its path`,
    );
  }

  const again = await attach()({ slots: [slot] });
  assert.deepEqual(again, res, "a second attach answers the same paths");
});

test("the guest agent sets the default ACL on the slot's folder, so a file made there under umask 077 is group-writable, with no program of the image (ADR-0005)", async () => {
  const lines: string[] = [];
  const slot = { slot: "app", url: "https://example.test/app.git", identity: "example.test/app", key: "k-app" };
  await attacher({
    children,
    paths: { workRoot: a.work, cloneUrl: (s) => fake.repoUrl(s.slot), gitLfs: GIT_LFS },
    log: (line) => lines.push(line),
  })({ slots: [slot] });
  assert.deepEqual(
    lines.filter((l) => /ACL|setfacl/.test(l)),
    [],
    "the file system of the test takes a POSIX ACL: no warning",
  );
  const mode = await inGuest([
    "sh",
    "-c",
    'umask 077 && : > "$1/acl-probe" && stat -c %a "$1/acl-probe" && rm -f -- "$1/acl-probe"',
    "sh",
    join(a.work, "app"),
  ]);
  assert.equal(mode, "664");
  assert.ok(!seen.some(({ argv }) => argv[0] === "setfacl"), "no setfacl of the image");
});

test("the attach gets the base's large files through the cache before the checkout, and a second attach asks for none", async () => {
  const req = {
    slots: [{ slot: "media", url: "https://example.test/media.git", identity: "example.test/media", key: "k-m" }],
  };
  const lfsFetches = () => seen.filter(({ argv }) => argv[0] === GIT_LFS && argv[1] === "fetch").length;
  const before = lfsFetches();
  const res = await attach()(req);
  assert.equal(res.bases.media, "main");
  const text = await inGuest(["cat", join(a.work, "media", "default", "asset.dat")]);
  assert.match(text, /^the large file of media/, "smudged, not the pointer");
  const asked = lfsFetches();
  assert.equal(asked, before + 1, "the first attach asks the cache one time");
  // The base is placed: the second attach finds it and asks for no large file.
  assert.deepEqual((await attach()(req)).bases, { media: "main" });
  assert.equal(lfsFetches(), asked, "the second attach asks for no large file");
});

test("an attach whose base names a large file that the cache cannot get fails, naming the file", async () => {
  await assert.rejects(
    attach()({
      slots: [{ slot: "broken", url: "https://example.test/broken.git", identity: "example.test/broken", key: "k-b" }],
    }),
    (err: unknown) =>
      err instanceof AttachFault &&
      err.slot === "broken" &&
      /asset\.dat/.test(err.message) &&
      /large file/.test(err.message),
  );
});

test("an attach whose clone the cache served stale goes on, and names the slot with the cache's word (ADR-0051, ADR-0053)", async () => {
  const slot = { slot: "late", url: "https://example.test/late.git", identity: "example.test/late", key: "k-l" };
  fake.mode = "stale";
  try {
    const res = await attach()({ slots: [slot] });
    assert.equal(res.bases.late, "main", "the attach went on, on the objects the cache holds");
    assert.match(res.stale?.late ?? "", /^jr2: remote fetch failed \(fatal: unable to access/);
    assert.match(res.stale?.late ?? "", /serving the cache as of 2026-12-05T09:30:00Z/);
    assert.equal(await inGuest(["cat", join(a.work, "late", "default", "b.txt")]), "b");
    // A second attach finds the clone: it fetches nothing, so it says nothing of freshness.
    const again = await attach()({ slots: [slot] });
    assert.equal(again.stale, undefined);
    // The cache gave no word on a clone: stale too, since nothing confirmed what it holds.
    await inGuest(["rm", "-rf", join(a.work, "late")]);
    fake.mode = "none";
    const none = await attach()({ slots: [slot] });
    assert.match(none.stale?.late ?? "", /the cache gave no word on this fetch/);
    // A fresh word: no stale.
    await inGuest(["rm", "-rf", join(a.work, "late")]);
    fake.mode = "fresh";
    const fresh = await attach()({ slots: [slot] });
    assert.equal(fresh.stale, undefined);
  } finally {
    fake.mode = "fresh";
  }
});

test("an attach of a url that the cache would refuse fails before any clone, naming the slot", async () => {
  await assert.rejects(
    attacher({ children, paths: { workRoot: a.work }, log: () => {} })({
      slots: [{ slot: "odd", url: "file:///etc", identity: "x/y", key: "k" }],
    }),
    (err: unknown) => err instanceof AttachFault && err.slot === "odd" && /no https form/.test(err.message),
  );
});

test("a cut fetches origin, and a fresh answer of the cache makes no stale", async () => {
  fake.mode = "fresh";
  hostGit(seed, "switch", "-qc", "feature");
  writeFileSync(join(seed, "f.txt"), "f\n");
  // A new blob above 1 MiB: the clone holds none of it, and the cut's own git folder cannot ask.
  writeFileSync(join(seed, "big2.bin"), Buffer.alloc(1_300_000, 9));
  hostGit(seed, "add", ".");
  hostGit(seed, "commit", "-qm", "feature");
  hostGit(seed, "push", "-q", join(remotes, "app.git"), "feature");
  const before = fake.requests.length;
  const r = await cutHere({ path: join(a.work, "app", "feat"), branch: "feature" });
  assert.equal(r.outcome, "ready", JSON.stringify(r));
  assert.equal(r.outcome === "ready" && r.found, "remote");
  assert.equal(r.outcome === "ready" && r.stale, undefined);
  const asked = fake.requests.slice(before);
  assert.ok(asked.includes("GET /_jr2/fetches"), "the cut read proxy's record");
  assert.ok(
    asked.some((q) => q.startsWith("POST /app.git/git-upload-pack")),
    "a plain fetch of origin",
  );
  assert.equal(await inGuest(["cat", join(a.work, "app", "feat", "f.txt")]), "f");
  assert.equal((await inGuest(["wc", "-c", join(a.work, "app", "feat", "big2.bin")])).split(" ")[0], "1300000");
});

test("a stale answer of the cache makes the cut stale, with git's words and the time of the last fetch", async () => {
  fake.mode = "stale";
  hostGit(seed, "switch", "-qc", "later", "main");
  writeFileSync(join(seed, "l.txt"), "l\n");
  hostGit(seed, "add", ".");
  hostGit(seed, "commit", "-qm", "later");
  hostGit(seed, "push", "-q", join(remotes, "app.git"), "later");
  const r = await cutHere({ path: join(a.work, "app", "later"), branch: "later" });
  assert.equal(r.outcome, "ready", JSON.stringify(r));
  assert.ok(r.outcome === "ready" && r.stale !== undefined, "stale");
  assert.match(r.outcome === "ready" ? r.stale! : "", /^jr2: remote fetch failed \(fatal: unable to access/);
  assert.match(r.outcome === "ready" ? r.stale! : "", /serving the cache as of 2026-12-05T09:30:00Z/);
  const none = await cutHere({ path: join(a.work, "app", "nothere"), branch: "nothere" });
  assert.equal(none.outcome, "refused", "a name that a stale fetch cannot confirm is new is refused (ADR-0075)");
});

test("a fetch of which the cache gave no word makes the cut stale", async () => {
  fake.mode = "none";
  const r = await cutHere({ path: join(a.work, "app", "dev"), branch: "develop" });
  assert.equal(r.outcome, "ready", JSON.stringify(r));
  assert.match(r.outcome === "ready" ? (r.stale ?? "") : "", /the cache gave no word on this fetch/);
  fake.mode = "fresh";
});

test("a cut whose record of fetches cannot be read at proxy is stale", async () => {
  hostGit(seed, "switch", "-qc", "other", "main");
  hostGit(seed, "push", "-q", join(remotes, "app.git"), "other");
  fake.fetchesBody = "not json";
  try {
    const r = await cutHere({ path: join(a.work, "app", "other"), branch: "other" });
    assert.equal(r.outcome, "ready", JSON.stringify(r));
    assert.match(r.outcome === "ready" ? (r.stale ?? "") : "", /cannot be read at proxy/);
  } finally {
    delete fake.fetchesBody;
  }
});

test("a cut whose first read of the record fails is stale, though older results are fresh (ADR-0053)", async () => {
  // The fetch makes no ask (the cache's word is "none"), and the read before it fails each time:
  // the fresh results of earlier cuts must not answer for it.
  hostGit(seed, "switch", "-qc", "third", "main");
  hostGit(seed, "push", "-q", join(remotes, "app.git"), "third");
  fake.mode = "none";
  fake.fetchesBodies = ["not json", undefined, "not json", undefined];
  try {
    const r = await cutHere({ path: join(a.work, "app", "third"), branch: "third" });
    assert.equal(r.outcome, "ready", JSON.stringify(r));
    assert.match(r.outcome === "ready" ? (r.stale ?? "") : "", /no count of asks before the fetch/);
  } finally {
    fake.mode = "fresh";
    delete fake.fetchesBodies;
  }
});

test("a cut gets its commit's large files by jr2's git-lfs through the cache, or is refused naming the file", async () => {
  const lfsSeed = join(remotes, "media-seed");
  const data = Buffer.from("a second large file\n".repeat(40));
  const p = pointer(data);
  hostGit(lfsSeed, "switch", "-qc", "art");
  writeFileSync(join(lfsSeed, "more.dat"), p.text);
  hostGit(lfsSeed, "add", ".");
  hostGit(lfsSeed, "commit", "-qm", "art");
  hostGit(lfsSeed, "push", "-q", join(remotes, "media.git"), "art");
  const missing = await cutHere({ path: join(a.work, "media", "art0"), branch: "art" });
  assert.equal(missing.outcome, "refused", JSON.stringify(missing));
  assert.match(missing.outcome === "refused" ? missing.reason : "", /more\.dat/);
  fake.lfs.set(p.oid, data);
  const r = await cutHere({ path: join(a.work, "media", "art"), branch: "art" });
  assert.equal(r.outcome, "ready", JSON.stringify(r));
  assert.equal(await inGuest(["cat", join(a.work, "media", "art", "more.dat")]), data.toString().trim());
});

test("a cut with no time left for the large files sends no ask, and says so", async () => {
  const lfsSeed = join(remotes, "media-seed");
  const data = Buffer.from("a third large file\n".repeat(40));
  const p = pointer(data);
  hostGit(lfsSeed, "switch", "-qc", "late-art");
  writeFileSync(join(lfsSeed, "late.dat"), p.text);
  hostGit(lfsSeed, "add", ".");
  hostGit(lfsSeed, "commit", "-qm", "late art");
  hostGit(lfsSeed, "push", "-q", join(remotes, "media.git"), "late-art");
  fake.lfs.set(p.oid, data);
  const r = await cutHere({ path: join(a.work, "media", "late"), branch: "late-art", timeoutMs: 1 });
  assert.equal(r.outcome, "refused", JSON.stringify(r));
  assert.match(r.outcome === "refused" ? r.reason : "", /left no time to ask the cache for the large file .*late\.dat/);
});

test("no process of the attach or the cut names a path under /opt/jr2 but the guest agent, and git-lfs runs by its path alone (ADR-0037, ADR-0053)", () => {
  assert.ok(seen.length > 20, "the spy saw the processes");
  const named = seen.flatMap(({ argv, env }) =>
    [...argv, ...Object.values(env)].filter((v) => v.includes("/opt/jr2") && v !== GUEST),
  );
  assert.deepEqual(named, []);
  const lfsRuns = seen.filter(({ argv }) => argv[0]!.endsWith("git-lfs"));
  assert.ok(lfsRuns.length > 0, "the attach and the cut asked git-lfs for the large files");
  assert.deepEqual(
    lfsRuns.filter(({ argv }) => argv[0] !== GIT_LFS).map(({ argv }) => argv[0]),
    [],
    "git-lfs is started by its absolute path",
  );
  assert.ok(
    seen.every(({ argv }) => !(argv[0] === "git" && argv.includes("lfs"))),
    "no `git lfs`, which finds git-lfs on the PATH",
  );
});

test("a fake git-lfs early on the Agents' PATH is not run by an attach, a cut or a checkout in them (ADR-0053)", async () => {
  // The tests above attached `media`, cut its branches with large files, and smudged each file.
  assert.ok(
    seen.some(({ argv }) => argv[0] === GIT_LFS),
    "the tests above ran git-lfs",
  );
  assert.equal(existsSync(shadowMark), false, "the fake git-lfs on the PATH ran");
  // Nor the fake git: jr2 starts the image's git by its absolute path, and each process of its
  // work, git-lfs too, has a PATH that jr2 fixes (ADR-0037).
  assert.equal(
    existsSync(shadowGitMark),
    false,
    `the fake git on the PATH ran: ${existsSync(shadowGitMark) ? readFileSync(shadowGitMark, "utf8").slice(0, 400) : ""}`,
  );
  const jr2s = seen.filter(({ env }) => env.JR2_TEST_AGENT === undefined);
  const gitRuns = jr2s.filter(({ argv }) => argv[0]!.endsWith("/git") || argv[0] === "git");
  assert.ok(gitRuns.length > 0);
  assert.deepEqual(
    gitRuns.filter(({ argv }) => argv[0] !== HOST_GIT).map(({ argv }) => argv[0]),
    [],
    "jr2 starts git by its absolute path",
  );
  assert.deepEqual(
    jr2s.filter(({ env }) => env.PATH?.includes(shadow)).map(({ argv }) => argv.slice(0, 3)),
    [],
    "no process of jr2's work has the Agents' PATH",
  );
  // And a git of an Agent in the clone that the attach wrote smudges by the same path.
  const dflt = join(a.work, "media", "default");
  await inGuest(["rm", "-f", join(dflt, "asset.dat")]);
  await inGuest(["git", "-C", dflt, "checkout", "--", "asset.dat"]);
  assert.match(await inGuest(["cat", join(dflt, "asset.dat")]), /^the large file of media/);
  assert.equal(existsSync(shadowMark), false, "the fake git-lfs on the PATH ran in an Agent's checkout");
});
