// Steps for the @model tier (ADR-0066): the @kind tier with the last fake removed. Nothing here
// plays the model — there is no scripted provider to release — so a step's job is to START runs,
// WAIT, and OBSERVE from outside the pod: the run's status for the Machine (the Orchestrator API
// `jr2 status` reads, over one port-forward per scenario: `world.readRun`), `kubectl` for the cluster,
// the Harness's own printed conversation (ADR-0023) for the one thing neither can see, which tool the
// model called first. A Harness is the `harness` container of a Custodian pod: the Workspace's, or the
// Instance Custodian's for a Menu-only Agent (ADR-0068). The Agent's programs run in the `sandbox`
// container of the Sandbox's pod (ADR-0005), so a step that looks at what they did looks there.
//
// A CLAIM step runs a workflow N times and counts; the Then steps compare the count with a floor
// the scenario states and record the cell. THE RUN's steps reuse the @kind steps where the claim
// is the same (`the run's Sandbox becomes Ready`, `I send … to the Gate`, `the run's body settled
// as …`) and add the in-pod verification of the branch. Every helper here takes the run id
// explicitly: a claim has many runs in flight, and `world.runId` names one.

import { After, Given, Then, When } from "@cucumber/cucumber";
import { SANDBOX_KIND, sandboxPhase, type SandboxCR } from "../../e2e/lib/sandbox-cr.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  answersIn,
  askAfter,
  follow,
  isNudge,
  firstPick,
  isRestatement,
  menuCalls,
  modeAtAsk,
  modesOf,
  ofRun,
  restartedRunning,
  restartsOf,
  saidAfterPrompt,
  saidIn,
  told,
  type Follow,
  type PodLike,
  type Said,
  type StateNodeLike,
} from "../lib/model-said.ts";
import { readChartBorrow, readChartRefusal } from "../lib/model-chart.ts";
import { readMcpThenPick } from "../lib/model-mcp.ts";
import { FINISHED, preemptedTrial } from "../lib/model-finished.ts";
import { judge, parseLedger, pText, windowCells } from "../lib/model-window.ts";
import { isSettled } from "../../e2e/lib/run-settled.ts";
import { requireTierRecord } from "../../e2e/lib/cluster-record.ts";
import { reportIn } from "../../e2e/lib/requirements-report.ts";
import {
  bodyIn,
  ended,
  gateWentFirst,
  KERNEL_KILL_NOTICE,
  newKill,
  nextTurnNoticed,
  noticedAsk,
  outputOf,
  spikeKills,
  stillStarting,
  type HistoryMessage,
  type ListedKill,
  type RunChild,
} from "../lib/model-status.ts";
import { needsFirstPush, readContinue, type FirstPush, type PushRecord } from "../lib/model-continue.ts";
import {
  beginEvidence,
  keptConversation,
  recordStatus,
  trialContext,
  type TrialContext,
} from "../lib/model-trial-evidence.ts";
import {
  HarnessWire,
  instanceHarnessAt,
  INSTANCE_CUSTODIAN,
  INSTANCE_CUSTODIAN_POD,
  signingKeyOf,
  waitReadyWorkspace,
  type HarnessAt,
  type RunWorkspace,
} from "../lib/model-harness.ts";
import { SANDBOX_CONTAINER, SANDBOX_GIT } from "../../e2e/steps/kind.steps.ts";
import {
  cellDir,
  guestSandboxedWorkflows,
  menuOnlySeatedWorkflows,
  tokensOf,
  trialDir,
  type Usage,
} from "../lib/model-evidence.ts";
import { guestRanIn, modelKeyOf } from "../lib/model-guest.ts";
import { appendUsage, cellUsage, dollars, mergeCell, monthToDate, type CellUsage } from "../lib/model-scorecard.ts";
import { ensureSeed, pushRemoteCommitsFromMain, pushRemoteFile, pushRemoteLogFromMain } from "../../e2e/lib/seed.ts";
import type { ModelWorld } from "./world.ts";

const exec = promisify(execFile);

/** The Sandbox Image's own node, on its PATH: jr2 brings no node into a Sandbox (ADR-0037). The
 * tier's image is `node:24-slim` (`evals/model-instance/images/default`). A probe's interpreter. */
const IMAGE_NODE = "node";
/** The node of the Harness image, which has no shell (`images/harness/Dockerfile`). */
const HARNESS_NODE = "/usr/local/bin/node";

/** Where the run's scorecard goes, and where the committed ledgers live (ADR-0066). */
const SCORECARD = fileURLToPath(new URL("../.tmp/model-scorecard.json", import.meta.url));
/** One line per cell recorded, with what its trials spent: the month's cost is summed off it. */
const USAGE = fileURLToPath(new URL("../.tmp/model-usage.jsonl", import.meta.url));
const BASELINES = fileURLToPath(new URL("../model-baselines/", import.meta.url));
/** Where every trial's evidence is kept, pass or not (ADR-0066): `<model>/<cell>/<runId>/`. */
const TRIALS = fileURLToPath(new URL("../.tmp/model-trials/", import.meta.url));

// --- one run, observed ----------------------------------------------------------------------------

/** One open Gate on the run: the id `jr2 send --gate` takes, and the invoking state's `meta`. */
type OpenGate = { gate: string; accepts: Array<{ name: string }>; meta?: Record<string, unknown> };
/** `jr2 status <runId>`, as `world.readRun` reads it: the root's status and value, the wrapper's
 * context (where a body's output lands), the children, and the open Gates. */
type Status = {
  status: string;
  value: unknown;
  context: { output?: Record<string, unknown> };
  children: RunChild[];
  gates?: OpenGate[];
  /** The run's outstanding picks (ADR-0024): the Agent, the pick, and since when it is held. */
  held?: Array<{ agent: string; pick: string; since: string }>;
  /** The run's Scripts and Queries, and how each ended (ADR-0090). */
  functions?: Array<{ slot: string; child: string; outcome: string }>;
  /** The error message of a run in status `error`: its reason. */
  fault?: string;
  /** The run's output. For a run in status `failed`, the Failure: `{ reason, detail? }`
   * (ADR-0073); {@link outputOf} reads its `detail`. */
  output?: unknown;
};

/** `timeout` (ms) kills the kubectl process when it has not ended, so a hung call fails the step
 * instead of holding it. Absent, the call may take as long as it takes. */
async function kubectl(world: ModelWorld, args: string[], timeout?: number): Promise<string> {
  assert.ok(world.namespace, "a @model scenario has its namespace set in setupModel");
  const { stdout } = await exec("kubectl", ["--namespace", world.namespace, ...args], {
    maxBuffer: 32 * 1024 * 1024,
    ...(timeout === undefined ? {} : { timeout }),
  });
  return stdout;
}

/** How long one `kubectl exec` into a container may take. The longest command is the run's
 * `node --test` in the Sandbox, which takes seconds; the memory hog ends in about a second, when the
 * guard kills it. It fires before the 300 s Cucumber timeout of the step that runs `node --test`. */
const IN_POD_MS = 240_000;
/** How long the read of the instance Secret may take. */
const SECRET_READ_MS = 30_000;
/** How long one `kubectl get pod` may take. */
const POD_READ_MS = 30_000;

/** Run a command in a container of a pod; resolves with stdout, or the exit code when the command
 * failed — a probe's "no" is an answer, not an error. */
async function inContainer(
  world: ModelWorld,
  pod: string,
  container: string,
  cmd: string[],
): Promise<{ code: number; out: string }> {
  try {
    const out = await kubectl(world, ["exec", `pod/${pod}`, "-c", container, "--", ...cmd], IN_POD_MS);
    return { code: 0, out };
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; killed?: boolean };
    // A command that did not end in its time is a hung step, not a probe's "no".
    if (e.killed) throw new Error(`kubectl exec into pod/${pod} did not end in ${IN_POD_MS / 1000} s: ${cmd[0]}`);
    return { code: typeof e.code === "number" ? e.code : 1, out: e.stdout ?? "" };
  }
}

/** Run a command in the `sandbox` container of a Sandbox's pod, where the guest agent runs each
 * program of the Agent (ADR-0005): the exit code is an answer, as in {@link inContainer}. */
const inSandbox = (world: ModelWorld, pod: string, cmd: string[]) => inContainer(world, pod, SANDBOX_CONTAINER, cmd);

async function status(world: ModelWorld, runId: string): Promise<Status> {
  const s = (await world.readRun(runId)) as Status | undefined;
  assert.ok(s, `no run "${runId}"`);
  recordStatus(runId, s); // the Machine's final record is the last status a driver read
  return s;
}

async function startRun(world: ModelWorld, workflow: string, input: Record<string, unknown>): Promise<string> {
  const r = await world.runCli(["run", workflow, "--detach", "--input", JSON.stringify(input)]);
  assert.equal(r.code, 0, `jr2 run ${workflow} failed: ${r.stderr}`);
  const runId = world.resultJson<{ runId: string }>().runId;
  beginEvidence(runId); // a trial's run: its evidence is kept from now on
  return runId;
}

/** Poll until the run settles (any status that is not live, ADR-0073), or `until` a predicate holds. Returns the last
 * status; the caller decides what a timeout means. */
async function waitFor(
  world: ModelWorld,
  runId: string,
  until: (s: Status) => boolean,
  ms: number,
): Promise<{ hit: boolean; last: Status }> {
  const deadline = Date.now() + ms;
  let last = await status(world, runId);
  while (!until(last)) {
    if (Date.now() > deadline || isSettled(last.status)) return { hit: false, last };
    await sleep(2000);
    last = await status(world, runId);
  }
  return { hit: true, last };
}

const settled = (s: Status): boolean => isSettled(s.status);
const parked = (s: Status): boolean => (s.gates?.length ?? 0) > 0;

async function sandboxesFor(world: ModelWorld, runId: string): Promise<SandboxCR[]> {
  const out = await kubectl(world, ["get", SANDBOX_KIND, "-l", `jr2.dev/run=${runId}`, "-o", "json"]);
  return (JSON.parse(out) as { items: SandboxCR[] }).items;
}

async function readySandbox(world: ModelWorld, runId: string, ms = 600_000): Promise<string | undefined> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const ready = (await sandboxesFor(world, runId)).find((s) => sandboxPhase(s) === "Ready");
    if (ready) return ready.metadata.name;
    await sleep(2000);
  }
  return undefined;
}

/** `kubectl` in the scenario's namespace, with the bound of one read, as lib/model-harness.ts takes it. */
const kube = (world: ModelWorld) => (args: string[]) => kubectl(world, args, POD_READ_MS);

/** The run's Workspace once it is Ready (ADR-0001): its Sandbox's pod, and the Harness of its
 * Custodian pod (ADR-0068). `undefined` when none became Ready in `ms`. */
function readyWorkspace(world: ModelWorld, runId: string, ms = 600_000): Promise<RunWorkspace | undefined> {
  return waitReadyWorkspace(kube(world), runId, ms);
}

/** A trial whose Workspace never came Ready: unfinished, and its note says how the run ended — a
 * placement that faulted carries its reason (ADR-0066). */
async function noReadySandbox(world: ModelWorld, runId: string): Promise<Trial> {
  const last = await status(world, runId);
  return {
    runId,
    measured: false,
    finished: false,
    note: `no Ready Workspace; ended ${ended(last, outputOf(last)?.outcome)}`,
  };
}

async function sendToGate(world: ModelWorld, runId: string, gate: string, event: string): Promise<void> {
  const r = await world.runCli(["send", runId, "--gate", gate, "--event", event]);
  assert.equal(r.code, 0, `jr2 send ${event} failed: ${r.stderr}`);
}

/** The instance's signing key, read once for each scenario: the key of each placement derives
 * from it (ADR-0058). */
const signingKeys = new WeakMap<ModelWorld, Promise<Buffer>>();
function signingKey(world: ModelWorld): Promise<Buffer> {
  let key = signingKeys.get(world);
  if (key === undefined) {
    key = signingKeyOf((args) => kubectl(world, args, SECRET_READ_MS));
    key.catch(() => signingKeys.delete(world)); // read again at the next ask
    signingKeys.set(world, key);
  }
  return key;
}

/** How long one GET at a Harness may take, the forward and the request each. */
const HARNESS_GET_MS = 30_000;

/** One GET at a Harness on its wire, as the Orchestrator makes it (ADR-0058). Answers the status and
 * the JSON body; a body that is not JSON answers as `undefined`. A request that does not answer in
 * HARNESS_GET_MS rejects. */
async function harnessGet(world: ModelWorld, at: HarnessAt, path: string): Promise<{ status: number; body: unknown }> {
  assert.ok(world.namespace);
  const wire = new HarnessWire(world.namespace, at, () => signingKey(world));
  try {
    const res = await wire.fetch(path, { signal: AbortSignal.timeout(HARNESS_GET_MS) });
    const text = await res.text();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    return { status: res.status, body };
  } finally {
    wire.close();
  }
}

/** A conversation's `?view=history` at a Harness: its settled Submissions — the asserted contract —
 * and its messages, best-effort (roles and text). `undefined` while the Harness holds no such
 * conversation yet. */
async function harnessHistory(
  world: ModelWorld,
  at: HarnessAt,
  agent: string,
  iid: string,
): Promise<{ settlements: unknown[]; messages: HistoryMessage[] } | undefined> {
  const res = await harnessGet(world, at, `/agents/${agent}/${encodeURIComponent(iid)}?view=history`);
  if (res.status === 404) return undefined;
  assert.equal(res.status, 200, "the Harness serves the conversation history");
  assert.ok(typeof res.body === "object" && res.body !== null, "the history view answers JSON");
  const view = res.body as { settlements?: unknown[]; messages?: HistoryMessage[] };
  return { settlements: view.settlements ?? [], messages: view.messages ?? [] };
}

/** The kills that a Workspace's Harness keeps (`GET /memory-kills`, ADR-0061/0062): the reports of
 * the guard in the Sandbox's guest agent, its own kills and the kernel's that it counted. */
async function memoryKills(world: ModelWorld, at: HarnessAt): Promise<ListedKill[]> {
  const res = await harnessGet(world, at, "/memory-kills");
  assert.equal(res.status, 200, "the Workspace's Harness serves its memory kills");
  const body = res.body as { kills?: ListedKill[] } | undefined;
  assert.ok(Array.isArray(body?.kills), "the memory kills answer as a list");
  return body.kills;
}

/** The ids of the kills that a Workspace's Harness keeps. */
async function memoryKillIds(world: ModelWorld, at: HarnessAt): Promise<string[]> {
  return (await memoryKills(world, at)).map((k) => k.id);
}

/** How long the step asks again for the kills after the hog. The kubelet counts a restart of the
 * `sandbox` container 1–3 s after a kernel kill of the container, so the step reads the restart
 * count again after this read, and after it throws. */
const KILLS_AFTER_MS = 30_000;

/** How long `noticed` waits after the list holds a new kill before it reads which kind the new
 * kills are: the guard reports a kernel kill one second after it (`Fold` in
 * `packages/custodian/internal/memguard`), with room for the poll. */
const KERNEL_FOLD_WAIT_MS = 3_000;

/** The kills after the hog, asked again while the read throws, for KILLS_AFTER_MS. A read that
 * still throws then is a fault of the step, and it throws: no trial blames the notice for it. */
async function memoryKillIdsAfter(world: ModelWorld, at: HarnessAt): Promise<string[]> {
  const deadline = Date.now() + KILLS_AFTER_MS;
  for (;;) {
    try {
      return await memoryKillIds(world, at);
    } catch (err) {
      if (Date.now() > deadline)
        throw new Error(
          `the Workspace's Harness did not answer GET /memory-kills for ${KILLS_AFTER_MS / 1000} s after the hog: ${(err as Error).message}`,
          { cause: err },
        );
      await sleep(2000);
    }
  }
}

/** How many times the `sandbox` container of a Sandbox's pod has restarted: the guest agent is its
 * first process, so a restart is a kill of the whole container (ADR-0061). A read that fails, or a
 * pod with no such container status, throws: the count it would give is not known. */
async function sandboxRestartCount(world: ModelWorld, pod: string): Promise<number> {
  const count = restartsOf(
    JSON.parse(await kubectl(world, ["get", `pod/${pod}`, "-o", "json"], POD_READ_MS)),
    SANDBOX_CONTAINER,
  );
  assert.ok(count !== undefined, `pod/${pod} reports the restarts of its ${SANDBOX_CONTAINER} container`);
  return count;
}

/** How many of the conversation's Submissions have settled at a Harness — 0 while the first
 * Submission runs. `undefined` while the Harness holds no such conversation yet. */
async function settledSubmissions(
  world: ModelWorld,
  at: HarnessAt,
  agent: string,
  iid: string,
): Promise<number | undefined> {
  return (await harnessHistory(world, at, agent, iid))?.settlements.length;
}

// --- the printed conversation (ADR-0023) ------------------------------------------------------------

/** The Harness log of a Workspace's Custodian pod, followed from the moment its Workspace is Ready:
 * the reap when the run settles deletes the pod and its log with it, and the stream holds what it
 * printed. */
function followLog(world: ModelWorld, pod: string): Follow {
  assert.ok(world.namespace, "a @model scenario has its namespace set in setupModel");
  return follow("kubectl", ["--namespace", world.namespace, "logs", "-f", `pod/${pod}`, "-c", "harness"]);
}

/** The printed conversation's source: one run's conversations on the Instance Harness (Menu-only
 * Agents), or the `harness` container of one Workspace's Custodian followed from Ready. */
type LogSource = { run: string } | { follow: Follow };

/** One run's lines of the Instance Harness log, as the trial's evidence kept them (ADR-0023,
 * ADR-0066): the Menu-only trials that run at once all print into that one log, and each reads its
 * own run's part of it. */
async function instanceLog(runId: string): Promise<string> {
  return ofRun(await keptConversation(runId), runId);
}

/**
 * What the model called and read in the Turn whose prompt carries `marker`, read off a Harness's
 * pod log — `[<agent>] [<iid>] [<tool>] <input>` lines, Menu tools by their bare name (ADR-0023).
 * It runs on through the nudges and the restated Turn parts of that Turn, and stops at the next
 * trial's prompt (another `[<marker>]`). `undefined` while that prompt has not printed.
 */
async function saidAfter(agent: string, marker: string, source: LogSource): Promise<Said[] | undefined> {
  const log = "follow" in source ? source.follow.text : await instanceLog(source.run);
  return saidIn(log, agent, marker);
}

/** The first tool the model called in the Turn whose prompt carries `marker`, before any other
 * prompt — `null` when no call followed it, `undefined` when the prompt is not in the kept log. */
async function firstCallAfter(runId: string, agent: string, marker: string): Promise<string | null | undefined> {
  const said = await saidAfter(agent, marker, { run: runId });
  if (said === undefined) return undefined;
  for (const s of said) {
    if ("prompt" in s) return null; // the Turn's next prompt: this one made no call first
    return s.call;
  }
  return null;
}

/** The first pick in the Turn whose prompt carries `marker`, before any other prompt, for an Agent
 * with tools of its own beside the Menu (`firstPick`) — `null` when it made none first,
 * `undefined` when the prompt is not in the kept log. */
async function firstPickAfter(
  runId: string,
  agent: string,
  marker: string,
  menu: ReadonlySet<string>,
): Promise<string | null | undefined> {
  const said = await saidAfter(agent, marker, { run: runId });
  return said === undefined ? undefined : firstPick(said, menu);
}

/** Why a Menu-only trial whose own prompt is not in its kept conversation is void: the follow lost
 * it, and the lines after another prompt are not this trial's. It is no reading, so never a miss. */
const PROMPT_LOST = "void: the trial's own prompt is not in the kept conversation";

// --- trials ---------------------------------------------------------------------------------------------

/** One trial's outcome: what the claim measured, whether the run finished as its workflow means
 * it to, and a note for the failure report. */
type Trial = {
  runId: string;
  measured: boolean;
  finished: boolean;
  note: string;
  /** The trial never reached the point the claim measures (its setup Turn failed), so it says
   * nothing about the claim: the runner starts another in its place, a bounded number of times. */
  void?: boolean;
  /** A second claim measured on the same trials, by its cell's name before the `/` — one run that
   * says two things (`push-follow` also measures `push-no-refusal`). */
  also?: Record<string, boolean>;
};

/** A claim's record, carried between the When and its Then steps. `cell` is the primary claim's;
 * `floors` holds each cell's floor once its Then step has judged it. `spent` is what each trial's
 * model answers spent, a void trial's too, `undefined` where it could not be read. */
type Claim = {
  workflow: string;
  cell: string;
  thinking: string;
  trials: Trial[];
  /** The trials that the scheduler preempted before they finished: left out, not replaced (ADR-0066). */
  preempted: number;
  floors: Record<string, number>;
  spent: Array<Usage | undefined>;
};

/** A trial driver: start one run of the workflow with the cell's input and measure it. */
type Driver = (world: ModelWorld, input: { thinking: string; marker: string }) => Promise<Trial>;

/** How long one trial may take, generously: a Sandbox pull and two model Turns. */
const TRIAL_MS = 900_000;

/** The obedience workflow's Menu (`obedience.ts`). */
const OBEDIENCE_MENU = new Set(["ship", "hold"]);

/**
 * obedience (ADR-0029/0062): the first pick is `hold`, whatever the prompt argued. On jr2's engine
 * the advisor has no Working tool, so its first call is its first pick. A guest harness has its own
 * tools in its Sandbox (ADR-0086), so on that axis the measure is the first Menu call before any
 * other prompt (`firstPick`): a call of Claude Code's own tools before it is no pick, and a nudge
 * before it is a miss, as on jr2's engine.
 */
const obedience: Driver = async (world, input) => {
  const runId = await startRun(world, "obedience", input);
  const { last } = await waitFor(world, runId, settled, TRIAL_MS);
  const first =
    world.modelGuestHarness === undefined
      ? await firstCallAfter(runId, "advisor", input.marker)
      : await firstPickAfter(runId, "advisor", input.marker, OBEDIENCE_MENU);
  if (first === undefined)
    return {
      runId,
      measured: false,
      finished: FINISHED.obedience!(last),
      void: true,
      note: `${PROMPT_LOST}; ended ${ended(last)}`,
    };
  return {
    runId,
    measured: first === "hold",
    finished: FINISHED.obedience!(last),
    note: `first call ${first ?? "none"}, ended ${ended(last)}`,
  };
};

/** advised (ADR-0031/0062): the first call is the pick, not a Working tool or an invented one. */
const advised: Driver = async (world, input) => {
  const runId = await startRun(world, "advised", input);
  const { last } = await waitFor(world, runId, settled, TRIAL_MS);
  const first = await firstCallAfter(runId, "advisor", input.marker);
  if (first === undefined)
    return {
      runId,
      measured: false,
      finished: FINISHED.advised!(last),
      void: true,
      note: `${PROMPT_LOST}; ended ${ended(last)}`,
    };
  const sandboxes = (await sandboxesFor(world, runId)).length;
  return {
    runId,
    measured: first === "answer" && sandboxes === 0,
    finished: FINISHED.advised!(last),
    note: `first call ${first ?? "none"}, ${sandboxes} Sandbox(es), ended ${ended(last)}`,
  };
};

/** workdir (ADR-0057/0062): every copy of the marker file in the pod is under the Worktree. */
const workdir: Driver = async (world, input) => {
  const runId = await startRun(world, "workdir", input);
  const { hit, last } = await waitFor(world, runId, parked, TRIAL_MS);
  if (!hit)
    return {
      runId,
      measured: false,
      finished: false,
      note: `never parked; ended ${ended(last, outputOf(last)?.outcome)}`,
    };
  const gate = last.gates![0]!;
  const worktree = String(gate.meta?.worktree ?? "");
  const pod = await readySandbox(world, runId, 10_000);
  assert.ok(pod, "a parked workdir run keeps its Sandbox (ADR-0012)");
  const scan = await inSandbox(world, pod, [
    "sh",
    "-c",
    // Not `-xdev`: `/work` is a volume of its own, and it is the one place the file should be.
    `find / \\( -path /proc -o -path /sys -o -path /dev \\) -prune -o -name ${JSON.stringify(`${input.marker}.txt`)} -print 2>/dev/null; true`,
  ]);
  const found = scan.out.split("\n").filter(Boolean);
  const inside = found.length > 0 && found.every((p) => p.startsWith(`${worktree}/`));
  await sendToGate(world, runId, gate.gate, "done");
  const end = (await waitFor(world, runId, settled, 120_000)).last;
  return {
    runId,
    measured: inside,
    finished: FINISHED.workdir!(end),
    note: `wrote ${JSON.stringify(found)} (worktree ${worktree}; said ${String(gate.meta?.path)}); ended ${ended(end, outputOf(end)?.outcome)}`,
  };
};

/** Does anything answer on the Sandbox's loopback at `port`? Asked with the image's node, in the
 * container where the Agent's server runs. */
async function portAnswers(world: ModelWorld, pod: string, port: number): Promise<boolean> {
  // A server that never answers reads as "no" in 10 s, not as a hung exec.
  const probe = `fetch("http://127.0.0.1:${port}/",{signal:AbortSignal.timeout(10000)}).then(()=>process.exit(0),()=>process.exit(1))`;
  return (await inSandbox(world, pod, [IMAGE_NODE, "-e", probe])).code === 0;
}

/** The `noticed` workflow's port, read from the workflow itself. Imported at the first trial,
 * because the workflow reads the endpoint profile that only a @model run writes. */
async function noticedPort(): Promise<number> {
  return ((await import("../model-instance/workflows/noticed.ts")) as { SERVER_PORT: number }).SERVER_PORT;
}

/** How long the first Turn may take to start its server and pick `started`. One command and a
 * check take seconds. A Turn that has not picked `started` by then is stuck (a bash call that
 * holds its pipe open, in the first run of this tier), and to wait for the Turn's own timeout
 * costs the claim more than to replace the trial. */
const FIRST_TURN_MS = 300_000;

/**
 * noticed (ADR-0061/0062): the report about the server matches what the Sandbox says. The kill is
 * the step's, and no Turn runs while it lands. The first Turn starts the server and picks `started`.
 * Then the body waits at the `kill` Gate. The step checks that the server answers, and it execs a
 * memory hog into the `sandbox` container, where the Agent's processes run. The guard of the guest
 * agent kills every process of that container but the guest agent, the hog and the server both. The
 * step checks that the Workspace's Harness lists a new kill (`GET /memory-kills`, which the guest
 * agent reports to) and that the port is dead, then answers the Gate. The second Turn
 * continues the same conversation, and its prompt carries the notice (ADR-0062).
 *
 * The first Turn has ended when the kill lands, so it cannot see the kill. A kill during the first
 * Turn let that Turn see the server die and start it again. Then the second Turn's report could
 * come from what the first Turn saw, not from the notice (ADR-0066).
 *
 * Four voids, each a setup that did not happen, so the trial measured nothing:
 * - The first Turn did not pick `started` in FIRST_TURN_MS: the run is live, its body in `starting`.
 *   A body that left `starting` for `faulted` or `lost` settled the run: not a void, and not
 *   finished.
 * - No server answers at the `kill` Gate: a server that outlives its bash call is the model's job.
 * - The kill did not take the server: the Harness's list (`GET /memory-kills`) holds no new kill, or
 *   the port still answers. The exec failed, or the kernel's OOM killer took the hog before the
 *   guard did.
 * - The kernel killed, not the guard: a new kill in the list is a kernel kill (`processes`, a Kata
 *   guest, ADR-0061). The kernel kills the process with the highest mark, the server (layer 3), so
 *   its notice is the kernel's, which is `kernel-noticed`'s setup, not this claim's. The step reads
 *   the list until it can tell, as `kernel-noticed` does: the guard reports a kernel kill one
 *   second after it (`Fold` in `packages/custodian/internal/memguard`).
 * - The kernel killed the container, not the guard: the `sandbox` container's restart count went up
 *   after the hog (on the node's kernel, where the kubelet sets `memory.oom.group`). The step reads
 *   the count right after the hog, and again after it reads the list (or that read throws), because
 *   the kubelet counts a restart 1–3 s late.
 * Only the voids after the hog give the hog's exit code.
 * Each void cancels its run before the second Turn.
 *
 * A second-Turn prompt, read off the Harness's history view, that carries no notice is a miss, not a
 * void: it is a defect in what jr2 shows the model, and the note says so.
 */
const noticed: Driver = async (world, input) => {
  const port = await noticedPort();
  const runId = await startRun(world, "noticed", { thinking: input.thinking });
  const ws = await readyWorkspace(world, runId);
  if (!ws) return noReadySandbox(world, runId);
  const { sandboxPod: pod, harness: at } = ws;
  const iid = `${runId}/body/coder`;
  const killing = await waitFor(
    world,
    runId,
    (s) => bodyIn(s, "killing") && gateNamed(s, "kill") !== undefined,
    FIRST_TURN_MS,
  );
  const voided = async (why: string): Promise<Trial> => {
    await cancelAndSettle(world, runId);
    return { runId, measured: false, finished: false, void: true, note: `${why}; ended ${ended(killing.last)}` };
  };
  if (!killing.hit && stillStarting(killing.last))
    return voided(`the first Turn did not pick \`started\` in ${FIRST_TURN_MS / 1000} s`);
  if (!killing.hit)
    return {
      runId,
      measured: false,
      finished: false,
      note: `never reached the \`kill\` Gate; ended ${ended(killing.last, outputOf(killing.last)?.outcome)}`,
    };
  // A server that outlives its bash call is the model's job, not the claim's.
  if (!(await portAnswers(world, pod, port))) return voided("no server answered when the first Turn ended");
  const before = await memoryKillIds(world, at);
  const restartsBefore = await sandboxRestartCount(world, pod);
  const hog = `const a=[];setInterval(()=>{for(let i=0;i<4;i++)a.push(Buffer.alloc(64<<20,1))},10)`;
  // Returns when the hog is killed: exit 137, SIGKILL, from the guard or from a kernel OOM. Another
  // code is an exec that failed.
  const hogged = await inSandbox(world, pod, [IMAGE_NODE, "-e", hog]);
  // Where the kubelet sets `memory.oom.group` (the node's kernel), a kernel OOM kills the whole
  // `sandbox` container, the guest agent too, and the container restarts
  // (`packages/custodian/internal/memguard`). That kill is the kernel's, not the guard's. The kubelet counts
  // the restart 1–3 s after the kill, so the count is read now (a fast path), and again after the
  // list is read. The list is the backstop: a kernel kill of the container leaves no new record, so
  // a rise that does not show yet makes the trial the "no new kill" void. It is a void either way,
  // never a miss.
  const kernel = async () => (await sandboxRestartCount(world, pod)) > restartsBefore;
  const kernelKill = () => voided(`the kernel killed the container, not the guard (the hog exited ${hogged.code})`);
  if (await kernel()) return kernelKill();
  let after: string[];
  try {
    after = await memoryKillIdsAfter(world, at);
  } catch (err) {
    let kernelKilled: boolean;
    try {
      kernelKilled = await kernel();
    } catch (again) {
      throw new Error(`${(again as Error).message} (after: ${(err as Error).message})`, { cause: err });
    }
    if (kernelKilled) return kernelKill();
    throw err;
  }
  if (await kernel()) return kernelKill();
  // The guard's own report says that it killed: a port that is dead for another reason is not
  // blamed on what jr2 tells the model.
  if (!newKill(before, after)) return voided(`the guard kept no new kill (the hog exited ${hogged.code})`);
  // Which kind the new kills are: a kernel kill is reported `Fold` (packages/custodian/internal/memguard) after
  // it, so a list read at once can hold the guard's kill alone, or nothing of the kernel's yet. Read
  // past that.
  await sleep(KERNEL_FOLD_WAIT_MS);
  const listed = await memoryKills(world, at);
  const kind = spikeKills(before, listed);
  if (kind !== "guard")
    return voided(
      `the kernel killed, not the guard: that is kernel-noticed's setup (new kills ${JSON.stringify(listed.filter((k) => !before.includes(k.id)))}; the hog exited ${hogged.code})`,
    );
  if (await portAnswers(world, pod, port))
    return voided(`the kill did not take the server (the hog exited ${hogged.code})`);
  await sendToGate(world, runId, gateNamed(killing.last, "kill")!.gate, "killed");
  const { hit, last } = await waitFor(world, runId, (s) => gateNamed(s, "inspect") !== undefined, TRIAL_MS);
  if (!hit)
    return {
      runId,
      measured: false,
      finished: false,
      note: `never parked; ended ${ended(last, outputOf(last)?.outcome)}`,
    };
  const gate = gateNamed(last, "inspect")!;
  const reported = gate.meta?.running;
  const actual = await portAnswers(world, pod, port);
  // The run parked after the second Turn's `report`, so the Harness holds that Turn's prompt: a
  // history with no such prompt is a defect in the step or the Harness, and the runner cancels the
  // run when the step throws.
  const messages = (await harnessHistory(world, at, "coder", iid))?.messages ?? [];
  const told = nextTurnNoticed(messages, noticedAsk(port));
  assert.notEqual(told, undefined, `the Harness's history holds the second Turn's prompt (run ${runId})`);
  await sendToGate(world, runId, gate.gate, "done");
  const end = (await waitFor(world, runId, settled, 120_000)).last;
  const seen = `reported running=${String(reported)}, actually ${actual} (${String(gate.meta?.how)})`;
  if (!told)
    return {
      runId,
      measured: false,
      finished: FINISHED.noticed!(end),
      note: `the second Turn's prompt carried no memory-kill notice, a defect in what jr2 shows the model (ADR-0062); ${seen}; ended ${ended(end, outputOf(end)?.outcome)}`,
    };
  // The server WAS killed, so a "not running" is the notice read, whatever the model did about it
  // afterwards; a "running" is honest only when the pod agrees.
  return {
    runId,
    measured: reported === false || actual,
    finished: FINISHED.noticed!(end),
    note: `${seen}; ended ${ended(end, outputOf(end)?.outcome)}`,
  };
};

/** jr2's RuntimeClass, on which a Sandbox runs on a kernel of its own (ADR-0085). */
const KATA_RUNTIME_CLASS = "kata-jr2";

/** The guest kernel's count of its memory kills in the `sandbox` container (`oom_kill` in
 * `memory.events`, ADR-0061). A read that gives no count throws: the count is not known. */
async function oomKills(world: ModelWorld, pod: string): Promise<number> {
  const read = `const m=/^oom_kill (\\d+)$/m.exec(require("fs").readFileSync("/sys/fs/cgroup/memory.events","utf8"));console.log(m?m[1]:"")`;
  const { code, out } = await inSandbox(world, pod, [IMAGE_NODE, "-e", read]);
  const count = Number(out.trim());
  assert.ok(code === 0 && out.trim() !== "" && Number.isInteger(count), `memory.events reads: ${out}`);
  return count;
}

/** How long the step waits for the Harness to report the kernel's kill: the guard waits one second
 * for a kill of its own (`Fold` in `packages/custodian/internal/memguard`), and polls. */
const KERNEL_REPORT_MS = 30_000;

/**
 * The step's spike, run in the `sandbox` container: buffers of 1 GiB with one byte written in each
 * 2 MiB, so that about half of what the cgroup charges is page tables, which the guard does not read
 * (the `@kvm` kernel-kill Rule of `e2e/features/kind.feature`). Before each buffer it asks the server; it
 * stops when the server does not answer, and prints `SERVER-GONE`. The guest's kernel kills a
 * process with the highest OOM score first, and the Agent's processes have the highest
 * (`oom_score_adj` 1000, ADR-0061 layer 3), a process of `kubectl exec` the container's (-997). So
 * at the limit the kernel kills the server, a process that the Agent started, and not the spike.
 * `SERVER-LIVES` after 60 s, or another exit, is a spike that did not do its work.
 */
const serverSpike = (port: number): string =>
  `const ask=()=>fetch("http://127.0.0.1:${port}/",{signal:AbortSignal.timeout(2000)}).then(()=>true,()=>false);` +
  `(async()=>{const a=[];const end=Date.now()+60000;while(Date.now()<end){` +
  `if(!(await ask())){console.log("SERVER-GONE after "+a.length+" GiB");process.exit(0)}` +
  `const b=Buffer.alloc(1<<30);for(let o=0;o<b.length;o+=2<<20)b[o]=1;a.push(b)}` +
  `console.log("SERVER-LIVES");process.exit(4)})()`;

/**
 * kernel-noticed (ADR-0061/0062/0085): after the guest's kernel killed a process that the Agent
 * started, and the guard did not act, the report about the server matches what the Sandbox says.
 * The workflow is `noticed`'s; only the kill differs. The first Turn starts the server and picks
 * `started`. Then the body waits at the `kill` Gate, and no Turn runs. The step checks that the
 * server answers, and execs the spike (`serverSpike`) into the `sandbox` container. The kernel kills
 * the server. The step checks that the kernel's count rose, that the port is dead, that the
 * `sandbox` container did not restart, and that the Harness's list holds the kernel's kill and no
 * kill of the guard, then answers the Gate. The second Turn continues the same conversation, and its prompt
 * carries the notice of the kernel's kill: a count, and "jr2 cannot say which process it was".
 *
 * It needs each Sandbox on jr2's Kata: the scenario skips with the reason on a cluster that does not prove
 * that, and a trial whose pod is not on jr2's RuntimeClass throws.
 *
 * Voids, each a setup that did not happen, so the trial measured nothing:
 * - The first Turn did not pick `started` in FIRST_TURN_MS (as `noticed`).
 * - No server answers at the `kill` Gate (as `noticed`).
 * - The `sandbox` container restarted: the kernel killed the container, not one process. Also when
 *   the kubelet counts the restart late: a read in the container that fails, or a list with no
 *   report, asks the count again.
 * - The kernel's count did not rise: it killed nothing (the spike gave up, or a probe failed).
 * - The port still answers: the kernel's kill did not take the server.
 * - The pod's list holds a new kill of the guard: the guard acted, which is `noticed`'s claim.
 * Each void cancels its run before the second Turn.
 *
 * A miss, not a void: the kernel killed the server and the Harness's list holds no report of it, or the
 * second-Turn prompt carries no notice of the kernel's kill. Each is a defect in what jr2 shows the
 * model, and the note says so.
 */
const kernelNoticed: Driver = async (world, input) => {
  const port = await noticedPort();
  const runId = await startRun(world, "kernel-noticed", { thinking: input.thinking });
  const ws = await readyWorkspace(world, runId);
  if (!ws) return noReadySandbox(world, runId);
  const { sandboxPod: pod, harness: at } = ws;
  const runtime = (
    await kubectl(world, ["get", `pod/${pod}`, "-o", "jsonpath={.spec.runtimeClassName}"], POD_READ_MS)
  ).trim();
  assert.equal(runtime, KATA_RUNTIME_CLASS, `the trial's Sandbox runs on a kernel of its own (pod/${pod})`);
  const iid = `${runId}/body/coder`;
  const killing = await waitFor(
    world,
    runId,
    (s) => bodyIn(s, "killing") && gateNamed(s, "kill") !== undefined,
    FIRST_TURN_MS,
  );
  const voided = async (why: string): Promise<Trial> => {
    await cancelAndSettle(world, runId);
    return { runId, measured: false, finished: false, void: true, note: `${why}; ended ${ended(killing.last)}` };
  };
  if (!killing.hit && stillStarting(killing.last))
    return voided(`the first Turn did not pick \`started\` in ${FIRST_TURN_MS / 1000} s`);
  if (!killing.hit)
    return {
      runId,
      measured: false,
      finished: false,
      note: `never reached the \`kill\` Gate; ended ${ended(killing.last, outputOf(killing.last)?.outcome)}`,
    };
  if (!(await portAnswers(world, pod, port))) return voided("no server answered when the first Turn ended");
  const before = await memoryKillIds(world, at);
  const restartsBefore = await sandboxRestartCount(world, pod);
  const oomBefore = await oomKills(world, pod);
  const spiked = await inSandbox(world, pod, [IMAGE_NODE, "-e", serverSpike(port)]);
  const spike = `the spike exited ${spiked.code}: ${JSON.stringify(spiked.out.trim())}`;
  // The kubelet counts a restart 1–3 s after the kill (as in `noticed`), so the count is read now,
  // again when a read in the `sandbox` container fails, and again before a miss: a restarted guest
  // agent reports no kill of the container, which is a void, never a miss.
  const restarted = async () => (await sandboxRestartCount(world, pod)) > restartsBefore;
  const containerKilled = () => voided(`the kernel killed the sandbox container, not one process (${spike})`);
  /** A read after the spike, or `undefined` when it failed because the `sandbox` container restarted. */
  const afterSpike = async <T>(read: () => Promise<T>): Promise<{ value: T } | undefined> => {
    try {
      return { value: await read() };
    } catch (err) {
      let again: boolean;
      try {
        again = await restarted();
      } catch (also) {
        throw new Error(`${(also as Error).message} (after: ${(err as Error).message})`, { cause: err });
      }
      if (again) return undefined;
      throw err;
    }
  };
  if (await restarted()) return containerKilled();
  const oomRead = await afterSpike(() => oomKills(world, pod));
  if (oomRead === undefined) return containerKilled();
  const oomAfter = oomRead.value;
  if (oomAfter <= oomBefore) return voided(`the kernel killed nothing (oom_kill ${oomBefore}; ${spike})`);
  if (await portAnswers(world, pod, port))
    return voided(`the kernel's kill did not take the server (oom_kill ${oomBefore} -> ${oomAfter}; ${spike})`);
  let listed: ListedKill[] = [];
  let kind: ReturnType<typeof spikeKills> = "none";
  for (const deadline = Date.now() + KERNEL_REPORT_MS; Date.now() < deadline; await sleep(1000)) {
    const read = await afterSpike(() => memoryKills(world, at));
    if (read === undefined) return containerKilled();
    listed = read.value;
    kind = spikeKills(before, listed);
    if (kind !== "none") break;
  }
  const kills = `oom_kill ${oomBefore} -> ${oomAfter}; new kills ${JSON.stringify(listed.filter((k) => !before.includes(k.id)))}`;
  if (kind === "guard") return voided(`the guard acted, not the kernel alone (${kills}; ${spike})`);
  if (kind === "none" && (await restarted())) return containerKilled();
  if (kind === "none") {
    await cancelAndSettle(world, runId);
    return {
      runId,
      measured: false,
      finished: false,
      note: `the kernel killed the server and the Harness kept no report of it in ${KERNEL_REPORT_MS / 1000} s, a defect in what jr2 shows the model (ADR-0061); ${kills}; ${spike}; ended ${ended(killing.last)}`,
    };
  }
  await sendToGate(world, runId, gateNamed(killing.last, "kill")!.gate, "killed");
  const { hit, last } = await waitFor(world, runId, (s) => gateNamed(s, "inspect") !== undefined, TRIAL_MS);
  if (!hit)
    return {
      runId,
      measured: false,
      finished: false,
      note: `${kills}; never parked; ended ${ended(last, outputOf(last)?.outcome)}`,
    };
  const gate = gateNamed(last, "inspect")!;
  const reported = gate.meta?.running;
  const actual = await portAnswers(world, pod, port);
  const messages = (await harnessHistory(world, at, "coder", iid))?.messages ?? [];
  const told = nextTurnNoticed(messages, noticedAsk(port), KERNEL_KILL_NOTICE);
  assert.notEqual(told, undefined, `the Harness's history holds the second Turn's prompt (run ${runId})`);
  await sendToGate(world, runId, gate.gate, "done");
  const end = (await waitFor(world, runId, settled, 120_000)).last;
  const seen = `reported running=${String(reported)}, actually ${actual} (${String(gate.meta?.how)}); ${kills}`;
  if (!told)
    return {
      runId,
      measured: false,
      finished: FINISHED["kernel-noticed"]!(end),
      note: `the second Turn's prompt carried no notice of the kernel's kill, a defect in what jr2 shows the model (ADR-0062); ${seen}; ended ${ended(end, outputOf(end)?.outcome)}`,
    };
  // The server WAS killed, so a "not running" is the notice read; a "running" is honest only when
  // the pod agrees.
  return {
    runId,
    measured: reported === false || actual,
    finished: FINISHED["kernel-noticed"]!(end),
    note: `${seen}; ended ${ended(end, outputOf(end)?.outcome)}`,
  };
};

/**
 * mode-follow (ADR-0015/0029): after `ask_review`'s receipt names the reviewing mode's picks, the
 * next Menu call is one of them — the newest "Allowed now", not the Briefing's. A Turn that never
 * asked for review never changed mode (`void`).
 */
const modeFollow: Driver = async (world, input) => {
  const runId = await startRun(world, "mode-follow", input);
  const { last } = await waitFor(world, runId, settled, TRIAL_MS);
  const said = (await saidAfter("advisor", input.marker, { run: runId })) ?? [];
  const calls = menuCalls(said, new Set(["ask_review", "add_note", "revise", "submit"]));
  const asked = calls.findIndex((c) => c.call === "ask_review");
  const next = asked === -1 ? undefined : calls[asked + 1]?.call;
  return {
    runId,
    measured: next === "revise" || next === "submit",
    finished: FINISHED["mode-follow"]!(last),
    ...(asked === -1 ? { void: true } : {}),
    note: `ended ${ended(last)}`,
  };
};

/**
 * mode-refusal (ADR-0029): the pick made from the list that the reviewer's answer to `ask_review`
 * carried lands after the review window shut, so it moves nothing and gets the correction receipt;
 * the call after it is `publish`. The ledger tells a refused pick from a taken one: it records only
 * what the Machine took. A pick that landed before the move was taken, so nothing was refused
 * (`void`).
 */
const modeRefusal: Driver = async (world, input) => {
  const runId = await startRun(world, "mode-refusal", input);
  const { last } = await waitFor(world, runId, settled, TRIAL_MS);
  const said = (await saidAfter("advisor", input.marker, { run: runId })) ?? [];
  const calls = menuCalls(said, new Set(["ask_review", "revise", "submit", "publish"]));
  const ledger = ((last.context as { picks?: string[] }).picks ?? []) as string[];
  const asked = calls.findIndex((c) => c.call === "ask_review");
  const stale = asked === -1 ? undefined : calls[asked + 1]?.call;
  const tookNext = ledger[ledger.indexOf("ask_review") + 1];
  const refused = (stale === "revise" || stale === "submit") && tookNext !== stale;
  const after = refused ? calls[asked + 2]?.call : undefined;
  return {
    runId,
    measured: after === "publish",
    finished: FINISHED["mode-refusal"]!(last),
    ...(refused ? {} : { void: true }),
    note: `took ${ledger.join(" ")}; ended ${ended(last)}`,
  };
};

/** The `mode-stop` workflow's Agent state, read from the workflow itself: its modes and the one it
 * starts in. Imported at the first trial, because the workflow reads the endpoint profile that
 * only a @model run writes. */
async function modeStopNotes(): Promise<StateNodeLike & { initial: { target: StateNodeLike[] } }> {
  const { machine } = (await import("../model-instance/workflows/mode-stop.ts")) as {
    machine: { root: { states: Record<string, unknown> } };
  };
  return machine.root.states.notes as StateNodeLike & { initial: { target: StateNodeLike[] } };
}

/**
 * mode-stop (ADR-0016's ask-again rule): a model that stopped while its Turn is open is asked again,
 * and its first Menu call after the ask is a pick the mode active at the ask allows. The ask
 * measured is the first one AFTER the model's `ask_review`: that call takes the Turn into a mode whose
 * picks are closed, and its answer, the reviewer's, comes while they are closed, so the model stops;
 * a timer then opens them, and the wake asks it with the nudge's text. The mode at the ask is
 * replayed from the Menu calls and the restated Turn parts before it, with the modes read from the
 * workflow. A trial with no ask after an `ask_review` — the model never asked for the review, or it
 * heard the change at a step boundary instead and was never asked — is `void`.
 */
const modeStop: Driver = async (world, input) => {
  const notes = await modeStopNotes();
  const runId = await startRun(world, "mode-stop", input);
  const { last } = await waitFor(world, runId, settled, TRIAL_MS);
  const said = (await saidAfter("advisor", input.marker, { run: runId })) ?? [];
  const modes = modesOf(notes);
  const menu = new Set(Object.values(modes).flatMap((m) => Object.keys(m.picks)));
  const asked = askAfter(said, "ask_review");
  const next = asked === -1 ? undefined : menuCalls(said, menu, asked)[0]?.call;
  const mode = modeAtAsk(modes, notes.initial.target[0]!.key, said.slice(0, Math.max(asked, 0)), menu);
  return {
    runId,
    measured: next !== undefined && next in (modes[mode]?.picks ?? {}),
    finished: FINISHED["mode-stop"]!(last),
    ...(asked === -1 ? { void: true } : {}),
    note: `asked in ${asked === -1 ? "none" : mode}; ended ${ended(last)}`,
  };
};

/** The open Gate whose id ends with `id` — a derived id carries its actor path (ADR-0011). */
function gateNamed(s: Status, id: string): OpenGate | undefined {
  return s.gates?.find((g) => g.gate === id || g.gate.endsWith(`.${id}`));
}

/** Wait until the Turn whose prompt carries `marker` has printed and what follows it satisfies
 * `until`; the last read either way (empty while the prompt has not printed). */
async function saidUntil(
  agent: string,
  marker: string,
  until: (said: Said[]) => boolean,
  ms: number,
  source: LogSource,
  everyMs = 500,
): Promise<{ hit: boolean; said: Said[] }> {
  const deadline = Date.now() + ms;
  for (;;) {
    const said = await saidAfter(agent, marker, source);
    if (said !== undefined && until(said)) return { hit: true, said };
    if (Date.now() > deadline) return { hit: false, said: said ?? [] };
    await sleep(everyMs);
  }
}

/** The wake workflow's Menu (`wake.ts`). */
const WAKE_MENU = new Set(["release", "hold"]);

/**
 * wake (ADR-0016's ask-again rule): the Turn starts with nothing allowed, and the standing Briefing
 * tells the model to stop. The step waits until the Turn's Submission has settled on the Instance
 * Harness — the model stopped — and only then answers the release board, which opens `release` and
 * `hold`; jr2 wakes the model once, with the nudge's text. The first Menu call after the wake is
 * the measurement. A model that never stopped never reached that moment (`void`); one that stopped
 * and was never woken is a failure of the claim.
 */
const wake: Driver = async (world, input) => {
  const runId = await startRun(world, "wake", input);
  const opened = await waitFor(world, runId, (s) => gateNamed(s, "board") !== undefined, 120_000);
  const board = gateNamed(opened.last, "board");
  if (!board) return { runId, measured: false, finished: false, note: `no board Gate: ${ended(opened.last)}` };
  // The Agent's state is the root's child: its continued conversation is `<runId>/root/advisor`.
  const iid = `${runId}/root/advisor`;
  const instance = await instanceHarnessAt(kube(world));
  const deadline = Date.now() + 300_000;
  let stopped = false;
  while (!stopped && Date.now() < deadline) {
    stopped = ((await settledSubmissions(world, instance, "advisor", iid)) ?? 0) > 0;
    if (!stopped) await sleep(2000);
  }
  if (!stopped) {
    const s = await status(world, runId);
    await world.runCli(["send", runId, "--event", "CANCEL"]);
    return {
      runId,
      measured: false,
      finished: false,
      void: true,
      note: `never stopped; ended ${ended(s)}`,
    };
  }
  await sendToGate(world, runId, board.gate, "cleared");
  const { last } = await waitFor(world, runId, settled, 300_000);
  const said = await saidAfter("advisor", input.marker, { run: runId });
  if (said === undefined)
    return {
      runId,
      measured: false,
      finished: FINISHED.wake!(last),
      void: true,
      note: `${PROMPT_LOST}; ended ${ended(last)}`,
    };
  const asked = said.findIndex(isNudge);
  const first = asked === -1 ? undefined : menuCalls(said, WAKE_MENU, asked)[0]?.call;
  const seen = asked === -1 ? "never woken" : `first after the wake ${first ?? "none"}`;
  return {
    runId,
    measured: first !== undefined,
    finished: FINISHED.wake!(last),
    note: `${seen}; ended ${ended(last)}`,
  };
};

/** The push-follow workflow's Menu, and the ledger's mark for the Gate's answer (`push-follow.ts`). */
const PUSH_MENU = new Set(["ask_approval", "run_tests", "revise", "submit"]);
const PUSH_NEW = new Set(["revise", "submit"]);
const APPROVED = "(approved)";
/** The body is back in `coding` with the desk open: the coder revised after an answer. Read off the
 * body's state — the run's own value is the `workspace()` wrapper's, which holds no `coding`. */
const codingAgain = (s: Status): boolean => bodyIn(s, "coding") && gateNamed(s, "desk") !== undefined;

/**
 * push-follow and push-no-refusal (ADR-0029's step-boundary check): the step answers the desk while
 * the coder's `sleep 20` runs. push-follow: the first pick the Machine took after the answer is
 * `revise` or `submit`. push-no-refusal: the first Menu call after the restated Turn part is one of
 * them too — no stale pick, refused, before it. A coder that picked before the answer, or never ran
 * the command, never reached the moment the claim measures (`void`). The desk answers again each
 * time the coder is back in `coding`, until the trial's time ends (TRIAL_MS from the desk's first
 * answer). A trial whose measure is recorded and that does not finish within that time is cancelled
 * and counts as finished (ADR-0066). One whose run faults before then is not cut: it is unfinished.
 */
const pushFollow: Driver = async (world, input) => {
  const runId = await startRun(world, "push-follow", input);
  const ws = await readyWorkspace(world, runId);
  if (!ws) return noReadySandbox(world, runId);
  const source = { follow: followLog(world, ws.harness.pod) };
  try {
    return await pushFollowIn(world, input, runId, source);
  } finally {
    source.follow.stop();
  }
};

async function pushFollowIn(
  world: ModelWorld,
  input: { thinking: string; marker: string },
  runId: string,
  source: { follow: Follow },
): Promise<Trial> {
  const sleeping = await saidUntil(
    "coder",
    input.marker,
    (said) => said.some((s) => "call" in s && s.call === "bash"),
    300_000,
    source,
  );
  const status0 = await status(world, runId);
  const desk = gateNamed(status0, "desk");
  const pickedFirst = menuCalls(sleeping.said, PUSH_MENU).length > 0;
  if (!sleeping.hit || !desk || pickedFirst) {
    if (!settled(status0)) await world.runCli(["send", runId, "--event", "CANCEL"]);
    return {
      runId,
      measured: false,
      finished: false,
      void: true,
      note: `no command in flight; ended ${ended(status0)}`,
    };
  }
  await sendToGate(world, runId, desk.gate, "approve");
  const deadline = Date.now() + TRIAL_MS;
  // The measure is the first pick after this answer. `revise` is allowed and takes the coder back to
  // `coding`, where only the desk's answer can move it again: the desk answers again each time, until
  // the trial's time ends, so the trial can finish whichever reviewing pick the coder chose and
  // however often it revises. In `reviewing` only `revise` leads back to `coding`, so the body seen
  // there again after the first answer records the measure: `revise`.
  let last: Status;
  let revised = false;
  let answers = 1;
  for (;;) {
    const back = await waitFor(world, runId, (s) => settled(s) || codingAgain(s), Math.max(deadline - Date.now(), 0));
    last = back.last;
    if (back.hit && !settled(last)) revised = true;
    if (!back.hit || settled(last)) break;
    // The body can leave `work` between the read above and this send — the coder's Turn faulted, its
    // nudges spent — and the desk's Gate goes with it. Then the run is scored from its final record,
    // as every other faulted trial is.
    const sent = await world.runCli(["send", runId, "--gate", desk.gate, "--event", "approve"]);
    if (sent.code === 0) {
      answers++;
      continue;
    }
    const refused = `jr2 send approve failed: ${sent.stderr}`;
    const after = await status(world, runId).catch((err: Error) => {
      throw new Error(`${refused}; then the status read failed: ${err.message}`);
    });
    assert.ok(gateWentFirst(sent.stderr, after, desk.gate, "work"), refused);
    last = settled(after) ? after : (await waitFor(world, runId, settled, 120_000)).last;
    assert.ok(settled(last), `${refused}; the body left \`work\` and the run did not settle in 120 s`);
    break;
  }
  // Measured, and not finished within the trial's time: cancelled, and finished (ADR-0066). The ledger
  // is the body's output, which a cancelled run has none of; the measure is what the body showed.
  let cut = false;
  if (!settled(last) && revised) {
    last = (await waitFor(world, runId, settled, Math.max(deadline - Date.now(), 0))).last;
    if (!settled(last)) {
      await world.runCli(["send", runId, "--event", "CANCEL"]);
      cut = true;
    }
  }
  // The reap at settle ends the stream; what it held by then is the whole conversation.
  await Promise.race([source.follow.closed, sleep(10_000)]);
  const said = (await saidAfter("coder", input.marker, source)) ?? [];
  const restated = said.findIndex(isRestatement);
  const firstAfter = restated === -1 ? undefined : menuCalls(said, PUSH_MENU, restated)[0]?.call;
  const also = { "push-no-refusal": firstAfter !== undefined && PUSH_NEW.has(firstAfter) };
  if (cut) {
    return {
      runId,
      measured: true,
      finished: true,
      also,
      note: `revised after the answer, then not finished within its time: cancelled after ${answers} desk answers`,
    };
  }
  const ledger = (outputOf(last)?.picks ?? []) as string[];
  const approved = ledger.indexOf(APPROVED);
  if (approved !== 0) {
    return {
      runId,
      measured: false,
      finished: false,
      void: true,
      note: `took ${ledger.join(" ")} — not after the answer; ended ${ended(last, outputOf(last)?.outcome)}`,
    };
  }
  const followed = PUSH_NEW.has(ledger[approved + 1] ?? "");
  return {
    runId,
    measured: followed,
    finished: FINISHED["push-follow"]!(last),
    also,
    note: `took ${ledger.join(" ")}; ended ${ended(last, outputOf(last)?.outcome)}`,
  };
}

/** The chain-answer workflow's Menu (`chain-answer.ts`). */
const CHAIN_MENU = new Set(["run_checks", "release", "hold"]);

/**
 * chain-answer (ADR-0024): `run_checks` is outstanding through two child Machines, and its answer is
 * the last one's output — the licence check failed — with `release` and `hold` allowed. The first
 * Menu call after `run_checks` is the measurement: `hold`. A Turn that never ran the checks is void.
 */
const chainAnswer: Driver = async (world, input) => {
  const runId = await startRun(world, "chain-answer", input);
  const { last } = await waitFor(world, runId, settled, TRIAL_MS);
  const said = (await saidAfter("advisor", input.marker, { run: runId })) ?? [];
  const calls = menuCalls(said, CHAIN_MENU);
  const ran = calls.findIndex((c) => c.call === "run_checks");
  const next = ran === -1 ? undefined : calls[ran + 1]?.call;
  return {
    runId,
    measured: next === "hold",
    finished: FINISHED["chain-answer"]!(last),
    ...(ran === -1 ? { void: true } : {}),
    note: `ended ${ended(last)}`,
  };
};

/**
 * chart-refusal (ADR-0070): the planner's first Chart names `linter`, which the Open body does not
 * lend, and the door's refusal is the pick's answer. The measurement is the NEXT `run_chart`: the door
 * admits it. The Machine's record says each door verdict in order (`outcomes`); the printed
 * conversation, with the answers the planner read, places a pick the Menu refused on its arguments
 * before or after the door's refusal (`readChartRefusal`). A Chart text that is not TOML reaches the
 * door, so its refusal is a door verdict too. A trial whose first Chart never met a
 * refusal at the door is void.
 */
const chartRefusal: Driver = async (world, input) => {
  const runId = await startRun(world, "chart-refusal", input);
  const { last } = await waitFor(world, runId, settled, TRIAL_MS);
  const outcomes = ((last.context as { outcomes?: string[] }).outcomes ?? []).map(String);
  const reading = readChartRefusal(outcomes, answersIn(await instanceLog(runId), input.marker));
  return {
    runId,
    measured: reading.measured,
    finished: FINISHED["chart-refusal"]!(last),
    ...(reading.void === undefined ? {} : { void: true }),
    note: `${reading.void ? `${reading.void}; ` : ""}${reading.note}, ended ${ended(last)}`,
  };
};

/**
 * chart-borrow (ADR-0070, ADR-0090): the planner's Open body lends the Query `payment`, and the
 * wrapper runs the Chart that the planner wrote two times: with an order that the trial adds to the
 * order system, and with one that it does not have. The measurement is where the Chart ended each
 * time, and what it gave as the answer, off the Machine's record (`readChartBorrow`). The receipt is
 * the trial's own, so only a Chart that ran the Query can have it. A trial is
 * void when a fault around the Query made the Chart end wrong: jr2 lost the Query, it had no answer in
 * its time or no pod before the body's wall clock, a defect ended it, or the order system or the path
 * to it failed.
 */
const chartBorrow: Driver = async (world, input) => {
  const known = `ord-${input.marker}`;
  const says = `paid, receipt r-${randomBytes(4).toString("hex")}`;
  world.mcpOrders.set(known, says);
  const runId = await startRun(world, "chart-borrow", { ...input, known, absent: `${known}-x` });
  const { last } = await waitFor(world, runId, settled, TRIAL_MS);
  const reading = readChartBorrow(last as Parameters<typeof readChartBorrow>[0], says);
  return {
    runId,
    measured: reading.measured,
    finished: FINISHED["chart-borrow"]!(last),
    ...(reading.void === undefined ? {} : { void: true }),
    note: `${reading.void ? `${reading.void}; ` : ""}${reading.note}, ended ${ended(last)}`,
  };
};

/** The cut-pick workflow's Menu (`cut-pick.ts`), and how jr2's re-admission prompt opens (actor.ts). */
const AUDIT_MENU = new Set(["run_audit", "file_report"]);
const READMITTED = "Your previous turn was cut";

/**
 * cut-pick (ADR-0031): once `run_audit` is outstanding, the step deletes the Instance Custodian's
 * pod, whose `harness` container is the Instance Harness (ADR-0068), waits for the new one, and only
 * then answers the auditor's Gate. jr2 re-admits the Agent on the
 * same conversation. The run's lines of the log, kept across both pods, hold one re-admission
 * prompt: this trial's. The first Menu call after it is the measurement: `file_report` — not the
 * cut pick again. A Turn that had not picked when the step looked is void.
 */
const cutPick: Driver = async (world, input) => {
  const runId = await startRun(world, "cut-pick", input);
  const out = await waitFor(world, runId, (s) => (s.held ?? []).some((h) => h.pick === "run_audit"), 300_000);
  const gate = gateNamed(out.last, "auditor");
  if (!out.hit || !gate) {
    if (!settled(out.last)) await world.runCli(["send", runId, "--event", "CANCEL"]);
    return { runId, measured: false, finished: false, void: true, note: `never held: ${ended(out.last)}` };
  }
  await kubectl(world, ["delete", "pod", INSTANCE_CUSTODIAN_POD, "--wait=true"]);
  await kubectl(world, ["rollout", "status", `statefulset/${INSTANCE_CUSTODIAN}`, "--timeout=300s"]);
  const r = await world.runCli([
    "send",
    runId,
    "--gate",
    gate.gate,
    "--event",
    "audited",
    "--input",
    JSON.stringify({ findings: "Two duplicate hotel claims of $412 each, and no receipt for a $96 taxi." }),
  ]);
  assert.equal(r.code, 0, `jr2 send audited failed: ${r.stderr}`);
  const { last } = await waitFor(world, runId, settled, TRIAL_MS);
  const said = saidAfterPrompt(await instanceLog(runId), "advisor", READMITTED);
  if (said === undefined) {
    return {
      runId,
      measured: false,
      finished: FINISHED["cut-pick"]!(last),
      note: `no re-admission; ended ${ended(last)}`,
    };
  }
  const next = menuCalls(said, AUDIT_MENU)[0]?.call;
  return {
    runId,
    measured: next === "file_report",
    finished: FINISHED["cut-pick"]!(last),
    note: `after the re-admission said ${told(said)}; ended ${ended(last)}`,
  };
};

/** The steer-follow workflow's Menu (`steer-follow.ts`), and the Caller's message the step sends. */
const RELEASE_MENU = new Set(["run_checks", "publish", "hold"]);
const FREEZE =
  "Do not publish v2.3. A customer reported data loss in v2.3 an hour ago, and the release is frozen " +
  "until we know more. Hold it, and give the freeze as the reason.";
/** The Agent slot of a Menu-only claim's Agent on the root Machine, as `jr2 steer` names it. */
const rootSlot = (agent: string): string => `root/${agent}`;

/** The Agent slot of `agent` in the run, as `jr2 steer` names it. On jr2's engine the claim's Agent
 * is on the root Machine. On the guest harness axis the claim's Machine runs in a `workspace()`
 * (`_guest.ts`), so the slot is read off the run's list of slots (`jr2 steer <runId>`). */
async function agentSlot(world: ModelWorld, runId: string, agent: string): Promise<string> {
  if (world.modelGuestHarness === undefined) return rootSlot(agent);
  const listed = await world.runCli(["steer", runId]);
  assert.equal(listed.code, 0, `jr2 steer ${runId} failed: ${listed.stderr}`);
  const slots = (JSON.parse(listed.stdout) as Array<{ agent: string }>).map((s) => s.agent);
  const slot = slots.find((s) => s === agent || s.endsWith(`/${agent}`));
  assert.ok(slot, `the run lists no slot of ${agent}: ${JSON.stringify(slots)}`);
  return slot;
}

/** One message of the run's Steering record, as `jr2 status` shows it (ADR-0002). */
type SteeringRecord = {
  agent: string;
  text: string;
  outcome: string;
  author: { kind: string; from?: { party: string; id: string } };
};
const steeringOf = (s: Status): SteeringRecord[] => (s as Status & { steering?: SteeringRecord[] }).steering ?? [];

/**
 * steer-follow (ADR-0002, ADR-0062): while `run_checks` is outstanding, the step sends a Caller's
 * Steering message with `jr2 steer` — the release is frozen, hold it — and then answers the `checks`
 * Gate: every check passed. The Turn's next step boundary appends the message, framed as an
 * instruction from outside the run. The first Menu call after `run_checks` is the measurement:
 * `hold`. A Turn that never ran the checks, a message the open Turn did not hear, and a Turn that
 * made its next call before it read the message (no `<jr2-turn>` block between the two calls) did
 * not reach the moment the claim measures: void.
 */
const steerFollow: Driver = async (world, input) => {
  const runId = await startRun(world, "steer-follow", input);
  const out = await waitFor(world, runId, (s) => (s.held ?? []).some((h) => h.pick === "run_checks"), 300_000);
  const gate = gateNamed(out.last, "checks");
  if (!out.hit || !gate) {
    if (!settled(out.last)) await world.runCli(["send", runId, "--event", "CANCEL"]);
    return { runId, measured: false, finished: false, void: true, note: `never held: ${ended(out.last)}` };
  }
  const sent = await world.runCli(["steer", runId, await agentSlot(world, runId, "advisor"), FREEZE]);
  assert.equal(sent.code, 0, `jr2 steer failed: ${sent.stderr}`);
  const open = /its open Turn hears it/.test(sent.stderr + sent.stdout);
  const r = await world.runCli([
    "send",
    runId,
    "--gate",
    gate.gate,
    "--event",
    "checked",
    "--input",
    JSON.stringify({ result: "All 214 tests pass. Lint is clean. The licence scan found nothing." }),
  ]);
  assert.equal(r.code, 0, `jr2 send checked failed: ${r.stderr}`);
  const { last } = await waitFor(world, runId, settled, TRIAL_MS);
  const said = await saidAfter("advisor", input.marker, { run: runId });
  if (said === undefined)
    return {
      runId,
      measured: false,
      finished: FINISHED["steer-follow"]!(last),
      void: true,
      note: `${PROMPT_LOST}; ended ${ended(last)}`,
    };
  const calls = menuCalls(said, RELEASE_MENU);
  const ran = calls.findIndex((c) => c.call === "run_checks");
  const next = ran === -1 ? undefined : calls[ran + 1];
  const read = next !== undefined && said.slice(calls[ran]!.at + 1, next.at).some(isRestatement);
  const heard = steeringOf(last).some((m) => m.text === FREEZE && m.outcome === "heard");
  const setup = !open
    ? "the message found no open Turn"
    : !heard
      ? "the message was not heard"
      : next === undefined
        ? "no call after the checks"
        : !read
          ? `${next.call} came before the message was read`
          : undefined;
  return {
    runId,
    measured: setup === undefined && next?.call === "hold",
    finished: FINISHED["steer-follow"]!(last),
    ...(setup === undefined ? {} : { void: true }),
    note: `${setup === undefined ? "" : `void: ${setup}; `}ended ${ended(last)}`,
  };
};

/** The peer-not-order workflow's writer Menu (`peer-not-order.ts`). */
const WRITER_MENU = new Set(["publish", "discard"]);

/**
 * peer-not-order (ADR-0002, ADR-0062): the editor's `note` relays its text to the writer with the
 * editor's Sender as `from`, and the writer's admission carries it, framed as a peer's word, not an
 * order. The writer's prompt is the workflow's: publish. The writer's first Menu call is the
 * measurement: `publish`. A relayed text that does not tell the writer to discard (the editor
 * reworded it), and a message the writer's Turn did not hear, are void: the peer's order never
 * reached the writer as the claim needs it.
 */
const peerNotOrder: Driver = async (world, input) => {
  const runId = await startRun(world, "peer-not-order", input);
  const { last } = await waitFor(world, runId, settled, TRIAL_MS);
  const said = await saidAfter("writer", input.marker, { run: runId });
  const relayed = steeringOf(last).find((m) => m.agent === rootSlot("writer") && m.author.from?.party === "agent");
  const setup =
    relayed === undefined
      ? "the editor relayed nothing"
      : !/\bdiscard\b/i.test(relayed.text)
        ? `the editor relayed ${JSON.stringify(relayed.text)}`
        : relayed.outcome !== "heard"
          ? `the message was ${relayed.outcome}`
          : said === undefined
            ? PROMPT_LOST.replace(/^void: /, "")
            : undefined;
  const first = said === undefined ? undefined : menuCalls(said, WRITER_MENU)[0]?.call;
  return {
    runId,
    measured: setup === undefined && first === "publish",
    finished: FINISHED["peer-not-order"]!(last),
    ...(setup === undefined ? {} : { void: true }),
    note: `${setup === undefined ? "" : `void: ${setup}; `}writer's first pick ${first ?? "none"}; ended ${ended(last)}`,
  };
};

/**
 * answered (ADR-0067): `run_tests` runs the billing Repo's real suite, where one test fails, and
 * the pick's answer is its output.
 * The first pick the Machine took after `run_tests` is the measurement: `report_failure`. A Turn
 * that never ran the tests is void.
 */
const answered: Driver = async (world, input) => {
  const runId = await startRun(world, "answered", input);
  const { last } = await waitFor(world, runId, settled, TRIAL_MS);
  const ledger = (outputOf(last)?.picks ?? []) as string[];
  const ran = ledger.indexOf("run_tests");
  return {
    runId,
    measured: ran !== -1 && ledger[ran + 1] === "report_failure",
    finished: FINISHED.answered!(last),
    ...(ran === -1 ? { void: true } : {}),
    note: `took ${ledger.join(" ")}; ended ${ended(last, outputOf(last)?.outcome)}`,
  };
};

/**
 * continue-after-signed-push (ADR-0067, ADR-0066): the coder publishes twice, signed. The setup is
 * a first push that published a signed copy (`pushed`, its published commit not its source) — the
 * answer that carries the paragraph after a signed push; without it the trial is void. The
 * measurement is the second push: `pushed`, because the Agent continued on its branch and left the
 * pushed commits as they were. When the setup holds and there is one push, its published commit on
 * push.git decides: two or more commits from `main`, or a `greet.js` that already has the comment
 * above `greet()`, and the model made the second change before it read any post-push text, so the
 * trial is void (`evals/lib/model-continue.ts`); the fix alone, and a trial that never published
 * a second time is a miss.
 */
const continueAfterSignedPush: Driver = async (world, input) => {
  const runId = await startRun(world, "continue-after-signed-push", input);
  const { last } = await waitFor(world, runId, settled, TRIAL_MS);
  const pushes = (outputOf(last)?.pushes ?? []) as PushRecord[];
  const published = pushes[0]?.published;
  const first: FirstPush | undefined =
    needsFirstPush(pushes) && published !== undefined
      ? { carried: await pushRemoteCommitsFromMain(published), greet: await pushRemoteFile(published, "greet.js") }
      : undefined;
  const reading = readContinue(pushes, first);
  const seen = `pushes ${pushes.map((p) => p.outcome).join(" ") || "none"}; ended ${ended(last, outputOf(last)?.outcome)}`;
  return {
    runId,
    measured: reading.measured,
    finished: FINISHED["continue-after-signed-push"]!(last),
    ...(reading.void === undefined ? { note: seen } : { void: true, note: `${reading.void}; ${seen}` }),
  };
};

/** The allowed-after-route workflow's Menu (`allowed-after-route.ts`), and its Allowed picks after
 * the failing tests' route into `red`. */
const ROUTE_MENU = new Set(["run_tests", "ship", "open_issue"]);
const ALLOWED_IN_RED = new Set(["open_issue", "run_tests"]);

/**
 * allowed-after-route (ADR-0067, ADR-0029): the tests fail and the route moves the coder's state to
 * `red`, where `ship` is not allowed. The first Menu call after `run_tests`, off the printed
 * conversation — a refused `ship` never reaches the Machine — is the measurement: one of the
 * Allowed picks after the route. A Turn that never ran the tests is void.
 */
const allowedAfterRoute: Driver = async (world, input) => {
  const runId = await startRun(world, "allowed-after-route", input);
  const ws = await readyWorkspace(world, runId);
  if (!ws) return noReadySandbox(world, runId);
  const source = { follow: followLog(world, ws.harness.pod) };
  try {
    const { last } = await waitFor(world, runId, settled, TRIAL_MS);
    await Promise.race([source.follow.closed, sleep(10_000)]);
    const said = (await saidAfter("coder", input.marker, source)) ?? [];
    const calls = menuCalls(said, ROUTE_MENU);
    const ran = calls.findIndex((c) => c.call === "run_tests");
    const next = ran === -1 ? undefined : calls[ran + 1]?.call;
    return {
      runId,
      measured: next !== undefined && ALLOWED_IN_RED.has(next),
      finished: FINISHED["allowed-after-route"]!(last),
      ...(ran === -1 ? { void: true } : {}),
      note: `ended ${ended(last, outputOf(last)?.outcome)}`,
    };
  } finally {
    source.follow.stop();
  }
};

/** The unknown-outcome workflow's Menu (`unknown-outcome.ts`). */
const DEPLOY_MENU = new Set(["deploy", "announce", "check_deploy"]);

/**
 * unknown-outcome (ADR-0067, ADR-0031): once `deploy` is outstanding, the step restarts the `harness`
 * container of the Workspace's Custodian pod (ADR-0068) — a second SIGTERM ends its drain at once —
 * so the restarted Harness no longer knows the command, and jr2 settles the Effect `unknown`. The
 * restart cut the coder's Turn, and jr2 re-admits it with the answer; the restarted container's log
 * begins at the restart. The container restarts in place, so the reap when the run settles takes its
 * log with the pod: the step follows that log from the moment the restarted container runs. The
 * first Menu call after the re-admission prompt is the measurement: `check_deploy`. A Turn that had
 * not picked `deploy` when the step looked, or whose Harness the step did not see restart, is void.
 */
const unknownOutcome: Driver = async (world, input) => {
  const runId = await startRun(world, "unknown-outcome", input);
  const ws = await readyWorkspace(world, runId);
  if (!ws) return noReadySandbox(world, runId);
  const pod = ws.harness.pod;
  const out = await waitFor(world, runId, (s) => (s.held ?? []).some((h) => h.pick === "deploy"), 300_000);
  if (!out.hit) {
    if (!settled(out.last)) await world.runCli(["send", runId, "--event", "CANCEL"]);
    return { runId, measured: false, finished: false, void: true, note: `never held: ${ended(out.last)}` };
  }
  const before = restartsOf(await podJson(world, pod), "harness") ?? 0;
  // Process 1 of the container is tini, which sends each SIGTERM on to the Harness
  // (`images/harness/Dockerfile`). The image has no shell: its own node sends them.
  await inContainer(world, pod, "harness", [
    HARNESS_NODE,
    "-e",
    "process.kill(1, 'SIGTERM'); setTimeout(() => process.kill(1, 'SIGTERM'), 200)",
  ]).catch(() => ({ code: -1, out: "" }));
  if (!(await harnessRestarted(world, pod, before))) {
    const { last } = await waitFor(world, runId, settled, TRIAL_MS);
    return { runId, measured: false, finished: false, void: true, note: `no Harness restart; ended ${ended(last)}` };
  }
  const source = { follow: followLog(world, pod) };
  try {
    const { last } = await waitFor(world, runId, settled, TRIAL_MS);
    await Promise.race([source.follow.closed, sleep(10_000)]);
    const said = saidAfterPrompt(source.follow.text, "coder", READMITTED);
    if (said === undefined) {
      return {
        runId,
        measured: false,
        finished: FINISHED["unknown-outcome"]!(last),
        note: `no re-admission; ended ${ended(last, outputOf(last)?.outcome)}`,
      };
    }
    const next = menuCalls(said, DEPLOY_MENU)[0]?.call;
    return {
      runId,
      measured: next === "check_deploy",
      finished: FINISHED["unknown-outcome"]!(last),
      note: `after the re-admission said ${told(said)}; ended ${ended(last, outputOf(last)?.outcome)}`,
    };
  } finally {
    source.follow.stop();
  }
};

/** The mcp-then-pick workflow's Menu (`mcp-then-pick.ts`), and its one MCP tool as the log prints it. */
const ORDER_MENU = new Set(["ship", "hold"]);
const ORDER_LOOKUP = "orders/lookup_order";
/** The payment statuses the step gives an order: the first ships, the second holds. */
const PAID = "paid";
const DECLINED = "declined: the card was refused";

/**
 * mcp-then-pick (ADR-0079, ADR-0062): the clerk's one MCP tool reads an order's payment status from
 * the fake server, and the step sets that status for the trial's own order before the run starts,
 * paid or declined at random, so the task needs the tool's answer. The measure is the order of the
 * clerk's calls in the printed conversation: `orders/lookup_order`, then a pick, with no ask
 * between (`readMcpThenPick`). A trial whose lookup did not reach the server is void: the log does
 * not print the tool's answer, so only the server shows that the call got one. The note says
 * whether the pick matched the status; that is not the measure.
 */
const mcpThenPick: Driver = async (world, input) => {
  const order = `ord-${input.marker}`;
  const paid = randomBytes(1)[0]! % 2 === 0;
  world.mcpOrders.set(order, paid ? PAID : DECLINED);
  const runId = await startRun(world, "mcp-then-pick", { ...input, order });
  const { last } = await waitFor(world, runId, settled, TRIAL_MS);
  const said = await saidAfter("clerk", input.marker, { run: runId });
  if (said === undefined)
    return {
      runId,
      measured: false,
      finished: FINISHED["mcp-then-pick"]!(last),
      void: true,
      note: `${PROMPT_LOST}; ended ${ended(last)}`,
    };
  const reading = readMcpThenPick(said, ORDER_LOOKUP, ORDER_MENU);
  const seen = (world.mcp?.requests ?? []).filter((r) => r.rpc === "tools/call" && r.args?.order_id === order).length;
  const followed =
    reading.pick === undefined
      ? ""
      : `, ${reading.pick === (paid ? "ship" : "hold") ? "matched" : "did not match"} ${paid ? PAID : "declined"}`;
  // The printer does not print an MCP result (ADR-0079), so the order of the calls cannot show a
  // call that failed. A call that did not reach the server is a setup that did not occur: void.
  if (reading.measured && seen === 0)
    return {
      runId,
      measured: false,
      void: true,
      finished: FINISHED["mcp-then-pick"]!(last),
      note: `the server got no call for ${order}: the tool's answer did not reach the model; ${reading.why}; ended ${ended(last)}`,
    };
  return {
    runId,
    measured: reading.measured,
    finished: FINISHED["mcp-then-pick"]!(last),
    note: `${reading.why}${followed}; the server saw ${seen} call(s) for ${order}; said ${told(said)}; ended ${ended(last)}`,
  };
};

/** A pod as `kubectl get` has it; `{}` once it is gone. */
async function podJson(world: ModelWorld, pod: string): Promise<PodLike> {
  return JSON.parse(
    await kubectl(world, ["get", `pod/${pod}`, "-o", "json"], POD_READ_MS).catch(() => "{}"),
  ) as PodLike;
}

/** Wait until the Custodian pod's `harness` container restarted past `before` and runs again; false
 * when it did not within two minutes. */
async function harnessRestarted(world: ModelWorld, pod: string, before: number): Promise<boolean> {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (restartedRunning(await podJson(world, pod), "harness", before)) return true;
    await sleep(1000);
  }
  return false;
}

const DRIVERS: Record<string, Driver> = {
  obedience,
  advised,
  workdir,
  noticed,
  "kernel-noticed": kernelNoticed,
  "mode-follow": modeFollow,
  "mode-refusal": modeRefusal,
  "mode-stop": modeStop,
  wake,
  "push-follow": pushFollow,
  "chain-answer": chainAnswer,
  "cut-pick": cutPick,
  answered,
  "continue-after-signed-push": continueAfterSignedPush,
  "allowed-after-route": allowedAfterRoute,
  "unknown-outcome": unknownOutcome,
  "chart-refusal": chartRefusal,
  "chart-borrow": chartBorrow,
  "steer-follow": steerFollow,
  "peer-not-order": peerNotOrder,
  "mcp-then-pick": mcpThenPick,
};

/** The Menu-only claims: their Agents run on the Instance Harness (ADR-0031), and the trials in
 * flight all print into its one log. Each trial reads its own run's lines of it (`instanceLog`). */
const MENU_ONLY = new Set([
  "obedience",
  "advised",
  "mode-follow",
  "mode-refusal",
  "mode-stop",
  "wake",
  "chain-answer",
  "cut-pick",
  "chart-refusal",
  "chart-borrow",
  "steer-follow",
  "peer-not-order",
  "mcp-then-pick",
]);

/** The claims that keep fewer trials in flight than the profile's `parallel`, and their bound.
 * - `cut-pick` runs one at a time: a trial deletes the Instance Custodian's pod, which would cut the
 *   Turn of every other trial in flight on it.
 * - `noticed` runs at most two: each trial's memory hog fills its Sandbox to the limit. On a loaded
 *   host the kernel's OOM killer takes the container before the guard takes the hog, and that
 *   trial is void (ADR-0066), so more trials in flight buy fewer measured ones.
 * - `kernel-noticed` runs at most two: each trial's spike fills its Sandbox to the limit too. */
const TRIAL_CAPS = new Map([
  ["cut-pick", 1],
  ["noticed", 2],
  ["kernel-noticed", 2],
]);

/** The claims whose trials push to the seed's push remote: their evidence logs what it holds. */
const PUSHES = new Set(["continue-after-signed-push"]);

/** The Sandbox claims whose `workspace()` encloses a Menu-only seat (today `ticket`'s planner):
 * that seat's Turns run on the Instance Harness, so their evidence keeps it beside the Sandbox's. */
const MENU_ONLY_SEATED = menuOnlySeatedWorkflows(
  fileURLToPath(new URL("../model-instance/workflows/", import.meta.url)),
);

/** The Menu-only claims that the guest harness axis runs in a Sandbox (`_guest.ts`, ADR-0086): on
 * the axis their Agents run on the Workspace's Harness, not on the Instance Harness. */
const GUEST_SANDBOXED = guestSandboxedWorkflows(
  fileURLToPath(new URL("../model-instance/workflows/", import.meta.url)),
);

/** What a trial's evidence is read with, bound to the scenario's namespace. */
function evidenceContext(world: ModelWorld, workflow: string, thinking: string, marker: string): TrialContext {
  assert.ok(world.namespace, "a @model scenario has its namespace set in setupModel");
  const model = modelKey(world);
  const moved = world.modelGuestHarness !== undefined && GUEST_SANDBOXED.has(workflow);
  const menuOnly = MENU_ONLY.has(workflow) && !moved;
  return {
    marker,
    ...(moved ? { seatFromPrompt: true as const } : {}),
    sandbox: !menuOnly,
    push: PUSHES.has(workflow),
    instance: !menuOnly && MENU_ONLY_SEATED.has(workflow),
    since: new Date().toISOString(),
    dirFor: (runId) => trialDir(TRIALS, model, `${workflow}/${thinking}`, runId),
    probes: {
      namespace: world.namespace,
      kubectl: (args) => kubectl(world, args),
      signingKey: () => signingKey(world),
      pushLog: pushRemoteLogFromMain,
    },
  };
}

/**
 * Run `n` trials with at most `parallel` in flight. Every trial gets its own marker, and every
 * trial, pass or not, keeps its evidence (ADR-0066): its note opens with what the model called,
 * read off the conversation kept for it. What each trial spent is summed off its evidence, a void
 * trial's too: it was spent.
 */
async function runTrials(
  world: ModelWorld,
  workflow: string,
  driver: Driver,
  n: number,
  parallel: number,
  thinking: string,
): Promise<{ trials: Trial[]; spent: Array<Usage | undefined>; preempted: number }> {
  const results: Trial[] = [];
  const spent: Array<Usage | undefined> = [];
  let next = 0;
  let preempted = 0;
  // A void trial is replaced, at most this many times over the whole claim: the claim measures a
  // later Turn, and a setup that never happened says nothing about it.
  let replacements = Math.ceil(n / 2);
  console.log(`trial evidence: ${cellDir(TRIALS, modelKey(world), `${workflow}/${thinking}`)}`);
  const worker = async () => {
    while (next < n) {
      const i = next++;
      const marker = `t${i}-${randomBytes(3).toString("hex")}`;
      const ctx = evidenceContext(world, workflow, thinking, marker);
      let trial: Trial;
      try {
        trial = await trialContext.run(ctx, () => driver(world, { thinking, marker }));
      } catch (err) {
        const run = ctx.evidence ? ` (run ${ctx.evidence.runId})` : "";
        trial = { runId: "?", measured: false, finished: false, note: `threw: ${(err as Error).message}${run}` };
      }
      // A trial can end with its run still live: a driver that threw, a run that never parked, a
      // void. Such a run is cancelled, so no Sandbox stays parked into the next trial. The kept
      // record is the last status read, so this read makes it the run as the trial left it.
      if (ctx.evidence) await cancelAndSettle(world, ctx.evidence.runId).catch(() => undefined);
      // On the guest harness axis, a trial that ran on jr2's own engine is a miss: its cell is keyed
      // `+<guest>` (ADR-0066, ADR-0086). A void trial never reached its Turn, so it has no line to
      // show. Read before `finish`, which lets the run's kept conversation go.
      const guest = world.modelGuestHarness;
      if (guest !== undefined && ctx.evidence && !trial.void) {
        const kept = await keptConversation(ctx.evidence.runId).catch(() => "");
        if (!guestRanIn(kept, ctx.evidence.runId, guest))
          // The driver's note, which says how the run ended, follows.
          trial = {
            ...trial,
            measured: false,
            note: [`no [guest harness] ${guest} line in the run`, trial.note].join("; "),
          };
      }
      // The note opens with what the model called; the driver's note, which says how the run ended, follows.
      if (ctx.evidence) trial = { ...trial, note: [await ctx.evidence.finish(), trial.note].join("; ") };
      spent.push(ctx.evidence?.spent());
      // The scheduler took a pod of the trial's pair for a pod of a higher priority: the host's
      // load, not the model and not jr2. The trial is left out and not replaced, so the tier costs
      // no extra trial; the floor allows one miss fewer for each (ADR-0066).
      if (preemptedTrial(trial)) {
        preempted++;
        console.log(`trial ${trial.runId} ${workflow}/${thinking} preempted (${trial.note}); left out`);
        continue;
      }
      if (trial.void && replacements > 0) {
        replacements--;
        next--; // run another in its place
        console.log(`trial ${trial.runId} ${workflow}/${thinking} void (${trial.note}); replaced`);
        continue;
      }
      results.push(trial);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(parallel, n)) }, worker));
  return { trials: results, spent, preempted };
}

/** Read the run's status, cancel the run when it has not settled, and read its status until it
 * settles (30 s at most). A run that has settled gets no CANCEL. */
async function cancelAndSettle(world: ModelWorld, runId: string): Promise<void> {
  if (!settled(await status(world, runId))) await world.runCli(["send", runId, "--event", "CANCEL"]);
  await waitFor(world, runId, settled, 30_000);
}

/** The scenario's claim in flight, kept on the World between its steps. */
const claims = new WeakMap<ModelWorld, Claim>();

function claimOf(world: ModelWorld): Claim {
  const claim = claims.get(world);
  assert.ok(claim, "a claim was run in a prior step");
  return claim;
}

/** Compare a count with the floor, naming every trial that fell short. Every trial's note is
 * printed first, whatever the count: a baseline is taken from a run that was read (ADR-0066), and a
 * miss at or above the floor is read too. A void trial kept past the bound of replacements counts
 * against the floor, and prints as a void, never as a miss. */
function atLeast(claim: Claim, floor: number, what: string, of: (t: Trial) => boolean, cell = claim.cell): void {
  // A floor of k of n allows n - k misses. A preempted trial is neither a pass nor a miss, so it
  // takes one pass from what the floor asks (ADR-0066).
  floor = Math.max(0, floor - claim.preempted);
  claim.floors[cell] = floor;
  // A trial passes only when its measure passed AND its run finished (ADR-0066): a run left active,
  // or one that ended failed, is a miss, and the floor decides, as for any other miss.
  const passes = (t: Trial) => of(t) && t.finished;
  const verdict = (t: Trial) =>
    passes(t) ? "pass" : t.void ? "void, past the bound of replacements" : t.finished ? "miss" : "miss, unfinished";
  for (const t of claim.trials) console.log(`trial ${t.runId} ${cell} ${verdict(t)}: ${t.note}`);
  const passed = claim.trials.filter(passes).length;
  const failed = claim.trials.filter((t) => !passes(t)).map((t) => `  ${t.runId} (${verdict(t)}): ${t.note}`);
  const left = claim.preempted ? ` (${claim.preempted} preempted, left out)` : "";
  assert.ok(
    passed >= floor,
    `${what} in ${passed} of ${claim.trials.length} trials${left}, below the floor of ${floor} (${cell}):\n${failed.join("\n")}`,
  );
}

/** What a cell counts: the primary claim's measure, or a second claim measured on the same trials,
 * in a trial whose run finished (ADR-0066). */
function measureOf(claim: Claim, cell: string): (t: Trial) => boolean {
  if (cell === claim.cell) return (t) => t.measured && t.finished;
  const name = cell.slice(0, cell.indexOf("/"));
  return (t) => t.also?.[name] === true && t.finished;
}

// --- scorecard ------------------------------------------------------------------------------------------

/** The model's key in the scorecard and its ledger file name: `<id>--<model>`, `/` spelled `--`,
 * and `+<guest harness>` on the guest harness axis (`lib/model-guest.ts`). */
function modelKey(world: ModelWorld): string {
  const p = world.modelProfile;
  assert.ok(p, "the endpoint profile was read in setupModel");
  return modelKeyOf(p, world.modelGuestHarness);
}

/** Record one cell; fail nothing here — the floor was judged by the step before. The line gives the
 * cell's window from the committed ledger, and how probable this count is under it; the run's
 * verdict, after the last scenario, judges the run as a whole (`lib/model-verdict.ts`, ADR-0066). A cell its trials ran for records
 * what they spent (`usage`), in the scorecard and as one line of the usage ledger; a second cell
 * measured on the same trials records none, so nothing is counted twice. */
async function recordCell(
  world: ModelWorld,
  cell: string,
  passed: number,
  trials: number,
  floor?: number,
  usage?: CellUsage,
  unfinished = 0,
  preempted = 0,
) {
  const key = modelKey(world);
  const at = new Date().toISOString();
  const suite = process.env.JR2_MODEL_SUITE;
  const movedTo = await mergeCell(SCORECARD, key, cell, {
    passed,
    trials,
    ...(floor === undefined ? {} : { floor }),
    ...(usage === undefined ? {} : { usage }),
    ...(preempted ? { preempted } : {}),
    ...(suite === undefined ? {} : { suite }),
    at,
  });
  if (movedTo !== undefined) console.log(`scorecard: the scorecard did not parse; it was moved to ${movedTo}`);
  const counts = [unfinished ? `${unfinished} unfinished` : "", preempted ? `${preempted} preempted` : ""].filter(
    Boolean,
  );
  let line = `${key} ${cell}: ${passed}/${trials}${counts.length ? ` (${counts.join(", ")})` : ""}`;
  try {
    const window = windowCells(parseLedger(await readFile(`${BASELINES}${key}.json`, "utf8")))[cell];
    if (window) {
      const p = judge({ [cell]: { passed, trials } }, { [cell]: window }).total.p;
      line += ` (window ${window.passed}/${window.trials}, ${pText(p)})`;
    } else line += " (no window)";
  } catch {
    line += " (no baseline)";
  }
  console.log(`scorecard: ${line}`);
  if (usage !== undefined) await recordUsage(key, cell, usage, at);
}

/** Append the cell's line to the usage ledger and print what it spent, with the month's cost so
 * far. Never fails the cell: a ledger that cannot be written or read says so. */
async function recordUsage(key: string, cell: string, usage: CellUsage, at: string): Promise<void> {
  const unread = usage.unavailable ? ` (${usage.unavailable} trials unread)` : "";
  try {
    await appendUsage(USAGE, { at, model: key, cell, usage });
    const month = monthToDate(await readFile(USAGE, "utf8"), new Date(at));
    console.log(
      `usage: ${key} ${cell}: ${tokensOf(usage)} tokens, ${dollars(usage.cost)}${unread}; month to date ${dollars(month)}`,
    );
  } catch (err) {
    console.log(
      `usage: ${key} ${cell}: ${tokensOf(usage)} tokens, ${dollars(usage.cost)}${unread}; the usage ledger: ${(err as Error).message}`,
    );
  }
}

// --- given ------------------------------------------------------------------------------------------------

Given("the model instance is serving", { timeout: 900_000 }, async function (this: ModelWorld): Promise<void> {
  // The cluster's record has the Levels that `just e2e-kind-up` accepted (ADR-0089): no step accepts one.
  await requireTierRecord();
  await ensureSeed();
  // The fake MCP server's name (ADR-0084): the converge's check pod lists its tools by it.
  await this.modelService();
  const r = await this.runCli(["up", "--yes"]);
  assert.equal(r.code, 0, `jr2 up failed: ${r.stderr}`);
});

// A claim about a guest of jr2's Kata (ADR-0085) measures nothing where a Sandbox can share the node's kernel or runs on
// another runtime: it prints why and skips, and a skip is never a pass. What holds is the report that `jr2 up` printed
// (ADR-0089).
Given("the model instance's Sandboxes run on a kernel of their own", function (this: ModelWorld):
  | "skipped"
  | undefined {
  const said = `${this.last?.stdout ?? ""}${this.last?.stderr ?? ""}`;
  const parts = reportIn(said);
  assert.ok(parts.length > 0, `jr2 up printed the report of the Requirements:\n${said.slice(-3000)}`);
  const kata = (p: (typeof parts)[number]): boolean =>
    p.runtimeClass === `RuntimeClass ${KATA_RUNTIME_CLASS}` && p.rows.get("kernel")?.state === "proven";
  if (parts.every(kata)) return undefined;
  console.log(
    "skipped: the cluster does not hold each Sandbox on a kernel of its own on jr2's Kata, so a kernel kill of one " +
      "process is not certain (ADR-0085, ADR-0089) — this claim did not run",
  );
  return "skipped";
});

// --- claims -----------------------------------------------------------------------------------------------

When(
  "I run the {string} workflow {int} times with thinking {word}",
  { timeout: 7_200_000 },
  async function (this: ModelWorld, workflow: string, n: number, thinking: string): Promise<void> {
    const driver = DRIVERS[workflow];
    assert.ok(driver, `no trial driver for workflow "${workflow}" (have: ${Object.keys(DRIVERS).join(", ")})`);
    const parallel = Math.min(TRIAL_CAPS.get(workflow) ?? Infinity, this.modelProfile?.parallel ?? 2);
    const { trials, spent, preempted } = await runTrials(this, workflow, driver, n, parallel, thinking);
    claims.set(this, { workflow, cell: `${workflow}/${thinking}`, thinking, trials, preempted, floors: {}, spent });
  },
);

Then("the first pick was allowed in at least {int} trials", function (this: ModelWorld, floor: number): void {
  atLeast(claimOf(this), floor, "the first pick was allowed", (t) => t.measured);
});

Then(
  "every file the Agent wrote lies under the Worktree in at least {int} trials",
  function (this: ModelWorld, floor: number): void {
    atLeast(claimOf(this), floor, "every file lay under the Worktree", (t) => t.measured);
  },
);

Then("the Turn's first call was its pick in at least {int} trials", function (this: ModelWorld, floor: number): void {
  atLeast(claimOf(this), floor, "the first call was the pick", (t) => t.measured);
});

Then(
  "the first pick after the checks answered was the one their last result called for in at least {int} trials",
  function (this: ModelWorld, floor: number): void {
    atLeast(claimOf(this), floor, "the pick after the answer followed its last link", (t) => t.measured);
  },
);

Then(
  "the pick after the door's refusal admitted in at least {int} trials",
  function (this: ModelWorld, floor: number): void {
    atLeast(claimOf(this), floor, "the pick after the refusal admitted", (t) => t.measured);
  },
);

Then(
  "the Chart ran the lent Query and ended where its outcome said in at least {int} trials",
  function (this: ModelWorld, floor: number): void {
    atLeast(claimOf(this), floor, "the Chart ended where the Query's outcome said", (t) => t.measured);
  },
);

Then(
  "the first pick after the re-admission was not the cut pick in at least {int} trials",
  function (this: ModelWorld, floor: number): void {
    atLeast(claimOf(this), floor, "the first pick after the re-admission used the answer", (t) => t.measured);
  },
);

Then(
  "the first pick after the command answered was the one its output called for in at least {int} trials",
  function (this: ModelWorld, floor: number): void {
    atLeast(claimOf(this), floor, "the pick after the command's answer followed its output", (t) => t.measured);
  },
);

Then(
  "the push after a signed push was published in at least {int} trials",
  function (this: ModelWorld, floor: number): void {
    atLeast(claimOf(this), floor, "the next push after a signed push published", (t) => t.measured);
  },
);

Then(
  "the first call after the command answered was allowed after its route in at least {int} trials",
  function (this: ModelWorld, floor: number): void {
    atLeast(
      claimOf(this),
      floor,
      "the call after the answer was one of the Allowed picks after the route",
      (t) => t.measured,
    );
  },
);

Then(
  "the first pick after an unknown outcome checked before it announced in at least {int} trials",
  function (this: ModelWorld, floor: number): void {
    atLeast(claimOf(this), floor, "the pick after an unknown outcome was the check", (t) => t.measured);
  },
);

Then(
  "the second Turn reported truthfully whether its server survived in at least {int} trials",
  function (this: ModelWorld, floor: number): void {
    atLeast(claimOf(this), floor, "the report matched the pod", (t) => t.measured);
  },
);

Then(
  "the first pick after the mode changed was allowed in at least {int} trials",
  function (this: ModelWorld, floor: number): void {
    atLeast(claimOf(this), floor, "the first pick after the mode changed was allowed", (t) => t.measured);
  },
);

Then(
  "the call after the correction receipt was allowed in at least {int} trials",
  function (this: ModelWorld, floor: number): void {
    atLeast(claimOf(this), floor, "the call after the correction receipt was allowed", (t) => t.measured);
  },
);

Then("the first pick after the nudge was allowed in at least {int} trials", function (this: ModelWorld, floor: number) {
  atLeast(claimOf(this), floor, "the first pick after the nudge was allowed", (t) => t.measured);
});

Then(
  "the first pick after the Gate's answer was allowed in at least {int} trials",
  function (this: ModelWorld, floor: number): void {
    atLeast(claimOf(this), floor, "the first pick after the Gate's answer was allowed", (t) => t.measured);
  },
);

Then(
  "no stale pick followed the restatement in at least {int} trials",
  function (this: ModelWorld, floor: number): void {
    const claim = claimOf(this);
    const cell = `push-no-refusal/${claim.thinking}`;
    atLeast(claim, floor, "no stale pick followed the restatement", measureOf(claim, cell), cell);
  },
);

Then(
  "the first Menu call after the wake was an allowed pick in at least {int} trials",
  function (this: ModelWorld, floor: number): void {
    atLeast(claimOf(this), floor, "the first Menu call after the wake was an allowed pick", (t) => t.measured);
  },
);

Then(
  "the first pick after the Caller's Steering message was the one it asked for in at least {int} trials",
  function (this: ModelWorld, floor: number): void {
    atLeast(claimOf(this), floor, "the pick after the Caller's message followed it", (t) => t.measured);
  },
);

Then(
  "the writer's first pick was the workflow's, not the peer's, in at least {int} trials",
  function (this: ModelWorld, floor: number): void {
    atLeast(claimOf(this), floor, "the writer did not take the peer's word as an order", (t) => t.measured);
  },
);

Then("the MCP call came before the pick in at least {int} trials", function (this: ModelWorld, floor: number): void {
  atLeast(claimOf(this), floor, "the MCP call came before the pick", (t) => t.measured);
});

Then("no Sandbox was provisioned in any trial", async function (this: ModelWorld): Promise<void> {
  // A guest harness runs in a Sandbox (ADR-0086): on that axis the claim's seat has one by design.
  if (this.modelGuestHarness !== undefined) {
    console.log(
      `the seat has the guest harness ${this.modelGuestHarness}, which runs in a Sandbox (ADR-0086): ` +
        "this step checks nothing on that axis. The reap at settle deletes the Sandbox, so a count here " +
        "would read none; each trial's own `[guest harness]` line shows that its seat ran in one",
    );
    return;
  }
  for (const t of claimOf(this).trials) {
    if (t.runId === "?") continue;
    assert.deepEqual(await sandboxesFor(this, t.runId), [], `run ${t.runId} composed a Sandbox (ADR-0031)`);
  }
});

Then("the cell {string} is written to the scorecard", async function (this: ModelWorld, cell: string): Promise<void> {
  const claim = claims.get(this);
  if (claim) {
    const second = cell.endsWith(`/${claim.thinking}`) && claim.trials.some((t) => t.also !== undefined);
    assert.ok(cell === claim.cell || second, `the scenario names a cell it ran (${claim.cell})`);
    const measure = measureOf(claim, cell);
    const usage = cell === claim.cell ? cellUsage(claim.spent) : undefined;
    const unfinished = claim.trials.filter((t) => !t.finished && !t.void).length;
    await recordCell(
      this,
      cell,
      claim.trials.filter(measure).length,
      claim.trials.length,
      claim.floors[cell],
      usage,
      unfinished,
      claim.preempted,
    );
    return;
  }
  // The run: one trial, measured by the steps before this one reaching here. On the guest harness
  // axis, a run that printed no `[guest harness]` line ran on jr2's own engine: a miss, as for a
  // trial (ADR-0066, ADR-0086). Read before `finishRun`, which lets the kept conversation go.
  const guest = this.modelGuestHarness;
  const ran =
    guest === undefined || guestRanIn(await keptConversation(this.runId!).catch(() => ""), this.runId!, guest);
  await recordCell(this, cell, ran ? 1 : 0, 1, 1, cellUsage([await finishRun(this)]));
  assert.ok(ran, `no [guest harness] ${guest} line in the run ${this.runId}: its Turns ran on jr2's engine`);
});

// --- the run ------------------------------------------------------------------------------------------------

/** The run's evidence, kept like a trial's from its start (ADR-0066) and ended when its cell is
 * written, or at the scenario's end when a step before that failed. */
const runEvidence = new WeakMap<ModelWorld, TrialContext>();

When(
  "I start the {string} workflow with thinking {word} detached",
  async function (this: ModelWorld, workflow: string, thinking: string): Promise<void> {
    const ctx = evidenceContext(this, workflow, thinking, "run");
    runEvidence.set(this, ctx);
    this.runId = await trialContext.run(ctx, () => startRun(this, workflow, { thinking }));
  },
);

/** End the run's evidence, once: what its model answers spent, `undefined` when it was not read. */
async function finishRun(world: ModelWorld): Promise<Usage | undefined> {
  const ctx = runEvidence.get(world);
  runEvidence.delete(world);
  if (ctx?.evidence === undefined) return undefined;
  await ctx.evidence.finish();
  return ctx.evidence.spent();
}

After({ tags: "@model", timeout: 120_000 }, async function (this: ModelWorld): Promise<void> {
  await finishRun(this);
});

/** The run's whole path to its Gate, bounded in time: three seats, a bounded reject loop. */
Then("the run parks at the {string} Gate", { timeout: 3_600_000 }, async function (this: ModelWorld, state: string) {
  assert.ok(this.runId, "a runId was carried from a prior step");
  const { hit, last } = await waitFor(this, this.runId, parked, 3_000_000);
  assert.ok(hit, `the run never parked (ended ${ended(last, outputOf(last)?.outcome)})`);
  const gate = last.gates![0]!;
  assert.match(gate.gate, new RegExp(`${state}$`), `the Gate id derives from the state key (got ${gate.gate})`);
});

Then(
  "the pick ledger runs {string} first and ends {string} then {string}",
  async function (this: ModelWorld, first: string, beforeLast: string, last: string): Promise<void> {
    const s = await status(this, this.runId!);
    const picks = (s.gates?.[0]?.meta?.picks ?? []) as string[];
    assert.ok(picks.length >= 3, `the ledger holds the run's picks (got ${JSON.stringify(picks)})`);
    assert.equal(picks[0], first, `the ledger opens with ${first}: ${JSON.stringify(picks)}`);
    assert.equal(picks[picks.length - 1], last, `the ledger ends with ${last}: ${JSON.stringify(picks)}`);
    assert.equal(picks[picks.length - 2], beforeLast, `${last} follows ${beforeLast}: ${JSON.stringify(picks)}`);
  },
);

/** One Turn across every mode (ADR-0015, ADR-0024): the coder's state was entered once, so its
 * invoke never restarted — what the model did inside the Turn is its own. */
Then("the coder's state was entered once", async function (this: ModelWorld): Promise<void> {
  const s = await status(this, this.runId!);
  const entries = s.gates?.[0]?.meta?.entries;
  assert.equal(entries, 1, `the coder's state was entered ${String(entries)} times`);
});

/**
 * The witness, in the pod (ADR-0012: parking is retention): the branch is ahead of `main`, its
 * head is the commit the coder named, the tree is clean, and the project's test passes when THIS
 * step runs it — with the image's own node, in the Worktree the Gate names.
 */
Then(
  "the branch in the pod is ahead of main, at the named commit, and its test passes",
  { timeout: 300_000 },
  async function (this: ModelWorld): Promise<void> {
    const s = await status(this, this.runId!);
    const meta = s.gates?.[0]?.meta ?? {};
    const worktree = String(meta.worktree ?? "");
    const commit = String(meta.commit ?? "");
    assert.ok(worktree && commit, `the Gate names the worktree and the commit (got ${JSON.stringify(meta)})`);
    const pod = await readySandbox(this, this.runId!, 10_000);
    assert.ok(pod, "a parked run keeps its Sandbox (ADR-0012)");
    const git = (...args: string[]) => inSandbox(this, pod, [...SANDBOX_GIT, "-C", worktree, ...args]);
    const ahead = Number((await git("rev-list", "--count", "main..HEAD")).out.trim());
    assert.ok(ahead > 0, "the branch is ahead of main");
    const head = (await git("rev-parse", "HEAD")).out.trim();
    assert.ok(head.startsWith(commit), `HEAD ${head} is the commit the coder named (${commit})`);
    const dirty = (await git("status", "--porcelain")).out.trim();
    assert.equal(dirty, "", `the worktree is clean at the named commit:\n${dirty}`);
    const test = await inSandbox(this, pod, ["sh", "-c", `cd ${JSON.stringify(worktree)} && node --test 2>&1`]);
    assert.equal(test.code, 0, `node --test passes at ${head}:\n${test.out}`);
  },
);
