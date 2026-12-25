// The Harness wire as the CLIENT reads it (ADR-0027): the shapes `harness-client.ts` parses off
// the durable stream, and the run-narrative echo body `run-host.ts` pushes (ADR-0023).
//
// `@jr2/harness` SERVES the wire and owns the serving constants; this module is the Orchestrator's
// own view of it, and it lives here for one reason: `@jr2/orchestrator` is published to npm and
// `@jr2/harness` is not (ADR-0009/0043 — the Harness reaches users as a Kit image). The instance's
// program includes this package's `.ts` sources (zero-build), so an import of `@jr2/harness/wire`
// from here is a `Cannot find module` in every INSTALLED instance — and since ADR-0050 that is a
// `jr2 up` refusal, not a warning. The literals below are restated for the same reason a type
// cannot be: nothing published may reach into a package that was never published.
//
// The two views are held in agreement by the compiler, not by care: `test/turns/wire-types.test.ts`
// asserts each shape here is mutually assignable with `@jr2/harness/wire`'s, and `@jr2/harness`
// stays a devDependency so that file — and only that file — can see the server's copy.

/** How a Submission ends (ADR-0024/0027). The Orchestrator is the one judge of how a Turn ended:
 * `completed` (the run returned, and the Turn is still open — the Agent actor asks again,
 * ADR-0016), `ended` (the Turn's own pick ended the Turn, from this Submission or an earlier one of
 * the same Turn, and the sweep said `cause: "pick"`),
 * `failed` (the turn threw — provider failure after retries, the Menu connect/list failed, a
 * Runaway), `aborted` (something else ended the Turn, no sweep came in time, or it was over before
 * it started — ADR-0026). */
export type SettlementOutcome = "completed" | "ended" | "failed" | "aborted";
/** Each {@link SettlementOutcome}. */
export const SETTLEMENT_OUTCOMES: readonly SettlementOutcome[] = ["completed", "ended", "failed", "aborted"];

/** The error payload a `failed` or `aborted` Settlement carries. A `completed` or an `ended` one
 * carries none. `provider`: the Turn failed on its model provider, and `limit` says whether it was
 * provider pressure (ADR-0087; in a guest harness its source is `proxy`'s count of failed model
 * calls, never the Sandbox's text). `boot`: on a `harness_restarted` Settlement that a rebuild
 * settled, the id of the new Harness process, so one restart is counted once; the cut of a drain
 * has none, and is counted by its `submissionId`. Each is dropped when it is out
 * of its shape, and the Settlement is kept (`harness-client.ts`). */
export type SettlementError = { type: string; message?: string; provider?: { limit: boolean }; boot?: string };

/** `SettlementError.type` for a swept Submission (ADR-0024/0025). */
export const SUBMISSION_ABORTED = "submission_aborted";

/** Why the Orchestrator sweeps a conversation (ADR-0024): `pick` — the Turn's own pick ended it, so
 * the running Submission settles `ended`. Any other end sends no cause, and the sweep settles
 * `aborted`. */
export type AbortCause = "pick";

/** The body of `POST /agents/:name/:id/abort`. `submissionId` names the Submission the cause is
 * about: the last one ledgered for the Turn, which the Harness settles `ended` only while it is the
 * running one (ADR-0024). */
export type AbortRequest = { cause?: AbortCause; submissionId?: string };

/** `SettlementError.type` for a Turn the Harness ended as a Runaway (ADR-0035). A Runaway is a kind
 * of failure, so it has no outcome of its own: the typed error on a `failed` settlement is what lets
 * the Agent actor switch on the class (one fresh-conversation reroll) without parsing prose. */
export const SUBMISSION_RUNAWAY = "runaway";

/** `SettlementError.type` for a Submission the Harness admitted but had not settled when it
 * restarted (ADR-0031): the rebuilt stream settles it `failed`, so a re-attached `wait` reads a
 * Settlement, not a 404. The Agent actor switches on this type, never on the message's prose. */
export const SUBMISSION_HARNESS_RESTARTED = "harness_restarted";

/** `SettlementError.type` for a Submission whose turn threw (a provider failure after its retries,
 * the Menu's connect or list failed). The Harness writes it. */
export const SUBMISSION_FAILED = "submission_failed";

/** Usage as numbers: the tokens as the provider reported them (`input`, `output`, and the tokens
 * read from and written to its cache), and `cost`, the cost in US dollars that the Harness computed
 * from the model's rates (0 for a model with no rates). */
export type ModelUsage = { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number };

/** The Usage of a Submission, summed over its model calls. `byModel`: the same Usage, split by
 * model. Each key is the model specifier (`<provider>/<model id>`) of a model that the Turn was
 * admitted with, or the fixed word `other` for each other model; at most 8 keys. A model specifier
 * always has a `/`, so `other` is never a real model. When `byModel` is present, the Orchestrator
 * reads only `byModel`, and the fields above are its sum; when it is absent, the Orchestrator
 * counts the fields under the model of the Turn's admission. */
export type SubmissionUsage = ModelUsage & { byModel?: Record<string, ModelUsage> };

/** The figures of a Workspace that its Harness reports (ADR-0087), with each Settlement and at
 * `GET /report`. `at`: when the Harness made the report. `memory`: the highest memory use of the
 * Sandbox's container that the guard read, and that container's limit; absent when the guard
 * reported no peak. It leaves out a User Container and Docker (ADR-0061, ADR-0085). `refusals`:
 * `proxy`'s counts since its start `boot`: Egress list refusals apart from refused DNS queries,
 * and the dial guard refusals of `proxy`; absent when `proxy` gave no count. Within one `boot` each
 * count only goes up. */
export type WorkspaceReport = {
  at: string;
  memory?: { peakBytes: number; containerLimitBytes?: number };
  refusals?: { boot: string; egress: number; dns: number; dialGuard: number };
};

/** One settled Submission, in the shape `?view=history`'s `settlements` reports. `usage`: present
 * means known, absent means not known. The Harness sends it, with zeros when no model answered
 * (also for a Submission that never ran), on each Settlement whose Usage it holds whole. It leaves
 * `usage` out only when the Usage is lost: a Submission that a restarted Harness rebuilt, a
 * Submission of jr2's engine whose run did not end within 2 s of its sweep, and a guest harness's
 * Turn whose Usage did not come in time or whose withdraw failed. A `usage` that is present holds
 * what the providers reported: an answer that a sweep, a cut or a provider error ended adds only
 * what came before the end, and an attempt that the engine retried adds nothing. The Orchestrator
 * adds a known `usage` to the run's record and counts an absent one as not known (`usage.ts`); the
 * @model tier also records it for each trial (ADR-0066). `usageUnknown`: present when `usage` is
 * absent, and says why the Usage is not known (a restart of the Harness, a withdraw of a guest
 * harness's token that gave no count, a run that did not report in time). `report`: the
 * Workspace's figures as the Harness of a Sandbox held them when it settled (ADR-0087); the
 * Instance Harness sends none, and one out of its shape is dropped (`harness-client.ts`). */
export type Settlement = {
  submissionId: string;
  outcome: SettlementOutcome;
  error?: SettlementError;
  usage?: SubmissionUsage;
  usageUnknown?: string;
  report?: WorkspaceReport;
};

/** Where a chunk sits on the durable stream. Ordering only (`batch`, then `index`); the Harness
 * appends each chunk as its own batch of one. */
export type StreamPosition = { batch: number; index: number };

/** The envelope every stream chunk carries. */
type StreamChunk<T extends string> = { type: T; conversationId: string; position: StreamPosition };

/** A completed conversation message landing on the stream. */
export type MessageAppendedEvent = StreamChunk<"message-appended"> & {
  message: { id: string; role: "user" | "assistant"; parts: { type: "text"; text: string; state: "done" }[] };
};

/** A Settlement landing on the stream, flat — what `wait` matches by submissionId, and what wakes
 * a parked long-poll. */
export type SubmissionSettledEvent = StreamChunk<"submission-settled"> & Settlement;

/**
 * The Harness's memory guard killed the Agent's processes (ADR-0061, layer 4), or counted a kernel
 * kill of `processes` of them that it did not act on first, on the stream of the
 * conversation whose Turn was running. The Agent heard it in its `bash` answer; this is how the
 * Orchestrator hears it, so the next Turn in the Workspace is told (ADR-0062). `id` is the kill's:
 * the same on every stream that carries it and in `GET /memory-kills`, so one kill is one notice.
 * `peak` and `limit` are the guard's own spellings — carried to the notice as they are, never parsed.
 */
export type MemoryLimitEvent = StreamChunk<"memory-limit"> & {
  /** Absent from an older Harness's event, which had none. */
  id?: string;
  /** When the kill happened (ISO), as `GET /memory-kills` has it: the event can come later than the
   * kill, for example on a stream that is read again after the Orchestrator restarts. Absent from an
   * older Harness's event. */
  at?: string;
  /** Absent for a kernel kill that the guard counted (`processes`). */
  peak?: string;
  limit: string;
  /** A kernel kill that the guard counted and did not act on first: how many processes. */
  processes?: number;
  /** Only with `processes`: why the kernel killed, where the guard could tell (`KillCause`). */
  cause?: KillCause;
  /** Only on a kill of the guard (never with `processes`): the processes that held the most memory
   * when it killed, largest first (ADR-0087). For a person; no Agent reads it. */
  top?: KilledProcess[];
};

/** One event on the durable stream (`GET ?offset=…&view=updates` → 200 JSON array). */
export type StreamEvent = MessageAppendedEvent | SubmissionSettledEvent | MemoryLimitEvent;

// ---- Notices (ADR-0062) ------------------------------------------------------------------------
// What happened that the next Turn cannot find out for itself, as DATA: the Orchestrator keeps
// them and attaches the pending ones in scope to an admission (`AdmissionRequest.notices`); the
// Harness writes every word of the Briefing's Turn part from them.

/** The Sandbox's processes were killed at its memory limit during `agent`'s Turn — by the
 * Harness's guard (`peak` known) or by the kernel (`peak` unknown). `agent` is absent for every
 * kill read from the pod's list, which cannot say whose Turn a kill ended. `processes`: the kernel
 * killed that many processes and the Harness lived to count them (ADR-0061): these kills ended those
 * processes alone, and `cause`, only with `processes`, says why the kernel killed where the guard
 * could tell (`KillCause`). Kernel kills that tell the same otherwise are said as one notice with the
 * sum (`NoticeLedger.take`). Absent, every process in the Sandbox died. Workspace scope: the next Turn
 * of any Agent in that Workspace. */
export type MemoryLimitNotice = {
  kind: "memory-limit";
  scope: "workspace";
  agent?: string;
  peak?: string;
  /** Absent with `peak` when the sizes read were not sizes: the notice says no sizes. */
  limit?: string;
  processes?: number;
  cause?: KillCause;
};

/** The Sandbox's container ended and the kubelet started it again (ADR-0061, layer 5): each
 * process in it ended, and each file outside `/work` and the Sandbox's other volumes is as the image
 * has it. The Harness is in the Custodian and lived, so this is a notice and no fault. `cause`
 * `"memory"` only when the container's last end was `OOMKilled`, with the container's `limit` when
 * it is known; absent, jr2 cannot say why (on Kata, a kill of the guest agent ends `Error`, exit
 * 137). Workspace scope: the open Turn at its next step boundary, and the next Turn of any Agent in
 * that Workspace. */
export type SandboxRestartNotice = {
  kind: "sandbox-restart";
  scope: "workspace";
  cause?: "memory";
  /** Only with `cause`. */
  limit?: string;
};

/** This conversation is new; earlier context is gone. Conversation scope: that Agent's next
 * continued Turn. `reason` says why — the fault that burned the last one, or that the Harness no
 * longer holds it. */
export type ConversationNewNotice = { kind: "conversation-new"; scope: "conversation"; reason: string };

/**
 * What an outstanding pick's answer is (ADR-0024): the LAST reply from below the Agent's state since
 * the pick — a party's event (a Gate's answer, a nested Agent's pick) with its payload, or a child's
 * output (a child Machine, an Effect stand-in) — named by who sent it. A child's error is no reply (a
 * defect, ADR-0024). Absent where nothing replied: the answer carries no reply, and says nothing of
 * whether work ran. Plain data; the Harness writes the words. `answer`: the value the Machine's
 * `answer` action set (ADR-0067), which replaces the default.
 */
export type PickAnswer =
  | { kind: "event"; event: string; sender?: { party: "agent" | "gate"; id: string }; payload: Record<string, unknown> }
  | { kind: "output"; actor: string; output: unknown }
  | { kind: "answer"; value: unknown };

/**
 * A pick's answer that did not reach the pick's call (ADR-0024): `cut` — the Harness restarted while
 * the workflow ran it, and jr2 re-admits the Agent on the same conversation with this notice; or the
 * route left the Agent's state, and the next Turn of the conversation the picking Turn continued
 * hears it. Conversation scope.
 */
export type PickAnswerNotice = {
  kind: "pick-answer";
  scope: "conversation";
  pick: string;
  cut: boolean;
  /** The last reply since the pick — with `stopped`, an earlier link's, kept. */
  answer?: PickAnswer;
  /** Something other than the pick's route left the Agent's state while the pick's work ran, and
   * that exit stopped the work before it finished (ADR-0024). */
  stopped?: true;
};

export type Notice = MemoryLimitNotice | SandboxRestartNotice | ConversationNewNotice | PickAnswerNotice;

// ---- Steering messages (ADR-0002, ADR-0062) ----------------------------------------------------
// Free text to one Agent slot, with its author. Not a notice: a notice is a fact with no author,
// and the model weighs a Steering message by who wrote it. The two ride one ledger and one
// transport, and the Harness frames each message by its author.

/** Who wrote a Steering message. `caller`: a Caller sent it from outside the run (ADR-0078), with
 * the name jr2 shows and the party it says it acts for. `machine`: the Machine sent it with its
 * `steer` action; `from` is the party whose words it relays, when it relays some. */
export type SteeringAuthor =
  | { kind: "caller"; via: "token" | "jwt" | "hook"; name: string; onBehalfOf?: string }
  | { kind: "machine"; from?: { party: "agent" | "gate"; id: string } };

/** One Steering message, as the admission and the surface read carry it. `scope: "slot"` is the
 * address kind it uses in the ledger. `at`: when it was sent (ISO). The Harness writes the frame;
 * `text` is the author's. */
export type SteeringMessage = { kind: "steering"; scope: "slot"; text: string; author: SteeringAuthor; at: string };

/** Response header: the offset to resume the stream from (every stream read carries it). */
export const STREAM_NEXT_OFFSET_HEADER = "stream-next-offset";

/** `?view=` values the client reads. A read with neither view is `updates`; `history` is the
 * conversation snapshot, read only to learn whether the Harness still holds it (ADR-0062). */
export const VIEW_UPDATES = "updates";
export const VIEW_HISTORY = "history";

/** `?live=` value: park until a new event or timeout (204 + the same headers). Long-poll is the
 * ONLY wait transport (ADR-0027) — no SSE, no `?wait=result`. */
export const LIVE_LONG_POLL = "long-poll";

// ---- The live set (`PUT /agents` — ADR-0031) ----------------------------------------------------
// The Orchestrator states which conversations its live runs hold on the Instance Harness, and the
// Harness frees every other one that is not busy. The whole set every time (level-triggered), so a
// missed statement costs nothing.

/** One conversation a live run holds: the `:name` and `:id` of its `/agents/:name/:id` route. */
export type LiveConversation = { agent: string; instanceId: string };

/** What `PUT /agents` accepts: every conversation the Orchestrator's live runs hold. */
export type LiveSetRequest = { live: LiveConversation[] };

/** What `PUT /agents` answers (200): how many conversations this statement freed. */
export type LiveSetResponse = { freed: number };

/** What a Harness answers (404) to an admission with `kept: true` when it keeps no such
 * conversation (ADR-0062). The client takes a 404 as "not kept" only with `kept: false` on it: a
 * 404 from anything else is a failed admission. */
export type NotKeptResponse = { error: string; kept: false };

// ---- The pod's guard kills (`GET /memory-kills` — ADR-0061, ADR-0062) -------------------------
// Every guard kill, kept by the Harness pod-scoped. A stream is read only while the Agent actor
// waits on a Submission, and that wait stops when the Agent's state exits — so a kill while no
// Submission runs, or after the wait stopped, has no reader there. The actor reads this list before
// it admits a Turn into the Workspace. The read is idempotent: the notice ledger keeps each `id` it
// raised (`seen`), whichever path it came by.

/** One kill that the guard reports: `id` unique for the pod's life and the stream events' `id`,
 * `at` when the guard fired or counted the kernel's kill, the guard's own `peak` and `limit`, and
 * `told` — the conversations with a `bash` call running then, whose answer told the Agent of the
 * kill. None when no call ran, and none for a kernel kill. */
export type PodMemoryKill = {
  id: string;
  at: string;
  /** Absent, with `limit`, when the pod could not keep the sizes as sizes; absent alone for a
   * kernel kill. */
  peak?: string;
  limit?: string;
  /** A kernel kill that the guard counted: how many processes, from 1 to `MAX_KILLED_PROCESSES`. */
  processes?: number;
  /** Only with `processes`: why the kernel killed, where the guard could tell. */
  cause?: KillCause;
  /** Only on a kill of the guard (never with `processes`): the processes that held the most memory
   * when it killed, largest first (ADR-0087). */
  top?: KilledProcess[];
  told: LiveConversation[];
};

/** One process that a kill of the guard named (ADR-0087): its name (its program's file name, and its `comm`
 * after a `:` when the two differ; data of the Sandbox: at most `MAX_PROCESS_NAME` bytes of JSON text) and the anonymous and shared memory it held, in
 * bytes. */
export type KilledProcess = { name: string; bytes: number };

/** The most processes that one kill of the guard names. */
export const MAX_TOP_PROCESSES = 5;
/** The longest `name` of a `KilledProcess`, in bytes of JSON text, its quotes not counted. */
export const MAX_PROCESS_NAME = 64;

/** What `GET /memory-kills` answers (200): the newest kills, oldest first. */
export type MemoryKillsResponse = { kills: PodMemoryKill[] };

// The bounds of the list, the same on the two sides of the wire (ADR-0062). The Agent's uid can
// write the file the list is read from, so the Harness keeps no kill, and no `told` entry, that the
// Orchestrator drops. With these bounds the largest answer is 157,467 bytes, under the
// Orchestrator's read of 256 KiB: 16 kills of the guard of 721 bytes each — the peak, and a `top` of
// `MAX_TOP_PROCESSES` processes, each with a name of `MAX_PROCESS_NAME` bytes of escaped JSON text
// and a size of 16 digits (ADR-0087); a kernel kill, with its count and cause and no `top`, is 216 —
// and 32 `told` entries of 284 bytes each.

/** The most processes one kernel kill reports. */
export const MAX_KILLED_PROCESSES = 999;

/** Why the kernel killed for memory, as the Harness's guard tells it (ADR-0061): `limit`, the
 * Harness container was at its memory limit; `sandbox`, the Sandbox ran out of memory while that
 * container was below its limit. A kill with no cause is one the guard could not tell. The same
 * values as the Harness's `KILL_CAUSES`. */
export const KILL_CAUSES = ["limit", "sandbox"] as const;
export type KillCause = (typeof KILL_CAUSES)[number];
/** How many kills the pod keeps. A guard kill is rare; a burst of them is one piece of news. */
export const KEPT_KILLS = 16;
/** The most conversations one kill's `told` holds: far more Agents than a Workspace runs. */
export const MAX_TOLD = 32;
/** The longest `id` and `at` of a kill. A minted id and an ISO time are less than half of it. */
export const MAX_KILL_STAMP = 64;
/** The longest `agent` and `instanceId` of a `told` entry. */
export const MAX_KILL_NAME = 128;
/** The most of `GET /memory-kills` the Orchestrator reads, in bytes. */
export const MAX_KILLS_BODY = 256 * 1024;

// ---- The run-narrative echo (`POST /echo` — ADR-0023) ------------------------------------------
// "Print these events": the Orchestrator — the observation feed's one subscriber (ADR-0022) — tees
// the owning run's feed to the enclosing Workspace's Harness, which renders it into its own pod log.
// The wire payload is the STRUCTURED event, never a preformatted string: the Harness renders, and
// printing stays ADR-0023's craft.

/** One live child MACHINE's place, nested — state keys and spawn ids only, by construction. A
 * root's value alone says almost nothing about where a run is (the work happens in children:
 * a `workspace()` body is one), so the narrative carries the tree. */
export type EchoStatusChild = { id: string; value: unknown; children?: EchoStatusChild[] };

/** The run moved: one status delta, projected to what the narrative needs — the Machine's state
 * value (root + child machines) and the run-lifecycle status. Deliberately not the full run
 * status: context is the workflow's working data, and the log narrates, it does not mirror
 * state. */
export type EchoStatusEvent = { kind: "status"; status: string; value: unknown; children?: EchoStatusChild[] };

/** An author Emit (the sole author API for the narrative — no `log()` primitive exists or will).
 * The PAYLOAD rides here: this endpoint is instance-token-gated wire, so the ADR-0014 open band
 * — which carries Emit types alone — is not widened by it. */
export type EchoEmitEvent = { kind: "emit"; event: { type: string } & Record<string, unknown> };

/** MARKER, not mirror (ADR-0023): a Turn hosted on another Harness (a Menu-only Agent on the
 * Instance Harness — ADR-0031) was admitted — the Agent and its framing. Its transcript prints
 * exactly once, where the Turn ran; the enclosing Workspace's log gets this line and the pick. */
export type EchoAdmissionEvent = { kind: "admission"; agent: string; prompt: string };

/** The second marker: the remotely-hosted Turn's settlement pick — the Menu event (and payload)
 * the Agent ended its turn with. */
export type EchoPickEvent = { kind: "pick"; agent: string; event: string; payload?: Record<string, unknown> };

/** One structured run-narrative event, as the echo body carries it. */
export type EchoEvent = EchoStatusEvent | EchoEmitEvent | EchoAdmissionEvent | EchoPickEvent;

/** What `POST /echo` accepts: feed events in feed order. The answer is `{ printed }` — how many
 * lines landed on stdout (an unrenderable event prints nothing; it never errors the batch). */
export type EchoRequest = { events: EchoEvent[] };

// --- the attach (ADR-0063) ----------------------------------------------------------------------
// The Workspace's Repos into `/work`, run by the Harness on `POST /attach`. Its gate is the mutual
// TLS of every Harness route (ADR-0058); idempotent on the Harness's side.

/** One Repo Slot to attach. `url` is the Binding's own spelling, the push url (ADR-0005); `ref` is
 * the base that `default/` stays on and a new branch starts from, omitted for the Repo's default
 * branch. */
export type AttachSlot = { slot: string; url: string; ref?: string };

/** What `POST /attach` accepts: the slots in declaration order. The Workspace only clones, so the
 * request names no branch and no commit (ADR-0075). */
export type AttachRequest = { slots: AttachSlot[] };

/** What `POST /attach` answers (200): the folder of each slot, and the base that each slot's
 * `default/` holds. `stale` names each slot whose clone the Instance's cache served without a
 * remote fetch that passed, with ADR-0053's warning, which the Harness read at `proxy` (ADR-0051:
 * freshness degrades, absence does not). Absent when none is. */
export type AttachResponse = {
  repos: Record<string, string>;
  bases: Record<string, string>;
  stale?: Record<string, string>;
};

/** What a failed attach answers: 400 for a body that is not an `AttachRequest`, 500 when a step
 * failed — `slot` names the Repo Slot, and `error` carries the step and git's own stderr. */
export type AttachError = { error: string; slot?: string };

/** What `POST /attach` answers (202) when the attach still runs after one poll's wait: a cold attach
 * can download large files for longer than a request may wait (undici's 300 s for the headers). The
 * Orchestrator sends the same body again, and that request waits on the same attach. */
export type AttachPending = { attaching: true };

// --- the exec (a `command` Effect, ADR-0067) ----------------------------------------------------
// A `command` Effect that names no Effect secret runs in the Sandbox of its Workspace, named by its
// Effect's id: one id runs once, whoever asks again. On the same wire as every Harness route: its mutual TLS (ADR-0058).

// --- the sync (ADR-0067) ------------------------------------------------------------------------
// After a push whose published commit is not the Agent's own — signed copies of its commits, or
// one squashed commit, signed or not — the sync moves the Agent's branch to it, here, in the
// Harness container, with one `update-ref` (files, index, HEAD and stash do not change). The
// bundle of the published commits travels through the Orchestrator. On the same wire as every Harness route: its mutual TLS (ADR-0058).

/** What `POST /sync` accepts: the branch Worktree (absolute, under `/work`), the branch, the pair
 * the push published (`published`, the published tip; `source`, the Agent's commit it re-creates) and,
 * when the push just ran, the bundle of the published commits (base64). With no bundle the published
 * commits must already be in the Agent's store (a sync run again). */
export type SyncRequest = { worktree: string; branch: string; published: string; source: string; bundle?: string };

/** What the sync answers — a report, which the next push never trusts. `synced`: the branch moved
 * (`replayed` commits the Agent made after the push were copied onto the published tip). `already`:
 * the branch holds the published tip. `skipped`: the push published the Agent's own commit. `busy`: a rebase, merge,
 * cherry-pick or revert of the branch is in progress; nothing changed. `not-synced`: the branch
 * did not move (`reason` says why). */
export type SyncAnswer =
  | { sync: "synced"; from: string; to: string; replayed: number; tries: number }
  | { sync: "already" }
  | { sync: "skipped" | "busy" | "not-synced"; reason: string };

/** What `POST /exec/:id` accepts: argv (never shell text), an absolute `cwd` or none, the timeout,
 * and how many characters of the stream's end the output keeps. */
export type ExecRequest = {
  argv: string[];
  cwd?: string;
  root?: true;
  timeoutMs: number;
  tail: number;
  /** One of jr2's own steps (ADR-0075, ADR-0076): set by the Orchestrator for a `worktree()` alone,
   * never from an Effect's input. A Harness with a guest agent runs the step itself, and a Harness
   * with the confined child runs `argv`, the step's program. */
  step?: "cut";
};

/** How an exec ended. Every one is output; none is a fault. */
export type ExecOutcome =
  | { outcome: "exited"; code: number; tail: string }
  | { outcome: "timeout"; tail: string }
  | { outcome: "killed"; signal: string; tail: string };

/** What `GET /exec/:id` answers: the stream from `offset` to `next`, and the output once settled. A
 * read with no `offset` starts at the end. */
export type ExecRead = {
  state: "running" | "settled";
  stream: string;
  next: number;
  dropped?: number;
  output?: ExecOutcome;
};

/** What `POST /handoff` accepts: the Worktree and the head of the ledger row (ADR-0080). */
export type HandoffRequest = { path: string; head: string };

/** One frame of a `POST /handoff` answer: one JSON line. A part's header, its bytes in `data`
 * frames, and one terminal frame (`end`, `nothing`, `refused`, `unknown`), which can come between
 * any two frames (ADR-0080). */
export type HandoffFrame =
  | { bundle: number }
  | { lfs: string; size: number }
  | { data: number }
  | { end: true }
  | { nothing: true }
  | { refused: string }
  | { unknown: string };

/** One frame of a `PUT /handoffs/<id>` body: the parts and their end, which the Orchestrator writes
 * from a source stream that it checked. A body that ends before `end` is a carry that the
 * Orchestrator ended: the child keeps nothing of it (ADR-0080). */
export type HandoffLandFrame = Extract<
  HandoffFrame,
  { bundle: number } | { lfs: string } | { data: number } | { end: true }
>;

/** What `PUT /handoffs/<id>` answers, with 200, when the child's Harness holds the files. */
export type HandoffLanded = { landed: true };

/** What `PUT /handoffs/<id>` answers, with 409, when the child's Harness holds the exec of `<id>`
 * already (it started there, or a kill came first): nothing lands, because no later settle of the
 * id would remove the files. The Orchestrator then sends the start, which runs nothing, and reads
 * the exec (ADR-0080). */
export type HandoffStarted = { started: true };

/** The content type of a `POST /handoff` answer and of a `PUT /handoffs/<id>` body. */
export const HANDOFF_CONTENT_TYPE = "application/x-jr2-handoff";

/** The bound on the bundle and its Git LFS objects together, in bytes (ADR-0080). */
export const HANDOFF_MAX_BYTES = 1024 ** 3;

/** The bound on the number of Git LFS objects that go with one bundle (ADR-0080). */
export const HANDOFF_MAX_OBJECTS = 100_000;

/** The bundle step's deadline: the step's own time, from its start to its last byte (ADR-0080). */
export const HANDOFF_DEADLINE_MS = 300_000;
