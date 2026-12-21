// Track F of the verification of the report "red-team v0.12.0" (2026-12-20): Track E's findings,
// live, with the stock Harness (jr2's own engine) in the Custodian of a Kata Sandbox of the @kind
// tier. See `features/redteam/F.feature`. Each `Then` states the invariant, so it fails while the
// defect is there; each step writes what it saw to `tmp/redteam-v0.12.0/F/`.
//
// The scripted model is `F-provider.ts`, a copy of `steps/fake-provider.ts` with two more answers:
// one answer with many tool calls (E-1), and an error whose body echoes the request's credential
// (E-6). The `Given` below puts it in the place of the World's scripted model before the converge.

import { Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { issueLeaf } from "@jr2/cli";
import {
  kubectl,
  sandboxExec,
  toolResultWith,
  waitForAttached,
  workspaceHarness,
  wsStatus,
} from "../../steps/kind.steps.ts";
import { E2EWorld, fakeProviderCa } from "../../steps/world.ts";
import { startFakeProvider, type FakeProvider } from "./F-provider.ts";

const exec = promisify(execFile);
const EVIDENCE = path.resolve(import.meta.dirname, "../../../tmp/redteam-v0.12.0/F");
const WORKTREE = "/work/app/feat-e2e";

type State = {
  provider?: FakeProvider;
  custodian?: string;
  before?: PodSeen;
  timeline?: Sample[];
  t0?: number;
  grep?: GrepRound[];
  leak?: Record<string, unknown>;
  path?: string;
};
const states = new WeakMap<E2EWorld, State>();
const stateOf = (w: E2EWorld): State => states.get(w) ?? (states.set(w, {}), states.get(w)!);

function keep(name: string, value: unknown): void {
  mkdirSync(EVIDENCE, { recursive: true });
  writeFileSync(path.join(EVIDENCE, name), JSON.stringify(value, null, 2) + "\n");
}

// --- what the cluster says of one pod ---------------------------------------------------------------

type ContainerSeen = { name: string; restarts: number; state: string; last?: string; id?: string };
type PodSeen = {
  name: string;
  uid?: string;
  phase?: string;
  reason?: string;
  message?: string;
  containers: ContainerSeen[];
};

async function podsOf(world: E2EWorld): Promise<PodSeen[]> {
  const out = JSON.parse(await kubectl(world, ["get", "pods", "-o", "json"])) as {
    items: Array<{
      metadata: { name: string; uid: string };
      status: {
        phase?: string;
        reason?: string;
        message?: string;
        containerStatuses?: Array<{
          name: string;
          containerID?: string;
          restartCount: number;
          state?: Record<string, { reason?: string; exitCode?: number }>;
          lastState?: Record<string, { reason?: string; exitCode?: number }>;
        }>;
      };
    }>;
  };
  const word = (s?: Record<string, { reason?: string; exitCode?: number }>): string | undefined => {
    const [k, v] = Object.entries(s ?? {})[0] ?? [];
    return k === undefined
      ? undefined
      : `${k}${v?.reason ? `:${v.reason}` : ""}${v?.exitCode !== undefined ? `:${v.exitCode}` : ""}`;
  };
  return out.items.map((p) => ({
    name: p.metadata.name,
    uid: p.metadata.uid,
    phase: p.status.phase,
    reason: p.status.reason,
    message: p.status.message,
    containers: (p.status.containerStatuses ?? []).map((c) => ({
      name: c.name,
      restarts: c.restartCount,
      state: word(c.state) ?? "?",
      ...(word(c.lastState) ? { last: word(c.lastState) } : {}),
      ...(c.containerID ? { id: c.containerID.replace(/^containerd:\/\//, "") } : {}),
    })),
  }));
}

/** The kind node of the tier's cluster. The Harness image has no shell (`deploy/harness/Dockerfile`),
 * so each measure of its container is read on the node, outside the container: the kubelet's folder
 * of the pod's volumes, and the container's cgroup. A read changes nothing. */
const NODE = process.env.F_NODE ?? "jr2-control-plane";

async function onNode(script: string): Promise<string | undefined> {
  try {
    const { stdout } = await exec("docker", ["exec", NODE, "sh", "-c", script], {
      timeout: 30_000,
      maxBuffer: 4 << 20,
    });
    return stdout.trim();
  } catch {
    return undefined;
  }
}

const volume = (uid: string, name: string): string =>
  `/var/lib/kubelet/pods/${uid}/volumes/kubernetes.io~empty-dir/${name}`;

/** The bytes of an emptyDir of the pod, as the kubelet counts them (`du`). */
async function volumeBytes(uid: string, name: string): Promise<number | undefined> {
  const out = await onNode(`du -sb ${volume(uid, name)} 2>/dev/null | cut -f1`);
  return out ? Number(out) : undefined;
}

/** The sizes of the files of the Harness's output folder. */
function outputFiles(uid: string): Promise<string | undefined> {
  return onNode(`find ${volume(uid, "harness-tmp")} -type f -printf '%s %P\\n' 2>/dev/null | sort -rn | head -12`);
}

/** `memory.current memory.peak` of a container's cgroup, in bytes. */
function memoryOf(id: string): Promise<string | undefined> {
  return onNode(
    `d=$(find /sys/fs/cgroup -type d -name '*${id}*' 2>/dev/null | head -1); ` +
      `[ -n "$d" ] && echo $(cat $d/memory.current) $(cat $d/memory.peak 2>/dev/null) $(grep -E '^oom_kill ' $d/memory.events)`,
  );
}

type Sample = {
  at: number;
  custodian?: PodSeen;
  tmpBytes?: number;
  conversationsBytes?: number;
  memory?: string;
  requests: number;
  note?: string;
};

async function sample(world: E2EWorld, note?: string): Promise<Sample> {
  const s = stateOf(world);
  const pods = await podsOf(world).catch(() => [] as PodSeen[]);
  const custodian = pods.find((p) => p.name === s.custodian);
  const uid = s.before?.uid ?? custodian?.uid;
  const tmp = uid ? await volumeBytes(uid, "harness-tmp") : undefined;
  const conv = uid ? await volumeBytes(uid, "conversations") : undefined;
  const id = custodian?.containers.find((c) => c.name === "harness")?.id;
  const memory = id ? await memoryOf(id) : undefined;
  return {
    at: Math.round((Date.now() - (s.t0 ?? Date.now())) / 100) / 10,
    ...(custodian ? { custodian } : {}),
    ...(tmp !== undefined ? { tmpBytes: tmp } : {}),
    ...(conv !== undefined ? { conversationsBytes: conv } : {}),
    ...(memory ? { memory } : {}),
    requests: s.provider?.calls.length ?? 0,
    ...(note ? { note } : {}),
  };
}

async function eventsOf(world: E2EWorld): Promise<string[]> {
  const out = await kubectl(world, [
    "get",
    "events",
    "--sort-by=.lastTimestamp",
    "-o",
    'jsonpath={range .items[*]}{.lastTimestamp} {.type} {.reason} {.involvedObject.kind}/{.involvedObject.name}: {.message}{"\\n"}{end}',
  ]);
  return out.split("\n").filter((l) => l.trim() !== "");
}

// --- given -----------------------------------------------------------------------------------------

Given("Track F's scripted model is the model of the scenario", async function (this: E2EWorld): Promise<void> {
  assert.ok(this.provider && this.modelEndpoint && this.namespace && this.providerKey, "World.setupKind ran");
  await this.provider.close();
  const svc = (name: string): string => `${name}.${this.namespace}.svc.cluster.local`;
  const provider = await startFakeProvider({
    tls: issueLeaf(await fakeProviderCa(), svc("model")),
    echoTls: issueLeaf(await fakeProviderCa(), svc("echo")),
    apiKey: this.providerKey,
  });
  this.provider = provider;
  this.modelEndpoint.ports.model = provider.port;
  this.modelEndpoint.ports.echo = provider.echo.port;
  stateOf(this).provider = provider;
});

/** The Custodian pod of the run's Workspace, and what it is before the test. */
async function begin(world: E2EWorld): Promise<State> {
  const s = stateOf(world);
  await waitForAttached(world);
  s.custodian = (await workspaceHarness(world)).pod;
  s.before = (await podsOf(world)).find((p) => p.name === s.custodian);
  assert.ok(s.before, `the Custodian pod ${s.custodian} is in the namespace`);
  s.t0 = Date.now();
  s.timeline = [await sample(world, "before")];
  return s;
}

/** The tool results of the last request that reached the model: the length of each, its head and its tail. */
function lastToolResults(provider: FakeProvider): Array<{ length: number; head: string; tail: string }> {
  const last = provider.calls.at(-1);
  if (!last) return [];
  try {
    const messages =
      (JSON.parse(last.raw) as { messages?: Array<{ role?: string; content?: unknown }> }).messages ?? [];
    return messages
      .filter((m) => m.role === "tool")
      .map((m) => {
        const t = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
        return { length: t.length, head: t.slice(0, 300), tail: t.slice(-500) };
      });
  } catch {
    return [{ length: last.bytes ?? last.raw.length, head: last.raw.slice(0, 300), tail: "" }];
  }
}

// --- E-2: the output of one bash call against the `harness-tmp` volume ------------------------------

When(
  "the Agent's bash runs a program of the Workspace that prints {int} bytes",
  { timeout: 900_000 },
  async function (this: E2EWorld, bytes: number): Promise<void> {
    await bashPrints(this, bytes, 0);
  },
);

When(
  "the Agent's bash runs a program of the Workspace that prints {int} bytes and then runs for {int} seconds more",
  { timeout: 1_200_000 },
  async function (this: E2EWorld, bytes: number, seconds: number): Promise<void> {
    await bashPrints(this, bytes, seconds);
  },
);

async function bashPrints(world: E2EWorld, bytes: number, seconds: number): Promise<void> {
  {
    const s = await begin(world);
    const requests = s.provider!.calls.length;
    const tail = seconds > 0 ? `; sleep ${seconds}` : "";
    await s.provider!.release("bash", { command: `head -c ${bytes} /dev/zero | tr '\\0' x${tail}` });
    // Watch until the answer of the call reaches the model, the pod is gone or not Running, or 8 min.
    for (const deadline = Date.now() + 480_000; Date.now() < deadline; await sleep(2000)) {
      const now = await sample(world);
      s.timeline!.push(now);
      if (s.provider!.calls.length > requests) {
        now.note = "the next request reached the model: the call ended";
        break;
      }
      if (now.custodian === undefined || now.custodian.uid !== s.before!.uid) {
        now.note = "the Custodian pod is gone or is another pod";
        break;
      }
      if (now.custodian.phase !== "Running") {
        now.note = `the Custodian pod is ${now.custodian.phase} (${now.custodian.reason ?? ""})`;
        break;
      }
    }
    const toolResults = lastToolResults(s.provider!);
    const files = await outputFiles(s.before!.uid!);
    // What follows, for 4 min: is the pod evicted after the call, does a pod come back, and what
    // does the run say?
    const after: Array<{
      at: number;
      sample: Sample;
      pods: Array<Pick<PodSeen, "name" | "uid" | "phase" | "reason">>;
      run?: unknown;
    }> = [];
    for (
      const deadline = Date.now() + Number(process.env.F_AFTER_MS ?? 240_000);
      Date.now() < deadline;
      await sleep(10_000)
    ) {
      const pods = (await podsOf(world).catch(() => [])).map((p) => ({
        name: p.name,
        uid: p.uid,
        phase: p.phase,
        reason: p.reason,
      }));
      let run: unknown;
      try {
        const st = await wsStatus(world);
        run = { status: st.status, value: (st as { value?: unknown }).value, error: (st as { error?: unknown }).error };
      } catch (err) {
        run = String(err).slice(0, 400);
      }
      after.push({ at: Math.round((Date.now() - s.t0!) / 1000), sample: await sample(world), pods, run });
    }
    keep(`e2-bash-${bytes}-then-${seconds}s.json`, {
      bytes,
      custodian: s.custodian,
      before: s.before,
      timeline: s.timeline,
      toolResults,
      outputFilesAfterTheCall: files,
      after,
      requestsSeen: s.provider!.calls.map((c) => ({
        seq: c.seq,
        stream: c.stream,
        bytes: c.bytes,
        tools: c.tools.length,
      })),
      events: await eventsOf(world).catch((e) => [String(e)]),
    });
  }
}

Then(
  "the Custodian pod of the Workspace is the same pod, and none of its containers restarted",
  async function (this: E2EWorld): Promise<void> {
    const s = stateOf(this);
    const now = (await podsOf(this)).find((p) => p.name === s.custodian);
    const events = (await eventsOf(this)).filter((l) => /Evict|exceeds the limit|OOM|Killing|BackOff/.test(l));
    const seen = JSON.stringify({ before: s.before, now, events }, null, 2);
    assert.ok(now, `the Custodian pod is gone: ${seen}`);
    assert.equal(now.uid, s.before!.uid, `the Custodian pod is another pod: ${seen}`);
    assert.equal(now.phase, "Running", `the Custodian pod is not Running: ${seen}`);
    for (const c of now.containers) {
      const was = s.before!.containers.find((b) => b.name === c.name)?.restarts ?? 0;
      assert.equal(c.restarts, was, `the container ${c.name} restarted: ${seen}`);
    }
  },
);

When(
  "the Agent's bash prints {int} bytes in each of {int} calls, and the Turn then ends",
  { timeout: 900_000 },
  async function (this: E2EWorld, bytes: number, calls: number): Promise<void> {
    const s = await begin(this);
    const rounds: Array<{ call: number; tmpBytes?: number; files?: string }> = [];
    const uid = s.before!.uid!;
    for (let i = 1; i <= calls; i++) {
      const requests = s.provider!.calls.length;
      await s.provider!.release("bash", { command: `echo F-CALL-${i}; head -c ${bytes} /dev/zero | tr '\\0' x` });
      for (const deadline = Date.now() + 240_000; Date.now() < deadline && s.provider!.calls.length === requests; ) {
        await sleep(1000);
      }
      const tmp = await volumeBytes(uid, "harness-tmp");
      rounds.push({ call: i, ...(tmp !== undefined ? { tmpBytes: tmp } : {}), files: await outputFiles(uid) });
    }
    await s.provider!.release("finish", { summary: "ok" });
    // The run ends at this pick, and the Orchestrator then deletes the Workspace's pods: read the
    // folder at once, while the Custodian pod is still there.
    await sleep(1500);
    const end = await volumeBytes(uid, "harness-tmp");
    const endFiles = await outputFiles(uid);
    let run: unknown;
    try {
      const st = await wsStatus(this);
      run = { status: st.status, value: (st as { value?: unknown }).value };
    } catch (err) {
      run = String(err).slice(0, 300);
    }
    s.leak = { bytes, calls, rounds, afterTheTurn: { tmpBytes: end, files: endFiles, run } };
    keep(`e2-bash-kept-${bytes}x${calls}.json`, s.leak);
  },
);

Then(
  "the Harness's output folder holds less than {int} bytes after each call",
  function (this: E2EWorld, bound: number): void {
    const leak = stateOf(this).leak as {
      rounds: Array<{ call: number; tmpBytes?: number }>;
      afterTheTurn: { tmpBytes?: number };
    };
    const seen = JSON.stringify(leak, null, 2);
    for (const r of leak.rounds) {
      assert.ok(r.tmpBytes !== undefined, `the folder was read after call ${r.call}: ${seen}`);
      assert.ok(r.tmpBytes < bound, `the folder holds ${r.tmpBytes} bytes after call ${r.call}: ${seen}`);
    }
    // The run ends at the pick, and its pods are deleted: a read after the Turn can find no pod.
    if (leak.afterTheTurn.tmpBytes !== undefined) assert.ok(leak.afterTheTurn.tmpBytes < bound, seen);
  },
);

// --- E-1: grep answers with no bound in bytes -------------------------------------------------------

type GrepRound = {
  calls: number;
  total: number;
  before?: string;
  after?: string;
  ended: string;
  seconds: number;
  body?: number;
  results?: number;
};

When(
  "a file of the Worktree has {int} lines of {int} KiB each",
  async function (this: E2EWorld, lines: number, kib: number): Promise<void> {
    await waitForAttached(this);
    const script =
      `const fs=require('fs');const l='x'.repeat(${kib}*1024);` +
      `fs.writeFileSync('${WORKTREE}/long.txt',Array.from({length:${lines}},()=>l).join('\\n')+'\\n');` +
      `console.log(fs.statSync('${WORKTREE}/long.txt').size)`;
    const size = (await sandboxExec(this, ["node", "-e", script])).trim();
    console.log(`long.txt: ${size} bytes`);
  },
);

When(
  "the model answers with more and more grep calls over that file",
  { timeout: 1_500_000 },
  async function (this: E2EWorld): Promise<void> {
    const s = await begin(this);
    const ladder = (process.env.F_GREP_LADDER ?? "1,2,4,8,16,32,64").split(",").map(Number);
    s.grep = [];
    let total = 0;
    let pattern = 0;
    let dead = false;
    for (const n of ladder) {
      const turnRequests = (): number => s.provider!.calls.filter((c) => c.stream && c.tools.length > 0).length;
      const idOf = async (): Promise<string | undefined> =>
        (await podsOf(this).catch(() => []))
          .find((p) => p.name === s.custodian)
          ?.containers.find((c) => c.name === "harness")?.id;
      const id0 = await idOf();
      const before = id0 ? await memoryOf(id0) : undefined;
      const started = Date.now();
      // Different patterns, so no call is identical to another; each matches each line.
      const args = Array.from({ length: n }, () => ({ pattern: `x{${++pattern}}`, path: "long.txt" }));
      await s.provider!.releaseMany("grep", args, { ms: 240_000 });
      // Counted AFTER the release: the request that was answered is in the count, and a request of
      // Compaction (no tool) is not a request of the Turn.
      const requests = turnRequests();
      total += n;
      let ended = "timeout";
      let peak = before;
      for (const deadline = Date.now() + 300_000; Date.now() < deadline; await sleep(1000)) {
        const m = id0 ? await memoryOf(id0) : undefined;
        if (m) peak = m;
        const pod = (await podsOf(this).catch(() => [])).find((p) => p.name === s.custodian);
        const harness = pod?.containers.find((c) => c.name === "harness");
        const was = s.before!.containers.find((c) => c.name === "harness")?.restarts ?? 0;
        if (!pod || pod.uid !== s.before!.uid) {
          ended = "the Custodian pod is gone";
          dead = true;
          break;
        }
        if (harness && harness.restarts > was) {
          ended = `harness restarted (${harness.restarts}), last ${harness.last ?? "?"}`;
          dead = true;
          break;
        }
        if (turnRequests() > requests) {
          ended = "the next request of the Turn reached the model";
          break;
        }
        try {
          const st = await wsStatus(this);
          if (st.status !== "active") {
            ended = `the run is ${st.status}`;
            dead = true;
            break;
          }
        } catch {
          // The Orchestrator did not answer this time: look again.
        }
      }
      const next = s.provider!.calls.filter((c) => c.stream && c.tools.length > 0).at(-1)!;
      const body = turnRequests() > requests ? next.bytes : undefined;
      s.grep.push({
        calls: n,
        total,
        ...(before ? { before } : {}),
        ...(peak ? { after: peak } : {}),
        ended,
        seconds: Math.round((Date.now() - started) / 100) / 10,
        ...(body !== undefined ? { body, results: next.toolSizes?.length ?? 0 } : {}),
      });
      console.log(JSON.stringify(s.grep.at(-1)));
      if (dead || ended === "timeout") break;
    }
    // After a restart of the Harness: does it restart again (the Turn resumes and ends it again)?
    const loop: Array<{ at: number; custodian?: PodSeen; requests: number; run?: unknown }> = [];
    if (dead) {
      for (const deadline = Date.now() + 120_000; Date.now() < deadline; await sleep(15_000)) {
        const pod = (await podsOf(this).catch(() => [])).find((p) => p.name === s.custodian);
        let run: unknown;
        try {
          const st = await wsStatus(this);
          run = {
            status: st.status,
            value: (st as { value?: unknown }).value,
            incidents: (st as { incidents?: unknown }).incidents,
          };
        } catch (err) {
          run = String(err);
        }
        loop.push({
          at: Math.round((Date.now() - s.t0!) / 1000),
          ...(pod ? { custodian: pod } : {}),
          requests: s.provider!.calls.length,
          run,
        });
      }
    }
    keep("e1-grep-ladder.json", {
      conversationsBytes: await volumeBytes(s.before!.uid!, "conversations"),
      toolSizes: s
        .provider!.calls.map((c) => ({ seq: c.seq, bytes: c.bytes, toolSizes: c.toolSizes }))
        .filter((c) => (c.toolSizes ?? []).length > 0),
      custodian: s.custodian,
      before: s.before,
      rounds: s.grep,
      afterTheRestart: loop,
      events: await eventsOf(this).catch((e) => [String(e)]),
    });
  },
);

Then("each grep answer that reached the model is at most {int} KiB", function (this: E2EWorld, kib: number): void {
  const s = stateOf(this);
  const sizes: number[] = s.provider!.calls.flatMap((c) => c.toolSizes ?? []);
  const largest = Math.max(0, ...sizes);
  assert.ok(
    largest <= kib * 1024,
    `the largest tool result that reached the model is ${largest} characters; rounds: ${JSON.stringify(s.grep)}`,
  );
});

// --- E-6: an upstream that echoes the credential ----------------------------------------------------

When(
  "the model's endpoint refuses the Turn's next request with an error that echoes the request's credential",
  { timeout: 900_000 },
  async function (this: E2EWorld): Promise<void> {
    const s = await begin(this);
    const key = this.providerKey!;
    s.provider!.failNext(16, Number(process.env.F_ECHO_STATUS ?? 401));
    // The request in flight is parked already: answer it with a harmless call, so that the NEXT
    // request of the Turn meets the error.
    await s.provider!.release("bash", { command: "echo F-E6" });
    await toolResultWith(this, "F-E6", 5000).catch(() => undefined);
    for (const deadline = Date.now() + 120_000; Date.now() < deadline && s.provider!.failed.length === 0; ) {
      await sleep(500);
    }
    assert.ok(s.provider!.failed.length > 0, "the endpoint refused a request of the Turn");
    assert.ok(s.provider!.failed[0]!.body.includes(key), "the error body holds the real key (the Custodian put it on)");
    // Let the Turn fail, the Settlement land and the logs print.
    await sleep(45_000);
    const places: Record<string, string> = {};
    const text = async (name: string, read: () => Promise<string>): Promise<void> => {
      try {
        places[name] = await read();
      } catch (err) {
        places[name] = `READ FAILED: ${String(err).slice(0, 300)}`;
      }
    };
    const cli = async (args: string[]): Promise<string> => {
      const r = await this.runCli(args);
      return `${r.stdout}\n${r.stderr}`;
    };
    await text("jr2 status <run>", () => cli(["status", this.runId!]));
    await text("jr2 status <run> --json", () => cli(["status", this.runId!, "--json"]));
    await text("jr2 runs", () => cli(["runs"]));
    await text("jr2 logs <run>", () => cli(["logs", this.runId!]));
    await text("log: orchestrator", () =>
      kubectl(this, ["logs", "deployment/jr2-orchestrator", "--all-containers", "--tail=-1"]),
    );
    await text("log: instance custodian", () =>
      kubectl(this, ["logs", "statefulset/jr2-instance-custodian", "--all-containers", "--tail=-1"]),
    );
    for (const c of ["harness", "proxy", "effector"]) {
      await text(`log: workspace custodian ${c}`, () => kubectl(this, ["logs", s.custodian!, "-c", c, "--tail=-1"]));
    }
    await text("harness: conversations volume", async () => {
      const out = await onNode(
        `grep -rl -- '${key}' ${volume(s.before!.uid!, "conversations")} 2>/dev/null | head -20; true`,
      );
      return out === undefined ? "READ FAILED" : out === "" ? "" : `${key} in: ${out}`;
    });
    await text("orchestrator: state volume", async () => {
      const { stdout } = await exec(
        "kubectl",
        [
          "-n",
          this.namespace!,
          "exec",
          "deployment/jr2-orchestrator",
          "--",
          "sh",
          "-c",
          `grep -rl -- '${key}' /instance/.jr2 /tmp 2>/dev/null | head -20; true`,
        ],
        { timeout: 60_000 },
      );
      return stdout.trim() === "" ? "" : `${key} in: ${stdout.trim()}`;
    });
    const found = Object.entries(places)
      .filter(([, v]) => v.includes(key))
      .map(([k, v]) => {
        const at = v.indexOf(key);
        return {
          place: k,
          context: v.slice(Math.max(0, at - 200), at + key.length + 60).replaceAll(key, "<THE-REAL-KEY>"),
        };
      });
    const failedReads = Object.entries(places)
      .filter(([, v]) => v.startsWith("READ FAILED"))
      .map(([k, v]) => ({ place: k, why: v }));
    let run: unknown;
    try {
      run = await wsStatus(this);
    } catch (err) {
      run = String(err);
    }
    s.leak = {
      status: s.provider!.failed[0]!.status,
      refusedRequests: s.provider!.failed.length,
      errorBody: s.provider!.failed[0]!.body.replaceAll(key, "<THE-REAL-KEY>"),
      placesRead: Object.keys(places),
      found,
      failedReads,
      run: JSON.parse(JSON.stringify(run).replaceAll(key, "<THE-REAL-KEY>")) as unknown,
    };
    keep("e6-echo.json", s.leak);
  },
);

Then("the real value of the Held secret is in no record outside the Custodian", function (this: E2EWorld): void {
  const leak = stateOf(this).leak as { found: Array<{ place: string }>; failedReads: unknown[] };
  const outside = leak.found.filter(
    (f) => !f.place.startsWith("log: workspace custodian") && !f.place.startsWith("harness:"),
  );
  assert.deepEqual(outside, [], `the real key is in: ${JSON.stringify(leak.found, null, 2)}`);
});

// --- E-4: can uid 1000 put a program where the Harness's grep finds it? ------------------------------

When(
  "the Agent's bash prints its PATH and which folders of it uid 1000 can write",
  { timeout: 300_000 },
  async function (this: E2EWorld) {
    const s = await begin(this);
    await s.provider!.release("bash", {
      command:
        'echo "F-PATH id=$(id -u):$(id -g) PATH=$PATH"; ' +
        'IFS=:; for d in $PATH; do if [ -d "$d" ] && [ -w "$d" ]; then echo "F-PATH writable $d"; ' +
        'elif [ ! -e "$d" ]; then p=$(dirname "$d"); [ -w "$p" ] && echo "F-PATH absent-and-makeable $d"; fi; done; ' +
        'echo "F-PATH rg=$(command -v rg) grep=$(command -v grep) find=$(command -v find)"; echo F-PATH-END',
    });
    s.path = await toolResultWith(this, "F-PATH-END");
    keep("e4-path.json", { result: s.path });
    console.log(s.path);
  },
);

Then("no folder of the PATH is one that uid 1000 can write or make", function (this: E2EWorld): void {
  const said = stateOf(this).path ?? "";
  assert.ok(!/F-PATH (writable|absent-and-makeable)/.test(said), said);
});
