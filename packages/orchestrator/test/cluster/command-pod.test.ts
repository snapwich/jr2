// A credentialed `command` in a Command pod, from the Orchestrator's side (ADR-0001, ADR-0067,
// ADR-0068), and the wire to the Effector of a Sandbox's Custodian (ADR-0058):
//
//   - the Effector is reached at the Custodian's address of the status, port 8444, on the mutual
//     TLS with the placement's key, and only the Effector's key of the status is accepted;
//   - each start writes one Command object (its Workspace object, the command's id, a random value) and the
//     start tells the Effector the same value;
//   - the Command object goes when the outcome is read, on a fault, after the stop of an abort, and
//     by the sweep of an object whose run is gone;
//   - the object's status is data for the Settlement: Refused, a pod that never starts, a pod that
//     ends while its command runs.
//
// Socket-free (ADR-0010): the fake Effector is a TLS server that the test hands linked streams, the
// Command pods are in memory, and the Kubernetes API is the suite's fake.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { assign, setup, type AnyStateMachine } from "xstate";
import { z } from "zod";
import { defineEvent } from "../../src/turns/define-event.ts";
import { kubeCommands } from "../../src/cluster/command-kube.ts";
import {
  assemblyCommandId,
  commandObject,
  commandValue,
  commandView,
  COMMAND_VALUE,
  LABEL_COMMAND_EFFECT,
} from "../../src/cluster/command-object.ts";
import { commandVerdict } from "../../src/effects/command-pods.ts";
import type { EffectLogic, EffectMarker } from "../../src/effects/effect.ts";
import type { ExecPortFactory } from "../../src/turns/exec-port.ts";
import { commandWith } from "../../src/effects/command-effect.ts";
import {
  CommandPodStartShape,
  createEffectorClient,
  EFFECTOR_TLS_PORT,
  type CommandPodStart,
  pinnedEffectorTransport,
} from "../../src/effects/effector-wire.ts";
import { secret } from "../../src/effects/http-parts.ts";
import { effectorTarget, type SandboxCustodians } from "../../src/server/instance.ts";
import { makeKeyCert, type KeyCert } from "@jr2/agent-protocol/key-cert";
import { COMMANDS, kubeClient } from "../../src/cluster/kube-client.ts";
import { placementKey } from "../../src/cluster/placement-key.ts";
import { RunHost } from "../../src/runs/run-host.ts";
import { COMMAND_TIMING, sandboxEffectorPort } from "../../src/effects/sandbox-effect.ts";
import { placedEffectsOf } from "../../src/authoring/parts.ts";
import { jr2Setup } from "../../src/authoring/setup.ts";
import { worktreeWith } from "../../src/effects/worktree.ts";
import { FakeCommandPods } from "../_commands.ts";
import { FakeEffector } from "../_effector.ts";
import { fakeWorkspace, FakeHarnessExec, handles } from "../_effects.ts";
import { fakeKube } from "../_fake-kube.ts";
import { mkStore, waitFor } from "../_fixtures.ts";
import { json, pinnedHarness, refusedByEffector, type PinnedRequest } from "../_pinned-harness.ts";

const SIGNING = Buffer.alloc(32, 7);
/** The Workspace object of these runs: the Sandbox's name in its handles. */
const WORKSPACE = "ws-1";
const ADDRESS = "10.96.0.17";
const WORKTREE = "/work/app/run";

const go = defineEvent({ name: "go", input: z.object({}) });
const leave = defineEvent({ name: "leave", input: z.object({}) });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyEffect = EffectLogic<any, unknown>;
type Ctx = { result?: Record<string, unknown>; fault?: string };

/** A Harness whose one program is the cut, `ready` at once: a credentialed command needs its row. */
function readyCut(): ExecPortFactory {
  const harness = new FakeHarnessExec();
  const row = { outcome: "ready", slot: "app", path: WORKTREE, branch: "b", head: "a".repeat(40), found: "none" };
  return (endpoint) => {
    const port = harness.port(endpoint);
    return {
      ...port,
      start: async (id, req, signal) => {
        await port.start(id, req, signal);
        harness.settle({ outcome: "exited", code: 0, tail: JSON.stringify(row) }, id);
      },
    };
  };
}

/** Cut a Worktree, then run the Effect (slot `deploy`) beside a Gate; `leave` exits the state. */
function machineOf(effect: AnyEffect) {
  const h = { ...handles({ app: "/work/app" }), bindings: { app: "https://git.example.com/ourorg/app.git" } };
  const actors = { ws: fakeWorkspace(h), cut: worktreeWith(readyCut()), deploy: effect };
  return jr2Setup({ types: {} as { context: Ctx }, events: [go, leave], actors }).createMachine({
    id: "wf",
    context: {},
    invoke: { src: "ws" },
    initial: "waiting",
    states: {
      waiting: { invoke: { src: "gate", id: "start" }, on: { go: "cutting" } },
      cutting: { invoke: { src: "cut", input: { path: WORKTREE, branch: "b" }, onDone: "running" } },
      running: {
        invoke: [
          {
            src: "deploy",
            input: () => ({ worktree: WORKTREE }) as never,
            onDone: { target: "done", actions: assign({ result: ({ event }) => event.output as never }) },
            onError: { target: "faulted", actions: assign({ fault: ({ event }) => (event.error as Error).message }) },
          },
          { src: "gate", id: "exit" },
        ],
        on: { leave: "left" },
      },
      done: {},
      left: {},
      faulted: {},
    },
  });
}

const credentialed = (ports: Parameters<typeof commandWith>[3], timeout?: `${number}s`) =>
  commandWith(
    new FakeHarnessExec().factory,
    ["terraform", "apply"],
    { secrets: { TOKEN: secret("deploy-token") }, ...(timeout ? { timeout } : {}) },
    ports,
  ) as AnyEffect;

async function run(
  effect: AnyEffect,
  opts: ConstructorParameters<typeof RunHost>[0] extends infer O ? Partial<O> : never,
) {
  const host = new RunHost({ store: await mkStore(), ...opts });
  host.register({ name: "fx", machine: machineOf(effect), provide: () => ({}) });
  const { runId } = await host.start("fx");
  host.sendToGate(runId, "start", { type: "go" });
  const ctx = () => host.status(runId)?.context as Ctx;
  return { host, runId, ctx };
}

// --- An Effector over the mutual TLS -------------------------------------------------------------

/** A fake Effector of a Custodian behind the mutual TLS: it proves `own`, takes only the placement's
 * key, and answers a start `running` and each poll with `settled` once `outcome` is set. */
function tlsEffector(own: KeyCert, outcome: { value?: unknown }) {
  const placement = placementKey(SIGNING, WORKSPACE).publicKey;
  return pinnedHarness(own, placement, (req: PinnedRequest, res: ServerResponse) => {
    const id = decodeURIComponent(req.url.replace(/^\/effects\//, ""));
    const replica = { name: "jr2-custodian-ws-1", address: `${ADDRESS}:${EFFECTOR_TLS_PORT}` };
    if (req.method === "POST") return json(res, 202, { effect: id, replica, state: "running" });
    if (req.method === "DELETE") return json(res, 404, { effect: id, replica, state: "unknown" });
    if (outcome.value === undefined) return json(res, 200, { effect: id, replica, state: "running" });
    return json(res, 200, { effect: id, replica, state: "settled", output: outcome.value });
  });
}

/** The status of the Workspace object, as `kubeWorkspaces` gives it once the pair was Ready. */
function custodians(effectorKey: string | undefined): SandboxCustodians {
  return {
    custodianAddress: (name) => (name === WORKSPACE ? ADDRESS : undefined),
    effectorKey: (name) => (name === WORKSPACE ? effectorKey : undefined),
  };
}

function pinnedRig(effectorKey: string | undefined, connect: () => Duplex, pods: FakeCommandPods) {
  const dials: Array<{ host: string; port: number }> = [];
  const opts = {
    sandboxCustodians: custodians(effectorKey),
    effectorConnect: (host: string, port: number) => {
      dials.push({ host, port });
      return connect();
    },
  };
  return {
    dials,
    host: {
      effector: (p: Parameters<typeof effectorTarget>[0]) => effectorTarget(p, opts, SIGNING),
      commandPods: pods,
    },
  };
}

test("the Effector of a Sandbox's Custodian is dialed at the status's address on 8444, by mutual TLS; the start carries the Command object's value, and the object goes once the outcome is read", async () => {
  const own = makeKeyCert();
  const outcome: { value?: unknown } = {};
  const effector = tlsEffector(own, outcome);
  const pods = new FakeCommandPods();
  const rig = pinnedRig(own.publicKey, effector.connect, pods);
  const r = await run(credentialed(sandboxEffectorPort), rig.host);
  await waitFor(() => effector.requests.some((q) => q.method === "POST"));

  // The Command object: its Workspace object, the command's id, a random value; labels of the run
  // and the Effect. Nothing else (ADR-0001).
  assert.equal(pods.created.length, 1);
  const [ask] = pods.created;
  assert.equal(ask!.workspace, WORKSPACE);
  assert.equal(ask!.slot, "deploy");
  assert.equal(ask!.run, r.runId);
  assert.match(ask!.value, COMMAND_VALUE);
  const body = pods.objects.get(ask!.name)!;
  assert.deepEqual(Object.keys(body.spec).sort(), ["command", "value", "workspace"]);
  assert.equal(body.metadata?.labels?.[LABEL_COMMAND_EFFECT], ask!.effect);

  // The start: on the mutual TLS, to the status's address, port 8444, with the same value.
  assert.deepEqual(rig.dials[0], { host: ADDRESS, port: EFFECTOR_TLS_PORT });
  const start = effector.requests.find((q) => q.method === "POST")!;
  assert.equal(start.url, `/effects/${encodeURIComponent(ask!.effect)}`);
  const req = JSON.parse(start.body.toString()) as CommandPodStart;
  assert.ok(CommandPodStartShape.safeParse(req).success, "the wire's shape");
  assert.equal(req.command.value, ask!.value, "the Effector knows the Command pod by this value");
  assert.equal(start.authorization, undefined, "no bearer: the key is the credential");

  assert.deepEqual(pods.live(), [ask!.name], "the object lives while the command runs");
  outcome.value = { outcome: "exited", ok: true, code: 0, stdout: "applied\n", stderr: "" };
  await waitFor(() => r.host.status(r.runId)?.value === "done");
  assert.equal(r.ctx().result?.outcome, "exited");
  await waitFor(() => pods.live().length === 0);
  assert.deepEqual(pods.deleted, [ask!.name], "deleted after the outcome was read");
});

test("no Effector key in the status: the Effect faults at once, with no connection, no Command object and no retry", async () => {
  const own = makeKeyCert();
  const effector = tlsEffector(own, {});
  const pods = new FakeCommandPods();
  const rig = pinnedRig(undefined, effector.connect, pods);
  const r = await run(credentialed(sandboxEffectorPort), rig.host);
  await waitFor(() => r.host.status(r.runId)?.value === "faulted");
  assert.match(r.ctx().fault ?? "", /status of the Workspace object "ws-1" gives no Effector key.*nothing was sent/);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(rig.dials.length, 0, "no connection");
  assert.equal(pods.created.length, 0, "no Command object");
});

test("a host that has not read the status yet (a restart, a slow first list): the Effect waits for it, and then runs; it does not fault (ADR-0021)", async () => {
  const own = makeKeyCert();
  const outcome: { value?: unknown } = {};
  const effector = tlsEffector(own, outcome);
  const pods = new FakeCommandPods();
  let known = false;
  const opts = {
    sandboxCustodians: {
      custodianAddress: (name: string) => (known && name === WORKSPACE ? ADDRESS : undefined),
      effectorKey: (name: string) => (known && name === WORKSPACE ? own.publicKey : undefined),
      known: () => known,
    },
    effectorConnect: () => effector.connect(),
  };
  const r = await run(credentialed(sandboxEffectorPort), {
    effector: (p) => effectorTarget(p, opts, SIGNING),
    commandPods: pods,
  });
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal(r.host.status(r.runId)?.value, "running", "no fault while the status is not read");
  assert.equal(pods.created.length, 0, "nothing was written before the status was read");
  known = true;
  await waitFor(() => effector.requests.some((q) => q.method === "POST"));
  outcome.value = { outcome: "exited", ok: true, code: 0, stdout: "applied\n", stderr: "" };
  await waitFor(() => r.host.status(r.runId)?.value === "done");
  assert.equal(r.ctx().result?.outcome, "exited");
});

test("an Effector key in the status that the peer does not prove: the Effect settles unknown, not run again, and its Command object goes", async () => {
  const real = makeKeyCert();
  const effector = tlsEffector(real, {});
  const pods = new FakeCommandPods();
  // The status gives another key: the peer at the address proves `real`, which is not it.
  const rig = pinnedRig(makeKeyCert().publicKey, effector.connect, pods);
  const r = await run(credentialed(sandboxEffectorPort), rig.host);
  await waitFor(() => r.host.status(r.runId)?.value === "done");
  const out = r.ctx().result!;
  assert.equal(out.outcome, "unknown");
  assert.match(String(out.reason), /did not prove the Effector's key.*not its Effector's; not run again/);
  assert.equal(effector.requests.length, 0, "not one request reached the peer");
  assert.ok(rig.dials.length <= 2, `the start and one ask, and no loop (${rig.dials.length})`);
  await waitFor(() => pods.live().length === 0);
});

test("the wrong key on the Orchestrator's side: the Effector refuses the handshake, and the Effect settles unknown", async () => {
  const own = makeKeyCert();
  const pods = new FakeCommandPods();
  let asked = 0;
  const transport = pinnedEffectorTransport({
    own: placementKey(SIGNING, "ws-2"),
    address: () => ADDRESS,
    effectorKey: () => own.publicKey,
    fetch: (...call) => (asked++, refusedByEffector(...call)),
  });
  const host = {
    effector: () => ({ placement: "sandbox" as const, service: `${ADDRESS}:${EFFECTOR_TLS_PORT}`, transport }),
    commandPods: pods,
  };
  const r = await run(credentialed(sandboxEffectorPort), host);
  await waitFor(() => r.host.status(r.runId)?.value === "done");
  assert.equal(r.ctx().result?.outcome, "unknown");
  assert.ok(asked <= 2, `the start and one ask, and no loop (${asked})`);
  await waitFor(() => pods.live().length === 0);
});

test("a start that jr2's own client cannot make is a defect: the state takes onError, and the Command object goes (ADR-0067)", async () => {
  const own = makeKeyCert();
  const pods = new FakeCommandPods();
  const rig = pinnedRig(own.publicKey, () => assert.fail("nothing is dialed"), pods);
  const { transport, ...target } = rig.host.effector({ sandbox: WORKSPACE })!;
  const wrong: typeof transport = {
    ...transport!,
    // A body of a type that the client does not send.
    send: (address, method, path, headers, _body, signal) =>
      transport!.send(address, method, path, headers, new Blob(["x"]) as never, signal),
  };
  const r = await run(credentialed(sandboxEffectorPort), {
    ...rig.host,
    effector: () => ({ ...target, transport: wrong }),
  });
  await waitFor(() => ["done", "faulted"].includes(r.host.status(r.runId)?.value as string));
  assert.equal(r.ctx().result, undefined);
  assert.match(r.ctx().fault ?? "", /could not make the request/);
  await waitFor(() => pods.live().length === 0);
});

test("the status's key and address are read for each request: a status that loses them after the start makes the poll a refusal, not a loop", async () => {
  const own = makeKeyCert();
  const effector = tlsEffector(own, {});
  const pods = new FakeCommandPods();
  let key: string | undefined = own.publicKey;
  const opts = {
    sandboxCustodians: {
      custodianAddress: (name: string) => (name === WORKSPACE && key !== undefined ? ADDRESS : undefined),
      effectorKey: (name: string) => (name === WORKSPACE ? key : undefined),
    },
    effectorConnect: () => effector.connect(),
  };
  const r = await run(credentialed(sandboxEffectorPort), {
    effector: (p) => effectorTarget(p, opts, SIGNING),
    commandPods: pods,
  });
  await waitFor(() => effector.requests.some((q) => q.method === "GET"));
  key = undefined; // the identity of the pair broke (workspace-kube.ts): no key, no address
  await waitFor(() => r.host.status(r.runId)?.value === "done");
  assert.equal(r.ctx().result?.outcome, "unknown");
  await waitFor(() => pods.live().length === 0);
});

// --- The Command object's status, in the Settlement ----------------------------------------------

const NOT_RUN = { outcome: "unknown", reason: "its state exited before the command started; it did not run" };
const fakePort = (fake: FakeEffector) => () => createEffectorClient({ transport: fake.transport });
const fakeTarget = { effector: () => ({ placement: "sandbox" as const, service: "ws-1:8444" }) };

test("a Command pod that is never Ready: past the command's timeout the Effect is stopped and settles exited 127 with the scheduler's words, and the object goes", async () => {
  const fake = new FakeEffector(["custodian"]);
  // A real Effector settles a stop of a command whose pod never connected `unknown`: it did not run.
  fake.stopOutcome = NOT_RUN;
  const pods = new FakeCommandPods();
  const r = await run(credentialed(fakePort(fake), "1s"), { ...fakeTarget, commandPods: pods });
  await waitFor(() => fake.starts.length === 1);
  pods.setStatus({
    phase: "Pending",
    message: "waiting for a node",
    pod: {
      name: "jr2-command-x",
      ready: false,
      scheduled: { status: "False", reason: "Unschedulable", message: "0/3 nodes are available: 3 Insufficient cpu." },
    },
  });
  await waitFor(() => r.host.status(r.runId)?.value === "done", 10_000);
  const out = r.ctx().result!;
  assert.equal(out.outcome, "exited");
  assert.equal(out.code, 127);
  assert.match(
    String(out.stderr),
    /^jr2: the Command pod did not start in 1s: no node: 0\/3 nodes are available: 3 Insufficient cpu\.; nothing was run\n$/,
  );
  assert.ok(
    fake.calls.some((c) => c.method === "DELETE"),
    "the Effector was told to stop it",
  );
  await waitFor(() => pods.live().length === 0);
});

test("a Refused Command object settles the Effect exited 127 with the operator's reason at once, and the object goes", async () => {
  const fake = new FakeEffector(["custodian"]);
  // A real Effector settles a stop of a command whose pod never connected `unknown`: it did not run.
  fake.stopOutcome = NOT_RUN;
  const pods = new FakeCommandPods();
  const r = await run(credentialed(fakePort(fake)), { ...fakeTarget, commandPods: pods });
  await waitFor(() => fake.starts.length === 1);
  pods.setStatus({ phase: "Refused", message: "the converged ConfigMap holds no command at slot deploy" });
  await waitFor(() => r.host.status(r.runId)?.value === "done");
  const out = r.ctx().result!;
  assert.equal(out.code, 127);
  assert.match(String(out.stderr), /operator refused the Command object: the converged ConfigMap holds no command/);
  await waitFor(() => pods.live().length === 0);
});

test("an image that does not pull is a pod that could not start", async () => {
  const fake = new FakeEffector(["custodian"]);
  // A real Effector settles a stop of a command whose pod never connected `unknown`: it did not run.
  fake.stopOutcome = NOT_RUN;
  const pods = new FakeCommandPods();
  const r = await run(credentialed(fakePort(fake)), { ...fakeTarget, commandPods: pods });
  await waitFor(() => fake.starts.length === 1);
  const said: EffectMarker[] = [];
  r.host.subscribe(r.runId, (ev) => void (ev.kind === "effect" && ev.stage === "output" && said.push(ev)));
  pods.setStatus({
    phase: "Pending",
    pod: {
      name: "p",
      ready: false,
      containers: [
        {
          name: "command",
          ready: false,
          restarts: 0,
          waiting: { reason: "ImagePullBackOff", message: "no such image" },
        },
      ],
    },
  });
  await waitFor(() => r.host.status(r.runId)?.value === "done");
  assert.match(
    String(r.ctx().result?.stderr),
    /container "command" cannot start: ImagePullBackOff: no such image; nothing was run/,
  );
  assert.deepEqual(
    said.map(({ by, text }) => [by, text?.endsWith("its Effector is asked to stop it\n")]),
    [["jr2", true]],
    "the sentence is of jr2, and no program wrote it",
  );
});

test("a Command pod Lost while its command ran: the Effector's word is the outcome when it comes in the grace, else unknown", async (t) => {
  const fake = new FakeEffector(["custodian"]);
  const pods = new FakeCommandPods();
  const r = await run(credentialed(fakePort(fake)), { ...fakeTarget, commandPods: pods });
  await waitFor(() => fake.starts.length === 1);
  pods.setStatus({
    phase: "Running",
    pod: { name: "p", ready: true, containers: [{ name: "command", ready: true, restarts: 0 }] },
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  pods.setStatus({ phase: "Lost", lost: { reason: "Evicted", message: "the node was drained" } });
  await new Promise((resolve) => setTimeout(resolve, 100));
  fake.settle({ outcome: "killed", ok: false, signal: "SIGKILL", stdout: "", stderr: "" });
  await waitFor(() => r.host.status(r.runId)?.value === "done");
  assert.equal(r.ctx().result?.outcome, "killed", "the Effector's word, within the grace");

  const grace = COMMAND_TIMING.endGraceMs;
  COMMAND_TIMING.endGraceMs = 0;
  t.after(() => {
    COMMAND_TIMING.endGraceMs = grace;
  });
  const silent = new FakeEffector(["custodian"]);
  // It no longer holds the Effect (it restarted): its stop answers 404, with no outcome.
  silent.stopsMissing = true;
  const pods2 = new FakeCommandPods();
  const r2 = await run(credentialed(fakePort(silent)), { ...fakeTarget, commandPods: pods2 });
  await waitFor(() => silent.starts.length === 1);
  pods2.setStatus({
    phase: "Failed",
    message: "exit 137",
    pod: {
      name: "p",
      ready: false,
      containers: [{ name: "command", ready: false, restarts: 0, lastEnd: { exitCode: 137 } }],
    },
  });
  await waitFor(() => r2.host.status(r2.runId)?.value === "done");
  assert.equal(r2.ctx().result?.outcome, "unknown");
  assert.match(String(r2.ctx().result?.reason), /Command pod is Failed: exit 137, and its Effector gave no outcome/);
  await waitFor(() => pods2.live().length === 0);
});

test("a state that exits stops the command, then deletes its Command object", async () => {
  const fake = new FakeEffector(["custodian"]);
  const pods = new FakeCommandPods();
  const r = await run(credentialed(fakePort(fake)), { ...fakeTarget, commandPods: pods });
  await waitFor(() => fake.calls.some((c) => c.method === "GET"));
  assert.equal(pods.live().length, 1);
  r.host.sendToGate(r.runId, "exit", { type: "leave" });
  await waitFor(() => fake.calls.some((c) => c.method === "DELETE"));
  await waitFor(() => pods.live().length === 0);
  assert.equal(r.host.status(r.runId)?.value, "left");
});

test("a state that exits while the Command object's create is in flight: the object that lands after the stop goes too (ADR-0068)", async () => {
  const fake = new FakeEffector(["custodian"]);
  const pods = new FakeCommandPods();
  let land!: () => void;
  const landed = new Promise<void>((resolve) => (land = resolve));
  const create = pods.create.bind(pods);
  let asked = false;
  pods.create = async (ask) => {
    asked = true;
    await landed;
    return create(ask);
  };
  const r = await run(credentialed(fakePort(fake)), { ...fakeTarget, commandPods: pods });
  await waitFor(() => asked);
  r.host.sendToGate(r.runId, "exit", { type: "leave" });
  await waitFor(() => r.host.status(r.runId)?.value === "left");
  // The stop and its release run first, while the create is still in flight.
  let released = false;
  const release = pods.release.bind(pods);
  pods.release = async (effect) => {
    released = true;
    return release(effect);
  };
  await waitFor(() => fake.calls.some((c) => c.method === "DELETE"));
  await new Promise((resolve) => setTimeout(resolve, 100));
  released = false;
  land();
  await waitFor(() => pods.created.length === 1);
  await waitFor(() => pods.live().length === 0);
  assert.ok(released, "released after the create landed");
  assert.deepEqual(pods.deleted, [pods.created[0]!.name], "the object that landed after the stop is deleted");
  assert.equal(fake.starts.length, 0, "no start was sent");
});

test("a fault deletes the Command object: an answer of the Effector that is not the wire's shape", async () => {
  const fake = new FakeEffector(["custodian"]);
  fake.malformed = true;
  const pods = new FakeCommandPods();
  const r = await run(credentialed(fakePort(fake)), { ...fakeTarget, commandPods: pods });
  await waitFor(() => r.host.status(r.runId)?.value === "faulted");
  assert.match(r.ctx().fault ?? "", /not the wire's shape/);
  await waitFor(() => pods.created.length === 1 && pods.live().length === 0);
});

test("a Command object that cannot be written settles exited 127, with nothing sent to the Effector", async () => {
  const fake = new FakeEffector(["custodian"]);
  const pods = new FakeCommandPods();
  pods.refuseCreate = new Error("commands.jr2.dev is forbidden");
  const r = await run(credentialed(fakePort(fake)), { ...fakeTarget, commandPods: pods });
  await waitFor(() => r.host.status(r.runId)?.value === "done");
  assert.match(
    String(r.ctx().result?.stderr),
    /^jr2: the Command object could not be written: commands\.jr2\.dev is forbidden; nothing was run\n$/,
  );
  assert.equal(fake.starts.length, 0);
});

test("with no Command pods the Orchestrator faults a credentialed command by name", async () => {
  const fake = new FakeEffector(["custodian"]);
  const r = await run(credentialed(fakePort(fake)), { ...fakeTarget });
  await waitFor(() => r.host.status(r.runId)?.value === "faulted");
  assert.match(r.ctx().fault ?? "", /runs in a Command pod, and this Orchestrator writes no Command object/);
  assert.equal(fake.starts.length, 0);
});

test("a second start of an `idempotent` command writes a new Command object, with a new value, and the old one goes", async () => {
  const fake = new FakeEffector(["custodian"]);
  const pods = new FakeCommandPods();
  const store = await mkStore();
  const host = new RunHost({ store, ...fakeTarget, commandPods: pods });
  const effect = () =>
    commandWith(
      new FakeHarnessExec().factory,
      ["cosign", "sign"],
      { secrets: { KEY: secret("cosign") }, files: [{ to: "digest", text: "sha256:1" }], idempotent: true },
      fakePort(fake),
    ) as AnyEffect;
  host.register({ name: "fx", machine: machineOf(effect()), provide: () => ({}) });
  const { runId } = await host.start("fx");
  host.sendToGate(runId, "start", { type: "go" });
  await waitFor(() => fake.calls.some((c) => c.method === "GET"));
  const first = pods.created[0]!;
  await host.stop(runId);
  assert.deepEqual(pods.live(), [first.name], "a host that stops keeps the object: the restore follows it");
  fake.restart("custodian");
  const again = new RunHost({ store, ...fakeTarget, commandPods: pods });
  again.register({ name: "fx", machine: machineOf(effect()), provide: () => ({}) });
  await again.restore();
  await waitFor(() => fake.starts.length === 2);
  const second = pods.created[1]!;
  assert.notEqual(second.value, first.value);
  assert.equal(second.effect, first.effect, "the same Effect");
  assert.equal((fake.starts[1]!.req as CommandPodStart).command.value, second.value);
  assert.deepEqual(pods.live(), [second.name], "the first object went before the second was written");
  fake.settle({ outcome: "exited", ok: true, code: 0, stdout: "", stderr: "" });
  await waitFor(() => again.status(runId)?.value === "done");
  await waitFor(() => pods.live().length === 0);
});

// --- The port on Kubernetes ----------------------------------------------------------------------

/** The id of the command at the slot `deploy` of the root Machine. */
const DEPLOY = assemblyCommandId({ route: [], slot: "deploy" });

function kubeRig() {
  const api = fakeKube();
  const client = kubeClient({ baseUrl: "https://kube.test", fetch: api.fetch, token: async () => api.token });
  const log: string[] = [];
  const pods = kubeCommands({ namespace: "jr2-demo", client, log: (l) => log.push(l) });
  return { api, pods, log };
}

test("kubeCommands writes the Command object with the three fields and two labels, reads its status, and releases by the Effect's label", async () => {
  const { api, pods } = kubeRig();
  const made = await pods.create({ workspace: WORKSPACE, route: [], slot: "deploy", run: "run-1", effect: "e-1" });
  const obj = api.object("commands", made.name);
  assert.equal(obj.apiVersion, "jr2.dev/v1alpha1");
  assert.equal(obj.kind, "Command");
  assert.deepEqual(obj.spec, { workspace: WORKSPACE, command: DEPLOY, value: made.value });
  assert.deepEqual(obj.metadata.labels, { "jr2.dev/run": "run-1", [LABEL_COMMAND_EFFECT]: "e-1" });
  assert.equal(obj.metadata.ownerReferences, undefined, "the operator sets the owner, not the Orchestrator");
  await pods.create({ workspace: WORKSPACE, route: [], slot: "deploy", run: "run-1", effect: "e-2" });
  await waitFor(() => pods.synced && pods.ofEffect("e-1") !== undefined);
  api.setStatus("commands", made.name, { phase: "Pending", message: "waiting" });
  await waitFor(() => pods.view(made.name)?.phase === "Pending");
  assert.deepEqual(await pods.release("e-1"), [made.name]);
  assert.equal(api.object("commands", made.name), undefined);
  assert.equal(api.object("commands", pods.ofEffect("e-2")!.name).spec.command, DEPLOY, "another Effect's stays");
  // A label value that is not one is never put in a selector.
  assert.deepEqual(await pods.release("e-1,jr2.dev/run"), []);
  pods.stop();
});

test("the sweep deletes each Command object whose run is not live, and nothing that this Orchestrator did not label", async () => {
  const { api, pods } = kubeRig();
  const live = await pods.create({ workspace: WORKSPACE, route: [], slot: "deploy", run: "run-live", effect: "e-1" });
  const gone = await pods.create({ workspace: WORKSPACE, route: [], slot: "deploy", run: "run-gone", effect: "e-2" });
  api.seed("commands", { metadata: { name: "someone-elses", namespace: "jr2-demo" }, spec: {} } as never);
  const swept = await pods.sweep((run) => run === "run-live");
  assert.deepEqual(swept, [gone.name]);
  assert.ok(api.object("commands", live.name));
  assert.ok(api.object("commands", "someone-elses"));
  pods.stop();
});

test("the object refuses a field that the CRD refuses, before the write", () => {
  const ok = {
    name: "jr2-cmd-0a",
    namespace: "n",
    workspace: WORKSPACE,
    route: [],
    slot: "deploy",
    value: commandValue(),
    run: "r",
    effect: "e",
  };
  assert.ok(commandObject(ok));
  assert.throws(() => commandObject({ ...ok, workspace: "jr2-x" }), /Workspace object's name/);
  assert.throws(() => commandObject({ ...ok, value: "short" }), /random value/);
  assert.throws(() => commandObject({ ...ok, run: "a b" }), /run id/);
  assert.throws(() => commandObject({ ...ok, name: "A".repeat(70) }), /DNS label/);
});

test("a hostile status is read by its shape: nothing throws, each text is bounded and has no control character", () => {
  const huge = "x".repeat(1 << 20);
  for (const bad of [null, 1, "s", [], {}, { metadata: { name: 7 } }]) assert.equal(commandView(bad), undefined);
  const v = commandView({
    metadata: {
      name: "c",
      labels: { "jr2.dev/run": ["r"], [LABEL_COMMAND_EFFECT]: "e" },
      creationTimestamp: "not a time",
    },
    spec: { workspace: { a: 1 }, command: huge },
    status: {
      phase: "Exploded",
      message: `\u001b[31m${huge}`,
      pod: { containers: new Array(100000).fill({ name: "c", restarts: -5, waiting: { reason: 9 } }) },
      lost: "x",
    },
  })!;
  assert.equal(v.phase, undefined, "an unknown phase is no phase");
  assert.equal(v.run, undefined);
  assert.equal(v.created, undefined);
  assert.equal(v.spec.workspace, undefined);
  assert.ok((v.spec.command ?? "").length <= 253);
  assert.ok((v.message ?? "").length <= 4096);
  assert.equal(/[\u0000-\u0008\u000b-\u001f]/.test(v.message ?? ""), false);
  assert.ok((v.pod?.containers.length ?? 0) <= 16);
  assert.equal(v.lost, undefined);
});

test("the verdict: nothing to tell while the pod starts within the timeout; an object never seen is not judged gone", () => {
  const at = { now: 1_000, since: 0, timeoutMs: 60_000, synced: true, seen: false, sawStart: false };
  assert.equal(commandVerdict(undefined, at), undefined);
  assert.equal(commandVerdict(commandView({ metadata: { name: "c" }, status: { phase: "Pending" } }), at), undefined);
  assert.deepEqual(commandVerdict(undefined, { ...at, seen: true }), {
    started: false,
    reason: "the Command object is gone",
  });
  assert.equal(
    commandVerdict(undefined, { ...at, seen: true, synced: false }),
    undefined,
    "a watch not yet listed knows nothing",
  );
  const ran = commandView({ metadata: { name: "c" }, status: { phase: "Succeeded" } });
  assert.equal(commandVerdict(ran, { ...at, sawStart: true })?.started, true);
  // A pod past its timeout that has started is the Effector's to judge, not the timeout's.
  const running = commandView({ metadata: { name: "c" }, status: { phase: "Running" } });
  assert.equal(commandVerdict(running, { ...at, now: 120_000 }), undefined);
});

// --- The id of a command --------------------------------------------------------------------------

test("two Machines of a run with a command at one slot name write two ids, and each is the id that `jr2 up`'s walk gives (ADR-0068)", async () => {
  const own = makeKeyCert();
  const pods = new FakeCommandPods();
  const rig = pinnedRig(own.publicKey, tlsEffector(own, {}).connect, pods);
  const first = machineOf(credentialed(sandboxEffectorPort));
  const second = machineOf(credentialed(sandboxEffectorPort));
  const root = setup({ actors: { first, second } }).createMachine({
    id: "root",
    type: "parallel",
    states: { a: { invoke: { src: "first" } }, b: { invoke: { src: "second" } } },
  }) as unknown as AnyStateMachine;
  const host = new RunHost({ store: await mkStore(), ...rig.host });
  host.register({ name: "fx", machine: root, provide: () => ({}) });
  const { runId } = await host.start("fx");
  for (const at of ["a", "b"]) host.sendToGate(runId, `0.root.${at}.start`, { type: "go" });
  await waitFor(() => pods.created.length === 2);
  const written = [...pods.objects.values()].map((o) => o.spec["command"] as string).sort();

  await host.stop(runId);

  const walked = placedEffectsOf(root)
    .filter((e) => e.name === "deploy")
    .map((e) => assemblyCommandId({ route: e.route, slot: e.name }))
    .sort();
  assert.equal(new Set(walked).size, 2, "one slot name, two commands");
  assert.deepEqual(written, walked);
});
