// The Harness wire (ADR-0027): the five-endpoint protocol as shapes, plus ADR-0023's echo endpoint
// and the routes of a Workspace. This file is the one definition. `@jr2/harness` serves the wire, and
// the Orchestrator's client (`packages/orchestrator/src/turns/harness-client.ts`) reads it. Both are
// TypeScript, so the definition is plain types, with the constants that both sides use, and the form
// of the one name that both sides build (`mcpToolName`).
//
// The stub Harness (`packages/orchestrator/src/turns/stub-harness.ts`) is normative for the
// five conversation endpoints, headers, and status codes; this module is those shapes as types.
// Two documented divergences from the stub. First, a GET (either view) on an unknown conversation is
// 404 — POST creates, abort answers `{ aborted: false }` (ADR-0027). Second, a POST with
// `kept: true` on an unknown conversation is 404 and creates nothing (ADR-0062); the stub keeps
// every conversation (its history view answers each one), so it admits it. The echo endpoint
// (`POST /echo` — the run-narrative shapes below) is the real Harness's alone: the stub hosts turns
// for tests, and nothing ever narrates to it. So is the live set (`PUT /agents`, ADR-0031) and the
// drain's 503 on admission: the stub keeps nothing to free and never shuts down under a Turn.

// ---- Who speaks on the wire ---------------------------------------------------------------------

/** The placement of the Instance Custodian (ADR-0058). No Workspace object has this name: the
 * placement of a Sandbox's Custodian is the name of its Workspace object. */
export const INSTANCE_PLACEMENT = "instance";

/** The header in which the Harness states the slot of a control request (ADR-0076): the Agent's actor
 * path and its agent name, which is its continued conversation's Instance ID without the run id. */
export const SLOT_HEADER = "x-jr2-slot";

// ---- What an admission is made of: the definition, the Frame and the Dials ----------------------

/** jr2's reasoning-effort scale (an author writes it as `@jr2/orchestrator`'s `ThinkingLevel`). A
 * strict subset of pi's — every value passes through to the runtime unmapped. A model can lack a level. Claude Sonnet
 * 5.5 has no `off`, and at `off` the Harness's request then sends effort `high`. The Harness does
 * not refuse such a level: it runs the Turn and prints the level that the model ran at (ADR-0023). */
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

/** The plain-data Agent definition (ADR-0018), as the admission body carries it (ADR-0049) —
 * IDENTITY alone (ADR-0057). What a Turn is about and where it works is the Turn's Frame
 * ({@link TurnFrame}), how hard to run is its Dials ({@link TurnDials}), and the Agent's
 * `description` never arrives: it is Console material, which the Orchestrator strips before
 * admission. */
export type AgentDefinition = {
  /** Model specifier, `<provider>/<modelId>`. REQUIRED — there is no instance-wide default
   * (ADR-0018): an Agent is independently valid, and this is the only place a model is
   * checkable before a workflow names one. An invocation may override it (see {@link TurnDials}). */
  model: string;
  /** The Agent's system prompt. */
  instructions: string;
  /** Reasoning effort. Omitted → `off`. A model with no `off` runs at the level its provider
   * chooses; the printed conversation names it. */
  thinkingLevel?: ThinkingLevel;
  /** What the Agent may DO to the Workspace (ADR-0028): `"read"` withholds write/edit from the
   * Working tools; `"none"` withholds them all — the Menu-only Agent. Default `"write"`. */
  workspace?: "write" | "read" | "none";
  /** The MCP servers whose tools the Agent holds (ADR-0079), by the config's names, each with its
   * allowlist. The transport and the secret of each are the Instance's, in the Harness's config.
   * `jr2 up` checked every rule (a declared name, a list only where jr2 can keep it); the Harness
   * checks the shape, and that each name is one it was given. */
  mcp?: readonly AgentMcpEntry[];
  /** The guest harness that runs this Agent's Turns (ADR-0086), in the one form the Orchestrator
   * sends. Absent: the engine in this Harness runs them. */
  guestHarness?: GuestHarnessSpec;
};

/** The aliases of a guest harness's models (ADR-0086), as data: a record names only these. */
export const GUEST_MODEL_ALIASES = ["haiku", "sonnet", "opus", "fable"] as const;

/** One alias of a guest harness's models: `haiku`, `sonnet`, `opus` or `fable`. */
export type GuestModelAlias = (typeof GUEST_MODEL_ALIASES)[number];

/** What a guest harness's aliases resolve to (an author writes it as `@jr2/orchestrator`'s
 * `ExtraModels`): `"cheaper"`, `"none"`, or a record of `<provider>/<modelId>` by alias. The Harness resolves it
 * against the Turn's model. */
export type ExtraModelsSpec = "cheaper" | "none" | Partial<Record<GuestModelAlias, string>>;

/** A guest harness (ADR-0086) in its one normal form on the wire: the Orchestrator turns the
 * string `"claude-code"` and an omitted `extraModels` into `extraModels: "cheaper"`, so this side
 * reads one shape and keeps no default of its own. */
export type GuestHarnessSpec = { name: "claude-code"; extraModels: ExtraModelsSpec };

/** The API of each model of a guest harness, by pi's name for it: Claude Code sends Anthropic Messages requests (ADR-0086). */
export const GUEST_HARNESS_API = "anthropic-messages";

/** What the name of an MCP tool must match (ADR-0079): Anthropic's bound, which the others' refuse no
 * less. `jr2 up` refuses a listed tool whose name does not match, and the Harness offers no such tool. */
export const MCP_TOOL_NAME = /^[A-Za-z0-9_-]{1,128}$/;

/** The name that the model reads for one MCP tool (ADR-0079). */
export function mcpToolName(server: string, tool: string): string {
  return `mcp__${server}__${tool}`;
}

/** One entry of an Agent's `mcp` list (an author writes it as `@jr2/orchestrator`'s
 * `AgentMcpServer`). */
export type AgentMcpEntry = { server: string; tools?: readonly string[] | "*" };

/** What this Turn is ABOUT and WHERE it works — the Frame (ADR-0057). Neither identity nor a
 * Dial: a directory says where, which is the same kind of fact as the prompt, and a worktree path
 * (`/work/<slot>/<name>`) exists only once a Machine has cut it, so no definition can name one.
 * `message` is the prompt as the wire spells it; both ride the admit body, `cwd` beside the
 * prompt and the Dials. */
export type TurnFrame = {
  /** The prompt — this Turn's next user message on the conversation. */
  message: string;
  /** Where the Working tools are rooted. Absent → `/work` (ADR-0005), which is what a
   * stub-Harness run with no Workspace wants. */
  cwd?: string;
  /** Whose conversation this is (ADR-0076): the Agent's slot, the actor path of its Machine and
   * its agent name, as the Orchestrator registered it. The Harness states it on each control
   * request of this Turn. It is never read off an Instance ID: an actor id (a Pool item's) may
   * hold a `/`. */
  slot?: string;
};

/** What a Machine state may set for one Turn on top of the definition (ADR-0018) — the DIALS:
 * how hard to run. Never identity (`instructions`/`workspace`, which would make the Agent's name a
 * lie) and never the Frame (`message`/`cwd` — what the Turn is about and where it works, ADR-0057;
 * a directory is not a measure of effort). Rides the admit body per Submission, so one `continue`
 * conversation may queue Submissions at different settings. */
export type TurnDials = {
  model?: string;
  thinkingLevel?: ThinkingLevel;
};

/** What `POST /agents/:name/:id` accepts — one Turn, in the three pieces ADR-0057 names it by.
 * The FRAME is `message` (the prompt) and `cwd` (where the Working tools are rooted): flat
 * siblings on the body, because where a Turn works is the same kind of fact as what it is about,
 * and flattening keeps ADR-0027's wire as it was. The DEFINITION is the Agent the Machine's slot
 * carries (ADR-0049) — it rides every admission, because the Harness holds no roster and the
 * `:name` in the route is a SLOT KEY, unique only within its Machine. The DIALS are this
 * Submission's override layer over that definition (ADR-0018) — omitted, the Harness runs the
 * definition's own values. A definition that cannot run (missing fields, an unresolvable `model`)
 * or a Frame that cannot frame (a `cwd` that is not a path) is rejected at admission (400, naming
 * the slot), not settled `failed` mid-run. */
export type AdmissionRequest = { definition: AgentDefinition } & TurnFrame & TurnDials & TurnNotices;

/** The body of `POST /agents/:name/:id` as the wire carries it: the Submission, and the flag that
 * only the route reads (`TurnKept`). The engine gets the `AdmissionRequest` alone. */
export type AdmissionBody = AdmissionRequest & TurnKept;

/** What the Orchestrator keeps for the next Turn in a scope (ADR-0062), typed — the Harness writes
 * every word of the Briefing, so the wire carries facts, never text. Delivered once: the admission
 * that carries a notice is the one that clears it. `steering`: the Steering messages held for this
 * Agent slot (ADR-0002), delivered by the same rule; their text is their authors'. */
export type TurnNotices = { notices?: Notice[]; steering?: SteeringMessage[] };

/** The Orchestrator admits onto a conversation that it was told this Harness keeps (ADR-0062): the
 * re-admission after a restart cut the Turn, and a continued Turn. Its "kept" can be a guess: the
 * question times out while a Harness in CrashLoopBackOff does not answer, and then the answer is
 * "kept". So with `kept: true` a Harness that keeps no such conversation refuses with 404 and seats
 * none. A new conversation must be told that it is new and be given its task again, and only the
 * Orchestrator can do that. Absent, POST seats a new conversation for an unknown Instance ID. */
export type TurnKept = { kept?: boolean };

/** What a Harness answers (404) to an admission with `kept: true` when it keeps no such
 * conversation (ADR-0062). `kept: false` is the marker: the Orchestrator takes a 404 as "not kept"
 * only when it carries it, so a 404 from anything else (a proxy, a route that moved) is a failed
 * admission, as before. */
export type NotKeptResponse = { error: string; kept: false };

/** The Sandbox's processes were killed at its memory limit (ADR-0061) during `agent`'s Turn —
 * stated to the next Turn of ANY Agent in that Workspace. `agent` is absent for every kill read from
 * the pod's list (`GET /memory-kills`): the list cannot say whose Turn a kill ended. `peak` is known
 * when the Harness's guard fired, not when the kernel did. `processes`: the kernel killed that many
 * processes and the Harness lived to count them (a Kata guest, ADR-0085), so the other processes and
 * `/dev/shm` were not touched; absent, every process in the Sandbox died. `cause`, only with
 * `processes`: why the kernel killed, where the guard could tell (`KillCause`). Sizes are written the
 * way a Size is (`2Gi`, `1.9Gi`). */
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

/** This conversation is new and earlier context is gone — stated to that Agent's next Turn. */
export type ConversationNewNotice = { kind: "conversation-new"; scope: "conversation"; reason: string };

/** What a pick's answer carries (ADR-0024): by default the last reply from below the Agent's state
 * since the pick — a party's event with its payload, or a child's output; or the value the
 * Machine's `answer` action set (ADR-0067). Absent: no reply came, which says nothing of whether
 * work ran. */
export type PickAnswer =
  | { kind: "event"; event: string; sender?: { party: "agent" | "gate"; id: string }; payload: Record<string, unknown> }
  | { kind: "output"; actor: string; output: unknown }
  | { kind: "answer"; value: unknown };

/** A pick's answer that never reached its call — `cut`: this Harness restarted while the workflow
 * ran it, and the re-admission carries it; else the route left the Agent's state, and the next
 * continued Turn hears it (ADR-0024, ADR-0031). */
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

/** Who wrote a Steering message (ADR-0002, ADR-0062). `caller`: a Caller sent it from outside the
 * run, with the name jr2 shows and the party it says it acts for. `machine`: the Machine sent it;
 * `from` is the party whose words it relays, when it relays some. */
export type SteeringAuthor =
  | { kind: "caller"; via: "token" | "jwt" | "hook"; name: string; onBehalfOf?: string }
  | { kind: "machine"; from?: { party: "agent" | "gate"; id: string } };

/** One Steering message: free text to this Agent, with its author. It is not a notice — the
 * Harness frames it by its author, and the text is the author's. `at`: when it was sent. */
export type SteeringMessage = { kind: "steering"; scope: "slot"; text: string; author: SteeringAuthor; at: string };

/** The Admission: what `POST /agents/:name/:id` answers with (200, immediately — accept
 * and queue). The serializable three-string handle the host ledger persists (ADR-0016) and a
 * restarted Orchestrator re-attaches by. `offset` is a jr2-minted opaque string. */
export type AdmissionResponse = {
  streamUrl: string;
  offset: string;
  submissionId: string;
};

/** How a Submission ends (ADR-0024/0027). The Orchestrator is the one judge of how a Turn ended:
 *   - `completed`: the run returned, and the Turn is still open (the Agent actor then asks again —
 *     the nudge or the wake, ADR-0016);
 *   - `ended`: the Turn's own pick ended the Turn — the transition that took the Machine out of the
 *     Agent's state came from it. The pick may be from an earlier Submission of the same Turn: a
 *     nudge or a wake starts a new Submission in the same Turn. The sweep says so
 *     (`AbortRequest.cause: "pick"`);
 *   - `failed`: the turn threw — provider failure after retries, the Menu connect/list failed, a
 *     Runaway (ADR-0035);
 *   - `aborted`: something else ended the Turn — a sweep with no cause, or no sweep within the
 *     Harness's wait for it — or it was over before it started (ADR-0026), or it was queued behind
 *     a swept Submission. */
export type SettlementOutcome = "completed" | "ended" | "failed" | "aborted";
/** Each {@link SettlementOutcome}. */
export const SETTLEMENT_OUTCOMES: readonly SettlementOutcome[] = ["completed", "ended", "failed", "aborted"];

/** The error payload a `failed` or `aborted` Settlement carries. A `completed` or an `ended` one
 * carries none: nothing went wrong. `provider`: the Turn failed on its model provider (ADR-0087). In
 * jr2's engine it is set when the last answer ended in a provider error after the Harness's
 * retries, and `limit` is true when that error is provider pressure (ADR-0064). In a guest harness
 * it is set only when `proxy` counted a failed model call of the Turn, and `limit` is true when one
 * of them was a 429 or a 529: the text of the Sandbox is never its source (ADR-0086). `boot`: on a
 * `harness_restarted` Settlement that a rebuild settled, the id of the new Harness process, so the
 * Orchestrator counts one restart once. The cut of a drain has no `boot`: the Harness that cuts is
 * the one that stops. The Orchestrator drops a `provider` or a `boot` that is out of its shape, and
 * keeps the Settlement. */
export type SettlementError = { type: string; message?: string; provider?: { limit: boolean }; boot?: string };

/** `SettlementError.type` for a Submission whose turn threw (a provider failure after its retries,
 * the Menu's connect or list failed). */
export const SUBMISSION_FAILED = "submission_failed";

/** The fixed prefix of the `message` of a Submission that failed on a provider that still refused the
 * load after the Harness's retries (ADR-0064), and of the fault reason made from it — so `jr2 status`
 * and the Machine can tell provider pressure from a bug. */
export const PROVIDER_LIMIT = "provider limit";

/** `SettlementError.type` for a swept Submission — continuity with what ADR-0024/0025 recorded. */
export const SUBMISSION_ABORTED = "submission_aborted";

/** Why the Orchestrator sweeps a conversation (ADR-0024): `pick` — the Turn's own pick ended it, so
 * the running Submission settles `ended`. Every other cause is unnamed: no `cause` (no body, as an
 * Orchestrator from before this field sends), or a value this Harness does not know, settles
 * `aborted`. A Submission queued behind the running one never ran, so it settles `aborted` for
 * every cause. */
export type AbortCause = "pick";

/** The body of `POST /agents/:name/:id/abort`. Optional, as its fields are. `submissionId` names the
 * Submission the cause is about: the cause `pick` settles that Submission `ended` only while it is the
 * running one, and a sweep whose `submissionId` names another (or none) settles it `aborted`. */
export type AbortRequest = { cause?: AbortCause; submissionId?: string };

/** `SettlementError.type` for a Turn the Harness ended as a Runaway (ADR-0035). A Runaway is a kind
 * of failure, so it has no outcome of its own: the typed error on a `failed` settlement is what lets
 * the Agent actor switch on the class (one fresh-conversation reroll) without parsing prose. */
export const SUBMISSION_RUNAWAY = "runaway";

/** `SettlementError.type` for a Submission the Harness admitted but had not settled when it
 * restarted (ADR-0031): the rebuilt conversation settles it `failed` on its stream, so a re-attached
 * `wait` reads a Settlement, not a 404, and the conversation's next Turn continues it. The message
 * is `SUBMISSION_RESTARTED_MESSAGE`. */
export const SUBMISSION_HARNESS_RESTARTED = "harness_restarted";
export const SUBMISSION_RESTARTED_MESSAGE = "Harness restarted before this Submission settled (ADR-0031)";

/** Usage as numbers: the tokens as the provider reported them (`input`, `output`, and the tokens
 * read from and written to its cache), and `cost`, the cost in US dollars that the Harness computes
 * from the model's rates: for jr2's engine, pi-ai's `usage.cost.total`, from its catalog or from
 * the `rates` of a `harness.provider` model; for a guest harness, `priceGuestUsage`. A model with
 * no rates costs 0. */
export type ModelUsage = { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number };

/** The key of `SubmissionUsage.byModel`, and the model of a row of a run's Usage, for each model that
 * is not one of the Turn's models. */
export const OTHER_MODEL = "other";

/** The Usage of a Submission, summed over its model calls (for jr2's engine, also the summary call
 * of a Compaction). `byModel`: the same Usage, split by model. Each key is the model specifier
 * (`<provider>/<model id>`) of a model that the Turn was admitted with, or `OTHER_MODEL`
 * for each other model; at most 8 keys. A model specifier always has a `/`, so `other` is never a
 * real model. When `byModel` is present, the Orchestrator reads only `byModel`, and the fields
 * above are its sum; when it is absent, the Orchestrator counts the fields under the model of the
 * Turn's admission. */
export type SubmissionUsage = ModelUsage & { byModel?: Record<string, ModelUsage> };

/** What a `boot` must match, the Harness's and `proxy`'s (ADR-0087): short, and only these characters. */
export const BOOT_ID = /^[A-Za-z0-9._:-]{1,64}$/;

/** The figures of a Workspace that its Harness reports (ADR-0087): with each Settlement, and at
 * `GET /report`. `at`: when the Harness made the report. `memory`: the highest memory use of the
 * Sandbox's container that the guest agent's guard read, and that container's limit; absent when
 * the guard reported no peak. It leaves out a User Container and Docker (ADR-0061, ADR-0085).
 * `refusals`: `proxy`'s counts since its start `boot` (a random id that changes when `proxy`
 * starts again): Egress list refusals apart from refused DNS queries, and the dial guard refusals
 * of `proxy`; absent when `proxy` gave no count. Each figure only goes up within one `boot`. */
export type WorkspaceReport = {
  at: string;
  memory?: { peakBytes: number; containerLimitBytes?: number };
  refusals?: { boot: string; egress: number; dns: number; dialGuard: number };
};

/** One settled Submission, in the shape `?view=history`'s `settlements` reports — the asserted
 * contract (the mechanics/@kind tiers assert exact counts and outcomes). `usage`: present means
 * known, absent means not known. The Harness sends it, with zeros when no model answered (also for
 * a Submission that never ran), on each Settlement whose Usage it holds whole. It leaves `usage`
 * out only when the Usage is lost: a Submission that a restarted Harness rebuilt (ADR-0027), a
 * Submission of jr2's engine whose run did not end within `ENGINE_SETTLE_HOLD_MS` of its sweep, and
 * a guest harness's Turn whose Usage did not come in time or whose withdraw failed. A `usage` that
 * is present holds what the providers reported: an answer that a sweep, a cut or a provider error
 * ended adds only what came before the end, and an attempt that the engine retried adds nothing
 * (ADR-0087). `usageUnknown`: present exactly when `usage` is absent, and says why the Usage is not
 * known (a restart of the Harness, a withdraw of a guest harness's token that gave no count, a run
 * that did not report in time). `report`: the
 * Workspace's figures as the Harness of a Sandbox held them when it settled the Submission
 * (ADR-0087); the Instance Harness holds no Workspace and sends none. */
export type Settlement = {
  submissionId: string;
  outcome: SettlementOutcome;
  error?: SettlementError;
  usage?: SubmissionUsage;
  usageUnknown?: string;
  report?: WorkspaceReport;
};

/** A completed conversation message, as `?view=history`'s best-effort `messages` reports it. */
export type HistoryMessage = { role: "user" | "assistant"; text: string };

/** Where a chunk sits on the durable stream. Ordering only (`batch`, then `index`); the Harness
 * appends each chunk as its own batch of one. */
export type StreamPosition = { batch: number; index: number };

/** The envelope every stream chunk carries. The vocabulary is flue-lineage ON PURPOSE: the phased
 * migration (ADR-0027 — image swap and client swap are independent commits, so an old Orchestrator
 * drives the new image) has the retiring `@flue/sdk` `wait()` reading this view, and its chunk
 * validator rejects any element without a known flat `type` (`submission-settled`, not a nested
 * settlement), a `conversationId`, and a numeric `position` — so these shapes must stay chunks it
 * accepts until the last flue client leaves the repo. */
type StreamChunk<T extends string> = { type: T; conversationId: string; position: StreamPosition };

/** A completed conversation message landing on the stream. `message` is the retiring SDK's
 * UI-message shape; the one part jr2 ever emits is settled text. */
export type MessageAppendedEvent = StreamChunk<"message-appended"> & {
  message: { id: string; role: "user" | "assistant"; parts: { type: "text"; text: string; state: "done" }[] };
};

/** A Settlement landing on the stream, flat — what `wait` matches by submissionId, and what wakes
 * a parked long-poll. */
export type SubmissionSettledEvent = StreamChunk<"submission-settled"> & Settlement;

/** The Harness's guard killed the Agent's processes at the memory limit (ADR-0061, layer 4) while
 * this conversation's Submission ran — or the kernel killed `processes` of them, which the guard
 * counted and did not act on first (no `peak`). The Orchestrator reads it off the stream it already
 * waits on and keeps a workspace notice (ADR-0062) — the pod did not restart, so nothing else would
 * tell it. `id` is the kill's, the same on every stream that carries it and in `GET /memory-kills`,
 * so one kill is one notice whichever reader sees it first. Sizes as `formatBytes` writes them
 * (`1.9Gi`). */
export type MemoryLimitEvent = StreamChunk<"memory-limit"> & {
  id: string;
  /** When the kill happened (ISO), as `GET /memory-kills` has it: the event can come later than the
   * kill, for example on a stream that is read again after the Orchestrator restarts. */
  at: string;
  peak?: string;
  limit: string;
  processes?: number;
  /** Only with `processes`: why the kernel killed, where the guard could tell. */
  cause?: KillCause;
  /** Only on a kill of the guard (with `peak`, never with `processes`): the processes that held
   * the most memory when it killed, largest first (ADR-0087). For a person; no Agent reads it. */
  top?: KilledProcess[];
};

/** One event on the durable stream (`GET ?offset=…&view=updates` → 200 JSON array). */
export type StreamEvent = MessageAppendedEvent | SubmissionSettledEvent | MemoryLimitEvent;

// What the client READS is wider than what this Harness sends, in two places: a Harness can be older
// than its Orchestrator (ADR-0027, the skew of the two images), and the guard kill's event of an older
// Harness has no `id` (ADR-0062) and no `at` (ADR-0087). These two types are made from the types above, so
// a field added there is read here.

/** A {@link MemoryLimitEvent} as the client reads it: an older Harness's has no `id` and no `at`. */
export type ReadMemoryLimitEvent = Omit<MemoryLimitEvent, "id" | "at"> & Partial<Pick<MemoryLimitEvent, "id" | "at">>;

/** A {@link StreamEvent} as the client reads it. */
export type ReadStreamEvent = Exclude<StreamEvent, MemoryLimitEvent> | ReadMemoryLimitEvent;

/** The conversation snapshot (`GET ?view=history` → 200). `settlements` is the contract;
 * `messages` is observability. */
export type HistoryView = {
  v: 1;
  conversationId: string;
  offset: string;
  messages: HistoryMessage[];
  settlements: Settlement[];
};

/** Response header: the offset to resume the stream from (every stream read carries it). */
export const STREAM_NEXT_OFFSET_HEADER = "stream-next-offset";
/** Response header: whether the read reached the end of the stream. */
export const STREAM_UP_TO_DATE_HEADER = "stream-up-to-date";

/** `?view=` values. A read with neither view is `updates`. */
export const VIEW_UPDATES = "updates";
export const VIEW_HISTORY = "history";
/** `?live=` value: park until a new event or timeout (204 + the same headers). Long-poll is the
 * ONLY wait transport (ADR-0027) — no SSE, no `?wait=result`. */
export const LIVE_LONG_POLL = "long-poll";

// ---- The live set (`PUT /agents` — ADR-0031) ----------------------------------------------------
// The Orchestrator states which conversations its live runs hold — from the admission ledgers in
// memory, never from the store — after every restore and every 5 minutes (the Lease's cadence).
// LEVEL-triggered: each statement is the whole set, so a missed one costs nothing and the next
// frees what it would have. The Harness frees the memory and the directory of every conversation
// not named, except one whose Submission is still running: that one is kept until it settles and
// goes on the next statement. No idle TTL — a run parked on a Gate for a day keeps its
// conversation, because the live set is the only thing that can say it is gone. Idempotent; its gate
// is the mutual TLS of every route (ADR-0058). Only the Instance Harness is told: a Sandbox's
// Harness is freed whole by its Workspace's teardown.

/** One conversation a live run holds: the `:name` and `:id` of its `/agents/:name/:id` route. */
export type LiveConversation = { agent: string; instanceId: string };

/** What `PUT /agents` accepts: every conversation the Orchestrator's live runs hold. */
export type LiveSetRequest = { live: LiveConversation[] };

/** What `PUT /agents` answers (200): how many conversations this statement freed. */
export type LiveSetResponse = { freed: number };

// ---- The title of a run (`POST /title` — ADR-0031) ---------------------------------------------
// One question to a model, and its one answer: no conversation, no Agent and no Submission, so
// nothing is kept. Only the Instance Harness answers it. The Orchestrator asks it after the start of
// a run that got no title, and the run does not wait for the answer.

/** What `POST /title` accepts. `model` is a `<provider>/<modelId>` specifier, `description` the one of
 * the Workflow's Machine, and `input` the run's input as JSON text, which the Orchestrator bounds. */
export type TitleRequest = { model: string; workflow: string; description?: string; input: string };

/** What `POST /title` answers (200): the model's text, as it wrote it. The Orchestrator makes one
 * line of it. Else `{ error }`: 400 for a question that no retry helps, 502 for a model that gave no
 * answer, and 503 from a Harness that drains. */
export type TitleResponse = { title: string };

// ---- The pod's guard kills (`GET /memory-kills` — ADR-0061, ADR-0062) -------------------------
// Every guard kill, kept pod-scoped. A stream is read only while the Orchestrator waits on a
// Submission, and that wait stops when the Agent's state exits — so a kill while no Submission
// runs, or after the wait stopped, has no reader there. The Orchestrator reads this list before it
// admits a Turn into the Workspace. A read changes nothing: the Orchestrator keeps each `id` it has
// raised, so a second read raises nothing new.

/** One kill that the guard reports. `id` is unique for the pod's life and is the stream events'
 * `id`; `at` is when the guard fired, or counted the kernel's kill; `told` are the conversations
 * with a `bash` call running then, whose answer told the Agent of the kill — none when no call ran,
 * and none for a kernel kill. Sizes as `formatBytes` writes them (`1.9Gi`). */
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

/** The most processes one kernel kill reports: far more than one spike ends. */
export const MAX_KILLED_PROCESSES = 999;

/**
 * Why the kernel killed for memory, as the guard tells it from the Harness container's
 * `memory.events` (ADR-0061): `limit`, the container was at its memory limit (its `oom` count rose
 * with its `oom_kill`); `sandbox`, the Sandbox ran out of memory while the container was below its
 * limit (its `oom_kill` rose and its `oom` did not) — on Kata a User Container with no
 * split of the Size can use that memory (ADR-0060). A kill with no cause is one the guard could not
 * tell: the notice then says only what is known.
 */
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
// "Print these events": the Orchestrator — the observation feed's one subscriber (ADR-0022) —
// tees the owning run's feed to the enclosing Workspace's Harness, which renders it into its own
// pod log beside the conversations it hosts. The wire payload is the STRUCTURED event, never a
// preformatted string — the Harness renders, and printing stays ADR-0023's craft (printer.ts).
// Its gate is the mutual TLS of every route (ADR-0058); it answers 200 `{ printed }`. It is
// FIRE-AND-FORGET on the pushing side: the feed remains the record, the log is
// a courtesy view, and a failed echo never fails a turn, a state, or a run.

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

// ---- The attach (`POST /attach` — ADR-0063) ----------------------------------------------------
// The post-Ready attach (ADR-0004, ADR-0051), run by the Harness in its own container instead of
// by the Orchestrator over `kubectl exec`: no stream per Workspace crosses the API server, and a
// pod already running can receive its Repos late. Its gate is the mutual TLS of every route
// (ADR-0058). Idempotent: a second attach with the same body finds every clone present and answers
// the same paths.

/** One Repo Slot to attach. `url` is the Binding's own spelling, which the attach clones over the
 * Sandbox's network (ADR-0051); `ref` is the base that `default/` stays on and a new branch starts
 * from, omitted for the Repo's default branch. */
export type AttachSlot = {
  slot: string;
  url: string;
  ref?: string;
  /** `"full"`: the clone takes every blob, not only those up to 1 MiB (ADR-0051). */
  clone?: "full";
};

/** What `POST /attach` accepts: the slots in declaration order. The Workspace only clones, so the
 * request names no branch and no commit (ADR-0075). */
export type AttachRequest = { slots: AttachSlot[] };

/** What `POST /attach` answers (200): the folder of each slot, and the base that each slot's
 * `default/` holds. `stale` names each slot whose clone the Instance's cache served without a
 * remote fetch that passed, with ADR-0053's warning (git's error and the time of the cache's last
 * fetch): the attach goes on, on the objects the cache holds (ADR-0051). Absent when none is. */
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
 * Orchestrator sends the same body again, and that request waits on the same attach (ADR-0063). */
export type AttachPending = { attaching: true };

// --- the sync (ADR-0067) ------------------------------------------------------------------------
// After a push whose published commit is not the Agent's own — signed copies of its commits, or
// one squashed commit, signed or not — the sync moves the Agent's branch to it, here, in the
// Harness container, with one `update-ref` (files, index, HEAD and stash do not change). The
// bundle of the published commits travels through the Orchestrator. Its gate is the mutual TLS of every Harness route (ADR-0058).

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

// --- the exec (a `worktree()`, ADR-0067, ADR-0075) ----------------------------------------------
// The cut runs in the Sandbox of its Workspace: it is a step of the Harness, whose git commands the
// guest agent runs, as the Agent's user, never through a shell. The Orchestrator names each exec by
// its Effect's id, so one id runs once whoever asks again.
// Its gate is the mutual TLS of every Harness route (ADR-0058).

/** What `POST /exec/:id` accepts. `argv` is never shell text: each entry is one argument. `cwd` is
 * absolute, or absent for the Harness's own (`/work`). `tail`: how many characters of the end of
 * the stream the output keeps. */
export type ExecRequest = {
  argv: string[];
  cwd?: string;
  root?: true;
  timeoutMs: number;
  tail: number;
  /** One of jr2's own steps (ADR-0075, ADR-0076): set by the Orchestrator for a `worktree()` alone,
   * never from an Effect's input. The Harness runs the step itself. */
  step?: "cut";
};

/** How an exec ended: it exited (a command not found is exit 127), its timeout killed its process
 * group, or a signal ended it. Every one is output; none is a fault. */
export type ExecOutcome =
  | { outcome: "exited"; code: number; tail: string }
  | { outcome: "timeout"; tail: string }
  | { outcome: "killed"; signal: string; tail: string };

/** What `GET /exec/:id` answers: the stream from `offset` (stdout and stderr, in arrival order) up
 * to `next`, and the output once settled. `dropped`: characters before `offset` the Harness no
 * longer keeps. A read with no `offset` starts at the end — a re-attach reads what comes next.
 * `stream` has at most `MAX_EXEC_KEPT_CHARACTERS`, or the `tail` of the exec when that is more. */
export type ExecRead = {
  state: "running" | "settled";
  stream: string;
  next: number;
  dropped?: number;
  output?: ExecOutcome;
};

/** The characters of the stream of an exec that the Harness keeps for a reader behind it. Past it, the oldest go. */
export const MAX_EXEC_KEPT_CHARACTERS = 1 << 20;

// --- the calls of an exec (ADR-0067, ADR-0090) --------------------------------------------------
// The program of a `command` in the Sandbox, and each program and each file call of a Script with no `pin`.
// A `worktree()` has the exec above, because its cut is a step and no program.
//
//   POST   /exec/<id>/calls/<n>         ExecCall as a head, and bytes: 201, or 200 when the Harness holds <n>
//                                       already: a second POST starts nothing
//   GET    /exec/<id>/calls/<n>         ExecCallState as a head, and bytes: a long poll. 404: this Harness
//                                       does not know the call, because it started again
//   GET    /exec/<id>/calls/<n>/stream  ExecStream, by `offset`: what a running program writes, for the feed. With
//                                       no `offset` it starts at the end, for a reader that attaches again
//   POST   /exec/<id>/calls/<n>/kill    kill the process group of the program. Its answer, `killed`, stays
//   DELETE /exec/<id>/calls/<n>         forget the call; a program that still runs is killed first
//   DELETE /exec/<id>/calls             the Effect ended: the same for each call of it
//
// <id> is the id of the Effect. <n> is 1 for a `command`; for a Script it is the number of the request on the
// wire of the function's pod. A kill and a DELETE leave a mark: a POST that comes after one starts nothing.
//
// A HEAD AND BYTES: 4 bytes, the length of the head as an unsigned big-endian number; the head, which is
// JSON; and raw bytes to the end. The bytes of a program's request are its stdin, and those of a write the
// content. The bytes of a program's answer are its stdout and then its stderr, and those of a read's answer
// the content.
//
// The heads are those of the Effector's routes for a pinned Script, field for field, so `$` has one meaning in
// a Sandbox and in a Command pod: `ScriptCallShape` and `ScriptCallStateShape` in the Orchestrator's
// `effector-wire.ts`. The one field more is `worktree`: the Effector knows the folder of its clone. The examples
// are in `testdata/exec-calls.json`.
//
// A program starts at most one time. A POST whose answer did not come can have started it, so the
// Orchestrator reads the call by its number and never sends the POST again, but for one that never left it.

/** The most bytes of a head. */
export const MAX_EXEC_HEAD_BYTES = 1 << 20;
/** The most of `maxOutput`, and the most bytes of a stdin and of the content of a write. */
export const MAX_EXEC_OUTPUT_BYTES = 16 << 20;
/** How many programs of one Effect run at one time. A POST above it gets 429, and nothing starts. So does a POST whose
 * output has no room beside the outputs that the Harness holds. */
export const MAX_EXEC_PROGRAMS = 8;
/** The largest <n>. */
export const MAX_EXEC_CALLS = 10_000;
/** The most bytes of `worktree`, `cwd` and `path`. */
export const MAX_EXEC_PATH_BYTES = 4096;
/** The most characters of `stream` in one answer. The reader asks again from `next`. */
export const MAX_EXEC_STREAM_CHARACTERS = 128 << 10;

/** Where a call works. Absent: `/work`. */
type ExecCallPlace = {
  /** The Worktree, absolute, under `/work`. It must be the root of a Worktree, or the call is `not-started`, and a file
   * call is `failed`. `cwd` and `path` are relative to it. */
  worktree?: string;
};

/** The head of `POST /exec/<id>/calls/<n>`. */
export type ExecCall = ExecCallPlace &
  (
    | {
        call: "program";
        /** Never shell text: each entry is one argument, and the first one is not empty. */
        argv: string[];
        /** Plain variables, over the env of the Sandbox. */
        env?: Record<string, string>;
        /** The folder where the program starts, relative to `worktree`, or absolute. */
        cwd?: string;
        /** True: the bytes are the stdin. Else the program has none, and there are no bytes. */
        stdin?: boolean;
        timeoutMs: number;
        /**
         * The bound of each of `stdout` and `stderr`, in bytes, 1 to 16 MiB. A longer one keeps its first half and its
         * last half of the bound, and `cut` is true. So the end of it is always there, and the Orchestrator makes the
         * `tail` of a `command` from it: no tail is on this wire.
         */
        maxOutput: number;
      }
    /** `path` is relative to `worktree`, or absolute. A longer file than `maxOutput` is `failed` with `ETOOLARGE`. */
    | { call: "read"; path: string; maxOutput: number }
    /** It replaces the file, and makes its missing folders. */
    | { call: "write"; path: string }
    | { call: "exists"; path: string }
  );

/** The count of the bytes of each stream after the head. `cut`: one of the two was longer than the bound. */
type ExecWritten = { stdout: number; stderr: number; cut: boolean };

/**
 * How a call ended. `not-started`: the program did not start (it is not found, or its folder is not there). The
 * reason is jr2's word, so it is apart from what a program wrote. The Orchestrator gives it to an author as `exited`
 * 127 with the reason in `stderr`. `failed`: a file call that could not be done, by the code of the guest agent.
 */
export type ExecAnswer =
  | ({ call: "program"; outcome: "exited"; code: number } & ExecWritten)
  | ({ call: "program"; outcome: "timeout" } & ExecWritten)
  | ({ call: "program"; outcome: "killed"; signal: string } & ExecWritten)
  | { call: "program"; outcome: "not-started"; reason: string }
  | { call: "read"; size: number }
  | { call: "write" }
  | { call: "exists"; exists: boolean }
  | { call: "failed"; error: string; reason: string };

/** The head of `GET /exec/<id>/calls/<n>`. `unknown`: the Harness cannot tell how the call ended, because the guest
 * agent's connection ended under it. */
export type ExecCallState =
  | { state: "running" }
  | { state: "settled"; answer: ExecAnswer }
  | { state: "unknown"; reason: string };

/** What `GET /exec/<id>/calls/<n>/stream` answers: stdout and stderr in the order of their arrival, from `offset` up
 * to `next`, in characters. `dropped`: characters after `offset` that the Harness no longer keeps. `ended`: the
 * program ended, and nothing comes after `next`. */
export type ExecStream = { stream: string; next: number; dropped?: number; ended: boolean };

// --- the Handoff's files (ADR-0080) -------------------------------------------------------------
// The Orchestrator asks the source Harness for the files of a Handoff (`POST /handoff`) when it
// runs the cut of a nested Workspace. The bundle step (`handoff-bundle.ts`) runs in the parent
// Agent's domain, and the answer is one stream of frames. Its gate is the mutual TLS of every
// Harness route (ADR-0058).

/** What `POST /handoff` accepts: the Worktree and the head of the ledger row (ADR-0080). The
 * Worktree names the clone (`<root>/<slot>/default`); the head is a full commit id. */
export type HandoffRequest = { path: string; head: string };

/**
 * One frame of a `POST /handoff` answer: one JSON object on one line. A part's header names its
 * size, and its bytes follow as `data` frames, which together hold exactly that size. A terminal
 * frame ends the stream, and nothing comes after it. It can come between any two frames.
 *
 * - `{ bundle }`: the git bundle, of `bundle` bytes. It is the first part, and it comes once.
 * - `{ lfs, size }`: one Git LFS object of the parent clone, by its oid (sha256, in hex), that a
 *   blob of the bundled range points to, of at least one byte, at most `HANDOFF_MAX_OBJECTS` of
 *   them. jr2 has not checked its bytes: the child does.
 * - `{ data }`: the next `data` bytes of the part, which follow the line.
 * - `{ end: true }`: each part came. Terminal.
 * - `{ nothing: true }`: the range is empty, so no part comes. Terminal, and the first frame.
 * - `{ refused }`: the parent's files or clone stop the step (the commit is not there, the deadline,
 *   the bound, a stream out of its form). Terminal, also in a part: each part before it is void.
 * - `{ unknown }`: the source Harness could not run the step. Terminal.
 */
export type HandoffFrame =
  | { bundle: number }
  | { lfs: string; size: number }
  | { data: number }
  | { end: true }
  | { nothing: true }
  | { refused: string }
  | { unknown: string };

/**
 * One frame of a `PUT /handoffs/<id>` body: the files of one Handoff, which the Orchestrator carries
 * to the child's Harness for the cut whose Effect id is `<id>` (ADR-0080). The same form as a
 * `POST /handoff` answer, with only the parts and their end: `{ bundle }`, then `{ lfs, size }` for
 * each Git LFS object, each part's bytes in `{ data }` frames, then `{ end: true }`. The
 * Orchestrator writes each frame itself, from a source stream that it checked. A body that ends
 * before `end` is a carry that the Orchestrator ended: the child keeps nothing of it, because the
 * Harness removes what the land process wrote when that process has exited. A second body
 * for one id replaces the files of the first, because the Orchestrator carries the files again
 * before each send of the cut's start.
 */
export type HandoffLandFrame = Extract<
  HandoffFrame,
  { bundle: number } | { lfs: string } | { data: number } | { end: true }
>;

/** What `PUT /handoffs/<id>` answers, with 200, when the child's Harness holds the files for the
 * cut. Any other answer is a fault of the carry, and the cut is `unknown` (ADR-0080). */
export type HandoffLanded = { landed: true };

/** What `PUT /handoffs/<id>` answers, with 409, when the child's Harness holds the exec of `<id>`
 * already (it started there, or a kill came first): nothing lands, because no later settle of the
 * id would remove the files. The Orchestrator then sends the start, which runs nothing, and reads
 * the exec (ADR-0080). */
export type HandoffStarted = { started: true };

/** The content type of a `POST /handoff` answer ({@link HandoffFrame}s and their bytes), and of a
 * `PUT /handoffs/<id>` body ({@link HandoffLandFrame}s). */
export const HANDOFF_CONTENT_TYPE = "application/x-jr2-handoff";

/** The bound on the bundle and its Git LFS objects together, in bytes (ADR-0080). Past it, the
 * source Harness ends the stream `refused`. */
export const HANDOFF_MAX_BYTES = 1024 ** 3;

/** The bound on the number of Git LFS objects that go with one bundle (ADR-0080). Each has at least
 * one byte. Past it, the source Harness ends the stream `refused`, and the Orchestrator ends the
 * carry `refused`: what each of them holds for a carry (one oid for each object) has a bound that
 * the parent's files cannot move. */
export const HANDOFF_MAX_OBJECTS = 100_000;

/** The bundle step's deadline: the step's own time, from its start to its last byte (ADR-0080). The
 * clock stops while the source Harness holds the step paused for a reader that is behind. At the
 * deadline, the source Harness kills the step's process group and ends the stream `refused`. The
 * Orchestrator ends a carry only after a longer time with no byte from the source, so a step that
 * the parent's files hold ends `refused` first. */
export const HANDOFF_DEADLINE_MS = 300_000;

/**
 * How long the Orchestrator's carry waits with no byte from the source before it ends the carry
 * `unknown`: longer than the bundle step's deadline, so a step that the parent's files hold ends
 * `refused` first. The deadline counts only the step's own time, and a step that the carry holds
 * paused (a slow child) sends nothing, so this wait also ends a carry that stays stalled, which
 * cancels the source's stream and kills its step.
 */
export const HANDOFF_IDLE_MS = HANDOFF_DEADLINE_MS + 60_000;

/** The slowest carry that jr2 takes: 1 MiB/s, so the bound's 1 GiB takes about 17 minutes. */
const MIN_BYTES_PER_MS = 1024 ** 2 / 1000;

/**
 * The longest time that the Orchestrator gives one carry of a Handoff's files, from its first ask of
 * the source to the child's answer, tries again included: the bound at the slowest rate, and one
 * idle wait. The idle wait alone does not end a carry that a child (or a source) keeps alive with a
 * byte now and then, and the cut's `timeout` starts only with the cut's exec, after the carry. Past
 * it, the carry is `unknown`, and the source's step and the child's request end. The child's Harness
 * gives a `PUT /handoffs/<id>` a longer time of its own (ADR-0080).
 */
export const HANDOFF_CARRY_MS = Math.ceil(HANDOFF_MAX_BYTES / MIN_BYTES_PER_MS) + HANDOFF_IDLE_MS;

// ---- What a dial of the two sides cost (ADR-0042) -----------------------------------------------

/**
 * The family of the line that each side writes when a dial that is first to reach the other side had
 * to be tried again: the Orchestrator's admission and attach, and the Harness's read of the Menu. The
 * `@kind` tier reads the lines against its routability budget, so the family is a CONTRACT:
 * `e2e/steps/kind.steps.ts` restates it. A rename here breaks no build; it silently turns the budget
 * into a check that passes because it matches nothing.
 */
export const ROUTABILITY_MARKER = "jr2.routability";
