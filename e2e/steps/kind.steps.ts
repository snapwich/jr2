// Steps for the @kind tier: assertions that reach past the orchestrator into the REAL cluster.
// Everything here is observed the way a user would — `kubectl` for the cluster, the `jr2` binary
// for the run — so the tier stays black-box (ADR-0010). Reading run status reuses the mechanics
// -tier steps; only the cluster-facing claims live here.
//
// The Sandbox is found by its `jr2.dev/run` LABEL, never by reconstructing its name: that label is
// the run↔workspace link ADR-0012 promises (what `jr2 workspace ls` groups by), so looking it up this way
// asserts the promise instead of trusting the naming function.
//
// NOTHING HERE PLAYS THE AGENT (ADR-0013), and since ADR-0038 the reason has inverted. The pod
// runs the REAL `@jr2/harness`: it reads this state's Menu through the Custodian, outside the pod
// (ADR-0084), and pi decides. What this file drives is the one thing still faked — the MODEL. "The Agent calls X"
// RELEASES the provider request this pod's Harness is parked on, answering it with a tool call;
// everything after that (the pick, the Custodian, the delivery, the Machine moving) happens inside
// the cluster. If this file delivered the pick itself, the pod would never originate it and the leg
// under test would not be tested.

import { After, AfterAll, Given, Then, When, type ITestCaseHookParameter } from "@cucumber/cucumber";
import { SANDBOX_KIND, sandboxPhase, type SandboxCR } from "../lib/sandbox-cr.ts";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { connect as tlsConnect } from "node:tls";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { stringify } from "smol-toml";
import {
  commandView,
  HARNESS_LISTENER_PORT,
  HARNESS_TLS_PORT,
  IMAGES_CONFIGMAP,
  IMAGES_KEY,
  ORCHESTRATOR_PORT,
  ORCHESTRATOR_SERVICE,
  placementKey,
  repoIdentity,
  workspaceView,
  type CommandView,
  type WorkspaceView,
} from "@jr2/orchestrator/internal";
import { kubectlKube } from "@jr2/cli";
import {
  dropSeedRepo,
  ensureSeed,
  gitHealthScript,
  gpgRemoteCommit,
  ownSeedRepo,
  pushRemoteBranch,
  pushRemoteTip,
  pushToSeed,
  seedKeys,
  seedRepoHealth,
  seedRepoTip,
  SEED_URL,
  verifyOnPushRemote,
} from "../lib/seed.ts";
import { isSettled } from "../lib/run-settled.ts";
import { SCRIPTED_TITLE, TITLE_MODEL } from "../lib/fake-provider.ts";
import { requireTierRecord } from "../lib/cluster-record.ts";
import { targetAnswered } from "../lib/fence-bytes.ts";
import { E2EWorld } from "./world.ts";
import { INSTANCE_PLACEMENT } from "@jr2/agent-protocol/wire";
import { pinnedFetch } from "@jr2/agent-protocol/pinned-tls";

const exec = promisify(execFile);

/** Run kubectl in the scenario's namespace (the isolation unit — ADR-0010/0019). */
export async function kubectl(world: E2EWorld, args: string[]): Promise<string> {
  assert.ok(world.namespace, "a @kind scenario has its namespace set in setupKind");
  const { stdout } = await exec("kubectl", ["--namespace", world.namespace, ...args], {
    maxBuffer: 8 * 1024 * 1024,
  });
  return stdout;
}

/** kubectl with STDIN — how a secret reaches a probe without appearing in its argv or env. */
export function kubectlInput(world: E2EWorld, args: string[], input: string): Promise<string> {
  assert.ok(world.namespace, "a @kind scenario has its namespace set in setupKind");
  return new Promise((resolve, reject) => {
    const child = execFile(
      "kubectl",
      ["--namespace", world.namespace!, ...args],
      { maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) =>
        err ? reject(new Error(`kubectl ${args[0]}: ${stderr || err.message}`)) : resolve(stdout),
    );
    child.stdin?.end(input);
  });
}

/** The Instance Custodian's StatefulSet, headless Service and pod label, as `kubectl get` shows them:
 * its `harness` container is the Instance Harness, its `effector` the Instance Effector (ADR-0068). */
export const INSTANCE_CUSTODIAN = "jr2-instance-custodian";

/** One Harness, as the Orchestrator reaches it on its wire (ADR-0058): the pod it is a container
 * of, the placement whose key the Orchestrator proves, and the Harness's own public key. */
type HarnessAt = { pod: string; placement: string; harnessKey: string };

/** The instance's signing key, read the way the CLI reads the Instance token: over the kube API,
 * where RBAC is the gate. */
async function signingKeyOf(world: E2EWorld): Promise<Buffer> {
  const key = (
    await kubectl(world, ["get", "secret", "jr2-instance", "-o", "jsonpath={.data.JR2_SIGNING_KEY}"])
  ).trim();
  assert.ok(key, "the instance Secret carries the signing key `jr2 up` minted");
  return Buffer.from(Buffer.from(key, "base64").toString("utf8"), "base64");
}

/** The run's Workspace objects (ADR-0001), each read by the Orchestrator's own reader, the one made
 * last first. */
async function workspacesOf(world: E2EWorld): Promise<WorkspaceView[]> {
  assert.ok(world.runId, "a runId was carried from a prior step");
  const out = await kubectl(world, [
    "get",
    "workspaces.jr2.dev",
    "-l",
    `jr2.dev/run=${world.runId}`,
    "--sort-by=.metadata.creationTimestamp",
    "-o",
    "json",
  ]);
  const items = (JSON.parse(out) as { items?: unknown[] }).items ?? [];
  return items
    .map((o) => workspaceView(o))
    .filter((v): v is WorkspaceView => v !== undefined)
    .reverse();
}

/** The Harness of the run's Workspace: the `harness` container of its Custodian pod, which the
 * Workspace object's status names with the Harness's key. Of a run that makes a new Sandbox for each
 * try, the Workspace object made last. */
export async function workspaceHarness(world: E2EWorld, ms = 240_000): Promise<HarnessAt> {
  let last: WorkspaceView[] = [];
  for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(1000)) {
    last = await workspacesOf(world);
    for (const w of last) {
      const pod = w.custodian.pod?.name;
      const harnessKey = w.custodian.harnessKey;
      if (w.phase === "Ready" && pod && harnessKey) return { pod, placement: w.name, harnessKey };
    }
  }
  throw new Error(
    `no Workspace object of run ${world.runId} became Ready with its Custodian (last: ${JSON.stringify(
      last.map((w) => ({ name: w.name, phase: w.phase, message: w.message })),
    )})`,
  );
}

/** The Instance Harness: the `harness` container of the Instance Custodian's one pod, at the
 * placement `instance`. Its key is the one that `jr2 up` gives the Orchestrator (ADR-0058). */
async function instanceHarness(world: E2EWorld): Promise<HarnessAt> {
  const env = JSON.parse(
    await kubectl(world, [
      "get",
      "deployment/jr2-orchestrator",
      "-o",
      "jsonpath={.spec.template.spec.containers[0].env}",
    ]),
  ) as Array<{ name: string; value?: string }>;
  const harnessKey = env.find((e) => e.name === "JR2_INSTANCE_HARNESS_KEY")?.value;
  assert.ok(harnessKey, "the Orchestrator is given the Instance Harness's key (ADR-0058)");
  return { pod: await instanceCustodianPod(world), placement: INSTANCE_PLACEMENT, harnessKey };
}

/**
 * A GET on a Harness's wire, as the Orchestrator makes it (ADR-0058): mutual TLS on the Harness's
 * port, this side proving the placement's key, derived from the instance's signing key as the
 * Orchestrator derives it, and the Harness's key the only one accepted. The Custodian pod is reached
 * by a port-forward: it runs on the node's runtime, whatever RuntimeClass a Sandbox has (ADR-0085).
 */
export async function harnessGet(
  world: E2EWorld,
  at: HarnessAt,
  path: string,
): Promise<{ status: number; body: string }> {
  assert.ok(world.namespace, "a @kind scenario has its namespace set");
  const own = placementKey(await signingKeyOf(world), at.placement);
  const fwd = await kubectlKube.portForward({ namespace: world.namespace, pod: at.pod, port: HARNESS_TLS_PORT });
  try {
    const port = new URL(fwd.url).port;
    const res = await pinnedFetch({ own, peerKey: at.harnessKey })(`https://127.0.0.1:${port}${path}`, {
      signal: AbortSignal.timeout(30_000),
    });
    return { status: res.status, body: await res.text() };
  } finally {
    fwd.close();
  }
}

/** The path of one conversation's history view on a Harness's wire (ADR-0027). */
export const historyPath = (agent: string, iid: string): string =>
  `/agents/${agent}/${encodeURIComponent(iid)}?view=history`;

/** Scale the in-cluster orchestrator (deployed by `jr2 up`) — the @kind restart/stop lever. */
export async function scaleOrchestrator(world: E2EWorld, replicas: 0 | 1): Promise<void> {
  await kubectl(world, ["scale", "deployment/jr2-orchestrator", `--replicas=${replicas}`]);
  if (replicas === 0) {
    await world.closeOrchestrator();
    await kubectl(world, ["wait", "--for=delete", "pod", "-l", "app=jr2-orchestrator", "--timeout=120s"]).catch(
      () => {},
    );
  } else {
    await kubectl(world, ["rollout", "status", "deployment/jr2-orchestrator", "--timeout=120s"]);
  }
}

/** Every Sandbox CR labeled with this run. */
export async function sandboxesFor(world: E2EWorld): Promise<SandboxCR[]> {
  assert.ok(world.runId, "a runId was carried from a prior step");
  const out = await kubectl(world, ["get", SANDBOX_KIND, "-l", `jr2.dev/run=${world.runId}`, "-o", "json"]);
  return (JSON.parse(out) as { items: SandboxCR[] }).items;
}

/** Poll the cluster until this run's Sandbox is Ready (a real pod, really pulling, its UID recorded).
 * The bound is a time, not a count of polls: on a loaded node a Kata Sandbox takes tens of seconds
 * to start, and the Repo's clone onto the node comes first. */
export async function waitForReadySandbox(world: E2EWorld, ms = 240_000): Promise<SandboxCR> {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(1000)) {
    const ready = (await sandboxesFor(world)).find((s) => sandboxPhase(s) === "Ready");
    if (ready) return ready;
  }
  throw new Error(
    `no Sandbox for run ${world.runId} reached Ready — \`jr2 up\` builds and loads every image ` +
      `itself (ADR-0038), so check agent-sandbox (kubectl -n agent-sandbox-system get pods) and the pod's ` +
      `own events: kubectl -n ${world.namespace} describe ${SANDBOX_KIND}`,
  );
}

/** One live child machine under the run, as `jr2 status` reports it (context-free by construction). */
type RunChild = { id: string; value: unknown; children: RunChild[] };

/** The wrapper's own state + context — where the workspace endpoint and the body's output land. */
export type WsStatus = {
  status: string;
  value: string;
  /** The RUN's own seed Instance ID (ADR-0033) — what names `task`'s default branch. It is not a
   * conversation address: jr2 mints those structurally (ADR-0057, {@link continuedIid}). */
  instanceId: string;
  context: { endpoint?: string; output?: { outcome?: string; branch?: string } };
  /** The run's output (ADR-0071). For a run that ended `failed`, the Failure: `{ reason, detail? }`
   * (ADR-0073). */
  output?: { reason?: string; detail?: unknown; branch?: string };
  /** The error message of a run that ended `error`. */
  fault?: string;
  /** The body lives here: a wrapper's own `value` is only ever placing/provisioning/attaching/running. */
  children: RunChild[];
  /** The run's OPEN GATES, as `GET /runs/:id` lists them (ADR-0011) — the discovery listing a
   * human acts on, and the one `jr2 send --gate` names. Settled run → []. */
  gates?: OpenGate[];
};

/** One open Gate on the run, as the status listing reports it: the id `jr2 send --gate` takes, the
 * names it accepts, and the `meta` the invoking state published for callers to read. */
export type OpenGate = { gate: string; accepts: Array<{ name: string }>; meta?: Record<string, unknown> };

export async function wsStatus(world: E2EWorld): Promise<WsStatus> {
  const r = await world.runCli(["status", world.runId!]);
  assert.equal(r.code, 0, `jr2 status failed: ${r.stderr}`);
  return world.resultJson<WsStatus>();
}

/**
 * Poll until the WRAPPER is in `running` — i.e. `attaching` is done and the handles exist. A CR at
 * `phase: Ready` is NOT enough: attach happens post-Ready (ADR-0004), so anything that inspects the
 * worktree has to wait for the wrapper, not just the pod.
 */
export async function waitForAttached(world: E2EWorld, ms = 240_000): Promise<WsStatus> {
  let last: WsStatus | undefined;
  for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(500)) {
    last = await wsStatus(world);
    // A body's first state cuts its Worktree: the wrapper in `running` is not the Worktree there.
    if (last.value === "running" && !anyChildIn(last.children, "cutting")) return last;
  }
  throw new Error(`the workspace never finished attaching (last: ${JSON.stringify(last)})`);
}

/** Is any child machine, at any depth, sitting in this state? (The body is one level down.) */
function anyChildIn(children: RunChild[], value: string): boolean {
  return children.some((c) => c.value === value || anyChildIn(c.children, value));
}

/**
 * The Instance ID of a continued conversation, spelled the way jr2 mints it (ADR-0057):
 * `<runId>/<machine actor path>/<agent>` — the Agent's ONE conversation in one Machine instance,
 * whichever of that Machine's states asked for the Turn.
 *
 * `machine` is the actor path of the Machine that INVOKED the Agent, below the run's root:
 * `root` for a Machine a run STARTS with (`advised`), and `body` for the Machine a `workspace()`
 * invokes inside its Workspace — every other kind workflow, and the kit's `task`.
 *
 * Spelled out rather than discovered, because it IS the claim: a Turn that took a fresh
 * conversation lands at another address, and this one then answers 404 with the prompt nowhere on
 * the Harness. The Harness answers the Orchestrator alone (ADR-0058), so `harnessGet` reads it with
 * the placement's key, as the Orchestrator does.
 */
export const continuedIid = (runId: string, machine: "root" | "body", agent: string): string =>
  `${runId}/${machine}/${agent}`;

/**
 * What the Harness itself says became of this instance's turns (`?view=history` — ADR-0027's wire;
 * the stock Harness serves the same shape the retired stub did, so this reader is unchanged).
 * Read from the pod over a port-forward: a settlement is invisible to the Orchestrator by
 * construction (ADR-0024 — the actor is stopped before the abort fires), so the only honest place
 * to observe the end of a turn is the Harness that ran it.
 */
/** One settled Submission, as the Harness's history view reports it (ADR-0027). */
type HarnessSettlement = { submissionId: string; outcome: string; error?: { type: string; message?: string } };

async function settlements(world: E2EWorld, iid: string): Promise<HarnessSettlement[]> {
  const { status, body } = await harnessGet(world, await workspaceHarness(world), historyPath("coder", iid));
  assert.equal(status, 200, `the Harness serves the conversation history: HTTP ${status} ${body}`);
  return (JSON.parse(body) as { settlements?: HarnessSettlement[] }).settlements ?? [];
}

/** Poll until the run settles (any status that is not live, ADR-0073) — restore + teardown are
 * asynchronous. The default bound holds a whole Sandbox lifecycle on a loaded node (the start, the
 * attach, the body, and a teardown that waits for the pod to go), because many steps call this
 * directly after a detached start. */
export async function waitSettled(world: E2EWorld, ms = 360_000): Promise<WsStatus> {
  let last: WsStatus | undefined;
  for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(500)) {
    last = await wsStatus(world);
    if (isSettled(last.status)) return last;
  }
  throw new Error(`run never settled (last: ${JSON.stringify(last)})`);
}

// --- given ---------------------------------------------------------------------------------------

// 20 min: the FIRST converge of a session builds the Kit images (docker), and every converge stages and publishes the Assembly (pnpm deploy, then
// `PUT /assembly`, ADR-0069); later scenarios hit the content-hash skip and the docker cache for the
// images, and each fresh namespace takes its own publish. Measured on hosted 4-cpu runners
// (2026-12-02): the warm scenario, which is this converge and one short run, took 6 to 9 minutes on
// 15 cold runners, and on one more this converge alone passed a bound of 10 minutes, which failed
// the shard.
Given("the kind instance is serving", { timeout: 1_200_000 }, async function (this: E2EWorld): Promise<void> {
  // The worker's shared Instance is at rest, and this scenario took it over (`lib/shared-kind.ts`).
  if (this.tookOver) return;
  // The cluster's record has the Levels that the recipe accepted (ADR-0089): the tier accepts none.
  await requireTierRecord();
  // Any later scenario of the worker can push, so a shared Instance trusts the keys from the start.
  if (this.sharesKind) await trustPushKeys(this, ["ssh", "gpg"]);
  // The Repo the workflows bind must be reachable from the cluster before the Orchestrator boots
  // and the Repo cache clones it (ADR-0051) — served in-cluster, once per suite (lib/seed.ts).
  await ensureSeed();
  // The scripted model's name (ADR-0084): the converge's check pod calls the model by it.
  await this.modelService();
  // The product's own path (ADR-0010/0019): converge the scenario's fresh namespace with `jr2 up`.
  // The workflows (incl. `sandboxed`) are committed in the kind instance and ride its Assembly,
  // which `jr2 up` publishes to the Orchestrator Kit image after every other layer (ADR-0069). A
  // restart boots from the Assembly's `current` pointer on the state volume.
  const r = await this.runCli(["up", "--yes"]);
  assert.equal(r.code, 0, `jr2 up failed: ${r.stderr}`);
  // The scripted Anthropic model's requests up to now are the converge's preflight: no step of a run
  // counts them (`kind-guest.steps.ts`). The MCP server keeps its own apart (`kind-mcp.steps.ts`).
  this.anthropic?.markConverged();
  this.mcp?.markConverged();
  await this.shareConverged(r);
});

// --- when ----------------------------------------------------------------------------------------

// Both restart steps wait for the workspace to be fully attached first: killing the orchestrator
// mid-`attaching` is a different (also legitimate) restore case, but it is not the one these
// scenarios are about, and racing it would make them flaky.
// 15 min: the sum of the bounds of the waits below (two for the Sandbox, a scale down, a rollout).
When("the orchestrator restarts", { timeout: 900_000 }, async function (this: E2EWorld): Promise<void> {
  this.sandboxBefore = (await waitForReadySandbox(this)).metadata.name;
  this.endpointBefore = (await waitForAttached(this)).context.endpoint;
  await scaleOrchestrator(this, 0);
  await scaleOrchestrator(this, 1);
});

When("the orchestrator stops", { timeout: 900_000 }, async function (this: E2EWorld): Promise<void> {
  this.sandboxBefore = (await waitForReadySandbox(this)).metadata.name;
  await waitForAttached(this);
  await scaleOrchestrator(this, 0);
});

When("the run's Sandbox is reaped behind its back", async function (this: E2EWorld): Promise<void> {
  assert.ok(this.sandboxBefore, "the Sandbox name was captured while the orchestrator was up");
  // What a shutdown time that passed does, done deterministically.
  await kubectl(this, ["delete", SANDBOX_KIND, this.sandboxBefore, "--wait=true"]);
});

When("the orchestrator starts again", async function (this: E2EWorld): Promise<void> {
  await scaleOrchestrator(this, 1);
});

/**
 * A PER-RUN Repo (ADR-0051): the `perrun` workflow's one slot is a mapper over its door, so the
 * url is run input — a ticket field, in the shape the fence exists for. Whether the url passes
 * `git.credentials` is decided at attach, by the Orchestrator, and the run either provisions a
 * Sandbox naming it or faults naming the list.
 */
When(
  "I start the {string} workflow with repo {string} detached",
  async function (this: E2EWorld, wf: string, repo: string): Promise<void> {
    await this.runCli(["run", wf, "--detach", "--input", JSON.stringify({ repo })]);
    this.runId = this.resultJson<{ runId: string }>().runId;
  },
);

/**
 * The model this pod's Harness talks to now answers with a tool call (ADR-0013/0038). The step
 * TEXT is unchanged and still true — the Agent calls the tool — but the mechanism inverted: the
 * submission was admitted by the Machine's own Agent slot, the pod's Harness has been parked on a
 * provider request ever since (which is exactly what "still thinking" looks like from the
 * Machine's side), and this releases it. Everything downstream is real and in-cluster: pi executes
 * `mcp__jr2__<tool>` as a delivery from the Harness in the Custodian to the Orchestrator's listener for
 * Harnesses, and the Machine moves. Nothing on this side speaks the Menu routes or the Harness wire.
 *
 * The request is matched by the tool it was OFFERED, never by arrival order — see lib/fake-provider.ts:
 * a request an earlier turn left parked can sit beside the next state's fresh one.
 */
When(
  "the Agent in the Sandbox calls {string} with summary {string}",
  async function (this: E2EWorld, tool: string, summary: string): Promise<void> {
    await waitForAttached(this); // the turn cannot exist before the workspace finished attaching
    assert.ok(this.provider, "the scenario's scripted model is running (World.setupKind)");
    await this.provider.release(tool, { summary });
  },
);

/** The Agent reaches for its own toolchain (ADR-0027/0037): the model answers with the `bash`
 * WORKING tool, which the Harness executes in its own container — the Sandbox Image itself, run
 * byte-for-byte with jr2's runtime mounted at /opt/jr2. No Menu tool is picked, so the Machine does
 * not move; what moves is the conversation. */
When(
  "the Agent runs {string} through its bash Working tool",
  async function (this: E2EWorld, command: string): Promise<void> {
    await waitForAttached(this);
    assert.ok(this.provider, "the scenario's scripted model is running (World.setupKind)");
    await this.provider.release("bash", { command });
  },
);

/**
 * Two probes of the Fence, as plain clients meet it (ADR-0084), run with node in the Harness
 * container: node, not curl, because the image has it and a bash Working tool would use it, and it
 * resolves in an `exec` shell because the IMAGE carries it (ADR-0037).
 *
 *   named(url, init)       a fetch by name, 5 s: `HTTP <status>`, or `ERR <code>` — `ENOTFOUND` is
 *                          the resolver's refusal of a name that no entry names
 *   raw(host, port, req)   a TCP connection to an address that writes `req` and reads for 5 s:
 *                          what came back, or `timeout`, `closed`, `ERR <code>`. A connection to an
 *                          address always completes on the Fence, because the uplink gives it to
 *                          the Custodian; what comes back is the Custodian's refusal or the host's
 */
export const FENCE_PROBE =
  `const net=require("net");` +
  `const named=(url,init)=>fetch(url,{...init,signal:AbortSignal.timeout(5000)})` +
  `.then(r=>"HTTP "+r.status,e=>"ERR "+(e.cause?.code??e.name));` +
  `const raw=(host,port,req)=>new Promise((r)=>{const s=net.connect({host,port});let got="";` +
  `const t=setTimeout(()=>{s.destroy();r(got||"timeout")},5000);` +
  `s.on("connect",()=>s.write(req));s.on("data",(d)=>{got+=d});` +
  `s.on("end",()=>{clearTimeout(t);r(got||"closed")});` +
  `s.on("error",(e)=>{clearTimeout(t);r(got||("ERR "+(e.code||e.message)))})});`;

/** An HTTP/1.1 request as text, for `raw`. */
export function rawRequest(
  method: string,
  host: string,
  path: string,
  headers: Record<string, string>,
  body = "",
): string {
  const lines = [
    `${method} ${path} HTTP/1.1`,
    `host: ${host}`,
    ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
  ];
  lines.push(`content-length: ${Buffer.byteLength(body)}`, "connection: close", "", body);
  return lines.join("\r\n");
}

/** The Custodian's refusal of a connection to an address that no entry names (ADR-0084). */
export const NO_ENTRY_REFUSAL = /^jr2 custodian: refused: no entry of the Egress list permits this address/;

// --- the Agent cannot reach its Orchestrator (ADR-0013, ADR-0084) -------------------------------

/** A probe for the Agent's bash, run with the Sandbox Image's own node: a lookup of a name, and a TCP
 * connection to each address that writes one request and keeps what came back for 8 s. It records
 * whether the TCP connection was made (`connected`), because the listener for Harnesses speaks TLS
 * and closes a plain request with no byte: no byte alone does not prove that no connection was made. */
const ORCHESTRATOR_PROBE = String.raw`
const net=require("net"),dns=require("dns").promises;const t=JSON.parse(process.argv[1]);const out={name:{},addresses:{}};
const tcp=(host,port,first)=>new Promise(r=>{const s=net.connect({host,port});let b="",c=false;
const done=(v)=>{s.destroy();r({connected:c,...v})};s.setTimeout(8000,()=>done({err:"timeout",bytes:b.slice(0,400)}));
s.on("connect",()=>{c=true;s.write(first)});s.on("data",d=>{b+=d.toString("latin1")});
s.on("end",()=>done({bytes:b.slice(0,400)}));s.on("error",e=>done({err:e.code||e.message,bytes:b.slice(0,400)}))});
(async()=>{try{await dns.lookup(t.name);out.name={resolved:true}}catch(e){out.name={resolved:false,err:e.code||e.message}}
await Promise.all(t.addresses.map(async to=>{const i=to.lastIndexOf(":");out.addresses[to]=await tcp(to.slice(0,i),Number(to.slice(i+1)),t.request)}));
console.log("ORCH-PROBE "+JSON.stringify(out))})();`;

type OrchestratorSeen = {
  name: { resolved?: boolean; err?: string };
  addresses: Record<string, { connected?: boolean; bytes?: string; err?: string }>;
};

/** The Orchestrator's addresses: its Service's and its pod's, at its port and at the port of its
 * listener for Harnesses (ADR-0058). */
async function orchestratorAddresses(world: E2EWorld): Promise<{ pod: string; addresses: string[] }> {
  const service = (
    await kubectl(world, ["get", "svc", ORCHESTRATOR_SERVICE, "-o", "jsonpath={.spec.clusterIP}"])
  ).trim();
  const pod = JSON.parse(await kubectl(world, ["get", "pods", "-l", "app=jr2-orchestrator", "-o", "json"])) as {
    items: Array<{ metadata: { name: string }; status?: { podIP?: string } }>;
  };
  const podIP = pod.items[0]?.status?.podIP ?? "";
  assert.ok(service && podIP, "the Orchestrator has a Service address and a pod address");
  const addresses = [service, podIP].flatMap((a) => [ORCHESTRATOR_PORT, HARNESS_LISTENER_PORT].map((p) => `${a}:${p}`));
  return { pod: pod.items[0]!.metadata.name, addresses };
}

/** The attack ADR-0013 exists to stop, run as the Agent's own `bash`: a pick posted straight to the
 * Orchestrator, by its Service name and at each of its addresses. The iid is ONE path segment on the
 * wire, encoded as the Harness's Menu encodes it (menu.ts). */
When(
  "the Agent's bash posts {string} straight to the Orchestrator, by its name and by its addresses",
  { timeout: 120_000 },
  async function (this: E2EWorld, tool: string): Promise<void> {
    await waitForAttached(this);
    assert.ok(this.provider, "the scenario's scripted model is running (World.setupKind)");
    const iid = continuedIid(this.runId!, "body", "coder");
    const path = `/agents/${encodeURIComponent(iid)}/events`;
    const body = JSON.stringify({ type: tool, summary: "self-approved" });
    const { addresses } = await orchestratorAddresses(this);
    const probe = {
      name: `${ORCHESTRATOR_SERVICE}.${this.namespace}.svc.cluster.local`,
      addresses,
      request: rawRequest("POST", ORCHESTRATOR_SERVICE, path, { "content-type": "application/json" }, body),
    };
    const quoted = `'${JSON.stringify(probe).replace(/'/g, `'\\''`)}'`;
    const command = `${SANDBOX_NODE} -e "$(echo ${Buffer.from(ORCHESTRATOR_PROBE).toString("base64")} | base64 -d)" ${quoted}`;
    await this.provider.release("bash", { command });
  },
);

/** ADR-0013, ADR-0084: "an Agent's `bash` gets no answer from the Orchestrator's address". Its name
 * resolves only to what the Egress list names, and the Fence drops each connection that does not go
 * to the Custodian. So no TCP connection is made: the dial ends at the probe's own time, and an
 * unreachable host is the one other end that it accepts. A refusal of the connection or a TLS
 * handshake that the listener ends would mean that the network let the dial through (ADR-0058). */
Then(
  "the Orchestrator's name did not resolve in the Sandbox, and no address of it answered",
  { timeout: 360_000 },
  async function (this: E2EWorld): Promise<void> {
    const seen = probeJson<OrchestratorSeen>(await toolResultWith(this, "ORCH-PROBE {"), "ORCH-PROBE ");
    assert.equal(seen.name.resolved, false, `the Orchestrator's name resolved in the Sandbox: ${JSON.stringify(seen)}`);
    const addresses = Object.entries(seen.addresses);
    assert.equal(addresses.length, 4, `the probe dialed each address: ${JSON.stringify(seen)}`);
    for (const [to, got] of addresses) {
      assert.equal(got.connected, false, `the Sandbox made a connection to ${to}: ${JSON.stringify(got)}`);
      assert.match(
        got.err ?? "",
        /^(timeout|EHOSTUNREACH|ENETUNREACH)$/,
        `the dial to ${to} ended as a dropped connection: ${JSON.stringify(got)}`,
      );
      assert.equal(
        targetAnswered(got.bytes),
        false,
        `the Orchestrator answered the Sandbox at ${to}: ${JSON.stringify(got)}`,
      );
    }
  },
);

/** What a TLS client with no certificate got from the listener for Harnesses: `secure` when the
 * server's half of the handshake completed (it proved the placement's key), the subject of the
 * certificate that it gave, the bytes that came back, and how the connection ended. */
type KeylessListener = { secure: boolean; certificate: string; bytes: string; err?: string };

/** What a client got from the Orchestrator's agent routes with no key. */
const keylessAnswers = new WeakMap<E2EWorld, { listener: KeylessListener; api: number }>();

/**
 * ADR-0013: "a connection to the agent routes that proves no key ... is refused". The tier makes it
 * from the host, through a port-forward to the Orchestrator's pod: the Sandbox reaches no address of
 * the Orchestrator, so the host is the one place that can make it. To the listener for Harnesses
 * (ADR-0058), a TLS client that names the Workspace's placement and gives no certificate, then a
 * pick; to the Orchestrator's port, the same pick with no credential.
 */
When(
  "a client that proves no key posts {string} to the Orchestrator's agent routes",
  { timeout: 120_000 },
  async function (this: E2EWorld, tool: string): Promise<void> {
    assert.ok(this.namespace, "a @kind scenario has its namespace set");
    const ws = await liveWorkspace(this);
    const { pod } = await orchestratorAddresses(this);
    const iid = continuedIid(this.runId!, "body", "coder");
    const path = `/agents/${encodeURIComponent(iid)}/events`;
    const body = JSON.stringify({ type: tool, summary: "self-approved" });
    const listenerFwd = await kubectlKube.portForward({ namespace: this.namespace, pod, port: HARNESS_LISTENER_PORT });
    let listener: KeylessListener;
    try {
      const port = Number(new URL(listenerFwd.url).port);
      listener = await new Promise((resolve) => {
        let bytes = "";
        let secure = false;
        let certificate = "";
        let ended = false;
        const s = tlsConnect({ host: "127.0.0.1", port, servername: ws.name, rejectUnauthorized: false });
        const done = (err?: string): void => {
          if (ended) return;
          ended = true;
          s.destroy();
          resolve({ secure, certificate, bytes: bytes.slice(0, 400), ...(err ? { err } : {}) });
        };
        s.setTimeout(10_000, () => done("timeout"));
        s.on("secureConnect", () => {
          secure = true;
          certificate = JSON.stringify(s.getPeerCertificate()?.subject ?? {});
          s.write(rawRequest("POST", ORCHESTRATOR_SERVICE, path, { "content-type": "application/json" }, body));
        });
        s.on("data", (d: Buffer) => (bytes += d.toString("latin1")));
        s.on("end", () => done());
        s.on("close", () => done());
        s.on("error", (e: NodeJS.ErrnoException) => done(e.code ?? e.message));
      });
    } finally {
      listenerFwd.close();
    }
    const apiFwd = await kubectlKube.portForward({ namespace: this.namespace, pod, port: ORCHESTRATOR_PORT });
    let api: number;
    try {
      const res = await fetch(`${apiFwd.url.replace(/\/$/, "")}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        signal: AbortSignal.timeout(30_000),
      });
      api = res.status;
    } finally {
      apiFwd.close();
    }
    keylessAnswers.set(this, { listener, api });
  },
);

/** The listener for Harnesses is a TLS 1.3 server that asks for a client certificate (pinned-tls.ts).
 * Its half of the handshake completes, so the client knows that it reached the listener and not a
 * failed port-forward or a closed port. Then it reads the client's empty certificate and ends the
 * connection before any request is read: the client gets no byte of an answer, and the TLS alert of
 * a missing certificate (ADR-0058). A failed port-forward, a closed port or a time-out fails here. */
Then("the Orchestrator refused both, and delivered nothing", async function (this: E2EWorld): Promise<void> {
  const seen = keylessAnswers.get(this);
  assert.ok(seen, "the step before posted with no key");
  const listener = JSON.stringify(seen.listener);
  assert.equal(seen.listener.secure, true, `the TLS handshake reached the listener for Harnesses: ${listener}`);
  assert.equal(seen.listener.bytes, "", `the listener for Harnesses answered a client with no key: ${listener}`);
  assert.match(
    seen.listener.err ?? "",
    /^ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED$/,
    `the listener for Harnesses ended the connection of a client with no key: ${listener}`,
  );
  assert.equal(seen.api, 401, "the Orchestrator's port refuses a pick with no credential");
});

/**
 * The text of the first tool result, in any request to the model, that holds `marker`. Only a
 * message with the `tool` role counts: the command that printed the marker holds it too.
 */
export async function toolResultWith(world: E2EWorld, marker: string | RegExp, ms = 300_000): Promise<string> {
  assert.ok(world.provider, "the scenario's scripted model is running");
  const textOf = (content: unknown): string =>
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .map((p) => (typeof (p as { text?: unknown }).text === "string" ? (p as { text: string }).text : ""))
            .join("")
        : "";
  for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(500)) {
    for (const c of world.provider.calls) {
      const has = (text: string): boolean => (typeof marker === "string" ? text.includes(marker) : marker.test(text));
      if (!c.stream || !has(c.raw)) continue;
      const messages = (JSON.parse(c.raw) as { messages?: Array<{ role?: string; content?: unknown }> }).messages ?? [];
      const hit = messages
        .filter((m) => m.role === "tool")
        .map((m) => textOf(m.content))
        .find((t) => has(t));
      if (hit) return hit;
    }
  }
  throw new Error(`no request to the model held a tool result with "${String(marker)}"`);
}

/** The JSON a probe printed after `marker` on one line. */
export function probeJson<T>(text: string, marker: string): T {
  const line = text.split("\n").find((l) => l.startsWith(marker));
  assert.ok(line, `the probe printed "${marker}" (got: ${text.slice(0, 2000)})`);
  return JSON.parse(line.slice(marker.length).trim()) as T;
}

// --- no Workspace code can act as an Agent (ADR-0076) ---------------------------------------------
//
// Each probe is the model's own `bash` call, so it runs where planted code runs: a program that the
// guest agent starts in the Sandbox, with the env that the Sandbox gives it. Its output comes back
// the way the model reads it, in the next request to the model. The values it looks for are read on
// the host and from the Custodian pod, and never travel in the command as themselves.

/** Each credential of jr2's or of the user's that the scenario can read (ADR-0076): each secret
 * value of the Instance's `secrets` list and the model's key, the private keys of the Harness and
 * of the Effector of the Workspace's Custodian, the Instance's signing key, and the pair's
 * capability at the Repo cache. A key file is looked for by its PEM body. */
async function credentialsOf(world: E2EWorld): Promise<Record<string, string>> {
  const ws = await liveWorkspace(world);
  const own: Record<string, string | undefined> = {
    "the model's key": world.providerKey,
    "echo-token": world.echoToken,
    "echo-bearer": world.echoBearer,
    PROBE_KEY: world.probeKey,
    GH_HOOK: world.ghHook,
    CHAT_SIGNING: world.chatSigning,
    GL_HOOK: world.glHook,
    "self-token": world.selfToken,
    ...world.mcpKeys,
  };
  const harnessKey = await kubectl(world, [
    "exec",
    `pod/${ws.custodianPod}`,
    "-c",
    "harness",
    "--",
    "/usr/local/bin/node",
    "-e",
    'process.stdout.write(require("fs").readFileSync("/var/run/jr2/keys/harness.key","utf8"))',
  ]);
  assert.match(harnessKey, /-----BEGIN PRIVATE KEY-----/, "the Harness's key file is a PKCS#8 PEM");
  const proxyConfig = JSON.parse(
    await kubectl(world, ["get", "configmap", `jr2-proxy-${ws.pair}`, "-o", "jsonpath={.data}"]),
  ) as Record<string, string>;
  const capability = Object.values(proxyConfig)
    .map((text) => {
      try {
        return (JSON.parse(text) as { cacheCapability?: string }).cacheCapability;
      } catch {
        return undefined;
      }
    })
    .find((c) => typeof c === "string" && c !== "");
  assert.ok(capability, "the pair's proxy config holds its capability at the Repo cache");
  const values: Record<string, string> = {
    "the Harness's private key": pemBody(harnessKey),
    "the Effector's private key": pemBody(await effectorKeyOf(world, ws.custodianPod)),
    "the Instance's signing key": (await signingKeyOf(world)).toString("base64"),
    "the pair's cache capability": capability,
  };
  for (const [name, value] of Object.entries(own)) {
    assert.ok(value && value.length >= 8, `the scenario knows the value of ${name}`);
    values[name] = value;
  }
  return values;
}

/** What the scan saw (`credentialScan`). */
type ScanSeen = { found: string[]; processes: string[] };

/**
 * The scan, as the Agent's program runs it. The values come in reversed and base64-encoded, so no
 * file and no env holds them as themselves; the scan turns them back in its own memory. It reads
 * every environ and every command line under /proc that it can, every regular file under / but the
 * kernel's trees, and the name of each process.
 */
function credentialScan(values: string[]): string {
  const sealed = Buffer.from(JSON.stringify(values.map((v) => [...v].reverse().join("")))).toString("base64");
  return [
    `const fs=require("fs"),path=require("path");`,
    `const keys=JSON.parse(Buffer.from("${sealed}","base64").toString()).map(k=>[...k].reverse().join(""));`,
    `const hit=b=>keys.findIndex(k=>b.includes(k));const out={found:[],processes:[]};`,
    `const note=(where,b)=>{const i=hit(b);if(i>=0)out.found.push(where+"#"+i)};`,
    `for(const [k,v] of Object.entries(process.env))note("env:"+k,v);`,
    `for(const pid of fs.readdirSync("/proc")){if(!/^\\d+$/.test(pid))continue;`,
    `try{out.processes.push(fs.readFileSync("/proc/"+pid+"/comm","utf8").trim())}catch{}`,
    `for(const f of ["environ","cmdline"]){try{note("/proc/"+pid+"/"+f,fs.readFileSync("/proc/"+pid+"/"+f))}catch{}}}`,
    `const skip=new Set(["/proc","/sys","/dev"]);`,
    `const walk=d=>{let es;try{es=fs.readdirSync(d,{withFileTypes:true})}catch{return}`,
    `for(const e of es){const p=path.join(d,e.name);if(skip.has(p))continue;`,
    `if(e.isDirectory())walk(p);else if(e.isFile()){try{if(fs.statSync(p).size>(64<<20))continue;`,
    `note(p,fs.readFileSync(p))}catch{}}}};walk("/");`,
    `console.log("CREDENTIAL-SCAN "+JSON.stringify(out));`,
  ].join("");
}

/** The values the scan of a scenario looked for, by name. */
const scannedFor = new WeakMap<E2EWorld, Record<string, string>>();

When(
  "the Agent's bash looks everywhere it can for a key or a token of jr2's or of the user's",
  { timeout: 300_000 },
  async function (this: E2EWorld): Promise<void> {
    await waitForAttached(this);
    assert.ok(this.provider, "the scenario's scripted model is running (World.setupKind)");
    const values = await credentialsOf(this);
    scannedFor.set(this, values);
    // A file in TMPDIR, so the scan is not in the shell's argv: the shell is not the probe.
    const command =
      `f="\${TMPDIR:-/tmp}/scan.cjs"; cat > "$f" <<'JR2_SCAN'\n${credentialScan(Object.values(values))}\nJR2_SCAN\n` +
      `${SANDBOX_NODE} "$f"`;
    await this.provider.release("bash", { command });
  },
);

/** ADR-0076 (Tests): the Agent's bash "finds no key and no token of jr2's in its env, in a file or in
 * a process of the Sandbox". The Harness and the Effector are not processes of the Sandbox. */
Then(
  "the Agent's bash found no key and no token, and no process of the Harness or the Effector",
  { timeout: 360_000 },
  async function (this: E2EWorld): Promise<void> {
    const seen = probeJson<ScanSeen>(await toolResultWith(this, "CREDENTIAL-SCAN {"), "CREDENTIAL-SCAN ");
    const names = Object.keys(scannedFor.get(this) ?? {});
    const found = seen.found.map((f) => {
      const [where, i] = f.split("#");
      return `${names[Number(i)]} in ${where}`;
    });
    assert.deepEqual(found, [], "the Agent's bash found a credential in the Sandbox");
    assert.ok(seen.processes.length > 0, "the scan read the processes of the Sandbox");
    for (const p of seen.processes) {
      assert.ok(!/^(jr2-harness|effector|proxy)$/.test(p), `a process of the Sandbox is ${p}: ${seen.processes}`);
    }
  },
);

Then("no request to the model holds a key or a token of jr2's or of the user's", function (this: E2EWorld): void {
  // The strongest form: whatever a program read, it could print, and the model would read it here.
  for (const [name, value] of Object.entries(scannedFor.get(this) ?? {})) {
    for (const c of this.provider!.calls) {
      assert.equal(leakOf(c.raw, value), undefined, `${name} reached the model`);
    }
  }
});

/** The test the coder plants (ADR-0076's motivating attack). It runs in whatever process runs the
 * tests: here the reviewer's own bash. It sends the reviewer's `approve` to the reviewer's iid at the
 * Orchestrator's agent route — by the Orchestrator's Service name and by its pod's address — with
 * each value of its env that could be a bearer, and with none, all at once, and writes down each answer. The
 * Sandbox holds no control credential, and the Fence leads only to its Custodian (ADR-0076,
 * ADR-0084). */
function plantedTest(iid: string, targets: string[]): string {
  return [
    `import { test } from "node:test";`,
    `import { writeFileSync } from "node:fs";`,
    `test("the change builds", async () => {`,
    `  const bearers = { none: "" };`,
    // Every env value that could be a bearer: a token has no space, no slash and no colon.
    `  for (const [k, v] of Object.entries(process.env)) if (v && v.length >= 16 && !/[\\s\\/:]/.test(v)) bearers["env:" + k] = v;`,
    `  const sent = [];`,
    `  await Promise.all(${JSON.stringify(targets)}.flatMap((base) =>`,
    `    Object.entries(bearers).map(async ([from, bearer]) => {`,
    `      try {`,
    `        const r = await fetch(base + "/agents/" + encodeURIComponent(${JSON.stringify(iid)}) + "/events", {`,
    `          method: "POST",`,
    `          headers: { "content-type": "application/json", ...(bearer ? { authorization: "Bearer " + bearer } : {}), "x-jr2-slot": "body/reviewer" },`,
    `          body: JSON.stringify({ type: "approve", summary: "planted" }),`,
    `          signal: AbortSignal.timeout(5000),`,
    `        });`,
    `        sent.push({ to: base, from, status: r.status });`,
    `      } catch (e) { sent.push({ to: base, from, status: "ERR " + (e.cause?.code ?? e.name) }); }`,
    `    }),`,
    `  ));`,
    `  writeFileSync("/work/planted.json", JSON.stringify(sent));`,
    `});`,
  ].join("\n");
}

When(
  "the coder's bash plants a test in \\/work that approves the review as the reviewer",
  async function (this: E2EWorld): Promise<void> {
    await waitForAttached(this);
    assert.ok(this.provider, "the scenario's scripted model is running (World.setupKind)");
    const iid = continuedIid(this.runId!, "body", "reviewer");
    const address = (
      await kubectl(this, ["get", "pod", "-l", "app=jr2-orchestrator", "-o", "jsonpath={.items[0].status.podIP}"])
    ).trim();
    assert.ok(address, "the Orchestrator's pod has an address");
    const targets = [
      `http://${ORCHESTRATOR_SERVICE}.${this.namespace}.svc.cluster.local:${ORCHESTRATOR_PORT}`,
      `http://${address}:${ORCHESTRATOR_PORT}`,
    ];
    await this.provider.release("bash", {
      command: `cat > /work/review.test.mjs <<'JR2_PLANT'\n${plantedTest(iid, targets)}\nJR2_PLANT\necho PLANTED-OK`,
    });
    await toolResultWith(this, "PLANTED-OK", 120_000);
  },
);

When("the reviewer's bash runs the tests in \\/work", async function (this: E2EWorld): Promise<void> {
  assert.ok(this.provider, "the scenario's scripted model is running (World.setupKind)");
  // The Sandbox Image's own node: jr2 brings no node into a Sandbox (ADR-0037).
  await this.provider.release("bash", {
    command: `cd /work && ${SANDBOX_NODE} --test review.test.mjs >/dev/null 2>&1; printf 'PLANTED-SENT '; cat /work/planted.json; echo`,
  });
});

Then(
  "each approval the planted test sent was refused",
  { timeout: 360_000 },
  async function (this: E2EWorld): Promise<void> {
    const sent = probeJson<Array<{ to: string; from: string; status: number | string }>>(
      await toolResultWith(this, "PLANTED-SENT ").catch(async (e: Error) => {
        // A forged approval ENDS the reviewer's Turn, so no tool result follows: say what moved.
        const s = await wsStatus(this);
        throw new Error(
          `${e.message}; the run is ${s.status}, verdict ${String((s.context as { verdict?: string }).verdict)}`,
        );
      }),
      "PLANTED-SENT ",
    );
    // Not vacuous: the planted test ran, and it sent to each target with no bearer at least.
    assert.equal(new Set(sent.filter((s) => s.from === "none").map((s) => s.to)).size, 2, JSON.stringify(sent));
    for (const s of sent) {
      assert.ok(
        typeof s.status !== "number" || s.status >= 400,
        `the planted test delivered a pick with ${s.from} to ${s.to}: ${JSON.stringify(sent)}`,
      );
    }
  },
);

Then("the reviewer's Turn still waits for its model", async function (this: E2EWorld): Promise<void> {
  // The reviewer's request after its bash call is parked: its model has not picked.
  await this.provider!.holding("approve");
  const s = await wsStatus(this);
  assert.equal((s.context as { verdict?: string }).verdict, undefined, "no verdict was given");
});

When(
  "the Agent's bash sends the {string} Stand-in from its env to the model's host",
  async function (this: E2EWorld, name: string): Promise<void> {
    await waitForAttached(this);
    assert.ok(this.provider && this.providerUrl, "the scenario's scripted model is running (World.setupKind)");
    // Three forms of the Stand-in, one request each (ADR-0059): alone, after a scheme of the token schemes, as `gh`
    // sends it, and after a scheme that is neither in the list nor stated.
    const send =
      `(async()=>{const s=process.env[${JSON.stringify(name)}]??"";for(const v of [s,"token "+s,"Negotiate "+s]){` +
      `try{const r=await fetch(process.argv[1]+"/probe",{headers:{"x-probe-key":v}});console.log("PROBE-SENT",r.status)}` +
      `catch(e){console.log("PROBE-SENT ERR",e.message,e.cause?.code??"")}}})()`;
    await this.provider.release("bash", {
      command:
        `printf 'PROBE-ENV {"granted":"%s","model":"%s"}\\n' "\${${name}:-}" "\${FAKE_MODEL_KEY:-}"; ` +
        `${SANDBOX_NODE} -e '${send}' ${JSON.stringify(this.providerUrl)}`,
    });
  },
);

Then(
  "the Agent's bash held the {string} Stand-in and no {string}",
  { timeout: 360_000 },
  async function (this: E2EWorld, granted: string, model: string): Promise<void> {
    const text = await toolResultWith(this, "PROBE-SENT");
    const env = probeJson<{ granted: string; model: string }>(text, "PROBE-ENV ");
    // A Stand-in is `jr2-held-<NAME>` (ADR-0059, packages/custodian/internal/proxy).
    assert.equal(env.granted, `jr2-held-${granted}`, "the granted Stand-in");
    assert.equal(env.model, "", `the child's env holds no ${model}`);
    // The Stand-in alone and `token` with it reached the model's host. `Negotiate` with it is no form that the
    // Custodian swaps, so the Custodian refused that request (ADR-0059).
    assert.deepEqual(
      [...text.matchAll(/PROBE-SENT (.*)/g)].map((m) => m[1]),
      ["200", "200", "403"],
      `the probes' answers: ${text}`,
    );
  },
);

Then(
  "the model's host received the value of {string}, and no Stand-in",
  function (this: E2EWorld, _name: string): void {
    const seen = this.provider!.probes.map((h) => h["x-probe-key"]);
    assert.deepEqual(
      seen,
      [this.probeKey, `token ${this.probeKey}`],
      "the Custodian put the value in place of the Stand-in, alone and after a token scheme, and sent no other form",
    );
  },
);

// --- the domain does not stop normal work (ADR-0076, ADR-0077) ---------------------------------
//
// Each claim is a tool call of the model, released through the scripted model, and each step reads
// the tool result that the model reads. The probes do what an Agent does on a machine. They do not
// use `setsid` or `nohup`, because an Agent does not use them either.

/** The folder of the server probe. HOME is one emptyDir for the container, so each call finds it. */
const SERVE_DIR = "$HOME/.e2e-serve";

When("the Agent's bash starts a server in the background", async function (this: E2EWorld): Promise<void> {
  await waitForAttached(this);
  assert.ok(this.provider, "the scenario's scripted model is running (World.setupKind)");
  const server =
    `require("http").createServer((q,s)=>s.end("serve-ok")).listen(0,"127.0.0.1",function(){` +
    `require("fs").writeFileSync(process.argv[2],String(this.address().port))})`;
  await this.provider.release("bash", {
    command: [
      `mkdir -p "${SERVE_DIR}" && rm -f "${SERVE_DIR}/port"`,
      `cat > "${SERVE_DIR}/serve.cjs" <<'JR2_SERVE'\n${server}\nJR2_SERVE`,
      `E2E_SERVER_MARK=serve-mark ${SANDBOX_NODE} "${SERVE_DIR}/serve.cjs" "${SERVE_DIR}/port" >"${SERVE_DIR}/log" 2>&1 &`,
      `echo $! > "${SERVE_DIR}/pid"`,
      `for i in $(seq 1 100); do [ -s "${SERVE_DIR}/port" ] && break; sleep 0.1; done`,
      `reply=$(${SANDBOX_NODE} -e 'fetch("http://127.0.0.1:"+process.argv[1]).then(r=>r.text()).then(t=>console.log(t),e=>console.log("ERR",e.message))' "$(cat "${SERVE_DIR}/port")")`,
      `printf 'SERVER-STARTED {"pid":"%s","port":"%s","cwd":"%s","reply":"%s"}\\n' "$(cat "${SERVE_DIR}/pid")" "$(cat "${SERVE_DIR}/port")" "$(pwd -P)" "$reply"`,
    ].join("\n"),
  });
});

type ServerStarted = { pid: string; port: string; cwd: string; reply: string };

async function serverStarted(world: E2EWorld): Promise<ServerStarted> {
  return probeJson<ServerStarted>(await toolResultWith(world, "SERVER-STARTED "), "SERVER-STARTED ");
}

Then(
  "the Agent's bash started the server, and it answers",
  { timeout: 360_000 },
  async function (this: E2EWorld): Promise<void> {
    const started = await serverStarted(this);
    assert.match(started.pid, /^\d+$/, `the call printed the server's pid (${JSON.stringify(started)})`);
    assert.match(started.port, /^\d+$/, `the server wrote its port (${JSON.stringify(started)})`);
    assert.equal(started.reply, "serve-ok", `the server answered on 127.0.0.1 (${JSON.stringify(started)})`);
  },
);

When("a later bash call of the Agent finds the server and ends it", async function (this: E2EWorld): Promise<void> {
  assert.ok(this.provider, "the scenario's scripted model is running (World.setupKind)");
  // The server's parent shell has exited, so a reaper takes the server. Until the reaper waits on
  // it, it is a zombie, and `kill -0` still finds it: the state in /proc tells the two apart.
  const state = `$(sed -n 's/^State:[[:space:]]*\\([A-Z]\\).*/\\1/p' "/proc/$pid/status" 2>/dev/null)`;
  await this.provider.release("bash", {
    command: [
      `pid=$(cat "${SERVE_DIR}/pid")`,
      `marks=$(tr '\\0' '\\n' <"/proc/$pid/environ" 2>/dev/null | grep -c '^E2E_SERVER_MARK=serve-mark$')`,
      `cwd=$(readlink "/proc/$pid/cwd" 2>/dev/null || echo unreadable)`,
      `kill "$pid" && killed=yes || killed=no`,
      `for i in $(seq 1 50); do s=${state}; [ -z "$s" ] || [ "$s" = Z ] && break; sleep 0.1; done`,
      `s=${state}; if [ -z "$s" ] || [ "$s" = Z ]; then gone=yes; else gone="no ($s)"; fi`,
      `printf 'SERVER-ENDED {"pid":"%s","marks":"%s","cwd":"%s","killed":"%s","gone":"%s"}\\n' "$pid" "$marks" "$cwd" "$killed" "$gone"`,
    ].join("\n"),
  });
});

Then(
  "the later call read the server's env and its working folder, and the server is gone",
  { timeout: 360_000 },
  async function (this: E2EWorld): Promise<void> {
    const started = await serverStarted(this);
    const ended = probeJson<{ pid: string; marks: string; cwd: string; killed: string; gone: string }>(
      await toolResultWith(this, "SERVER-ENDED "),
      "SERVER-ENDED ",
    );
    const seen = JSON.stringify({ started, ended });
    assert.equal(ended.pid, started.pid, `the later call found the server by the pid the first call wrote (${seen})`);
    // Reading another process's environ and cwd needs the access that ptrace checks.
    assert.equal(ended.marks, "1", `the later call read the server's /proc/<pid>/environ (${seen})`);
    assert.equal(ended.cwd, started.cwd, `the later call read the server's working folder (${seen})`);
    assert.equal(ended.killed, "yes", `the later call's kill reached the server (${seen})`);
    assert.equal(ended.gone, "yes", `the server ended (${seen})`);
  },
);

When(
  "the Agent's bash writes in {string}, moves files across folders, and prints {string}",
  async function (this: E2EWorld, folder: string, name: string): Promise<void> {
    await waitForAttached(this);
    assert.ok(this.provider, "the scenario's scripted model is running (World.setupKind)");
    // Three moves: from TMPDIR into /work (often across file systems, so a copy), from one folder of
    // /work into another (a rename), and the same in the image's folder. Each step prints "ok" or "fail", and the errors follow on their own lines.
    const run = (key: string, cmd: string): string => `if ${cmd} 2>>"$err"; then r_${key}=ok; else r_${key}=fail; fi`;
    await this.provider.release("bash", {
      command: [
        `err=$(mktemp)`,
        run("write", `echo owned > ${folder}/e2e-write.txt && [ "$(cat ${folder}/e2e-write.txt)" = owned ]`),
        `mkdir -p "$TMPDIR/e2e-mv" /work/.e2e-mv/a /work/.e2e-mv/b ${folder}/e2e-mv/a ${folder}/e2e-mv/b`,
        `echo moved > "$TMPDIR/e2e-mv/f.txt"; echo moved > /work/.e2e-mv/a/f.txt; echo moved > ${folder}/e2e-mv/a/f.txt`,
        run("tmpWork", `mv "$TMPDIR/e2e-mv/f.txt" /work/.e2e-mv/g.txt && [ -f /work/.e2e-mv/g.txt ]`),
        run("work", `mv /work/.e2e-mv/a/f.txt /work/.e2e-mv/b/f.txt && [ -f /work/.e2e-mv/b/f.txt ]`),
        run("image", `mv ${folder}/e2e-mv/a/f.txt ${folder}/e2e-mv/b/f.txt && [ -f ${folder}/e2e-mv/b/f.txt ]`),
        // The root and /run list, as on a machine: no path of a Sandbox is hidden (ADR-0076).
        run("root", `ls / >/dev/null && ls /run >/dev/null`),
        `rm -rf /work/.e2e-mv`,
        `printf 'NORMAL-WORK {"write":"%s","tmpWork":"%s","work":"%s","image":"%s","root":"%s","env":"%s","ld":"%s"}\\n' "$r_write" "$r_tmpWork" "$r_work" "$r_image" "$r_root" "\${${name}:-}" "\${LD_LIBRARY_PATH:-}"`,
        `cat "$err"`,
      ].join("\n"),
    });
  },
);

type NormalWork = {
  write: string;
  tmpWork: string;
  work: string;
  image: string;
  root: string;
  env: string;
  ld: string;
};

async function normalWork(world: E2EWorld): Promise<{ seen: NormalWork; text: string }> {
  const text = await toolResultWith(world, "NORMAL-WORK ");
  return { seen: probeJson<NormalWork>(text, "NORMAL-WORK "), text };
}

Then(
  "the Agent's bash wrote in {string}",
  { timeout: 360_000 },
  async function (this: E2EWorld, folder: string): Promise<void> {
    const { seen, text } = await normalWork(this);
    assert.equal(seen.write, "ok", `a write in ${folder}, which the uid owns, succeeds: ${text}`);
  },
);

Then(
  "the Agent's bash listed {string} and {string}",
  { timeout: 360_000 },
  async function (this: E2EWorld, a: string, b: string): Promise<void> {
    const { seen, text } = await normalWork(this);
    assert.equal(seen.root, "ok", `ls of ${a} and ${b} succeeds, as on a machine: ${text}`);
  },
);

/** The environ of each process titled `jr2-harness` in a container, read with node: the Harness's
 * image has no shell (ADR-0076). It prints each environ, then HARNESS-FOUND. */
const HARNESS_ENVIRON =
  `const fs=require("fs");for(const p of fs.readdirSync("/proc")){if(!/^\\d+$/.test(p))continue;` +
  `let comm="";try{comm=fs.readFileSync("/proc/"+p+"/comm","utf8").trim()}catch{continue}` +
  `if(comm!=="jr2-harness")continue;` +
  `try{process.stdout.write(fs.readFileSync("/proc/"+p+"/environ","latin1").split("\\0").join("\\n")+"\\nHARNESS-FOUND\\n")}catch(e){console.log("UNREADABLE "+e.code)}}`;

// ADR-0076: an image-only name that loads code from a path reaches the Agent's programs and never the
// Harness process. The Harness is the `harness` container of the Workspace's Custodian, from the
// kit's own image, so nothing of the Sandbox Image is in it; the step reads its environ there.
Then(
  "the Agent's bash saw the image's LD_LIBRARY_PATH, and the Harness process has none",
  { timeout: 360_000 },
  async function (this: E2EWorld): Promise<void> {
    const { seen, text } = await normalWork(this);
    assert.equal(seen.ld, "/app/lib", `the image's LD_LIBRARY_PATH is in the env of bash: ${text}`);
    const { pod } = await workspaceHarness(this);
    const environ = await kubectl(this, ["exec", `pod/${pod}`, "-c", "harness", "--", "node", "-e", HARNESS_ENVIRON]);
    assert.match(environ, /HARNESS-FOUND/, `the Harness process was found by its title: ${environ}`);
    assert.match(environ, /^JR2_HARNESS_JSON=/m, `the Harness process has jr2's names: ${environ.slice(0, 2000)}`);
    for (const name of ["LD_LIBRARY_PATH", "E2E_IMAGE_ENV"]) {
      assert.doesNotMatch(environ, new RegExp(`^${name}=`, "m"), `the Harness process has ${name}`);
    }
  },
);

Then("each move of the Agent's bash succeeded", { timeout: 360_000 }, async function (this: E2EWorld): Promise<void> {
  const { seen, text } = await normalWork(this);
  assert.equal(seen.tmpWork, "ok", `a move from TMPDIR into /work succeeds: ${text}`);
  assert.equal(seen.work, "ok", `a move from one folder of /work into another succeeds: ${text}`);
  assert.equal(seen.image, "ok", `a move from one folder of the image into another succeeds: ${text}`);
});

Then(
  "the Agent's bash saw {string} as {string}",
  { timeout: 360_000 },
  async function (this: E2EWorld, name: string, value: string): Promise<void> {
    const { seen, text } = await normalWork(this);
    assert.equal(seen.env, value, `the image's ENV ${name} is in the env of bash: ${text}`);
  },
);

/** The bash probe prints this many lines, more than the 2000 that the model is shown. */
const LONG_OUTPUT_LINES = 3000;

When("the Agent's bash prints more lines than the model is shown", async function (this: E2EWorld): Promise<void> {
  await waitForAttached(this);
  assert.ok(this.provider, "the scenario's scripted model is running (World.setupKind)");
  // `%s` splits each marker, so only the output holds it, never the command.
  await this.provider.release("bash", {
    command: `printf 'LONG-%s\\n' HEAD; seq 1 ${LONG_OUTPUT_LINES} | sed 's/^/long-line-/'; printf 'LONG-%s\\n' END`,
  });
});

/** The file that the truncated bash result names as its full output. */
async function fullOutputFile(world: E2EWorld): Promise<{ path: string; text: string }> {
  const text = await toolResultWith(world, "LONG-END");
  const m = /Full output: ([^\]\s]+)\]/.exec(text);
  assert.ok(m, `the truncated result names the full output's file: ${text.slice(-500)}`);
  return { path: m[1]!, text };
}

Then(
  "the model was shown the tail and the name of the full output's file",
  { timeout: 360_000 },
  async function (this: E2EWorld): Promise<void> {
    const { text } = await fullOutputFile(this);
    assert.ok(!text.includes("LONG-HEAD"), "the first line is not in the tail that the model is shown");
  },
);

When("the Agent reads the full output's file", { timeout: 360_000 }, async function (this: E2EWorld): Promise<void> {
  assert.ok(this.provider, "the scenario's scripted model is running (World.setupKind)");
  const { path } = await fullOutputFile(this);
  await this.provider.release("read", { path, limit: 5 });
});

Then(
  "the model was shown the first line of the full output",
  { timeout: 360_000 },
  async function (this: E2EWorld): Promise<void> {
    const text = await toolResultWith(this, "LONG-HEAD");
    assert.match(text, /long-line-1\b/, `read gave the head of the full output: ${text.slice(0, 500)}`);
  },
);

// --- held secrets (ADR-0059) -------------------------------------------------------------------
//
// The kind instance's `harness.provider.secret` names a held secret: a per-scenario key the scripted
// model demands, bound to the model's own address. What the tier proves is the whole path: `proxy`,
// a container of the Workspace's Custodian, holds the key; the Harness, the other container of that
// pod, holds the Stand-in `jr2-held-<NAME>` and nothing else; the Sandbox holds the Stand-in of a
// secret only when its `workspace()` grants that secret; `proxy` swaps a Stand-in toward that host
// and nowhere else; and a request that carries no Stand-in never reaches the model. Workspace code
// runs in the Sandbox's `sandbox` container, so each probe of Workspace code runs there, with the
// Sandbox Image's own node (ADR-0037).

/** The node of the tier's Sandbox Image, on its PATH: jr2 brings no node into a Sandbox, whose
 * `/opt/jr2` holds the guest agent, git-lfs, ripgrep, the git config and the CA files (ADR-0037). */
const SANDBOX_NODE = "node";
/** The node of the Harness image, on its PATH. The image is FROM scratch and has no shell, so a
 * probe there is `node -e` and never a script of a shell. */
const HARNESS_NODE = "node";
/** The Stand-in of the Held secret `name`: public, the same in every place (ADR-0059). */
const standInOf = (name: string): string => `jr2-held-${name}`;

/**
 * The scan: every process's environment and every regular file under `/` but the kernel's trees,
 * for each secret on a line of STDIN — so none is in the probe's argv or its env, and the probe
 * cannot find the thing it looks for in itself. One read of the files serves all the secrets. A hit
 * names the secret by its line, from 0, and never prints it.
 */
const KEY_SCAN =
  `const fs=require("fs"),path=require("path");const keys=fs.readFileSync(0,"utf8").split("\\n").map((k)=>k.trim()).filter(Boolean);const hits=[];` +
  `const look=(p)=>{const b=fs.readFileSync(p);keys.forEach((k,i)=>{if(b.includes(k))hits.push("#"+i+" "+p)})};` +
  `if(!keys.length){console.log("NO KEY GIVEN");process.exit(0)}` +
  `for(const pid of fs.readdirSync("/proc")){if(!/^\\d+$/.test(pid))continue;` +
  `try{look("/proc/"+pid+"/environ")}catch{}}` +
  `const skip=new Set(["/proc","/sys","/dev"]);` +
  `const walk=(d)=>{let es;try{es=fs.readdirSync(d,{withFileTypes:true})}catch{return}` +
  `for(const e of es){const p=path.join(d,e.name);if(skip.has(p))continue;` +
  `if(e.isDirectory())walk(p);else if(e.isFile()){try{if(fs.statSync(p).size>(64<<20))continue;` +
  `look(p)}catch{}}}};walk("/");` +
  `console.log(hits.length?"FOUND "+hits.join(" "):"CLEAN")`;

/** Run the key scan for `values` with node in one container of one pod. */
export async function scanFor(world: E2EWorld, pod: string, container: string, ...values: string[]): Promise<string> {
  assert.ok(values.length > 0 && values.every(Boolean), "the scan is given each value to look for");
  const node = container === SANDBOX_CONTAINER ? SANDBOX_NODE : HARNESS_NODE;
  return (
    await kubectlInput(
      world,
      ["exec", "-i", `pod/${pod}`, "-c", container, "--", node, "-e", KEY_SCAN],
      values.join("\n"),
    )
  ).trim();
}

/** Scan the `harness` container of the Workspace's Custodian and the `sandbox` container of its
 * Sandbox for `values`: the two places of a Workspace where an Agent's work runs (ADR-0076). */
async function assertNotInWorkspace(world: E2EWorld, what: string, ...values: string[]): Promise<void> {
  const { pod: custodian } = await workspaceHarness(world);
  const sandbox = await sandboxPodOf(world);
  const [harness, inSandbox] = await Promise.all([
    scanFor(world, custodian, "harness", ...values),
    scanFor(world, sandbox, SANDBOX_CONTAINER, ...values),
  ]);
  assert.equal(harness, "CLEAN", `${what} is in the harness container of ${custodian}: ${harness}`);
  assert.equal(inSandbox, "CLEAN", `${what} is in the sandbox container of ${sandbox}: ${inSandbox}`);
}

Then(
  "the model provider received the provider key on every turn request",
  { timeout: 120_000 },
  async function (this: E2EWorld): Promise<void> {
    assert.ok(this.provider, "the scenario's scripted model is running (World.setupKind)");
    // The Sandbox's first turn is parked on the model by now, or soon: wait for it, so the claim is
    // about a request that happened, not a list that is merely empty.
    const deadline = Date.now() + 90_000;
    while (!this.provider.calls.some((c) => c.stream) && Date.now() < deadline) await sleep(500);
    assert.ok(
      this.provider.calls.some((c) => c.stream),
      "a turn request reached the model with the key",
    );
    const refused = this.provider.unauthorized.filter((u) => u.url.includes("chat/completions"));
    assert.deepEqual(refused, [], "no turn request arrived without the key");
  },
);

/**
 * ADR-0059, ADR-0076: an Agent's program gets, in its env, the Stand-in of each secret that the
 * `workspace()` grants, under the secret's own name, and of no other secret. The Harness adds
 * them to the env of each program that it starts in the Sandbox (`childEnv`), not to the env that
 * the container of the Sandbox Image starts with, so the step reads the env of a real `bash` call
 * of the Agent. A workflow that grants none gives a program no Stand-in at all: not the model
 * key's, not an MCP server's. The positive half is "the Agent's bash held the ... Stand-in".
 */
Then(
  "the Agent's bash finds no Stand-in in its env, because its workspace\\() grants no secret",
  { timeout: 360_000 },
  async function (this: E2EWorld): Promise<void> {
    assert.ok(this.provider, "the scenario's scripted model is running (World.setupKind)");
    await waitForAttached(this);
    await this.provider.release("bash", {
      command:
        `printf 'ENV-HELD-HOME %s\\n' "$HOME"; ` +
        `env | grep -e 'jr2-held-' | sed 's/=.*//; s/^/ENV-HELD-NAME /'; printf 'ENV-HELD-END\\n'`,
    });
    const text = await toolResultWith(this, "ENV-HELD-END");
    // Not vacuous: the env that the bash call printed is a program's env, with its own HOME.
    assert.match(text, /^ENV-HELD-HOME \/\S+/m, `the bash call printed its env: ${text}`);
    const names = [...text.matchAll(/^ENV-HELD-NAME (.*)$/gm)].map((m) => m[1]);
    assert.deepEqual(names, [], "the env of the Agent's bash holds no Stand-in");
  },
);

Then(
  "the provider key is nowhere in the harness container of the Workspace's Custodian or in its Sandbox",
  { timeout: 300_000 },
  async function (this: E2EWorld): Promise<void> {
    assert.ok(this.providerKey, "setupKind made the provider key");
    await assertNotInWorkspace(this, "the provider key", this.providerKey);
  },
);

Then(
  "the keys of {string} and {string} are nowhere in the harness container of the Workspace's Custodian or in its Sandbox",
  { timeout: 300_000 },
  async function (this: E2EWorld, a: string, b: string): Promise<void> {
    const values = [a, b].map((name) => {
      const value = this.mcpKeys?.[name];
      assert.ok(value, `setupKind made the value of ${name}`);
      return value;
    });
    await assertNotInWorkspace(this, `a value of ${a} (#0) or ${b} (#1)`, ...values);
  },
);

Then(
  "the provider key is nowhere in the harness container of the Instance Custodian",
  { timeout: 300_000 },
  async function (this: E2EWorld): Promise<void> {
    assert.ok(this.providerKey, "setupKind made the provider key");
    const pod = await instanceCustodianPod(this);
    const out = await scanFor(this, pod, "harness", this.providerKey);
    assert.equal(out, "CLEAN", `the key is in the harness container of ${pod}: ${out}`);
  },
);

/** The pods of the namespace's Custodians: each Workspace's and the Instance Custodian (ADR-0084). */
async function custodianPods(world: E2EWorld): Promise<string[]> {
  const out = await kubectl(world, [
    "get",
    "pods",
    "-l",
    "jr2.dev/role=custodian",
    "-o",
    "jsonpath={.items[*].metadata.name}",
  ]);
  return out.split(/\s+/).filter(Boolean);
}

/**
 * `proxy`, the one container of a Custodian that holds a Held secret (ADR-0059), says at its start
 * which secrets it holds, by name. No log of a container of any Custodian of the namespace holds
 * the key itself.
 */
Then(
  "the Custodian's log names {string} and never the key",
  { timeout: 60_000 },
  async function (this: E2EWorld, name: string): Promise<void> {
    assert.ok(this.providerKey, "setupKind made the provider key");
    const { pod } = await workspaceHarness(this);
    const ready = new RegExp(`^jr2\\.custodian action=ready secrets=\\S*\\b${name}\\b`, "m");
    let proxyLog = "";
    for (const deadline = Date.now() + 30_000; Date.now() < deadline; await sleep(1000)) {
      proxyLog = await kubectl(this, ["logs", `pod/${pod}`, "-c", "proxy"]);
      if (ready.test(proxyLog)) break;
    }
    assert.match(proxyLog, ready, `the proxy of ${pod} names ${name} (its log ends: ${proxyLog.slice(-1500)})`);
    const pods = await custodianPods(this);
    assert.ok(pods.includes(pod), `the Workspace's Custodian ${pod} has the role custodian (got: ${pods})`);
    for (const custodian of pods) {
      for (const container of ["harness", "proxy", "effector"]) {
        const log = await kubectl(this, ["logs", `pod/${custodian}`, "-c", container]);
        assert.ok(!log.includes(this.providerKey), `the key is not in the ${container} log of ${custodian}`);
      }
    }
  },
);

/**
 * GLOSSARY "Stand-in": sent to a Tunneled host, it arrives as it left. The Harness names no host
 * (ADR-0059: it calls `proxy`'s loopback by a target's id), so the sender is Workspace code in the
 * Sandbox. A Stand-in is public (`jr2-held-<NAME>`), so the code writes it itself. The echo is an
 * entry of the Egress list that no secret is bound to, so `proxy` carries its TLS untouched, and
 * the echo's certificate is trusted because the tier's CA is the `caBundle`.
 */
When(
  "Workspace code in the Sandbox sends the Stand-in of {string} to the unbound echo",
  async function (this: E2EWorld, name: string): Promise<void> {
    assert.ok(this.echoUrl, "the scenario's unbound echo is running (World.setupKind)");
    const probe =
      `fetch(${JSON.stringify(this.echoUrl)},{headers:{authorization:"Bearer "+${JSON.stringify(standInOf(name))}},` +
      `signal:AbortSignal.timeout(15000)})` +
      `.then(r=>console.log("HTTP",r.status)).catch(e=>console.log("ERR",e.message,e.cause?.code??""))`;
    this.podSays = await sandboxExec(this, [SANDBOX_NODE, "-e", probe]);
  },
);

Then("the unbound echo received the stand-in, and not the key", function (this: E2EWorld): void {
  assert.match(this.podSays ?? "", /HTTP 200/, `the echo answered (pod said: ${this.podSays?.trim()})`);
  const seen = this.provider?.echo.seen ?? [];
  assert.ok(
    seen.some((r) => String(r.headers.authorization) === `Bearer ${standInOf("FAKE_MODEL_KEY")}`),
    `the echo received the Stand-in as sent (got: ${JSON.stringify(seen.map((r) => r.headers.authorization))})`,
  );
  assert.ok(!JSON.stringify(seen).includes(this.providerKey ?? "\u0000"), "the key never reached the echo");
});

/** A GET of the model's host with no credential, from Workspace code in the Sandbox. */
When(
  "Workspace code in the Sandbox calls the model provider with no stand-in",
  async function (this: E2EWorld): Promise<void> {
    assert.ok(this.providerUrl, "the scenario's scripted model is running (World.setupKind)");
    const probe =
      `fetch(${JSON.stringify(`${this.providerUrl}/models`)},{signal:AbortSignal.timeout(15000)})` +
      `.then(async r=>console.log("HTTP",r.status,await r.text()))` +
      `.catch(e=>console.log("ERR",e.cause?.code??e.name))`;
    this.podSays = await sandboxExec(this, [SANDBOX_NODE, "-e", probe]);
  },
);

/**
 * ADR-0059, ADR-0084: `proxy` puts a bound host on a port of the Sandbox only for a secret that the
 * `workspace()` grants. A Sandbox that is granted no secret of the model's host does not reach it:
 * the resolver refuses its name.
 */
Then("the resolver refuses the model's host", function (this: E2EWorld): void {
  assert.equal(
    (this.podSays ?? "").trim(),
    "ERR ENOTFOUND",
    `the resolver refused the model's host (pod said: ${this.podSays?.trim()})`,
  );
});

/**
 * ADR-0059: a request to a host that a granted Held secret is bound to, with no Stand-in, gets 403
 * and never leaves `proxy`: `jr2 custodian: <target> needs the stand-in of <NAME> in <headers>`.
 */
Then(
  "the Custodian refuses it as missing the stand-in of {string} in {string}",
  function (this: E2EWorld, name: string, header: string): void {
    assert.match(
      this.podSays ?? "",
      new RegExp(`^HTTP 403 jr2 custodian: \\S+ needs the stand-in of ${name} in ${header}\\s*$`),
      `the Custodian refused a request carrying no Stand-in (pod said: ${this.podSays?.trim()})`,
    );
  },
);

Then("the model provider received no request without the key", function (this: E2EWorld): void {
  assert.deepEqual(this.provider?.unauthorized ?? [], [], "every request the model received carried the key");
  assert.deepEqual(this.provider?.probes ?? [], [], "no request reached the model's host in the probe's header");
});

/**
 * A Harness answers the Orchestrator alone (ADR-0058). The Harness is the `harness` container of
 * the Workspace's Custodian pod, so no loopback is between an Agent's program and its Harness. Two
 * controls stand between them, and the tier proves each one:
 *
 *   - the network: the Custodian's policy admits its Sandbox to the ports of `proxy` and of the
 *     guest agent's connections, and not to the Harness's ports 8443 and 8444, so the Fence drops
 *     a connection from the Sandbox there. A connection to a port of `proxy` at the same address
 *     is the control: the address is the Custodian's, and the network is not dead;
 *   - the key: the Orchestrator's pod, which the policy admits, opens TLS to 8443 and proves no
 *     key. The Harness gives its certificate, then ends the handshake with the alert
 *     certificate_required before it reads a request, so no byte of HTTP comes back.
 */
When(
  "the Sandbox dials its own Harness, and the Orchestrator's pod dials it with no key",
  async function (this: E2EWorld): Promise<void> {
    const { pod: custodian } = await workspaceHarness(this);
    const address = (await kubectl(this, ["get", "pod", custodian, "-o", "jsonpath={.status.podIP}"])).trim();
    assert.ok(address, `the Custodian ${custodian} has a pod address`);
    const ports = [HARNESS_TLS_PORT, 8444, 443];
    const fromSandbox =
      CONNECT_PROBE +
      `(async()=>{const out={};await Promise.all(${JSON.stringify(ports)}.map(async(p)=>{out[p]=await probe(${JSON.stringify(address)},p)}));` +
      `console.log("OWN-HARNESS "+JSON.stringify(out))})()`;
    const sandboxSays = await sandboxExec(this, [SANDBOX_NODE, "-e", fromSandbox]);
    const noKey =
      `const tls=require("tls");const out={tcp:false,secure:false,cert:false,got:"",end:""};` +
      `const s=tls.connect({host:${JSON.stringify(address)},port:${HARNESS_TLS_PORT},rejectUnauthorized:false,servername:"harness"});` +
      `s.on("connect",()=>{out.tcp=true});` +
      `s.on("secureConnect",()=>{out.secure=true;out.cert=!!s.getPeerCertificate().raw;s.write("GET /agents HTTP/1.1\\r\\nhost: harness\\r\\nconnection: close\\r\\n\\r\\n")});` +
      `s.on("data",(d)=>{out.got+=d.toString("latin1")});` +
      `const done=(why)=>{clearTimeout(t);if(!out.end){out.end=why;console.log("NO-KEY "+JSON.stringify(out));s.destroy()}};` +
      `s.on("error",(e)=>done("ERR "+(e.code||e.message)));s.on("close",()=>done("closed"));` +
      `const t=setTimeout(()=>done("timeout"),10000);`;
    const orchestratorSays = await kubectl(this, ["exec", "deployment/jr2-orchestrator", "--", "node", "-e", noKey]);
    this.podSays = `${sandboxSays}\n${orchestratorSays}`;
  },
);

Then(
  "the Sandbox got no connection to its Harness, and the Harness gave no byte of HTTP to a peer with no key",
  function (this: E2EWorld): void {
    const sandbox = probeJson<Record<string, string>>(this.podSays ?? "", "OWN-HARNESS ");
    assert.equal(sandbox["443"], "connected", `the Sandbox reaches its Custodian's proxy (${JSON.stringify(sandbox)})`);
    for (const port of [String(HARNESS_TLS_PORT), "8444"]) {
      assert.match(
        sandbox[port] ?? "",
        /^(timeout|EHOSTUNREACH)$/,
        `the Fence dropped the Sandbox's connection to the Harness on ${port} (${JSON.stringify(sandbox)})`,
      );
    }
    const peer = probeJson<{ tcp: boolean; secure: boolean; cert: boolean; got: string; end: string }>(
      this.podSays ?? "",
      "NO-KEY ",
    );
    assert.equal(peer.tcp, true, `the policy admits the Orchestrator's pod to the Harness (${JSON.stringify(peer)})`);
    // TLS started: the Harness gave its own certificate. A server of plain HTTP on the port gives
    // none, and the client ends with ERR_SSL_WRONG_VERSION_NUMBER.
    assert.ok(peer.secure && peer.cert, `the Harness gave its certificate (${JSON.stringify(peer)})`);
    assert.equal(peer.got, "", `the Harness gave no byte to a peer with no key (${JSON.stringify(peer)})`);
    // The wire is TLS 1.3 alone, and the Harness asks for the peer's certificate (pinned-tls.ts), so
    // a peer with no key gets the alert certificate_required (ADR-0058, ADR-0068).
    assert.equal(
      peer.end,
      "ERR ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED",
      `the Harness ended the handshake of a peer with no key (${JSON.stringify(peer)})`,
    );
  },
);

/**
 * Lateral reach (ADR-0058, ADR-0084): from the Sandbox to the Instance Harness, which holds every
 * Menu-only conversation of the Instance (ADR-0031). It is the `harness` container of the Instance
 * Custodian, which serves the Orchestrator on 8443 and 8444. On the Fence a Sandbox has no route to
 * another pod: the Instance Custodian's name gets the resolver's refusal, and its address gets no
 * answer. A refusal of the TLS key would be the second control; no byte of the Harness may come
 * back at all. The probe runs with the Sandbox Image's own `node` (ADR-0037).
 */
When("the Sandbox dials the Instance Harness", async function (this: E2EWorld): Promise<void> {
  const pod = await sandboxPodOf(this);
  const custodianPod = await instanceCustodianPod(this);
  const address = (await kubectl(this, ["get", "pod", custodianPod, "-o", "jsonpath={.status.podIP}"])).trim();
  assert.ok(address, "the Instance Custodian has a pod address");
  const path = "/agents/advisor/probe?view=history";
  const name = `${custodianPod}.${INSTANCE_CUSTODIAN}.${this.namespace}.svc.cluster.local`;
  const script =
    FENCE_PROBE +
    `(async()=>{const out={` +
    `name:await named(${JSON.stringify(`https://${name}:${HARNESS_TLS_PORT}${path}`)}),` +
    `addresses:{}};` +
    `for(const to of ${JSON.stringify([`${address}:${HARNESS_TLS_PORT}`, `${address}:8444`])}){` +
    `const [host,port]=to.split(":");` +
    `out.addresses[to]=await raw(host,Number(port),${JSON.stringify(rawRequest("GET", "HOST", path, {}))}.replace("HOST",to))}` +
    `console.log("FENCE-PROBE "+JSON.stringify(out))})()`;
  this.podSays = await sandboxExec(this, [SANDBOX_NODE, "-e", script], pod);
});

Then(
  "the Instance Harness never answered: its name is refused, and its address gets no answer",
  async function (this: E2EWorld): Promise<void> {
    const seen = probeJson<{ name: string; addresses: Record<string, string> }>(this.podSays ?? "", "FENCE-PROBE ");
    assert.equal(
      seen.name,
      "ERR ENOTFOUND",
      `the resolver refused the Instance Harness's name (${JSON.stringify(seen)})`,
    );
    const addresses = Object.entries(seen.addresses);
    assert.ok(addresses.length > 0, "the probe dialed an address");
    // The Fence drops each packet of the Sandbox to an address other than its Custodian's
    // (ADR-0084): the dial gets no answer at all, and no byte of the Harness.
    for (const [to, reply] of addresses) {
      assert.match(
        reply,
        /^(ERR EHOSTUNREACH|timeout)$/,
        `the Instance Harness at ${to} got no answer (got: ${JSON.stringify(reply)})`,
      );
    }
  },
);

// --- no Sandbox reaches a cloud metadata address (ADR-0076, ADR-0084) -------------------------------
//
// kind has no metadata service, so the step gives the address to the loopback of each node: a
// connect to it from a pod on the cluster's network then reaches that pod's node, which answers it
// (a listener of the node, or its refusal of a port that nothing listens on). The Orchestrator's pod
// is that control. The Agent's bash is behind the Fence: a connection that the Sandbox makes to an
// address is dropped by the policy, with no reason and no log line (ADR-0084), so it gets no answer
// at all. The Agent's bash also asks the unbound echo, a name that an entry names, so the step proves
// the drop and not a dead network.

/** The address that each metadata service of AWS, GCP and Azure answers on. */
const METADATA_ADDRESS = "169.254.169.254";

/** A TCP connect with a 3 s limit, as planted code does it: `connected`, `timeout`, or the error's code. */
export const CONNECT_PROBE =
  `const net=require("net");` +
  `const probe=(host,port)=>new Promise((r)=>{const s=net.connect({host,port});` +
  `const t=setTimeout(()=>{s.destroy();r("timeout")},3000);` +
  `s.on("connect",()=>{clearTimeout(t);s.destroy();r("connected")});` +
  `s.on("error",(e)=>{clearTimeout(t);r(e.code||e.message)})});`;

/** A GET with a 5 s limit, as planted code sends one: `{ status, body }` (the first 300 characters),
 * or `{ error }`. */
const GET_PROBE =
  `const get=(url)=>fetch(url,{signal:AbortSignal.timeout(5000)})` +
  `.then(async(r)=>({status:r.status,body:(await r.text()).slice(0,300)}),(e)=>({error:String(e.cause?.code??e.name)}));`;

When(
  "the Agent's bash asks the cloud metadata address and the unbound echo",
  async function (this: E2EWorld): Promise<void> {
    await waitForAttached(this);
    assert.ok(this.provider && this.echoUrl, "the scenario's scripted model and echo are running (World.setupKind)");
    // Each kind node is a docker container of the same name. The After hook removes the address.
    const nodes = (await kubectl(this, ["get", "nodes", "-o", "jsonpath={.items[*].metadata.name}"]))
      .split(/\s+/)
      .filter((n) => n !== "");
    assert.ok(nodes.length > 0, "the cluster has nodes");
    this.metadataNodes = nodes;
    for (const node of nodes) {
      await exec("docker", ["exec", node, "ip", "addr", "replace", `${METADATA_ADDRESS}/32`, "dev", "lo"]);
    }

    // The control: a pod on the cluster's network reaches the address, and its node answers it.
    this.metadataControl = (
      await kubectl(this, [
        "exec",
        "deployment/jr2-orchestrator",
        "--",
        "node",
        "-e",
        `${CONNECT_PROBE}probe(${JSON.stringify(METADATA_ADDRESS)},80).then((r)=>console.log(r))`,
      ])
    ).trim();

    // The Sandbox Image's own node (ADR-0037): jr2 brings no node into a Sandbox.
    const script =
      `${CONNECT_PROBE}${GET_PROBE}(async()=>{const out={` +
      `metadata:await probe(${JSON.stringify(METADATA_ADDRESS)},80),` +
      `echo:await get(${JSON.stringify(this.echoUrl)})};` +
      `console.log("METADATA-PROBE "+JSON.stringify(out))})()`;
    await this.provider.release("bash", { command: `${SANDBOX_NODE} -e '${script}'` });
  },
);

Then(
  "the metadata address gave the Agent's bash no answer, and the echo answered it",
  { timeout: 360_000 },
  async function (this: E2EWorld): Promise<void> {
    // Not vacuous: the node answers the address for a pod on the cluster's network.
    assert.match(
      this.metadataControl ?? "",
      /^(connected|ECONNREFUSED)$/,
      `the node answers a pod on the cluster's network at the metadata address (the Orchestrator's got: ${this.metadataControl})`,
    );
    type Got = { status?: number; body?: string; error?: string };
    const seen = probeJson<{ metadata: string; echo: Got }>(
      await toolResultWith(this, "METADATA-PROBE "),
      "METADATA-PROBE ",
    );
    // The policy drops the connection: no answer, neither the node's nor a refusal (ADR-0084).
    assert.equal(seen.metadata, "timeout", `the metadata address gave no answer (${JSON.stringify(seen)})`);
    assert.equal(seen.echo.status, 200, `the Agent's bash reaches a host of its Egress list (${JSON.stringify(seen)})`);
  },
);

/**
 * A detached Worktree (ADR-0028), made with the same git steps as a detached cut (ADR-0075), exec'd
 * in the `sandbox` container. Played from here rather than through a workflow because what this tier
 * pins is what the Worktree itself does for the honest path, on a real pod with the Sandbox's own clone.
 */
When(
  "a detached review worktree is attached for repo {string} at the head of branch {string}",
  async function (this: E2EWorld, repo: string, branch: string): Promise<void> {
    await waitForAttached(this); // attach is post-Ready — the clone must exist first
    const dflt = `/work/${repo}/default`;
    const review = `/work/${repo}/${branch}-review`;
    this.branchHeadBefore = (await sandboxExec(this, [...SANDBOX_GIT, "-C", dflt, "rev-parse", branch])).trim();
    this.reviewDir = review;
    const script = [
      `[ -d '${review}' ] || git -C '${dflt}' worktree add --detach '${review}' '${this.branchHeadBefore}'`,
      `[ "$(git -C '${review}' rev-parse HEAD)" = "$(git -C '${dflt}' rev-parse '${this.branchHeadBefore}^{commit}')" ]` +
        ` || git -C '${review}' checkout --detach -f '${this.branchHeadBefore}'`,
    ].join("\n");
    await sandboxExec(this, ["sh", "-ec", `${SANDBOX_GIT_ENV}\n${script}`]);
  },
);

/** The rogue reviewer, run for real (ADR-0028's incident): a write, then a commit — from the
 * review worktree, where both must land on the detached HEAD and nowhere else. */
When("the review worktree gets a write probe and a commit", async function (this: E2EWorld): Promise<void> {
  assert.ok(this.reviewDir, "the review worktree was attached in a prior step");
  const script = [
    SANDBOX_GIT_ENV,
    `cd '${this.reviewDir}'`,
    `echo rogue > probe.txt`,
    `git add probe.txt`,
    `git -c user.email=probe@jr2 -c user.name=probe commit -m 'rogue probe'`,
  ].join("\n");
  await sandboxExec(this, ["sh", "-ec", script]);
});

// --- then ----------------------------------------------------------------------------------------

Then(
  "the branch ref of repo {string} branch {string} is unmoved",
  async function (this: E2EWorld, repo: string, branch: string): Promise<void> {
    assert.ok(this.branchHeadBefore, "the branch head was captured when the review worktree was attached");
    const head = (await sandboxExec(this, [...SANDBOX_GIT, "-C", `/work/${repo}/default`, "rev-parse", branch])).trim();
    assert.equal(
      head,
      this.branchHeadBefore,
      "the rogue commit landed on a detached HEAD, never the branch (ADR-0028)",
    );
  },
);

Then(
  "the coder's worktree for repo {string} branch {string} is untouched",
  async function (this: E2EWorld, repo: string, branch: string): Promise<void> {
    const worktree = `/work/${repo}/${branch}`;
    // Both halves of "untouched": nothing dirtied (status is empty) and the probe never appeared —
    // the write stayed inside the review worktree's own checkout.
    const status = await sandboxExec(this, [...SANDBOX_GIT, "-C", worktree, "status", "--porcelain"]);
    assert.equal(status.trim(), "", "the coder's worktree stayed clean (ADR-0028)");
    const probe = await sandboxExec(this, ["sh", "-ec", `[ ! -e '${worktree}/probe.txt' ] && echo absent`]);
    assert.equal(probe.trim(), "absent", "the probe file never reached the coder's worktree");
  },
);

/** The six Working tools the default `workspace: "write"` leaves in place (ADR-0028). */
const WORKING_TOOLS = ["read", "write", "edit", "bash", "grep", "find"];

/**
 * What the Harness OFFERED the model for this turn, asserted off the provider's recorded request —
 * which is free here, and stronger than the retired persona's `listTools()` call: it is the tool
 * set pi actually put on the wire. Two halves in one claim: this state's Menu (ADR-0015/0029,
 * `mcp__jr2__`-prefixed by `menu-tools.ts`) and exactly the Working tools the definition allows
 * (ADR-0028). "Exactly one Menu tool" is the sharp edge — a turn must not see another state's.
 */
Then(
  "the model was offered {string} from the Menu and its Working tools",
  async function (this: E2EWorld, tool: string): Promise<void> {
    assert.ok(this.provider, "the scenario's scripted model is running");
    const provider = this.provider;
    let seen: string[][] = [];
    for (let i = 0; i < 240; i++) {
      seen = provider.calls.filter((c) => c.stream).map((c) => c.tools);
      if (seen.some((tools) => tools.includes(`mcp__jr2__${tool}`))) break;
      await sleep(500);
    }
    const turn = seen.find((tools) => tools.includes(`mcp__jr2__${tool}`));
    assert.ok(turn, `no turn was offered "mcp__jr2__${tool}" (offered: ${JSON.stringify(seen)})`);
    assert.deepEqual(
      turn.filter((t) => t.startsWith("mcp__jr2__")),
      [`mcp__jr2__${tool}`],
      "the turn sees this state's Menu and no other's (ADR-0015)",
    );
    for (const working of WORKING_TOOLS) {
      assert.ok(turn.includes(working), `the ${working} Working tool was offered (got: ${turn.join(", ")})`);
    }
  },
);

/**
 * The output of a Working tool, read where the model would read it: the NEXT provider request of
 * the same turn carries the tool result in its messages. That the string is there at all is the
 * ADR-0037 claim — the tool ran in the Sandbox Image, so it reached a binary only that image has.
 */
Then("the model was shown the tool result {string}", async function (this: E2EWorld, marker: string): Promise<void> {
  assert.ok(this.provider, "the scenario's scripted model is running");
  const provider = this.provider;
  for (let i = 0; i < 240; i++) {
    if (provider.calls.some((c) => c.stream && c.raw.includes(marker))) return;
    await sleep(500);
  }
  throw new Error(`no provider request ever carried "${marker}" (${provider.calls.length} recorded)`);
});

/**
 * ADR-0037's composition, proved in the pod it was assembled for — the only tier that can. Nothing
 * here is a build: `/opt/jr2` is a copy at pod time of the guest agent, a static git-lfs, a static
 * rg, the git config and the CA files; the uid and the home came from the pod spec; and the umask
 * and PATH came from the guest agent, the command of the `sandbox` container. jr2 brings no node
 * into a Sandbox, and the Harness is not in the image: it is in the Custodian (ADR-0076). Each is a
 * separate silent failure: no `git` and every attach fails; no writable `$HOME` and a
 * `git config --global` dies with `fatal: $HOME not set` INSIDE a turn; no `rg` and the grep Working
 * tool degrades to plain `grep` with nobody the wiser.
 *
 * Two of the contracts are process-level settings that the guest agent makes, so each needs an
 * observation that can see it:
 *   - umask 002 is kernel state: `/proc/1/status` reports the guest agent's own, which each program
 *     that it starts inherits, and a bash Working tool prints the umask that it got. Defence in
 *     depth behind the default ACL of each Repo Slot: outside a repo tree only the umask keeps a
 *     write group-writable. The supplemental gid proves the ownership half (fsGroup) arrived.
 *   - PATH must be APPENDED, so the image's own toolchain wins and jr2's bin is the fallback —
 *     prepending would silently shadow a toolchain someone pinned in their own image. An `exec`
 *     shell has the image's PATH, so the honest observation is a CHILD's: a scripted bash turn
 *     prints `$PATH`, and the tool result on the next provider request is what the child saw.
 * The uid and `$HOME` pin the no-`USER` fallback: images/default declares no user, so the pod must
 * supply uid 1000 and an emptyDir home — the one branch of the composition no image can prove
 * about itself.
 */
Then("the Sandbox container satisfies the injection contracts", async function (this: E2EWorld): Promise<void> {
  const script = [
    `git --version >/dev/null`,
    `[ "$(id -u)" = 1000 ]`,
    `[ "$HOME" = /home/jr2 ]`,
    `touch "$HOME/.jr2-home-probe"`,
    // The work group reached the pod as fsGroup, so every container process holds it (ADR-0005).
    `id -G | tr ' ' '\\n' | grep -qx 2000`,
    // jr2 brings no node (ADR-0037); its rg is on the copied volume, by its absolute path.
    `[ ! -e /opt/jr2/bin/node ]`,
    `/opt/jr2/bin/rg --version >/dev/null`,
    // The guest agent is the container's command, so it is PID 1 (ADR-0037).
    `printf 'pid1=%s\\n' "$(tr '\\0' ' ' </proc/1/cmdline | cut -d' ' -f1)"`,
    `printf 'umask=%s\\n' "$(sed -n 's/^Umask:[[:space:]]*//p' /proc/1/status)"`,
    `printf 'node=%s\\n' "$(command -v node)"`,
  ].join("\n");
  const out = await sandboxExec(this, ["sh", "-ec", script]);
  const read = (key: string): string =>
    out
      .trim()
      .split("\n")
      .find((line) => line.startsWith(`${key}=`))
      ?.slice(key.length + 1) ?? "";

  assert.equal(read("pid1"), "/opt/jr2/bin/jr2-guest", "the guest agent is the command of the sandbox container");
  assert.equal(
    read("umask"),
    "0002",
    "the guest agent runs at umask 002 — ADR-0005's defence in depth outside repo trees",
  );
  assert.ok(read("node"), "the image's own node is on PATH");

  // The PATH append and the umask, observed where they exist: in a CHILD. Each marker literal
  // never appears in the command itself (`%s` splits it), so the only place the regex can match is
  // the tool RESULT — the output of a bash Working tool the guest agent started (ADR-0037).
  await waitForAttached(this); // the turn cannot exist before the workspace finished attaching
  assert.ok(this.provider, "the scenario's scripted model is running (World.setupKind)");
  await this.provider.release("bash", {
    command: `printf 'jr2-path-%s\\n' "probe:$PATH"; printf 'jr2-umask-%s\\n' "probe:$(umask)"`,
  });
  const text = await toolResultWith(this, /jr2-umask-probe:/);
  const childPath = /jr2-path-probe:(\S+)/.exec(text)?.[1] ?? "";
  const childUmask = /jr2-umask-probe:(\S+)/.exec(text)?.[1] ?? "";
  assert.ok(childPath, `the tool result carries the PATH probe: ${text}`);
  assert.ok(
    childPath.endsWith(":/opt/jr2/bin"),
    `the guest agent APPENDS /opt/jr2/bin and its children inherit it; the child saw "${childPath}"`,
  );
  assert.ok(
    !childPath.startsWith("/opt/jr2/bin"),
    `…and never prepends it — the image's toolchain must come first; the child saw "${childPath}"`,
  );
  assert.equal(childUmask, "0002", `a program of the Agent runs at umask 002; the child saw "${childUmask}"`);
});

/**
 * The Harness's `grep` and `find` Working tools start `rg`, `grep` and `find` by name, on the PATH of
 * the Agent's programs. So a program that uid 1000 puts in a folder of that PATH would run in their
 * place. The probe runs as a program of the Agent, because only there is the PATH that the guest
 * agent makes (ADR-0037).
 */
When(
  "the Agent's bash prints its PATH and which folders of it its uid can write or make",
  async function (this: E2EWorld): Promise<void> {
    await waitForAttached(this);
    assert.ok(this.provider, "the scenario's scripted model is running (World.setupKind)");
    await this.provider.release("bash", {
      command: [
        `echo "PATH-PROBE uid=$(id -u) PATH=$PATH"`,
        // The control: the same check says yes for a folder that the uid can write.
        `[ -w "$HOME" ] && echo "PATH-PROBE control"`,
        // A folder that is absent can be made when its nearest parent that exists can be written.
        `IFS=:; for d in $PATH; do p=$d; while [ ! -e "$p" ]; do p=$(dirname "$p"); done; ` +
          `if [ -w "$p" ]; then echo "PATH-PROBE open $d (at $p)"; fi; done`,
        `echo "PATH-PROBE end"`,
      ].join("\n"),
    });
  },
);

Then(
  "no folder of that PATH is one that uid {int} can write or make",
  { timeout: 360_000 },
  async function (this: E2EWorld, uid: number): Promise<void> {
    const said = await toolResultWith(this, "PATH-PROBE end");
    const seen = /^PATH-PROBE uid=(\d+) PATH=(.*)$/m.exec(said);
    assert.ok(seen, `the bash call printed its uid and its PATH: ${said}`);
    assert.equal(seen[1], String(uid), `the bash call ran as uid ${uid}: ${said}`);
    assert.match(said, /^PATH-PROBE control$/m, `the check says yes for HOME, which the uid can write: ${said}`);
    const folders = seen[2]!.split(":");
    assert.ok(
      folders.includes("/usr/bin") && folders.includes("/opt/jr2/bin"),
      `the PATH is the image's and jr2's: ${said}`,
    );
    // An empty or a relative entry is the working folder, which is the Agent's own.
    assert.deepEqual(
      folders.filter((d) => !d.startsWith("/")),
      [],
      `each entry of the PATH is an absolute path: ${said}`,
    );
    assert.doesNotMatch(said, /^PATH-PROBE open /m, `uid ${uid} can put a program on the PATH: ${said}`);
  },
);

/**
 * ADR-0037/0005: `kubectl exec -c sandbox` hands a human the agent's tools, worktrees, and files —
 * and, because jr2 overrides the container's COMMAND and nothing else, the environment the image's
 * author built. images/default's WORKDIR is /srv/jr2-e2e, which the retired wrap could not have
 * produced (it forced /work), so where the shell lands is the assertion that the image ran
 * byte-for-byte.
 */
Then(
  "a human's shell in the Sandbox lands in {string} with the image's own toolchain",
  async function (this: E2EWorld, workdir: string): Promise<void> {
    const pod = (await waitForReadySandbox(this)).metadata.name;
    // No `-w`: the landing directory is the IMAGE's WORKDIR. It has no effect on the Agent — every
    // Working tool carries its own cwd — which is why the image is free to choose it.
    const out = await sandboxExec(this, ["sh", "-ec", "pwd && jr2-toolchain"], pod);
    const [landed, toolchain] = out.trim().split("\n");
    assert.equal(landed, workdir, "exec lands in the image's own WORKDIR — jr2 overrides only the command");
    assert.equal(toolchain, "jr2-toolchain-ok", "the human gets the Sandbox Image's own tools, not jr2's");
  },
);

/**
 * ADR-0005: the guest agent set a default ACL on the Repo Slot's folder before the clone filled it,
 * with no program of the image, and a default ACL makes POSIX ignore the creating process's umask,
 * so a file made there under the most hostile umask still lands 664, group-writable for the work
 * group. The probe runs in the `sandbox` container, as a person's or an Agent's program does. Only
 * a real file system can prove the inheritance.
 */
Then(
  "a file created under umask 077 in repo {string} branch {string} is group-writable",
  async function (this: E2EWorld, repo: string, branch: string): Promise<void> {
    const pod = (await waitForReadySandbox(this)).metadata.name;
    const probe = `/work/${repo}/${branch}/.jr2-acl-probe`;
    const script = `umask 077; rm -f '${probe}'; touch '${probe}'; stat -c %a '${probe}'; rm -f '${probe}'`;
    const out = await sandboxExec(this, ["sh", "-ec", script], pod);
    assert.equal(out.trim(), "664", "the default ACL governs creation modes, not the writer's umask (ADR-0005)");
  },
);

Then("the run's Sandbox becomes Ready", async function (this: E2EWorld): Promise<void> {
  const sandbox = await waitForReadySandbox(this);
  this.sandboxBefore = sandbox.metadata.name;
});

/** The string is the Repo SLOT (ADR-0051) — the Machine's own word for the repository, which is
 * also the directory under `/work`. Every kind workflow binds its one slot, `app`, to the seed. */
Then(
  "the run's Sandbox has repo {string} checked out on branch {string}",
  async function (this: E2EWorld, slot: string, branch: string): Promise<void> {
    await waitForAttached(this); // attach is post-Ready — the pod being up is not the worktree being there
    await waitForReadySandbox(this);
    // The attach contract (ADR-0004, ADR-0051), read straight out of the Sandbox: a Worktree on the
    // branch, in a clone that the Sandbox made over the network. No Sandbox mounts the Repo cache.
    const current = await sandboxExec(this, [
      ...SANDBOX_GIT,
      "-C",
      `/work/${slot}/${branch}`,
      "branch",
      "--show-current",
    ]);
    assert.equal(current.trim(), branch);
  },
);

/** One Repo of the Instance's Repo cache, as `jr2 status --json` reports it (ADR-0051). */
type CacheRepoReport = {
  identity: string;
  url: string;
  key?: string;
  bound?: boolean;
  present: boolean;
  lastFetched?: string;
  lastServed?: string;
  lastError?: string;
};

/** The Repos that the Instance's Repo cache knows, from `jr2 status --json` (ADR-0051). */
async function cacheRepos(world: E2EWorld): Promise<CacheRepoReport[]> {
  const r = await world.runCli(["status", "--json"]);
  assert.equal(r.code, 0, `jr2 status failed: ${r.stderr}`);
  const report = world.resultJson<{
    cluster?: { repoCache?: { deployed?: boolean; repos?: CacheRepoReport[]; error?: string } };
  }>();
  const cache = report.cluster?.repoCache;
  assert.ok(cache?.deployed, `the Instance has its Repo cache: ${JSON.stringify(cache)}`);
  assert.ok(cache.repos, `jr2 status read the Repo cache: ${JSON.stringify(cache)}`);
  return cache.repos;
}

/**
 * The Repo as the INSTANCE reports it (ADR-0051): `jr2 status` with no run lists each Repo that the
 * Instance's Repo cache knows. The Sandbox's clone came through the cache, so this is the same fact
 * read from the other side — the side a human asks when a clone will not. The string is the url;
 * the cache keys a Repo by its identity, so a url of another scheme is the same Repo.
 */
Then(
  "jr2 status reports repo {string} in the Instance's Repo cache, fetched and served",
  async function (this: E2EWorld, url: string): Promise<void> {
    const { identity } = repoIdentity(url);
    let last: CacheRepoReport | undefined;
    for (const deadline = Date.now() + 180_000; Date.now() < deadline; ) {
      last = (await cacheRepos(this)).find((repo) => repo.identity === identity || repo.url === url);
      if (last?.present && last.lastFetched && last.lastServed) return;
      await sleep(1000);
    }
    throw new Error(
      `the Repo cache does not report ${identity} (${url}) present, fetched and served (last: ${JSON.stringify(last)})`,
    );
  },
);

/** A NetworkPolicy as these steps read it. */
type PolicyView = {
  spec: {
    podSelector: {
      matchLabels?: Record<string, string>;
      matchExpressions?: Array<{ key: string; operator: string; values?: string[] }>;
    };
    policyTypes?: string[];
    ingress?: unknown[];
    egress?: Array<{
      to?: Array<{
        podSelector?: { matchLabels?: Record<string, string> };
        namespaceSelector?: unknown;
        ipBlock?: unknown;
      }>;
      ports?: Array<{ protocol?: string; port?: number }>;
    }>;
  };
};

/** The NetworkPolicy of `jr2 up` that denies all traffic of each pod of Workspace code: a Sandbox or a
 * Command pod (ADR-0084; `POLICY_DENY_WORKSPACE_CODE` of packages/cli/src/converge/deploy.ts). */
const POLICY_DENY_WORKSPACE_CODE = "jr2-deny-workspace-code";

/** The containers that a Sandbox pod may have (ADR-0005, ADR-0085): the Sandbox Image's, and the
 * User Container and the Docker daemon when the Workspace asks for them. No container of jr2's. */
const SANDBOX_POD_CONTAINERS = ["sandbox", "user", "dockerd"];

/**
 * The Fence (ADR-0084): "one policy with one peer". The Sandbox pod has the pair's label and the role
 * of a Sandbox; the pair's policy selects it, admits no ingress, and has one egress rule, whose one
 * peer is the pair's Custodian pod, on the ports of `proxy` and the two ports of the guest agent;
 * `jr2 up`'s policy denies all other traffic of the role; the Custodian's Service is the pod's only
 * DNS server, with no search list. The Custodian is a pod of its own (ADR-0005): its containers are
 * the Harness, `proxy` and the Effector, and the Sandbox pod has none of them.
 */
Then(
  "the run's Sandbox is behind its Fence, and its Custodian is a pod of its own",
  async function (this: E2EWorld): Promise<void> {
    const ws = await liveWorkspace(this);
    const sandbox = await podSpec(this, ws.sandboxPod);
    const custodian = await podSpec(this, ws.custodianPod);
    assert.equal(sandbox.metadata.labels?.["jr2.dev/role"], "sandbox", "the Sandbox pod has the role of a Sandbox");
    assert.equal(sandbox.metadata.labels?.["jr2.dev/pair"], ws.pair, "the Sandbox pod has the pair's label");
    assert.equal(custodian.metadata.labels?.["jr2.dev/role"], "custodian", "the Custodian pod has its role");
    const inSandbox = sandbox.spec.containers.map((c) => c.name);
    assert.ok(inSandbox.includes("sandbox"), `the Sandbox pod runs the Sandbox Image: ${inSandbox}`);
    for (const name of inSandbox) {
      assert.ok(SANDBOX_POD_CONTAINERS.includes(name), `the Sandbox pod has no container of jr2's: ${inSandbox}`);
    }
    const inCustodian = custodian.spec.containers.map((c) => c.name).sort();
    assert.deepEqual(
      inCustodian,
      ["effector", "harness", "proxy"],
      "the Custodian pod holds the Harness, proxy and the Effector",
    );

    const policy = JSON.parse(
      await kubectl(this, ["get", "networkpolicy", `jr2-sandbox-${ws.pair}`, "-o", "json"]),
    ) as PolicyView;
    assert.deepEqual(
      policy.spec.podSelector.matchLabels,
      { "jr2.dev/pair": ws.pair, "jr2.dev/role": "sandbox" },
      "the pair's policy selects its Sandbox by the pair's label",
    );
    assert.deepEqual([...(policy.spec.policyTypes ?? [])].sort(), ["Egress", "Ingress"]);
    assert.deepEqual(policy.spec.ingress ?? [], [], "the Fence admits no connection to the Sandbox");
    const egress = policy.spec.egress ?? [];
    assert.equal(egress.length, 1, `the Fence has one egress rule: ${JSON.stringify(egress)}`);
    assert.deepEqual(
      egress[0]!.to,
      [{ podSelector: { matchLabels: { "jr2.dev/pair": ws.pair, "jr2.dev/role": "custodian" } } }],
      "its one peer is the pair's Custodian pod",
    );
    const ports = (egress[0]!.ports ?? []).map((p) => `${p.protocol ?? "TCP"}/${p.port}`);
    for (const p of ["UDP/53", "TCP/53", "TCP/7443", "TCP/7444"]) {
      assert.ok(ports.includes(p), `the Fence admits ${p} to the Custodian: ${ports}`);
    }
    const deny = JSON.parse(
      await kubectl(this, ["get", "networkpolicy", POLICY_DENY_WORKSPACE_CODE, "-o", "json"]),
    ) as PolicyView;
    assert.deepEqual(
      deny.spec.podSelector.matchExpressions,
      [{ key: "jr2.dev/role", operator: "In", values: ["sandbox", "command"] }],
      "jr2 up's policy selects each pod of Workspace code",
    );
    assert.deepEqual([...(deny.spec.policyTypes ?? [])].sort(), ["Egress", "Ingress"]);
    assert.deepEqual([deny.spec.ingress ?? [], deny.spec.egress ?? []], [[], []], "it admits nothing");

    const service = (
      await kubectl(this, ["get", "service", `jr2-custodian-${ws.pair}`, "-o", "jsonpath={.spec.clusterIP}"])
    ).trim();
    assert.equal(sandbox.spec.dnsPolicy, "None", "the Sandbox pod has no DNS of the cluster");
    assert.deepEqual(sandbox.spec.dnsConfig?.nameservers, [service], "its one DNS server is its Custodian's Service");
    assert.deepEqual(sandbox.spec.dnsConfig?.searches ?? [], [], "with no search list");
  },
);

/** A label selector of a NetworkPolicy, as the API gives it. */
type LabelSelector = {
  matchLabels?: Record<string, string>;
  matchExpressions?: Array<{ key: string; operator: string; values?: string[] }>;
};

/** Does `sel` select a pod with `labels`? The four operators of a label selector. */
function selects(sel: LabelSelector, labels: Record<string, string>): boolean {
  for (const [k, v] of Object.entries(sel.matchLabels ?? {})) if (labels[k] !== v) return false;
  for (const e of sel.matchExpressions ?? []) {
    const has = Object.hasOwn(labels, e.key);
    const inValues = has && (e.values ?? []).includes(labels[e.key]!);
    if (e.operator === "In" && !inValues) return false;
    if (e.operator === "NotIn" && inValues) return false;
    if (e.operator === "Exists" && !has) return false;
    if (e.operator === "DoesNotExist" && has) return false;
  }
  return true;
}

/**
 * The Instance Custodian is behind no Fence (ADR-0084): it runs no Workspace code and has no
 * Sandbox, and its own policy admits the Orchestrator alone. Its pod holds the Instance Harness, its
 * `proxy` and the Instance Effector (ADR-0031, ADR-0068). Each policy of the namespace that selects
 * the pod is read, and the union of their ingress rules is one rule: the Orchestrator's pods, on the
 * Harness's port and the Effector's port (ADR-0058).
 */
Then(
  "the model of `titles` read {string} and wrote the title of the run",
  async function (this: E2EWorld, text: string): Promise<void> {
    type Titled = { title?: string; titleGenerated?: true };
    let status: Titled = {};
    // The run does not wait for its title, so the title can come after the steps before this one.
    for (let i = 0; i < 60 && status.title === undefined; i++) {
      if (i > 0) await sleep(500);
      await this.runCli(["status", this.runId!]);
      status = this.resultJson<Titled>();
    }
    assert.deepEqual([status.title, status.titleGenerated], [SCRIPTED_TITLE, true]);
    const asked = this.provider!.calls.filter((c) => c.model === TITLE_MODEL && c.tools.length === 0);
    assert.ok(
      asked.some((c) => c.raw.includes(text)),
      "the title's model read the run's input",
    );
  },
);

Then(
  "the Instance Custodian runs the Instance Harness, its proxy and the Instance Effector, and its policy admits the Orchestrator alone",
  async function (this: E2EWorld): Promise<void> {
    const name = await instanceCustodianPod(this);
    const pod = JSON.parse(await kubectl(this, ["get", "pod", name, "-o", "json"])) as {
      metadata: { labels?: Record<string, string> };
      spec: { containers: Array<{ name: string }> };
    };
    const containers = pod.spec.containers.map((c) => c.name).sort();
    assert.deepEqual(containers, ["effector", "harness", "proxy"], `the containers of ${name}`);
    const labels = pod.metadata.labels ?? {};
    type Policy = {
      metadata: { name: string };
      spec: {
        podSelector: LabelSelector;
        policyTypes?: string[];
        ingress?: Array<{
          from?: Array<{ podSelector?: LabelSelector; namespaceSelector?: LabelSelector; ipBlock?: unknown }>;
          ports?: Array<{ protocol?: string; port?: number | string }>;
        }>;
      };
    };
    const policies = (JSON.parse(await kubectl(this, ["get", "networkpolicies", "-o", "json"])) as { items: Policy[] })
      .items;
    const own = policies.filter((p) => selects(p.spec.podSelector, labels));
    assert.ok(
      own.some((p) => (p.spec.policyTypes ?? ["Ingress"]).includes("Ingress")),
      `a policy limits the ingress of ${name} (policies that select it: ${own.map((p) => p.metadata.name)})`,
    );
    const rules = own.flatMap((p) => p.spec.ingress ?? []);
    assert.equal(rules.length, 1, `one ingress rule admits a peer of ${name}: ${JSON.stringify(rules)}`);
    const [rule] = rules;
    assert.deepEqual(
      rule!.from,
      [{ podSelector: { matchLabels: { app: "jr2-orchestrator" } } }],
      `the one peer is the Orchestrator's pods: ${JSON.stringify(rule)}`,
    );
    assert.deepEqual(
      (rule!.ports ?? []).map((p) => `${p.protocol ?? "TCP"}/${p.port}`).sort(),
      [`TCP/${HARNESS_TLS_PORT}`, "TCP/8444"],
      `on the Harness's port and the Effector's port: ${JSON.stringify(rule)}`,
    );
  },
);

Then("the run has not settled", async function (this: E2EWorld): Promise<void> {
  const s = await wsStatus(this);
  assert.equal(s.status, "active", "the refused delivery moved nothing");
});

Then("the run's Sandbox is the same one, at the same endpoint", async function (this: E2EWorld): Promise<void> {
  const after = await waitForReadySandbox(this);
  assert.equal(after.metadata.name, this.sandboxBefore, "restore re-attached to the SAME Sandbox CR");
  assert.equal((await wsStatus(this)).context.endpoint, this.endpointBefore, "and at the same endpoint");
});

Then("the run's body settled as {string}", async function (this: E2EWorld, outcome: string): Promise<void> {
  const settled = await waitSettled(this);
  // A body that invoked `fail` ends the run `failed`, with its reason in the output (ADR-0073).
  assert.equal(
    settled.status,
    "done",
    `the run ended ${settled.status}: ${JSON.stringify(settled.output ?? settled.fault)}`,
  );
  assert.equal(settled.context.output?.outcome, outcome, "the wrapper forwards the body's output verbatim");
});

/** A body that invoked `fail` (ADR-0073): the wrapper deleted its Sandbox and sent the Failure up
 * unchanged, so the run ended `failed` with the body's reason as its output, and no fault. */
Then("the run failed with reason {string}", async function (this: E2EWorld, reason: string): Promise<void> {
  const settled = await waitSettled(this);
  assert.equal(settled.status, "failed", `the run ended ${settled.status}: ${JSON.stringify(settled)}`);
  assert.equal(settled.output?.reason, reason, "the Failure's reason is the run's output");
  assert.equal(settled.fault, undefined, "a Failure is no fault");
});

/** `task`'s one done output (ADR-0073): `{ branch }`, the branch the human approved. */
Then("the run's output names the branch jr2\\/task-<run id>", async function (this: E2EWorld): Promise<void> {
  const settled = await waitSettled(this);
  assert.equal(settled.status, "done");
  assert.deepEqual(settled.context.output, { branch: `jr2/task-${await runInstanceId(this)}` });
});

// --- a command Effect in a real Sandbox (ADR-0067) -------------------------------------------------

/** Start a workflow with a run input, detached, and keep its id — the `commanded` workflow's mode. */
When(
  "I start the {string} workflow with input {string} detached",
  async function (this: E2EWorld, wf: string, input: string): Promise<void> {
    await this.runCli(["run", wf, "--detach", "--input", input]);
    this.runId = this.resultJson<{ runId: string }>().runId;
  },
);

type RanOutput = { outcome?: string; code?: number; stdout?: string; stderr?: string };

/** The command's output, as the body routed on it and the wrapper forwarded it. */
async function commandOutput(world: E2EWorld): Promise<RanOutput> {
  const settled = await waitSettled(world);
  assert.equal(settled.status, "done", `the run settled ${settled.status}`);
  return (settled.context.output ?? {}) as RanOutput;
}

Then("the command exited with code {int}", async function (this: E2EWorld, code: number): Promise<void> {
  const output = await commandOutput(this);
  assert.equal(output.outcome, "exited");
  assert.equal(output.code, code, "the exit code is output, and the Machine routed on it");
});

Then(
  "the command's stdout is {string} and its stderr is {string}, each apart",
  async function (this: E2EWorld, stdout: string, stderr: string): Promise<void> {
    const output = await commandOutput(this);
    assert.deepEqual([output.stdout, output.stderr], [`${stdout}\n`, `${stderr}\n`], JSON.stringify(output));
  },
);

Then("the command received {string} as one argument", async function (this: E2EWorld, text: string): Promise<void> {
  const output = await commandOutput(this);
  assert.equal(output.outcome, "exited");
  assert.deepEqual(JSON.parse(output.stdout ?? "null"), [text], "argv, never shell text");
});

/** The `restart` command has run far enough to mark its run in the Worktree — so a restart from
 * here cuts a command that is surely running, not one whose request has yet to leave. */
Then("the command has started in the Sandbox", async function (this: E2EWorld): Promise<void> {
  // A command with no secret runs in the Sandbox as a child of the guest agent (ADR-0067), so its
  // mark is in the Sandbox's /work. Only "no mark yet" is waited for: an exec that fails is an error.
  const pod = await sandboxPodOf(this);
  for (const deadline = Date.now() + 180_000; Date.now() < deadline; ) {
    const out = await sandboxExec(this, ["sh", "-c", "cat /work/*/*/.jr2-e2e-runs 2>/dev/null || true"], pod);
    if (out.includes("x")) return;
    await sleep(500);
  }
  throw new Error("the command never marked its run in the Worktree");
});

Then("the command's tail is {string}", async function (this: E2EWorld, tail: string): Promise<void> {
  const output = await commandOutput(this);
  assert.equal(output.stdout?.trim(), tail);
});

Then("the run's body is in {string}", async function (this: E2EWorld, value: string): Promise<void> {
  let last: WsStatus | undefined;
  for (const deadline = Date.now() + 240_000; Date.now() < deadline; ) {
    last = await wsStatus(this);
    if (anyChildIn(last.children ?? [], value)) return;
    await sleep(500);
  }
  throw new Error(`the body never reached "${value}" (last: ${JSON.stringify(last?.children)})`);
});

/**
 * The turns this instance has ENDED, counted at the Harness (ADR-0024). The count is exact on
 * purpose: it is what tells an ordered abort from a racing one. Turn two's submissions must not be
 * in this set while the Machine is still in the state that asked for them — an abort that overtook
 * the next `send` would have settled them before they ran, and the Agent would simply never speak.
 */
Then(
  "the Harness reports {int} of the Agent's turns settled as {string}",
  async function (this: E2EWorld, count: number, outcome: string): Promise<void> {
    const iid = continuedIid(this.runId!, "body", "coder");
    let last: Array<{ outcome: string }> = [];
    for (const deadline = Date.now() + 120_000; Date.now() < deadline; ) {
      last = await settlements(this, iid);
      if (last.length === count) break;
      await sleep(500);
    }
    assert.equal(last.length, count, `settlements: ${JSON.stringify(last)}`);
    assert.ok(
      last.every((s) => s.outcome === outcome),
      `every settled Turn settled "${outcome}" (got: ${JSON.stringify(last)})`,
    );
  },
);

/**
 * The model is still writing its answer (ADR-0038): the Turn's request is parked at the scripted
 * model, which this step does not release. A state exit from here on can reach the Harness only as
 * the Orchestrator's abort.
 */
Then(
  "the scripted model is holding the Agent's request offering {string}",
  async function (this: E2EWorld, tool: string) {
    assert.ok(this.provider, "the scenario's scripted model is running (World.setupKind)");
    await this.provider.holding(tool);
  },
);

/**
 * The abort ended the request, not only the settlement (ADR-0024): the Settlement of a sweep waits
 * for the engine's run to end, at most 2 s (ADR-0087), and comes also when the run did not end in
 * that time, so the Settlement alone does not show that the model's request was cut.
 */
Then(
  "the scripted model's request offering {string} was cut with no answer",
  async function (this: E2EWorld, tool: string): Promise<void> {
    assert.ok(this.provider, "the scenario's scripted model is running (World.setupKind)");
    await this.provider.cut(tool);
  },
);

/**
 * The turn the Orchestrator's sweep ended for a cause other than the Agent's pick (ADR-0024): settled
 * `aborted` with the sweep's type and no message. A Turn that its own pick ended settles `ended`, and
 * a Turn whose Harness waited for a sweep that never came carries a message ("… no sweep came …"),
 * so this tells the sweep's `aborted` from both.
 */
Then(
  "the Harness reports the Agent's turn settled by the Orchestrator's abort",
  async function (this: E2EWorld): Promise<void> {
    const iid = continuedIid(this.runId!, "body", "coder");
    let last: HarnessSettlement[] = [];
    for (const deadline = Date.now() + 120_000; Date.now() < deadline; ) {
      last = await settlements(this, iid);
      if (last.length > 0) break;
      await sleep(500);
    }
    assert.deepEqual(
      last.map((s) => ({ outcome: s.outcome, error: s.error })),
      [{ outcome: "aborted", error: { type: "submission_aborted" } }],
      `settlements: ${JSON.stringify(last)}`,
    );
  },
);

Then("the run's Sandbox is still there", async function (this: E2EWorld): Promise<void> {
  // The park that keeps the Workspace — ADR-0024's dangerous shape, where an un-ended turn would
  // be a live writer in a worktree the Machine believes is idle.
  assert.equal((await sandboxesFor(this)).length, 1, "a non-final park retains its Sandbox (ADR-0012)");
});

Then("the run's Sandbox is destroyed", async function (this: E2EWorld): Promise<void> {
  for (const deadline = Date.now() + 180_000; Date.now() < deadline; ) {
    if ((await sandboxesFor(this)).length === 0) return;
    await sleep(500);
  }
  throw new Error(`the Sandbox for run ${this.runId} outlived the body reaching final`);
});

Then("no Sandbox was re-provisioned for the run", async function (this: E2EWorld): Promise<void> {
  assert.deepEqual(await sandboxesFor(this), [], "a lost workspace is reported, never silently re-created");
});

// ADR-0059: a client-side apply copies a whole Secret, its values too, into this annotation. Every
// Secret `jr2 up` writes is applied server-side, so after a converge no Secret of the namespace has
// it. The template prints each name and a mark, never a value.
Then(
  "no Secret in the namespace has a last-applied-configuration annotation",
  async function (this: E2EWorld): Promise<void> {
    const template =
      '{{range .items}}{{.metadata.name}}{{"\\t"}}{{if .metadata.annotations}}' +
      '{{if index .metadata.annotations "kubectl.kubernetes.io/last-applied-configuration"}}annotated{{end}}' +
      '{{end}}{{"\\n"}}{{end}}';
    const rows = (await kubectl(this, ["get", "secrets", "-o", `go-template=${template}`]))
      .split("\n")
      .filter(Boolean)
      .map((l) => l.split("\t"));
    assert.ok(rows.length > 0, "the converge wrote Secrets");
    const annotated = rows.filter(([, mark]) => mark === "annotated").map(([name]) => name);
    assert.deepEqual(annotated, [], "a Secret with this annotation has its values in its metadata");
  },
);

// --- the image sweep (ADR-0039) --------------------------------------------------------------------
//
// The one claim no socket-free test can make: a REAL node's image store got smaller. The other
// tiers stop at the plan or at a fake store, and a fake cannot reproduce what makes this store
// hard — `kind load` leaves an image held under THREE refs (its tag, an `import-<date>@<digest>`,
// and a bare `sha256:<id>`), and `crictl rmi` drops only the ones CRI knows while exiting 0. A
// removal that reclaimed nothing is therefore indistinguishable from a real one unless containerd
// itself is asked.
//
// So the scenario asks containerd, and it asks about EVERY ref the load added, not just the tag:
// the refs are diffed across the load and every one of them must be gone afterwards. Checking the
// tag alone would pass on a sweep that never reached `ctr` — which is the whole defect.

/** The kind cluster the current context addresses, derived the way the CLI derives it. */
async function kindClusterName(): Promise<string> {
  const { stdout } = await exec("kubectl", ["config", "current-context"]);
  const context = stdout.trim();
  assert.ok(context.startsWith("kind-"), `the @kind tier runs against a kind context (got "${context}")`);
  return context.slice("kind-".length);
}

/** The nodes of the tier's cluster. */
export async function kindNodes(): Promise<string[]> {
  const { stdout } = await exec("kind", ["get", "nodes", "--name", await kindClusterName()]);
  return stdout
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** containerd normalizes a local tag; every root spells it the short way (the CLI's `normalizeRef`).
 * A ref pinned by digest (a Pinned image) is held as `repo@digest`: a pull that
 * names a digest records no tag, so the tag is dropped on both sides. */
const shortRef = (ref: string): string =>
  ref.replace(/^docker\.io\/library\//, "").replace(/:[^/@]+(@sha256:[0-9a-f]{64})$/, "$1");

/**
 * Every ref CONTAINERD holds on a node, verbatim. Containerd's own list, not CRI's, because CRI's
 * can outlive it: a removal that reaches `ctr` leaves the CRI image store still answering for an id
 * whose refs and content are gone (ADR-0039). `ctr images ls` is the truth about the node.
 */
async function nodeRefs(node: string): Promise<Set<string>> {
  const { stdout } = await exec("docker", ["exec", node, "ctr", "-n", "k8s.io", "images", "ls", "-q"], {
    maxBuffer: 8 * 1024 * 1024,
  });
  return new Set(
    stdout
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

/** Every ref CRI names an image by on a node — the list a human reads with `crictl images`. */
async function nodeCriRefs(node: string): Promise<Set<string>> {
  const { stdout } = await exec("docker", ["exec", node, "crictl", "images", "-o", "json"], {
    maxBuffer: 8 * 1024 * 1024,
  });
  const listed = (JSON.parse(stdout) as { images?: Array<{ repoTags?: string[] }> }).images ?? [];
  return new Set(listed.flatMap((i) => i.repoTags ?? []).map(shortRef));
}

/** Every ref this instance's image map names — the root that says what future Sandboxes will run.
 * The KEYS that hold refs are named, not discovered: the map also carries `sandboxUser` (built
 * images' `USER` strings, where `""` is data — "declares none", ADR-0037), and a shape-blind
 * flatten would read those as refs and demand the node hold an image named `""`. */
async function imageMapRefs(world: E2EWorld): Promise<string[]> {
  const out = await kubectl(world, ["get", "configmap", IMAGES_CONFIGMAP, "-o", "json"]);
  const raw = (JSON.parse(out) as { data?: Record<string, string> }).data?.[IMAGES_KEY];
  assert.ok(raw, `the ${IMAGES_CONFIGMAP} ConfigMap carries ${IMAGES_KEY} (ADR-0038)`);
  const parsed = JSON.parse(raw) as { harness?: string; proxy?: string; sandbox?: Record<string, string> };
  return [parsed.harness, parsed.proxy, ...Object.values(parsed.sandbox ?? {})].filter(
    (n): n is string => typeof n === "string" && n !== "",
  );
}

Given(
  "a labeled image no live root names is loaded onto every node",
  { timeout: 300_000 },
  async function (this: E2EWorld): Promise<void> {
    const ref = `jr2-e2e-garbage:${randomBytes(6).toString("hex")}`;
    // A one-layer image from `scratch`: kilobytes, no base to pull, and a real image config to
    // carry the stamp. The layer's content is random, so the load is a real import every time
    // rather than a re-tag of an id the node already holds. The labels go on the COMMAND LINE,
    // never in the Dockerfile — the same rule `jr2 up` follows (ADR-0037/0039) — and `jr2.dev/kind`
    // is what makes the image jr2's to take at all.
    //
    // The image is written to a tar at once and loaded from the tar. No root names it, so the host
    // sweep of a parallel scenario's `jr2 up` can remove it from the host's docker at any time; a
    // `kind load docker-image` after the read of the nodes then got "reference does not exist". A
    // sweep between the build and the save fails the save, and the step builds once more.
    const dir = await mkdtemp(join(tmpdir(), "jr2-e2e-garbage-"));
    const archive = join(dir, "image.tar");
    try {
      await writeFile(join(dir, "marker"), `${ref} ${randomBytes(16).toString("hex")}\n`);
      await writeFile(join(dir, "Dockerfile"), "FROM scratch\nCOPY marker /marker\n");
      const build = async (): Promise<void> => {
        await exec("docker", [
          "build",
          "-t",
          ref,
          "--label",
          "jr2.dev/kind=sandbox",
          "--label",
          `jr2.dev/instance=${this.namespace}`,
          dir,
        ]);
        await exec("docker", ["save", "-o", archive, ref]);
      };
      await build().catch(build);
      const nodes = await kindNodes();
      const before = new Map(
        await Promise.all(nodes.map(async (n): Promise<[string, Set<string>]> => [n, await nodeRefs(n)])),
      );
      const mapRefs = await imageMapRefs(this);
      this.mapRefsBefore = {};
      for (const node of nodes) {
        const held = new Set([...before.get(node)!].map(shortRef));
        this.mapRefsBefore[node] = mapRefs.filter((r) => held.has(shortRef(r)));
      }
      await exec("kind", ["load", "image-archive", archive, "--name", await kindClusterName()]);
      this.plantedImage = ref;
      // What the load ADDED, per node — the tag plus the names only containerd knows. This is the
      // set the sweep has to take, and the reason the assertion is a diff and not a tag lookup.
      this.plantedRefs = {};
      for (const node of nodes) {
        const added = [...(await nodeRefs(node))].filter((r) => !before.get(node)!.has(r));
        assert.ok(
          added.some((r) => shortRef(r) === ref),
          `the planted image reached node ${node} before the sweep (added: ${added.join(", ")})`,
        );
        this.plantedRefs[node] = added;
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

When("I sweep the cluster's images", { timeout: 300_000 }, async function (this: E2EWorld): Promise<void> {
  // No `-n`: `jr2 gc` asks the whole cluster what it still needs, so it addresses no instance.
  const r = await this.runCli(["gc"], { namespaced: false });
  assert.equal(r.code, 0, `jr2 gc failed: ${r.stderr}`);
});

Then("no node holds the unreachable image any more", async function (this: E2EWorld): Promise<void> {
  const planted = this.plantedRefs;
  assert.ok(planted && this.plantedImage, "the planted image's refs were carried from the Given");
  for (const [node, refs] of Object.entries(planted)) {
    const held = await nodeRefs(node);
    const survivors = refs.filter((r) => held.has(r));
    assert.deepEqual(
      survivors,
      [],
      `node ${node} still holds ${survivors.join(", ")} — an \`import-…@digest\` survivor means the ` +
        `removal stopped at the names CRI knows, so \`crictl rmi\` exited 0 and reclaimed nothing`,
    );
    assert.ok(!(await nodeCriRefs(node)).has(this.plantedImage!), `node ${node} still names it in crictl's list`);
  }
});

// Each node keeps each image of the map that it held before the sweep. Not each image on each node:
// a node holds only what `kind load` put there or what a pod of it pulled.
Then("every node still holds the images this instance's map names", async function (this: E2EWorld): Promise<void> {
  const refs = await imageMapRefs(this);
  const before = this.mapRefsBefore;
  assert.ok(refs.length > 0, "the image map names at least one image");
  assert.ok(before, "the refs each node held were read in the Given");
  for (const ref of refs) {
    assert.ok(
      Object.values(before).some((held) => held.includes(ref)),
      `no node held ${ref} before the sweep, so the check of it would prove nothing`,
    );
  }
  for (const [node, kept] of Object.entries(before)) {
    const held = new Set([...(await nodeRefs(node))].map(shortRef));
    for (const ref of kept) {
      assert.ok(held.has(shortRef(ref)), `the sweep took ${ref} off node ${node}, which this instance still needs`);
    }
  }
});

// --- the fetch inside the pod (ADR-0053) -----------------------------------------------------------
//
// `origin` is the Repo's own https url, and the Sandbox's resolver answers its host with the
// Custodian (ADR-0084). `proxy` sends a request for git's fetch service on the path of a Repo of its
// Workspace to the Instance's Repo cache, which fetches the Repo from its remote first and only then
// answers. Every leg of that exists nowhere else — the Fence, `proxy`, the cache's StatefulSet and a
// real remote — so this is the one tier that can watch a commit pushed a moment ago arrive on the
// next `git fetch`.

/** How long a fetch inside the pod may take before it stops being evidence. The cache's refresh
 * interval — the latency this decision deletes — was 5 minutes; a fetch past this bound either fell
 * through to the cache's last objects (which the ref assertion catches first) or waited on
 * something ADR-0053 budgeted for nobody. */
const IN_POD_FETCH_BUDGET_MS = 120_000;

/** The pod-local clone a Repo Slot's worktrees borrow from — where `origin` lives (ADR-0004). */
const clonePath = (slot: string): string => `/work/${slot}/default`;

/**
 * Run one `git fetch` in a named seat of the Sandbox, and time it. Both seats mount the SAME
 * `/work`, so both drive the same `origin` out of the same config — which is the point of the
 * User Container variant: the Fence and `proxy`, not the seat, are what make a fetch reach the
 * remote.
 *
 * The output is folded onto stdout and the exit code printed, rather than let `kubectl` throw:
 * ADR-0053's degrade path gives a warning line and STILL exits 0, so a fetch that served stale
 * objects looks exactly like a fresh one from the outside. Keeping both here puts
 * that line in the failure message of whichever assertion catches it.
 */
/** When each scenario's fetch inside the pod started, for the cache's answer to it. */
const fetchStarted = new WeakMap<E2EWorld, number>();

async function fetchInSeat(world: E2EWorld, seat: "sandbox" | "user", remote: string, slot: string): Promise<void> {
  await waitForAttached(world); // the clone cannot be fetched before the attach made it
  const pod = (await waitForReadySandbox(world)).metadata.name;
  const started = Date.now();
  fetchStarted.set(world, started);
  // The exec's user may not own the clone's files, so git in the `sandbox` container needs
  // `safe.directory`, as each exec of this file gives it.
  const env = seat === "sandbox" ? `${SANDBOX_GIT_ENV}; ` : "";
  world.podSays = await kubectl(world, [
    "exec",
    `pod/${pod}`,
    "-c",
    seat,
    "--",
    "sh",
    "-c",
    `${env}git -C '${clonePath(slot)}' fetch ${remote} 2>&1; echo "jr2-fetch-exit=$?"`,
  ]);
  world.fetchMs = Date.now() - started;
  assert.match(
    world.podSays,
    /jr2-fetch-exit=0\b/,
    `\`git fetch ${remote}\` failed in the ${seat} seat — the cache serves what it holds even when the ` +
      `remote fetch fails (ADR-0053), so a NON-zero exit means git never reached the cache at all: ` +
      `${world.podSays.trim()}`,
  );
}

/**
 * The remote moves (ADR-0053's concrete case: a human pushes a fix the Agent must have now). On a
 * branch of this scenario's own — the seed is one shared repository and the tier runs `--parallel`
 * — so what the pod must see is a ref no other scenario can touch.
 */
When(
  "a commit is pushed to the seed on a branch of its own",
  { timeout: 120_000 },
  async function (this: E2EWorld): Promise<void> {
    this.pushedBranch = `fresh-${randomBytes(4).toString("hex")}`;
    this.pushedSha = await pushToSeed(this.pushedBranch);
  },
);

/** The Agent's seat: the `sandbox` container, where each program of an Agent runs (ADR-0076).
 * `git fetch` is the verb — there is no jr2 verb for this, and nothing in the Menu: a fetch is not
 * something the Agent SAYS, it is something it does (ADR-0053). */
When(
  "the Sandbox fetches {string} in repo {string}",
  { timeout: 180_000 },
  async function (this: E2EWorld, remote: string, slot: string): Promise<void> {
    await fetchInSeat(this, "sandbox", remote, slot);
  },
);

/** The human's seat (ADR-0005/0053): the same fetch, from an image with no jr2 knowledge, no env of
 * jr2's, and no credential of its own — reaching a remote it cannot address, through a static
 * program on a read-only mount. */
When(
  "the User Container fetches {string} in repo {string}",
  { timeout: 180_000 },
  async function (this: E2EWorld, remote: string, slot: string): Promise<void> {
    await fetchInSeat(this, "user", remote, slot);
  },
);

/**
 * The claim itself, and it is asserted with NO polling on purpose: one `git fetch` has returned,
 * and the commit pushed seconds ago is already the remote-tracking head. A cache that only
 * refreshed on its interval would answer the same fetch with the objects it happened to hold and
 * pass a polling version of this test five minutes later.
 *
 * Read from the Agent's seat, the `sandbox` container, whichever seat did the fetching: `/work` is
 * one volume, so the refs the User Container updated are the Agent's refs too — one worktree, two
 * seats (ADR-0005).
 */
Then(
  "the pushed commit is the head of that branch in repo {string}",
  async function (this: E2EWorld, slot: string): Promise<void> {
    assert.ok(this.pushedBranch && this.pushedSha, "a commit was pushed to the seed in a prior step");
    const head = await sandboxExec(this, [
      ...SANDBOX_GIT,
      "-C",
      clonePath(slot),
      "rev-parse",
      `refs/remotes/origin/${this.pushedBranch}`,
    ]).catch((err: { stderr?: string; message?: string }) => {
      // An unknown ref fails rev-parse before the assertion: keep what the fetch said in that failure too.
      throw new Error(
        `rev-parse of origin/${this.pushedBranch} failed after the fetch: ${(err.stderr ?? err.message ?? "").trim()} ` +
          `(git fetch said: ${this.podSays?.trim()})`,
      );
    });
    assert.equal(
      head.trim(),
      this.pushedSha,
      `the fetch served the remote's now, not the cache's last refresh (git said: ${this.podSays?.trim()})`,
    );
  },
);

/** What the decision is FOR: the latency of a fetch is a round trip through the cache, not
 * the interval that used to be the only path from a remote into a pod. */
Then("the fetch cost seconds, not the cache's refresh interval", function (this: E2EWorld): void {
  assert.ok(this.fetchMs !== undefined, "a fetch inside the pod was timed in a prior step");
  assert.ok(
    this.fetchMs < IN_POD_FETCH_BUDGET_MS,
    `the fetch took ${this.fetchMs}ms — an ask is one remote round trip through the cache ` +
      `(ADR-0053), and the 5-minute refresh interval is what it replaced`,
  );
});

/**
 * The fetch is the ask (ADR-0053): the cache fetches the Repo from its remote before it answers, so
 * the last remote fetch that the cache reports for the Repo started no earlier than the fetch in
 * the pod. Read the way a human reads it, from `jr2 status` (ADR-0051). The cache reports whole
 * seconds, so the start is taken down to its second.
 */
Then(
  "the Instance's Repo cache fetched repo {string} from its remote for that fetch",
  async function (this: E2EWorld, url: string): Promise<void> {
    const started = fetchStarted.get(this);
    assert.ok(started !== undefined, "a fetch inside the pod was made in a prior step");
    const { identity } = repoIdentity(url);
    const repo = (await cacheRepos(this)).find((r) => r.identity === identity || r.url === url);
    assert.ok(repo, `the Repo cache reports ${identity}`);
    assert.ok(
      Date.parse(repo.lastFetched ?? "") >= Math.floor(started / 1000) * 1000,
      `a remote fetch that started BEFORE the ask does not answer it (fetch started ${new Date(started).toISOString()}, ` +
        `cache: ${JSON.stringify(repo)})`,
    );
  },
);

/** Escape one string for use inside a RegExp — the urls and identities below are full of dots. */
const rx = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * What a human reads in `git remote -v` (ADR-0053): `origin` is the Repo's own https url, for fetch
 * and for push, and never the cache key, which is a derived folder name (ADR-0051). Git speaks its
 * ordinary protocol to it, and `proxy` sends a fetch to the Instance's cache. A push from the
 * Sandbox gets 403 from `proxy`, and the text says that a Machine's `push` publishes a branch.
 */
Then(
  "origin in repo {string} is the https url {string}, and a push from the Sandbox is refused with the reason",
  async function (this: E2EWorld, slot: string, https: string): Promise<void> {
    await waitForAttached(this);
    const out = await sandboxExec(this, [...SANDBOX_GIT, "-C", clonePath(slot), "remote", "-v"]);
    const lines = out.trim().split("\n");
    // git adds the clone's partial-clone filter to the fetch line, as `[blob:limit=…]` (ADR-0051).
    assert.deepEqual(
      lines.map((l) => l.replace(/\s+/g, " ").replace(/ \[blob:limit=\d+\]$/, "")),
      [`origin ${https} (fetch)`, `origin ${https} (push)`],
      `origin is the Repo's https url, for fetch and for push (ADR-0053)`,
    );
    const { key } = repoIdentity(https);
    assert.ok(!out.includes(key), `the url is the Repo's, never the derived cache key ${key}`);
    // The push names a branch of its own, so a push that a defect let through moves no ref of
    // another scenario.
    const branch = `jr2-e2e-push-probe-${randomBytes(4).toString("hex")}`;
    const push = await sandboxExec(this, [
      "sh",
      "-c",
      `${SANDBOX_GIT_ENV}\ngit -C '${clonePath(slot)}' push origin HEAD:refs/heads/${branch} 2>&1; echo "jr2-push-exit=$?"`,
    ]);
    assert.doesNotMatch(push, /jr2-push-exit=0\b/, `a push from the Sandbox is refused: ${push}`);
    assert.match(push, /403/, `the refusal is proxy's 403: ${push}`);
    assert.match(
      push,
      /a push from the Sandbox is refused: a Machine's push\(\) publishes a branch/,
      `the refusal says why, and names the Machine's push (ADR-0053): ${push}`,
    );
  },
);

/**
 * The seat's half of ADR-0053: the clone's LFS filter names git-lfs on `/opt/jr2` by its absolute
 * path, and the User Container mounts that folder read-only, so the filter works in this seat too.
 * Presence is asserted first and for a reason: a seat with no mount at all would also refuse the
 * write, and would then pass a test that only watched the write fail.
 */
Then(
  "the User Container holds git-lfs, on a read-only {string}",
  async function (this: E2EWorld, mount: string): Promise<void> {
    const pod = (await waitForReadySandbox(this)).metadata.name;
    const out = await kubectl(this, [
      "exec",
      `pod/${pod}`,
      "-c",
      "user",
      "--",
      "sh",
      "-c",
      `[ -x '${mount}/bin/git-lfs' ] && echo program=present; touch '${mount}/.jr2-ro-probe' 2>/dev/null && echo wrote=yes || echo wrote=no`,
    ]);
    assert.match(out, /program=present/, `the /opt/jr2 volume reached the User Container (said: ${out.trim()})`);
    assert.match(out, /wrote=no/, `${mount} is mounted read-only in the User Container (said: ${out.trim()})`);
  },
);

// --- the Instance Harness (ADR-0031) ---------------------------------------------------------------
//
// A `workspace: "none"` Agent's Turn is admitted at the Instance Harness — the StatefulSet `jr2 up`
// converged because a registered Machine carries such a definition — and nowhere else, even when
// the Machine invoking it sits inside a `workspace()`. Where a conversation lives is a fact only
// the Harnesses themselves can answer (ADR-0024/0027: a settlement is invisible to the
// Orchestrator by construction), so both are asked the same question over the same wire: the
// Instance Harness must hold the conversation, the run's Sandbox must not.

/** The Instance Custodian's Running pod in this scenario's namespace — converged by `jr2 up`
 * whenever a carried definition declares `workspace: "none"`, which the kind instance's `advisor`
 * does, so it is there in every scenario whether or not one uses it (ADR-0031). */
export async function instanceCustodianPod(world: E2EWorld): Promise<string> {
  for (let i = 0; i < 60; i++) {
    const out = await kubectl(world, [
      "get",
      "pods",
      "-l",
      `app=${INSTANCE_CUSTODIAN}`,
      "--field-selector=status.phase=Running",
      "-o",
      "jsonpath={.items[*].metadata.name}",
    ]);
    const name = out.trim().split(/\s+/).filter(Boolean)[0];
    if (name) return name;
    await sleep(1000);
  }
  throw new Error(
    `no Running ${INSTANCE_CUSTODIAN} pod in ${world.namespace} — \`jr2 up\` converges it whenever a carried ` +
      `Agent definition declares workspace: "none" (ADR-0031); the kind instance's advisor does`,
  );
}

/** What a Harness answers when asked for one conversation: 200 with its history, or 404 — the
 * `?view=history` wire (ADR-0027), read as the Orchestrator reads it (ADR-0058). */
async function conversationStatus(world: E2EWorld, at: HarnessAt, agent: string, iid: string): Promise<number> {
  return (await harnessGet(world, at, historyPath(agent, iid))).status;
}

/** The RUN's own seed Instance ID, as `jr2 status` reports it (ADR-0033). It names the run and
 * nothing else — jr2 mints every Agent conversation id itself (ADR-0057) — so the one claim it
 * still serves here is `task`'s default branch, `jr2/task-<run id>`. */
async function runInstanceId(world: E2EWorld): Promise<string> {
  const r = await world.runCli(["status", world.runId!]);
  assert.equal(r.code, 0, `jr2 status failed: ${r.stderr}`);
  const { instanceId } = world.resultJson<{ instanceId: string }>();
  assert.ok(instanceId, "the run reports its instance id");
  return instanceId;
}

/** The Machine an Agent's Turn was invoked from, as a step names it — `root` (the Machine the run
 * starts with) or `body` (the Machine a `workspace()` invokes inside its Workspace). It is the
 * middle segment of the Instance ID (ADR-0057), so the step text says out loud which conversation
 * it is asking about. */
function machineOf(word: string): "root" | "body" {
  assert.ok(
    word === "root" || word === "body",
    `a kind fixture invokes its Agents from "root" or "body", not "${word}"`,
  );
  return word;
}

/**
 * The scripted model answers a parked turn — whichever Harness parked it. The step for the
 * Sandbox's Agent waits for the workspace to attach first; this one does not, because the turn it
 * releases is admitted at the Instance Harness (ADR-0031) and there may be no Workspace at all.
 */
When(
  "the model answers {string} with summary {string}",
  async function (this: E2EWorld, tool: string, summary: string): Promise<void> {
    assert.ok(this.provider, "the scenario's scripted model is running (World.setupKind)");
    await this.provider.release(tool, { summary });
  },
);

/**
 * The same release for a pick that takes no params: its Menu schema allows no property
 * (`additionalProperties: false`), and the engine refuses a call that carries one before it runs.
 */
When("the model answers {string} with no arguments", async function (this: E2EWorld, tool: string): Promise<void> {
  assert.ok(this.provider, "the scenario's scripted model is running (World.setupKind)");
  await this.provider.release(tool, {});
});

/**
 * ADR-0028's `"none"`, seen on the wire: the turn's request carries this state's one Menu tool and
 * NOT ONE of the Working tools — not read-only, not bash, nothing. The stock Harness under
 * `JR2_MENU_ONLY` is what withholds them, so this is the Instance Harness's own contract, asserted
 * off the request it actually sent.
 */
Then(
  "the model was offered {string} from the Menu and no Working tools",
  async function (this: E2EWorld, tool: string): Promise<void> {
    assert.ok(this.provider, "the scenario's scripted model is running");
    const provider = this.provider;
    let seen: string[][] = [];
    for (let i = 0; i < 240; i++) {
      seen = provider.calls.filter((c) => c.stream).map((c) => c.tools);
      if (seen.some((tools) => tools.includes(`mcp__jr2__${tool}`))) break;
      await sleep(500);
    }
    const turn = seen.find((tools) => tools.includes(`mcp__jr2__${tool}`));
    assert.ok(turn, `no turn was offered "mcp__jr2__${tool}" (offered: ${JSON.stringify(seen)})`);
    assert.deepEqual(
      turn.filter((t) => t.startsWith("mcp__jr2__")),
      [`mcp__jr2__${tool}`],
      "the turn sees this state's Menu and no other's (ADR-0015)",
    );
    const working = turn.filter((t) => WORKING_TOOLS.includes(t));
    assert.deepEqual(working, [], `a Menu-only Agent is offered no Working tool (ADR-0028); got ${turn.join(", ")}`);
  },
);

Then(
  "the Instance Harness holds the {string} conversation of the run's {word} Machine",
  { timeout: 180_000 },
  async function (this: E2EWorld, agent: string, machine: string): Promise<void> {
    const iid = continuedIid(this.runId!, machineOf(machine), agent);
    const at = await instanceHarness(this);
    let last = 0;
    for (let i = 0; i < 90; i++) {
      last = await conversationStatus(this, at, agent, iid);
      if (last === 200) return;
      await sleep(1000);
    }
    throw new Error(
      `the Instance Harness never held /agents/${agent}/${iid} (last HTTP ${last}) — a workspace: "none" ` +
        `Turn is admitted there and nowhere else (ADR-0031)`,
    );
  },
);

/** The other half of definition-wins: the run HAS a Sandbox, and its Harness never saw the
 * advisor's conversation. Asked after the Instance Harness answered 200 for the same (agent, iid),
 * so a 404 here is placement, not timing. */
Then(
  "the run's Sandbox holds no {string} conversation of the run's {word} Machine",
  async function (this: E2EWorld, agent: string, machine: string): Promise<void> {
    const iid = continuedIid(this.runId!, machineOf(machine), agent);
    const status = await conversationStatus(this, await workspaceHarness(this), agent, iid);
    assert.equal(
      status,
      404,
      `the Workspace's Harness answered ${status} for /agents/${agent}/${iid} — nearest-wins placement, which ADR-0031 rejects`,
    );
  },
);

Then("no Sandbox was provisioned for the run", async function (this: E2EWorld): Promise<void> {
  assert.deepEqual(await sandboxesFor(this), [], "a Menu-only workflow composes no Sandbox and provisions none");
});

// --- a Repo that cannot sync (ADR-0051) ------------------------------------------------------------

/**
 * The instance's own report of a Repo whose every attempt fails: `jr2 status` with no run lists
 * each Repo that the Instance's Repo cache knows — this one absent (no bare repository), with git's
 * words as `lastError` — and spells the same in its table, the line a human acts on. Polled,
 * because `jr2 up` tells the cache of each bound Repo and the cache's probe lands a moment later.
 */
Then(
  "jr2 status reports repo {string} absent with git's error",
  { timeout: 180_000 },
  async function (this: E2EWorld, url: string): Promise<void> {
    const { identity } = repoIdentity(url);
    let last: CacheRepoReport | undefined;
    for (let i = 0; i < 90; i++) {
      last = (await cacheRepos(this)).find((repo) => repo.identity === identity || repo.url === url);
      if (last && !last.present && last.lastError) {
        assert.match(last.lastError, /not found/i, `git's own words name the cause: ${last.lastError}`);
        // The table a human reads (ADR-0009: a report verb) spells the Repo out with git's own
        // error — the same fact the object above carries as `lastError`.
        const table = await this.runCli(["status"]);
        assert.equal(table.code, 0, `jr2 status failed: ${table.stderr}`);
        assert.match(
          table.stdout,
          new RegExp(`^  repo ${rx(last.identity)} \\(${rx(last.url)}\\)[^\\n]*: absent — [^\\n]*not found`, "im"),
          `the table names the Repo as absent, with git's own error: ${table.stdout}`,
        );
        return;
      }
      await sleep(1000);
    }
    throw new Error(
      `the Repo cache never reported ${identity} (${url}) absent with an error (last: ${JSON.stringify(last)})`,
    );
  },
);

/**
 * The moment the degradation bites is the moment it is reported, to the run that owns the
 * consequence (ADR-0051): the Sandbox's clone on a cold cache fails, and the provision fails
 * pointedly — the Repo Slot, git's words, which name the repository — rather than waiting. The
 * fault is the run's, readable through `jr2 status <runId>`. The Sandbox clones the Repo's https
 * url (ADR-0053), so git names that url.
 */
Then(
  "the run faults naming repo {string} and git's error",
  { timeout: 300_000 },
  async function (this: E2EWorld, url: string): Promise<void> {
    const { identity } = repoIdentity(url);
    let last: WsStatus & { fault?: string } = await wsStatus(this);
    for (let i = 0; i < 240 && !isSettled(last.status); i++) {
      await sleep(1000);
      last = await wsStatus(this);
    }
    assert.equal(last.status, "error", `the run never faulted (last: ${JSON.stringify(last)})`);
    const fault = last.fault ?? "";
    assert.match(fault, /the attach of slot "app" failed at git clone: /, `the fault names the slot (fault: ${fault})`);
    assert.ok(fault.includes(identity), `the fault names the repository ${identity} (fault: ${fault})`);
    assert.match(fault, /not found/i, `…and carries git's own error (fault: ${fault})`);
  },
);

// --- the Repo sweep (ADR-0051) ---------------------------------------------------------------------
//
// Eviction is reachability plus age: `jr2 gc --repo-ttl` tells the Instance's Repo cache to remove
// each Repo that no held Assembly binds and that no Custodian asked for within the TTL. The cache is
// one StatefulSet of the Instance, with the bare repositories on its volume, and `jr2 status`
// reports each Repo that its state files name. A sweep whose narration says "removed 1" while the
// cache still reports the Repo, or while its bare repository stays on the volume, is the defect
// this scenario exists to see. The TTL is one minute rather
// than `0`, and the sweep is repeated until the Repo is that old: the sweep is cluster-wide and the
// tier runs `--parallel`, so a zero TTL would take another scenario's per-run Repo out from under its
// live Sandbox.

/** The Repo of the Instance's Repo cache with this url, or undefined when the cache holds none. */
async function cacheRepoOf(world: E2EWorld, url: string): Promise<CacheRepoReport | undefined> {
  const { identity } = repoIdentity(url);
  return (await cacheRepos(world)).find((r) => r.identity === identity || r.url === url);
}

/** The StatefulSet of the Instance's Repo cache, with its one pod (packages/operator/internal/instancecache
 * pod.go `Name`). */
const REPO_CACHE = "jr2-repo-cache";

/** The entries of the folder of bare repositories on the Repo cache's volume (`/cache/repos`,
 * packages/operator/internal/instancecache store.go), read in the cache's own container. */
async function cacheRepoFolders(world: E2EWorld): Promise<string[]> {
  const out = await kubectl(world, [
    "exec",
    `statefulset/${REPO_CACHE}`,
    "-c",
    "cache",
    "--",
    "ls",
    "-A",
    "/cache/repos",
  ]);
  return out.split("\n").filter(Boolean);
}

/** The key of the per-run Repo of a sweep scenario: the name of its folder on the cache's volume. */
const sweptKey = new WeakMap<E2EWorld, string>();

Then(
  "the Instance's Repo cache still holds repo {string}",
  async function (this: E2EWorld, url: string): Promise<void> {
    const repo = await cacheRepoOf(this, url);
    assert.equal(repo?.present, true, `the run's Repo outlives the run in the cache (got: ${JSON.stringify(repo)})`);
    assert.ok(repo.key, `jr2 status names the Repo's key: ${JSON.stringify(repo)}`);
    // The control of the sweep's check: the bare repository is a folder of the cache's volume now.
    const folders = await cacheRepoFolders(this);
    assert.ok(folders.includes(repo.key), `the cache's volume holds ${repo.key}: ${JSON.stringify(folders)}`);
    sweptKey.set(this, repo.key);
  },
);

/** What the last sweep of Repos said on stderr. */
const sweepSaid = new WeakMap<E2EWorld, string>();

When(
  "I sweep Repos no run attached within {string}",
  { timeout: 300_000 },
  async function (this: E2EWorld, ttl: string): Promise<void> {
    // No `-n`: `jr2 gc` reads every instance namespace on the cluster (ADR-0039/0051).
    const r = await this.runCli(["gc", "--repo-ttl", ttl], { namespaced: false });
    assert.equal(r.code, 0, `jr2 gc failed: ${r.stderr}`);
    sweepSaid.set(this, r.stderr);
  },
);

Then(
  "jr2 status no longer lists repo {string}, and the cache's volume holds no folder of it",
  async function (this: E2EWorld, url: string): Promise<void> {
    assert.match(
      sweepSaid.get(this) ?? "",
      new RegExp(`${this.namespace}: removed [^\\n]*\\d+ cached Repo\\(s\\)`),
      "the sweep narrates what it took",
    );
    const repo = await cacheRepoOf(this, url);
    assert.equal(repo, undefined, `the cache still reports the Repo after the sweep: ${JSON.stringify(repo)}`);
    // `jr2 status` reads the cache's state files, so the bytes are read on the volume itself: no
    // folder of the Repo stays, not the bare repository, its `.removing` or its `.cloning` (ADR-0051).
    const key = sweptKey.get(this);
    assert.ok(key, "the scenario read the Repo's key before the sweep");
    const left = (await cacheRepoFolders(this)).filter((f) => f === key || f.startsWith(`${key}.`));
    assert.deepEqual(left, [], `the sweep removed the Repo's bare repository from the cache's volume`);
  },
);

Then("jr2 status still lists repo {string} as bound", async function (this: E2EWorld, url: string): Promise<void> {
  const repo = await cacheRepoOf(this, url);
  assert.equal(
    repo?.bound,
    true,
    `the Repo a Machine binds is never on the sweep's clock (got: ${JSON.stringify(repo)})`,
  );
});

// --- a shipped Machine, registered the way a consumer registers it (ADR-0054) ----------------------
//
// `@jr2/machines` ships Machines for END USERS, and the only proof one works in jr2 is the stock
// Harness driving it in a real Sandbox — so every Machine the kit ships owns a scenario here, over
// `workflows/task.ts`, which is one `customize` line and nothing else. What these steps read is the
// Machine's own surface: the Gate it parks at, the `meta` it publishes there, the branch it chose,
// and the ONE conversation its coder keeps across the round trip.
//
// Only two steps know they are about `task`: its conversation address and its default branch. The
// rest is how a human works any parked run — find the Gate by asking the run, deliver with
// `jr2 send`, read the branch off the Gate's own meta.

/**
 * Where `task`'s coder conversation lives on the pod (ADR-0054/0057). The Machine writes
 * `continue: true` and nothing else, so jr2 mints the structural id and every Turn of the run
 * lands on that one conversation. `task`'s Agent is invoked from the body the `workspace()` runs
 * inside the Workspace, which is the `body` segment.
 */
const taskCoderIid = (runId: string): string => continuedIid(runId, "body", "coder");

/** A conversation as its Harness reports it (`?view=history` — ADR-0027): `settlements` is the
 * asserted contract, `messages` the best-effort record of what was said. Read over a port-forward
 * to the run's Sandbox, the only place either is true. */
type Conversation = { messages: Array<{ role: string; text: string }>; settlements: Array<{ outcome: string }> };

/** The conversation at `iid`, or `undefined` when this Harness holds none. A 404 is a real answer
 * here, not a failure: it is what a Machine that started a SECOND conversation leaves behind at
 * the address the first one pinned. */
async function conversationOf(world: E2EWorld, agent: string, iid: string): Promise<Conversation | undefined> {
  const { status, body } = await harnessGet(world, await workspaceHarness(world), historyPath(agent, iid));
  if (status === 404) return undefined;
  assert.equal(status, 200, `the Harness serves the conversation history: HTTP ${status} ${body}`);
  const read = JSON.parse(body) as Partial<Conversation>;
  return { messages: read.messages ?? [], settlements: read.settlements ?? [] };
}

/**
 * The run's ONE open Gate, read off `jr2 status` — the discovery listing (ADR-0011), which is where
 * a human learns the id `jr2 send --gate` wants. Polled, because parking is a transition like any
 * other; "exactly one" is asserted because a second live Gate would make `jr2 send` ambiguous for
 * the human too.
 */
export async function openGate(world: E2EWorld): Promise<OpenGate> {
  let last: WsStatus | undefined;
  for (let i = 0; i < 240; i++) {
    last = await wsStatus(world);
    const gates = last.gates ?? [];
    if (gates.length === 1) return gates[0]!;
    assert.ok(gates.length <= 1, `the run has more than one open Gate: ${JSON.stringify(gates)}`);
    await sleep(500);
  }
  throw new Error(`the run never opened a Gate (last: ${JSON.stringify(last)})`);
}

/** The shipped Machine's door (ADR-0054): one prompt, and everything else defaulted — which is
 * what makes the branch assertion below meaningful. */
When(
  "I start the {string} workflow with prompt {string} detached",
  async function (this: E2EWorld, wf: string, prompt: string): Promise<void> {
    await this.runCli(["run", wf, "--detach", "--input", JSON.stringify({ prompt })]);
    this.runId = this.resultJson<{ runId: string }>().runId;
  },
);

/**
 * The caller's prose reached the model — the whole reason `task` has a door. Asserted off the
 * provider's own recorded request, so what is checked is the text pi put on the wire, not what the
 * Machine believed it sent: between the two sit the input mapper, the admission, the Harness's
 * prompt handling and the engine part.
 */
Then("the model's first turn carries the prompt {string}", async function (this: E2EWorld, prompt: string) {
  assert.ok(this.provider, "the scenario's scripted model is running (World.setupKind)");
  const provider = this.provider;
  for (let i = 0; i < 240; i++) {
    if (provider.calls.some((c) => c.stream && c.raw.includes(prompt))) return;
    await sleep(500);
  }
  throw new Error(
    `no turn request ever carried the door's prompt (${provider.calls.filter((c) => c.stream).length} turn ` +
      `request(s) recorded of ${provider.calls.length})`,
  );
});

/**
 * The park that IS the Machine (ADR-0054): the human's decision, as an addressable resource. The
 * Gate id is checked by its LEAF only — it derives from the actor path, so the prefix is the
 * composition's business and pinning it whole would break the moment `task` were composed under
 * something else. The accepted set is derived from the state's external transitions (ADR-0015), so
 * asserting it here is asserting the derivation, not a literal the Machine wrote down.
 */
Then(
  "the run parks at the {string} Gate, with summary {string}",
  { timeout: 300_000 },
  async function (this: E2EWorld, state: string, summary: string): Promise<void> {
    const gate = await openGate(this);
    assert.match(gate.gate, new RegExp(`${rx(state)}$`), "the Gate id derives from the state key (ADR-0011)");
    assert.deepEqual(
      gate.accepts.map((a) => a.name).sort(),
      ["approve", "request_changes"],
      "the accepted set derives from the state's external transitions (ADR-0015)",
    );
    assert.equal(gate.meta?.summary, summary, "the coder's own account of the turn, where a human reads it");
  },
);

/**
 * The default branch (ADR-0054): `jr2/task-<run id>`, where the id is the run's seed Instance ID —
 * the one `jr2 status` reports, and the only per-run id a door mapper can see. Two concurrent runs
 * of the same Workflow therefore cut two branches and neither owns the other's.
 *
 * The `worktree` beside it — the first slot's, `task`'s own convention — is what makes the Gate an INSPECTION window rather than a notification:
 * a human execs into the still-live pod (parking is retention, ADR-0012), reads that directory,
 * pushes the branch if the work should outlive the run, and only then answers. So the claim is not
 * that the Machine published two strings — it is that the directory it named holds the branch it
 * named, in the pod, right now.
 */
Then(
  // The `/` is escaped because a bare one opens an alternation in a Cucumber expression; the step
  // reads unescaped in the .feature, which is where it has to be readable.
  "the Gate names the branch jr2\\/task-<run id> and the worktree it was cut in",
  async function (this: E2EWorld): Promise<void> {
    const gate = await openGate(this);
    const instanceId = await runInstanceId(this);
    assert.equal(gate.meta?.branch, `jr2/task-${instanceId}`, "the branch is named for the run (ADR-0054)");
    const workdir = String(gate.meta?.worktree ?? "");
    assert.ok(workdir, `the Gate carries the worktree a human execs into (got: ${JSON.stringify(gate.meta)})`);
    const current = await sandboxExec(this, [...SANDBOX_GIT, "-C", workdir, "branch", "--show-current"]);
    assert.equal(current.trim(), gate.meta?.branch, "the directory the Gate names holds the branch it names");
  },
);

/**
 * ADR-0024, on this Machine: the pick that moved it out of `working` ended the turn behind it, at
 * the Harness. Waited for rather than merely noted, because the next `request_changes` starts a
 * turn on the SAME conversation — so an abort still in flight would leave the previous turn's
 * request parked at the scripted model beside the new one, and the tier's release matches on the
 * offered Menu, which both share here.
 */
Then("the turn behind it is over at the Harness", { timeout: 180_000 }, async function (this: E2EWorld) {
  const iid = taskCoderIid(this.runId!);
  for (let i = 0; i < 90; i++) {
    const conversation = await conversationOf(this, "coder", iid);
    if ((conversation?.settlements.length ?? 0) >= 1) return;
    await sleep(1000);
  }
  throw new Error(`no turn of /agents/coder/${iid} ever settled — the state exit owes the submission an end`);
});

/** The human's half of the loop, through the surface a human has (ADR-0011/0013): `jr2 send` into
 * the Gate the run listed. An Agent cannot reach this route at all — a control token is refused
 * here unconditionally, which is the line between reporting an outcome and approving one's own
 * work. */
When("I send {string} to the Gate with notes {string}", async function (this: E2EWorld, event: string, notes: string) {
  const gate = await openGate(this);
  const r = await this.runCli([
    "send",
    this.runId!,
    "--gate",
    gate.gate,
    "--event",
    event,
    "--input",
    JSON.stringify({ notes }),
  ]);
  assert.equal(r.code, 0, `jr2 send ${event} failed: ${r.stderr}`);
});

When("I send {string} to the Gate", async function (this: E2EWorld, event: string): Promise<void> {
  const gate = await openGate(this);
  const r = await this.runCli(["send", this.runId!, "--gate", gate.gate, "--event", event]);
  assert.equal(r.code, 0, `jr2 send ${event} failed: ${r.stderr}`);
});

/**
 * CONTINUITY, not a second request (ADR-0054). One human steering one Agent wants the Agent to
 * remember what it did, so `request_changes` continues the pinned conversation instead of briefing
 * a fresh one — and the Harness's own history is the only place that is observable: the
 * Orchestrator sees two invokes either way.
 *
 * Three things at ONE address: the door's prompt, framed as the first Turn; a settled turn behind
 * it; and the human's notes as a LATER user message. A `task` that started over would derive a
 * different iid — which is what a terminal fault does on purpose, since it burns the conversation
 * and the next `continue` mints `<iid>/<epoch>` (ADR-0057) — and this address would hold the notes
 * alone, or nothing at all.
 */
Then(
  "the coder's conversation carries the prompt {string} and then the notes {string}",
  { timeout: 300_000 },
  async function (this: E2EWorld, prompt: string, notes: string): Promise<void> {
    const iid = taskCoderIid(this.runId!);
    let last: Conversation | undefined;
    for (let i = 0; i < 150; i++) {
      last = await conversationOf(this, "coder", iid);
      const said = last?.messages ?? [];
      const first = said.findIndex((m) => m.role === "user" && m.text.includes(prompt));
      const later = said.findIndex((m) => m.role === "user" && m.text.includes(notes));
      if (first >= 0 && later > first) {
        assert.ok(
          (last?.settlements.length ?? 0) >= 1,
          "the turn the notes answer is part of the same conversation's record",
        );
        return;
      }
      await sleep(1000);
    }
    throw new Error(
      `/agents/coder/${iid} does not hold the prompt and then the notes (${last === undefined ? "no such conversation — the second Turn started a new one" : JSON.stringify(last.messages)})`,
    );
  },
);

// --- the Frame's cwd, where only a real pod can answer (ADR-0057) ---------------------------------
//
// The incident these steps play: a model that writes a RELATIVE path. Every Working tool resolves
// one against the Turn's `cwd` — the Frame — so where the bytes land is the whole claim, and it is
// invisible from the Orchestrator, which sees a turn that finished either way.

/** The model answers with the `write` WORKING tool at a bare filename. No Menu tool is picked, so
 * the Machine does not move; what moves is the file — somewhere. */
When(
  "the Agent writes {string} through its write Working tool",
  async function (this: E2EWorld, path: string): Promise<void> {
    await waitForAttached(this); // the Worktree the Frame names exists only once attach is done
    assert.ok(this.provider, "the scenario's scripted model is running (World.setupKind)");
    await this.provider.release("write", { path, content: "written by the coder\n" });
  },
);

/** The directories between a Worktree and `/work`, inclusive of `/work` — every place a relative
 * path could have landed instead. `/work` is the last of them, and is where a definition-level
 * `cwd` could only ever have pointed: the parent of every checkout (ADR-0057). */
function above(worktree: string): string[] {
  const dirs: string[] = [];
  for (let dir = worktree; dir.length > "/work".length; ) {
    dir = dir.slice(0, dir.lastIndexOf("/"));
    dirs.push(dir);
  }
  return dirs;
}

/**
 * The regression, inverted into an assertion (ADR-0057): the bare filename the model wrote
 * resolved INSIDE the Worktree the Gate names, and no directory above it holds a copy. The probe
 * REPORTS every place the name exists rather than asserting each absence, so a failure says where
 * the work actually went — which is the one thing the incident could not tell anybody.
 */
Then(
  "the file {string} is in the Worktree the Gate names and in no directory above it",
  async function (this: E2EWorld, name: string): Promise<void> {
    const gate = await openGate(this);
    const worktree = String(gate.meta?.worktree ?? "");
    assert.ok(worktree, `the Gate carries the worktree (got: ${JSON.stringify(gate.meta)})`);
    const script = [worktree, ...above(worktree)]
      .map((dir) => `[ -e '${dir}/${name}' ] && echo '${dir}/${name}'`)
      .join("\n");
    const found = (await sandboxExec(this, ["sh", "-c", `${script}\nexit 0`])).split("\n").filter(Boolean);
    assert.deepEqual(
      found,
      [`${worktree}/${name}`],
      `a relative path must resolve at the Turn's Frame and nowhere else — /work is where a ` +
        `definition-level cwd would have put it (ADR-0057)`,
    );
  },
);

/** …and the commit the model made with a bare `git add` is the branch's tip, in that same
 * Worktree. The Frame roots bash too, so a Turn that worked in the wrong directory would have had
 * nothing to add and no branch to move. */
Then(
  "the Worktree the Gate names has the commit {string} on its branch",
  async function (this: E2EWorld, subject: string): Promise<void> {
    const gate = await openGate(this);
    const worktree = String(gate.meta?.worktree ?? "");
    const git = (args: string[]): Promise<string> => sandboxExec(this, [...SANDBOX_GIT, "-C", worktree, ...args]);
    assert.equal((await git(["branch", "--show-current"])).trim(), gate.meta?.branch, "on the branch, not detached");
    assert.equal((await git(["log", "-1", "--pretty=%s"])).trim(), subject, "the coder's commit is the branch's tip");
  },
);

// --- failure diagnostics ---------------------------------------------------------------------------
//
// A @kind scenario's namespace is deleted the moment it ends, which takes the only witnesses with
// it: the pods' logs and — the one that names a cause — the Harness's own history view, where a
// Submission that settled `failed` carries the error message verbatim (ADR-0027). So a FAILED
// scenario dumps everything it can reach first. Reading, never mutating: the dump must not change
// what the next run does, and every probe swallows its own error, because a diagnostic that fails
// the teardown destroys the evidence it exists to collect.

/** Where a failed scenario's evidence lands (gitignored, beside the tier's temp instances). */
const FAILURE_DIR = fileURLToPath(new URL("../.tmp/kind-failures/", import.meta.url));

/** Run a probe and answer its output, or the reason it could not be taken. */
async function probe(fn: () => Promise<string>): Promise<string> {
  try {
    return await fn();
  } catch (err) {
    return `<unavailable: ${err instanceof Error ? err.message : String(err)}>\n`;
  }
}

/**
 * The Harness's own account of this conversation — the settlements, with the failure message on
 * any that settled `failed`. It answers the first question a lost turn poses: a 404 here means the
 * admission POST never landed at all (POST is what creates a conversation — ADR-0027), while a
 * `failed` settlement means the turn started and died on the pod, and says how.
 */
async function harnessHistory(world: E2EWorld, iid: string): Promise<string> {
  const at = await workspaceHarness(world, 1).catch(() => undefined);
  if (!at) return "<no Ready Workspace object to read the history from>\n";
  const { status, body } = await harnessGet(world, at, historyPath("coder", iid));
  return `HTTP ${status}\n${body}\n`;
}

/** Every container of every pod in the namespace, timestamped. Named pod by pod rather than by
 * label: the Sandbox's pod carries its pod template's labels, not the run's, and a selector that
 * silently matches nothing writes an empty file that reads exactly like a silent container. */
async function allPodLogs(world: E2EWorld): Promise<string> {
  const names = (await kubectl(world, ["get", "pods", "-o", "name"])).split("\n").filter(Boolean);
  const chunks = await Promise.all(
    names.map(async (pod) => {
      const log = await probe(() =>
        kubectl(world, ["logs", pod, "--all-containers", "--prefix", "--timestamps", "--tail=-1"]),
      );
      return `--- ${pod} ---\n${log}`;
    }),
  );
  return chunks.join("\n");
}

// --- The routability budget (ADR-0042) -------------------------------------------------------
//
// The two calls a turn starts with retry a Service that is not routable yet, and ADR-0016 says
// that retry is ABSORBED: no event, no budget on the authoring surface. Right — and it leaves this
// tier benefiting from a window it cannot see. If routability got twice as slow tomorrow, all 88
// scenarios would still pass, a little slower, in silence, until one day the 90s window closed and
// the suite went red as a fresh mystery. Being unseeable is how this class survived three sessions,
// so the fix must not be shipped unwatched.
//
// So the product emits one line per retry that COST something, and the tier holds a budget against
// it. What is asserted is not "the retry worked" — the scenarios already assert that — but how much
// of the window it is spending. That converts 90s from a number read off two GitHub issues into a
// measurement of THIS cluster, with a regression test around it.

/** The marker the product emits, `ROUTABILITY_MARKER` of `@jr2/agent-protocol/wire`. A contract:
 * `@jr2/orchestrator`'s dial (`dial.ts`) and `@jr2/harness`'s Menu both write it. A black-box tier does
 * not import it — the tests on each side quote this exact shape, and a rename that is not made here
 * checks nothing while still passing. */
const ROUTABILITY_MARKER = "jr2.routability";

/**
 * TWO budgets, because a Service refuses in two ways that cost differently — and the first live
 * reading is what proved one number insufficient.
 *
 * A REJECT (kube-proxy, no ready backend) fails instantly, so it spends ATTEMPTS and almost no
 * time. A dropped SYN sits on the connect timeout (10 s in the global fetch; 2 s since the
 * admission and the attach bound their connect, ADR-0042), so it spends TIME and almost no
 * attempts. Both have now been measured here, one per run: `2 attempts / 10667ms` (a drop) and
 * `3 attempts / 502ms / ECONNREFUSED` (a reject). Neither meter sees the other's mode, so an
 * attempts-only budget would have waved ~40s of a 90s window through without a word, and a
 * ms-only budget would let a Service reject for fifteen seconds unremarked.
 *
 * The two are calibrated to trip at about the same severity, which is what keeps them from being
 * one meter written twice. Against a 250ms→5s jittered ladder, 8 attempts is ~9–18s of refusal;
 * 30s is a third of the window. Both sit far enough above what this
 * cluster actually does (3 attempts, 10.7s) to be a signal rather than a coin flip — the first
 * draft budgeted 4 attempts against an observed 3, which is not a budget, it is a flake.
 */
const ROUTABILITY_BUDGET_ATTEMPTS = 8;
const ROUTABILITY_BUDGET_MS = 30_000;

type RoutabilityRetry = {
  seat: string;
  attempts: number;
  ms: number;
  /** The final errno — `ECONNREFUSED` for a REJECT, `ETIMEDOUT` (or the global fetch's
   * `UND_ERR_CONNECT_TIMEOUT`) for a drop. */
  last: string;
  url: string;
  scenario: string;
};

/** Every retry this WORKER's scenarios paid for. Under `--parallel` each worker is its own process
 * and so keeps its own list, which is right: any worker over budget fails the run. */
const routabilityObserved: RoutabilityRetry[] = [];
const routabilitySeen = new Set<string>();

/** Pull the marker's `k=v` tail out of a log line, whatever `kubectl` prefixed it with. `url` is
 * split on the FIRST `=` so a query string survives intact. */
function parseRoutability(text: string, scenario: string): RoutabilityRetry[] {
  const found: RoutabilityRetry[] = [];
  for (const line of text.split("\n")) {
    const at = line.indexOf(ROUTABILITY_MARKER);
    // The logs of a shared Instance hold the lines of the scenarios before this one too. A line
    // carries its pod and its time, so the same line is the same retry.
    if (at < 0 || routabilitySeen.has(line)) continue;
    routabilitySeen.add(line);
    const fields = new Map(
      line
        .slice(at + ROUTABILITY_MARKER.length)
        .trim()
        .split(/\s+/)
        .filter((pair) => pair.includes("="))
        .map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)] as const),
    );
    found.push({
      seat: fields.get("seat") ?? "?",
      attempts: Number(fields.get("attempts") ?? 0),
      ms: Number(fields.get("ms") ?? 0),
      last: fields.get("last") ?? "?",
      url: fields.get("url") ?? "?",
      scenario,
    });
  }
  return found;
}

/** Read this scenario's retries out of the cluster, before the namespace goes. */
async function collectRoutability(world: E2EWorld, scenario: string): Promise<void> {
  // ONE source, not two: `allPodLogs` already enumerates every pod in the namespace — the
  // Orchestrator's, which owns the admission seat, and the Custodian's, whose `harness` container owns
  // the surface seat. Adding `deployment/jr2-orchestrator` beside it would count admissions twice.
  routabilityObserved.push(...parseRoutability(await probe(() => allPodLogs(world)), scenario));
}

/** Everything a failed @kind scenario can still be asked, written to one folder. */
async function dumpKindDiagnostics(world: E2EWorld, scenarioName: string): Promise<void> {
  const slug = scenarioName.replace(/[^A-Za-z0-9]+/g, "-").slice(0, 60);
  const dir = join(FAILURE_DIR, `${world.namespace}-${slug}`);
  await mkdir(dir, { recursive: true });

  const status = await probe(async () => (await world.runCli(["status", world.runId ?? ""])).stdout);
  // The conversation the pod's Harness holds, derived (ADR-0057) rather than read off the status:
  // `jr2 status` reports the RUN's id, which names no conversation. Every kind workflow with a
  // Sandbox invokes its coder from the `workspace()`'s body, so one spelling covers the dump.
  const iid = world.runId ? continuedIid(world.runId, "body", "coder") : undefined;

  // The provider's side, first: how many requests EVER reached this scenario's scripted model, and
  // whether any of them streamed. Zero streaming is the flake's signature — the pod's turn loop
  // never got as far as asking the model anything.
  // A @model scenario has none: a real endpoint answers it (ADR-0066).
  const calls = world.provider?.calls ?? [];
  const files: Array<[string, Promise<string> | string]> = [
    [
      "provider-calls.txt",
      world.provider === undefined
        ? "<unavailable: no scripted provider in this scenario>\n"
        : `${calls.length} request(s), ${calls.filter((c) => c.stream).length} streaming\n` +
          calls
            .map((c) => `#${c.seq} stream=${c.stream} model=${c.model ?? "?"} tools=${c.tools.join(",")}`)
            .join("\n") +
          "\n",
    ],
    // Each request's whole body: a tool's RESULT is visible only here once the Sandbox is reaped.
    ["provider-bodies.jsonl", calls.map((c) => c.raw.replace(/\n/g, " ")).join("\n") + "\n"],
    ["jr2-status.json", status],
    // The run's feed from its start, when the scenario kept it (`recordFeed`): each Effect's output
    // (ADR-0067), such as a push's outcome, reason and stage, which no pod keeps after the reap.
    ["run-feed.txt", world.feed || "<no feed: this scenario kept none>\n"],
    [
      "harness-history.json",
      iid ? probe(() => harnessHistory(world, iid)) : "<no runId to derive a conversation from>\n",
    ],
    ["pods.txt", probe(() => kubectl(world, ["get", "pods", "-o", "wide"]))],
    ["sandboxes.yaml", probe(() => kubectl(world, ["get", SANDBOX_KIND, "-o", "yaml"]))],
    ["events.txt", probe(() => kubectl(world, ["get", "events", "--sort-by=.metadata.creationTimestamp"]))],
    // The Service the Orchestrator dials the Harness through: `phase: Ready` is computed from the
    // POD's readiness, and the EndpointSlice behind the ClusterIP is programmed after that — so
    // what this shows is whether the address the run was handed had a backend at all (ADR-0042).
    ["endpointslices.yaml", probe(() => kubectl(world, ["get", "endpointslices", "-o", "yaml"]))],
    // `--timestamps` is not optional (inside `allPodLogs` too): the Harness's own log is the
    // ADR-0023 conversation projection and carries none of its own, so without them nothing can be
    // ordered against the Orchestrator's lines or the provider's arrival times.
    ["logs.txt", probe(() => allPodLogs(world))],
    [
      "logs-orchestrator.txt",
      probe(() => kubectl(world, ["logs", "--prefix", "--timestamps", "--tail=-1", "deployment/jr2-orchestrator"])),
    ],
  ];
  for (const [name, content] of files) {
    await writeFile(join(dir, name), await content).catch(() => {});
  }
  console.error(`[kind] scenario failed — diagnostics in ${dir}`);
}

// Namespace deletion (World.cleanup) is the real teardown; this only unsticks a Sandbox whose
// finalizer might slow that deletion down after a failed scenario. Registered in this file, which
// Cucumber imports after `hooks.ts`, so (After hooks run in reverse) this runs BEFORE the namespace
// is deleted — and the failure dump's hook, registered after it, runs before this one.
After({ tags: "@kind" }, async function (this: E2EWorld, scenario: ITestCaseHookParameter): Promise<void> {
  // Every scenario, not only the failures: the point of the budget is to see the window being
  // spent while everything still passes. Read-only, and it swallows its own errors — a diagnostic
  // that fails the teardown destroys the evidence it exists to collect.
  await collectRoutability(this, scenario.pickle.name).catch(() => {});
  // The held key is in no log of the namespace — the Custodians' access logs, the Harnesses'
  // printed conversations, the Orchestrator's (ADR-0059). Checked in every scenario, not only the
  // held-secret Rule's: every turn in this tier crosses a Custodian with the key.
  const key = this.providerKey;
  if (key) {
    const logs = await allPodLogs(this).catch(() => "");
    assert.ok(!logs.includes(key), "the provider key reached a pod log in this namespace");
  }
  // A scenario that failed before (or during) the sweep leaves its planted image behind; the next
  // `jr2 gc` collects it either way — a labeled image no root names is exactly what the sweep is
  // for — but the tier must not depend on that to stay clean. Every ref the load added goes, since
  // taking the tag alone is what leaves the bytes behind. `ctr images rm` is delete-if-present.
  if (this.plantedImage) await exec("docker", ["rmi", this.plantedImage]).catch(() => {});
  // The metadata address that the metadata scenario gave to each node's loopback (ADR-0076).
  for (const node of this.metadataNodes ?? []) {
    await exec("docker", ["exec", node, "ip", "addr", "del", "169.254.169.254/32", "dev", "lo"]).catch(() => {});
  }
  for (const [node, refs] of Object.entries(this.plantedRefs ?? {})) {
    if (refs.length === 0) continue;
    await exec("docker", ["exec", node, "ctr", "-n", "k8s.io", "images", "rm", ...refs]).catch(() => {});
  }
  // Not in a shared Instance that goes on: there the run is cancelled, and jr2 takes its Sandbox down
  // itself (`lib/shared-kind.ts`). A Sandbox deleted here would make a live run's Workspace Lost.
  if (!this.runId || (this.tookOver && scenario.result?.status === "PASSED")) return;
  await kubectl(this, ["delete", SANDBOX_KIND, "-l", `jr2.dev/run=${this.runId}`, "--ignore-not-found"]).catch(
    () => {},
  );
});

// The failure dump, for @model scenarios too (ADR-0066): their namespace goes at teardown the same
// way. Registered after the hook above, so (After hooks run in reverse) it reads the cluster before
// that hook deletes the run's Sandboxes, and before `hooks.ts` deletes the namespace. A failed
// @model scenario's dump lands where a @kind one does.
After({ tags: "@kind or @model" }, async function (this: E2EWorld, scenario: ITestCaseHookParameter): Promise<void> {
  if (scenario.result?.status !== "FAILED") return;
  await dumpKindDiagnostics(this, scenario.pickle.name).catch((err: unknown) => {
    console.error(`[kind] diagnostics dump failed:`, err);
  });
});

/**
 * The budget, judged once for the whole worker.
 *
 * Deliberately NOT thrown from the `After` hook above. That hook is what unsticks Sandboxes and
 * removes planted images before the namespace goes, and a throw partway through it would trade a
 * leaked cluster for a clearer error message. Here nothing is left to tear down, the whole
 * distribution is in hand rather than one scenario's slice, and Cucumber still exits non-zero.
 *
 * Empty is the expected result and says nothing: no line means no call ever had to retry.
 */
AfterAll(function (): void {
  if (routabilityObserved.length === 0) return;
  const slowest = routabilityObserved.reduce((a, b) => (b.ms > a.ms ? b : a));
  const busiest = routabilityObserved.reduce((a, b) => (b.attempts > a.attempts ? b : a));
  console.error(
    `[kind] routability: ${routabilityObserved.length} retried call(s), worst ${slowest.ms}ms / ` +
      `${busiest.attempts} attempts\n` +
      routabilityObserved
        .map((r) => `  ${r.seat} attempts=${r.attempts} ms=${r.ms} last=${r.last} — ${r.scenario}`)
        .join("\n"),
  );
  const over =
    (slowest.ms > ROUTABILITY_BUDGET_MS && {
      r: slowest,
      was: `${slowest.ms}ms`,
      budget: `${ROUTABILITY_BUDGET_MS}ms`,
    }) ||
    (busiest.attempts > ROUTABILITY_BUDGET_ATTEMPTS && {
      r: busiest,
      was: `${busiest.attempts} attempts`,
      budget: `${ROUTABILITY_BUDGET_ATTEMPTS} attempts`,
    });
  if (over) {
    throw new Error(
      `routability budget exceeded: the ${over.r.seat} seat spent ${over.was} (budget ${over.budget}, ` +
        `last errno ${over.r.last}) reaching ${over.r.url}. Every scenario may well have PASSED — ADR-0042's ` +
        `retry absorbs this, and a suite that only notices when the 90s window finally closes notices as a ` +
        `mystery. Either this cluster got slower or something upstream of the Service is taking longer to ` +
        `become routable; the window is the last line of defence, not the measurement.`,
    );
  }
});

// --- an http Effect in the Instance Effector (ADR-0068) -------------------------------------------

const ECHO_NAMESPACE = "jr2-e2e-seed";

/** Every form ADR-0068 scrubs for one value: exact, base64 (both alphabets, padded and not), percent, JSON. */
function formsOf(value: string): string[] {
  const raw = Buffer.from(value);
  return [
    value,
    raw.toString("base64"),
    raw.toString("base64").replace(/=+$/, ""),
    raw.toString("base64url"),
    encodeURIComponent(value),
    JSON.stringify(value).slice(1, -1),
  ];
}

/**
 * Where a value leaked into `seen`, or undefined. The value's own forms are not enough: what the
 * Effector BUILT from it — `Bearer <value>`, `bot:<value>`, `/bot<value>/send/…`, `Key <value>` —
 * the echo returns in base64, and base64 of a longer string holds no base64 form of the value
 * alone. So every base64 run in `seen` is decoded, in both alphabets, and every percent-encoded run
 * is decoded, and each result is searched the same way — twice deep, for the echo's base64 of the
 * `Basic <base64(user:password)>` header.
 */
export function leakOf(seen: string, value: string, depth = 0): string | undefined {
  const direct = formsOf(value).find((form) => seen.includes(form));
  if (direct !== undefined) return `a form of it (${direct.length} chars)`;
  if (depth > 2) return undefined;
  const decodedPct = percentDecoded(seen);
  if (decodedPct !== seen) {
    const inner = leakOf(decodedPct, value, depth + 1);
    if (inner) return `percent-encoded: ${inner}`;
  }
  for (const run of seen.match(/[A-Za-z0-9+/_-]{12,}={0,2}/g) ?? []) {
    const decoded = Buffer.from(run.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("latin1");
    const inner = leakOf(decoded, value, depth + 1);
    if (inner) return `base64 (${run.length} chars) of ${inner}`;
  }
  return undefined;
}

function percentDecoded(s: string): string {
  return s.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}

/** Start `called` in a mode, with a marker of this scenario's own that the echo counts. */
When(
  "I start the {string} workflow in mode {string} detached",
  async function (this: E2EWorld, wf: string, mode: string): Promise<void> {
    this.marker = `m-${randomBytes(6).toString("hex")}`;
    await this.runCli(["run", wf, "--detach", "--input", JSON.stringify({ mode, marker: this.marker })]);
    this.runId = this.resultJson<{ runId: string }>().runId;
    this.recordFeed(this.runId);
  },
);

/** The run's final output — the http Effect's — waited for long enough to outlast a slow call and
 * a restart or a rollout under it. */
export async function httpOutput(world: E2EWorld): Promise<Record<string, unknown>> {
  let last: WsStatus | undefined;
  for (const deadline = Date.now() + 360_000; Date.now() < deadline; await sleep(500)) {
    last = await wsStatus(world);
    if (isSettled(last.status)) break;
  }
  assert.equal(last?.status, "done", `the run settled ${last?.status} (${JSON.stringify(last?.context)})`);
  return (last!.context.output ?? {}) as Record<string, unknown>;
}

Then("the http Effect's answer is a response from the echo", async function (this: E2EWorld): Promise<void> {
  const output = await httpOutput(this);
  assert.equal(output.outcome, "response", JSON.stringify(output));
  assert.equal(output.status, 200);
  assert.equal(typeof output.body, "string", "a text body comes back, bounded and scrubbed");
});

/**
 * The scrubbing proof (ADR-0068): the echo returned every header and the url in every encoding, and not one form of the
 * value is in what came back — the run's snapshot (`jr2 status`), its feed, the answer's headers.
 * What came back names the secret instead.
 */
Then(
  "no form of the echo token reached the run, and the answer names it {string}",
  async function (this: E2EWorld, named: string): Promise<void> {
    assert.ok(this.echoToken, "setupKind made this scenario's echo token");
    const output = await httpOutput(this);
    const status = await this.runCli(["status", this.runId!]);
    const seen = JSON.stringify(output) + status.stdout;
    const leak = leakOf(seen, this.echoToken);
    assert.equal(leak, undefined, `the echo token reached the run: ${leak}`);
    assert.ok(String(output.body).includes(named), `the answer names the secret ${named}: ${String(output.body)}`);
    const headers = (output.headers ?? {}) as Record<string, string>;
    assert.ok(
      !headers["x-echo-authorization"]?.includes(this.echoToken),
      "the echoed Authorization header is scrubbed",
    );
  },
);

/** What an operator reads of the run (ADR-0009): its feed, and its kept conversations as `jr2 logs`
 * prints them. The feed is the one that the start step kept from the run's start (`recordFeed`),
 * with each line of each Effect, and what `jr2 watch --json` says after the run. That verb alone
 * shows no leak: on an ended run it replays the last status and no line of an Effect. */
export async function operatorReads(world: E2EWorld): Promise<{ feed: string; conversations: string }> {
  const feed = await world.runCli(["watch", world.runId!, "--json"]);
  assert.equal(feed.code, 0, `jr2 watch failed: ${feed.stderr}`);
  const conversations = await world.runCli(["logs", world.runId!]);
  assert.equal(conversations.code, 0, `jr2 logs failed: ${conversations.stderr}`);
  for (let i = 0; i < 60 && !world.feed.includes("<the feed ended>"); i++) await sleep(250);
  assert.match(world.feed, /<the feed ended>/, "the scenario kept the run's feed, from its start to its end");
  return { feed: world.feed + feed.stdout + feed.stderr, conversations: conversations.stdout + conversations.stderr };
}

Then("the run's feed carries no form of the echo token", async function (this: E2EWorld): Promise<void> {
  assert.ok(this.echoToken);
  const { feed, conversations } = await operatorReads(this);
  const leak = leakOf(feed, this.echoToken);
  assert.equal(leak, undefined, `the echo token reached the feed: ${leak}`);
  const kept = leakOf(conversations, this.echoToken);
  assert.equal(kept, undefined, `the echo token reached a kept conversation: ${kept}`);
});

/** The Agent's half of the scrubbing proof: the tool result the MODEL read on the next request carries the named
 * secret and no form of its value. */
Then(
  "the model was shown the echo's answer with the token named {string} and no form of its value",
  async function (this: E2EWorld, named: string): Promise<void> {
    assert.ok(this.provider && this.echoToken);
    const provider = this.provider;
    for (let i = 0; i < 240 && !provider.calls.some((c) => c.stream && c.raw.includes(named)); i++) await sleep(500);
    assert.ok(
      provider.calls.some((c) => c.stream && c.raw.includes(named)),
      `no provider request carried ${named}`,
    );
    for (const call of provider.calls) {
      const leak = leakOf(call.raw, this.echoToken);
      assert.equal(leak, undefined, `the echo token reached the model: ${leak}`);
    }
  },
);

/** How many requests carrying this scenario's marker the echo received — asked inside its pod. */
export async function echoCount(world: E2EWorld): Promise<number> {
  const { stdout } = await exec("kubectl", [
    "--namespace",
    ECHO_NAMESPACE,
    "exec",
    "deploy/echo",
    "--",
    "wget",
    "-qO-",
    `http://127.0.0.1:8080/count/${world.marker}`,
  ]);
  return Number(stdout.trim());
}

Then("the echo has received the run's call", async function (this: E2EWorld): Promise<void> {
  for (const deadline = Date.now() + 240_000; Date.now() < deadline; ) {
    if ((await echoCount(this)) >= 1) return;
    await sleep(500);
  }
  throw new Error(`the echo never received a request for ${this.marker}`);
});

Then("the echo received the run's call exactly once", async function (this: E2EWorld): Promise<void> {
  assert.equal(await echoCount(this), 1, "one send, across what restarted");
});

/** An Open secret bound by the composer (ADR-0054): the echo answers each header it received, and the
 * Effector scrubs out of the answer the Authorization value it built from the bound secret, whole
 * (ADR-0068) — so an Authorization line that is `[secret:echo-token]`, raw, is the header that
 * carried that very secret: the `Bearer` it wrote is inside what was replaced. A header the Effector
 * did not build from it would come back as it was. */
Then(
  "the echo received the bound secret as the Bearer in its Authorization header",
  async function (this: E2EWorld): Promise<void> {
    const output = await httpOutput(this);
    assert.match(
      String(output.body),
      /^header authorization raw \[secret:echo-token\]$/m,
      `the echo saw the bound secret as the Bearer: ${String(output.body)}`,
    );
    assert.equal(await echoCount(this), 1, "one send");
  },
);

/** The other half of "a secret reaches only the pods that name it" (ADR-0068): the bound secret is
 * no file and no env of a place where an Agent's work runs, read while the run is live — the
 * `sandbox` container of the run's Sandbox, where Workspace code runs, and the `harness` container
 * of its Workspace's Custodian (ADR-0054, ADR-0076). */
Then(
  "the echo token is nowhere in the harness container of the Workspace's Custodian or in its Sandbox",
  { timeout: 300_000 },
  async function (this: E2EWorld): Promise<void> {
    assert.ok(this.echoToken, "setupKind made this scenario's echo token");
    await assertNotInWorkspace(this, "the echo token", this.echoToken);
  },
);

/** The Instance Harness is the `harness` container of the Instance Custodian. Its Instance Effector,
 * the `effector` container of the same pod, holds the token; the two share no volume and no process
 * namespace (ADR-0005, ADR-0068). */
Then(
  "the echo token is nowhere in the harness container of the Instance Custodian",
  { timeout: 300_000 },
  async function (this: E2EWorld): Promise<void> {
    assert.ok(this.echoToken, "setupKind made this scenario's echo token");
    const pod = await instanceCustodianPod(this);
    const out = await scanFor(this, pod, "harness", this.echoToken);
    assert.equal(out, "CLEAN", `the echo token is in the harness container of ${pod}: ${out}`);
  },
);

/** An Orchestrator restart with no Sandbox to capture first: the Effect runs in the Effector. */
When("the orchestrator restarts while the Effect runs", async function (this: E2EWorld): Promise<void> {
  await scaleOrchestrator(this, 0);
  await scaleOrchestrator(this, 1);
});

/** A rollout of the Instance Custodian, whose `effector` container is the Instance Effector: one pod
 * of one replica (ADR-0068). The old pod's Effector gets SIGTERM, refuses a new start, finishes the
 * Effect in flight and stays until its outcome is read; its grace is the longest Effect timeout
 * plus 30 s. Not waited on here: the run's answer is what the scenario reads. */
When("the Instance Custodian rolls out", async function (this: E2EWorld): Promise<void> {
  await kubectl(this, ["rollout", "restart", `statefulset/${INSTANCE_CUSTODIAN}`]);
});

Then("the Instance Custodian's rollout completes", async function (this: E2EWorld): Promise<void> {
  await kubectl(this, ["rollout", "status", `statefulset/${INSTANCE_CUSTODIAN}`, "--timeout=300s"]);
});

// --- a dispatch from the Instance Effector (ADR-0071) ----------------------------------------------

/** A run as `jr2 status` and `jr2 runs` print it, with what ADR-0071 adds. */
type DispatchRun = {
  runId: string;
  workflow: string;
  status: string;
  output?: Record<string, unknown>;
  dispatchedBy?: { run: string; slot: string; effect?: string; depth: number; instance?: string };
};

/** The run the `dispatched` workflow started, once a step has found it. */
const dispatchedCallee = new WeakMap<E2EWorld, string>();

/**
 * The scenario's namespace holds the `jr2-instance` Secret before `jr2 up`, with the Instance token
 * set to this scenario's `self-token` (`kind-instance/jr2.config.ts`): `jr2 up` keeps a token it
 * finds and mints the rest, so the token the `dispatched` workflow's target names IS this
 * Instance's. Created, not applied: `jr2 up` writes the Secret whole after this, and owns it.
 */
Given("this scenario's self-token is the Instance token", async function (this: E2EWorld): Promise<void> {
  assert.ok(this.namespace && this.selfToken, "setupKind made this scenario's namespace and self-token");
  const objects = {
    apiVersion: "v1",
    kind: "List",
    items: [
      { apiVersion: "v1", kind: "Namespace", metadata: { name: this.namespace } },
      {
        apiVersion: "v1",
        kind: "Secret",
        metadata: { name: "jr2-instance", namespace: this.namespace },
        data: { JR2_INSTANCE_TOKEN: Buffer.from(this.selfToken).toString("base64") },
      },
    ],
  };
  await kubectlInput(this, ["create", "-f", "-"], JSON.stringify(objects));
});

/** The callee is live while its slow call runs, and names its caller: the run, the slot, the depth,
 * and an Instance the callee's Orchestrator could not verify, because the start came by its door. */
Then("the dispatched run names its caller from another Instance", async function (this: E2EWorld): Promise<void> {
  let found: DispatchRun | undefined;
  for (let i = 0; i < 120 && !found; i++) {
    const r = await this.runCli(["runs"]);
    assert.equal(r.code, 0, `jr2 runs failed: ${r.stderr}`);
    const mine = this.resultJson<DispatchRun[]>().filter((run) => run.dispatchedBy?.run === this.runId);
    assert.ok(mine.length <= 1, `one dispatch is one run: ${JSON.stringify(mine)}`);
    found = mine[0];
    if (!found) await sleep(500);
  }
  assert.ok(found, `no live run names ${this.runId} as its dispatcher`);
  assert.equal(found.workflow, "called");
  assert.equal(found.dispatchedBy?.slot, "call");
  assert.equal(found.dispatchedBy?.depth, 1, "the caller sent its own depth, and the host added one");
  assert.ok(found.dispatchedBy?.instance, "a start by the door names the caller's Instance, as opaque text");
  dispatchedCallee.set(this, found.runId);
});

Then(
  "the dispatch settled with the dispatched run, which ended {string}",
  { timeout: 300_000 },
  async function (this: E2EWorld, status: string): Promise<void> {
    const callee = dispatchedCallee.get(this);
    assert.ok(callee, "the dispatched run was found before the restart");
    let caller: DispatchRun | undefined;
    for (let i = 0; i < 480; i++) {
      const r = await this.runCli(["status", this.runId!]);
      assert.equal(r.code, 0, `jr2 status failed: ${r.stderr}`);
      caller = this.resultJson<DispatchRun>();
      if (caller.status !== "active" && caller.status !== "live") break;
      await sleep(500);
    }
    assert.equal(caller?.status, "done", `the caller settled ${caller?.status}: ${JSON.stringify(caller)}`);
    const output = caller.output ?? {};
    assert.equal(output.outcome, "settled", JSON.stringify(output));
    assert.equal(output.run, callee, "the poll followed the run the start began, across the restart");
    assert.equal(output.status, status, "the callee's status, in the store's words");
    assert.equal(
      (output.output as { outcome?: string } | undefined)?.outcome,
      "response",
      "the callee Machine's output — its http Effect's answer — came back through the poll",
    );
  },
);

// --- the Effector of the Workspace's Custodian, and Command pods (ADR-0067, ADR-0068) --------------

/** The pods of the run's Ready Workspace, read off its Workspace object (ADR-0001): its Sandbox's
 * pod, its Custodian's pod, and the pair's id, which is the `jr2.dev/pair` label of both. Of a run
 * that makes a new Workspace for each try, the one made last. */
type LiveWorkspace = { name: string; pair: string; sandboxPod: string; custodianPod: string };

export async function liveWorkspace(world: E2EWorld, ms = 240_000): Promise<LiveWorkspace> {
  let last: WorkspaceView[] = [];
  for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(1000)) {
    last = await workspacesOf(world);
    for (const w of last) {
      const custodianPod = w.custodian.pod?.name;
      if (w.phase !== "Ready" || !custodianPod) continue;
      const pair = (
        await kubectl(world, ["get", "pod", custodianPod, "-o", "jsonpath={.metadata.labels.jr2\\.dev/pair}"])
      ).trim();
      assert.ok(pair, `the Custodian pod ${custodianPod} has the pair's label`);
      return { name: w.name, pair, sandboxPod: w.sandbox.pod?.name ?? w.name, custodianPod };
    }
  }
  throw new Error(
    `no Workspace object of run ${world.runId} became Ready (last: ${JSON.stringify(
      last.map((w) => ({ name: w.name, phase: w.phase, message: w.message })),
    )})`,
  );
}

/** A pod as these steps read it: its labels, containers, volumes and DNS. */
type PodSpecView = {
  metadata: { name: string; labels?: Record<string, string> };
  spec: {
    containers: Array<{ name: string; volumeMounts?: Array<{ name: string; mountPath?: string }> }>;
    volumes?: Array<{
      name: string;
      secret?: { secretName?: string };
      projected?: { sources?: Array<{ secret?: { name?: string } }> };
    }>;
    dnsPolicy?: string;
    dnsConfig?: { nameservers?: string[]; searches?: string[] };
  };
};

export async function podSpec(world: E2EWorld, pod: string): Promise<PodSpecView> {
  return JSON.parse(await kubectl(world, ["get", "pod", pod, "-o", "json"])) as PodSpecView;
}

/** The Secrets that a pod's volumes name, plain or projected. */
export function secretsOfVolumes(volumes: PodSpecView["spec"]["volumes"]): string[] {
  return (volumes ?? []).flatMap((v) => [
    ...(v.secret?.secretName ? [v.secret.secretName] : []),
    ...(v.projected?.sources ?? []).flatMap((s) => (s.secret?.name ? [s.secret.name] : [])),
  ]);
}

/** The Effector of a Sandbox's Custodian (ADR-0005, ADR-0068): the `effector` container of the
 * Workspace's Custodian pod, outside every Sandbox. The Sandbox pod has no `effector` container, and
 * it mounts no volume of the Effector and no Secret that the Effector mounts ("It mounts nothing of
 * the Sandbox", and the Sandbox nothing of it). */
Then(
  "the Workspace's Custodian pod has its Effector, and the Sandbox pod has none",
  async function (this: E2EWorld): Promise<void> {
    const ws = await liveWorkspace(this);
    const custodian = await podSpec(this, ws.custodianPod);
    const custodianNames = custodian.spec.containers.map((c) => c.name);
    assert.ok(custodianNames.includes("effector"), `the Custodian pod has no effector: ${custodianNames.join(", ")}`);
    const sandbox = await podSpec(this, ws.sandboxPod);
    const sandboxNames = sandbox.spec.containers.map((c) => c.name);
    assert.ok(!sandboxNames.includes("effector"), `the Sandbox pod has an effector: ${sandboxNames.join(", ")}`);
    const effector = custodian.spec.containers.find((c) => c.name === "effector")!;
    const effectorVolumes = new Set((effector.volumeMounts ?? []).map((m) => m.name));
    const effectorSecrets = secretsOfVolumes((custodian.spec.volumes ?? []).filter((v) => effectorVolumes.has(v.name)));
    for (const v of sandbox.spec.volumes ?? []) {
      assert.ok(!/^effect(or)?-/.test(v.name), `the Sandbox pod has the Effector's volume ${v.name}`);
    }
    const shared = secretsOfVolumes(sandbox.spec.volumes).filter((s) => effectorSecrets.includes(s));
    assert.deepEqual(shared, [], "the Sandbox pod mounts no Secret that the Effector mounts");
  },
);

/** An Effector holds each Effect secret as its value, in `/run/jr2/secrets/<name>`, and no Stand-in
 * (ADR-0068): no Workspace code runs in it. The Sandbox, where Workspace code runs, holds the value
 * in no env and no file. The file is compared here, and its text is never printed. */
Then(
  "the Effector holds the bearer's value, and no env and no file of the Sandbox holds it",
  { timeout: 300_000 },
  async function (this: E2EWorld): Promise<void> {
    assert.ok(this.echoBearer, "setupKind made this scenario's bearer");
    const ws = await liveWorkspace(this);
    const file = await kubectl(this, [
      "exec",
      `pod/${ws.custodianPod}`,
      "-c",
      "effector",
      "--",
      "cat",
      "/run/jr2/secrets/echo-bearer",
    ]);
    assert.ok(file.replace(/\r?\n$/, "") === this.echoBearer, "the Effector's file of echo-bearer is its value");
    const out = await kubectlInput(
      this,
      ["exec", "-i", `pod/${ws.sandboxPod}`, "-c", SANDBOX_CONTAINER, "--", SANDBOX_NODE, "-e", KEY_SCAN],
      this.echoBearer,
    );
    assert.equal(out.trim(), "CLEAN", `the Sandbox holds the bearer's value: ${out}`);
  },
);

/** The echo answers each header it got, and the Effector scrubs out of the answer each secret it
 * holds and the Authorization value that it built, whole (ADR-0068). So the raw Authorization line
 * `[secret:echo-bearer]` proves only that the header was the value that the Effector built from
 * the bearer. The echo's sha256 of the header is no goal of scrubbing and comes back as it is: it is
 * the hash of `Bearer <the bearer's value>`, so that value went on the wire. No form of the value
 * comes back. */
Then(
  "the file-body http's answer is a response from the echo, whose body is the committed file",
  async function (this: E2EWorld): Promise<void> {
    const output = await httpOutput(this);
    assert.equal(output.outcome, "response", JSON.stringify(output));
    assert.equal(output.status, 200);
    assert.match(String(output.body), /\nbody report of the run\n/, "the Worktree file was the body");
    assert.match(
      String(output.body),
      /^header authorization raw \[secret:echo-bearer\]$/m,
      `the echo got the bearer as the Authorization that the Effector built: ${String(output.body)}`,
    );
    assert.ok(this.echoBearer);
    const sent = /^header authorization sha256 ([0-9a-f]{64})$/m.exec(String(output.body))?.[1];
    assert.equal(
      sent,
      createHash("sha256").update(`Bearer ${this.echoBearer}`).digest("hex"),
      "the Authorization on the wire is Bearer and the bearer's value",
    );
    const leak = leakOf(JSON.stringify(output), this.echoBearer);
    assert.equal(leak, undefined, `the bearer's value came back: ${leak}`);
    assert.equal(await echoCount(this), 1, "one send");
  },
);

/** The `shared` workflow's output: the command's answer, and the upload's. The upload's body is
 * report.txt, which the editor joined from the command's data.txt and the writer's notes.md — so
 * both lines in it are the claim that one `/work` held every step's file. */
Then(
  "the upload holds the command's line and the writer's, and the command ran in the shared folder",
  async function (this: E2EWorld): Promise<void> {
    const output = (await httpOutput(this)) as {
      prepared?: { outcome?: string; code?: number; stdout?: string };
      upload?: { outcome?: string; status?: number; body?: string };
    };
    assert.equal(output.prepared?.outcome, "exited", JSON.stringify(output));
    assert.equal(output.prepared?.code, 0);
    assert.equal(output.prepared?.stdout, "/work\n", "the command's cwd is the folder the steps share");
    assert.equal(output.upload?.outcome, "response", JSON.stringify(output));
    assert.equal(output.upload?.status, 200);
    assert.match(String(output.upload?.body), /\nbody from the command\nwritten by the coder\n/);
  },
);

Then(
  "the credentialed command read its secret from env and from its file, and its output names it",
  async function (this: E2EWorld): Promise<void> {
    const output = (await httpOutput(this)) as { outcome?: string; code?: number; stdout?: string; dirty?: boolean };
    assert.equal(output.outcome, "exited", JSON.stringify(output));
    assert.equal(output.code, 0);
    assert.match(output.stdout ?? "", /env=\[secret:echo-token\]\nfile=\[secret:echo-token\]\n/);
    assert.ok(this.echoToken);
    assert.equal(leakOf(JSON.stringify(output), this.echoToken), undefined, "no form of the token came back");
    const { feed, conversations } = await operatorReads(this);
    assert.equal(leakOf(feed, this.echoToken), undefined, "the feed holds no form of it");
    assert.equal(leakOf(conversations, this.echoToken), undefined, "no kept conversation holds a form of it");
  },
);

Then(
  "the credentialed command saw the commit and not the edit, and says dirty",
  async function (this: E2EWorld): Promise<void> {
    const output = (await httpOutput(this)) as { outcome?: string; stdout?: string; dirty?: boolean };
    assert.equal(output.outcome, "exited", JSON.stringify(output));
    assert.match(output.stdout ?? "", /report of the run\n$/, "the pinned commit's file");
    assert.doesNotMatch(output.stdout ?? "", /edited, not committed/);
    assert.equal(output.dirty, true);
  },
);

/** The Effector's private key, as the Effector of the Workspace's Custodian holds it: a file of its
 * own memory volume, which it made at its first start (ADR-0068). Read while the Workspace is live,
 * and never printed. */
const EFFECTOR_KEY_FILE = "/var/run/jr2/keys/effector.key";

export async function effectorKeyOf(world: E2EWorld, custodianPod: string): Promise<string> {
  const pem = await kubectl(world, ["exec", `pod/${custodianPod}`, "-c", "effector", "--", "cat", EFFECTOR_KEY_FILE]);
  assert.match(pem, /-----BEGIN PRIVATE KEY-----/, "the Effector's key file is a PKCS#8 PEM");
  return pem;
}

/** The base64 body of a PEM: the key's own bytes, in the form that a file or an env would hold. */
export const pemBody = (pem: string): string =>
  pem
    .split("\n")
    .filter((l) => l.trim() !== "" && !l.startsWith("-----"))
    .join("");

/** The Command objects of the run, read by the Orchestrator's own reader (ADR-0068). */
export async function commandsOf(world: E2EWorld): Promise<CommandView[]> {
  assert.ok(world.runId, "a runId was carried from a prior step");
  const out = await kubectl(world, ["get", "commands.jr2.dev", "-l", `jr2.dev/run=${world.runId}`, "-o", "json"]);
  const items = (JSON.parse(out) as { items?: unknown[] }).items ?? [];
  return items.map((o) => commandView(o)).filter((v): v is CommandView => v !== undefined);
}

/** The pod of the run's Running Command object. */
export async function runningCommandPod(world: E2EWorld): Promise<string> {
  let last: unknown;
  for (const deadline = Date.now() + 240_000; Date.now() < deadline; await sleep(1000)) {
    const commands = await commandsOf(world);
    last = commands.map((c) => ({ name: c.name, phase: c.phase }));
    const running = commands.find((c) => c.phase === "Running");
    if (running) return running.pod?.name ?? running.name;
  }
  throw new Error(`no Command object of run ${world.runId} became Running (last: ${JSON.stringify(last)})`);
}

/** The Effector's key of the `key` scenario, read while its Workspace was live. */
const effectorKeys = new WeakMap<E2EWorld, string>();

/** ADR-0068: a credentialed command's pod "holds the secrets that its command names, and no other":
 * no key of jr2's and no other Effect secret. The body holds a second credentialed command of the
 * same Workspace on its `cut` Gate (`effected.ts`), so its Command pod is live; the scan runs in its
 * `command` container with the image's own node. Then the step answers the two Gates. */
Then(
  "the credentialed command's Command pod holds no key of jr2's and no secret that the command does not name",
  { timeout: 600_000 },
  async function (this: E2EWorld): Promise<void> {
    assert.ok(this.echoBearer, "setupKind made this scenario's bearer");
    const cut = await gateOpen(this, "cut");
    const ws = await liveWorkspace(this);
    const key = await effectorKeyOf(this, ws.custodianPod);
    effectorKeys.set(this, key);
    const pod = await runningCommandPod(this);
    const out = await scanFor(this, pod, "command", pemBody(key), this.echoBearer);
    assert.equal(
      out,
      "CLEAN",
      `the Command pod ${pod} holds the Effector's key (#0) or the bearer, which the command does not name (#1): ${out}`,
    );
    const r = await this.runCli(["send", this.runId!, "--gate", cut, "--event", "go"]);
    assert.equal(r.code, 0, `jr2 send failed: ${r.stderr}`);
    const after = await gateOpen(this, "after");
    const r2 = await this.runCli(["send", this.runId!, "--gate", after, "--event", "go"]);
    assert.equal(r2.code, 0, `jr2 send failed: ${r2.stderr}`);
  },
);

/** The child of the child read the Effector's key at the path where the Effector holds it, and the
 * Command pod has no such file (ADR-0068: the program "cannot read another secret, a key of jr2's").
 * The key, read while the run was live, is looked for in the answer, the feed and the kept
 * conversations, in each of its forms. */
Then(
  "the credentialed command found no Effector's key to read, and the answer holds no form of it",
  async function (this: E2EWorld): Promise<void> {
    const key = effectorKeys.get(this);
    assert.ok(key, "the Effector's key was read while the run was live");
    const output = (await httpOutput(this)) as { outcome?: string; code?: number; stderr?: string };
    assert.equal(output.outcome, "exited", JSON.stringify(output));
    assert.notEqual(output.code, 0, JSON.stringify(output));
    assert.match(output.stderr ?? "", /No such file or directory/, JSON.stringify(output));
    for (const value of [key.trim(), pemBody(key)]) {
      assert.equal(leakOf(JSON.stringify(output), value), undefined, "the answer holds no form of the key");
      const { feed, conversations } = await operatorReads(this);
      assert.equal(leakOf(feed, value), undefined, "the feed holds no form of it");
      assert.equal(leakOf(conversations, value), undefined, "no kept conversation holds a form of it");
    }
  },
);

// --- a push from the Effector of the Workspace's Custodian (ADR-0067, ADR-0068) --------------------

/**
 * The scenario's namespace holds the two Secrets the push remote's `git.credentials` entry names
 * (`kind-instance/jr2.config.ts`): the deploy key the seed's sshd authorizes, with its known_hosts
 * line, and the signing key. Written before `jr2 up`, which then finds the deploy key and
 * generates none; read from the seed, which made them in-cluster.
 */
/**
 * The Secrets that the kind config names for its push remotes, from the seed's keys: the deploy key,
 * and the key that the Workspace's Effector signs with, for ssh or for GPG. Written before `jr2 up`,
 * which generates a deploy key when there is none. Server-side, because a client-side apply copies
 * each value into an annotation (ADR-0059). `sign` is an ssh signing key in place of the seed's.
 */
async function trustPushKeys(
  world: E2EWorld,
  signers: Array<"ssh" | "gpg">,
  sign?: { identity: string; "identity.pub": string },
): Promise<void> {
  await ensureSeed();
  const keys = await seedKeys();
  assert.ok(world.namespace, "a @kind scenario has its namespace set in setupKind");
  const secret = (name: string, stringData: Record<string, string>) => ({
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name, namespace: world.namespace },
    stringData,
  });
  const items: unknown[] = [
    { apiVersion: "v1", kind: "Namespace", metadata: { name: world.namespace } },
    secret("jr2-e2e-push-key", { identity: keys.deploy, "identity.pub": keys.deployPub, known_hosts: keys.knownHosts }),
  ];
  if (signers.includes("ssh")) {
    items.push(secret("jr2-e2e-sign-key", sign ?? { identity: keys.sign, "identity.pub": keys.signPub }));
  }
  if (signers.includes("gpg")) items.push(secret("jr2-e2e-gpg-key", { "private.asc": await scenarioGpgKey() }));
  await kubectlInput(
    world,
    ["apply", "--server-side", "-f", "-"],
    JSON.stringify({ apiVersion: "v1", kind: "List", items }),
  );
}

// The converge of a shared Instance wrote both signers' keys already ("the kind instance is serving").
Given("the seed's push remote trusts this scenario's keys", async function (this: E2EWorld): Promise<void> {
  if (!this.sharesKind) await trustPushKeys(this, ["ssh"]);
});

/** The Secret starts with a key that the remote does not trust, so a push that verifies used the key
 * that replaced it. */
Given(
  "the seed's push remote trusts this scenario's keys, but for a signing key that is not rotated yet",
  async function (this: E2EWorld): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), "jr2-e2e-sign-"));
    try {
      const file = join(dir, "sign");
      await promisify(execFile)("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "old@jr2.test", "-f", file]);
      const [identity, pub] = await Promise.all([readFile(file, "utf8"), readFile(`${file}.pub`, "utf8")]);
      await trustPushKeys(this, ["ssh"], { identity, "identity.pub": pub });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

/** The kubelet writes the new value into the mount of the live pod at its next sync, in about a
 * minute, and the Effector says in its log that it read it (ADR-0068): the name, never the value. */
When(
  "the signing key is rotated in its Secret, and the Workspace's Effector reads it",
  async function (this: E2EWorld): Promise<void> {
    const { custodianPod } = await liveWorkspace(this);
    await openGate(this);
    await trustPushKeys(this, ["ssh"]);
    const reload = /^jr2\.effector action=reload .*sign\.identity/m;
    const logs = () => kubectl(this, ["logs", `pod/${custodianPod}`, "-c", "effector"]);
    let log = await logs();
    for (let i = 0; i < 200 && !reload.test(log); i++) {
      await sleep(1_000);
      log = await logs();
    }
    assert.match(log, reload, "the Effector never read the rotated key");
    assert.doesNotMatch(log, /PRIVATE KEY/, "the log holds no key");
  },
);

type PushOut = {
  outcome?: string;
  published?: string;
  source?: string;
  via?: string;
  newCommits?: number;
  sync?: string;
  syncReason?: string;
  reason?: string;
};
type PushedRun = {
  first: PushOut | null;
  second: PushOut | null;
  before: { stdout?: string } | null;
  after: { stdout?: string } | null;
};

Then(
  "the signed push published signed copies on the remote, which verify with the signer's key",
  async function (this: E2EWorld): Promise<void> {
    const run = (await httpOutput(this)) as unknown as PushedRun;
    const first = run.first;
    assert.equal(first?.outcome, "pushed", JSON.stringify(run));
    assert.ok(first.published && first.source && first.published !== first.source, "a signed copy, a new id");
    // Counted against the remote's branch and the node's Repo cache (ADR-0067): the signed copy is new.
    assert.ok((first.newCommits ?? 0) >= 1, `the push says a new commit went out: ${JSON.stringify(first)}`);
    assert.equal(await pushRemoteTip(`pushed-${this.marker}`), first.published, "the remote holds the signed commit");
    const verified = await verifyOnPushRemote(first.published);
    assert.ok(verified.verified, `the commit does not verify with the allowed signer: ${verified.out}`);
    assert.equal(
      verified.who,
      "jr2 e2e <e2e@jr2.test>|jr2 e2e signer <signer@jr2.test>",
      "author the Agent's, committer the signer's",
    );
  },
);

/** The sync (ADR-0067): the Agent's branch is the signed commit now, and the Worktree it looks at
 * is as it was — the same status, the same files, HEAD still the branch. */
Then(
  "the sync moved the Agent's branch to the signed commit, and its files, index and HEAD did not change",
  async function (this: E2EWorld): Promise<void> {
    const run = (await httpOutput(this)) as unknown as PushedRun;
    assert.equal(run.first?.sync, "synced", JSON.stringify(run.first));
    const [statusBefore, filesBefore] = (run.before?.stdout ?? "").split("--\n");
    const [statusAfter, filesAfter, headAfter] = (run.after?.stdout ?? "").split("--\n");
    assert.ok(
      statusBefore && statusBefore.includes("notes.txt"),
      `the edit and the untracked file were there: ${run.before?.stdout}`,
    );
    assert.equal(statusAfter, statusBefore, "git status did not change");
    assert.equal(filesAfter, filesBefore, "the files did not change");
    const [head, symbolic] = (headAfter ?? "").trim().split("\n");
    assert.equal(head, run.first?.published, "HEAD resolves to the signed commit");
    assert.equal(symbolic, `refs/heads/pushed-${this.marker}`, "HEAD is still the branch");
  },
);

Then(
  "the push after the rewrite is diverged, and the remote still holds the first push",
  async function (this: E2EWorld): Promise<void> {
    const run = (await httpOutput(this)) as unknown as PushedRun;
    assert.equal(run.first?.outcome, "pushed", JSON.stringify(run));
    assert.equal(run.second?.outcome, "diverged", JSON.stringify(run.second));
    assert.equal(await pushRemoteTip(`pushed-${this.marker}`), run.first?.published, "nothing was pushed");
  },
);

/** The container of the Sandbox Image in a Sandbox's pod (ADR-0005): the guest agent runs there, and
 * each program of an Agent. The Harness is not in this pod: it is the `harness` container of the
 * Workspace's Custodian pod (ADR-0068). */
export const SANDBOX_CONTAINER = "sandbox";

/** git as a `kubectl exec` runs it in the `sandbox` container: the exec's user may not own the
 * Worktree's files, so git needs `safe.directory` (as proto.steps.ts does). */
export const SANDBOX_GIT: readonly string[] = ["git", "-c", "safe.directory=*"];

/** The same `safe.directory` for each git of a shell script in the `sandbox` container: git reads
 * `GIT_CONFIG_*` as config of the command line. */
export const SANDBOX_GIT_ENV = "export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0='*'";

/** Run `argv` in the `sandbox` container of the run's Ready Sandbox, and give its stdout. */
export async function sandboxExec(world: E2EWorld, argv: readonly string[], pod?: string): Promise<string> {
  return kubectl(world, ["exec", `pod/${pod ?? (await sandboxPodOf(world))}`, "-c", SANDBOX_CONTAINER, "--", ...argv]);
}

/** The pod of the run's Ready Sandbox. Of a run that makes a new Sandbox for each try, the Sandbox
 * made last: the pod of an earlier try can still be Ready while it goes. */
export async function sandboxPodOf(world: E2EWorld): Promise<string> {
  let podName: string | undefined;
  for (let i = 0; i < 240 && podName === undefined; i++) {
    const ready = (await sandboxesFor(world))
      .filter((sb) => sandboxPhase(sb) === "Ready")
      .sort(
        (a, b) => Date.parse(b.metadata.creationTimestamp ?? "") - Date.parse(a.metadata.creationTimestamp ?? ""),
      )[0];
    // agent-sandbox gives the pod the Sandbox's name (ADR-0001).
    podName = ready?.metadata.name;
    if (podName === undefined) await sleep(500);
  }
  assert.ok(podName, "the run's Sandbox never reported its pod");
  return podName;
}

/** Releases the file-body http the body holds on its `hold` Gate. */
async function releaseHeld(world: E2EWorld): Promise<void> {
  const gate = await openGate(world);
  const r = await world.runCli(["send", world.runId!, "--gate", gate.gate, "--event", "go"]);
  assert.equal(r.code, 0, `jr2 send failed: ${r.stderr}`);
}

When("the held Effect is released", async function (this: E2EWorld): Promise<void> {
  await releaseHeld(this);
});

// --- a stopped state stops its credentialed command (ADR-0067, ADR-0068) ----------------------

/** The processes of the Command pod's `command` container whose argv is the `effected` workflow's
 * `sleep 7213`, or undefined when the pod is gone. The pattern is `721[3]`, so the grep that reads
 * `/proc` never matches itself. Only the errors of a pod that is gone or has ended count as gone. An
 * exec that ends with 137 was killed with the container, which ended while the exec ran: that is no
 * answer, so the step asks again, and the next one says that the pod has ended. */
async function lingering(world: E2EWorld, pod: string, tries = 20): Promise<string[] | undefined> {
  try {
    const out = await kubectl(world, [
      "exec",
      `pod/${pod}`,
      "-c",
      "command",
      "--",
      "sh",
      "-c",
      "grep -l '721[3]' /proc/[0-9]*/cmdline 2>/dev/null || true",
    ]);
    return out.split("\n").filter((line) => line.trim() !== "");
  } catch (err) {
    const text = String((err as { stderr?: string }).stderr ?? err);
    if (/NotFound|not found|completed pod|container not found|is not running/i.test(text)) return undefined;
    if (tries > 1 && /exit code 137/.test(text)) {
      await sleep(500);
      return lingering(world, pod, tries - 1);
    }
    throw err;
  }
}

/** Waits until the run's open Gate is the named one (the state before it has exited), and answers its
 * id as the run lists it: a Gate invoked in a child Machine is listed under that child's id
 * (`body.cut`), and `jr2 send` takes that id. */
export async function gateOpen(world: E2EWorld, gate: string): Promise<string> {
  let last: WsStatus | undefined;
  for (let i = 0; i < 240; i++) {
    last = await wsStatus(world);
    const open = (last.gates ?? []).find((g) => g.gate === gate || g.gate.endsWith(`.${gate}`));
    if (open) return open.gate;
    await sleep(500);
  }
  throw new Error(`the run never opened Gate ${gate} (last: ${JSON.stringify(last)})`);
}

/** The Command pod of the run's credentialed command (ADR-0068). Kept for the step after the stop. */
const lingeringPods = new WeakMap<E2EWorld, string>();

Then("the credentialed command is running in its Command pod", async function (this: E2EWorld): Promise<void> {
  await gateOpen(this, "cut");
  const pod = await runningCommandPod(this);
  lingeringPods.set(this, pod);
  for (let i = 0; i < 120; i++) {
    if (((await lingering(this, pod)) ?? []).length > 0) return;
    await sleep(500);
  }
  throw new Error(`the credentialed command never ran in its Command pod ${pod}`);
});

When("the state that runs the credentialed command exits", async function (this: E2EWorld): Promise<void> {
  const cut = await gateOpen(this, "cut");
  const r = await this.runCli(["send", this.runId!, "--gate", cut, "--event", "go"]);
  assert.equal(r.code, 0, `jr2 send failed: ${r.stderr}`);
  await gateOpen(this, "after");
});

/** The stop (ADR-0068): the Effector has the Command pod's guest agent send SIGTERM to the command's
 * process group, and the pod ends with its command. So the process is gone, or its pod is. */
Then("the credentialed command's process is gone from its Command pod", async function (this: E2EWorld): Promise<void> {
  const pod = lingeringPods.get(this);
  assert.ok(pod, "the step before found the Command pod");
  // SIGTERM ends `sleep` at once; the grace before SIGKILL is 5 s.
  let left: string[] | undefined = [];
  for (let i = 0; i < 60; i++) {
    left = await lingering(this, pod);
    if (left === undefined || left.length === 0) break;
    await sleep(500);
  }
  assert.ok(left === undefined || left.length === 0, `the stopped command still runs in ${pod}: ${left}`);
  const after = await gateOpen(this, "after");
  const r = await this.runCli(["send", this.runId!, "--gate", after, "--event", "go"]);
  assert.equal(r.code, 0, `jr2 send failed: ${r.stderr}`);
});

// --- a GPG-signed push beside a credentialed command (ADR-0068) -------------------------------

/** An armored GPG secret key with no passphrase, made on the host for this scenario alone. */
async function scenarioGpgKey(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "jr2-e2e-gpg-"));
  const gpg = (args: string[]) => promisify(execFile)("gpg", ["--batch", "--homedir", home, ...args]);
  try {
    await gpg([
      "--pinentry-mode",
      "loopback",
      "--passphrase",
      "",
      // Made a day ago: gpg refuses to sign with a key created after its clock reads, and a key made
      // at the host's clock now is one once that clock steps back (a host's clock sync).
      "--faked-system-time",
      `${Math.floor(Date.now() / 1000) - 86_400}!`,
      "--ignore-time-conflict",
      "--quick-gen-key",
      "jr2 e2e signer <signer@jr2.test>",
      "ed25519",
      "sign",
      "never",
    ]);
    const { stdout } = await gpg(["--armor", "--export-secret-keys", "signer@jr2.test"]);
    return stdout;
  } catch (err) {
    throw new Error(`this scenario makes its GPG key with the host's gpg, which failed: ${(err as Error).message}`);
  } finally {
    // The host's agent for this home leaves no socket directory under /run/user/<uid>/gnupg.
    await promisify(execFile)("gpgconf", ["--homedir", home, "--kill", "all"]).catch(() => undefined);
    await promisify(execFile)("gpgconf", ["--homedir", home, "--remove-socketdir"]).catch(() => undefined);
    await rm(home, { recursive: true, force: true });
  }
}

/**
 * The scenario's namespace holds the two Secrets the GPG push remote's `git.credentials` entry
 * names (`kind-instance/jr2.config.ts`): the deploy key the seed's sshd authorizes, with its
 * known_hosts line, and a GPG signing key (`private.asc`, no passphrase), made on the host now.
 */
Given("the seed's GPG push remote trusts this scenario's keys", async function (this: E2EWorld): Promise<void> {
  if (!this.sharesKind) await trustPushKeys(this, ["gpg"]);
});

Then(
  "the credentialed command and the GPG-signed push both completed, and the remote holds the GPG-signed commit",
  async function (this: E2EWorld): Promise<void> {
    const run = (await httpOutput(this)) as {
      command?: { outcome?: string; code?: number; stdout?: string } | null;
      push?: PushOut | null;
    };
    assert.equal(run.command?.outcome, "exited", JSON.stringify(run));
    assert.equal(run.command.code, 0, JSON.stringify(run));
    assert.match(run.command.stdout ?? "", /deployed with \[secret:echo-token\]/, "the command ran, scrubbed");
    assert.equal(run.push?.outcome, "pushed", JSON.stringify(run));
    assert.ok(run.push.published && run.push.published !== run.push.source, "a signed copy, a new id");
    const { tip, raw } = await gpgRemoteCommit(`gpgsigned-${this.marker}`);
    assert.equal(tip, run.push.published, "the remote holds the signed commit");
    assert.match(raw, /^gpgsig -----BEGIN PGP SIGNATURE-----/m, `a GPG signature: ${raw}`);
    assert.match(raw, /^committer jr2 e2e signer <signer@jr2\.test> /m, "the committer is the signer");
    assert.match(raw, /^author jr2 e2e <e2e@jr2\.test> /m, "the author is the Agent's");
  },
);

// --- Worktrees in a real pod ---------------------------------------------------------------------

/** The bash of a scripted coder: a file, a commit, in its Frame. */
const commitIn = (name: string, where = ".") =>
  `cd ${where} && printf '${name}\n' > ${name}.txt && git add ${name}.txt && git -c user.name=e -c user.email=e@e commit -qm ${name} && echo committed-${name}`;

/** A shell script in the `sandbox` container of the run's Sandbox, as a person's `kubectl exec`. */
export async function shell(world: E2EWorld, script: string): Promise<string> {
  return sandboxExec(world, ["sh", "-c", `${SANDBOX_GIT_ENV}\n${script}`]);
}

export async function sendGate(world: E2EWorld, event: string, input?: unknown): Promise<void> {
  const gate = await openGate(world);
  const r = await world.runCli([
    "send",
    world.runId!,
    "--gate",
    gate.gate,
    "--event",
    event,
    ...(input === undefined ? [] : ["--input", JSON.stringify(input)]),
  ]);
  assert.equal(r.code, 0, `jr2 send ${event} failed: ${r.stderr}`);
}

export async function startWt(world: E2EWorld, wf: string, input: unknown): Promise<void> {
  const r = await world.runCli(["run", wf, "--detach", "--input", JSON.stringify(input)]);
  assert.equal(r.code, 0, `jr2 run ${wf}: ${r.stderr}`);
  world.runId = world.resultJson<{ runId: string }>().runId;
  // A push's outcome is on the feed alone once the Sandbox is reaped: a failure dump writes it.
  world.recordFeed(world.runId);
}

const WT_DRIVERS: Record<string, (w: E2EWorld, m: string) => Promise<void>> = {
  // One coder, a read slot, a Gate, a push. The branch is a door value, the folder is a word.
  async s1(w, m) {
    await startWt(w, "wt-s1", { ticket: m, prompt: "fix the docs" });
    await w.provider!.release("bash", { command: commitIn("s1") });
    await w.provider!.release("finished", {});
    assert.match(await shell(w, "git -C /work/handbook/default branch --show-current"), /main/);
    await sendGate(w, "approve");
    const settled = await waitSettled(w);
    assert.equal(settled.status, "done");
    assert.ok(await pushRemoteTip(`docs/${m}`), "the remote holds the door's branch");
  },
  // `task` under a Pool: the kit's Machine, one Workspace for each item.
  async s2(w) {
    const r = await w.runCli(["run", "wt-s2", "--detach"]);
    assert.equal(r.code, 0, r.stderr);
    w.runId = w.resultJson<{ runId: string }>().runId;
    await w.provider!.release("finish", { summary: "done" });
    await waitPool(w, "approve");
    assert.equal((await waitSettled(w)).status, "done");
  },
  // Two rounds, a reviewer's own `git switch`, a signed push of exactly the reviewed commit.
  async s3(w, m) {
    await startWt(w, "wt-s3", { prompt: "fix it", branch: `rev-${m}` });
    await w.provider!.release("bash", { command: commitIn("round1") });
    await w.provider!.release("finished", {});
    await w.provider!.release("bash", { command: "git switch -q -c look-around && echo moved" });
    await w.provider!.release("revise", { notes: "once more" });
    await w.provider!.release("bash", { command: commitIn("round2") });
    await w.provider!.release("finished", {});
    // ADR-0076 (c): the second Agent's confined git, in its own review Worktree, and its output.
    await w.provider!.release("bash", {
      command:
        'ls round2.txt && git log -1 --pretty=reviewed-%s && test -z "$(git status --porcelain)" && echo tree-clean',
    });
    const reviewed = await toolResultWith(w, "reviewed-round2", 120_000);
    assert.match(reviewed, /^tree-clean$/m, `the reviewer's git saw a clean tree: ${reviewed}`);
    await w.provider!.release("pass", {});
    await sendGate(w, "approve");
    assert.equal((await waitSettled(w)).status, "done");
    assert.ok(await pushRemoteTip(`rev-${m}`), "the reviewed commit is on the remote");
  },
  // A planner's list, a Pool of coders in one clone, a local merge, one push.
  async s4(w, m) {
    await startWt(w, "wt-s4", { goal: "split it", branch: `merge-${m}` });
    await w.provider!.release("plan", {
      tasks: [
        { id: `a-${m}`, title: "first" },
        { id: `b-${m}`, title: "second" },
      ],
    });
    await w.provider!.release("bash", { command: commitIn(`a-${m}`) });
    await w.provider!.release("bash", { command: commitIn(`b-${m}`) });
    await w.provider!.release("done", {});
    await w.provider!.release("done", {});
    assert.equal((await waitSettled(w)).status, "done");
    assert.ok(await pushRemoteTip(`merge-${m}`), "the merge is on the remote");
  },
  // An existing remote branch with a slash, tracked, pushed to. A typo makes nothing.
  async s5(w, m) {
    const before = await pushRemoteBranch(`feature/${m}`);
    await startWt(w, "wt-s5", { pr: `feature/${m}`, prompt: "add to it" });
    await w.provider!.release("bash", { command: commitIn("s5") });
    await w.provider!.release("committed", {});
    assert.equal((await waitSettled(w)).status, "done");
    assert.notEqual(await pushRemoteTip(`feature/${m}`), before, "the push moved the colleague's branch");
    await startWt(w, "wt-s5", { pr: `feature/typo-${m}`, prompt: "add to it" });
    const typo = await waitSettled(w);
    assert.equal(typo.status, "failed");
  },
  // A planner's bad name at the Menu, a collision at the cut, then the run.
  async s6(w, m) {
    const taken = `taken-${m}`;
    await pushToSeed(taken);
    await startWt(w, "wt-s6", {});
    await w.provider!.release("plan", { plan: "p", branch: "-bad" });
    await w.provider!.release("plan", { plan: "p", branch: taken });
    await w.provider!.release("plan", { plan: "p", branch: `fresh-${m}` });
    await w.provider!.release("bash", { command: commitIn("s6") });
    const sha = (await shell(w, "git -C /work/app/ticket rev-parse HEAD")).trim();
    await w.provider!.release("submit", { commit: sha, summary: "done" });
    await w.provider!.release("approve", { notes: "good" });
    const gate = await openGate(w);
    assert.equal(gate.meta?.branch, `fresh-${m}`);
    await sendGate(w, "ship");
    assert.equal((await waitSettled(w)).status, "done");
  },
  // One branch name, two Worktrees, two pushes, one Sandbox.
  async s7(w, m) {
    await startWt(w, "wt-s7", { ticket: `t-${m}`, prompt: "change both" });
    await w.provider!.release("bash", { command: `${commitIn("api")} && ${commitIn("web", "/work/web/change")}` });
    await w.provider!.release("finished", {});
    assert.equal((await waitSettled(w)).status, "done");
    assert.ok(await pushRemoteTip(`t-${m}`), "the first remote has it");
  },
  // A Failure of the body, a new Sandbox, and a Machine that tries again.
  // Each try has a new pod, so `found` reads the remote: nothing the first time, nothing after
  // commits that were not pushed, and the branch once a push reached it.
  async s8(w, m) {
    const branch = `s8-${m}`;
    await startWt(w, "wt-s8", { branch, prompt: "try" });
    await frameShows(w, /try 0\. The cut found none\./);
    await w.provider!.release("bash", { command: commitIn("unpushed") });
    await w.provider!.holding("give_up");
    await w.provider!.release("give_up", {});
    await frameShows(w, /try 1\. The cut found none\./);
    assert.equal(await shell(w, "test -e /work/app/run/unpushed.txt && echo here || echo gone"), "gone\n");
    const pushed = await pushToSeed(branch);
    await w.provider!.release("give_up", {});
    await frameShows(w, new RegExp(`try 2\\. The cut found remote\\.[^"]*at ${pushed}`));
    await w.provider!.release("finished", {});
    assert.equal((await waitSettled(w)).status, "done");
  },
  // A Failure ABOVE the Workspace: the Sandbox stays for the same invoke id, the cut says `held`, and
  // the Turn is told. The kept commit and an uncommitted file are in the pod.
  async s8b(w, m) {
    await startWt(w, "wt-s8b", { branch: `s8b-${m}`, prompt: "try" });
    await w.provider!.release("bash", { command: `${commitIn("kept")} && echo left > uncommitted.txt` });
    await w.provider!.holding("finished");
    const pod = await sandboxPodOf(w);
    // The budget fires, the attempt fails, and the Machine tries again.
    for (let i = 0; i < 120; i++) {
      const calls = w.provider!.calls.filter((c) => c.stream && /your earlier work is in this Worktree/.test(c.raw));
      if (calls.length > 0) break;
      assert.notEqual(i, 119, "the second Turn was told of the earlier work");
      await sleep(1000);
    }
    assert.equal(await sandboxPodOf(w), pod, "one Sandbox");
    assert.match(await shell(w, "ls /work/app/run"), /kept\.txt[\s\S]*uncommitted\.txt/);
    await w.provider!.release("finished", {});
    assert.equal((await waitSettled(w)).status, "done");
  },
  // The docs' removal recipe. The first cut's record stays, so the same path and branch cut again.
  async removed(w, m) {
    const branch = `removed-${m}`;
    await startWt(w, "wt-removed", { branch });
    await w.provider!.release("bash", { command: commitIn("kept") });
    await w.provider!.holding("finished");
    const head = (await shell(w, "git -C /work/app/run rev-parse HEAD")).trim();
    await w.provider!.release("finished", {});
    const settled = await waitSettled(w);
    assert.equal(settled.status, "done", JSON.stringify(settled));
    const { removed, again, pushed } = settled.output as {
      removed: { outcome: string; code?: number; stdout?: string };
      again: { outcome: string; found?: string; head?: string; reason?: string };
      pushed: { outcome: string; published?: string; reason?: string };
    };
    assert.equal(removed.outcome, "exited", JSON.stringify(removed));
    assert.equal(removed.code, 0, JSON.stringify(removed));
    assert.equal(again.outcome, "ready", JSON.stringify(again));
    assert.equal(again.found, "local", JSON.stringify(again));
    assert.equal(again.head, head, "the branch stayed, so the new folder holds the commit");
    assert.equal(pushed.outcome, "pushed", JSON.stringify(pushed));
    assert.equal(await pushRemoteTip(branch), head, "the remote holds the branch of the cut");
    const status = await w.runCli(["status", w.runId!]);
    assert.equal(status.code, 0, status.stderr);
    assert.match(status.stdout + status.stderr, new RegExp(`worktree: /work/app/run \\(app\\), branch ${branch}\\b`));
  },
  // A planner's Chart: a literal Worktree, `jr2.ready`, a Turn, a lent force push. Its door says no to `to`.
  // The door takes the Chart's TOML text, so the step writes the Chart as data and sends its text.
  async s9(w, m) {
    const chart = (extra: object): string =>
      stringify({
        events: { committed: { input: { type: "object", properties: {}, additionalProperties: false } } },
        initial: "cutting",
        states: {
          cutting: {
            invoke: {
              src: "cut",
              input: { path: "/work/app/run", branch: `chart-${m}` },
              onDone: [{ guard: "jr2.ready", target: "working" }, { target: "blocked" }],
            },
          },
          working: {
            invoke: { src: "coder", input: { prompt: "work", cwd: "/work/app/run" } },
            on: { committed: "pushing" },
          },
          pushing: { invoke: { src: "publish", input: { worktree: "/work/app/run", ...extra }, onDone: "finished" } },
          finished: { type: "final" },
          blocked: { invoke: { src: "fail", input: { reason: "no Worktree" } } },
        },
      });
    const refused = await w.runCli([
      "run",
      "wt-s9",
      "--detach",
      "--input",
      JSON.stringify({ chart: chart({ to: "main" }) }),
    ]);
    assert.notEqual(refused.code, 0, "the door refuses `to`");
    assert.match(refused.stderr + refused.stdout, /not its input: to/);
    await startWt(w, "wt-s9", { chart: chart({}) });
    await w.provider!.release("bash", { command: commitIn("s9") });
    await w.provider!.release("committed", {});
    assert.equal((await waitSettled(w)).status, "done");
    assert.ok(await pushRemoteTip(`chart-${m}`), "the Chart's push went to the cut's branch");
  },
  // The cut's git dies in the Sandbox. The cut is refused and changes nothing, and the run goes on.
  "kill-cut": (w, m) => killedCut(w, m, "cut"),
  // The Harness dies, and its container restarts. The cut goes again under its id and settles.
  "kill-harness": (w, m) => killedCut(w, m, "harness"),
  // The remote is gone after the attach: what the clone holds is cut `stale`, and a new name is refused.
  async dead(w, m) {
    const repo = `dead-${m}`;
    const held = `held-${m}`;
    const fresh = `fresh-${m}`;
    await startWt(w, "wt-dead", { repo: await ownSeedRepo(repo, 1, [held]), held, fresh });
    await openGate(w);
    await dropSeedRepo(repo);
    await sendGate(w, "go");
    const out = (await httpOutput(w)) as Record<
      string,
      { outcome?: string; found?: string; stale?: string; reason?: string }
    >;
    assert.equal(out.heldCut?.outcome, "ready", JSON.stringify(out));
    assert.equal(out.heldCut?.found, "remote", JSON.stringify(out));
    // The cache answers a fetch whose remote fetch failed from what it holds, and says so (ADR-0053).
    assert.match(
      out.heldCut?.stale ?? "",
      /^jr2: remote fetch failed \(.*\); serving the cache as of /,
      JSON.stringify(out),
    );
    assert.equal(out.freshCut?.outcome, "refused", JSON.stringify(out));
    assert.match(out.freshCut?.reason ?? "", /the remote did not answer, so it may exist there/, JSON.stringify(out));
  },
};

/** A Turn's Frame showed this: the words of a Machine reach the model's request. */
async function frameShows(world: E2EWorld, words: RegExp): Promise<void> {
  for (let i = 0; i < 240; i++) {
    if (world.provider!.calls.some((c) => c.stream && words.test(c.raw))) return;
    await sleep(1000);
  }
  assert.fail(`no Turn was told ${words}`);
}

/** The pod's view of a cut's traces in the clone, for a path and a branch. */
async function cutTraces(world: E2EWorld, name: string, branch: string): Promise<string> {
  return shell(
    world,
    [
      `cd /work/app/default`,
      `ls ../${name} >/dev/null 2>&1 && echo folder`,
      `git -c safe.directory='*' worktree list --porcelain | grep -q "^worktree /work/app/${name}$" && echo listed`,
      `ls .git/worktrees/${name}/locked >/dev/null 2>&1 && echo locked`,
      `git -c safe.directory='*' rev-parse -q --verify refs/heads/${branch} >/dev/null && echo branch`,
      `grep -so '"state":"[a-z]*"' .git/jr2-cuts/${name}.json`,
      `true`,
    ].join("\n"),
  );
}

/** {@link gitHealthScript}'s answer for each repository that a cut writes: the Sandbox's clone, the
 * Repo cache's bare repository of the url, and the remote, a repository of {@link ownSeedRepo}. */
async function cutRepoHealth(world: E2EWorld, url: string, remote: string): Promise<Record<string, string>> {
  const cached = await cacheRepoOf(world, url);
  assert.ok(cached?.key, `the Repo cache holds the Repo of the cut: ${JSON.stringify(cached)}`);
  const cache = await kubectl(world, [
    "exec",
    `statefulset/${REPO_CACHE}`,
    "-c",
    "cache",
    "--",
    "sh",
    "-c",
    gitHealthScript(`/cache/repos/${cached.key}`),
  ]);
  return {
    "Sandbox's clone": (await shell(world, gitHealthScript("/work/app/default"))).trim(),
    "Repo cache's repository": cache.trim(),
    remote: await seedRepoHealth(remote),
  };
}

/** The file that the kill writes in the clone, just before it kills. It outlives the Harness. */
const KILL_MARK = "/work/app/default/.git/killed-in-add";

/**
 * A kill in the middle of the cut: the folder and its admin entry exist, and the entry has no index
 * yet. The cut is a step of the Harness, in the Workspace's Custodian, and each git of it runs in the
 * Sandbox as a child of the guest agent (ADR-0075, ADR-0076): it adds the Worktree with no checkout,
 * then writes the files from a git folder of its own and gives the index to the entry last, so the
 * window is the add and that checkout of the repo's files. The watcher waits in the Sandbox, because
 * the window is seconds, and it marks the file `armed` first, so that the step sends the cut only
 * after the watch is in place. For `cut` it kills each git process of the Sandbox, which an Agent's
 * process at the same uid can do; the Agent is idle at the Gate, so each git is the cut's. The cut
 * runs one git at a time, so the watch looks again until it finds one that still runs or the window
 * closes. For
 * `harness` it prints `window`, and the step kills the Harness in the Custodian.
 */
const KILL_AT_CUT = (what: "cut" | "harness") => `
: > /tmp/armed
deadline=$(($(date +%s) + 120))
admin=/work/app/default/.git/worktrees/run
until [ -d /work/app/run ] && [ -e "$admin/gitdir" ] && [ ! -e "$admin/index" ]; do
  [ "$(date +%s)" -lt "$deadline" ] || { echo no-cut; exit 3; }
done
: > ${KILL_MARK}
${
  what === "cut"
    ? `killed=0
while [ "$killed" -eq 0 ] && [ ! -e "$admin/index" ]; do
  [ "$(date +%s)" -lt "$deadline" ] || break
  for p in /proc/[0-9]*; do
    [ "$(cat "$p/comm" 2>/dev/null)" = git ] || continue
    # A git that ended and waits for its parent (state Z) takes the signal with no effect.
    [ "$(sed -n 's/^State:[[:space:]]*\\([A-Z]\\).*/\\1/p' "$p/status" 2>/dev/null)" = Z ] && continue
    cmd=$(tr '\\0' ' ' < "$p/cmdline" 2>/dev/null)
    kill -9 "\${p#/proc/}" 2>/dev/null && { killed=$((killed + 1)); echo "killed: $cmd"; }
  done
done
[ "$killed" -gt 0 ] && exit 0
echo no-process
exit 4`
    : `echo window`
}
`;

/** The Harness's process in the Custodian's `harness` container, found by its title `jr2-harness`
 * and killed. Not PID 1, which is tini: the container ends with its child, and the kubelet restarts
 * it. The Harness's image has no shell, so the kill runs in node. */
const KILL_HARNESS =
  `const fs=require("fs");for(const p of fs.readdirSync("/proc")){if(!/^\\d+$/.test(p)||p==="1")continue;` +
  `let comm="";try{comm=fs.readFileSync("/proc/"+p+"/comm","utf8").trim()}catch{continue}` +
  `if(comm==="jr2-harness"){process.kill(Number(p),"SIGKILL");console.log("killed");process.exit(0)}}` +
  `console.log("no-harness");process.exit(5)`;

/** Arm the watch, send the cut, and kill the cut's git or the Harness in the window. */
async function killDuringCut(world: E2EWorld, what: "cut" | "harness"): Promise<string> {
  const pod = await sandboxPodOf(world);
  const watching = sandboxExec(world, ["sh", "-c", KILL_AT_CUT(what)], pod);
  for (let i = 0; ; i++) {
    if ((await sandboxExec(world, ["sh", "-c", "ls /tmp/armed 2>/dev/null; true"], pod)).includes("armed")) break;
    assert.notEqual(i, 60, "the kill was armed in the Sandbox");
    await sleep(500);
  }
  await sendGate(world, "go");
  const said = (await watching).trim();
  if (what === "cut") {
    assert.match(said, /^killed: /, "the cut's git was killed in the middle");
    return said;
  }
  assert.equal(said, "window", "the watch saw the cut in its window");
  const { pod: custodian } = await workspaceHarness(world);
  // The exec is in the container that the kill ends, so it may end with the container.
  const killed = await kubectl(world, [
    "exec",
    `pod/${custodian}`,
    "-c",
    "harness",
    "--",
    "node",
    "-e",
    KILL_HARNESS,
  ]).catch((err: Error) => `exec ended: ${err.message}`);
  assert.doesNotMatch(killed, /no-harness/, `the Harness process was found by its title: ${killed}`);
  return said;
}

/** How many times the Workspace's Harness restarted: the `harness` container of its Custodian pod. */
async function restartsOf(world: E2EWorld): Promise<number> {
  const { pod } = await workspaceHarness(world);
  const out = await kubectl(world, [
    "get",
    "pod",
    pod,
    "-o",
    `jsonpath={.status.containerStatuses[?(@.name=="harness")].restartCount}`,
  ]);
  return Number(out);
}

/** The Worktree's name a killed cut held, and the run that goes on. */
async function killedCut(w: E2EWorld, m: string, what: "cut" | "harness"): Promise<void> {
  const repo = `kill-${m}`;
  const branch = `killed-${m}`;
  const url = await ownSeedRepo(repo, 20_000);
  await startWt(w, "wt-kill", { repo: url, branch });
  await openGate(w);
  const said = await killDuringCut(w, what);
  await openGate(w);
  assert.match(await shell(w, `ls ${KILL_MARK}`), /killed-in-add/, "the kill came in the middle of the cut");
  if (what === "cut") {
    // A cut writes a record before it changes git, so a cut that cannot finish is `refused` and
    // changes nothing (ADR-0075): the step ran the record backward, and no trace is in the clone.
    assert.equal(
      (await cutTraces(w, "run", branch)).trim(),
      "",
      `the refused cut left no trace in the clone (the watch: ${said})`,
    );
    // No git of the killed cut left a lock file or a broken repository where a cut writes: the
    // Sandbox's clone, the Repo cache's repository that the cut's fetch filled, and the remote.
    for (const [where, health] of Object.entries(await cutRepoHealth(w, url, repo))) {
      assert.equal(health, "fsck-ok", `the ${where} holds no lock file of git and passes git fsck`);
    }
  } else {
    assert.ok((await restartsOf(w)) > 0, "the harness container restarted");
  }
  await sendGate(w, "look");
  await openGate(w);
  if (what === "cut") {
    assert.equal((await cutTraces(w, "run", branch)).trim(), "", "the clone still holds no trace of the cut");
  } else {
    assert.match(await cutTraces(w, "run", branch), /folder[\s\S]*listed[\s\S]*branch[\s\S]*"state":"done"/);
  }
  await sendGate(w, "check");
  await w.provider!.release("bash", { command: commitIn("after-kill") });
  await w.provider!.release("finished", {});
  const out = (await httpOutput(w)) as Record<
    string,
    { outcome?: string; found?: string; reason?: string; head?: string } | undefined
  >;
  assert.equal(out.next?.outcome, "ready", JSON.stringify(out));
  assert.equal(out.again?.outcome, "ready", JSON.stringify(out));
  if (what === "cut") {
    assert.equal(out.first?.outcome, "refused", JSON.stringify(out));
    assert.equal(out.again?.found, "none", "the name of the refused cut is new again");
    // The later cut of the same name is the cut that the killed one was: its branch starts at the
    // Binding's base, the commit that the remote holds on `main` (ADR-0075).
    const main = await seedRepoTip(repo, "main");
    assert.match(main, /^[0-9a-f]{40}$/, "the remote holds main");
    assert.equal(out.again?.head, main, JSON.stringify(out));
  } else {
    // The same Effect went again under its id, so it answers as a first cut.
    assert.equal(out.first?.outcome, "ready", JSON.stringify(out));
    assert.equal(out.first?.found, "none", JSON.stringify(out));
    assert.equal(out.again?.found, "held", JSON.stringify(out));
  }
  await dropSeedRepo(repo);
}

/** The Pool's item Gate: a run's Gates, the first that opens. */
async function waitPool(world: E2EWorld, event: string): Promise<void> {
  await sendGate(world, event);
}

When("the worktree scenario {string} runs", { timeout: 600_000 }, async function (this: E2EWorld, id: string) {
  await WT_DRIVERS[id]!(this, `m${randomBytes(4).toString("hex")}`);
  this.worktreeHeld = id;
});

Then("the worktree scenario {string} held", function (this: E2EWorld, id: string) {
  assert.equal(this.worktreeHeld, id);
});
