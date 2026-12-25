// The Spans page (ADR-0072, ADR-0087), from `SPANS`: each span of a run in the order of the table,
// with its name, its parent, its times, its attributes, its events, its links and its status. The
// rules that hold for every span (the ids, what a span holds, the limits) come once, before the
// spans.

import {
  MAX_ATTRIBUTE_CHARS,
  MAX_SPAN_EVENTS,
  SPANS,
  traceIdOf,
  type SpanAttrDef,
  type SpanDef,
} from "@jr2/orchestrator/internal";
import { anchor, code, table } from "../markdown.ts";
import { adrLinks, anchorOf, type RefContext } from "./context.ts";

export const SPANS_PAGE = "reference/spans.md";
const SPANS_FILE = "packages/orchestrator/src/telemetry/trace.ts";

/** A run id for the example of the trace id. */
const EXAMPLE_RUN = "0b6e0c8e-4f0b-4c4e-9a7a-6a1f2d3c4b5a";

/** The anchor of a span's entry. */
export const spanAnchor = (def: Pick<SpanDef, "kind">): string => anchorOf("span", def.kind);

const defs = (): readonly SpanDef[] => SPANS as readonly SpanDef[];

function attributeTable(attrs: readonly SpanAttrDef[]): string {
  return table(
    ["Attribute", "Type", "Present", "Value"],
    attrs.map((a) => [code(a.name), a.type, a.when, a.help]),
  );
}

function renderSpan(def: SpanDef): string {
  const rows: [string, string][] = [
    ["Parent", def.parent ?? "none (the root span of the run's trace)"],
    ["Start", def.start],
    ["End", def.end],
    ["Key of the span id", def.key],
    ["Links", def.links ?? "none"],
    ["Status", def.status],
  ];
  const parts = [
    `${anchor(spanAnchor(def))}\n\n### ${code(def.name)}`,
    def.help,
    rows.map(([k, v]) => `- ${k}: ${v}`).join("\n"),
    `Attributes:\n\n${attributeTable(def.attributes)}`,
  ];
  if (def.events.length) {
    parts.push(
      `Events:\n\n${def.events
        .map(
          (e) =>
            `- ${code(e.name)}: ${e.help}${e.attributes.length ? ` Attributes: ${e.attributes.map((a) => `${code(a.name)} (${a.type}): ${a.help}`).join(" ")}` : ""}`,
        )
        .join("\n")}`,
    );
  }
  if (def.notes?.length) parts.push(def.notes.map((n) => `- ${n}`).join("\n"));
  return parts.join("\n\n");
}

export function renderSpans(ctx: RefContext): string {
  const all = defs();
  const intro = [
    `The spans of a run (${adrLinks(ctx, ["0087"], SPANS_PAGE, SPANS_FILE)}). When ${code("traces.endpoint")} in [${code("jr2.config.ts")}](config.md) names a URL, the Orchestrator sends the spans of each run to it, as OTLP over HTTP in JSON. With no endpoint, it sends nothing.`,
    `A run is one trace. The trace id of a run is its run id with no dashes: the run ${code(EXAMPLE_RUN)} has the trace id ${code(traceIdOf(EXAMPLE_RUN))}. Thus you find the trace of a run from its run id, with no search. The id of each span comes from the run id, the span's kind and the key of the span below. A span has the same id after a restart of the Orchestrator.`,
    `Every span has the span kind ${code("INTERNAL")}. The status of a span is not set, or it is ${code("ERROR")} with no message. A span with the status ${code("ERROR")} has the attribute ${code("error.type")}, a fixed word. The resource of each span has ${code("service.name")} ${code("jr2")}, ${code("service.namespace")}, the namespace of the Instance, and ${code("service.version")}, the Kit version.`,
    `[Follow a run in a trace](../guides/follow-a-run-in-a-trace.md) tells how to send the spans to Tempo, find the trace of a run and read it.`,
  ];
  const holds = [
    "## What a span holds",
    [
      `- The name of a span is a fixed word and, where its form has ${code("<…>")}, a label value of a [metric](metrics.md) or a fixed word. Thus a trace store has few span names.`,
      `- An attribute holds an id that jr2 made (a run id, a Turn ID, an Instance ID, an Effect's id, a Workspace's name), a name of the Machine as its label gives it, an outcome word, or Usage. A text value has at most ${MAX_ATTRIBUTE_CHARS} characters.`,
      `- A span never holds the text of a conversation, the arguments of a tool, a Steering message, the payload of an event, or the name of a Caller.`,
      `- A span keeps at most ${MAX_SPAN_EVENTS} events. It counts the events past that in its dropped events.`,
    ].join("\n"),
  ].join("\n\n");
  const limits = [
    "## What the spans do not show",
    [
      `- A ${code("tool")} span starts when the model's answer asked for the call, not when the call ran. It ends at the first later entry of the conversation that is not of the same answer: entries that the Harness printed at most 50 ms after one another are of one answer. So the calls of one answer end together, and each span holds the run of the calls of that answer and, most times, the time of the model's next answer. A ${code("pick")} span has the true time of the pick. jr2 does not know when a tool call ran.`,
      `- A standing run sends no span. The link of a worker of a standing Pool names a trace that has no span. The attribute ${code("jr2.starter.run")} finds the workers of one standing run.`,
      `- Each span but a ${code("tool")} or ${code("pick")} span comes from its end alone. Thus an endpoint that a publish sets gets each span that ends after the publish. A Turn that was open when the endpoint was set has no ${code("tool")} or ${code("pick")} spans and no ${code("compaction")} events. Its span has no model, its ${code("jr2.instance_id")} is the Instance ID of its invocation, and its ${code("jr2.usage.complete")} is false.`,
      `- The Orchestrator keeps the events of an open span in its memory. A restart of the Orchestrator loses them. A span that waits for its Usage when the Orchestrator stops is lost.`,
      `- The ${code("gen_ai.*")} attributes follow the GenAI conventions of OpenTelemetry. These conventions are in development and can change. The ${code("jr2.*")} attributes are the names that jr2 keeps.`,
    ].join("\n"),
  ].join("\n\n");
  const index = [
    "## The spans",
    table(
      ["Span", "Parent"],
      all.map((d) => [`[${code(d.name)}](#${spanAnchor(d)})`, d.parent ?? "none (the root)"]),
    ),
    ...all.map(renderSpan),
  ].join("\n\n");
  return [...intro, holds, limits, index].join("\n\n") + "\n";
}
