// The @model tier keeps every trial's evidence (ADR-0066): one folder per trial, pass or not, under
// `features/.tmp/model-trials/<id>--<model>/<cell>/<runId>/`. The readings are pure, in
// `features/lib/model-evidence.ts`; this file is what touches the cluster.
//
// A trial's witnesses do not outlive it. A Workspace is reaped when its run settles (ADR-0012): its
// Sandbox and its Custodian pod go, and their logs with them; the namespace is deleted at teardown.
// So the tier begins to keep a trial the moment its run starts — follows the `harness` and the
// `effector` containers of the Workspace's Custodian pod (ADR-0068) from the moment its Workspace
// object names the pod, reads the Harness's history view while the pod lives, and follows each
// Agent's stream for its settlements, so the one that lands just before the reap is kept too — and
// writes each file as it changes, so a
// trial that hangs until its timeout still leaves what it had. Every probe only reads: a probe that
// fails writes why into its file and never changes what the next trial does. A Menu-only driver
// measures the kept conversation, so a failed follow leaves that trial unmeasured; no other probe
// fails the trial.

import { AsyncLocalStorage } from "node:async_hooks";
import {
  HarnessWire,
  instanceHarnessAt,
  INSTANCE_CUSTODIAN_POD,
  workspacesOfRun,
  type HarnessAt,
} from "./model-harness.ts";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  containerRun,
  conversationsIn,
  followAcross,
  historyFile,
  historyIid,
  publishedCommits,
  saidNote,
  settledIn,
  STREAM_NEXT_OFFSET,
  streamPath,
  trialUsageAcross,
  unavailable,
  type Kept,
  type PodSeen,
  type SettlementSeen,
  type Usage,
} from "../lib/model-evidence.ts";
import { follow, keptOfRun } from "../lib/model-said.ts";

/** What the tier reads a trial's evidence with, bound to the scenario's namespace. */
export type EvidenceProbes = {
  namespace: string;
  /** `kubectl --namespace <ns> ...`, answering stdout. */
  kubectl: (args: string[]) => Promise<string>;
  /** The instance's signing key, from which the key of each placement is derived (ADR-0058). */
  signingKey: () => Promise<Buffer>;
  /** The push remote's log from `main` to a published commit. */
  pushLog: (commit: string) => Promise<string>;
};

/** One trial in flight: set around a driver, read by the step that starts its run. */
export type TrialContext = {
  /** The trial's marker, which its prompt carries (Menu-only claims). */
  marker: string;
  /** Whether the claim's trial runs in a Sandbox; otherwise on the Instance Harness. */
  sandbox: boolean;
  /** Whether the claim pushes: its record's published commits are logged off the push remote. */
  push: boolean;
  /** Whether a Sandbox claim's Workspace encloses a Menu-only seat, whose Turns run on the
   * Instance Harness: its trial keeps that side too, in the trial folder's `instance/`. */
  instance: boolean;
  /** The claim's seat is in a `workspace()` that the claim's own workflow does not declare (a
   * Menu-only claim on the guest harness axis, `_guest.ts`): its Instance ID is known only from its
   * prompt, so no history is read before the prompt prints. */
  seatFromPrompt?: true;
  /** When the trial began (RFC 3339): the Instance Harness's log is kept from here. */
  since: string;
  /** The trial's folder, once its run id is known. */
  dirFor: (runId: string) => string;
  probes: EvidenceProbes;
  evidence?: TrialEvidence;
};

export const trialContext = new AsyncLocalStorage<TrialContext>();

/** The evidence of each run in flight, by run id: what a status read records into. */
const byRun = new Map<string, TrialEvidence>();

/** Begin keeping the trial's evidence now that its run exists; nothing outside a trial. Never
 * throws: the step that started the run goes on whatever the keeping does. */
export function beginEvidence(runId: string): void {
  const ctx = trialContext.getStore();
  if (!ctx || ctx.evidence) return;
  try {
    ctx.evidence = new TrialEvidence(runId, ctx);
    byRun.set(runId, ctx.evidence);
  } catch {
    // Evidence never fails a trial.
  }
}

/**
 * The trial's printed conversation as the evidence keeps it (`conversation.txt`), read once the
 * run's lines stopped changing: the follow streams the log, so the last lines of a Turn that
 * settled a moment ago can still be on their way. A Menu-only trial's is its own run's lines of the
 * Instance Harness log. The one source of a driver's measurement and of the kept file, so the
 * measurement reads every container the follow attached to, where `kubectl logs` reads only the
 * current one and loses what a restart or a rotation dropped.
 */
export async function keptConversation(runId: string): Promise<string> {
  const evidence = byRun.get(runId);
  if (evidence === undefined)
    throw new Error(`no evidence is kept for run ${runId}: the trial's log was never followed`);
  return evidence.quiet();
}

/** Record a status a driver read: the Machine's final record is the last one. */
export function recordStatus(runId: string, status: unknown): void {
  byRun.get(runId)?.record(status);
}

/** How often the history view is read while the trial runs (and each time a stream settles), how
 * often the Agents seen are looked for to follow their streams, and the follows' files written. */
const HISTORY_EVERY_MS = 15_000;
const AGENTS_EVERY_MS = 2_000;
const WRITE_EVERY_MS = 5_000;
/** A long-poll the Harness holds 25 s (ADR-0027); past this the read is given up and made again. */
const STREAM_READ_MS = 40_000;
/** How long a Sandbox trial's follows may take to end on their own after the driver returned:
 * the reap at settle ends them. */
const REAP_GRACE_MS = 30_000;
/** How long the run's printed lines stay unchanged before a driver reads them, and the longest it
 * waits for that. */
const QUIET_MS = 2_000;
const QUIET_MAX_MS = 15_000;

export class TrialEvidence {
  /** The trial's folder; `undefined` when it could not be named, and then nothing is written. */
  readonly dir: string | undefined;
  private stopped = false;
  private readonly abort = new AbortController();
  /** The trial's Harness wire, held open for the trial so a long-poll and the view reads share one
   * port-forward (ADR-0058). */
  private wire: HarnessWire | undefined;
  private readonly settled = new Map<string, SettlementSeen[]>();
  private readonly streams = new Map<string, Promise<void>>();
  private readonly written = new Map<string, string>();
  private writing: Promise<void> = Promise.resolve();
  /** The Custodian pod whose `harness` container is the trial's Harness. */
  private pod: string | undefined;
  /** The trial's Harness on its wire, once its key is known. */
  private at: HarnessAt | undefined;
  private harness: Kept | undefined;
  private effector: Kept | undefined;
  private notSeen = "no Workspace of the run named its Custodian pod";
  private noEffector: string | undefined;
  private last: unknown;
  private readonly history = new Map<string, string>();
  private historyWhy = "the history view was never read";
  private readonly loops: Promise<void>[];
  /** The Instance Harness side of a Sandbox trial whose Workspace encloses a Menu-only seat. It is
   * not in `byRun`: a status and the kept conversation stay the Sandbox side's. */
  private readonly instanceSide: TrialEvidence | undefined;

  readonly runId: string;
  private readonly ctx: TrialContext;
  /** This is another evidence's Instance Harness side: the run's status is kept by the Sandbox
   * side, and only the conversations whose prompt printed here are read. */
  private readonly side: boolean;

  constructor(runId: string, ctx: TrialContext, side = false) {
    this.runId = runId;
    this.ctx = ctx;
    this.side = side;
    try {
      this.dir = ctx.dirFor(runId);
    } catch {
      this.dir = undefined; // Evidence never fails a trial: the note is still read.
    }
    if (ctx.sandbox && ctx.instance)
      this.instanceSide = new TrialEvidence(
        runId,
        {
          ...ctx,
          sandbox: false,
          push: false,
          instance: false,
          evidence: undefined,
          dirFor: (id) => join(ctx.dirFor(id), "instance"),
        },
        true,
      );
    this.loops = [
      (ctx.sandbox ? this.watchSandbox() : this.watchInstance()).catch(() => {}),
      this.pollHistory().catch(() => {}),
      this.flushEvery().catch(() => {}),
    ];
  }

  /** The Machine's record, written when it changes. */
  record(status: unknown): void {
    this.last = status;
    this.keep("record.json", `${JSON.stringify(status, null, 2)}\n`);
  }

  /**
   * End the trial's keeping: let a Sandbox trial's follows end at the reap, stop them, read the
   * history once more, log the published commits, and write every file. Answers the note's head:
   * what the model called, read off the kept conversation. Never throws.
   */
  async finish(): Promise<string> {
    const side = this.instanceSide?.finish();
    try {
      const follows = [this.harness?.closed, this.effector?.closed].filter((p) => p !== undefined);
      if (this.ctx.sandbox && follows.length > 0) await Promise.race([Promise.all(follows), sleep(REAP_GRACE_MS)]);
      else await sleep(2_000); // the Instance Harness's last lines of the trial
      // The Instance Harness outlives the trial: its view is read once more, then the streams end.
      if (!this.ctx.sandbox) await this.readHistory().catch(() => {});
      this.stopped = true;
      this.abort.abort();
      await Promise.all(this.loops);
      await Promise.all(this.streams.values());
      await Promise.all([this.harness?.stop(), this.effector?.stop()]);
      if (this.ctx.push) await this.keepPushLog();
      this.flush();
      await this.writing;
    } catch {
      // Evidence never fails a trial.
    } finally {
      this.stopped = true;
      this.abort.abort();
      this.wire?.close();
      if (byRun.get(this.runId) === this) byRun.delete(this.runId);
      await side;
    }
    return saidNote(this.conversation(), this.ctx.marker, this.harness?.why ?? this.notSeen);
  }

  /** What the trial's model answers spent: the sum over every settlement its evidence kept, from
   * the history views and the streams of its own conversations, on each Harness it kept
   * (`trialUsageAcross`). `undefined` when no kept settlement carries a usage. Read after
   * `finish`, it is the whole trial's. */
  spent(): Usage | undefined {
    try {
      return trialUsageAcross(this.sides());
    } catch {
      return undefined; // Evidence never fails a trial.
    }
  }

  /** What this evidence kept off each Harness: its own, then its Instance Harness side's. */
  private sides(): Array<{ views: Map<string, string>; settled: Map<string, SettlementSeen[]> }> {
    return [{ views: this.history, settled: this.settled }, ...(this.instanceSide?.sides() ?? [])];
  }

  /** The kept conversation: a Workspace's whole Harness log (its Custodian serves one run), or the run's
   * own lines of the Instance Harness log, which every Menu-only trial in flight prints into. */
  private conversation(): string {
    if (this.harness === undefined) return unavailable(this.notSeen);
    const text = this.harness.text;
    if (text === "") return unavailable(this.harness.why ?? "the log printed nothing");
    if (this.ctx.sandbox) return text;
    const own = keptOfRun(text, this.runId);
    return own.length > 0 ? `${own.join("\n")}\n` : unavailable(`no line of run ${this.runId} printed in the log`);
  }

  /** The kept conversation once it has not changed for QUIET_MS, or after QUIET_MAX_MS. */
  async quiet(): Promise<string> {
    const deadline = Date.now() + QUIET_MAX_MS;
    let seen = this.conversation();
    let since = Date.now();
    while (Date.now() < deadline && Date.now() - since < QUIET_MS) {
      await sleep(250);
      const now = this.conversation();
      if (now !== seen) {
        seen = now;
        since = Date.now();
      }
    }
    return seen;
  }

  /** A Sandbox claim: find the run's Workspace, then follow its Custodian pod's Harness and Effector
   * from the moment the Workspace object names the pod until the pod is reaped (ADR-0068). */
  private async watchSandbox(): Promise<void> {
    while (!this.stopped && this.pod === undefined) {
      try {
        const named = (await workspacesOfRun(this.ctx.probes.kubectl, this.runId)).find(
          (w) => w.custodian.pod?.name !== undefined,
        );
        this.pod = named?.custodian.pod?.name;
      } catch (err) {
        this.notSeen = `the run's Workspace objects could not be listed: ${message(err)}`;
      }
      if (this.pod === undefined) await this.pause(2_000);
    }
    const pod = this.pod;
    if (pod === undefined) return;
    this.notSeen = `the Custodian pod ${pod} was never seen`;
    let containers: string[] = [];
    while (!this.stopped && containers.length === 0) {
      containers = ((await this.podJson(pod)).spec?.containers ?? []).map((c) => c.name);
      if (containers.length === 0) await this.pause(1_000);
    }
    if (containers.length === 0) return;
    this.harness = await this.followContainer(pod, "harness", true);
    if (containers.includes("effector")) this.effector = await this.followContainer(pod, "effector", true);
    else this.noEffector = `the Custodian pod ${pod} has no effector container`;
  }

  /** A Menu-only claim: the Instance Harness's printed conversation from the trial's start, across
   * a pod the step deletes and the StatefulSet makes again. */
  private async watchInstance(): Promise<void> {
    this.pod = INSTANCE_CUSTODIAN_POD;
    this.notSeen = `the Instance Harness log of ${INSTANCE_CUSTODIAN_POD} was not followed yet`;
    this.harness = await this.followContainer(INSTANCE_CUSTODIAN_POD, "harness", false, this.ctx.since);
  }

  /**
   * Follow one container, timestamped, and follow it again when it had printed nothing, restarted,
   * or (the Instance Harness) its pod was made again. A Workspace's Custodian pod that is gone was
   * reaped: its
   * follow ends there.
   */
  private async followContainer(pod: string, container: string, reaped: boolean, since?: string): Promise<Kept> {
    let seen = containerRun(await this.podJson(pod), container);
    const args = [
      "--namespace",
      this.ctx.probes.namespace,
      "logs",
      "-f",
      `pod/${pod}`,
      "-c",
      container,
      "--timestamps",
      ...(since ? [`--since-time=${since}`] : []),
    ];
    return followAcross(
      () => follow("kubectl", args),
      async (printed) => {
        while (!this.stopped) {
          const now = containerRun(await this.podJson(pod), container);
          if (now === undefined && reaped) return false;
          if (now !== undefined && (!printed || now !== seen)) {
            seen = now;
            return true;
          }
          await this.pause(1_000);
        }
        return false;
      },
      { pauseMs: 2_000 },
    );
  }

  /**
   * While the trial runs: follow the stream of each Agent seen in the conversation, and read the
   * Harness history view of each now and then.
   */
  private async pollHistory(): Promise<void> {
    let lastRead = 0;
    while (!this.stopped) {
      if (this.pod !== undefined) {
        for (const { agent, iid } of this.conversations()) {
          if (!this.streams.has(iid))
            this.streams.set(
              iid,
              this.followStream(agent, iid).catch(() => {}),
            );
        }
        if (Date.now() - lastRead >= HISTORY_EVERY_MS) {
          lastRead = Date.now();
          await this.readHistory().catch(() => {});
        }
      }
      await this.pause(AGENTS_EVERY_MS);
    }
  }

  /** The conversations whose prompt printed in the kept conversation, each with its Agent. */
  private conversations(): Array<{ agent: string; iid: string }> {
    return conversationsIn(this.conversation());
  }

  /** One read of each conversation's history (or of one, `only`); a 200 replaces the last view
   * kept, anything else is kept only while there is none. Before any prompt printed, the claim
   * Agent's continued conversation is asked for, except on a side or a seat the axis moved into a
   * `workspace()`: its seat's Instance ID is known only from its prompt. */
  private async readHistory(only?: { agent: string; iid: string }): Promise<void> {
    if (this.pod === undefined) return;
    const printed = this.conversations();
    const fallback = this.ctx.sandbox ? "coder" : "advisor";
    const reads =
      only !== undefined
        ? [only]
        : printed.length > 0
          ? printed
          : this.side || this.ctx.seatFromPrompt
            ? []
            : [{ agent: fallback, iid: historyIid(this.runId, this.ctx.sandbox, fallback) }];
    for (const { agent, iid } of reads) {
      try {
        const res = await this.get(`/agents/${encodeURIComponent(agent)}/${encodeURIComponent(iid)}?view=history`);
        const view = `HTTP ${res.status}\n${await res.text()}\n`;
        if (res.status === 200 || !this.history.has(iid))
          this.history.set(iid, `read at ${new Date().toISOString()}\n${view}`);
      } catch (err) {
        this.historyWhy = `the history view of ${iid} could not be read: ${message(err)}`;
      }
    }
  }

  /**
   * Follow one Agent's stream from its start, long-polled as the Orchestrator reads it (ADR-0027),
   * and keep each `submission-settled` it carries the moment it lands: the settlement of a Turn
   * just before the reap, whose view can be too late to read, is kept off its stream. Each one
   * also has the view read again at once. Ends at the stop, or when a Workspace's Custodian pod is reaped.
   */
  private async followStream(agent: string, iid: string): Promise<void> {
    let offset = "0";
    const kept = this.settled.get(iid) ?? [];
    this.settled.set(iid, kept);
    while (!this.stopped) {
      try {
        const res = await this.get(streamPath(agent, iid, offset), STREAM_READ_MS);
        if (res.status === 200 || res.status === 204) {
          offset = res.headers.get(STREAM_NEXT_OFFSET) ?? offset;
          const fresh =
            res.status === 200
              ? settledIn(await res.json()).filter((s) => !kept.some((k) => k.submissionId === s.submissionId))
              : [];
          if (fresh.length > 0) {
            kept.push(...fresh);
            this.flush();
            void this.readHistory({ agent, iid }).catch(() => {});
          }
          continue;
        }
        await res.body?.cancel(); // 404: the conversation is not seated yet
      } catch {
        // A forward or a read that failed: made again below while the pod lives.
      }
      if (this.stopped) return;
      if (
        this.ctx.sandbox &&
        this.pod !== undefined &&
        containerRun(await this.podJson(this.pod), "harness") === undefined
      )
        return; // reaped
      await this.pause(1_000);
    }
  }

  /** One read of the trial's Harness on its wire, as the Orchestrator reads it (ADR-0058). */
  private async get(path: string, ms = 10_000): Promise<Response> {
    const at = (this.at ??= await this.harnessAt());
    this.wire ??= new HarnessWire(this.ctx.probes.namespace, at, this.ctx.probes.signingKey);
    return this.wire.fetch(path, { signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(ms)]) });
  }

  /** The trial's Harness: the Instance Harness, or the Harness of the Workspace whose Custodian pod
   * is followed, once its Workspace object names the Harness's key. */
  private async harnessAt(): Promise<HarnessAt> {
    if (!this.ctx.sandbox) return instanceHarnessAt(this.ctx.probes.kubectl);
    const w = (await workspacesOfRun(this.ctx.probes.kubectl, this.runId)).find(
      (v) => v.custodian.pod?.name === this.pod && v.custodian.harnessKey !== undefined,
    );
    if (this.pod === undefined || w === undefined) throw new Error("the Workspace names no key of its Harness yet");
    return { pod: this.pod, placement: w.name, harnessKey: w.custodian.harnessKey! };
  }

  /** The push remote's log from `main` to each published commit of the final record. */
  private async keepPushLog(): Promise<void> {
    const commits = publishedCommits(this.last as Parameters<typeof publishedCommits>[0]);
    if (commits.length === 0) {
      this.keep("push-log.txt", unavailable("no published commit in the Machine's final record"));
      return;
    }
    const parts: string[] = [];
    for (const commit of commits) {
      let log: string;
      try {
        log = await this.ctx.probes.pushLog(commit);
      } catch (err) {
        log = unavailable(message(err));
      }
      parts.push(`--- main..${commit} ---\n${log}`);
    }
    this.keep("push-log.txt", parts.join(""));
  }

  private async flushEvery(): Promise<void> {
    while (!this.stopped) {
      this.flush();
      await this.pause(WRITE_EVERY_MS);
    }
  }

  /** Write what is kept so far. */
  private flush(): void {
    this.keep("conversation.txt", this.conversation());
    if (this.ctx.sandbox) {
      this.keep(
        "effector.txt",
        this.effector === undefined
          ? unavailable(this.noEffector ?? this.notSeen)
          : this.effector.text !== ""
            ? this.effector.text
            : unavailable(this.effector.why ?? "the log printed nothing"),
      );
    }
    this.keep("harness-history.txt", historyFile(this.history, this.settled, this.historyWhy));
    if (this.last === undefined && !this.side) this.keep("record.json", unavailable("no status of the run was read"));
  }

  /** Write `name` when its content changed; writes are serial, and a failed write is dropped. */
  private keep(name: string, content: string): void {
    const dir = this.dir;
    if (dir === undefined || this.written.get(name) === content) return;
    this.written.set(name, content);
    this.writing = this.writing.then(async () => {
      try {
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, name), content);
      } catch {
        // Evidence never fails a trial.
      }
    });
  }

  private async podJson(pod: string): Promise<PodSeen> {
    try {
      return JSON.parse(await this.ctx.probes.kubectl(["get", `pod/${pod}`, "-o", "json"])) as PodSeen;
    } catch {
      return {};
    }
  }

  /** Sleep up to `ms`, waking within a second of the stop. */
  private async pause(ms: number): Promise<void> {
    for (let left = ms; left > 0 && !this.stopped; left -= 1_000) await sleep(Math.min(left, 1_000));
  }
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err)).trim();
