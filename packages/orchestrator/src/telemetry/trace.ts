// The spans of a run (ADR-0087): their ids, their shape and the table `SPANS`.
//
// A run is one trace. Its trace id and the id of each of its spans come from the run id alone, so a
// span has the same id before and after a restart, and a child names its parent with no saved id.
// `SPANS` is the only source of each span's name, parent, times, attributes, events, links and
// status rule. The span builder (trace-tap.ts), the exporter and the generated Reference page read
// it, and a test checks each span that the builder makes against it (`checkSpan`).
//
// What a span can hold: its NAME holds only a label value of a metric or a fixed word. An ATTRIBUTE
// holds an id that jr2 made, a name of the Machine, an outcome word or Usage, at most 256 characters.
// Never the text of a conversation, a tool's arguments, a Steering message, an event's payload or a
// Caller's name. This module does nothing when it is imported.

import type { EFFECT_OUTCOMES } from "./metrics.ts";
import type { EndedStatus } from "../runs/run-list.ts";
import type { TapEventType, TurnKeys, TurnNames } from "../turns/tap.ts";
import { notZero, sha256Hex } from "../turns/trace-id.ts";
import { CLAUDE_CODE_TOOL_NAMES } from "../turns/guest-harness.ts";

// --- Bounds -------------------------------------------------------------------------------------------

/** The most characters (code points) of a text attribute and of a span's name. */
export const MAX_ATTRIBUTE_CHARS = 256;
/** The most events that a span keeps. The span counts the others in `droppedEvents`. */
export const MAX_SPAN_EVENTS = 128;
/** The most spans of programs of one Script, or of calls of one Query. The span of the Effect counts each one. */
export const MAX_PART_SPANS = 128;

/** `text`, cut to at most `max` code points. */
export function boundText(text: string, max: number = MAX_ATTRIBUTE_CHARS): string {
  if (text.length <= max) return text;
  const points = Array.from(text);
  return points.length <= max ? text : points.slice(0, max).join("");
}

// --- Ids ----------------------------------------------------------------------------------------------

/**
 * The id of a span of a run: 16 lowercase hex characters, the first 8 bytes of the SHA-256 of
 * `<run id> <kind> <key>`. Never all zeros. The key of each kind is in its row of {@link SPANS}
 * (`key`); {@link spanKey} joins a key of more than one part.
 *
 * @example spanIdOf(runId, "effect", effectId); spanIdOf(runId, "run")
 */
export function spanIdOf(runId: string, kind: SpanKind, key: string = ""): string {
  return notZero(sha256Hex(`${runId} ${kind} ${key}`).slice(0, 16));
}

/** The key of a span from its parts, joined by a space. An absent part is empty.
 *
 * @example spanKey(gateId, openedAt) === "approve 1765792800000" */
export function spanKey(...parts: ReadonlyArray<string | number | undefined>): string {
  return parts.map((p) => (p === undefined ? "" : String(p))).join(" ");
}

/** The key of a Turn's span: its Turn ID, else the Instance ID of its invocation and its start. */
export function turnKeyOf(turn: TurnKeys & { startedAt: number }): string {
  return turn.turnId ?? spanKey(turn.key, turn.startedAt);
}

// --- Tool calls (kept entries) ----------------------------------------------------------------------------

/** The kinds of a kept entry that are not a call: what jr2's engine, a guest harness and the
 * Orchestrator print that is not a tool call or a pick. A kind that ends in ` answer` or ` error`
 * (a pick's answer) is not a call either. A new label of the printer that is not a call goes here. */
export const NOT_CALL_KINDS: readonly string[] = [
  "prompt",
  "text",
  "thinking",
  "compacted",
  "thinking level",
  "guest harness",
  "line",
  "cut",
];

/** The kind of a kept entry that is a Compaction (jr2's engine only). */
export const COMPACTED_KIND = "compacted";

/** The tool part of an MCP call `<server>/<tool>` that names a span. */
const MCP_TOOL = /^[A-Za-z0-9_.-]{1,64}$/;

/** The words of a span's name that stand for a name that is not known. */
const OTHER = "other";
const CHART = "chart";

/**
 * What span a kept entry of kind `kind` makes, for a Turn that can call `names`: a `tool` span for a
 * Working tool or a known MCP server's tool, a `pick` span for an event of its Menu (`chart` for an
 * Agent whose label is `chart`), `tool other` for each other call, and nothing for an entry that is
 * not a call. `name` is the word after `tool ` or `pick ` and the value of `jr2.tool.name`.
 *
 * @example callOf("bash", names, "coder") → { span: "tool", name: "bash" }
 */
export function callOf(
  kind: string,
  names: TurnNames,
  agent: string,
): { span: "tool" | "pick"; name: string } | undefined {
  if (NOT_CALL_KINDS.includes(kind) || answerOf(kind) !== undefined) return undefined;
  if (names.menu.includes(kind)) return { span: "pick", name: agent === CHART ? CHART : boundText(kind) };
  if (names.working.includes(kind)) return { span: "tool", name: boundText(kind) };
  const slash = kind.indexOf("/");
  if (slash > 0 && names.mcp.includes(kind.slice(0, slash)) && MCP_TOOL.test(kind.slice(slash + 1))) {
    return { span: "tool", name: boundText(kind) };
  }
  return { span: "tool", name: OTHER };
}

/** The pick whose answer a kept entry of kind `kind` is (`<pick> answer` or `<pick> error`), else
 * undefined. A pick's span ends at its answer. */
export function answerOf(kind: string): string | undefined {
  const m = /^(.+) (?:answer|error)$/.exec(kind);
  return m ? m[1] : undefined;
}

/** A model specifier `<provider>/<id>` in its two parts, for `gen_ai.provider.name` and
 * `gen_ai.request.model`. A specifier with no `/` has no provider. */
export function modelParts(model: string): { provider?: string; model: string } {
  const slash = model.indexOf("/");
  return slash < 0 ? { model } : { provider: model.slice(0, slash), model: model.slice(slash + 1) };
}

// --- Status --------------------------------------------------------------------------------------------

/** The run statuses whose root span has the status ERROR. */
export const RUN_ERROR_STATUSES = ["failed", "error", "lost", "drifted"] as const satisfies readonly EndedStatus[];
/** The cause of a Turn whose span has the status ERROR. */
export const TURN_ERROR_CAUSE = "fault";
/** The outcomes of an Effect whose span has the status ERROR. `aborted` is not one: the Machine left
 * the Effect's state. */
export const EFFECT_ERROR_OUTCOMES = [
  "invalid",
  "timeout",
  "killed",
  "refused",
  "rejected",
  "diverged",
  "unreachable",
  "input-required",
  "threw",
  "unknown",
] as const satisfies ReadonlyArray<(typeof EFFECT_OUTCOMES)[number]>;

/** The OTLP span kind of every span: INTERNAL. */
export const OTLP_SPAN_KIND_INTERNAL = 1;
/** The OTLP status code of a span that has `error.type`: ERROR. Another span's status is unset. */
export const OTLP_STATUS_ERROR = 2;

// --- The span ------------------------------------------------------------------------------------------

/** The kinds of span, one for each row of {@link SPANS}. */
export type SpanKind =
  | "run"
  | "turn"
  | "tool"
  | "pick"
  | "incident"
  | "gate"
  | "effect"
  | "workspace-start"
  | "placing"
  | "function-wait"
  | "program"
  | "call";

/** The type of an attribute's value. */
export type SpanValueType = "string" | "int" | "double" | "boolean";

/** An attribute's value with its type. An `int` is a safe integer; a number is finite. */
export type SpanValue =
  | { readonly type: "string"; readonly value: string }
  | { readonly type: "int"; readonly value: number }
  | { readonly type: "double"; readonly value: number }
  | { readonly type: "boolean"; readonly value: boolean };

/** The attributes of a span or of a span event, by name. */
export type SpanAttributes = Readonly<Record<string, SpanValue>>;

/** An event of a span: its name (a row of the span's `events`), its time, its attributes. */
export type SpanEvent = { readonly name: string; readonly at: number; readonly attributes: SpanAttributes };

/** A link to a span of another trace. */
export type SpanLink = { readonly traceId: string; readonly spanId: string };

/**
 * One span as the builder makes it and the exporter encodes it. `kind` is its row of
 * {@link SPANS} (its OTLP span kind is always INTERNAL). Times are milliseconds since the epoch.
 * The status is ERROR exactly when `attributes` has `error.type`, and the status has no message.
 * `droppedEvents`: the events past {@link MAX_SPAN_EVENTS} that the span did not keep.
 */
export type Span = {
  readonly kind: SpanKind;
  readonly traceId: string;
  readonly spanId: string;
  /** Absent on a run's root span only. */
  readonly parentSpanId?: string;
  readonly name: string;
  readonly start: number;
  readonly end: number;
  readonly attributes: SpanAttributes;
  readonly events: readonly SpanEvent[];
  readonly droppedEvents: number;
  readonly links: readonly SpanLink[];
};

/** The attribute whose presence makes a span's status ERROR: a fixed word of the span's row. */
const ERROR_TYPE = "error.type";

/** Whether a span's status is ERROR. */
export const isErrorSpan = (span: Pick<Span, "attributes">): boolean => span.attributes[ERROR_TYPE] !== undefined;

// --- The table -----------------------------------------------------------------------------------------

/** One attribute of a span or of a span event. */
export type SpanAttrDef = {
  /** `jr2.*`, `gen_ai.*` or `error.type`. */
  readonly name: string;
  readonly type: SpanValueType;
  /** What the value is, in one or two sentences. */
  readonly help: string;
  /** When the attribute is present: `always`, or the words of the condition. */
  readonly when: string;
};

/** One event of a span. */
export type SpanEventDef = {
  readonly name: string;
  readonly help: string;
  readonly attributes: readonly SpanAttrDef[];
  /** The tap members that make the event. */
  readonly from: readonly TapEventType[];
};

/** One span of a run. */
export type SpanDef = {
  readonly kind: SpanKind;
  /** The name's form: a fixed word, then the label value or word in `<…>`, when it has one. */
  readonly name: string;
  /** What the span shows, in one sentence. */
  readonly help: string;
  /** The span's parent, in words; absent on the root. */
  readonly parent?: string;
  readonly start: string;
  readonly end: string;
  /** The key of the span's id (`spanIdOf`), in words. */
  readonly key: string;
  readonly attributes: readonly SpanAttrDef[];
  readonly events: readonly SpanEventDef[];
  /** The links of the span, in words; absent when it has none. */
  readonly links?: string;
  /** When the status is ERROR, in words. */
  readonly status: string;
  /** Other facts that a reader of the span needs. */
  readonly notes?: readonly string[];
  /** The tap members that the builder makes the span from. */
  readonly from: readonly TapEventType[];
};

const attr = (name: string, type: SpanValueType, help: string, when: string = "always"): SpanAttrDef => ({
  name,
  type,
  help,
  when,
});

const errorType = (help: string): SpanAttrDef => attr(ERROR_TYPE, "string", help, "when the status is ERROR");

const AGENT_NAME = attr(
  "jr2.agent.name",
  "string",
  "The Agent's label: its name in its Machine, `chart` for an Agent that a Chart made, or `other`.",
);
const EFFECT_ID = attr("jr2.effect.id", "string", "The Effect's id.");
const WORKSPACE_NAME = attr("jr2.workspace.name", "string", "The Workspace's name.");

/** The Usage attributes of a run's span and a Turn's span. */
const usageAttrs = (of: string, when: string): SpanAttrDef[] => [
  attr(
    "jr2.usage.input_tokens",
    "int",
    `The input tokens of ${of}, with no tokens read from or written to the cache.`,
    when,
  ),
  attr("jr2.usage.output_tokens", "int", `The output tokens of ${of}.`, when),
  attr("jr2.usage.cache_read_tokens", "int", `The input tokens of ${of} that the provider read from its cache.`, when),
  attr("jr2.usage.cache_write_tokens", "int", `The input tokens of ${of} that the provider wrote to its cache.`, when),
  attr(
    "jr2.usage.cost_usd",
    "double",
    `The cost of ${of} in US dollars, from the model's rates (0 with no rates).`,
    when,
  ),
];

const TOOL_NAME = attr(
  "jr2.tool.name",
  "string",
  "The word after `tool ` or `pick ` in the span's name: the name of a Working tool, `<server>/<tool>` for a tool of a known MCP server, a Menu event's name, `chart`, or `other`.",
);

/** Every span of a run. */
export const SPANS: readonly SpanDef[] = [
  {
    kind: "run",
    name: "run <workflow>",
    help: "A run, from its start to its end. It is the root span of the run's trace and has the Usage of the run's record.",
    start: "The run's start, as its record keeps it.",
    end: "The run's end. The span goes when no read of Usage is open on the run's record, at most 30 s after the end.",
    key: "None: a run has one root span.",
    attributes: [
      attr("jr2.run.id", "string", "The run id."),
      attr(
        "jr2.workflow",
        "string",
        "The `workflow` label of the run: the Workflow's name, or the name of its Chart wrapper.",
      ),
      attr(
        "jr2.run.status",
        "string",
        "The status word of the run's end: `done`, `failed`, `error`, `cancelled`, `lost` or `drifted`.",
      ),
      attr(
        "jr2.run.starter",
        "string",
        "What started the run: `caller`, `run` or `jr2`.",
        "when the run's record says",
      ),
      attr(
        "jr2.starter.run",
        "string",
        "The run id of the run that dispatched this run.",
        "when a `dispatch` Effect started the run",
      ),
      attr(
        "jr2.dispatch.key",
        "string",
        "The id of the Pool's item that started the run, as the author's `itemId` gives it from the item, at most 256 characters.",
        "when a Pool of runs started the run",
      ),
      ...usageAttrs("the run", "when the run's record has Usage"),
      attr(
        "jr2.usage.complete",
        "boolean",
        "False when the run's record counts a Submission whose Usage is not known, when the span went while a read of Usage was still open, or when a restore ended the run `lost` or `drifted` and its record has no Usage view (this process did not see the run).",
      ),
      attr(
        "jr2.run.incidents",
        "int",
        "The count of the run's Incidents. Above 0, the run had a fault, also when it ended `done`: a Machine can recover from a fault.",
        "when the run's record could be read",
      ),
      errorType("The run's status word."),
    ],
    events: [
      {
        name: "state",
        help: "The Machine's state changed. Each event keeps the new state only.",
        attributes: [
          attr(
            "jr2.state",
            "string",
            "The new leaf states of the Machine and of its child Machines, as paths joined by `, `, at most 256 characters. The state names of a Chart are the names that its planner wrote.",
          ),
        ],
        from: ["state-changed"],
      },
    ],
    links:
      "A run that a `dispatch` Effect started links to the span of that Effect in the starter's trace. A foreign dispatch gives the same link, from the starter's run id. The link of a worker of a standing Pool names a trace with no span, because a standing run sends no span; `jr2.starter.run` finds the workers of one standing run.",
    status: "ERROR when the run ended `failed`, `error`, `lost` or `drifted`.",
    notes: [
      "A standing run sends no span: no root, no Gate, no Effect and no event.",
      "The root span keeps its events in memory while the run is live. An Orchestrator restart loses them, and a span that waits for Usage when the process stops is lost.",
    ],
    from: ["run-ended", "run-usage", "state-changed", "incident"],
  },
  {
    kind: "turn",
    name: "turn <agent>",
    help: "One Turn of an Agent, from its start to its end, with the Usage of its Submissions.",
    parent: "The run's root span.",
    start: "The Turn's start. A Turn that a restart attached again keeps its saved start.",
    end: "The Turn's end. The span goes when no read of the Usage of its Submissions is open and 5 s have passed, at most 30 s after the end.",
    key: "The Turn ID; with none, the Instance ID of the Agent's invocation and the Turn's start.",
    attributes: [
      AGENT_NAME,
      attr(
        "jr2.instance_id",
        "string",
        "The Instance ID of the Turn's conversation at its end (after a reroll, the new one). For a Turn whose start was not heard, the Instance ID of its invocation.",
      ),
      attr("jr2.turn.id", "string", "The Turn ID.", "when the Agent's invocation has one"),
      attr(
        "jr2.model",
        "string",
        "The Agent's model specifier, `<provider>/<id>`.",
        "when the Agent has a model and the Turn's start was heard",
      ),
      attr("jr2.turn.cause", "string", "How the Turn ended: `pick`, `aborted` or `fault`."),
      ...usageAttrs("the Turn's Submissions", "when a Submission of the Turn was counted"),
      attr(
        "jr2.usage.complete",
        "boolean",
        "False when a Submission's Usage is not known, when the span went while a read was still open, when a restart attached the Turn again (its Usage before the restart is on the run's record only), or when the Turn was open before spans were sent (its start was not heard).",
      ),
      attr("gen_ai.operation.name", "string", "`invoke_agent`."),
      attr("gen_ai.agent.name", "string", "The same value as `jr2.agent.name`."),
      attr(
        "gen_ai.provider.name",
        "string",
        "The part of the model specifier before its first `/`.",
        "when the Agent has a model and the Turn's start was heard",
      ),
      attr(
        "gen_ai.request.model",
        "string",
        "The part of the model specifier after its first `/`.",
        "when the Agent has a model and the Turn's start was heard",
      ),
      attr("gen_ai.conversation.id", "string", "The same value as `jr2.instance_id`."),
      attr(
        "gen_ai.usage.input_tokens",
        "int",
        "All input tokens of the Turn's Submissions: input, cache read and cache write.",
        "when a Submission of the Turn was counted",
      ),
      attr(
        "gen_ai.usage.output_tokens",
        "int",
        "The same value as `jr2.usage.output_tokens`.",
        "when a Submission of the Turn was counted",
      ),
      attr(
        "gen_ai.usage.cache_read.input_tokens",
        "int",
        "The same value as `jr2.usage.cache_read_tokens`.",
        "when a Submission of the Turn was counted",
      ),
      attr(
        "gen_ai.usage.cache_creation.input_tokens",
        "int",
        "The same value as `jr2.usage.cache_write_tokens`.",
        "when a Submission of the Turn was counted",
      ),
      errorType("`fault`."),
    ],
    events: [
      {
        name: "nudge",
        help: "jr2 prompted the open Turn again, because it sent no pick.",
        attributes: [],
        from: ["turn-nudged"],
      },
      { name: "wake", help: "The Turn's picks are allowed again.", attributes: [], from: ["turn-woken"] },
      {
        name: "reroll",
        help: "The Runaway Turn got its reroll, on a new conversation.",
        attributes: [attr("jr2.instance_id", "string", "The Instance ID of the new conversation.")],
        from: ["turn-rerolled"],
      },
      {
        name: "notice",
        help: "The Turn took a Notice. A Steering message is never an event.",
        attributes: [
          attr(
            "jr2.notice.kind",
            "string",
            "The Notice's kind: `memory-limit`, `sandbox-restart`, `conversation-new` or `pick-answer`.",
          ),
        ],
        from: ["turn-notice"],
      },
      {
        name: "compaction",
        help: "jr2's engine compacted the Turn's context. A guest harness prints no Compaction, so its Turns have no such event.",
        attributes: [],
        from: ["kept-entries"],
      },
    ],
    status: "ERROR when the Turn ended with the cause `fault`.",
    notes: [
      "The `gen_ai.*` attributes follow OpenTelemetry's GenAI conventions, which are in development and can change. The `jr2.*` attributes are the names that jr2 keeps.",
    ],
    from: [
      "turn-started",
      "turn-ended",
      "turn-usage",
      "turn-nudged",
      "turn-woken",
      "turn-rerolled",
      "turn-notice",
      "kept-entries",
    ],
  },
  {
    kind: "tool",
    name: "tool <name>",
    help: "A tool call of a Turn: a Working tool, a tool of an MCP server, or another call, from the conversation that the Orchestrator keeps.",
    parent: "The Turn's span.",
    start: "The time of the call's kept entry: when the model's answer asked for the call, not when the call ran.",
    end: "The time of the first later kept entry of the same conversation that is not of the call's own answer, else the Turn's end. Entries that the Harness printed at most 50 ms after one another are of one answer, so the calls of one answer end together: at the answer of a pick of that answer, or at the model's next answer. The span holds the run of the answer's calls and, most times, the time of the model's next answer.",
    key: "The id of the call's kept entry.",
    attributes: [TOOL_NAME],
    events: [],
    status: "Never ERROR: the kept conversation does not say how a call ended.",
    notes: [
      "The times of a kept entry are the Harness's clock; the Turn's times are the Orchestrator's. Both times of a call are put inside the Turn's start and end.",
      "A call has no span when its entry comes more than 60 s after its Turn's end. A Turn that was open when the endpoint was set has no tool spans, no pick spans and no `compaction` events.",
      "An entry whose time is before the start of each held Turn of its conversation goes to the first of them when it is at most 5 s before that start (the two clocks can differ), else it makes no span. When an entry's time is between two Turns of one conversation, it goes to the earlier Turn.",
      "The span has no `gen_ai.*` attribute, because its time is not the tool's run time. jr2 does not know when a tool call ran.",
      `The Working tools of a guest harness are one fixed list of the tools of the pinned \`claude\`: ${CLAUDE_CODE_TOOL_NAMES.map((n) => `\`${n}\``).join(", ")}. A call of another tool of Claude Code gives \`tool other\`.`,
    ],
    from: ["kept-entries", "turn-started", "turn-ended"],
  },
  {
    kind: "pick",
    name: "pick <event>",
    help: "A pick of a Turn from its Menu, from the model's answer that asked for it to its answer. A pick is not a tool.",
    parent: "The Turn's span.",
    start: "The time of the pick's kept entry.",
    end: "The time of the kept entry of the pick's answer (`<pick> answer` or `<pick> error`), else the next later kept entry of the conversation, else the Turn's end.",
    key: "The id of the pick's kept entry.",
    attributes: [TOOL_NAME],
    events: [],
    status: "Never ERROR.",
    notes: ["An Agent that a Chart made has `pick chart` for each pick."],
    from: ["kept-entries", "turn-started", "turn-ended"],
  },
  {
    kind: "incident",
    name: "incident <kind>",
    help: "An Incident of the run: a span with no length, at the Incident's time.",
    parent:
      "The Turn of the Incident's Agent and Workspace whose time holds the Incident's time, else the newest Turn of that Agent and Workspace, else the run's root span. When the Incident or a Turn has no Workspace (a Turn on the Instance Harness), that Turn matches on the Agent's label alone.",
    start: "The Incident's time.",
    end: "The Incident's time.",
    key: "The Incident's kind, its time and its Workspace.",
    attributes: [
      attr("jr2.incident.kind", "string", "The Incident's kind."),
      { ...AGENT_NAME, when: "when the Incident names an Agent that opened a Turn in this process" },
      { ...WORKSPACE_NAME, when: "when the Incident names a Workspace" },
      errorType("The Incident's kind."),
    ],
    events: [],
    status: "Always ERROR.",
    notes: [
      "An Incident is a span, not an event of its Turn: a final read can find an Incident after its Turn and its run ended, and a span that went cannot change.",
    ],
    from: ["incident", "turn-started", "turn-ended"],
  },
  {
    kind: "gate",
    name: "gate <gate>",
    help: "A Gate, from when it opened to when it closed.",
    parent: "The run's root span.",
    start: "When the Gate opened. A Gate that a restore opened again keeps its saved time.",
    end: "When the Gate closed.",
    key: "The Gate's id and the time it opened. The id is never sent.",
    attributes: [
      attr("jr2.gate.name", "string", "The `gate` label: the Gate's name in its Machine, `chart` or `other`."),
      attr(
        "jr2.gate.answer",
        "string",
        "The type of the first event that a Caller gave the Gate.",
        "when a Caller answered the Gate first and the Gate's label is not `chart` or `other`",
      ),
      attr(
        "jr2.gate.via",
        "string",
        "How the Caller that answered first proved who it is: `token`, `jwt` or `hook`. Never the Caller's name.",
        "when a Caller answered the Gate first",
      ),
    ],
    events: [],
    status: "Never ERROR.",
    notes: [
      "A Gate that its look or the Machine closed has no `jr2.gate.answer` and no `jr2.gate.via`.",
      "A Gate that hears only Hooks has no span.",
    ],
    from: ["gate-closed"],
  },
  {
    kind: "effect",
    name: "effect <kind>",
    help: "An Effect, from its first intent to its settle or its abort.",
    parent: "The run's root span.",
    start:
      "The time of the Effect's first intent row. An Effect that ended with no intent row has a span with no length.",
    end: "When the Effect settled or its state exited.",
    key: "The Effect's id.",
    attributes: [
      attr("jr2.effect.kind", "string", "The Effect's kind."),
      attr("jr2.effect.slot", "string", "The Effect's slot in its Machine."),
      attr(
        "jr2.effect.outcome",
        "string",
        "The `outcome` word of the Effect's output, or `aborted` when its state exited while it ran.",
      ),
      attr("jr2.effect.id", "string", "The Effect's id: the key that a run it dispatched names as its starter."),
      attr(
        "jr2.script.programs",
        "int",
        "How many programs the Script started, in all its runs. One that the restart of the Orchestrator lost is not in it.",
        "when the Effect is a Script",
      ),
      attr(
        "jr2.query.calls",
        "int",
        "How many calls the Query made, in all its runs. A call that `retry()` sent again counts. After a restart of the Orchestrator, some calls that were made before it can be absent from it.",
        "when the Effect is a Query",
      ),
      errorType("The Effect's outcome word."),
    ],
    events: [],
    status:
      "ERROR when the outcome is `invalid`, `timeout`, `killed`, `refused`, `rejected`, `diverged`, `unreachable`, `input-required`, `threw` or `unknown`. An aborted Effect is not an error.",
    from: ["effect-ended"],
  },
  {
    kind: "workspace-start",
    name: "workspace start",
    help: "The start of a Workspace, from the start of its placement to the start of its body, a failure or an abort.",
    parent: "The run's root span.",
    start: "The start of the Workspace's placement, saved with the Workspace.",
    end: "The start of the Workspace's body, or its failure or abort.",
    key: "The Workspace's name and the start of its placement.",
    attributes: [
      WORKSPACE_NAME,
      attr("jr2.workspace.outcome", "string", "How the start ended: `ready`, `failed` or `aborted`."),
      errorType("The outcome word."),
    ],
    events: [],
    status: "ERROR when the outcome is not `ready`.",
    notes: ["A Workspace that a run saved before its placement start was kept has no such span."],
    from: ["workspace-started"],
  },
  {
    kind: "placing",
    name: "placing",
    help: "Placing: the wait of the Workspace's Sandbox for capacity.",
    parent: "The span `workspace start` of the same Workspace.",
    start: "When the wait began, saved with the Workspace.",
    end: "When the Sandbox was placed, or its start failed or its state exited.",
    key: "The Workspace's name and the start of the wait.",
    attributes: [
      WORKSPACE_NAME,
      attr(
        "jr2.placing.on",
        "string",
        "What the Sandbox waited on: `node` (no node had room) or `quota` (a ResourceQuota refused its pod).",
      ),
      attr("jr2.placing.outcome", "string", "How the wait ended: `placed`, `failed` or `aborted`."),
    ],
    events: [],
    status: "Never ERROR: the span `workspace start` has the status.",
    from: ["workspace-placed"],
  },
  {
    kind: "function-wait",
    name: "function wait",
    help: "The wait of a Script or of a Query for its pod: for a bound of the Instance, for a place in the script pod of the Workspace, for the start of a pod, and for the code. The timeout of the function does not hold it.",
    parent: "The span `effect script` or `effect query` of the same Effect.",
    start: "The time of the Effect's intent.",
    end: "The first start of the function in a pod.",
    key: "The Effect's id.",
    attributes: [attr("jr2.effect.kind", "string", "`script` or `query`."), EFFECT_ID],
    events: [],
    status: "Never ERROR: the span of the Effect has the status.",
    notes: [
      "A function that never started has no such span. The wait for the pod of a later run of the function has none.",
    ],
    from: ["function-started"],
  },
  {
    kind: "program",
    name: "program",
    help: "A program that a Script started in the Sandbox or in its Command pod.",
    parent: "The span `effect script` of the Script.",
    start:
      "When the Script asked for the program. A wait for room in the Harness, for the Command pod or for room in the Effector is in the span. After a restart of the Orchestrator it is still that time.",
    end: "When jr2 had the end of the program, or ended it.",
    key: "The id of the run of the function and the number of the program in it.",
    attributes: [
      attr(
        "jr2.program.outcome",
        "string",
        "How the program ended: `exited`, `timeout`, `killed`, `not-started`, `unknown`, or `aborted` when jr2 ended it with its Script.",
      ),
      attr("jr2.program.code", "int", "The exit code.", "when the outcome is `exited`"),
      EFFECT_ID,
    ],
    events: [],
    status: "Never ERROR: a program that fails can be what the Script reads.",
    notes: [
      "The span never holds the arguments of the program, its output or its variables. The feed of the run has its line.",
      `One Script gives at most ${MAX_PART_SPANS} such spans. A later program is only in \`jr2.script.programs\` of the Effect's span.`,
      "A file call of `$` has no span.",
    ],
    from: ["program-ended"],
  },
  {
    kind: "call",
    name: "call <kind>",
    help: "A call of a Query, which the Instance Effector makes. The kind is `http` or `mcp`.",
    parent: "The span `effect query` of the Query.",
    start: "When the Query asked for the call. A wait for room in the Instance Effector is in the span.",
    end: "When jr2 had the answer, or when the function ended before it.",
    key: "The id of the run of the function, the number of the call in it, and the start of the span.",
    attributes: [
      attr("jr2.call.name", "string", "The name of the call in the `uses` of the Query."),
      attr(
        "jr2.call.outcome",
        "string",
        "How the call ended: `response`, `returned`, `input-required`, `refused`, `unreachable`, `unknown`, or `aborted` when the function ended before the answer.",
      ),
      attr("jr2.call.status", "int", "The HTTP status.", "when an `http` has the outcome `response`"),
      EFFECT_ID,
    ],
    events: [],
    status: "Never ERROR: a call that fails can be what the Query reads.",
    notes: [
      "The span never holds the url, the input, a header or a body.",
      `One Query gives at most ${MAX_PART_SPANS} such spans. A later call is only in \`jr2.query.calls\` of the Effect's span.`,
      "A call that jr2 refused before it made a request, because of its name or its input, has no span.",
    ],
    from: ["call-ended"],
  },
];

/** The row of each kind. */
export const SPAN_BY_KIND: Readonly<Record<SpanKind, SpanDef>> = Object.fromEntries(
  SPANS.map((def) => [def.kind, def]),
) as Record<SpanKind, SpanDef>;

/** The fixed word of a span's name, before its `<…>` part. */
const namePrefix = (def: SpanDef): string => def.name.replace(/ <[^>]+>$/, "");
const hasValue = (def: SpanDef): boolean => / <[^>]+>$/.test(def.name);

/** The name of a span of `kind`, with `value` (a label value or a word) bounded in place of its
 * `<…>` part. A kind with no `<…>` part takes no value.
 *
 * @example spanName("turn", "coder") === "turn coder" */
export function spanName(kind: SpanKind, value?: string): string {
  const def = SPAN_BY_KIND[kind];
  const prefix = namePrefix(def);
  return hasValue(def) ? `${prefix} ${boundText(value || OTHER, MAX_ATTRIBUTE_CHARS - prefix.length - 1)}` : prefix;
}

/**
 * The typed attributes of `values`, by the attribute definitions `defs` (a row's `attributes`, or
 * an event's): an absent value is left out, a name that `defs` does not have is left out, a text is
 * bounded, a number that is not finite is left out, and an `int` is rounded. Never throws.
 *
 * @example spanAttributes(SPAN_BY_KIND.effect.attributes, { "jr2.effect.kind": "command" })
 */
export function spanAttributes(
  defs: readonly SpanAttrDef[],
  values: Readonly<Record<string, string | number | boolean | undefined>>,
): SpanAttributes {
  const out: Record<string, SpanValue> = {};
  for (const [name, value] of Object.entries(values)) {
    const def = defs.find((d) => d.name === name);
    if (def === undefined || value === undefined) continue;
    const typed = typedValue(def.type, value);
    if (typed !== undefined) out[name] = typed;
  }
  return out;
}

function typedValue(type: SpanValueType, value: string | number | boolean): SpanValue | undefined {
  switch (type) {
    case "string":
      return { type, value: boundText(String(value)) };
    case "boolean":
      return typeof value === "boolean" ? { type, value } : undefined;
    case "int": {
      const n = Math.round(Number(value));
      return typeof value === "number" && Number.isSafeInteger(n) ? { type, value: n } : undefined;
    }
    case "double":
      return typeof value === "number" && Number.isFinite(value) ? { type, value } : undefined;
  }
}

const TRACE_ID = /^[0-9a-f]{32}$/;
const SPAN_ID = /^[0-9a-f]{16}$/;
const validId = (id: string | undefined, shape: RegExp): boolean =>
  id !== undefined && shape.test(id) && !/^0+$/.test(id);

function attributeProblems(where: string, defs: readonly SpanAttrDef[], attributes: SpanAttributes): string[] {
  const problems: string[] = [];
  for (const [name, value] of Object.entries(attributes)) {
    const def = defs.find((d) => d.name === name);
    if (def === undefined) {
      problems.push(`${where}: the attribute ${name} is not in the table`);
      continue;
    }
    if (value.type !== def.type) problems.push(`${where}: ${name} is ${value.type}, not ${def.type}`);
    if (value.type === "string" && Array.from(value.value).length > MAX_ATTRIBUTE_CHARS) {
      problems.push(`${where}: ${name} is longer than ${MAX_ATTRIBUTE_CHARS} characters`);
    }
    if ((value.type === "int" || value.type === "double") && !Number.isFinite(value.value)) {
      problems.push(`${where}: ${name} is not a finite number`);
    }
    if (value.type === "int" && !Number.isSafeInteger(value.value))
      problems.push(`${where}: ${name} is not an integer`);
  }
  for (const def of defs) {
    if (def.when === "always" && def.name !== ERROR_TYPE && attributes[def.name] === undefined) {
      problems.push(`${where}: the attribute ${def.name} is absent`);
    }
  }
  return problems;
}

/**
 * What is wrong with a span that the builder made, by its row of {@link SPANS}: an attribute or an
 * event that the row does not have, a value of the wrong type or past its bound, an attribute that
 * the row has always and the span lacks, an id that is not of its shape, a name that is not of the
 * row's form, a parent on the root or none on another span, a link that the row does not have, or
 * more than {@link MAX_SPAN_EVENTS} events. Empty when nothing is wrong.
 */
export function checkSpan(span: Span): string[] {
  const def = SPAN_BY_KIND[span.kind];
  if (def === undefined) return [`the kind ${String(span.kind)} is not in the table`];
  const where = `${span.kind} "${span.name}"`;
  const problems: string[] = [];
  if (!validId(span.traceId, TRACE_ID)) problems.push(`${where}: the trace id is not 32 hex`);
  if (!validId(span.spanId, SPAN_ID)) problems.push(`${where}: the span id is not 16 hex`);
  if (def.parent === undefined && span.parentSpanId !== undefined) problems.push(`${where}: the root has a parent`);
  if (def.parent !== undefined && !validId(span.parentSpanId, SPAN_ID)) problems.push(`${where}: no parent span id`);
  const prefix = namePrefix(def);
  const nameOk = hasValue(def)
    ? span.name.startsWith(`${prefix} `) && span.name.length > prefix.length + 1
    : span.name === prefix;
  if (!nameOk || Array.from(span.name).length > MAX_ATTRIBUTE_CHARS)
    problems.push(`${where}: the name is not of the form ${def.name}`);
  if (!Number.isFinite(span.start) || !Number.isFinite(span.end) || span.start > span.end) {
    problems.push(`${where}: the start is not at or before the end`);
  }
  problems.push(...attributeProblems(where, def.attributes, span.attributes));
  if (span.attributes[ERROR_TYPE] !== undefined && span.attributes[ERROR_TYPE].type !== "string") {
    problems.push(`${where}: ${ERROR_TYPE} is not a string`);
  }
  if (span.events.length > MAX_SPAN_EVENTS) problems.push(`${where}: more than ${MAX_SPAN_EVENTS} events`);
  if (!Number.isSafeInteger(span.droppedEvents) || span.droppedEvents < 0)
    problems.push(`${where}: droppedEvents is not a count`);
  for (const event of span.events) {
    const eventDef = def.events.find((e) => e.name === event.name);
    if (eventDef === undefined) {
      problems.push(`${where}: the event ${event.name} is not in the table`);
      continue;
    }
    if (!Number.isFinite(event.at)) problems.push(`${where}: the event ${event.name} has no time`);
    problems.push(...attributeProblems(`${where} event ${event.name}`, eventDef.attributes, event.attributes));
  }
  if (def.links === undefined && span.links.length > 0) problems.push(`${where}: the row has no links`);
  for (const link of span.links) {
    if (!validId(link.traceId, TRACE_ID) || !validId(link.spanId, SPAN_ID))
      problems.push(`${where}: a link's ids are not hex`);
  }
  return problems;
}
