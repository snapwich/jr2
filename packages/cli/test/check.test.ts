// `jr2 check` (ADR-0050): the Instance check of `jr2 up`, with no cluster. The claims are that it
// gives the answer of `jr2 up` — the same refusal lines from the same function — that it reads no
// kube context, and that it runs where `node` alone cannot load a workflow module: an installed
// Instance, whose kit sources are `.ts` files under `node_modules`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { main } from "../src/cli.ts";
import { BEGIN_MARKER, END_MARKER } from "../src/converge/agents-md.ts";
import { commandPodText } from "../src/converge/instance-check.ts";
import type { KubeAdmin } from "../src/kube.ts";
import type { Io } from "../src/output.ts";
import { linkKit } from "./_kit.ts";
import { mkInstalledInstance } from "./support/installed.ts";

const exec = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = join(HERE, "..", "bin", "jr2.js");
const KIT_SRC = pathToFileURL(join(HERE, "..", "..", "orchestrator", "src", "index.ts")).href;

/** The zod that the kit uses, for a fixture's event schema: a temp Instance resolves no bare name. */
const ZOD = import.meta.resolve("zod");
/** The xstate that the kit uses, for a fixture that builds its Machine with xstate's `setup()`. */
const XSTATE = import.meta.resolve("xstate");

/** A Machine whose `on` key names an event that its list does not hold, next to one that it holds.
 * `tsc` accepts it, because `on` takes the listed names and also other keys. `createMachine` refuses
 * it when the module loads. (With no listed event, `tsc` refuses the key itself, TS2353.) */
const UNDECLARED_EVENT =
  `import { defineEvent } from ${JSON.stringify(KIT_SRC)};\nimport { z } from ${JSON.stringify(ZOD)};\n` +
  `const go = defineEvent({ name: "go", input: z.object({}) });\n` +
  `export const machine = jr2Setup({ events: [go] }).createMachine({\n` +
  `  id: "bad",\n  initial: "a",\n  states: { a: { on: { go: "a", nope: "a" } } },\n});\n`;

/** A Machine of xstate's own `setup()` with an `output` on a final state and none at the root
 * (ADR-0015). `tsc` accepts it, and no jr2 code runs when the module loads. The walk refuses it. */
const LOST_OUTPUT =
  `import { setup } from ${JSON.stringify(XSTATE)};\n` +
  `export const machine = setup({}).createMachine({\n` +
  `  id: "lost",\n  initial: "done",\n  states: { done: { type: "final", output: { outcome: "done" } } },\n});\n`;

/** A workflow that leaves its Repo Slot open: the walk refuses it, after the module loads. */
const OPEN_SLOT =
  `const body = jr2Setup()\n` +
  `  .createMachine({ id: "body", initial: "done", states: { done: { type: "final" } } });\n` +
  `export const machine = workspace(body, { repos: { target: open } });\n`;

/** A Script that no `workspace()` encloses: it has no Sandbox for its programs. */
const SCRIPT_ALONE =
  `import { script } from ${JSON.stringify(KIT_SRC)};\nimport { z } from ${JSON.stringify(import.meta.resolve("zod"))};\n` +
  `const verify = script(async () => "ok", { output: z.string() });\n` +
  `export const machine = jr2Setup({ actors: { verify } })\n` +
  `  .createMachine({ id: "alone", initial: "idle", states: { idle: {} } });\n`;

async function mkInstance(workflows: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "jr2-check-"));
  await writeFile(join(root, "jr2.config.ts"), `export default { name: "myinst" };\n`);
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "inst", version: "0.0.0" }));
  await linkKit(root);
  await mkdir(join(root, "workflows"), { recursive: true });
  for (const [name, body] of Object.entries(workflows)) {
    await writeFile(
      join(root, "workflows", `${name}.ts`),
      `import { jr2Setup, open, workspace } from ${JSON.stringify(KIT_SRC)};\nvoid open; void workspace;\n${body}`,
    );
  }
  return root;
}

/** A kube surface that answers only `context` (which `jr2 up` reads before its check), and records
 * every other call. `jr2 check` must make none, not even `context`. */
function recordingKube(calls: string[]): KubeAdmin {
  return new Proxy({} as KubeAdmin, {
    get(_t, prop) {
      return async () => {
        calls.push(String(prop));
        if (prop === "context") return "kind-test";
        throw new Error(`kube.${String(prop)} was called`);
      };
    },
  });
}

function mkIo(root: string, over: Partial<Io> = {}): { io: Io; err: string[]; kube: string[] } {
  const err: string[] = [];
  const kube: string[] = [];
  const io: Io = {
    stdout: () => {},
    stderr: (s) => err.push(s),
    env: {},
    cwd: root,
    kitDir: root,
    kubeAdmin: recordingKube(kube),
    typecheck: async () => ({ ok: true, output: "" }),
    build: new Proxy({} as NonNullable<Io["build"]>, {
      get: (_t, prop) => () => Promise.reject(new Error(`build.${String(prop)} was called`)),
    }),
    ...over,
  };
  return { io, err, kube };
}

/** The lines that say why: each `refusing:` and `error:` line, and the compiler lines under them. */
function why(err: string[]): string[] {
  return err
    .join("")
    .split("\n")
    .filter((l) => /^(refusing|error):|^ {2}\S/.test(l));
}

test("a folder that compiles and loads passes, names its Workflows, and reads no kube context", async () => {
  const root = await mkInstance({
    ping: `export const machine = jr2Setup().createMachine({ id: "ping", initial: "done", states: { done: { type: "final" } } });\n`,
  });
  const w = mkIo(root);
  assert.equal(await main(["check"], w.io), 0);
  const said = w.err.join("");
  assert.match(said, /^jr2 check — instance "myinst" \(no cluster\)$/m);
  assert.match(said, /typecheck: tsc --noEmit \(the instance's own compiler\)/, "the gate of `jr2 up` ran");
  assert.match(said, /^check: passed — 1 workflow\(s\): ping;/m);
  assert.deepEqual(w.kube, [], "no kube call, not even the current context");
});

test("a type error: the refusal of `jr2 up`, line for line, and exit 1", async () => {
  const root = await mkInstance({});
  const output = "workflows/ping.ts(9,5): error TS2551: Property 'mesage' does not exist on type 'Input'.";
  const typecheck = async () => ({ ok: false, output });
  const check = mkIo(root, { typecheck });
  const up = mkIo(root, { typecheck });
  assert.equal(await main(["check"], check.io), 1);
  assert.equal(await main(["up", "--yes"], up.io), 1);
  assert.deepEqual(why(check.err), why(up.err));
  assert.match(why(check.err).join("\n"), /does not typecheck[\s\S]*TS2551/);
  assert.deepEqual(check.kube, []);
});

test("a module that the compiler accepts and the load refuses: the error of `jr2 up`", async () => {
  const root = await mkInstance({ bad: UNDECLARED_EVENT });
  const check = mkIo(root);
  const up = mkIo(root);
  assert.equal(await main(["check"], check.io), 1);
  assert.equal(await main(["up", "--yes"], up.io), 1);
  assert.deepEqual(why(check.err), why(up.err));
  assert.match(
    why(check.err).join("\n"),
    /^error: .*handles event "nope", which no def in jr2Setup\(\{ events \}\) declares \(declared: go\)/m,
  );
  assert.deepEqual(check.kube, []);
});

test("a walk refusal (an Open Repo Slot): the lines of `jr2 up`, and nothing staged or built", async () => {
  const root = await mkInstance({ packaged: OPEN_SLOT });
  const check = mkIo(root);
  const up = mkIo(root);
  assert.equal(await main(["check"], check.io), 1);
  assert.equal(await main(["up", "--yes"], up.io), 1);
  assert.deepEqual(why(check.err), why(up.err));
  assert.match(why(check.err).join("\n"), /^refusing: workflow "packaged" leaves Repo Slot "target" open/m);
  assert.deepEqual(up.kube, ["context"], "`jr2 up` read the context, and then the same check refused");
  assert.deepEqual(check.kube, []);
});

test("a Script with no Workspace around it: the refusal of `jr2 up`, before any cluster work (ADR-0090)", async () => {
  const root = await mkInstance({ alone: SCRIPT_ALONE });
  const check = mkIo(root);
  const up = mkIo(root);
  assert.equal(await main(["check"], check.io), 1);
  assert.equal(await main(["up", "--yes"], up.io), 1);
  assert.deepEqual(why(check.err), why(up.err));
  assert.match(why(check.err).join("\n"), /^refusing: workflow "alone": script "verify" is in no Workspace/m);
  assert.deepEqual(check.kube, []);
});

/** The import lines of a module with functions. */
const FUNCTIONS =
  `import { bearer, http, query, script, secret } from ${JSON.stringify(KIT_SRC)};\nimport { z } from ${JSON.stringify(ZOD)};\n` +
  `const output = z.string();\n`;

test("a Query that a Machine spawns with no key of actors has no address: the refusal of `jr2 up` (ADR-0090)", async () => {
  const root = await mkInstance({
    spawned:
      FUNCTIONS +
      `import { spawnChild } from ${JSON.stringify(XSTATE)};\n` +
      `const uses = { page: http({ method: "GET", url: "https://e.test", idempotent: true }) };\n` +
      `const entry = spawnChild(query(async () => "", { output, uses }));\n` +
      `export const machine = jr2Setup({}).createMachine({ id: "m", entry });\n`,
  });
  const check = mkIo(root);
  const up = mkIo(root);
  assert.equal(await main(["check"], check.io), 1);
  assert.equal(await main(["up", "--yes"], up.io), 1);
  assert.deepEqual(why(check.err), why(up.err));
  assert.match(
    why(check.err).join("\n"),
    /^refusing: workflow "spawned": machine "m": state "m" spawns a Query .*spawnChild\("<name>"\)/m,
  );
});

test("the Scripts and the Queries of a Workflow are under its `effects:`: the seat of each one, and a line for each call with `reads: true` (ADR-0090)", async () => {
  const root = await mkInstance({
    ticket:
      FUNCTIONS +
      `const page = http({ method: "GET", url: "https://api.test/pages", auth: bearer(secret("READER")), idempotent: true });\n` +
      `const search = http({ method: "POST", url: "https://search.test/graphql", request: () => ({ json: {} }), reads: true, auth: bearer(secret("READER")) });\n` +
      `const body = jr2Setup({ actors: {\n` +
      `  verify: script(async () => "", { output, pin: true, idempotent: true, timeout: "5m" }),\n` +
      `  notes: script(async () => "", { output }),\n` +
      `  count: query(async () => "", { output, uses: { page, search } }),\n` +
      `} }).createMachine({ id: "body", initial: "done", states: { done: { type: "final" } } });\n` +
      `export const machine = workspace(body, { repos: { app: "https://e.test/a.git" } });\n`,
  });
  await writeFile(
    join(root, "jr2.config.ts"),
    `export default { name: "myinst", secrets: [{ name: "READER", value: "a-long-value" }], functions: { readyScriptPods: 0 } };\n`,
  );
  const w = mkIo(root);
  assert.equal(await main(["check"], w.io), 0, w.err.join(""));
  const said = w.err.join("").split("\n");
  const at = said.findIndex((l) => l.startsWith('effects: workflow "ticket"'));
  assert.deepEqual(said.slice(at + 1, at + 6), [
    "  verify: script — 300s, in a script pod, its programs in a Command pod of the Workspace of the Workflow, pinned, no secret, idempotent",
    "  notes: script — 3600s, in a script pod, its programs in the Sandbox of the Workspace of the Workflow",
    '  count: query — 600s, in a query pod, GET, POST to api.test, search.test, secrets "READER"',
    '    count.search: http POST to search.test, reads: true, secrets "READER" — the function chooses the body of this POST: give it a token that can only read',
    "functions: ready script pods: 0 for the Instance's own nodes (each Script there waits for a new pod) (functions.readyScriptPods, ADR-0052)",
  ]);
});

test("a lost final-state output in a Machine of xstate's `setup()`: the walk refuses it, with the error of `jr2 up`", async () => {
  const root = await mkInstance({ lost: LOST_OUTPUT });
  const check = mkIo(root);
  const up = mkIo(root);
  assert.equal(await main(["check"], check.io), 1);
  assert.equal(await main(["up", "--yes"], up.io), 1);
  assert.deepEqual(why(check.err), why(up.err));
  assert.match(
    why(check.err).join("\n"),
    /^error: .*machine "lost": final state "lost\.done" declares an output, and the root has no output/m,
  );
  assert.deepEqual(check.kube, []);
});

test("a state that invokes an Agent with no agent.fault route, and a body state with no workspace.lost route: the refusals of `jr2 up` (ADR-0074)", async () => {
  const root = await mkInstance({
    coder:
      `import { agent } from ${JSON.stringify(KIT_SRC)};\n` +
      `export const machine = jr2Setup({ actors: { coder: agent({ model: "p/m", instructions: "i" }) } }).createMachine({\n` +
      `  id: "coder",\n  initial: "working",\n  states: { working: { invoke: { src: "coder", input: { prompt: "go" } } } },\n});\n`,
  });
  const check = mkIo(root);
  const up = mkIo(root);
  assert.equal(await main(["check"], check.io), 1);
  assert.equal(await main(["up", "--yes"], up.io), 1);
  assert.deepEqual(why(check.err), why(up.err));
  assert.match(
    why(check.err).join("\n"),
    /^error: .*machine "coder": state "coder\.working" invokes an Agent, and no route for "agent\.fault" is on it or on a state above — .*route it on that state or on a state above it, as on: \{ "agent\.fault": "<the state that handles it>" \} \(ADR-0074\)/m,
  );

  const body = await mkInstance({
    bare:
      `const body = jr2Setup().createMachine({ id: "body", initial: "run", states: { run: {}, done: { type: "final" } } });\n` +
      `export const machine = workspace(body, { repos: { app: "https://example.test/app.git" } });\n`,
  });
  const lost = mkIo(body);
  assert.equal(await main(["check"], lost.io), 1);
  assert.match(
    why(lost.err).join("\n"),
    /^error: .*workspace\(\): the body "body" has a state "body\.run" that is not final, and no route for "workspace\.lost" is on it or on a state above — .*as on: \{ "workspace\.lost": "<the state that handles it>" \} \(ADR-0074\)/m,
  );
  assert.deepEqual([...check.kube, ...lost.kube], []);
});

test("each state that invokes a fail() slot is listed, a nested Machine's too, as `jr2 up` lists it (ADR-0073)", async () => {
  const root = await mkInstance({
    ticket:
      `import { fail } from ${JSON.stringify(KIT_SRC)};\n` +
      `const inner = jr2Setup({ actors: { giveUp: fail() } }).createMachine({\n` +
      `  id: "inner", initial: "stuck", states: { stuck: { invoke: { src: "giveUp", input: { reason: "r" } } } },\n});\n` +
      `export const machine = jr2Setup({ actors: { inner, fail: fail() } }).createMachine({\n` +
      `  id: "ticket", initial: "work",\n` +
      `  states: {\n` +
      `    work: { invoke: { src: "inner", onDone: "done" } },\n` +
      `    lost: { initial: "x", states: { x: { invoke: { src: "fail", input: { reason: "lost" } } } } },\n` +
      `    done: { type: "final" },\n  },\n});\n`,
  });
  const check = mkIo(root);
  const up = mkIo(root);
  assert.equal(await main(["check"], check.io), 0);
  const said = check.err.join("");
  assert.match(said, /^failures: workflow "ticket" — the states that fail the run \(ADR-0073\)$/m);
  assert.match(said, /^ {2}ticket\.lost\.x: invokes fail$/m);
  assert.match(said, /^ {2}inner\.stuck \(on "inner"\): invokes giveUp$/m);
  // `jr2 up` runs the same check: the same lines, before it would touch the cluster.
  await main(["up", "--yes"], up.io);
  const listed = (err: string[]): string[] =>
    err
      .join("")
      .split("\n")
      .filter((l) => /^failures:|^ {2}\S.*: invokes /.test(l));
  assert.deepEqual(listed(up.err), listed(check.err));
});

test("in an installed Instance, the `jr2` binary loads the kit from node_modules, where node alone does not strip types", async () => {
  // The installed shape: `@jr2/orchestrator` and `@jr2/cli` are copies under `node_modules`. The
  // checkout's `jr2` forwards to the Instance's own copy (ADR-0056), which checks with the
  // Instance's own compiler and imports each workflow, and with it the kit's `.ts` sources.
  const root = await mkInstalledInstance({ cli: true });
  const run = (args: string[]) =>
    exec(process.execPath, [BIN, ...args], { cwd: root, env: { ...process.env, NO_COLOR: "1" } }).then(
      (r) => ({ code: 0, stderr: r.stderr }),
      (e: { code: number; stderr: string }) => ({ code: e.code, stderr: e.stderr }),
    );

  const passed = await run(["check"]);
  assert.equal(passed.code, 0, passed.stderr);
  assert.match(passed.stderr, /^check: passed — 1 workflow\(s\): ping;/m);

  // Node alone refuses this import: the kit's sources are under node_modules.
  const bare = await exec(process.execPath, ["--input-type=module", "-e", `await import("./workflows/ping.ts")`], {
    cwd: root,
  }).then(
    () => "",
    (e: { stderr: string }) => e.stderr,
  );
  assert.match(bare, /Stripping types is currently unsupported for files under node_modules/);

  // A listed event that no state takes: the compiler passes it, and `createMachine` refuses it.
  await writeFile(
    join(root, "workflows", "bad.ts"),
    `import { defineEvent, jr2Setup } from "@jr2/orchestrator";\n` +
      `import { z } from "zod";\n` +
      `const go = defineEvent({ name: "go", audience: "external", input: z.object({}) });\n` +
      `export const machine = jr2Setup({ events: [go] }).createMachine({\n` +
      `  id: "bad",\n  initial: "a",\n  states: { a: {} },\n});\n`,
  );
  const refused = await run(["check"]);
  assert.equal(refused.code, 1, refused.stderr);
  assert.match(
    refused.stderr,
    /^error: .*declares "go", which no state handles/m,
    "the compiler passed it; the load refused it",
  );
});

test("an answer item that names a Gate the Workflow lacks: `jr2 check` and `jr2 up` refuse it alike (ADR-0078)", async () => {
  const gated =
    `import { defineEvent } from ${JSON.stringify(KIT_SRC)};\nimport { z } from ${JSON.stringify(ZOD)};\n` +
    `const approve = defineEvent({ name: "approve", input: z.object({}) });\n` +
    `export const machine = jr2Setup({ events: [approve] }).createMachine({\n` +
    `  id: "deploy",\n  initial: "wait",\n` +
    `  states: { wait: { invoke: { id: "approve", src: "gate", input: { gate: "D-1", accepts: ["approve"] } }, on: { approve: "done" } }, done: { type: "final" } },\n});\n`;
  const root = await mkInstance({ deploy: gated });
  const callers = (gates: string[]) =>
    `export default { name: "myinst", callers: { tokens: { rm: { may: { answer: [{ workflow: "deploy", gates: ${JSON.stringify(gates)} }] } } } } };\n`;
  await writeFile(join(root, "jr2.config.ts"), callers(["aprove"]));
  const check = mkIo(root);
  const up = mkIo(root);
  assert.equal(await main(["check"], check.io), 1);
  assert.equal(await main(["up", "--yes"], up.io), 1);
  assert.deepEqual(why(check.err), why(up.err));
  assert.match(
    why(check.err).join("\n"),
    /^refusing: callers\.tokens\.rm\.may\.answer: Workflow "deploy" has no Gate "aprove" — .*its Gates are "approve"/m,
  );
  // A module is imported once per process, so the fixed config is a second Instance.
  const good = await mkInstance({ deploy: gated });
  await writeFile(join(good, "jr2.config.ts"), callers(["approve"]));
  const fixed = mkIo(good);
  assert.equal(await main(["check"], fixed.io), 0, fixed.err.join(""));
});

test('a guest harness on a "none" Agent, and one on the custom provider: `jr2 check` and `jr2 up` refuse them alike, before any cluster work (ADR-0086)', async () => {
  const guests =
    `import { agent } from ${JSON.stringify(KIT_SRC)};\n` +
    `const body = jr2Setup({ actors: {\n` +
    `  coder: agent({ model: "local/qwen", instructions: "i", guestHarness: "claude-code" }),\n` +
    `  triage: agent({ model: "anthropic/claude-sonnet-5-5", instructions: "i", workspace: "none", guestHarness: "claude-code" }),\n` +
    `} }).createMachine({ id: "body", initial: "done", states: { done: { type: "final" } } });\n` +
    `export const machine = workspace(body, { repos: { app: "https://example.test/app.git" } });\n`;
  const root = await mkInstance({ guests });
  await writeFile(
    join(root, "jr2.config.ts"),
    `export default { name: "myinst", harness: { provider: { id: "local", api: "openai-completions", baseUrl: "https://vllm.example.test/v1" } } };\n`,
  );
  const check = mkIo(root);
  const up = mkIo(root);
  assert.equal(await main(["check"], check.io), 1);
  assert.equal(await main(["up", "--yes"], up.io), 1);
  assert.deepEqual(why(check.err), why(up.err));
  const lines = why(check.err).join("\n");
  assert.match(
    lines,
    /^refusing: workflow "guests": Agent "coder" has a guest harness, and its model "local\/qwen" is on the custom provider "local"/m,
  );
  assert.match(lines, /^refusing: workflow "guests": Agent "triage" has workspace: "none" and a guest harness/m);
  assert.deepEqual(up.kube, ["context"], "`jr2 up` read the context, and then the same check refused");
  assert.deepEqual(check.kube, []);
});

test("the line of a command in a Command pod states what the pod runs on, and that it holds no secret (ADR-0068)", () => {
  assert.equal(commandPodText({ secrets: ["aws"], pin: true }), "a Command pod, pinned");
  assert.equal(commandPodText({ pin: true }), "a Command pod, pinned, no secret");
  assert.equal(
    commandPodText({ pin: true, files: ["report.json", ".npmrc"] }),
    'a Command pod, pinned, files "report.json", ".npmrc", no secret',
  );
  assert.equal(commandPodText({ secrets: ["aws"], worktree: false }), "a Command pod, with no Worktree");
});

test("a bound of `functions` that is out of range: `jr2 check` and `jr2 up` refuse it alike, before any cluster work (ADR-0090)", async () => {
  for (const [functions, field] of [
    ["{ maxQueryPods: 0 }", "maxQueryPods"],
    ["{ queryPodStartsPerSecond: 0 }", "queryPodStartsPerSecond"],
    ["{ readyScriptPods: -1 }", "readyScriptPods"],
    ["{ readyScriptPods: 1.5 }", "readyScriptPods"],
    ["{ readyScriptPods: 257 }", "readyScriptPods"],
  ]) {
    const root = await mkInstance({});
    await writeFile(join(root, "jr2.config.ts"), `export default { name: "myinst", functions: ${functions} };\n`);
    for (const command of ["check", "up"]) {
      const w = mkIo(root);
      assert.equal(await main([command], w.io), 1, `${command} ${functions}`);
      assert.match(w.err.join("\n"), new RegExp(`error: .*functions\\.${field}`));
      assert.deepEqual(w.kube, []);
    }
  }
});

test("a check writes no file: an old jr2 block in AGENTS.md stays as it is, and nothing is said of it (ADR-0009)", async () => {
  const root = await mkInstalledInstance({ cli: true });
  // The Kit has a bundle, so the block is old and a verb that writes it would.
  const docs = join(root, "node_modules", "@jr2", "orchestrator", "docs");
  await mkdir(docs, { recursive: true });
  await writeFile(join(docs, "agents-block.md"), "the index of the new Kit version\n");
  const agents = `${BEGIN_MARKER}\nthe index of the old Kit version\n${END_MARKER}\n`;
  await writeFile(join(root, "AGENTS.md"), agents);
  const { stderr } = await exec(process.execPath, [BIN, "check"], { cwd: root });
  assert.match(stderr, /^check: passed/m);
  assert.doesNotMatch(stderr, /AGENTS\.md/);
  assert.equal(await readFile(join(root, "AGENTS.md"), "utf8"), agents);
});

test("jr2 check gives each refusal of the Instance manifests that needs no cluster, all at once, and jr2 up gives the same (ADR-0019)", async () => {
  const root = await mkInstance({
    ping: `export const machine = jr2Setup().createMachine({ id: "ping", initial: "done", states: { done: { type: "final" } } });\n`,
  });
  await mkdir(join(root, "manifests"));
  await writeFile(
    join(root, "manifests", "a.yaml"),
    "apiVersion: v1\nkind: Secret\nmetadata: { name: github }\nstringData: { token: x }\n---\n" +
      "apiVersion: v1\nkind: ServiceAccount\nmetadata: { name: vault-reader, namespace: other }\n",
  );
  const check = mkIo(root);
  assert.equal(await main(["check"], check.io), 1);
  const lines = why(check.err);
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /^refusing: manifests\/a\.yaml: Secret "github" has its value in this file/);
  assert.match(lines[1]!, /^refusing: manifests\/a\.yaml: ServiceAccount "vault-reader" states the namespace "other"/);
  assert.deepEqual(check.kube, []);

  const up = mkIo(root);
  assert.equal(await main(["up"], up.io), 1);
  assert.deepEqual(why(up.err), lines);
});
