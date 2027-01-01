// An Effect's Open parts (ADR-0054): a packaged Machine leaves an http url, or a
// command's argv, `open`; the composer binds it once with `customize(machine, { effects })`, through
// `workspace()` and `pool()` as `agents` goes; `jr2 up`'s walk sees the bound part as one the author
// wrote — the placement, the secrets, the Effector's fence — and reports the part nothing bound.
//
// The claims, in order: an Open part is carried and reported, never guessed; binding builds the
// Effect again, whole, so every check its constructor runs holds for a bound one; the other parts of
// an Open Effect are checked at build; a bound argv's slot the invoke does not supply faults at run;
// the original is untouched; only an Open part is bound, to a value, once; the wrappers are transparent; the walk
// reads the bound host, the secrets its url names and the argv; the load walk's pick-param check
// runs again on a bound argv; and a run of an Effect nobody bound faults before anything is sent.

import { test } from "node:test";
import assert from "node:assert/strict";
import { assign, fromPromise } from "xstate";
import { z } from "zod";
import { defineEvent } from "../../src/turns/define-event.ts";
import { customize } from "../../src/authoring/customize.ts";
import { arg, isEffect, type CommandOutput, type EffectLogic } from "../../src/effects/effect.ts";
import { commandWith } from "../../src/effects/command-effect.ts";
import { createEffectorClient } from "../../src/effects/effector-wire.ts";
import { httpWith } from "../../src/effects/http-effect.ts";
import { bearer, file, secret, text } from "../../src/effects/http-parts.ts";
import { binderOf } from "../../src/effects/open-effect.ts";
import { open, partsOf, workspacePodsOf, customizeLine } from "../../src/authoring/parts.ts";
import { pool, source } from "../../src/authoring/pool.ts";
import { fromPick } from "../../src/turns/pick.ts";
import { RunHost } from "../../src/runs/run-host.ts";
import type { SnapshotStore } from "../../src/runs/snapshot-store.ts";
import { secretPlacementsOf } from "../../src/assembly/secret-placement.ts";
import { httpFileWith } from "../../src/effects/sandbox-effect.ts";
import { jr2Setup } from "../../src/authoring/setup.ts";
import { inputSchemaOf, loadWarningsOf, seatsOf, vocabularyOf } from "../../src/turns/vocabulary.ts";
import { fingerprintOf } from "../../src/runs/fingerprint.ts";
import { machineBodies, serializeMachine } from "../../src/runs/machine-doc.ts";
import { workspace } from "../../src/authoring/workspace.ts";
import { dispatch } from "../../src/effects/dispatch-effect.ts";
import { FakeEffector } from "../_effector.ts";
import { fakeWorkspace, FakeHarnessExec } from "../_effects.ts";
import { coderDefinition, mkStore, MockFlueClient, waitFor } from "../_fixtures.ts";
import { agentActorWith } from "../../src/turns/actor.ts";

const fake = new FakeEffector();
const ports = () => createEffectorClient({ transport: fake.transport });
const execs = new FakeHarnessExec();

/** The http Effect a package ships: the host is the Instance's, so the url is Open. */
const comment = () =>
  httpWith(ports, {
    method: "POST",
    url: open,
    auth: bearer(secret("tracker-token")),
    input: z.object({ key: z.string(), body: z.string() }),
    request: ({ key, body }) => ({ path: [key, "comment"], json: { body } }),
  });

/** A package's Machine: one Open http Effect, one Open command, one fixed command. */
function notifier() {
  return jr2Setup({
    events: [],
    actors: {
      comment: comment(),
      deploy: commandWith(execs.factory, open),
      lint: commandWith(execs.factory, ["pnpm", "lint"]),
    },
  }).createMachine({ id: "notifier", initial: "idle", states: { idle: {} } });
}

const slotAt = (machine: unknown, slot: string): unknown =>
  (machine as { implementations: { actors: Record<string, unknown> } }).implementations.actors[slot];

const repos = { app: "https://example.test/app.git" };

test("an Open url or argv is carried with the sentinel, and the walk reports it — no target, no argv guessed", () => {
  const parts = partsOf([notifier()]);
  assert.deepEqual(parts.openEffects, [
    { slot: "comment", path: [], parts: ["url"] },
    { slot: "deploy", path: [], parts: ["argv"] },
  ]);
  const byName = Object.fromEntries(parts.effects.map((e) => [e.name, e]));
  // Placement is the kind's, so it is known before the part is bound; the secrets its auth names too.
  assert.deepEqual(byName.comment, {
    name: "comment",
    path: [],
    route: [],
    kind: "http",
    placement: "instance",
    method: "POST",
    open: ["url"],
    secrets: ["tracker-token"],
    idempotent: false,
    timeoutMs: 30_000,
  });
  assert.equal(byName.deploy?.kind, "command");
  assert.deepEqual((byName.deploy as { argv: string[] }).argv, ["<open>"]);
  assert.deepEqual((byName.deploy as { open?: string[] }).open, ["argv"]);
  assert.equal(byName.lint && "open" in byName.lint, false, "a part the author fixed is not reported");
});

test("a url's secret is no Open part: secret(open) in a url is refused at build, and a per-team secret rides an Open url", () => {
  // ADR-0054: secret(open) is taken by the auth, a header and a command's env (open-secret.test.ts),
  // never by a url: a url that carries a secret is left Open whole.
  assert.throws(
    () => httpWith(ports, { method: "POST", url: text`https://hooks.example.com/services/${secret(open)}` }),
    /secret\(open\) in a url: a url's secret is not an Open part — leave the whole url Open \(`url: open`\).*ADR-0054/,
  );
  // A url that carries its secret in its path is left Open whole: two bindings of one Machine, two
  // teams' secrets, each placed for its own copy.
  const forTeam = (name: string) =>
    customize(notifier(), {
      effects: {
        comment: { url: text`https://hooks.example.com/services/${secret(name)}` },
        deploy: { argv: ["make"] },
      },
    });
  const secretsOf = (m: unknown) =>
    (partsOf([m as never]).effects.find((e) => e.name === "comment") as { secrets: string[] }).secrets;
  assert.deepEqual(secretsOf(forTeam("hook-team-a")), ["hook-team-a", "tracker-token"]);
  assert.deepEqual(secretsOf(forTeam("hook-team-b")), ["hook-team-b", "tracker-token"]);
  // A `secret` key binds an Open secret, and this Effect names none: its Open part is its url.
  assert.throws(
    () => customize(notifier(), { effects: { comment: { secret: "hook-team-a" } as never } }),
    /leaves its url Open — bind it with/,
  );
});

test("binding builds the Effect again, whole: the bound host, its secrets, the bound argv — and the original is untouched", () => {
  const stock = notifier();
  const bound = customize(stock, {
    effects: {
      comment: { url: text`https://tracker.example.com/api/${secret("tracker-path")}/issue` },
      deploy: { argv: ["make", "deploy", arg("env")] },
    },
  });
  const byName = Object.fromEntries(partsOf([bound]).effects.map((e) => [e.name, e]));
  assert.deepEqual((byName.comment as { target?: unknown }).target, {
    scheme: "https",
    host: "tracker.example.com",
    port: 443,
  });
  // The secret the bound url names is a secret the Effect names: it joins the auth's.
  assert.deepEqual((byName.comment as { secrets: string[] }).secrets, ["tracker-path", "tracker-token"]);
  assert.deepEqual((byName.deploy as { argv: string[] }).argv, ["make", "deploy", "<env>"]);
  assert.deepEqual(partsOf([bound]).openEffects, []);
  // The fixed command keeps its very logic object: nothing is rebuilt that was not named.
  assert.equal(slotAt(bound, "lint"), slotAt(stock, "lint"));
  // The original still carries both Open parts: two customizations of one import are two Machines.
  assert.equal(partsOf([stock]).openEffects.length, 2);
  assert.equal(binderOf(slotAt(bound, "comment")), undefined, "a bound Effect has no binder: it is bound once");
});

test("a bound url meets every check a written one meets: a literal host, no secret in its query", () => {
  assert.throws(
    () => customize(notifier(), { effects: { comment: { url: text`https://${secret("host")}/api` } } }),
    /scheme and host are literal/,
  );
  assert.throws(
    () => customize(notifier(), { effects: { comment: { url: text`https://t.example.com/x?k=${secret("k")}` } } }),
    /query or fragment/,
  );
  assert.throws(() => customize(notifier(), { effects: { deploy: { argv: [] } } }), /argv is a non-empty list/);
});

test("an Open Effect's other parts are checked when it is built, as a written one's are: the method, a header, the secrets, idempotent", () => {
  // ADR-0054: everything else the definition says stays the package's and is checked at build. The
  // Open form must refuse each with the very message the written form gives — not later, at bind.
  const url = "https://t.example.com/api";
  const cases: Array<[string, (part: unknown) => unknown]> = [
    ["an http method", (u) => httpWith(ports, { method: "BOGUS" as never, url: u as never })],
    [
      "an http header that routes the request",
      (u) => httpWith(ports, { method: "GET", url: u as never, headers: { host: "x" } }),
    ],
    [
      "a file-body http header that frames the request",
      (u) =>
        httpFileWith(ports, {
          method: "PUT",
          url: u as never,
          headers: { "content-length": "1" },
          body: file("out/report.pdf"),
        }),
    ],
    [
      "a command env name the Effector owns",
      (a) => commandWith(execs.factory, a as never, { secrets: { PATH: secret("path-secret") } }),
    ],
    ["a command `idempotent` in the Sandbox", (a) => commandWith(execs.factory, a as never, { idempotent: true })],
  ];
  for (const [what, build] of cases) {
    const written = what.startsWith("a command") ? ["make", "deploy"] : url;
    const message = (part: unknown): string => {
      try {
        build(part);
      } catch (err) {
        return (err as Error).message;
      }
      return "ACCEPTED";
    };
    const refused = message(written);
    assert.notEqual(refused, "ACCEPTED", `${what}: the written form is refused`);
    assert.equal(message(open), refused, `${what}: the Open form is refused at build, with the same message`);
  }
});

test("a bound argv's slot the invoke does not supply is no refusal at customize(): the run faults when the Effect starts, nothing run", async () => {
  // ADR-0054/0067: an Open argv's input is one string per key, so the compiler checks no slot of the
  // argv a composer binds, and neither does customize(). The Effect's fault is the one fence.
  const ran = execs.starts.length;
  const machine = jr2Setup({
    types: {} as { context: { fault?: string } },
    events: [],
    actors: { ws: fakeWorkspace(), deploy: commandWith(execs.factory, open) },
  }).createMachine({
    id: "unsupplied",
    context: {},
    invoke: { src: "ws" },
    initial: "calling",
    states: {
      calling: {
        invoke: {
          src: "deploy",
          input: { env: "prod", worktree: "/work/app/run-1" },
          onDone: "done",
          onError: { target: "faulted", actions: assign({ fault: ({ event }) => (event.error as Error).message }) },
        },
      },
      done: {},
      faulted: {},
    },
  });
  const bound = customize(machine, { effects: { deploy: { argv: ["make", arg("env"), arg("target")] } } });
  assert.deepEqual(loadWarningsOf(bound), loadWarningsOf(machine), "customize() adds no finding for it");
  const host = new RunHost({ store: await mkStore() });
  host.register({ name: "unsupplied", machine: bound, provide: () => ({}) });
  const { runId } = await host.start("unsupplied");
  await waitFor(() => host.status(runId)?.value === "faulted");
  assert.match(
    (host.status(runId)?.context as { fault: string }).fault,
    /command "deploy": argv slot <target> has no string value in its input/,
  );
  assert.equal(execs.starts.length, ran, "nothing reached the Harness exec");
  await host.stop(runId);
});

test("only an Open part is bound, to a value, once — a fixed part, a wrong key, `open` again and a mapper are refused", () => {
  const loose = customize as (m: unknown, p: unknown) => unknown;
  assert.throws(
    () => loose(notifier(), { effects: { lint: { argv: ["pnpm", "test"] } } }),
    /"lint" of machine "notifier" leaves nothing Open — its parts are fixed in its definition/,
  );
  assert.throws(
    () => loose(notifier(), { effects: { comment: { argv: ["x"] } } }),
    /leaves its url Open — bind it with \{ url: "https:\/\/<host>\/<path>" \}/,
  );
  assert.throws(
    () => loose(notifier(), { effects: { comment: { url: () => "https://per-run.example.com" } } }),
    /bound once, to a value — not a function of the run/,
  );
  assert.throws(() => loose(notifier(), { effects: { comment: { url: open } } }), /not `open` again/);
  assert.throws(
    () => loose(notifier(), { effects: { nope: { url: "https://x.example.com" } } }),
    /no Effect slot "nope"/,
  );
  // Bound once: a second customize of the bound Machine finds nothing Open there.
  const once = customize(notifier(), { effects: { comment: { url: "https://a.example.com" } } });
  assert.throws(() => loose(once, { effects: { comment: { url: "https://b.example.com" } } }), /leaves nothing Open/);
});

test("workspace() and pool() are transparent: an Effect in the body is bound without naming `body` or `worker`", () => {
  const body = jr2Setup({
    events: [],
    actors: { deploy: commandWith(execs.factory, open, {}), comment: comment() },
  }).createMachine({ on: { "workspace.lost": {} }, id: "body", initial: "idle", states: { idle: {} } });
  const wrapped = workspace(body, { repos });
  const wake = defineEvent({ name: "work_ready", input: z.object({}) });
  const pooled = pool(wrapped, {
    source: source<{ id: string }>({
      next: fromPromise(async (): Promise<{ item: { id: string } | null; open: number }> => ({ item: null, open: 0 })),
      wake,
    }),
    itemId: (i) => i.id,
  });

  for (const machine of [wrapped, pooled]) {
    assert.deepEqual(
      partsOf([machine]).openEffects.map((o) => [o.slot, o.path, o.parts]),
      [
        ["deploy", [], ["argv"]],
        ["comment", [], ["url"]],
      ],
      "the route omits the wrappers, as customize() omits them",
    );
    const bound = customize(machine, {
      effects: { deploy: { argv: ["./release.sh"] }, comment: { url: "https://t.example.com/api" } },
    });
    const carried = partsOf([bound]);
    assert.deepEqual(carried.openEffects, []);
    assert.deepEqual(
      carried.effects.map((e) => (e.kind === "command" ? e.argv : e.kind === "http" ? e.target?.host : undefined)),
      [["./release.sh"], "t.example.com"],
    );
  }
});

test("a composed Machine's Open part is reported on its route, and the fix line nests through actors", () => {
  const top = jr2Setup({ events: [], actors: { tell: notifier() } }).createMachine({
    id: "top",
    initial: "idle",
    states: { idle: { invoke: { src: "tell" } } },
  });
  const open1 = partsOf([top]).openEffects;
  assert.deepEqual(open1, [
    { slot: "comment", path: ["tell"], parts: ["url"] },
    { slot: "deploy", path: ["tell"], parts: ["argv"] },
  ]);
  assert.equal(
    customizeLine("<import>", ["tell"], "comment", "url"),
    'customize(<import>, { actors: { tell: { effects: { comment: { url: "https://<host>/<path>" } } } } })',
  );
  assert.equal(
    customizeLine("<import>", [], "deploy", "argv"),
    'customize(<import>, { effects: { deploy: { argv: ["<program>", "<arg>"] } } })',
  );
  const bound = customize(top, {
    actors: { tell: { effects: { comment: { url: "https://t.example.com" }, deploy: { argv: ["true"] } } } },
  });
  assert.deepEqual(partsOf([bound]).openEffects, []);
});

test("jr2 up places what a bound part names: the Instance Effector's fence is the bound host, and a credentialed command's Workspace keeps its Workspace's Effector", () => {
  const body = jr2Setup({
    events: [],
    actors: {
      comment: comment(),
      release: commandWith(execs.factory, open, { secrets: { TOKEN: secret("release-token") } }),
    },
  }).createMachine({ on: { "workspace.lost": {} }, id: "body", initial: "idle", states: { idle: {} } });
  const bound = customize(workspace(body, { repos }), {
    effects: {
      comment: { url: "https://tracker.example.com:8443/api" },
      release: { argv: ["./release.sh", "--prod"] },
    },
  });
  // The credentialed command was placed in the Workspace's Effector before it was bound: naming a
  // secret is the placement, and the argv names none.
  const before = workspacePodsOf(workspace(body, { repos }));
  assert.deepEqual(
    before[0]!.effects.map((e) => [e.name, e.placement]),
    [["release", "sandbox"]],
  );
  const config = {
    secrets: [
      { name: "tracker-token", value: "tracker-token-value" },
      { name: "release-token", value: "release-token-value" },
    ],
  };
  const walk = {
    effects: partsOf([bound]).effects.map((effect) => ({ workflow: "notify", effect })),
    workspaces: workspacePodsOf(bound).map((pod) => ({ workflow: "notify", pod })),
  };
  const placed = secretPlacementsOf(config, walk);
  assert.deepEqual(placed.instance?.targets, [
    { scheme: "https", host: "tracker.example.com", port: 8443, secrets: ["tracker-token"] },
  ]);
  assert.deepEqual(
    placed.sandbox.map((p) => [p.secrets.map((s) => s.name), p.commands]),
    [[["release-token"], true]],
  );
});

test("the pick-param check runs again on a bound argv: a param the composer's argv does not read is refused", () => {
  const ship = defineEvent({ name: "ship", input: z.object({ env: z.string() }) });
  const finish = defineEvent({ name: "finish", input: z.object({}) });
  const deploy = commandWith(execs.factory, open);
  const coder = agentActorWith(() => new MockFlueClient(), coderDefinition);
  const machine = jr2Setup({ events: [ship, finish], actors: { coder, deploy } }).createMachine({
    on: { "workspace.lost": {}, "agent.fault": {} },
    id: "shipper",
    initial: "w",
    states: {
      w: {
        invoke: { src: "coder", input: { prompt: "p", endpoint: "http://harness.invalid" } },
        initial: "rest",
        states: { rest: {}, shipping: { invoke: { src: "deploy", input: fromPick(ship), onDone: "rest" } } },
        on: { ship: ".shipping", finish: "done" },
      },
      done: { type: "final" },
    },
  });
  // At build the argv's slots are unknown: every param counts as read, and nothing is refused.
  assert.ok(machine);
  assert.ok(customize(machine, { effects: { deploy: { argv: ["make", arg("env")] } } }));
  assert.throws(
    () => customize(machine, { effects: { deploy: { argv: ["make", "deploy"] } } }),
    /customize\(\): machine "shipper": pick "ship" enters .* "env" is no key of the Effect's input/,
  );
});

test("a bound argv carries the warnings the same Machine written with that argv carries, and the Open one keeps its own", () => {
  // A pick param nothing the walk can run reads, beside an action it does not run: a warning, not
  // a refusal (ADR-0015). Written with the argv, the build attaches it; bound, customize() must too.
  // The helper takes either argv form; the slot is typed as the fromPick input, so the bindings
  // below are untyped calls (`as never`), as customize.test.ts writes them.
  const shipper = (deploy: unknown) => {
    const ship = defineEvent({ name: "ship", input: z.object({ env: z.string() }) });
    const finish = defineEvent({ name: "finish", input: z.object({}) });
    const coder = agentActorWith(() => new MockFlueClient(), coderDefinition);
    return jr2Setup({
      events: [ship, finish],
      actors: { coder, deploy: deploy as EffectLogic<{ env: string }, CommandOutput> },
      actions: { noop: () => {} },
    }).createMachine({
      on: { "workspace.lost": {}, "agent.fault": {} },
      id: "shipper",
      initial: "w",
      states: {
        w: {
          invoke: { src: "coder", input: { prompt: "p", endpoint: "http://harness.invalid", cwd: "/work/app/run-1" } },
          initial: "rest",
          states: { rest: {}, shipping: { invoke: { src: "deploy", input: fromPick(ship), onDone: "rest" } } },
          on: { ship: { target: ".shipping", actions: "noop" }, finish: "done" },
        },
        done: { type: "final" },
      },
    });
  };
  const written = shipper(commandWith(execs.factory, ["make", "deploy"]));
  const unread = loadWarningsOf(written).filter((w) => /nothing the walk can run reads "env"/.test(w));
  assert.equal(unread.length, 1, "the written Machine carries the warning");

  const openMachine = shipper(commandWith(execs.factory, open));
  const openWarnings = loadWarningsOf(openMachine);
  const bound = customize(openMachine, { effects: { deploy: { argv: ["make", "deploy"] } } } as never);
  assert.deepEqual(loadWarningsOf(bound), loadWarningsOf(written));
  assert.deepEqual(serializeMachine("shipper", bound).warnings, loadWarningsOf(written), "the doc jr2 up prints");
  assert.deepEqual(loadWarningsOf(openMachine), openWarnings, "the Open Machine is untouched");
  // An argv that reads the param warns of nothing more than the same Machine written with it.
  assert.deepEqual(
    loadWarningsOf(customize(openMachine, { effects: { deploy: { argv: ["make", arg("env")] } } } as never)),
    loadWarningsOf(shipper(commandWith(execs.factory, ["make", arg("env")]))),
  );
  // Through workspace(), the body's doc carries the bound warnings; a later customize() keeps them.
  const wrapped = customize(workspace(openMachine, { repos }), {
    effects: { deploy: { argv: ["make", "deploy"] } },
  } as never);
  const docs = machineBodies(serializeMachine("shipper", wrapped));
  assert.ok(docs.some((d) => d.id === "shipper" && d.warnings.some((w) => unread.includes(w))));
  const retuned = customize(bound, { agents: { coder: { instructions: "Ship it." } } });
  assert.deepEqual(loadWarningsOf(retuned), loadWarningsOf(written));
});

test("a bound Machine's warnings, vocabulary, seats and door survive xstate's .provide(), as a run's provide makes", () => {
  // ADR-0049: every attachment keys on machine.config, which provide() passes through. So the bound
  // Machine has a config of its own, and a provided copy of it (RunHost's per-run seam, ADR-0015) reads
  // the bound warnings — never the Open Machine's. The unentered mode gives the Open Machine a warning
  // of its own, so a fallback to it is seen.
  const shipper = (deploy: unknown) => {
    const ship = defineEvent({ name: "ship", input: z.object({ env: z.string() }) });
    const finish = defineEvent({ name: "finish", input: z.object({}) });
    const coder = agentActorWith(() => new MockFlueClient(), coderDefinition);
    return jr2Setup({
      types: {} as { context: { ticket: string }; input: { ticket: string } },
      events: [ship, finish],
      actors: { coder, deploy: deploy as EffectLogic<{ env: string }, CommandOutput> },
      actions: { noop: () => {} },
    }).createMachine({
      on: { "workspace.lost": {}, "agent.fault": {} },
      id: "shipper",
      input: z.object({ ticket: z.string() }),
      context: ({ input }) => ({ ticket: input.ticket }),
      initial: "w",
      states: {
        w: {
          invoke: { src: "coder", input: { prompt: "p", endpoint: "http://harness.invalid" } },
          initial: "rest",
          states: {
            rest: {},
            unentered: { on: { finish: "#shipper.done" } },
            shipping: { invoke: { src: "deploy", input: fromPick(ship), onDone: "rest" } },
          },
          on: { ship: { target: ".shipping", actions: "noop" }, finish: "done" },
        },
        done: { type: "final" },
      },
    });
  };
  const openMachine = shipper(commandWith(execs.factory, open));
  const written = shipper(commandWith(execs.factory, ["make", "deploy"]));
  const bound = customize(openMachine, { effects: { deploy: { argv: ["make", "deploy"] } } } as never);
  assert.ok(
    loadWarningsOf(written).some((w) => /nothing the walk can run reads "env"/.test(w)),
    "the bound argv's own warning",
  );
  assert.notDeepEqual(loadWarningsOf(openMachine), loadWarningsOf(written), "the Open Machine warns otherwise");
  assert.notEqual(bound.config, openMachine.config, "the bound Machine has a config of its own");

  const fake = fromPromise(async () => ({ outcome: "exited", code: 0, tail: "" }));
  for (const provided of [bound.provide({}), bound.provide({ actors: { deploy: fake } } as never)]) {
    assert.deepEqual(loadWarningsOf(provided), loadWarningsOf(written), "the bound warnings, after .provide()");
    assert.deepEqual(serializeMachine("shipper", provided).warnings, loadWarningsOf(written), "and in its doc");
    assert.equal(vocabularyOf(provided), vocabularyOf(openMachine), "the vocabulary it carried");
    assert.deepEqual(seatsOf(provided), seatsOf(openMachine), "the seats it carried");
    assert.equal(inputSchemaOf(provided), inputSchemaOf(openMachine), "the door it carried");
  }
  assert.equal(fingerprintOf(bound), fingerprintOf(openMachine), "the shape a restore compares is the Open one's");
});

// A run of an Effect nobody bound, per kind: the second fence (ADR-0054). Each faults with the
// customize line, and nothing reaches the Effector or the Harness exec, and the ledger keeps no row.
const unbound = [
  { what: "an http", kind: "http", slot: "comment", part: "url", effect: () => comment() },
  { what: "a command", kind: "command", slot: "deploy", part: "argv", effect: () => commandWith(execs.factory, open) },
  {
    what: "a file-body http",
    kind: "http",
    slot: "report",
    part: "url",
    effect: () => httpFileWith(ports, { method: "PUT", url: open, body: file("out/report.pdf") }),
  },
] as const;

for (const { what, kind, slot, part, effect } of unbound) {
  test(`a run of ${what} Effect nobody bound faults before anything is sent, with no ledger row, naming the customize line`, async () => {
    const sent = fake.starts.length;
    const ran = execs.starts.length;
    const machine = jr2Setup({
      types: {} as { context: { fault?: string } },
      events: [],
      actors: { ws: fakeWorkspace(), [slot]: effect() },
    }).createMachine({
      id: "unbound",
      context: {},
      invoke: { src: "ws" },
      initial: "calling",
      states: {
        calling: {
          invoke: {
            src: slot,
            input: { key: "K-1", body: "hi", path: "out/report.pdf" } as never,
            onError: { target: "faulted", actions: assign({ fault: ({ event }) => (event.error as Error).message }) },
          },
        },
        faulted: {},
      },
    });
    const effector = () => ({ placement: "instance" as const, service: "svc:8082" });
    const store = await mkStore();
    const host = new RunHost({ store, effector });
    host.register({ name: "unbound", machine, provide: () => ({}) });
    const { runId } = await host.start("unbound");
    await waitFor(() => host.status(runId)?.value === "faulted");
    const line =
      part === "url" ? `\\{ url: "https:\\/\\/<host>\\/<path>" \\}` : `\\{ argv: \\["<program>", "<arg>"\\] \\}`;
    assert.match(
      (host.status(runId)?.context as { fault: string }).fault,
      new RegExp(
        `${kind} "${slot}" leaves its ${part} Open — nobody bound it; .*customize\\(<machine>, \\{ effects: \\{ ${slot}: ${line} \\} \\}\\).*nothing was sent \\(ADR-0054\\)`,
      ),
    );
    assert.equal(fake.starts.length, sent, "nothing reached the Effector");
    assert.equal(execs.starts.length, ran, "nothing reached the Harness exec");
    // The save that carries the fault is on disk, and it holds no Effect row: no intent was written.
    await until(async () => (await saved(store, runId))?.value === "faulted");
    assert.deepEqual((await saved(store, runId))?.effects ?? {}, {}, "no ledger row");
    await host.stop(runId);
  });
}

/** The run's saved blob: the snapshot's state value and the Effect ledger beside it. */
async function saved(store: SnapshotStore, runId: string) {
  const blob = (await store.load(runId))?.snapshot as
    | { snapshot?: { value?: unknown }; effects?: Record<string, unknown> }
    | undefined;
  return blob && { value: blob.snapshot?.value, effects: blob.effects };
}

/** Wait for an async condition (a store read), polling, for at most 10 s: a bound that a slow host
 * cannot reach. */
async function until(check: () => Promise<boolean>, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("the condition never held");
    await new Promise((r) => setTimeout(r, 10));
  }
}

test("an http whose body is a Worktree file may leave its url Open too, and binds the same way", () => {
  const report = httpFileWith(ports, { method: "PUT", url: open, body: file("out/report.pdf") });
  assert.ok(isEffect(report));
  const m = jr2Setup({ events: [], actors: { report } }).createMachine({
    on: { "workspace.lost": {} },
    id: "up",
    initial: "idle",
    states: { idle: {} },
  });
  const wrapped = workspace(m, { repos });
  assert.deepEqual(partsOf([wrapped]).openEffects, [{ slot: "report", path: [], parts: ["url"] }]);
  const bound = customize(wrapped, { effects: { report: { url: "https://files.example.com/upload" } } });
  const [effect] = partsOf([bound]).effects;
  assert.equal(effect?.kind, "http");
  assert.equal((effect as { file?: true }).file, true, "a file body keeps it in the Workspace's Effector");
  assert.deepEqual((effect as { target?: unknown }).target, { scheme: "https", host: "files.example.com", port: 443 });
});

// --- A dispatch's Open target (ADR-0071) ---------------------------------------------------------
// One Open part, the whole target: the composer binds the other Orchestrator's origin and the secret
// that holds its Instance token together, once.

/** A package's watcher: it dispatches a Workflow of an Instance its composer names. */
function watcher() {
  return jr2Setup({
    events: [],
    actors: { hand: dispatch("task/review-loop", { input: z.object({ ticket: z.string() }), target: open }) },
  }).createMachine({ id: "watcher", initial: "idle", states: { idle: {} } });
}

test("an Open dispatch target is carried with no target and no secret, and the walk reports it with its fix line", () => {
  const carried = partsOf([watcher()]);
  const hand = carried.effects.find((e) => e.name === "hand")!;
  assert.equal(hand.kind, "dispatch");
  assert.equal(hand.placement, "instance", "an Open target is placed where a bound one runs");
  assert.equal((hand as { target?: unknown }).target, undefined);
  assert.deepEqual(hand.secrets, []);
  assert.deepEqual((hand as { open?: unknown }).open, ["target"]);
  assert.deepEqual(carried.openEffects, [{ slot: "hand", path: [], parts: ["target"] }]);
  assert.equal(
    customizeLine("<import>", [], "hand", ["target"]),
    'customize(<import>, { effects: { hand: { target: { url: "https://<host>", token: secret("<name>") } } } })',
  );
});

test("binding the target builds the dispatch again: the origin, the token as its one secret, the Instance Effector's fence", () => {
  const before = watcher();
  const bound = customize(before, {
    effects: { hand: { target: { url: "https://ops.example.com:8443/", token: secret("ops-instance") } } },
  });
  const logic = bound.implementations.actors.hand;
  assert.ok(isEffect(logic));
  assert.equal(binderOf(logic), undefined, "bound once: nothing Open is left");
  assert.deepEqual((logic.effect as { target?: unknown }).target, {
    url: "https://ops.example.com:8443",
    token: "ops-instance",
  });
  const hand = partsOf([bound]).effects.find((e) => e.name === "hand")!;
  assert.deepEqual((hand as { target?: unknown }).target, { scheme: "https", host: "ops.example.com", port: 8443 });
  assert.deepEqual(hand.secrets, ["ops-instance"]);
  assert.equal((hand as { open?: unknown }).open, undefined);
  assert.deepEqual(partsOf([bound]).openEffects, []);
  // The slot schema rides the bound parts too: what the walk compares with the door.
  assert.deepEqual(Object.keys((hand as { input?: { properties?: object } }).input?.properties ?? {}), ["ticket"]);
  // The original is untouched.
  assert.ok(binderOf(before.implementations.actors.hand));
  const placed = secretPlacementsOf(
    { secrets: [{ name: "ops-instance", value: "ops-instance-token" }] },
    { effects: partsOf([bound]).effects.map((effect) => ({ workflow: "watch", effect })), workspaces: [] },
  );
  assert.deepEqual(placed.instance?.targets, [
    { scheme: "https", host: "ops.example.com", port: 8443, secrets: ["ops-instance"] },
  ]);
  assert.deepEqual(placed.instance?.effects, ["watch/hand"]);
  assert.equal(placed.instance?.longestTimeoutMs, 0, "a dispatch's bound never stretches the Effector's grace");
});

test("a target is bound once, whole, to an origin and a named secret — every other binding is refused with the fix", () => {
  const loose = customize as (m: unknown, p: unknown) => unknown;
  const fix = /bind it with \{ target: \{ url: "https:\/\/<host>", token: secret\("<name>"\) \} \}/;
  assert.throws(() => loose(watcher(), { effects: { hand: { url: "https://ops.example.com" } } }), fix);
  assert.throws(() => loose(watcher(), { effects: { hand: { secret: "ops" } } }), fix);
  assert.throws(
    () => loose(watcher(), { effects: { hand: { target: { url: "https://ops.example.com" } } } }),
    /target is bound to another Orchestrator's origin and the secret/,
  );
  assert.throws(
    () => loose(watcher(), { effects: { hand: { target: { url: "https://ops.example.com", token: "ops" } } } }),
    /target is bound to another Orchestrator's origin and the secret/,
  );
  assert.throws(
    () =>
      loose(watcher(), { effects: { hand: { target: { url: "https://ops.example.com/api", token: secret("ops") } } } }),
    /is not an origin/,
  );
  assert.throws(
    () =>
      loose(watcher(), { effects: { hand: { target: { url: "https://u:p@ops.example.com", token: secret("ops") } } } }),
    /is not an origin/,
  );
  assert.throws(
    () => loose(watcher(), { effects: { hand: { target: { url: "https://ops.example.com", token: secret(open) } } } }),
    /secret\(open\) in a target — the target is the Open part/,
  );
  assert.throws(() => loose(watcher(), { effects: { hand: { target: open } } }), /not `open` again/);
  const once = customize(watcher(), {
    effects: { hand: { target: { url: "https://a.example.com", token: secret("ops") } } },
  });
  assert.throws(
    () => loose(once, { effects: { hand: { target: { url: "https://b.example.com", token: secret("ops") } } } }),
    /leaves nothing Open/,
  );
});

test("a dispatch with no target is placed in the Orchestrator's own process, and no Effector holds anything for it", () => {
  const m = jr2Setup({ events: [], actors: { next: dispatch("review") } }).createMachine({
    id: "local",
    initial: "idle",
    states: { idle: {} },
  });
  const [next] = partsOf([m]).effects;
  assert.equal(next!.placement, "orchestrator");
  assert.deepEqual(next!.secrets, []);
  const placed = secretPlacementsOf(
    {},
    {
      effects: [{ workflow: "local", effect: next! }],
      workspaces: workspacePodsOf(m).map((pod) => ({ workflow: "local", pod })),
    },
  );
  assert.equal(placed.instance, undefined);
  assert.deepEqual(placed.sandbox, []);
});

test("a dispatch inside a Workspace's body never joins its pod: no Effector of a Workspace holds or runs it, with or without a target", () => {
  const body = jr2Setup({
    events: [],
    actors: {
      next: dispatch("review"),
      away: dispatch("review", { target: { url: "https://ops.example.com", token: secret("ops") } }),
    },
  }).createMachine({ on: { "workspace.lost": {} }, id: "body", initial: "idle", states: { idle: {} } });
  const m = workspace(body, { repos });
  const pods = workspacePodsOf(m);
  assert.equal(pods.length, 1);
  assert.deepEqual(pods[0]!.effects, [], "a dispatch is placed by its target, never by the Workspace it sits in");
  const effects = partsOf([m]).effects;
  assert.deepEqual(
    effects.map((e) => [e.name, e.placement]),
    [
      ["next", "orchestrator"],
      ["away", "instance"],
    ],
  );
  const placed = secretPlacementsOf(
    { secrets: [{ name: "ops", value: "ops-instance-token-0123" }] },
    {
      effects: effects.map((effect) => ({ workflow: "inside", effect })),
      workspaces: pods.map((pod) => ({ workflow: "inside", pod })),
    },
  );
  assert.deepEqual(placed.sandbox, [], "no plan of a Workspace's Effector");
  assert.deepEqual(placed.instance?.targets, [
    { scheme: "https", host: "ops.example.com", port: 443, secrets: ["ops"] },
  ]);
});

test("a dispatch's token nobody declared is refused by name, as an http Effect's secret is", () => {
  const m = jr2Setup({
    events: [],
    actors: { away: dispatch("review", { target: { url: "https://ops.example.com", token: secret("ops") } }) },
  }).createMachine({ id: "away", initial: "idle", states: { idle: {} } });
  assert.throws(
    () =>
      secretPlacementsOf(
        {},
        { effects: partsOf([m]).effects.map((effect) => ({ workflow: "away", effect })), workspaces: [] },
      ),
    /workflow "away": the dispatch Effect "away" names secret\("ops"\), which the `secrets` list does not hold/,
  );
});
