// A Script and a Query on a real cluster (ADR-0090): the steps of the `scripted` and the `queried` workflows of the kind
// instance. Each function says in its value where it ran, and a step compares that with the pods as the cluster has them,
// so no step takes the word of the function alone. The Function objects are read by the names that ADR-0001 gives: the
// label of the run, `spec.take` for a script pod that a Workspace took, and none for a ready one.

import { Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import {
  commandsOf,
  echoCount,
  gateOpen,
  httpOutput,
  instanceCustodianPod,
  kubectl,
  kubectlInput,
  operatorReads,
  sandboxesFor,
  sandboxExec,
  sandboxPodOf,
  scanFor,
  wsStatus,
} from "./kind.steps.ts";
import type { E2EWorld } from "./world.ts";

const exec = promisify(execFile);

// ---- the objects and the pods --------------------------------------------------------------------------------------

/** jr2's RuntimeClass for a pod with a kernel of its own (ADR-0085). */
const KATA_RUNTIME_CLASS = "kata-jr2";
/** The label that a node has with the Proof of the Requirement "A query pod is closed" (ADR-0089). */
const QUERY_PROOF = "query.proof.jr2.dev.node-restriction.kubernetes.io/query_pod";

type FunctionObject = {
  metadata: { name: string; labels?: Record<string, string>; deletionTimestamp?: string };
  spec: { kind: string; take?: { unit: { kind: string } }; query?: unknown };
  status?: { phase?: string; pod?: { name?: string } };
};
type FunctionPodView = {
  metadata: { name: string };
  spec: {
    nodeName: string;
    runtimeClassName?: string;
    automountServiceAccountToken?: boolean;
    affinity?: unknown;
    containers: Array<{ name: string; env?: Array<{ name: string; valueFrom?: unknown }>; envFrom?: unknown }>;
    volumes?: Array<{ name: string; emptyDir?: unknown }>;
  };
  status: { podIP?: string; conditions?: Array<{ type: string; status: string }> };
};

async function functions(world: E2EWorld, selector?: string): Promise<FunctionObject[]> {
  const out = await kubectl(world, ["get", "functions.jr2.dev", ...(selector ? ["-l", selector] : []), "-o", "json"]);
  return (JSON.parse(out) as { items: FunctionObject[] }).items;
}
const ofRun = (world: E2EWorld): Promise<FunctionObject[]> => {
  assert.ok(world.runId, "a runId was carried from a prior step");
  return functions(world, `jr2.dev/run=${world.runId}`);
};

async function eventually<T>(what: string, ms: number, look: () => Promise<T | undefined>): Promise<T> {
  let fault: unknown;
  for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(250)) {
    try {
      const got = await look();
      if (got !== undefined) return got;
      fault = undefined;
    } catch (err) {
      fault = err;
    }
  }
  throw new Error(`${what} did not come in ${ms / 1000} s${fault === undefined ? "" : `: ${String(fault)}`}`);
}

const podView = async (world: E2EWorld, name: string): Promise<FunctionPodView> =>
  JSON.parse(await kubectl(world, ["get", "pod", name, "-o", "json"])) as FunctionPodView;

/** The live pod of the run's function of this kind. */
async function functionPod(world: E2EWorld, kind: "script" | "query"): Promise<FunctionPodView> {
  return eventually(`the ${kind} pod of the run`, 240_000, async () => {
    const object = (await ofRun(world)).find((f) => f.spec.kind === kind && f.status?.phase === "Running");
    return object?.status?.pod?.name ? podView(world, object.status.pod.name) : undefined;
  });
}

const podExec = (world: E2EWorld, pod: string, container: string, argv: string[]): Promise<string> =>
  kubectl(world, ["exec", `pod/${pod}`, "-c", container, "--", ...argv]);

/** Run a text of Node in the pod of a function: its image has Node and no shell to count on. */
const nodeIn = (world: E2EWorld, pod: FunctionPodView, text: string): Promise<string> =>
  podExec(world, pod.metadata.name, pod.spec.containers[0]!.name, ["node", "-e", text]);

/** What the pod of each function holds and can write, read in it. */
const LOOK_AROUND = String.raw`
const fs=require("fs"),os=require("os");
const can=(dir)=>{try{const f=dir+"/jr2-e2e-probe";fs.writeFileSync(f,"x");fs.rmSync(f);return true}catch(e){return e.code}};
const has=(p)=>{try{fs.statSync(p);return true}catch{return false}};
const argv=[];for(const pid of fs.readdirSync("/proc").filter((d)=>/^\d+$/.test(d))){
try{argv.push(fs.readFileSync("/proc/"+pid+"/cmdline","utf8").split("\0").join(" ").trim())}catch{}}
console.log(JSON.stringify({kernel:os.release(),uid:process.getuid(),tmp:can("/tmp"),root:can("/"),app:can(process.cwd()),
token:has("/var/run/secrets/kubernetes.io/serviceaccount/token"),env:Object.keys(process.env),argv}));`;
type Around = {
  kernel: string;
  uid: number;
  tmp: true | string;
  root: true | string;
  app: true | string;
  token: boolean;
  env: string[];
  argv: string[];
};
const lookAround = async (world: E2EWorld, pod: FunctionPodView): Promise<Around> =>
  JSON.parse(await nodeIn(world, pod, LOOK_AROUND)) as Around;

type NodeView = {
  metadata: { labels: Record<string, string> };
  status: { nodeInfo: { kernelVersion: string; architecture: string } };
};
const nodeOf = async (pod: FunctionPodView): Promise<NodeView> =>
  JSON.parse((await exec("kubectl", ["get", "node", pod.spec.nodeName, "-o", "json"])).stdout) as NodeView;

/** What holds for the pod of each function (ADR-0005, ADR-0090): no token, no Secret, no value of the Instance, one
 * temporary folder that it can write, and nothing else. */
async function assertHoldsNothing(world: E2EWorld, pod: FunctionPodView): Promise<Around> {
  assert.ok(world.echoToken && world.echoBearer && world.providerKey, "setupKind made this scenario's secrets");
  assert.equal(pod.spec.automountServiceAccountToken, false, "the pod mounts no ServiceAccount token");
  const volumes = (pod.spec.volumes ?? []).filter((v) => v.emptyDir === undefined).map((v) => v.name);
  assert.deepEqual(volumes, [], "each volume of the pod is an empty folder");
  const [container, ...others] = pod.spec.containers;
  assert.deepEqual(others, [], "the pod has one container");
  assert.equal(container!.envFrom, undefined, "the container takes no env from an object");
  assert.deepEqual(
    (container!.env ?? []).filter((e) => e.valueFrom !== undefined).map((e) => e.name),
    [],
    "no variable has its value from an object",
  );
  const around = await lookAround(world, pod);
  assert.equal(around.token, false, "no ServiceAccount token is in the pod");
  assert.equal(around.tmp, true, `the function can write its temporary folder: ${around.tmp}`);
  assert.equal(around.root, "EROFS", "the rest of the file system is read-only");
  assert.equal(around.app, "EROFS", "the folder of the program is read-only");
  const instance = (
    await kubectl(world, ["get", "secret", "jr2-instance", "-o", "jsonpath={.data.JR2_INSTANCE_TOKEN}"])
  ).trim();
  assert.ok(instance, "the Instance has its token");
  const values = [world.echoToken, world.echoBearer, world.providerKey, Buffer.from(instance, "base64").toString()];
  const found = await scanFor(world, pod.metadata.name, container!.name, ...values);
  assert.equal(
    found,
    "CLEAN",
    `echo-token (#0), echo-bearer (#1), the model key (#2) or the Instance token (#3): ${found}`,
  );
  return around;
}

/** The outcomes that the body of `scripted` kept. */
type Kept = { first?: Ended; second?: Ended };
type Ended = { outcome?: string; value?: Record<string, unknown>; message?: string; reason?: string; stdout?: string };
const keptBy = async (world: E2EWorld): Promise<Kept> => (await httpOutput(world)) as Kept;
function valueOf(ended: Ended | undefined): Record<string, unknown> {
  assert.equal(ended?.outcome, "returned", JSON.stringify(ended));
  return ended!.value!;
}

// ---- a Script in the Sandbox, and the pool ---------------------------------------------------------------------------

/** What the steps of one scenario carry. */
type Seen = { ready?: string; script?: FunctionPodView; query?: FunctionPodView; node?: NodeView };
const seen = new WeakMap<E2EWorld, Seen>();
const seenBy = (world: E2EWorld): Seen => {
  if (!seen.has(world)) seen.set(world, {});
  return seen.get(world)!;
};

/** The one ready script pod of the Instance: an object that no Workspace took, whose pod is Ready. */
const readyPod = (world: E2EWorld, not?: string): Promise<string> =>
  eventually("one ready script pod of the Instance", 120_000, async () => {
    const live = (await functions(world)).filter((f) => f.metadata.deletionTimestamp === undefined);
    const free = live.filter((f) => f.spec.kind === "script" && f.spec.take === undefined);
    const name = free[0]?.status?.pod?.name;
    if (free.length !== 1 || name === undefined || name === not) return undefined;
    const ready = (await podView(world, name)).status.conditions?.some(
      (c) => c.type === "Ready" && c.status === "True",
    );
    return ready ? name : undefined;
  });

Then("the Instance holds one ready script pod", { timeout: 180_000 }, async function (this: E2EWorld) {
  seenBy(this).ready = await readyPod(this);
});

Then(
  "the Script took that pod, and the Instance holds a new one",
  { timeout: 420_000 },
  async function (this: E2EWorld) {
    const { ready } = seenBy(this);
    assert.ok(ready, "the step before found the ready pod");
    const pod = await functionPod(this, "script");
    assert.equal(pod.metadata.name, ready, "the Script runs in the pod that was ready");
    seenBy(this).script = pod;
    await readyPod(this, ready);
  },
);

Then(
  "the script pod runs on a kernel of its own, can write its temporary folder, and holds no secret and no token",
  { timeout: 300_000 },
  async function (this: E2EWorld): Promise<void> {
    const pod = (seenBy(this).script ??= await functionPod(this, "script"));
    assert.equal(pod.spec.runtimeClassName, KATA_RUNTIME_CLASS, "the script pod is on jr2's RuntimeClass");
    const { kernel } = await assertHoldsNothing(this, pod);
    const { kernelVersion } = (await nodeOf(pod)).status.nodeInfo;
    assert.notEqual(kernel, kernelVersion, "the script pod runs on the guest's kernel, and not on the node's");
  },
);

/** The processes of the Sandbox whose argv has `text`. The pattern never matches the grep that reads `/proc`. */
async function inSandbox(world: E2EWorld, text: string, pod?: string): Promise<string[]> {
  const pattern = `${text.slice(0, -1)}[${text.slice(-1)}]`;
  const out = await sandboxExec(
    world,
    ["sh", "-c", `grep -l '${pattern}' /proc/[0-9]*/cmdline 2>/dev/null || true`],
    pod,
  );
  return out.split("\n").filter(Boolean);
}

Then(
  "the program of the Script runs in the Sandbox, and not in the script pod",
  { timeout: 300_000 },
  async function (this: E2EWorld): Promise<void> {
    const pod = (seenBy(this).script ??= await functionPod(this, "script"));
    await eventually("the program in the Sandbox", 120_000, async () =>
      (await inSandbox(this, "jr2-e2e-go")).length > 0 ? true : undefined,
    );
    const { argv } = await lookAround(this, pod);
    // Node, and the compiler that tsx starts beside it for the TypeScript of the Assembly.
    const known = /^(\S*\/)?node |\/node_modules\/tsx\/.*\/esbuild /;
    const strange = argv.filter((a) => a !== "" && !known.test(a));
    assert.deepEqual(strange, [], "no process of the script pod is a program of the Script");
    assert.ok(
      argv.some((a) => a.includes("/src/function/process.ts")),
      `the function runs there: ${argv.join(" | ")}`,
    );
  },
);

/** The lines of `jr2 status <run>` beside its result. */
async function statusLines(world: E2EWorld): Promise<string[]> {
  await wsStatus(world);
  return (world.last?.stderr ?? "").split("\n");
}

Then("jr2 status prints the line {string}", { timeout: 180_000 }, async function (this: E2EWorld, line: string) {
  let last: string[] = [];
  await eventually(`the line ${JSON.stringify(line)} of jr2 status`, 120_000, async () => {
    last = await statusLines(this);
    return last.includes(line) ? true : undefined;
  }).catch((err: unknown) => assert.fail(`${String(err)}\n${last.join("\n")}`));
});

When("the program of the Script is let go", async function (this: E2EWorld): Promise<void> {
  await sandboxExec(this, ["touch", "/work/jr2-e2e-go"]);
});

Then(
  "the value of the Script says where it ran and what its program wrote, and the next state used it",
  { timeout: 420_000 },
  async function (this: E2EWorld): Promise<void> {
    const pod = seenBy(this).script;
    assert.ok(pod, "a step before read the script pod");
    const sandbox = (await sandboxesFor(this))[0]?.metadata.name ?? this.sandboxBefore;
    const { first, second } = await keptBy(this);
    const value = valueOf(first);
    const report = `report of ${this.marker}\n`;
    assert.equal(value.pod, pod.metadata.name, "the function ran in the script pod");
    assert.notEqual(value.sandbox, value.pod, "its programs did not");
    if (sandbox !== undefined) assert.equal(value.sandbox, sandbox, "its programs ran in the Sandbox of the run");
    assert.equal(value.cwd, `/work/app/scripted-${this.marker}`, "`$.cwd` is the Worktree of the input");
    assert.equal(value.report, report, "the function read the file that the program wrote");
    assert.equal(value.kept, "written in the script pod", "the function wrote its own temporary folder");
    assert.equal(second?.stdout, `${report}published by ${pod.metadata.name}\n`, "the next state used the value");
  },
);

When(
  "the Workspace object of the run is deleted",
  { timeout: 180_000 },
  async function (this: E2EWorld): Promise<void> {
    assert.ok(this.runId, "a runId was carried from a prior step");
    assert.equal((await ofRun(this)).length, 1, "the Script has its Function object while the Orchestrator is down");
    await kubectl(this, ["delete", "workspaces.jr2.dev", "-l", `jr2.dev/run=${this.runId}`, "--wait=true"]);
  },
);

Then("no script pod of the run is left", { timeout: 180_000 }, async function (this: E2EWorld): Promise<void> {
  await eventually("the end of each Function object of the run", 120_000, async () =>
    (await ofRun(this)).length === 0 ? true : undefined,
  );
  const pod = seenBy(this).script;
  if (pod) await gone(this, pod.metadata.name);
});

/** The pod is gone, or it is another one. */
const gone = (world: E2EWorld, name: string): Promise<true> =>
  eventually(`the end of the pod ${name}`, 60_000, async () =>
    (await kubectl(world, ["get", "pod", name, "--ignore-not-found", "-o", "name"])).trim() === "" ? true : undefined,
  );

// ---- a program that fails, and a function that throws --------------------------------------------------------------------

Then(
  "the Script has the failure of each program as data, and the next Script threw in the same pod",
  { timeout: 420_000 },
  async function (this: E2EWorld): Promise<void> {
    const { first, second } = await keptBy(this);
    const { pod, caught, ...said } = valueOf(first);
    assert.deepEqual(
      said,
      { code: 3, stdout: "out\n", stderr: "err\n" },
      "`nothrow` gives the exit code and the output",
    );
    const error = caught as { code: number; stderr: string } | undefined;
    assert.equal(error?.code, 2, `the function caught the error of ls: ${JSON.stringify(caught)}`);
    assert.match(error.stderr, /no-such-file/);
    assert.deepEqual(second, { outcome: "threw", message: `too few commits, says ${String(pod)}` });
  },
);

// ---- the memory of the pod of a function -------------------------------------------------------------------------------

Then("the Script read {int} MiB", { timeout: 420_000 }, async function (this: E2EWorld, mib: number): Promise<void> {
  assert.deepEqual(valueOf((await keptBy(this)).first), { mib });
});

// ---- a Query ------------------------------------------------------------------------------------------------------------

Then(
  "the query pod runs on the node's kernel, on a node with the Proof, and holds no secret and no token",
  { timeout: 300_000 },
  async function (this: E2EWorld): Promise<void> {
    const pod = await functionPod(this, "query");
    // The function waits in its last read, so each call with the secret was made or is on its way.
    await eventually("the calls of the Query", 120_000, async () => ((await echoCount(this)) >= 4 ? true : undefined));
    seenBy(this).query = pod;
    assert.equal(pod.spec.runtimeClassName, undefined, "the query pod names no RuntimeClass");
    const node = await nodeOf(pod);
    seenBy(this).node = node;
    assert.equal(node.metadata.labels[QUERY_PROOF], "full", "its node has the Proof");
    assert.ok(JSON.stringify(pod.spec.affinity ?? {}).includes(QUERY_PROOF), "the pod asks for a node with the Proof");
    const { kernel } = await assertHoldsNothing(this, pod);
    assert.equal(kernel, node.status.nodeInfo.kernelVersion, "the query pod runs on the node's kernel");
  },
);

/** The Trial's program is in the image of the Harness, and the pod of a function does not have it. */
When(
  "the program of the Trial of a query pod is in the temporary folder of that pod",
  { timeout: 120_000 },
  async function (this: E2EWorld): Promise<void> {
    const pod = seenBy(this).query;
    assert.ok(pod, "a step before read the query pod");
    const [fs, zlib] = ['require("fs")', 'require("zlib")'];
    const read = `process.stdout.write(${zlib}.gzipSync(${fs}.readFileSync("/usr/local/bin/jr2-probe")).toString("base64"))`;
    const program = await podExec(this, await instanceCustodianPod(this), "harness", ["node", "-e", read]);
    const sent = `${zlib}.gunzipSync(Buffer.from(${fs}.readFileSync(0,"utf8"),"base64"))`;
    const write = `${fs}.writeFileSync("/tmp/jr2-e2e-trial",${sent},{mode:0o755})`;
    const { name } = pod.spec.containers[0]!;
    await kubectlInput(
      this,
      ["exec", "-i", `pod/${pod.metadata.name}`, "-c", name, "--", "node", "-e", write],
      program,
    );
  },
);

When("the held call of the Query is released", async function (this: E2EWorld): Promise<void> {
  await exec("kubectl", [
    ...["--namespace", "jr2-e2e-seed", "exec", "deploy/echo", "--"],
    ...["wget", "-qO-", `http://127.0.0.1:8080/release/${this.marker}`],
  ]);
});

Then(
  "the Query returned the items of each page, and the Instance Effector alone sent its calls, with the secret",
  { timeout: 420_000 },
  async function (this: E2EWorld): Promise<void> {
    const { query: pod, node } = seenBy(this);
    assert.ok(pod && node && this.echoToken, "a step before read the query pod");
    const effector = (await podView(this, await instanceCustodianPod(this))).status.podIP;
    const value = valueOf((await httpOutput(this)) as Ended);
    assert.deepEqual(value.items, ["1a", "1b", "2a", "2b", "3a", "3b"]);
    assert.equal(value.found, "1a+1b+2a+2b+3a+3b", "the POST that only reads had the items as its body");
    assert.equal(value.pod, pod.metadata.name, "the function ran in the query pod");
    assert.equal(value.kernel, node.status.nodeInfo.kernelVersion);
    const authorization = createHash("sha256").update(`Bearer ${this.echoToken}`).digest("hex");
    assert.deepEqual(
      value.sent,
      Array.from({ length: 4 }, () => ({ from: effector, authorization })),
    );
    assert.notEqual(effector, pod.status.podIP);
    assert.equal(await echoCount(this), 5, "three pages, the held call and the POST, each one time");
    const { feed } = await operatorReads(this);
    assert.match(feed, /read 6 items/, "the line that the function wrote is on the feed of the run");
    assert.ok(!feed.includes(this.echoToken), "the value of the secret is not");
  },
);

/** The calls that jr2's filter refuses, by the names of `packages/custodian/internal/syscallfilter`. amd64 alone has the
 * last three. */
const CLOSED_CALLS = ["vsock", "unlisted", "io_uring", "unshare", "clone", "clone3"];
const CLOSED_CALLS_AMD64 = ["socketcall32", "socket32", "x32"];

Then(
  "a program that the function started reached no API server, and each call that the filter closes was refused",
  { timeout: 60_000 },
  async function (this: E2EWorld): Promise<void> {
    const { tried } = valueOf((await httpOutput(this)) as Ended) as {
      tried: { dials: unknown; calls: Array<{ call: string; result: string; why?: string }> };
    };
    assert.deepEqual(tried.dials, [{ name: "api", answered: false }]);
    const { architecture } = seenBy(this).node!.status.nodeInfo;
    const got = Object.fromEntries(tried.calls.map((c) => [c.call, c.result]));
    const want = {
      // A pod where each call fails proves nothing.
      ipv4: "allowed",
      ...Object.fromEntries(CLOSED_CALLS.map((call) => [call, "refused"])),
      ...Object.fromEntries(CLOSED_CALLS_AMD64.map((c) => [c, architecture === "amd64" ? "refused" : "untried"])),
    };
    assert.deepEqual(got, want, JSON.stringify(tried.calls));
  },
);

Then("the query pod is gone", { timeout: 180_000 }, async function (this: E2EWorld): Promise<void> {
  const pod = seenBy(this).query;
  assert.ok(pod, "a step before read the query pod");
  await gone(this, pod.metadata.name);
  assert.deepEqual(await ofRun(this), [], "the run has no Function object");
});

// ---- a pinned Script -----------------------------------------------------------------------------------------------------

/** The script pods of the run, by what each one serves. */
const unitsOf = async (world: E2EWorld): Promise<Record<string, string | undefined>> =>
  Object.fromEntries((await ofRun(world)).map((f) => [f.spec.take?.unit.kind ?? "none", f.status?.pod?.name]));

Then(
  "the pinned Script has a script pod of its own beside that of the Workspace",
  { timeout: 240_000 },
  async function (this: E2EWorld): Promise<void> {
    const units = await eventually("the two script pods of the run", 180_000, async () => {
      const got = await unitsOf(this);
      return got.pinned && got.unpinned ? got : undefined;
    });
    assert.notEqual(units.pinned, units.unpinned);
    seenBy(this).script = await podView(this, units.pinned!);
  },
);

Then(
  "after the pinned Script its Command object and its script pod are gone, and the Workspace keeps its own script pod",
  { timeout: 420_000 },
  async function (this: E2EWorld): Promise<void> {
    await gateOpen(this, "after");
    const pinned = seenBy(this).script;
    assert.ok(pinned, "a step before read the script pod of the pinned Script");
    await gone(this, pinned.metadata.name);
    const units = await unitsOf(this);
    assert.deepEqual(Object.keys(units), ["unpinned"], JSON.stringify(units));
    await eventually("the end of the Command object", 60_000, async () =>
      (await commandsOf(this)).length === 0 ? true : undefined,
    );
    assert.equal((await sandboxesFor(this)).length, 1, "the Workspace is open");
  },
);

When("the body is let go from its {string} Gate", { timeout: 180_000 }, async function (this: E2EWorld, name: string) {
  const r = await this.runCli(["send", this.runId!, "--gate", await gateOpen(this, name), "--event", "go"]);
  assert.equal(r.code, 0, `jr2 send failed: ${r.stderr}`);
});

Then(
  "the programs of the pinned Script saw the pinned commit alone, in a clean clone in a Command pod",
  { timeout: 420_000 },
  async function (this: E2EWorld): Promise<void> {
    const { first, second } = await keptBy(this);
    const prepared = valueOf(first);
    const { pod, kernel: _kernel, place, ...saw } = valueOf(second);
    assert.match(String(prepared.sha), /^[0-9a-f]{40}$/);
    assert.deepEqual(saw, {
      sha: prepared.sha,
      head: prepared.sha,
      status: "",
      report: "the approved report\n",
      untracked: false,
      outside: "EACCES",
    });
    assert.equal(pod, seenBy(this).script?.metadata.name, "the function ran in its own script pod");
    assert.notEqual(pod, prepared.pod, "no other Script ran there");
    assert.match(String(place), /command/, "its programs ran in a Command pod");
  },
);

// ---- the end, and a restart of the Orchestrator -----------------------------------------------------------------------------

/** The processes of the function in its script pod. */
const functionProcesses = async (world: E2EWorld, pod: FunctionPodView): Promise<string[]> =>
  (await lookAround(world, pod)).argv.filter((a) => a.includes("/src/function/process.ts"));

Then(
  "the program of the Script and its child run in the Sandbox, and the function runs in the script pod",
  { timeout: 300_000 },
  async function (this: E2EWorld): Promise<void> {
    await eventually("the program and its child", 180_000, async () =>
      (await inSandbox(this, "7223")).length >= 2 ? true : undefined,
    );
    const pod = (seenBy(this).script = await functionPod(this, "script"));
    assert.equal((await functionProcesses(this, pod)).length, 1);
  },
);

Then(
  "no program of the Script is in the Sandbox, and no function is in the script pod",
  { timeout: 180_000 },
  async function (this: E2EWorld): Promise<void> {
    await gateOpen(this, "after");
    const { script: pod } = seenBy(this);
    assert.ok(pod, "a step before read the script pod");
    await eventually("the end of the programs and of the function", 30_000, async () => {
      const [programs, processes] = [await inSandbox(this, "7223"), await functionProcesses(this, pod)];
      if (programs.length + processes.length > 0) throw new Error(JSON.stringify({ programs, processes }));
      return true;
    });
    assert.equal((await sandboxesFor(this)).length, 1, "the Sandbox is live, so the end is not that of its pod");
  },
);

Then(
  "the function ran one time, and so did its program",
  { timeout: 420_000 },
  async function (this: E2EWorld): Promise<void> {
    const { first } = await keptBy(this);
    const { id, functions: ids, runs } = valueOf(first);
    assert.equal(ids, `${String(id)}\n`, "one run of the function left its mark, and it gave the value");
    assert.equal(runs, "x", "the program started one time");
  },
);

// ---- the lines of jr2 up ------------------------------------------------------------------------------------------------------

/** The converge of the shared Instance printed them: a scenario that takes it over starts with what that converge said. */
Then("jr2 up printed the lines:", function (this: E2EWorld, table: { raw(): string[][] }): void {
  const said = `${this.last?.stdout ?? ""}\n${this.last?.stderr ?? ""}`;
  const lines = said.split("\n").map((line) => line.trim());
  const near = lines.filter((line) => /script|query|functions:|reads: true/.test(line)).join("\n");
  for (const [want] of table.raw()) assert.ok(lines.includes(want!), `no line ${JSON.stringify(want)} in:\n${near}`);
});
