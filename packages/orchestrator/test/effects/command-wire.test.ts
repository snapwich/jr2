// A `command` of the Sandbox, and the cut of a `worktree()`, over the whole wire (ADR-0058, ADR-0067), with
// no cluster and no socket: the Effect as an author writes it, the real run host with the pinned config of
// its placement, the mutual TLS, the Harness's own listener for the Orchestrator, its routes, and its
// `ExecCalls` with a real program, or its `Execs` with the real step of the cut on a real clone. Each other
// test of these Effects puts a fake in one of these places, so a fault between two of them shows only here
// and on a cluster.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assign, type AnyStateMachine } from "xstate";
import { z } from "zod";
import { harnessApp } from "@jr2/harness/app";
import { orchestratorListener } from "@jr2/harness/custodian-wire";
import { cutStepOf } from "@jr2/harness/cut-step";
import { Execs } from "@jr2/harness/exec";
import { ExecCalls } from "@jr2/harness/exec-calls";
import { testChildren } from "@jr2/harness/test-children";
import { makeKeyCert } from "@jr2/agent-protocol/key-cert";
import { pinnedFetch } from "@jr2/agent-protocol/pinned-tls";
import { jr2Setup } from "../../src/authoring/setup.ts";
import { placementKey } from "../../src/cluster/placement-key.ts";
import { command, commandWith } from "../../src/effects/command-effect.ts";
import { arg, type CommandOutput } from "../../src/effects/effect.ts";
import { RunHost, type RunFeedEvent } from "../../src/runs/run-host.ts";
import { createExecPort } from "../../src/turns/harness-client.ts";
import { defineEvent } from "../../src/turns/define-event.ts";
import { worktreeWith, type WorktreeOutput } from "../../src/effects/worktree.ts";
import { harnessWireOf } from "../../src/turns/harness-transport.ts";
import { fakeWorkspace, handles, ran } from "../_effects.ts";
import { mkStore, waitFor } from "../_fixtures.ts";
import { linkedPair } from "../_tls-pair.ts";

const go = defineEvent({ name: "go", input: z.object({ text: z.string() }) });
type Ctx = { text?: string; result?: CommandOutput; fault?: string };

/** The Harness of the Workspace `ws-1`, as its Custodian serves it, and a run host that dials it. */
async function rig(machine: AnyStateMachine, work: string, execs?: Execs) {
  const own = makeKeyCert();
  const orchestrator = placementKey(Buffer.alloc(32, 7), "ws-1");
  const app = harnessApp({
    runSubmissionFor: () => async () => {},
    calls: new ExecCalls({ children: testChildren({ work }), workRoot: work }),
    ...(execs !== undefined ? { execs } : {}),
    longPollMs: 1_000,
  });
  const { tls } = orchestratorListener({
    own,
    orchestratorKey: orchestrator.publicKey,
    fetch: (request) => app.fetch(request),
  });
  const connect = () => {
    const [server, client] = linkedPair();
    tls.emit("connection", server);
    return client;
  };
  const store = await mkStore();
  /** An Orchestrator on the same store and the same Harness: the first one, or the next one after a restart. */
  const boot = () => {
    const host = new RunHost({
      store,
      harnessPinned: () => ({ own: orchestrator, harnessKey: own.publicKey, connect }),
    });
    host.register({ name: "wire", machine, provide: () => ({}) });
    return host;
  };
  const host = boot();
  const { runId } = await host.start("wire");
  const feed: RunFeedEvent[] = [];
  host.subscribe(runId, (event) => feed.push(event));
  return { host, runId, feed, boot };
}

test("a command of the Sandbox runs over the real wire: argv, env and stdin go in, stdout and stderr come back apart", async () => {
  const work = mkdtempSync(join(tmpdir(), "jr2-wire-"));
  const code = `let all = ""; process.stdin.on("data", (d) => (all += d)).on("end", () => {
    process.stdout.write(JSON.stringify([process.argv[1], process.env.CI, all]));
    process.stderr.write("words é"); process.exitCode = 3; });`;
  const machine = jr2Setup({
    types: {} as { context: Ctx },
    events: [go],
    actors: {
      ws: fakeWorkspace(handles({})),
      check: command([process.execPath, "-e", code, arg("text")], { env: { CI: "yes" }, stdin: "in é\n" }),
    },
  }).createMachine({
    id: "wire",
    context: {},
    invoke: { src: "ws" },
    initial: "waiting",
    states: {
      waiting: {
        invoke: { src: "gate", id: "start" },
        on: { go: { target: "checking", actions: assign({ text: ({ event }) => event.text }) } },
      },
      checking: {
        invoke: {
          src: "check",
          input: ({ context }) => ({ text: context.text! }),
          onDone: { target: "done", actions: assign({ result: ({ event }) => event.output }) },
          onError: { target: "done", actions: assign({ fault: ({ event }) => (event.error as Error).message }) },
        },
      },
      done: {},
    },
  });
  const { host, runId, feed } = await rig(machine, work);
  host.sendToGate(runId, "start", { type: "go", text: "a; $(id) | cat" });
  await waitFor(() => host.status(runId)?.value === "done");
  const { result, fault } = host.status(runId)?.context as Ctx;
  assert.equal(fault, undefined);
  assert.deepEqual(result, ran(3, JSON.stringify(["a; $(id) | cat", "yes", "in é\n"]), "words é"));
  const wrote = feed.flatMap((e) => (e.kind === "effect" && e.stage === "output" ? [e.text ?? ""] : [])).join("");
  assert.ok(wrote.includes("words é"), `the stream goes to the feed: ${JSON.stringify(feed)}`);
  await host.stop(runId);
});

test("a command of the Sandbox with `tail: 0`: nothing that it writes is on the feed or in the output, also after a restart of the Orchestrator (ADR-0067)", async () => {
  const work = mkdtempSync(join(tmpdir(), "jr2-wire-"));
  const code = `const fs = require("node:fs");
    process.stdout.write("words of stdout\\n"); process.stderr.write("words of stderr\\n"); fs.writeFileSync("wrote", "");
    setInterval(() => { if (fs.existsSync("go-on")) { console.log("words of the end"); process.exit(3); } }, 20);`;
  const machine = jr2Setup({
    types: {} as { context: Ctx },
    events: [go],
    actors: { ws: fakeWorkspace(handles({})), check: command([process.execPath, "-e", code], { tail: 0 }) },
  }).createMachine({
    id: "wire",
    context: {},
    invoke: { src: "ws" },
    initial: "waiting",
    states: {
      waiting: { invoke: { src: "gate", id: "start" }, on: { go: "checking" } },
      checking: {
        invoke: {
          src: "check",
          onDone: { target: "done", actions: assign({ result: ({ event }) => event.output }) },
          onError: { target: "done", actions: assign({ fault: ({ event }) => (event.error as Error).message }) },
        },
      },
      done: {},
    },
  });
  for (const restart of [false, true]) {
    for (const file of ["wrote", "go-on"]) rmSync(join(work, file), { force: true });
    const { host: first, runId, feed, boot } = await rig(machine, work);
    first.sendToGate(runId, "start", { type: "go", text: "" });
    await waitFor(() => existsSync(join(work, "wrote")));
    let host = first;
    if (restart) {
      await first.stop(runId);
      host = boot();
      await host.restore();
      host.subscribe(runId, (event) => feed.push(event));
    }
    writeFileSync(join(work, "go-on"), "");
    await waitFor(() => host.status(runId)?.value === "done");
    const { result, fault } = host.status(runId)?.context as Ctx;
    assert.equal(fault, undefined);
    assert.deepEqual(result, ran(3, "", ""));
    const own = feed.filter((e) => e.kind === "effect" && e.slot === "check");
    assert.deepEqual(
      own.map((e) => (e.kind === "effect" ? e.stage : undefined)),
      ["started", "settled"],
    );
    // The line of the start has the argv, so the words are looked for after it.
    assert.ok(!JSON.stringify(own.slice(1)).includes("words of"), JSON.stringify(own));
    await host.stop(runId);
  }
});

/** The `Execs` of a Harness whose Sandbox has `/work` at `work`. The Orchestrator names each Worktree below `/work`, which
 * a test cannot make on its host, so the folder is changed in the request and changed back in the answer. */
function execsAt(work: string): Execs {
  const children = testChildren({ work });
  // What `proxy` tells of the fetches: each read sees one more fetch, and it reached the remote.
  let count = 0;
  const at = "2026-12-05T09:30:00Z";
  const fetches = async () => {
    const result = { seq: ++count, at, freshness: "fresh" as const, lastFetched: at, status: 200 };
    return [{ slot: "app", url: "", identity: "", count, results: [result] }];
  };
  const cut = cutStepOf(children, { workRoot: work, gitLfs: "/nonexistent/git-lfs", fetches });
  const execs = new Execs({
    children,
    steps: {
      cut: async (req, signal) => {
        const argv = req.argv.map((a) => a.replaceAll('"/work/', `"${work}/`));
        return (await cut({ ...req, argv }, signal)).replaceAll(`"${work}/`, '"/work/');
      },
    },
  });
  const start = execs.start.bind(execs);
  execs.start = (id, req) => start(id, { ...req, cwd: work });
  return execs;
}

test("the cut of a Worktree over the real wire: the feed has its start and its end, and no output event, `ready` or `refused` (ADR-0067)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jr2-wire-"));
  const work = join(dir, "work");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main", join(dir, "seed"));
  git("-C", join(dir, "seed"), "commit", "-q", "--allow-empty", "-m", "first");
  const head = git("-C", join(dir, "seed"), "rev-parse", "HEAD");
  git("clone", "-q", join(dir, "seed"), join(work, "app", "default"));
  // `worktree()`, with no carrier: no cut here is at a Handoff.
  const cut = (expect: "new" | "existing") =>
    worktreeWith((endpoint, pinned) => createExecPort({ baseUrl: endpoint, ...harnessWireOf(pinned) }), { expect });
  const machine = jr2Setup({
    types: {} as { context: { made?: WorktreeOutput; refused?: WorktreeOutput; fault?: string } },
    events: [go],
    actors: {
      ws: fakeWorkspace({ ...handles(), bases: { app: "main" } }),
      cut: cut("new"),
      missing: cut("existing"),
    },
  }).createMachine({
    id: "wire",
    context: {},
    invoke: { src: "ws" },
    initial: "waiting",
    states: {
      waiting: { invoke: { src: "gate", id: "start" }, on: { go: "cutting" } },
      cutting: {
        invoke: {
          src: "cut",
          input: { path: "/work/app/fix", branch: "fix" },
          onDone: { target: "refusing", actions: assign({ made: ({ event }) => event.output }) },
          onError: { target: "done", actions: assign({ fault: ({ event }) => (event.error as Error).message }) },
        },
      },
      refusing: {
        invoke: {
          src: "missing",
          input: { path: "/work/app/other", branch: "other" },
          onDone: { target: "done", actions: assign({ refused: ({ event }) => event.output }) },
          onError: { target: "done", actions: assign({ fault: ({ event }) => (event.error as Error).message }) },
        },
      },
      done: {},
    },
  });
  const { host, runId, feed } = await rig(machine, work, execsAt(work));
  host.sendToGate(runId, "start", { type: "go", text: "" });
  await waitFor(() => host.status(runId)?.value === "done");
  const { made, refused, fault } = host.status(runId)?.context as Record<string, WorktreeOutput> & { fault?: string };
  assert.equal(fault, undefined);
  assert.equal(made?.outcome, "ready", JSON.stringify(made));
  assert.equal(made.outcome === "ready" && made.head, head);
  assert.ok(existsSync(join(work, "app", "fix", ".git")), "the real cut made the Worktree");
  assert.equal(refused?.outcome, "refused", JSON.stringify(refused));
  for (const [slot, output] of [
    ["cut", made],
    ["missing", refused],
  ] as const) {
    const own = feed.flatMap((e) => (e.kind === "effect" && e.slot === slot ? [e] : []));
    assert.deepEqual(
      own.map((e) => e.stage),
      ["started", "settled"],
      JSON.stringify(own),
    );
    assert.deepEqual(own[1]!.output, output, "the end has the answer");
  }
  await host.stop(runId);
});

test("a state that exits ends its command over the real wire: the program is gone", async () => {
  const work = mkdtempSync(join(tmpdir(), "jr2-wire-"));
  const started = join(work, "started");
  // It marks its pid, and then lives until something kills it.
  const code = `require("node:fs").writeFileSync("started", String(process.pid)); setInterval(() => {}, 1e3);`;
  const machine = jr2Setup({
    types: {} as { context: Ctx },
    events: [go],
    actors: { ws: fakeWorkspace(handles({})), wait: command([process.execPath, "-e", code]) },
  }).createMachine({
    id: "wire",
    context: {},
    invoke: { src: "ws" },
    initial: "running",
    states: {
      running: { invoke: [{ src: "wait" }, { src: "gate", id: "start" }], on: { go: "left" } },
      left: {},
    },
  });
  const { host, runId } = await rig(machine, work);
  await waitFor(() => existsSync(started) && readFileSync(started, "utf8") !== "");
  const pid = Number(readFileSync(started, "utf8"));
  process.kill(pid, 0);
  host.sendToGate(runId, "start", { type: "go", text: "" });
  await waitFor(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  });
  assert.equal(host.status(runId)?.value, "left");
  await host.stop(runId);
});

test("an error of jr2's own client before it dials is a defect: the state takes onError, and no word says that the start may have reached the Harness (ADR-0067)", async () => {
  // The two keys of a placement, and a connection that nobody may ask for.
  const own = makeKeyCert();
  const dials: string[] = [];
  const wire = pinnedFetch({
    own,
    peerKey: own.publicKey,
    connect: (host) => {
      dials.push(host);
      throw new Error("dialed");
    },
  });
  // The Harness answers each other request, and knows no call.
  const wrong = {
    "a body of a type that the client does not send": (url: string, init: RequestInit) =>
      wire(url, { ...init, body: new Blob(["x"]) }),
    "an url of another scheme": (url: string, init: RequestInit) => wire(url.replace("https:", "http:"), init),
  };
  const only = (send: (url: string, init: RequestInit) => Promise<Response>) =>
    (async (url: string, init: RequestInit) =>
      init.method === "POST" ? send(url, init) : new Response(null, { status: 404 })) as typeof fetch;
  for (const [what, send] of Object.entries(wrong)) {
    const port = createExecPort({ baseUrl: "https://10.0.0.1:8443", fetch: only(send) });
    const machine = jr2Setup({
      types: {} as { context: Ctx },
      actors: { ws: fakeWorkspace(handles({})), check: commandWith(() => port, ["true"]) },
    }).createMachine({
      id: "wire",
      context: {},
      invoke: { src: "ws" },
      initial: "checking",
      states: {
        checking: {
          invoke: {
            src: "check",
            onDone: { target: "done", actions: assign({ result: ({ event }) => event.output }) },
            onError: { target: "done", actions: assign({ fault: ({ event }) => (event.error as Error).message }) },
          },
        },
        done: {},
      },
    });
    const host = new RunHost({ store: await mkStore() });
    host.register({ name: "wire", machine, provide: () => ({}) });
    const { runId } = await host.start("wire");
    await waitFor(() => host.status(runId)?.value === "done");
    const { result, fault } = host.status(runId)?.context as Ctx;
    assert.equal(result, undefined, what);
    assert.match(fault ?? "", /could not make the request/, what);
    await host.stop(runId);
  }
  assert.deepEqual(dials, []);
});
