// A Script with `pin: true` over its whole path, with no cluster (ADR-0068, ADR-0090): what script-in-sandbox.test.ts has of
// the Orchestrator and of the pod of the function, and here the routes of the REAL Effector: `TestScriptsPeer` of
// packages/custodian runs as a process, with the mutual TLS of the Effector, its routes, its runner, git, and a real guest
// agent for each Command object. The API server, the operator and the Command objects are fakes.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { connect as dial, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { assign, type AnyStateMachine } from "xstate";
import { z } from "zod";
import { jr2Setup } from "../../src/authoring/setup.ts";
import { placementKey } from "../../src/cluster/placement-key.ts";
import type { CommandAsk } from "../../src/effects/command-pods.ts";
import type { EffectMarker } from "../../src/effects/effect.ts";
import { commandWith } from "../../src/effects/command-effect.ts";
import { createEffectorClient, pinnedEffectorTransport, SCRIPT_CLONE } from "../../src/effects/effector-wire.ts";
import { secret } from "../../src/effects/http-parts.ts";
import { script } from "../../src/effects/script-effect.ts";
import { worktreeWith } from "../../src/effects/worktree.ts";
import type { RunFeedEvent } from "../../src/runs/run-host.ts";
import { defineEvent } from "../../src/turns/define-event.ts";
import { FakeCommandPods } from "../_commands.ts";
import { fakeWorkspace, handles, readyCuts } from "../_effects.ts";
import { fakeKube } from "../_fake-kube.ts";
import { waitFor } from "../_fixtures.ts";
import { functionRig } from "../_function-host.ts";
import { attribute, telemetry } from "../_telemetry.ts";
import { ASSEMBLY, writeAssembly } from "./_orchestrator.ts";
import { CHARTED, chartedMachine } from "./_chart-machine.ts";
import { podProcesses } from "./_pod-processes.ts";

const CUSTODIAN = fileURLToPath(new URL("../../../custodian/", import.meta.url));
/** The Worktree of the Go side's folder (`gittest.NewPod`). */
const WORKTREE = "/work/app/jr2-run-1";
type Ctx = { result?: unknown; fault?: string };
type Peer = { peer: string; key: string; tip: string; clone: string };

const never = async (): Promise<never> => assert.fail("the Orchestrator calls no function");
const leave = defineEvent({ name: "leave", input: z.object({}) });
const orchestrator = placementKey(Buffer.alloc(32, 7), "ws-1");

let built: string | undefined;
/** The test program of the Go package. `go test` itself gives it no stdin. */
function peerProgram(): string {
  if (built === undefined) {
    built = join(mkdtempSync(join(tmpdir(), "jr2-peer-")), "server.test");
    const made = spawnSync("go", ["test", "-c", "-o", built, "./internal/server"], {
      cwd: CUSTODIAN,
      encoding: "utf8",
    });
    assert.equal(made.status, 0, made.stderr);
  }
  return built;
}

/** The real Effector. `guest`: start the guest agent of the Command pod with this value. */
async function effectorOf(t: TestContext): Promise<Peer & { guest: (value: string) => void }> {
  const peer = spawn(peerProgram(), ["-test.run", "^TestScriptsPeer$"], {
    cwd: join(CUSTODIAN, "internal/server"),
    env: { ...process.env, JR2_SCRIPTS_PEER_KEY: orchestrator.publicKey },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const ended = once(peer, "close");
  t.after(async () => {
    peer.stdin.end();
    await ended;
  });
  const said = new Promise<string>((resolve, reject) => {
    createInterface({ input: peer.stdout }).on("line", (line) => line.startsWith("{") && resolve(line));
    void ended.then(() => reject(new Error("the Effector did not start")));
  });
  return { ...(JSON.parse(await said) as Peer), guest: (value) => void peer.stdin.write(`${value}\n`) };
}

/** The Command objects, and the operator that starts the pod of each one. */
class StartedPods extends FakeCommandPods {
  /** The API server answers nothing. */
  away = false;
  override async release(effect: string): Promise<string[]> {
    if (this.away) throw new Error("the API server is away");
    return super.release(effect);
  }
  readonly #start: (value: string) => void;
  constructor(start: (value: string) => void) {
    super();
    this.#start = start;
  }
  override async create(ask: CommandAsk): Promise<{ name: string; value: string }> {
    const made = await super.create(ask);
    this.#start(made.value);
    return made;
  }
}

/** What a program wrote on the feed, or a command for no number; `whole`: with its command line. */
const wrote = (feed: readonly RunFeedEvent[], program: number | undefined, whole = false): string =>
  feed
    .filter((e): e is EffectMarker => e.kind === "effect" && e.stage === "output" && e.program === program)
    .map((e) => e.text!)
    .filter((text) => whole || !text.startsWith("$ "))
    .join("");

/** Wait until the feed has a text and its last line is `leastMs` old: the ask that follows each part came to the Effector
 * by then, and says that this Orchestrator has it. `mostMs` is for a program that writes steadily: the next part of the
 * Effector comes 200 ms after that ask, and this ends before it. */
async function acknowledged(feed: readonly RunFeedEvent[], has: () => boolean, leastMs = 80, mostMs = Infinity) {
  let length = -1;
  let from = 0;
  await waitFor(() => {
    if (feed.length !== length) [length, from] = [feed.length, Date.now()];
    const old = Date.now() - from;
    return has() && old >= leastMs && old <= mostMs;
  }, 60_000);
}

/** A command that writes a line each 50 ms. */
const steady = commandWith(
  readyCuts,
  ["sh", "-c", 'i=0; while [ ! -e ../go-on ]; do i=$((i+1)); echo "line $i"; sleep 0.05; done; echo end'],
  { secrets: { TOKEN: secret("jira") } },
);

/** A command with the secret of the real Effector, which writes it to stdout in two parts and to stderr whole. */
const telling = commandWith(
  readyCuts,
  [
    "sh",
    "-c",
    'a=$(printf %.9s "$TOKEN"); printf "first=$a"; sleep 0.5; echo "${TOKEN#$a}"; echo "err=$TOKEN" >&2; ' +
      "echo waits; while [ ! -e ../go-on ]; do sleep 0.05; done; echo end",
  ],
  { secrets: { TOKEN: secret("jira") } },
);

/** What the program writes: the secret in two forms that the scrubber does not know, one on each stream. */
const CHANGED = `printf 'rev=%s\\n' "$(printf %s "$TOKEN" | rev)"; printf %s "$TOKEN" | tr a-z b-za >&2; `;
/** A command with the secret of the real Effector that writes it in those forms, with no tail. */
const silent = commandWith(
  readyCuts,
  ["sh", "-c", `${CHANGED}: > ../wrote; while [ ! -e ../go-on ]; do sleep 0.05; done; echo end; exit 3`],
  { secrets: { TOKEN: secret("jira") }, tail: 0 },
);

/** The lines of that command on a feed. */
const ofSilent = (feed: readonly RunFeedEvent[]): EffectMarker[] =>
  feed.filter((e): e is EffectMarker => e.kind === "effect" && e.slot === "silent");

/** No form of the secret that `silent` writes is in `value`, and not the secret itself. */
function hasNoSecret(value: unknown): void {
  const plain = "the-jira-secret-value";
  const next = plain.replace(/[a-z]/g, (c) => (c === "z" ? "a" : String.fromCharCode(c.charCodeAt(0) + 1)));
  for (const form of [plain, [...plain].reverse().join(""), next]) {
    assert.ok(!JSON.stringify(value).includes(form), form);
  }
}

const commands: Record<string, unknown> = { telling, steady, silent };

const bodyOf = (key: string, sha: string, worktree: string): AnyStateMachine =>
  jr2Setup({
    types: {} as { context: Ctx },
    events: [leave],
    actors: {
      ws: fakeWorkspace({ ...handles(), bindings: { app: "https://github.com/ourorg/app.git" } }),
      cut: worktreeWith(readyCuts),
      [key]: (commands[key] ?? script(never, { output: z.any(), pin: true })) as never,
    },
  }).createMachine({
    id: "m",
    context: {},
    invoke: { src: "ws" },
    // No cut makes the default Worktree.
    initial: worktree === WORKTREE ? "cutting" : "running",
    states: {
      cutting: { invoke: { src: "cut", input: { path: WORKTREE, branch: "jr2/run-1" }, onDone: "running" } },
      running: {
        invoke: [
          { src: "gate", id: "leave" },
          {
            src: key,
            input: key in commands ? { worktree } : { worktree, sha },
            onDone: { target: "done", actions: assign({ result: ({ event }: any) => event.output }) },
            onError: { target: "done", actions: assign({ fault: ({ event }: any) => event.error.message }) },
          },
        ],
        on: { leave: "left" },
      },
      done: { type: "final" },
      left: { type: "final" },
    },
    output: ({ context }: { context: Ctx }) => context,
  } as never) as unknown as AnyStateMachine;

const machineOf = (key: string, sha: string, worktree: string): AnyStateMachine =>
  jr2Setup({ types: {} as { context: Ctx }, actors: { body: bodyOf(key, sha, worktree) } }).createMachine({
    id: "outer",
    context: {},
    initial: "running",
    states: {
      running: {
        invoke: { src: "body", onDone: { target: "done", actions: assign(({ event }: any) => event.output) } },
      },
      done: {},
    },
  } as never) as unknown as AnyStateMachine;

/** The process is no more. */
const isGone = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};

async function rigOf(
  t: TestContext,
  key: string,
  worktree: string = WORKTREE,
  { of, workflow } = { of: machineOf, workflow: "scripts" },
) {
  const seen = telemetry();
  const effector = await effectorOf(t);
  const machine = of(key, effector.tip, worktree);
  const dir = mkdtempSync(join(tmpdir(), "jr2-run-pod-"));
  const root = join(dir, ".jr2", "assemblies", ASSEMBLY);
  mkdirSync(root, { recursive: true });
  writeAssembly(root);
  const kube = fakeKube();
  const { pods, connect } = podProcesses(t, kube);
  const commands = new StartedPods(effector.guest);
  const [host, port] = effector.peer.split(":") as [string, string];
  /** The connections of the Orchestrator that runs now. */
  let wires = { cut: false, open: new Set<Socket>() };
  /** Each path of a request with bytes: the streams, and the calls of a Script. */
  const asked: string[] = [];
  const transportOf = () => {
    const mine = wires;
    const transport = pinnedEffectorTransport({
      own: orchestrator,
      address: () => "10.0.0.9",
      effectorKey: () => effector.key,
      connect: () => {
        const socket = dial(Number(port), host);
        if (mine.cut) socket.destroy(new Error("the Orchestrator ended"));
        else mine.open.add(socket);
        return socket;
      },
    });
    const sendBytes: typeof transport.sendBytes = (...request) => {
      asked.push(request[2]);
      return transport.sendBytes(...request);
    };
    return { ...transport, sendBytes };
  };
  /** From now nothing of the Orchestrator that runs now gets to the Effector, as when its process ends. */
  const cutOff = (): void => {
    const old = wires;
    wires = { cut: false, open: new Set() };
    old.cut = true;
    for (const socket of old.open) socket.destroy();
  };
  const rig = await functionRig(
    t,
    machine,
    undefined,
    { dir, kube, connect },
    {
      tap: seen.tap,
      commandPods: commands,
      effector: () => ({ placement: "sandbox", service: "the custodian of ws-1", transport: transportOf() }),
    },
  );
  const boot = () => {
    const next = rig.boot();
    next.host.register({ name: workflow, machine, provide: () => ({}), assembly: ASSEMBLY });
    return next;
  };
  return { ...rig, seen, boot, pods, commands, effector, cutOff, asked, transport: transportOf };
}

test("$.cwd of a pinned Script is the path that packages/custodian states", () => {
  const { clone } = JSON.parse(readFileSync(join(CUSTODIAN, "testdata/script-clone.json"), "utf8")) as Peer;
  assert.equal(SCRIPT_CLONE, clone);
});

test("a pinned Script runs its programs and its file calls in a Command pod, on the commit of its input", async (t) => {
  const rig = await rigOf(t, "pinned");
  const { host, start, feed } = rig.boot();
  const runId = await start("scripts");
  await waitFor(() => host.status(runId)?.value === "done", 60_000);
  const { result, fault } = host.status(runId)!.context as Ctx;
  assert.equal(fault, undefined);
  const value = {
    sha: rig.effector.tip,
    cwd: SCRIPT_CLONE,
    head: rig.effector.tip,
    readme: "# app\n",
    said: ["writtené", "1\n"],
    failed: [4, "broken\n"],
    missing: 127,
    outside: "EACCES",
    there: [true, false],
  };
  assert.deepEqual(result, { outcome: "returned", value });
  assert.deepEqual(
    host.status(runId)!.functions![0]!.programs!.map(({ program, outcome, code }) => [program, outcome, code]),
    [
      ["git", "exited", 0],
      ["sh", "exited", 0],
      ["sh", "exited", 4],
      ["no-such-program", "not-started", undefined],
    ],
  );
  // The feed has each command line, and then what the program wrote, also of the streams that the function did not read.
  const lines = [1, 2, 3, 4, 5].map((n) => wrote(feed, n, true));
  assert.equal(
    lines.find((l) => l.startsWith("$ git")),
    `$ git rev-parse HEAD\n${rig.effector.tip}\n`,
  );
  assert.ok(
    lines.some((l) => l.startsWith("$ sh") && l.endsWith("\nbroken\n")),
    JSON.stringify(lines),
  );
  // The metrics and the spans (ADR-0087).
  const ends = { "workflow=scripts,outcome=exited": 3, "workflow=scripts,outcome=not-started": 1 };
  assert.deepEqual(rig.seen.series("jr2_script_programs_ended"), ends);
  assert.deepEqual(rig.seen.series("jr2_script_pods_taken"), { "result=new": 1 });
  const effect = rig.seen.named("effect script")[0]!;
  assert.equal(attribute(effect, "jr2.script.programs"), 4);
  assert.deepEqual(
    rig.seen.named("program").map((s) => [s.parentSpanId, attribute(s, "jr2.program.code")]),
    [0, 0, 4, undefined].map((code) => [effect.spanId, code]),
  );
  // One Command object, which names the slot and the Effect, and it goes at the end.
  const [created, ...others] = rig.commands.created;
  assert.deepEqual(others, []);
  assert.equal(created!.slot, "pinned");
  assert.equal(created!.workspace, "ws-1");
  await waitFor(() => rig.commands.live().length === 0);
});

test("a pinned Script on the default Worktree needs no cut: the commit reaches the Command pod by its id", async (t) => {
  const rig = await rigOf(t, "pinned", "/work/app/default");
  const { host, start } = rig.boot();
  const runId = await start("scripts");
  await waitFor(() => host.status(runId)?.value === "done", 60_000);
  const { result, fault } = host.status(runId)!.context as { result: any; fault?: string };
  assert.equal(fault, undefined);
  assert.equal(result.outcome, "returned", JSON.stringify(result));
  assert.equal(result.value.head, rig.effector.tip);
});

test("a pinned Script that a Chart invokes runs on the commit that the Chart gives", async (t) => {
  const of = (key: string, sha: string, worktree: string): AnyStateMachine => {
    const chart = `
initial = "running"
[states.running.invoke]
src = "${key}"
[states.running.invoke.input]
worktree = "${worktree}"
sha = "{{input.sha}}"
[[states.running.invoke.onDone]]
guard = "jr2.returned"
target = "good"
actions = [{ type = "set", path = "got", from = "{{event.output}}" }]
[[states.running.invoke.onDone]]
target = "good"
actions = [{ type = "set", path = "got", from = "not returned" }]
[states.good]
type = "final"
[output]
got = "{{context.got}}"
`;
    const ws = fakeWorkspace({ ...handles(), bindings: { app: "https://github.com/ourorg/app.git" } });
    return chartedMachine(ws, chart, { sha });
  };
  const rig = await rigOf(t, "pinned", "/work/app/default", { of, workflow: CHARTED });
  const { host, start } = rig.boot();
  const runId = await start(CHARTED);
  await waitFor(() => host.status(runId)?.value === "done", 60_000);
  const sha = rig.effector.tip;
  assert.deepEqual((host.status(runId)!.context as Ctx).result, {
    outcome: "done",
    output: { got: { outcome: "returned", value: { sha, head: sha, cwd: SCRIPT_CLONE } } },
  });
  const { slot, child } = host.status(runId)!.functions![0]!;
  assert.deepEqual([slot, child], ["pinned", "0.outer.running/body"]);
  await waitFor(() => rig.commands.live().length === 0);
});

test("a restart of the Orchestrator while a pinned Script runs: the next one follows the program, with no second pod and no second start", async (t) => {
  const rig = await rigOf(t, "waits");
  const pid = join(rig.effector.clone, "pid");
  const first = rig.boot();
  const runId = await first.start("scripts");
  await waitFor(() => existsSync(pid), 60_000);
  await acknowledged(first.feed, () => wrote(first.feed, 2) === "here\n");
  const saved = JSON.stringify((await rig.store.load(runId))!.snapshot);
  assert.ok(
    saved.includes('"opened":true') && !saved.includes(rig.commands.created[0]!.value),
    "the value is on no row",
  );
  first.functions.stop();
  await first.host.stop(runId);
  const next = rig.boot();
  await next.host.restore();
  const feed: RunFeedEvent[] = [];
  next.host.subscribe(runId, (event) => feed.push(event));
  writeFileSync(join(rig.effector.clone, "go-on"), "");
  await waitFor(() => next.host.status(runId)?.value === "done", 60_000);
  assert.deepEqual((next.host.status(runId)!.context as Ctx).result, {
    outcome: "returned",
    value: "here\none\ntwo\n",
  });
  assert.equal(wrote(feed, 2), "one\ntwo\n", "the feed of the next one goes on where the first one was");
  assert.equal(rig.commands.created.length, 1);
  assert.equal(rig.pods.length, 1);
});

test("the exit of the state ends the program of a pinned Script, and its Command object goes", async (t) => {
  const rig = await rigOf(t, "waits");
  const file = join(rig.effector.clone, "pid");
  const { host, start } = rig.boot();
  const runId = await start("scripts");
  await waitFor(() => existsSync(file) && readFileSync(file, "utf8") !== "", 60_000);
  const pid = Number(readFileSync(file, "utf8"));
  process.kill(pid, 0);
  host.sendToGate(runId, "0.outer.running.leave", { type: "leave" });
  await waitFor(() => isGone(pid));
  await waitFor(() => rig.commands.live().length === 0);
  // The Script had a program before that one.
  const ends = { "workflow=scripts,outcome=exited": 1, "workflow=scripts,outcome=aborted": 1 };
  assert.deepEqual(rig.seen.series("jr2_script_programs_ended"), ends);
});

test("an Orchestrator that ends between the exit of the state and the end of a pinned Script: the next one ends its program at the Effector", async (t) => {
  const rig = await rigOf(t, "waits");
  const file = join(rig.effector.clone, "pid");
  const first = rig.boot();
  const runId = await first.start("scripts");
  await waitFor(() => existsSync(file) && readFileSync(file, "utf8") !== "", 60_000);
  const pid = Number(readFileSync(file, "utf8"));
  // A failure of this test leaves no program.
  t.after(() => void (isGone(pid) || process.kill(pid, "SIGKILL")));
  rig.cutOff();
  rig.commands.away = true;
  first.host.sendToGate(runId, "0.outer.running.leave", { type: "leave" });
  await waitFor(() => first.host.status(runId)!.value === "done");
  first.functions.stop();
  await first.host.stop(runId);
  assert.equal(isGone(pid), false);

  // The fake objects have no pod to delete, so only the Effector can end the program here.
  rig.commands.away = false;
  await rig.boot().host.restore();
  await waitFor(() => isGone(pid));
  await waitFor(() => rig.commands.live().length === 0);
});

test("a command with a secret in a Command pod: the feed has what it writes while it runs, with no secret, and the next Orchestrator goes on there", async (t) => {
  const rig = await rigOf(t, "telling");
  const first = rig.boot();
  const runId = await first.start("scripts");
  const said = "first=[secret:jira]\n";
  const parts = [said, "err=[secret:jira]\n", "waits\n"];
  await acknowledged(first.feed, () => parts.every((part) => wrote(first.feed, undefined).includes(part)));
  assert.equal(wrote(first.feed, undefined).length, parts.join("").length);
  assert.notEqual(first.host.status(runId)?.value, "done", "the command still runs");
  first.functions.stop();
  await first.host.stop(runId);

  const next = rig.boot();
  await next.host.restore();
  const feed: RunFeedEvent[] = [];
  next.host.subscribe(runId, (event) => feed.push(event));
  writeFileSync(join(rig.effector.clone, "..", "go-on"), "");
  await waitFor(() => next.host.status(runId)?.value === "done", 60_000);
  assert.equal(wrote(feed, undefined), "end\n");
  const { result, fault } = next.host.status(runId)!.context as { result: any; fault?: string };
  assert.equal(fault, undefined);
  assert.deepEqual(
    [result.outcome, result.code, result.stdout, result.stderr],
    ["exited", 0, `${said}waits\nend\n`, "err=[secret:jira]\n"],
  );
  assert.ok(!JSON.stringify([first.feed, feed]).includes("the-jira-secret-value"));
});

test("a command with `tail: 0` in a Command pod: nothing that it writes leaves its Effector, and the feed has its start and its end", async (t) => {
  const rig = await rigOf(t, "silent");
  const { host, start, feed } = rig.boot();
  const runId = await start("scripts");
  await waitFor(() => existsSync(join(rig.effector.clone, "..", "wrote")), 60_000);
  assert.deepEqual(rig.asked, [], "the Orchestrator asks for no stream");
  // The Effector itself has no stream to give, whoever asks: the answer is the one for no program.
  const client = createEffectorClient({ transport: rig.transport() });
  const { effect } = ofSilent(feed)[0]!;
  const signal = AbortSignal.timeout(10_000);
  const found = await client.find(effect, signal);
  assert.equal(found?.state, "running");
  assert.equal(await client.stream(found!.replica, effect, 0, signal), undefined);
  writeFileSync(join(rig.effector.clone, "..", "go-on"), "");
  await waitFor(() => host.status(runId)?.value === "done", 60_000);
  const { result, fault } = host.status(runId)!.context as { result: any; fault?: string };
  assert.equal(fault, undefined);
  assert.deepEqual([result.outcome, result.code, result.stdout, result.stderr], ["exited", 3, "", ""]);
  const own = ofSilent(feed);
  assert.deepEqual(
    own.map((e) => e.stage),
    ["started", "settled"],
  );
  assert.deepEqual(own.at(-1)!.output, result);
  hasNoSecret(feed);
});

test("a restart of the Orchestrator while a command with `tail: 0` runs in a Command pod: the next one asks for no stream, and the feeds have the start and the end", async (t) => {
  const rig = await rigOf(t, "silent");
  const first = rig.boot();
  const runId = await first.start("scripts");
  await waitFor(() => existsSync(join(rig.effector.clone, "..", "wrote")), 60_000);
  rig.cutOff();
  first.functions.stop();
  await first.host.stop(runId);

  const next = rig.boot();
  await next.host.restore();
  const feed: RunFeedEvent[] = [];
  next.host.subscribe(runId, (event) => feed.push(event));
  writeFileSync(join(rig.effector.clone, "..", "go-on"), "");
  await waitFor(() => next.host.status(runId)?.value === "done", 60_000);
  const { result, fault } = next.host.status(runId)!.context as { result: any; fault?: string };
  assert.equal(fault, undefined);
  assert.deepEqual([result.outcome, result.code, result.stdout, result.stderr], ["exited", 3, "", ""]);
  assert.deepEqual(rig.asked, []);
  const stages = (of: readonly RunFeedEvent[]) => ofSilent(of).map((e) => e.stage);
  assert.deepEqual([stages(first.feed), stages(feed)], [["started"], ["settled"]]);
  hasNoSecret([first.feed, feed, rig.seen.spans, next.host.status(runId)]);
});

test("the exit of the state while a command with `tail: 0` runs in a Command pod: the feed has the word of jr2 on the stop, and nothing of the program", async (t) => {
  const rig = await rigOf(t, "silent");
  const { host, start, feed } = rig.boot();
  const runId = await start("scripts");
  await waitFor(() => existsSync(join(rig.effector.clone, "..", "wrote")), 60_000);
  host.sendToGate(runId, "0.outer.running.leave", { type: "leave" });
  const own = () => ofSilent(feed);
  await waitFor(() => own().some((e) => e.stage === "aborted" && e.text?.includes("stopped it")), 60_000);
  assert.deepEqual(
    own().map((e) => e.stage),
    ["started", "aborted", "aborted"],
  );
  assert.deepEqual(rig.asked, []);
  hasNoSecret([feed, rig.seen.spans]);
});

test("a command that writes steadily: the feeds of an Orchestrator and of the next one have each line one time", async (t) => {
  const rig = await rigOf(t, "steady");
  const first = rig.boot();
  const runId = await first.start("scripts");
  await acknowledged(first.feed, () => wrote(first.feed, undefined).includes("line 30\n"), 80, 160);
  rig.cutOff();
  first.functions.stop();
  await first.host.stop(runId);

  const next = rig.boot();
  await next.host.restore();
  const feed: RunFeedEvent[] = [];
  next.host.subscribe(runId, (event) => feed.push(event));
  writeFileSync(join(rig.effector.clone, "..", "go-on"), "");
  await waitFor(() => next.host.status(runId)?.value === "done", 60_000);
  const lines = (wrote(first.feed, undefined) + wrote(feed, undefined)).split("\n");
  assert.deepEqual(lines, [...Array.from({ length: lines.length - 2 }, (_, i) => `line ${i + 1}`), "end", ""]);
});
