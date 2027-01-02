// The two tiers of the user's env (ADR-0059, ADR-0076), on a real pair. `harness.env` and
// `harness.envFrom` reach the `harness` container of each Custodian (each Workspace's and the
// Instance Custodian's) and no other container. `sandbox.env` and `sandbox.envFrom` reach the
// `sandbox` container of each Sandbox, and so each program that an Agent starts there, and no other
// container. The kind config sets one entry of each; each value is a mark of the scenario's
// (`World.setupKind`), so a scan finds it wherever it is.
//
// The scan reads the env of each process of a container, and, where the container has `node`, each
// regular file under `/` but the kernel's trees. The marks come on STDIN, so a probe never finds a
// mark in its own argv or env. `effector` has `sh` and no `node`, so its scan is of the env alone;
// `proxy` is FROM scratch with no program but its own, so a debug container of the Harness image,
// in the process namespace of `proxy`, reads the env of its process.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { Then, When } from "@cucumber/cucumber";
import {
  instanceCustodianPod,
  kubectl,
  sandboxPodOf,
  SANDBOX_CONTAINER,
  toolResultWith,
  waitForAttached,
  workspaceHarness,
} from "./kind.steps.ts";
import { setTimeout as sleep } from "node:timers/promises";
import { E2EWorld } from "./world.ts";

/** The names of the two tiers: each holds a mark of `World.envMarks`. */
const HARNESS_TIER = ["E2E_HARNESS_ENV", "E2E_HARNESS_ENVFROM"] as const;
const SANDBOX_TIER = ["E2E_SANDBOX_ENV", "E2E_SANDBOX_ENVFROM", "E2E_SANDBOX_MANIFEST"] as const;

/** Where a scan found each mark: `env` is each process env that holds it, `files` each file. */
type Found = Record<string, { env: string[]; files: string[] }>;

/** The scan with `node`: the env of each process and each regular file under `/`, for each mark. */
const NODE_SCAN =
  `const fs=require("fs"),path=require("path");const marks=JSON.parse(fs.readFileSync(0,"utf8"));const out={};` +
  `let read=0;for(const m of marks)out[m]={env:[],files:[]};` +
  `for(const pid of fs.readdirSync("/proc")){if(!/^\\d+$/.test(pid))continue;let e;` +
  `try{e=fs.readFileSync("/proc/"+pid+"/environ")}catch{continue}if(pid!==String(process.pid))read++;` +
  `for(const m of marks)if(e.includes(m))out[m].env.push(pid)}` +
  `const skip=new Set(["/proc","/sys","/dev"]);` +
  `const walk=(d)=>{let es;try{es=fs.readdirSync(d,{withFileTypes:true})}catch{return}` +
  `for(const e of es){const p=path.join(d,e.name);if(skip.has(p))continue;` +
  `if(e.isDirectory())walk(p);else if(e.isFile()){try{if(fs.statSync(p).size>(64<<20))continue;` +
  `const b=fs.readFileSync(p);for(const m of marks)if(b.includes(m))out[m].files.push(p)}catch{}}}};` +
  `if(process.argv[1]!=="env-only")walk("/");console.log("ENV-READ "+read);console.log("ENV-SCAN "+JSON.stringify(out))`;

/** kubectl in the scenario's namespace, with STDIN. */
function kubectlInput(world: E2EWorld, args: string[], input: string): Promise<string> {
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

function marksOf(world: E2EWorld): Record<string, string> {
  assert.ok(world.envMarks, "setupKind made the env marks");
  return world.envMarks;
}

/** The scan's answer: by mark, where it was found. */
function parseScan(out: string, where: string): Found {
  const line = out.split("\n").find((l) => l.startsWith("ENV-SCAN "));
  assert.ok(line, `the scan of ${where} answered: ${out.slice(-500)}`);
  return JSON.parse(line.slice("ENV-SCAN ".length)) as Found;
}

/** Scan one container that has `node` on its PATH (the Harness image, the Sandbox Image). */
async function nodeScan(world: E2EWorld, pod: string, container: string): Promise<Found> {
  const out = await kubectlInput(
    world,
    ["exec", "-i", `pod/${pod}`, "-c", container, "--", "node", "-e", NODE_SCAN],
    JSON.stringify(Object.values(marksOf(world))),
  );
  return parseScan(out, `${container} of ${pod}`);
}

/** Scan the env of each process of `effector`: an Alpine image with `sh` and no `node`. The step
 * reads the env on the host and tells only which mark it holds. */
async function shellEnvScan(world: E2EWorld, pod: string, container: string): Promise<Found> {
  const env = await kubectl(world, [
    "exec",
    `pod/${pod}`,
    "-c",
    container,
    "--",
    "sh",
    "-c",
    `for f in /proc/[0-9]*/environ; do tr '\\0' '\\n' < "$f"; done 2>/dev/null; echo ENV-READ`,
  ]);
  assert.match(env, /ENV-READ/, `the env of ${container} of ${pod} was read`);
  assert.match(env, /^PATH=/m, `the env of ${container} of ${pod} is a process env`);
  const found: Found = {};
  for (const m of Object.values(marksOf(world))) found[m] = { env: env.includes(m) ? ["?"] : [], files: [] };
  return found;
}

/** Scan the env of the process of `proxy`, which is FROM scratch: a debug container of the Harness
 * image, in the process namespace of `proxy`, as the pod's own uid. It reads no file, so the marks
 * ride its argv: no process env holds them there. The step reads its log when it ends. */
async function debugEnvScan(world: E2EWorld, pod: string, target: string): Promise<Found> {
  const image = (
    await kubectl(world, ["get", `pod/${pod}`, "-o", `jsonpath={.spec.containers[?(@.name=="harness")].image}`])
  ).trim();
  assert.ok(image, `the harness container of ${pod} names its image`);
  const name = `e2e-scan-${randomBytes(3).toString("hex")}`;
  const scan = NODE_SCAN.replace(`JSON.parse(fs.readFileSync(0,"utf8"))`, `JSON.parse(process.argv[2])`);
  await kubectl(world, [
    "debug",
    `pod/${pod}`,
    "-c",
    name,
    `--target=${target}`,
    `--image=${image}`,
    "--profile=restricted",
    "--quiet",
    "--",
    "node",
    "-e",
    scan,
    "env-only",
    JSON.stringify(Object.values(marksOf(world))),
  ]);
  let state = "";
  for (const deadline = Date.now() + 120_000; Date.now() < deadline; await sleep(1000)) {
    state = await kubectl(world, [
      "get",
      `pod/${pod}`,
      "-o",
      `jsonpath={.status.ephemeralContainerStatuses[?(@.name=="${name}")].state}`,
    ]);
    if (state.includes("terminated")) break;
  }
  assert.match(state, /terminated/, `the debug container ${name} of ${pod} ended: ${state}`);
  const out = await kubectl(world, ["logs", `pod/${pod}`, "-c", name]);
  // Not vacuous: the debug container read the env of a process other than its own, the one of
  // `${target}`.
  assert.match(out, /^ENV-READ [1-9]/m, `the scan read the env of ${target} of ${pod}: ${out.slice(-500)}`);
  return parseScan(out, `${target} of ${pod}`);
}

/** The marks of `names` that `found` holds anywhere, by name. */
function held(world: E2EWorld, found: Found, names: readonly string[]): string[] {
  const marks = marksOf(world);
  return names.filter((n) => {
    const at = found[marks[n]!];
    return at !== undefined && (at.env.length > 0 || at.files.length > 0);
  });
}

When("the Agent's bash prints the env of both tiers", { timeout: 360_000 }, async function (this: E2EWorld) {
  assert.ok(this.provider, "the scenario's scripted model is running (World.setupKind)");
  await waitForAttached(this);
  await this.provider.release("bash", {
    command:
      `printf 'ENV-TIER-HOME %s\\n' "$HOME"; ` +
      [...HARNESS_TIER, ...SANDBOX_TIER].map((n) => `printf 'ENV-TIER ${n}=%s\\n' "$${n}"; `).join("") +
      `printf 'ENV-TIER-END\\n'`,
  });
});

/**
 * ADR-0059, ADR-0076: each program that the guest agent starts gets the `sandbox` container's start
 * env, so the Agent's bash has `sandbox.env` and the key of `sandbox.envFrom`, and no name of the
 * Harness's tier.
 */
Then(
  "the Agent's bash had the values of sandbox.env and sandbox.envFrom, and no value of the Harness's tier",
  { timeout: 360_000 },
  async function (this: E2EWorld) {
    const marks = marksOf(this);
    const text = await toolResultWith(this, "ENV-TIER-END");
    // Not vacuous: the bash call printed a program's env, with its own HOME.
    assert.match(text, /^ENV-TIER-HOME \/\S+/m, `the bash call printed its env: ${text}`);
    const seen = Object.fromEntries([...text.matchAll(/^ENV-TIER (\w+)=(.*)$/gm)].map((m) => [m[1], m[2]]));
    for (const n of SANDBOX_TIER) assert.equal(seen[n], marks[n], `the Agent's bash has ${n}: ${text}`);
    for (const n of HARNESS_TIER) assert.equal(seen[n], "", `the Agent's bash has ${n} of the Harness's tier`);
    for (const n of HARNESS_TIER) assert.ok(!text.includes(marks[n]!), `the Agent's bash holds the mark of ${n}`);
  },
);

/** The `harness` container of the Workspace's Custodian: the Harness's tier in its env, and no value
 * of the Sandbox's tier anywhere (ADR-0059, ADR-0076). */
Then(
  "the harness container of the Workspace's Custodian has the values of harness.env and harness.envFrom, and no value of the Sandbox's tier",
  { timeout: 300_000 },
  async function (this: E2EWorld) {
    const marks = marksOf(this);
    const { pod } = await workspaceHarness(this);
    const found = await nodeScan(this, pod, "harness");
    for (const n of HARNESS_TIER) {
      assert.ok(found[marks[n]!]!.env.length > 0, `the harness container of ${pod} has ${n} in its env`);
    }
    assert.deepEqual(held(this, found, SANDBOX_TIER), [], `the harness container of ${pod} holds the Sandbox's tier`);
  },
);

Then(
  "the harness container of the Instance Custodian has the values of harness.env and harness.envFrom, and no value of the Sandbox's tier",
  { timeout: 300_000 },
  async function (this: E2EWorld) {
    const marks = marksOf(this);
    const pod = await instanceCustodianPod(this);
    const found = await nodeScan(this, pod, "harness");
    for (const n of HARNESS_TIER) {
      assert.ok(found[marks[n]!]!.env.length > 0, `the harness container of ${pod} has ${n} in its env`);
    }
    assert.deepEqual(held(this, found, SANDBOX_TIER), [], `the harness container of ${pod} holds the Sandbox's tier`);
  },
);

/**
 * The Sandbox container holds the Sandbox's tier and no value of the Harness's tier (ADR-0059,
 * ADR-0076), and each other container of the pair holds neither tier: `proxy` and `effector` of the
 * Workspace's Custodian.
 */
Then(
  "the Sandbox container has the values of sandbox.env and sandbox.envFrom and no value of the Harness's tier, and no other container of the pair holds a value of either tier",
  { timeout: 300_000 },
  async function (this: E2EWorld) {
    const marks = marksOf(this);
    const sandbox = await sandboxPodOf(this);
    const inSandbox = await nodeScan(this, sandbox, SANDBOX_CONTAINER);
    for (const n of SANDBOX_TIER) {
      assert.ok(inSandbox[marks[n]!]!.env.length > 0, `the sandbox container of ${sandbox} has ${n} in its env`);
    }
    assert.deepEqual(held(this, inSandbox, HARNESS_TIER), [], `the sandbox container holds the Harness's tier`);
    // Each other container of the Sandbox's pod, where the Workspace has one.
    const containers = (
      await kubectl(this, ["get", `pod/${sandbox}`, "-o", "jsonpath={.spec.containers[*].name}"])
    ).split(/\s+/);
    for (const c of containers.filter((c) => c && c !== SANDBOX_CONTAINER)) {
      const found = await nodeScan(this, sandbox, c);
      assert.deepEqual(held(this, found, [...HARNESS_TIER, ...SANDBOX_TIER]), [], `${c} of ${sandbox} holds a tier`);
    }
    const { pod: custodian } = await workspaceHarness(this);
    const effector = await shellEnvScan(this, custodian, "effector");
    assert.deepEqual(
      held(this, effector, [...HARNESS_TIER, ...SANDBOX_TIER]),
      [],
      `effector of ${custodian} holds a tier`,
    );
    const proxy = await debugEnvScan(this, custodian, "proxy");
    assert.deepEqual(held(this, proxy, [...HARNESS_TIER, ...SANDBOX_TIER]), [], `proxy of ${custodian} holds a tier`);
  },
);
