// `npm start` (alias `npm run stage`) — everything the talk needs except the model, which lives longer than the deck.
//
// Preflight first, because each of these failures is silent and late otherwise: a kube context
// pointing somewhere else, an instance that was never converged, a model endpoint that is not
// answering, or two live runs (the Console auto-selects the FIRST one it knows, so a stale run
// steals the picture the audience is meant to be watching).
//
// Then four processes: ttyd serving the demo session (writable), a second ttyd serving k9s (the
// presenter's own pane — the deck never types into it), the port-forward that gives the Console a
// stable address, and this deck's own server. Ctrl-C takes down all four and kills both tmux
// sessions with them, so `stage` is the whole lifecycle and nothing of the talk outlives it.
// The cost is that the session's scrollback and its `$RUN` go too: after a restart, a Gate still
// parked server-side needs its runId again (`jr2 runs`).

import { spawn, execFile } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import { constants } from "node:fs";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { EXTRA_IMAGES, kindCluster, kitImages, missingImages } from "../instance/preload.mjs";

const exec = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const INSTANCE = resolve(HERE, "..", "instance");

const SESSION = "intro";
/** k9s runs in a tmux session of its own, so a stage reload re-attaches instead of restarting it. */
const K9S_SESSION = "intro-k9s";
const NAMESPACE = "intro";
const DECK_PORT = Number(process.env.JR2_DECK_PORT ?? 9000);
const TERMINAL_PORT = Number(process.env.JR2_TERMINAL_PORT ?? 7681);
const K9S_PORT = Number(process.env.JR2_K9S_PORT ?? 7682);
const CONSOLE_PORT = Number(process.env.JR2_CONSOLE_PORT ?? 8080);
/** The Service `jr2 up` deploys (packages/orchestrator/src/config/names.ts). */
const ORCHESTRATOR_PORT = 4000;
/** llama-server as seen from THIS machine — the instance's own url is the pod's view of it. */
const LLAMA = "http://127.0.0.1:8000/v1/models";

const ok = (s) => console.log(`  \x1b[32m✓\x1b[0m ${s}`);
const warn = (s) => console.log(`  \x1b[33m!\x1b[0m ${s}`);
const die = (s, fix) => {
  console.log(`  \x1b[31m✗\x1b[0m ${s}`);
  if (fix) console.log(`      → ${fix}`);
  process.exit(1);
};

async function out(cmd, args) {
  const { stdout } = await exec(cmd, args);
  return stdout.trim();
}

async function free(port) {
  return await new Promise((r) => {
    const s = createServer();
    s.once("error", () => r(false));
    s.listen(port, "127.0.0.1", () => s.close(() => r(true)));
  });
}

// --- preflight ------------------------------------------------------------------------------------

console.log("preflight");

/** On PATH? Asked by walking PATH rather than by shelling out, so no quoting question arises. */
async function onPath(bin) {
  for (const dir of (process.env.PATH ?? "").split(":")) {
    if (
      dir &&
      (await access(join(dir, bin), constants.X_OK).then(
        () => true,
        () => false,
      ))
    )
      return true;
  }
  return false;
}

for (const bin of ["tmux", "ttyd", "kubectl", "jq", "k9s"]) {
  if (!(await onPath(bin))) die(`${bin} is not installed`, `brew install ${bin}`);
}
ok("tmux, ttyd, kubectl, jq, k9s");

for (const [port, what] of [
  [DECK_PORT, "deck"],
  [TERMINAL_PORT, "terminal"],
  [K9S_PORT, "k9s"],
  [CONSOLE_PORT, "console forward"],
]) {
  if (!(await free(port))) die(`port ${port} (${what}) is already in use`, `lsof -nP -iTCP:${port} -sTCP:LISTEN`);
}
ok(`ports ${DECK_PORT}, ${TERMINAL_PORT}, ${K9S_PORT}, ${CONSOLE_PORT} free`);

const context = await out("kubectl", ["config", "current-context"]).catch(() => "");
if (!context) die("no current kube context", "kind create cluster --name jr2 && kubectl config use-context kind-jr2");
context === "kind-jr2"
  ? ok(`kube context ${context}`)
  : warn(`kube context is ${context} — jr2 up converges into THIS one`);

const replicas = await out("kubectl", [
  "-n",
  NAMESPACE,
  "get",
  "deploy",
  "jr2-orchestrator",
  "-o",
  "jsonpath={.status.readyReplicas}",
]).catch(() => "");
if (replicas === "1") ok(`orchestrator ready in namespace ${NAMESPACE}`);
else die(`no ready orchestrator in namespace ${NAMESPACE}`, `cd ../instance && npx jr2 up`);

// The talk runs with no network (README: "Before the talk"), so every image a pod will ask for must
// already be on the node, and the repo `task` clones must be served from inside the cluster.
const seed = await out("kubectl", [
  "-n",
  "intro-seed",
  "get",
  "deploy",
  "seed",
  "-o",
  "jsonpath={.status.readyReplicas}",
]).catch(() => "");
if (seed === "1") ok("toy repo served in-cluster (intro-seed)");
else die("the toy repo is not served in-cluster", "cd ../instance && npm run seed");

const cluster = await kindCluster().catch(() => null);
if (cluster) {
  const missing = await missingImages(cluster, [...EXTRA_IMAGES, ...(await kitImages())]);
  if (missing.length === 0) ok("every image the demo runs is on the node");
  else die(`not on the node: ${missing.join(", ")}`, "cd ../instance && npm run preload (online)");
} else warn("not a kind cluster — skipping the image check");

const env = await readFile(join(INSTANCE, ".env"), "utf8").catch(() => "");
const key = /^JR2_PROVIDER_API_KEY=(.*)$/m.exec(env)?.[1]?.trim();
const models = await fetch(LLAMA, { headers: key ? { authorization: `Bearer ${key}` } : {} })
  .then((r) => (r.ok ? r.json() : null))
  .catch(() => null);
if (models) ok(`model endpoint answering: ${models.data?.map((m) => m.id).join(", ") ?? "?"}`);
else
  warn("llama-server is not answering on :8000 — `ping` still runs, `task` will not (npm run llama, in ../instance)");

const runs = await out(join(INSTANCE, "node_modules", ".bin", "jr2"), ["runs", "--json"]).catch(() => "");
const live = (() => {
  try {
    return JSON.parse(runs).filter((r) => r.state !== "done" && r.state !== "failed").length;
  } catch {
    return null;
  }
})();
if (live === null) warn("could not read the run list — skipping the one-live-run check");
else if (live > 1)
  warn(`${live} live runs — the Console auto-selects the first it hears about; consider clearing them`);
else ok(`${live} live run${live === 1 ? "" : "s"}`);

// --- the session the demo runs in -----------------------------------------------------------------

// `-A` is attach-or-create, so re-running stage rejoins the session you already have. PATH carries
// the instance's own `jr2` so every command the room reads is the bare verb, not an npx incantation.
await exec("tmux", [
  "new-session",
  "-d",
  "-A",
  "-s",
  SESSION,
  "-c",
  INSTANCE,
  "-e",
  `PATH=${join(INSTANCE, "node_modules", ".bin")}:${process.env.PATH}`,
]);
// The window follows its CLIENTS, not a pinned number: ttyd reports the size of the terminal it
// renders (xterm.js refits whenever its frame changes shape, and ttyd sends that size down the
// socket), so tmux resizes to whatever room the stage gives it. `smallest` rather than the default
// `latest` because you can attach a second client to repair something mid-talk: `latest` would hand
// the room YOUR terminal's geometry and clip the deck's view, while `smallest` keeps the whole
// window visible in BOTH — the cost is that a small control terminal shrinks what the room sees,
// which a resize or a detach undoes.
const window = (await out("tmux", ["list-windows", "-t=" + SESSION, "-F", "#{window_id}"])).split("\n")[0];
await exec("tmux", ["set-option", "-t", window, "window-size", "smallest"]);
// --- the four processes --------------------------------------------------------------------------

const children = [];
function start(name, cmd, args) {
  const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], cwd: HERE });
  child.stdout.on("data", (b) => process.stdout.write(`[${name}] ${b}`));
  child.stderr.on("data", (b) => process.stderr.write(`[${name}] ${b}`));
  child.on("exit", (code) => code !== null && code !== 0 && console.log(`[${name}] exited ${code}`));
  children.push(child);
  return child;
}

// WRITABLE (`-W`, and the tmux client is not `-r`): the deck is a place to type, not only a place to
// watch, so the terminal in the stage is a real one. Loopback-bound, because ttyd's default is every
// interface — which on conference wifi is a shell on the LAN, and this one accepts input. It
// attaches to the demo session itself, so whatever window you select is the window the room sees.
// `disableLeaveAlert`, here and on k9s: reveal unloads the stage when the deck moves far enough
// from the demo, and ttyd's own leave alert would then stop the talk with Chrome's "Leave site?".
start("ttyd", "ttyd", [
  "-W",
  "-p",
  String(TERMINAL_PORT),
  "-i",
  "127.0.0.1",
  "-t",
  "fontSize=18",
  "-t",
  "disableLeaveAlert=true",
  "-t",
  'theme={"background":"#0a0f1a","foreground":"#c8d6e8","cursor":"#4ef0a7"}',
  "tmux",
  "attach",
  "-t",
  "=" + SESSION,
]);
// k9s, for the presenter alone: the deck fires no step into it and forwards no key to it — it takes
// the keyboard from a real click, like any terminal. Attach-or-create on every connection, so a
// reload rejoins the running k9s and a `:q` is undone by the next connect. Loopback-bound for the
// same reason as the demo terminal.
start("k9s", "ttyd", [
  "-W",
  "-p",
  String(K9S_PORT),
  "-i",
  "127.0.0.1",
  "-t",
  "fontSize=14",
  "-t",
  "disableLeaveAlert=true",
  "-t",
  'theme={"background":"#0a0f1a","foreground":"#c8d6e8","cursor":"#4ef0a7"}',
  "tmux",
  "new-session",
  "-A",
  "-s",
  K9S_SESSION,
  "k9s",
  "-n",
  NAMESPACE,
]);
start("forward", "kubectl", [
  "port-forward",
  "-n",
  NAMESPACE,
  "svc/jr2-orchestrator",
  `${CONSOLE_PORT}:${ORCHESTRATOR_PORT}`,
]);
start("deck", process.execPath, ["server.mjs"]);

console.log(`
stage up
  deck      http://localhost:${DECK_PORT}
  console   http://localhost:${CONSOLE_PORT}      (forwarded from ${NAMESPACE}/jr2-orchestrator)
  terminal  http://localhost:${TERMINAL_PORT}      (tmux "${SESSION}", writable)
  k9s       http://localhost:${K9S_PORT}      (tmux "${K9S_SESSION}", yours alone)

  you type here:  tmux attach -t =${SESSION}
  ctrl-c here stops the four processes and kills the ${SESSION} and ${K9S_SESSION} sessions
`);

let closing = false;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, async () => {
    if (closing) return;
    closing = true;
    for (const child of children) child.kill();
    await exec("tmux", ["kill-session", "-t=" + SESSION]).catch(() => {});
    await exec("tmux", ["kill-session", "-t=" + K9S_SESSION]).catch(() => {});
    console.log("\nstage down");
    process.exit(0);
  });
}
