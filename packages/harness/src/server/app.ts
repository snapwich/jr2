// The Harness wire, served (ADR-0027): the five conversation endpoints, shaped byte-for-byte on
// the stub Harness (`packages/orchestrator/src/turns/stub-harness.ts`, the normative model) with two
// documented divergences. First, a request comes to this app only on the Orchestrator's listener
// for Harnesses, over mutual TLS (ADR-0058, `custodian-wire.ts`): a connection that does not prove
// the Orchestrator's key ends before any route is read. The stub is a host-side test fixture and
// checks nothing.
// Second, a GET (either view) on an unknown conversation is 404. POST creates
// (that is admission) — except an admission for a kept conversation (`kept`, ADR-0062), which is
// 404 on an unknown one and creates nothing — and abort answers `{ aborted: false }`: the stub is inert by design, but a
// real Harness that answered a lost conversation with silence would park a re-attached wait
// forever. Plus ADR-0023's echo (`POST /echo`): the run-narrative events the Orchestrator tees
// here, rendered to this pod's stdout in the printer's idiom. Plus ADR-0063's attach
// (`POST /attach`): the Workspace's Repos into `/work`, run here instead of over `kubectl exec`.
// Plus ADR-0031's lifetime: each conversation persisted to a directory and rebuilt from it on boot,
// the Orchestrator's live set (`PUT /agents`) freeing the rest, and a drain that stops admitting.
// Plus ADR-0067's exec (`/exec/:id`): a Machine's `command` Effect, run in the Sandbox through the
// guest agent. Plus ADR-0062's `GET /memory-kills`: the kills of the guest agent's guard. Plus
// ADR-0087's `GET /report`: the Workspace's figures, which each Settlement here also carries.
// Turn execution and the attach are injected, so this module owns routing alone — wire tests drive it socket-free via `app.request()` and never touch
// pi.

import { Hono } from "hono";
import type { Context } from "hono";
import { AttachFault, attachFault } from "../repo/attach.ts";
import { syncFault } from "../repo/sync.ts";
import { handoffRequestFault } from "../handoff/handoff-bundle.ts";
import { landIdFault, type Landing } from "../handoff/handoff-land.ts";
import { Conversation, type RunSubmission, type UpdatesView } from "../turn/conversation.ts";
import { Execs } from "../guest/exec.ts";
import type { ExecCalls } from "../guest/exec-calls.ts";
import { KEPT_KILLS, killId, PodKills } from "../guest/pod-kills.ts";
import { renderEchoEvent, type PrinterOut } from "../turn/printer.ts";
import {
  conversationDir,
  conversationDirs,
  engineSeat,
  freeDir,
  mcpToolsSeat,
  readRecord,
  recorderAt,
  startRecord,
  type ConversationRecorder,
  type RecordFault,
  type EngineSeat,
  type McpToolsSeat,
  type RecordedConversation,
} from "../engine/record.ts";
import { callNumberOf, execCallFault } from "../wire/exec-call.ts";
import { definitionFault, frameFault, resolveDefinition, type ResolvedDefinition } from "../wire/spec.ts";
import {
  type AgentDefinition,
  type TurnDials,
  LIVE_LONG_POLL,
  STREAM_NEXT_OFFSET_HEADER,
  STREAM_UP_TO_DATE_HEADER,
  VIEW_HISTORY,
  type AbortCause,
  type AdmissionBody,
  type AdmissionRequest,
  type AttachError,
  type AttachPending,
  type AttachRequest,
  type SyncAnswer,
  type SyncRequest,
  type HandoffRequest,
  type HandoffLanded,
  type HandoffStarted,
  HANDOFF_CONTENT_TYPE,
  type AttachResponse,
  MAX_EXEC_CALLS,
  MAX_EXEC_HEAD_BYTES,
  MAX_EXEC_OUTPUT_BYTES,
  MAX_EXEC_PROGRAMS,
  type ExecCall,
  type ExecRequest,
  type ExecStream,
  type HistoryMessage,
  type KillCause,
  type LiveConversation,
  type LiveSetResponse,
  type TitleRequest,
  type TitleResponse,
  type KilledProcess,
  type MemoryKillsResponse,
  type NotKeptResponse,
  type WorkspaceReport,
} from "@jr2/agent-protocol/wire";
import { harnessBoot } from "./workspace-report.ts";
import { noticesOf, steeringOf } from "../wire/notices.ts";
import { ConversationKeeper, type KeepSend } from "../turn/keep.ts";
import { logLine } from "@jr2/agent-protocol/log-line";
import { HEAD_AND_BYTES, headAndBytes, readAtMost, readHeadAndBytes } from "@jr2/agent-protocol/head-and-bytes";

/** One conversation's identity and stream seam, as the app hands it to the turn factory. */
export type ConversationSeat = {
  agentName: string;
  instanceId: string;
  /** The Conversation's `appendMessage` — how the turn puts completed messages on the stream. */
  appendMessage: (message: HistoryMessage) => void;
  /** Where the engine keeps its part of the conversation, and the record it continues from when
   * that part is unreadable (ADR-0031). */
  engineSeat: EngineSeat;
  /** Where the conversation's MCP tools are kept, fixed at its first Turn (ADR-0079). */
  mcpTools: McpToolsSeat;
  /** The kept conversation (ADR-0023): its entries, written in its folder and sent to the
   * Orchestrator in batches. */
  keep: ConversationKeeper;
};

export type HarnessAppDeps = {
  /** Build the turn executor for one conversation — `turn.ts`'s `runSubmissionFor` in
   * production (`main.ts` composes it), a stub in wire tests. */
  runSubmissionFor: (seat: ConversationSeat) => RunSubmission;
  /** A conversation this Harness no longer holds (the live set freed it): what it alone held ends,
   * as its stdio MCP servers do (ADR-0079). Omitted, nothing ends. */
  conversationFreed?: (agentName: string, instanceId: string) => void;
  /** How a batch of a conversation's entries reaches the Orchestrator (`keep.ts`, ADR-0023).
   * Omitted, the entries are written in the conversation's folder and sent nowhere. */
  keepSend?: KeepSend;
  /** How long a drain waits, after its Turns, for the kept conversations' last batches. Default
   * {@link KEEP_DRAIN_MS}; tests shorten it. */
  keepDrainMs?: number;
  /** Reject an admission the turn could not run — the reason, or undefined to accept. Takes the
   * RESOLVED definition (this Submission's dials already layered on), because since ADR-0049 the
   * definition and the dials arrive together and a turn runs the resolution of both: an
   * unresolvable model is caught at ADMISSION, failing the invoke as the state is entered, rather
   * than settling the Submission `failed` mid-run. Injected so this module stays pi-free
   * (`main.ts` closes it over the model registry); omitted, the model is taken on faith — which is
   * what wire tests want. The structural half of the check (`definitionFault`) needs no registry
   * and always runs. */
  checkAdmission?: (resolved: ResolvedDefinition) => string | undefined;
  /** Does this folder exist? The Sandbox's filesystem, asked through the domain's spawner in
   * `main.ts` (ADR-0084). Absent in a test with no `/work`. */
  frameExists?: (path: string) => boolean | Promise<boolean>;
  /** How long one `POST /attach` waits for the attach before it answers 202 "still attaching".
   * Default {@link ATTACH_POLL_MS}; short in tests. */
  attachPollMs?: number;
  /** How long a live long-poll parks before 204 "nothing yet". Default 25s (the stub's
   * cadence); short in tests. */
  longPollMs?: number;
  /** How long a Submission whose Turn is over waits for the Orchestrator's sweep before it settles
   * `aborted` itself (ADR-0024). Default `SWEEP_WAIT_MS`; short in tests. */
  sweepWaitMs?: number;
  /**
   * Deployed as the Instance Harness (`JR2_MENU_ONLY` — deploy.ts), this process admits Menu-only
   * Agents ALONE. The admission carries its own definition (ADR-0049), so without this gate the
   * Orchestrator could POST a `workspace: "write"` definition here and be handed Working tools —
   * code execution in the one pod ADR-0031 claims has none. The mutual TLS (ADR-0058) decides who
   * can try; this gate decides what the definition may be. Placement is definition-wins; a Turn this Harness refuses runs
   * on its Workspace's Harness or nowhere. Omitted (the Harness of a Custodian), every definition admits.
   */
  menuOnly?: boolean;
  /** Asks a model for the title of a run (ADR-0031): `writeTitle` in `custodian-main.ts`. Given to the
   * Instance Harness alone; absent, `POST /title` is a 403. Throws when no title came. */
  title?: (ask: TitleRequest) => Promise<string>;
  /** Why no model of this name can write a title, or undefined: a 400, which no retry helps. */
  checkTitle?: (model: string) => string | undefined;
  /** Where echo lines land — the pod log (`process.stdout`) unless a test collects them. */
  echoOut?: PrinterOut;
  /** Run the attach (ADR-0063) — `attach.ts`'s `attacher()` in production, a stub in wire tests.
   * Omitted, `POST /attach` answers 501: this Harness does not attach. */
  attach?: (req: AttachRequest) => Promise<AttachResponse>;
  /** Run the sync after a push whose published commit is not the Agent's own (ADR-0067) — `sync.ts`'s `syncer()` in production. Omitted,
   * `POST /sync` answers 501. */
  sync?: (req: SyncRequest) => Promise<SyncAnswer>;
  /** Run the bundle step of a Handoff (ADR-0080) — `handoff-bundle.ts`'s `bundleHandoff()` in
   * production. Omitted, `POST /handoff` answers 501. */
  handoff?: (req: HandoffRequest) => ReadableStream<Uint8Array>;
  /** Land the files of a Handoff for the cut whose Effect id is `id` (ADR-0080) —
   * `handoff-land.ts`'s `landHandoff()` in production. Omitted, `PUT /handoffs/<id>` answers 501. */
  land?: (id: string, body: ReadableStream<Uint8Array> | null) => Promise<Landing>;
  /** The execs a `worktree()` runs as (ADR-0067) — one `Execs` per process in production. Omitted,
   * `/exec/<id>` answers 501. */
  execs?: Execs;
  /** What a `command` Effect and a Script run (ADR-0067, ADR-0090) — one `ExecCalls` per process in
   * production. Omitted, `/exec/<id>/calls` answers 501. */
  calls?: ExecCalls;
  /** Hear the memory guard's kills (ADR-0061, layer 4) — the guest agent's, `GuestKills.onKill` in
   * production (ADR-0084): its own, with a `peak`, and the kernel's that it counted, with `processes`; `at` when the kill is older than its report. Each
   * lands on the stream of every conversation whose Submission is running, where the Orchestrator
   * reads it and keeps a workspace notice (ADR-0062). Every kill is also kept for
   * `GET /memory-kills`, under the same id. Omitted, no kill is reported. */
  memoryKills?: (
    listener: (kill: {
      seq?: number;
      peak?: string;
      limit: string;
      processes?: number;
      cause?: KillCause;
      top?: KilledProcess[];
      at?: Date;
    }) => void,
  ) => () => void;
  /** Hear when a `bash` call returned a kill's verdict to its model — `GuestKills.onTold` in
   * production: the conversation goes into that kill's `told` (ADR-0062). */
  memoryTold?: (teller: (seq: number, owner: LiveConversation) => void) => () => void;
  /**
   * The directory every conversation is persisted under (ADR-0031) — `JR2_CONVERSATIONS_DIR`: the
   * Instance Harness's own PersistentVolumeClaim, the Custodian pod's emptyDir. Read once, when the
   * app is built, to rebuild each conversation a previous process left; written as each one goes.
   * Omitted, conversations live in memory alone and a restart loses them.
   */
  conversationsDir?: string;
  /** Where a conversation the boot cannot rebuild is said — the pod log unless a test collects it. */
  bootOut?: PrinterOut;
  /** What a record write that failed does (ADR-0031, `RecordFault`) — the pod log and exit 1 unless
   * a test catches it. */
  recordFault?: RecordFault;
  /**
   * The Workspace's figures (ADR-0087) — `WorkspaceReports` in production (`workspace-report.ts`).
   * `current` is the cached report, which each Settlement carries as it settles; `turnEnded` asks
   * for new counts of `proxy` at each Submission's end, and nothing waits for them; `fresh` is what
   * `GET /report` answers, after one bounded refresh. Ignored on the Instance Harness, which holds
   * no Workspace (`menuOnly`). Omitted, a Settlement carries no report and `GET /report` answers a
   * report with no figures.
   */
  report?: { current(): WorkspaceReport; turnEnded?(): void; fresh?(): Promise<WorkspaceReport> };
  /** This Harness process's id (ADR-0087), on each `harness_restarted` Settlement that it settles.
   * Default: a new random one. */
  boot?: string;
};

/** The wire app, and the drain a SIGTERM runs (ADR-0031). */
export type HarnessServer = {
  app: Hono;
  /** Stop admitting — every admission answers 503 from this call on — and resolve once every
   * Submission already admitted has settled. A Turn whose only pending work is its pick's poll is
   * cut at once and settles `harness_restarted` (ADR-0031). Nothing else here bounds it: the pod's
   * termination grace is a Turn's worst case, and the kubelet ends what outlives it. */
  drain: () => Promise<void>;
};

/** How long one `POST /attach` waits before it answers 202: far below undici's 300 s for the headers,
 * as a long-poll's 25 s is. */
export const ATTACH_POLL_MS = 25_000;
/** How long the answer of an attach that ended waits for the request that takes it. */
const ATTACH_KEEP_MS = 120_000;

type Settled<T> = { ok: true; value: T } | { ok: false; err: unknown };

/** The five wire routes over a map of Conversations, created on POST (admission creates). */
export function harnessApp(deps: HarnessAppDeps): Hono {
  return harnessServer(deps).app;
}

/** The wire app over a map of Conversations — rebuilt from `conversationsDir` first, then created
 * on POST (admission creates) — with the drain beside it. */
export function harnessServer(deps: HarnessAppDeps): HarnessServer {
  const longPollMs = deps.longPollMs ?? 25_000;
  const attachPollMs = deps.attachPollMs ?? ATTACH_POLL_MS;
  // The attaches that run, or that ended and whose answer no request took yet, by request body.
  const attaches = new Map<string, { done: Promise<Settled<AttachResponse>> }>();
  const root = deps.conversationsDir;
  // A record that cannot be written ends the process (ADR-0031): the restart settles what it cut,
  // and a crash loop on a full volume is louder than a Turn that never settles.
  const recordFault: RecordFault =
    deps.recordFault ??
    ((err, path) => {
      process.stderr.write(
        `${logLine("harness", [
          ["action", "record-fault"],
          ["path", path],
          ["error", err instanceof Error ? err.message : String(err)],
          ["msg", "cannot write the conversation record: exiting, so the restart settles what it cut (ADR-0031)"],
        ])}\n`,
      );
      process.exit(1);
    });
  // Keyed on encoded parts: iids are hierarchical (slashes — ADR-0015), so a raw `/` join
  // could collide two conversations.
  const conversations = new Map<string, Conversation>();
  /** Each conversation's kept entries (`keep.ts`), by the same key. */
  const keepers = new Map<string, ConversationKeeper>();
  /** The keepers of freed conversations that still had entries to send: a drain waits for them too. */
  const freedKeepers = new Set<ConversationKeeper>();
  const key = (agentName: string, instanceId: string) =>
    `${encodeURIComponent(agentName)}/${encodeURIComponent(instanceId)}`;
  /** Set by the drain: the Harness is going away, and admits nothing more. */
  let draining = false;
  const boot = deps.boot ?? harnessBoot();
  // The Instance Harness holds no Workspace, so its Settlements carry no report (ADR-0087).
  const report = deps.menuOnly ? undefined : deps.report;
  const conversationOptions = {
    sweepWaitMs: deps.sweepWaitMs,
    boot,
    ...(report
      ? { report: () => report.current(), ...(report.turnEnded ? { turnEnded: () => report.turnEnded!() } : {}) }
      : {}),
  };

  /** A Conversation and its turn factory — new (`recorded` omitted) or rebuilt from its record. */
  const seat = (agentName: string, instanceId: string, recorded?: RecordedConversation): Conversation => {
    const dir = root === undefined ? undefined : conversationDir(root, agentName, instanceId);
    let recorder: ConversationRecorder | undefined;
    if (root !== undefined && dir !== undefined) {
      recorder = recorded ? recorderAt(dir, recordFault) : startRecord(root, agentName, instanceId, recordFault);
    }
    // The seam is circular by nature — the turn appends to the Conversation that pumps it —
    // so the closures read the binding the next statement fills.
    let created: Conversation;
    const keep = new ConversationKeeper({
      instanceId,
      ...(dir !== undefined ? { dir } : {}),
      ...(deps.keepSend ? { send: deps.keepSend } : {}),
      fault: recordFault,
    });
    keepers.set(key(agentName, instanceId), keep);
    const run = deps.runSubmissionFor({
      agentName,
      instanceId,
      appendMessage: (message) => created.appendMessage(message),
      engineSeat: engineSeat(dir, () => created.historyView().messages, recordFault),
      mcpTools: mcpToolsSeat(dir, recordFault),
      keep,
    });
    created = recorded
      ? Conversation.rebuilt(recorded, run, recorder, conversationOptions)
      : new Conversation(agentName, instanceId, run, recorder, conversationOptions);
    conversations.set(key(agentName, instanceId), created);
    return created;
  };

  // The boot's rebuild (ADR-0031): every conversation a previous process persisted answers again,
  // its in-flight Submissions settled `failed`. One that cannot be read is said and skipped — a
  // GET on it is the 404 of a conversation that is gone, which the Orchestrator already handles
  // (ADR-0021: a `conversation-new` notice); its directory goes on the next live-set statement
  // or the next admission to its key.
  if (root !== undefined) {
    for (const dir of conversationDirs(root)) {
      try {
        const recorded = readRecord(dir);
        seat(recorded.agentName, recorded.instanceId, recorded);
      } catch (err) {
        (deps.bootOut ?? process.stderr).write(
          `${logLine("harness", [
            ["action", "not-rebuilt"],
            ["path", dir],
            ["error", err instanceof Error ? err.message : String(err)],
            ["msg", "the conversation's record is unreadable, so it is not rebuilt"],
          ])}\n`,
        );
      }
    }
  }
  // One guard per process, one subscription per app: a kill is the whole container's, so every
  // conversation hears it, and each says it only if its Submission was running. The kill gets ONE
  // id here, and the pod keeps every kill under it for `GET /memory-kills`: a wait that stopped
  // before it read the event (its Agent's state exited) must not lose it, and the id makes a kill
  // read on both paths one notice. A conversation goes into the kill's `told` when its `bash` call
  // RETURNS the verdict to the model — not when the guard fires, since a call cut short told no
  // one (ADR-0062). The Instance Harness keeps none: it holds no Workspace, and a Menu-only Agent
  // hears conversation notices alone.
  const kills = deps.menuOnly ? undefined : new PodKills(root);
  /** The guard's number for each recent kill, to its id — as many as the pod keeps. */
  const idOfSeq = new Map<number, string>();
  deps.memoryKills?.((kill) => {
    // A guest agent's kill that waited for a connection says when it happened (ADR-0084).
    const at = kill.at ?? new Date();
    const id = killId(at);
    if (kill.seq !== undefined) {
      idOfSeq.set(kill.seq, id);
      for (const seq of idOfSeq.keys()) if (idOfSeq.size > KEPT_KILLS) idOfSeq.delete(seq);
    }
    // A kill of the guard has its peak; a kernel kill that the guard counted has its count of
    // processes instead, and its cause where the guard could tell it.
    const what = {
      ...(kill.peak === undefined ? {} : { peak: kill.peak }),
      limit: kill.limit,
      ...(kill.processes === undefined ? {} : { processes: kill.processes }),
      ...(kill.processes === undefined || kill.cause === undefined ? {} : { cause: kill.cause }),
      // The processes of a kill of the guard, for a person (ADR-0087); a kernel kill names none.
      ...(kill.processes !== undefined || kill.top === undefined ? {} : { top: kill.top }),
    };
    // Kept first: a reader that sees the event on a stream can then always find it in the list.
    kills?.keep({ id, at: at.toISOString(), ...what, told: [] });
    for (const conversation of conversations.values()) {
      conversation.reportMemoryLimit({ id, at: at.toISOString(), ...what });
    }
  });
  deps.memoryTold?.((seq, owner) => {
    const id = idOfSeq.get(seq);
    if (id !== undefined) kills?.tell(id, owner);
  });

  const app = new Hono();

  /** What this process runs for an Effect, or the refusal a Harness that runs nothing answers. */
  const runsOrRefusal = <T>(c: Context, runs: T | undefined): T | Response => {
    if (deps.menuOnly) {
      return c.json(
        { error: "this is the Instance Harness, which holds no Workspace — no command runs here (ADR-0031)" },
        403,
      );
    }
    return runs ?? c.json({ error: "this Harness runs no command (ADR-0067)" }, 501);
  };
  const execsOrRefusal = (c: Context): Execs | Response => runsOrRefusal(c, deps.execs);
  const callsOrRefusal = (c: Context): ExecCalls | Response => runsOrRefusal(c, deps.calls);

  // Readiness (ADR-0063): the probe asks THIS route, not the port. A pod has one network
  // namespace, so another container that takes the Harness's port answers a socket probe and
  // the pod goes Ready with no Harness in it (the scaling review's R16: an nginx on :8080 turned
  // the attach into its 404 page). Content-free — it says only "the Harness is
  // serving", which each caller may know — and a draining Harness still answers it, so
  // the pod stays Ready while it finishes its Turns (ADR-0031).
  app.get("/healthz", (c) => c.body(null, 204));

  app.post("/agents/:name/:id", async (c) => {
    // The drain (ADR-0031): a Submission admitted now would outlive the process. Refused before
    // anything is read or created, so a 503 guarantees nothing was queued — the Orchestrator sends
    // the same admission again (harness-client.ts). `/healthz` keeps answering, so the pod stays
    // Ready while it drains: this 503 is the signal, not readiness.
    // It closes the connection, so the re-sent admission dials the Service anew rather than
    // reaching this Harness again over a kept-alive socket.
    if (draining) {
      return c.json(
        {
          error:
            "the Harness is draining for shutdown: it admits nothing more, and the Submissions it holds " +
            "are settling (ADR-0031) — admit again once its replacement serves",
        },
        503,
        { connection: "close" },
      );
    }
    const agentName = c.req.param("name");
    const instanceId = c.req.param("id");
    const sent = (await c.req.json().catch(() => undefined)) as Record<string, unknown> | undefined;
    // The definition rides the admission (ADR-0049), so it is checked HERE, per Submission —
    // there is no boot-time roster left to check it in. Loud and named: the 400 quotes the slot
    // the Machine declared, which is the name the author wrote.
    const fault = definitionFault(agentName, sent?.definition);
    if (fault) return c.json({ error: fault }, 400);
    // The Frame is checked beside it, and for the opposite reason to the dials below: a Turn whose
    // `cwd` was dropped runs in the wrong directory and says nothing (ADR-0057).
    const framing = frameFault(agentName, sent);
    if (framing) return c.json({ error: framing }, 400);

    const submission = admissionRequest(sent, sent?.definition as AgentDefinition);
    const resolved = resolveDefinition(submission.definition, submission);
    // A Chart's word can name a folder no cut made: the Orchestrator turns this answer into
    // `agent.fault`, which the Machine routes (ADR-0067), and no Turn starts in the wrong place. Only
    // Working tools use a `cwd`, so a `workspace: "none"` Agent has no wrong place to start in.
    if (
      resolved.workspace !== "none" &&
      typeof sent?.cwd === "string" &&
      (await deps.frameExists?.(sent.cwd)) === false
    ) {
      return c.json(
        {
          error: `agent "${agentName}": the Turn's \`cwd\` ${sent.cwd} does not exist: cut the Worktree first (ADR-0057)`,
        },
        400,
      );
    }
    // The Instance Harness placement gate (ADR-0031): identity precedes dials. Checked against
    // the definition this admission carries (default "write" — ADR-0028), so the refusal holds
    // from the very first POST and no non-"none" conversation can ever exist here.
    if (deps.menuOnly && resolved.workspace !== "none") {
      return c.json(
        {
          error:
            `agent "${agentName}" has workspace: "${resolved.workspace}" — this is the Instance Harness, which ` +
            `admits Menu-only Agents alone (ADR-0031); a "${resolved.workspace}" Turn runs on its Workspace's Harness`,
        },
        403,
      );
    }
    // Before the lookup on purpose: a rejected admission must not leave an empty conversation
    // (and therefore a live turn factory) behind for an iid that never ran.
    const badRun = deps.checkAdmission?.(resolved);
    if (badRun) return c.json({ error: `agent "${agentName}": ${badRun}` }, 400);
    const known = conversations.get(key(agentName, instanceId));
    // An admission onto a conversation the Orchestrator was told this Harness keeps (ADR-0062).
    // When it keeps none (the restart did not read it back), a new one seated here would run a
    // prompt that says "continue" on an empty context. The 404 seats nothing: the Orchestrator then
    // admits a Turn with its task and the notice that the conversation is new.
    if ((sent as Partial<AdmissionBody> | undefined)?.kept === true && known === undefined) {
      return c.json<NotKeptResponse>(
        {
          kept: false,
          error:
            `no conversation "${instanceId}" for agent "${agentName}" — this Harness does not keep it, and the ` +
            `admission was for a kept conversation (ADR-0062)`,
        },
        404,
      );
    }
    const conversation = known ?? seat(agentName, instanceId);
    const admission = conversation.admit(submission);
    // The Conversation mints a relative streamUrl; the wire's is absolute (the stub's shape).
    return c.json({ ...admission, streamUrl: `${new URL(c.req.url).origin}${admission.streamUrl}` });
  });

  app.get("/agents/:name/:id", async (c) => {
    const conversation = conversations.get(key(c.req.param("name"), c.req.param("id")));
    if (!conversation) {
      return c.json(
        { error: `no conversation "${c.req.param("id")}" for agent "${c.req.param("name")}" — POST admits (ADR-0027)` },
        404,
      );
    }
    if (c.req.query("view") === VIEW_HISTORY) return c.json(conversation.historyView());
    const offset = c.req.query("offset") ?? "0";
    if (c.req.query("live") === LIVE_LONG_POLL) {
      const view = await conversation.waitForEvent(offset, longPollMs);
      if (view.events.length === 0) return c.body(null, 204, streamHeaders(view));
      return c.json(view.events, 200, streamHeaders(view));
    }
    const view = conversation.updatesView(offset);
    return c.json(view.events, 200, streamHeaders(view));
  });

  // The body says how the Orchestrator judged the Turn's end (`AbortRequest`, ADR-0024). It is
  // optional: no body, a body that does not parse, and a cause this Harness does not know all sweep
  // with no cause, so an older Orchestrator's sweep settles `aborted`, as it did.
  app.post("/agents/:name/:id/abort", async (c) => {
    const conversation = conversations.get(key(c.req.param("name"), c.req.param("id")));
    const body = (await c.req.json().catch(() => undefined)) as { cause?: unknown; submissionId?: unknown } | undefined;
    const cause: AbortCause | undefined = body?.cause === "pick" ? "pick" : undefined;
    const submissionId = typeof body?.submissionId === "string" ? body.submissionId : undefined;
    return c.json(conversation ? conversation.abort(cause, submissionId) : { aborted: false });
  });

  // The live set (ADR-0031): the Orchestrator names every conversation its live runs hold, and
  // this Harness frees the memory and the directory of every other one — except a busy one, kept
  // until it settles and freed by the next statement. Directories the boot could not rebuild are
  // not in the map, so no statement can name them: they go too.
  app.put("/agents", async (c) => {
    const body = (await c.req.json().catch(() => undefined)) as { live?: unknown } | undefined;
    const live = liveSetOf(body?.live);
    if (!live) {
      return c.json(
        {
          error:
            "live-set body must be { live: [{ agent, instanceId }, ...] } — every conversation a live run holds (ADR-0031)",
        },
        400,
      );
    }
    const held = new Set(live.map((conversation) => key(conversation.agent, conversation.instanceId)));
    let freed = 0;
    for (const [k, conversation] of conversations) {
      if (held.has(k) || conversation.busy) continue;
      conversations.delete(k);
      // What is not sent yet goes from memory: the folder goes now.
      for (const done of [...freedKeepers].filter((f) => f.done)) freedKeepers.delete(done);
      const keep = keepers.get(k);
      if (keep) {
        keep.close();
        if (keep.pending > 0) freedKeepers.add(keep);
      }
      keepers.delete(k);
      deps.conversationFreed?.(conversation.agentName, conversation.instanceId);
      if (root !== undefined) freeDir(conversationDir(root, conversation.agentName, conversation.instanceId));
      freed++;
    }
    if (root !== undefined) {
      const kept = new Set(
        [...conversations.values()].map((conversation) =>
          conversationDir(root, conversation.agentName, conversation.instanceId),
        ),
      );
      for (const dir of conversationDirs(root)) {
        if (kept.has(dir)) continue;
        freeDir(dir);
        freed++;
      }
    }
    return c.json<LiveSetResponse>({ freed });
  });

  // The run-narrative echo (ADR-0023): "print these events". The body is the STRUCTURED feed —
  // rendering is this side's craft (printer.ts), so the wire never carries preformatted strings.
  // Rendering is total: an event the renderer does not recognize prints nothing and fails
  // nothing, because the log is a courtesy view and the feed remains the record.
  // The title of a run (ADR-0031): one question to a model, which keeps nothing here. A drain waits for
  // no title: the Orchestrator asks the next Harness, as the 503 tells it to.
  app.post("/title", async (c) => {
    if (!deps.title) {
      return c.json({ error: "only the Instance Harness writes the titles of runs (ADR-0031)" }, 403);
    }
    if (draining) return c.json({ error: "the Harness is draining for shutdown (ADR-0031)" }, 503);
    const ask = titleRequestOf(await c.req.json().catch(() => undefined));
    if (!ask) {
      return c.json({ error: "the title body must be { model, workflow, description?, input }, each a text" }, 400);
    }
    const fault = deps.checkTitle?.(ask.model);
    if (fault) return c.json({ error: fault }, 400);
    try {
      return c.json<TitleResponse>({ title: await deps.title(ask) });
    } catch (err) {
      // A Harness that began to drain meanwhile: the next one can answer.
      return c.json({ error: err instanceof Error ? err.message : String(err) }, draining ? 503 : 502);
    }
  });

  app.post("/echo", async (c) => {
    const body = (await c.req.json().catch(() => undefined)) as { events?: unknown } | undefined;
    if (!body || !Array.isArray(body.events)) {
      return c.json({ error: "echo body must be { events: [...] } — the structured feed events (ADR-0023)" }, 400);
    }
    const out = deps.echoOut ?? process.stdout;
    let printed = 0;
    for (const event of body.events) {
      for (const line of renderEchoEvent(event)) {
        out.write(`${line}\n`);
        printed++;
      }
    }
    return c.json({ printed });
  });

  // The attach (ADR-0063): the Workspace's Repos into `/work` — jr2's own work in the container
  // ADR-0005 gives it, not a conversation. Validated here, so a malformed body runs no git; a step
  // that fails answers 500 with the slot and git's own stderr, which the Orchestrator surfaces as
  // the provision's error.
  app.post("/attach", async (c) => {
    // The Instance Harness has no `/work` and no Repos: a Menu-only placement (ADR-0031).
    if (deps.menuOnly) {
      return c.json<AttachError>(
        { error: "this is the Instance Harness, which holds no Workspace — nothing attaches here (ADR-0031)" },
        403,
      );
    }
    if (!deps.attach) return c.json<AttachError>({ error: "this Harness does not attach (ADR-0063)" }, 501);
    const body = await c.req.json().catch(() => undefined);
    const fault = attachFault(body);
    if (fault) return c.json<AttachError>({ error: fault }, 400);
    // A cold attach can take longer than one request may wait: it downloads the base's large files
    // (ADR-0053), and undici, the Orchestrator's fetch, gives up on headers after 300 s. So a request
    // waits at most one poll and answers 202; the attach goes on, and a request with the same body
    // waits on it again. An answer that no request took is kept for a short time, then dropped: the
    // next request runs the attach again, which is idempotent.
    const key = JSON.stringify(body);
    let entry = attaches.get(key);
    if (entry === undefined) {
      const started: { done: Promise<Settled<AttachResponse>> } = {
        done: deps.attach(body as AttachRequest).then(
          (value) => ({ ok: true as const, value }),
          (err: unknown) => ({ ok: false as const, err }),
        ),
      };
      entry = started;
      attaches.set(key, started);
      void started.done.then(() => {
        const drop = setTimeout(() => {
          if (attaches.get(key) === started) attaches.delete(key);
        }, ATTACH_KEEP_MS);
        drop.unref?.();
      });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = await Promise.race([
      entry.done,
      new Promise<undefined>((r) => (timer = setTimeout(() => r(undefined), attachPollMs))),
    ]);
    clearTimeout(timer);
    if (settled === undefined) return c.json<AttachPending>({ attaching: true }, 202);
    if (attaches.get(key) === entry) attaches.delete(key);
    if (settled.ok) return c.json(settled.value);
    const err = settled.err;
    const slot = err instanceof AttachFault ? err.slot : undefined;
    const error = err instanceof Error ? err.message : String(err);
    return c.json<AttachError>({ error, ...(slot !== undefined ? { slot } : {}) }, 500);
  });

  // The sync (ADR-0067): after a push whose published commit is not the Agent's own, the Agent's
  // branch moves to the published commits — one ref, by compare-and-swap, under a clean git config. Its answer is a report; the next push
  // trusts none of it. The Instance Harness holds no Workspace, so it syncs nothing (ADR-0031).
  app.post("/sync", async (c) => {
    if (deps.menuOnly) {
      return c.json(
        { error: "this is the Instance Harness, which holds no Workspace — nothing syncs here (ADR-0031)" },
        403,
      );
    }
    if (!deps.sync) return c.json({ error: "this Harness does not sync (ADR-0067)" }, 501);
    const body = await c.req.json().catch(() => undefined);
    const fault = syncFault(body);
    if (fault) return c.json({ error: fault }, 400);
    return c.json(await deps.sync(body as SyncRequest));
  });

  // A Handoff's files (ADR-0080): the Orchestrator asks the Harness of the parent Workspace for the
  // bundle of a commit and its Git LFS objects, when it runs the cut of a nested Workspace. The
  // answer is a stream of frames that ends with one terminal frame, so a refusal after the first
  // byte still reads as one. The Instance Harness holds no Workspace, so it has no Handoff (ADR-0031).
  app.post("/handoff", async (c) => {
    if (deps.menuOnly) {
      return c.json(
        { error: "this is the Instance Harness, which holds no Workspace — it has no Handoff (ADR-0031)" },
        403,
      );
    }
    if (!deps.handoff) return c.json({ error: "this Harness gives no Handoff (ADR-0080)" }, 501);
    const body = await c.req.json().catch(() => undefined);
    const fault = handoffRequestFault(body);
    if (fault) return c.json({ error: fault }, 400);
    const { path, head } = body as HandoffRequest;
    return c.body(deps.handoff({ path, head }), 200, { "content-type": HANDOFF_CONTENT_TYPE });
  });

  // The files of a Handoff in the child (ADR-0080): the Orchestrator carries them from the source
  // Harness, under the cut's Effect id, before it starts that cut. The answer comes when the files
  // are in place, and a second body for one id replaces the first. The Instance Harness holds no
  // Workspace, so it cuts nothing (ADR-0031).
  app.put("/handoffs/:id", async (c) => {
    if (deps.menuOnly) {
      return c.json(
        { error: "this is the Instance Harness, which holds no Workspace — it takes no Handoff (ADR-0031)" },
        403,
      );
    }
    if (!deps.land) return c.json({ error: "this Harness takes no Handoff (ADR-0080)" }, 501);
    const fault = landIdFault(c.req.param("id"));
    if (fault) return c.json({ error: fault }, 400);
    if (c.req.header("content-type") !== HANDOFF_CONTENT_TYPE) {
      return c.json({ error: `the body of a Handoff is ${HANDOFF_CONTENT_TYPE}` }, 415);
    }
    const landed = await deps.land(c.req.param("id"), c.req.raw.body);
    if ("landed" in landed) return c.json<HandoffLanded>({ landed: true });
    // The exec of the id started here: nothing lands, and the Orchestrator reads the exec.
    if ("started" in landed) {
      return c.json<HandoffStarted & { error: string }>(
        { started: true, error: "the exec of this id started in this Harness, so its files land no more" },
        409,
      );
    }
    return c.json({ error: landed.fault }, 500);
  });

  // The exec of a `worktree()` (ADR-0067, ADR-0075): the cut, a step of this Harness, whose git runs in
  // the Sandbox through the guest agent. Named by the Effect's id, so a second start of a known id runs
  // nothing; read by offset, long-polled like a stream; stopped when its state exits. The Instance
  // Harness holds no Workspace, so it runs none (ADR-0031).
  app.post("/exec/:id", async (c) => {
    const execs = execsOrRefusal(c);
    if (!(execs instanceof Execs)) return execs;
    const body = await c.req.json().catch(() => undefined);
    const fault = execFault(body);
    if (fault) return c.json({ error: fault }, 400);
    return c.json(
      { id: c.req.param("id") },
      execs.start(c.req.param("id"), body as ExecRequest) === "started" ? 201 : 200,
    );
  });
  app.get("/exec/:id", async (c) => {
    const execs = execsOrRefusal(c);
    if (!(execs instanceof Execs)) return execs;
    const offset = offsetOf(c.req.query("offset"));
    if (offset === null) return c.json({ error: badOffset(c.req.query("offset")) }, 400);
    const read = await execs.read(c.req.param("id"), {
      ...(offset !== undefined ? { offset } : {}),
      waitMs: c.req.query("live") === LIVE_LONG_POLL ? longPollMs : 0,
    });
    return read === undefined ? c.json({ error: "no such exec" }, 404) : c.json(read);
  });
  app.post("/exec/:id/kill", (c) => {
    const execs = execsOrRefusal(c);
    if (!(execs instanceof Execs)) return execs;
    // Never 404: an id not seen yet is killed before its start (exec.ts), so a kill is always kept.
    return c.json({ killed: execs.kill(c.req.param("id")) });
  });
  app.delete("/exec/:id", (c) => {
    const execs = execsOrRefusal(c);
    if (!(execs instanceof Execs)) return execs;
    execs.forget(c.req.param("id"));
    return c.body(null, 204);
  });

  // The calls of an exec (ADR-0067, ADR-0090): the program of a `command` Effect, and each program and
  // each file call of a Script with no `pin`, in the Sandbox. wire.ts of `@jr2/agent-protocol` has the
  // routes. A body is a head and bytes, so no output is a part of a JSON text.
  app.post("/exec/:id/calls/:n", async (c) => {
    const calls = callsOrRefusal(c);
    if (calls instanceof Response) return calls;
    const n = callNumberOf(c.req.param("n"));
    if (n === undefined) return c.json({ error: noCallNumber }, 400);
    const body = await readAtMost(c.req.raw.body, 4 + MAX_EXEC_HEAD_BYTES + MAX_EXEC_OUTPUT_BYTES);
    const read = body === undefined ? { fault: "the body is too large" } : readHeadAndBytes(body, MAX_EXEC_HEAD_BYTES);
    if ("fault" in read) return c.json({ error: read.fault }, body === undefined ? 413 : 400);
    const fault = execCallFault(read.head) ?? callBytesFault(read.head as ExecCall, read.bytes);
    if (fault) return c.json({ error: fault }, 400);
    const started = calls.start(c.req.param("id"), n, read.head as ExecCall, read.bytes);
    if (started === "busy") {
      const why = `${MAX_EXEC_PROGRAMS} programs of this Effect run now, or the outputs that the Harness holds leave no room`;
      return c.json({ error: `${why}; nothing started` }, 429);
    }
    return c.json({ id: c.req.param("id"), call: n }, started === "started" ? 201 : 200);
  });
  app.get("/exec/:id/calls/:n", async (c) => {
    const calls = callsOrRefusal(c);
    if (calls instanceof Response) return calls;
    const n = callNumberOf(c.req.param("n"));
    if (n === undefined) return c.json({ error: noCallNumber }, 400);
    const read = await calls.read(c.req.param("id"), n, c.req.query("live") === LIVE_LONG_POLL ? longPollMs : 0);
    if (read === undefined) return c.json({ error: "no such call" }, 404);
    return c.body(headAndBytes(read.state, read.bytes), 200, { "content-type": HEAD_AND_BYTES });
  });
  app.get("/exec/:id/calls/:n/stream", async (c) => {
    const calls = callsOrRefusal(c);
    if (calls instanceof Response) return calls;
    const n = callNumberOf(c.req.param("n"));
    if (n === undefined) return c.json({ error: noCallNumber }, 400);
    const offset = offsetOf(c.req.query("offset"));
    if (offset === null) return c.json({ error: badOffset(c.req.query("offset")) }, 400);
    const stream = await calls.stream(c.req.param("id"), n, {
      ...(offset !== undefined ? { offset } : {}),
      waitMs: c.req.query("live") === LIVE_LONG_POLL ? longPollMs : 0,
    });
    return stream === undefined ? c.json({ error: "no such call" }, 404) : c.json<ExecStream>(stream);
  });
  app.post("/exec/:id/calls/:n/kill", (c) => {
    const calls = callsOrRefusal(c);
    if (calls instanceof Response) return calls;
    const n = callNumberOf(c.req.param("n"));
    if (n === undefined) return c.json({ error: noCallNumber }, 400);
    // Never 404: a call not seen yet is killed before its start, so a kill is always kept.
    return c.json({ killed: calls.kill(c.req.param("id"), n) });
  });
  app.delete("/exec/:id/calls/:n", (c) => {
    const calls = callsOrRefusal(c);
    if (calls instanceof Response) return calls;
    const n = callNumberOf(c.req.param("n"));
    if (n === undefined) return c.json({ error: noCallNumber }, 400);
    calls.forget(c.req.param("id"), n);
    return c.body(null, 204);
  });
  app.delete("/exec/:id/calls", (c) => {
    const calls = callsOrRefusal(c);
    if (calls instanceof Response) return calls;
    calls.forgetAll(c.req.param("id"));
    return c.body(null, 204);
  });

  // The pod's guard kills (ADR-0061, ADR-0062): the Orchestrator reads them before it admits a Turn
  // into this Workspace, and keeps a notice for each id it has not seen. A read changes nothing, so
  // a read again after a restart of either side is safe.
  app.get("/memory-kills", (c) => {
    if (!kills) {
      return c.json(
        { error: "this is the Instance Harness, which holds no Workspace — it keeps no memory kill (ADR-0031)" },
        403,
      );
    }
    return c.json<MemoryKillsResponse>({ kills: kills.list() });
  });

  // The Workspace's figures (ADR-0087): the Orchestrator reads them once more before it deletes the
  // Sandbox, as each Settlement carried them. A read changes nothing. The Instance Harness holds no
  // Workspace, so it has no figures.
  app.get("/report", async (c) => {
    if (deps.menuOnly) {
      return c.json(
        { error: "this is the Instance Harness, which holds no Workspace — it has no report (ADR-0031)" },
        403,
      );
    }
    const answer: WorkspaceReport = report?.fresh
      ? await report.fresh()
      : (report?.current() ?? { at: new Date().toISOString() });
    return c.json<WorkspaceReport>(answer);
  });

  // Registered after the handlers, so only methods the wire does not speak land here (the
  // stub's 405). Not on the abort path: the stub answers a GET there 404, and so does this.
  app.all("/agents/:name/:id", (c) => c.json({ error: `harness: ${c.req.method} not supported` }, 405));

  app.notFound((c) => c.json({ error: `harness: no route ${new URL(c.req.url).pathname}` }, 404));

  const drain = async (): Promise<void> => {
    draining = true;
    // The kept conversations' last entries start on their way now (ADR-0023); nothing waits on them.
    for (const keep of keepers.values()) keep.kick();
    // A conversation's drain waits out its queue as well: those Submissions were admitted, so the
    // drain owes them their Turns exactly as it owes the running one — except a Turn that waits
    // only on its pick's answer, which it cuts at once (`Conversation.drain`).
    await Promise.all([...conversations.values()].map((conversation) => conversation.drain()));
    // Then the last entries go: each Turn that the drain finished ended with a kick, which only
    // starts a send, and a batch in backoff waits for its timer. The record goes with the Custodian
    // pod, so this is the last chance to send the entries since the last send (ADR-0023). No Turn
    // runs now, so a bounded wait blocks none; the pod's termination grace ends it in any case.
    await sendLastBatches([...keepers.values(), ...freedKeepers], deps.keepDrainMs ?? KEEP_DRAIN_MS);
  };

  return { app, drain };
}

/** How long a drain waits for the kept conversations' last batches: a few seconds of the pod's
 * termination grace. */
export const KEEP_DRAIN_MS = 5_000;
/** The pause between two tries of a batch that failed during the drain. */
const KEEP_DRAIN_RETRY_MS = 250;

/** Send what each keeper holds, again after a failure, until all is sent or `ms` is over. */
export async function sendLastBatches(keepers: readonly ConversationKeeper[], ms: number): Promise<void> {
  let over = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      over = true;
      resolve();
    }, ms);
  });
  const sendAll = async (keep: ConversationKeeper) => {
    while (!over && keep.pending > 0 && !keep.done) {
      await keep.flush();
      if (!over && keep.pending > 0) await new Promise((r) => setTimeout(r, KEEP_DRAIN_RETRY_MS).unref());
    }
  };
  try {
    await Promise.race([Promise.all(keepers.map(sendAll)), bound]);
  } finally {
    over = true;
    clearTimeout(timer);
  }
}

/** A `POST /title` body, or undefined for one that is not. */
function titleRequestOf(body: unknown): TitleRequest | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const { model, workflow, description, input } = body as Record<string, unknown>;
  if (typeof model !== "string" || typeof workflow !== "string" || typeof input !== "string") return undefined;
  if (description !== undefined && typeof description !== "string") return undefined;
  return { model, workflow, input, ...(description !== undefined ? { description } : {}) };
}

/** The live set's conversations, or undefined for a body that is not one. All-or-nothing: a
 * statement that cannot be read whole frees nothing, because freeing on half a list would free
 * what the other half holds. */
function liveSetOf(value: unknown): LiveConversation[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const live: LiveConversation[] = [];
  for (const entry of value) {
    const { agent, instanceId } = (entry ?? {}) as Record<string, unknown>;
    if (typeof agent !== "string" || typeof instanceId !== "string") return undefined;
    live.push({ agent, instanceId });
  }
  return live;
}

/** The admit body, taken defensively where defaulting is honest: a missing/garbage `message`
 * admits an empty prompt, and a non-string dial is dropped rather than passed on as one. The
 * `definition` and the Frame's `cwd` are passed in already validated (`definitionFault` and
 * `frameFault` ran first): a turn cannot be defaulted into existence the way a missing prompt
 * can, and a defaulted `cwd` is the silent wrong directory ADR-0057 refuses. */
function admissionRequest(body: unknown, definition: AgentDefinition): AdmissionRequest {
  const sent = (body ?? {}) as Record<string, unknown>;
  return {
    definition,
    message: typeof sent.message === "string" ? sent.message : "",
    ...(typeof sent.cwd === "string" ? { cwd: sent.cwd } : {}),
    ...(typeof sent.slot === "string" && sent.slot !== "" ? { slot: sent.slot } : {}),
    ...(typeof sent.model === "string" ? { model: sent.model } : {}),
    ...(typeof sent.thinkingLevel === "string"
      ? { thinkingLevel: sent.thinkingLevel as TurnDials["thinkingLevel"] }
      : {}),
    ...noticesOf(sent.notices),
    ...steeringOf(sent.steering),
  };
}

const noCallNumber = `the number of a call is 1 to ${MAX_EXEC_CALLS}`;

/** Why these bytes do not go with this call, or undefined: only a program's stdin and a write have some. */
function callBytesFault(call: ExecCall, bytes: Uint8Array): string | undefined {
  if (bytes.length > MAX_EXEC_OUTPUT_BYTES) return `the bytes are over the bound of ${MAX_EXEC_OUTPUT_BYTES}`;
  const takes = call.call === "write" || (call.call === "program" && call.stdin === true);
  return bytes.length > 0 && !takes ? "this call has no bytes" : undefined;
}

/** A read's `offset`: undefined with none, null when it is no whole number. */
function offsetOf(raw: string | undefined): number | undefined | null {
  if (raw === undefined) return undefined;
  const offset = Number(raw);
  return Number.isInteger(offset) && offset >= 0 ? offset : null;
}
const badOffset = (raw: string | undefined): string => `offset must be a whole number, got ${raw}`;

/** Why a body is not an `ExecRequest`, or undefined. argv is a non-empty list of strings — never a
 * string, which a shell would read; a `cwd` is absolute, as a Turn's Frame is (ADR-0057). */
function execFault(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return "the body is not an exec request";
  const { argv, cwd, timeoutMs, tail, step } = body as Record<string, unknown>;
  if (!Array.isArray(argv) || argv.length === 0 || !argv.every((a) => typeof a === "string")) {
    return "argv must be a non-empty list of strings — each one argument, never shell text";
  }
  if (cwd !== undefined && (typeof cwd !== "string" || !cwd.startsWith("/"))) return "cwd must be an absolute path";
  if (typeof timeoutMs !== "number" || !(timeoutMs > 0)) return "timeoutMs must be a positive number";
  if (typeof tail !== "number" || !(tail >= 0)) return "tail must be a number, 0 or more";
  if (step !== undefined && step !== "cut") return 'step must be "cut", or absent';
  return undefined;
}

function streamHeaders(view: UpdatesView): Record<string, string> {
  return {
    [STREAM_NEXT_OFFSET_HEADER]: view.nextOffset,
    [STREAM_UP_TO_DATE_HEADER]: String(view.upToDate),
  };
}
