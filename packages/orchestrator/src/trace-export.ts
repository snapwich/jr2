// The trace exporter (ADR-0087): it takes each span that the span builder makes, keeps it in a
// bounded buffer, and posts the spans to the config's `traces.endpoint` as OTLP over HTTP in JSON.
// It writes the JSON itself. One POST is in flight at a time, with a timeout. Nothing of a run waits
// for it: `add` never awaits and never throws. A span that cannot be sent is counted
// (`jr2_dropped_spans`), and the first loss of a streak prints one line.

import { errorOf, orchestratorLine } from "./log.ts";
import { isErrorSpan, OTLP_SPAN_KIND_INTERNAL, OTLP_STATUS_ERROR, type Span, type SpanAttributes } from "./trace.ts";

/** The path of the OTLP/HTTP trace signal. */
export const OTLP_TRACES_PATH = "/v1/traces";
/** The most spans that the buffer holds, the batch that is in flight included. */
export const TRACE_BUFFER_SPANS = 2048;
/** The most spans of one POST. */
export const TRACE_BATCH_SPANS = 256;
/** The time between two sends, in milliseconds, while spans wait. */
export const TRACE_SEND_INTERVAL_MS = 2_000;
/** The timeout of one POST, in milliseconds. */
export const TRACE_SEND_TIMEOUT_MS = 10_000;
/** The longest wait after a failed POST, in milliseconds. */
export const TRACE_BACKOFF_MAX_MS = 30_000;
/** The bound of the sends at `close`, in milliseconds. */
export const TRACE_CLOSE_TIMEOUT_MS = 2_000;
/** The HTTP statuses after which a batch is sent again (OTLP/HTTP). Every other status that is not
 * 2xx drops the batch. */
export const TRACE_RETRY_STATUSES: readonly number[] = [429, 502, 503, 504];
/** The most bytes of a 2xx answer that the exporter reads. An OTLP answer is a short
 * `partialSuccess` object; the collector, or a party on the path to it, chooses the length, and
 * the Orchestrator is one process for the Instance, so the read has a bound. Beyond it the body is
 * cancelled, and the batch counts as sent with no span rejected. */
export const TRACE_ANSWER_MAX_BYTES = 64 * 1024;

/**
 * The URL to which the spans are posted: `endpoint` as it is when its path ends in `/v1/traces`,
 * else `endpoint` with `/v1/traces` joined to its path. `http://collector:4318` gives
 * `http://collector:4318/v1/traces`; `http://collector:4318/otlp/` gives
 * `http://collector:4318/otlp/v1/traces`.
 */
export function tracesUrl(endpoint: string): string {
  const url = new URL(endpoint);
  if (!url.pathname.endsWith(OTLP_TRACES_PATH)) {
    url.pathname = `${url.pathname.replace(/\/+$/, "")}${OTLP_TRACES_PATH}`;
  }
  return url.href;
}

/** The resource of each span: the Instance's namespace (when it has one) and the Kit version. */
export type TraceResource = { namespace?: string; version: string };

type OtlpValue = { stringValue: string } | { intValue: string } | { doubleValue: number } | { boolValue: boolean };
type OtlpAttribute = { key: string; value: OtlpValue };

/** The OTLP JSON of one attribute value, or undefined for a number that is not finite. */
function valueOf(value: SpanAttributes[string]): OtlpValue | undefined {
  switch (value.type) {
    case "string":
      return { stringValue: value.value };
    case "int":
      return Number.isFinite(value.value) ? { intValue: String(Math.trunc(value.value)) } : undefined;
    case "double":
      return Number.isFinite(value.value) ? { doubleValue: value.value } : undefined;
    case "boolean":
      return { boolValue: value.value };
  }
}

function attributesOf(attributes: SpanAttributes): OtlpAttribute[] {
  const out: OtlpAttribute[] = [];
  for (const [key, value] of Object.entries(attributes)) {
    const encoded = valueOf(value);
    if (encoded !== undefined) out.push({ key, value: encoded });
  }
  return out;
}

/** A time in milliseconds since the epoch, as a string of nanoseconds. */
function nanos(ms: number): string {
  return (BigInt(Math.round(ms)) * 1_000_000n).toString();
}

/** The OTLP JSON of one span, or undefined when a time of it is not a finite number. */
export function encodeSpan(span: Span): Record<string, unknown> | undefined {
  const times = [span.start, span.end, ...span.events.map((e) => e.at)];
  if (!times.every((t) => Number.isFinite(t) && t >= 0)) return undefined;
  return {
    traceId: span.traceId,
    spanId: span.spanId,
    ...(span.parentSpanId !== undefined ? { parentSpanId: span.parentSpanId } : {}),
    name: span.name,
    kind: OTLP_SPAN_KIND_INTERNAL,
    startTimeUnixNano: nanos(span.start),
    endTimeUnixNano: nanos(span.end),
    attributes: attributesOf(span.attributes),
    events: span.events.map((e) => ({
      timeUnixNano: nanos(e.at),
      name: e.name,
      attributes: attributesOf(e.attributes),
    })),
    droppedEventsCount: span.droppedEvents,
    links: span.links.map((l) => ({ traceId: l.traceId, spanId: l.spanId, attributes: [] })),
    ...(isErrorSpan(span) ? { status: { code: OTLP_STATUS_ERROR } } : {}),
  };
}

/**
 * The OTLP/HTTP JSON body (an `ExportTraceServiceRequest`) of `spans`: one resource with
 * `service.name` = `jr2`, `service.namespace` and `service.version`, and one scope `jr2`. Ids are
 * hex, times are strings of nanoseconds, an `intValue` is a string, and every span is INTERNAL.
 * A span with a time that is not finite is left out; `encoded` counts the spans that are in.
 */
export function encodeSpans(
  spans: readonly Span[],
  resource: TraceResource,
): { body: Record<string, unknown>; encoded: number } {
  const encoded: Array<Record<string, unknown>> = [];
  for (const span of spans) {
    const one = encodeSpan(span);
    if (one !== undefined) encoded.push(one);
  }
  const attributes: OtlpAttribute[] = [{ key: "service.name", value: { stringValue: "jr2" } }];
  if (resource.namespace) attributes.push({ key: "service.namespace", value: { stringValue: resource.namespace } });
  attributes.push({ key: "service.version", value: { stringValue: resource.version } });
  return {
    body: {
      resourceSpans: [
        {
          resource: { attributes },
          scopeSpans: [{ scope: { name: "jr2", version: resource.version }, spans: encoded }],
        },
      ],
    },
    encoded: encoded.length,
  };
}

/** Start a timer of `ms` milliseconds that calls `fn`; returns its cancel. */
export type ExportTimer = (fn: () => void, ms: number) => () => void;

const unrefTimer: ExportTimer = (fn, ms) => {
  const t = setTimeout(fn, ms);
  t.unref();
  return () => clearTimeout(t);
};

/** What the exporter needs. */
export type TraceExporterOptions = {
  /** The config's `traces.endpoint`, or undefined for none. */
  endpoint?: string;
  resource: TraceResource;
  /** Default: the global `fetch`. */
  fetch?: typeof fetch;
  /** Default: an `unref` `setTimeout`. */
  timer?: ExportTimer;
  /** Print one line (made by `orchestratorLine`). Default: stderr. */
  log?: (line: string) => void;
  /** The timeout of one POST, in milliseconds. Default: {@link TRACE_SEND_TIMEOUT_MS}. */
  timeoutMs?: number;
  /** The bound of the sends at `close`, in milliseconds. Default: {@link TRACE_CLOSE_TIMEOUT_MS}. */
  closeTimeoutMs?: number;
};

/** A trace exporter. */
export type TraceExporter = {
  /** Take one span to send. Never awaits and never throws. With no endpoint, or a full buffer, or
   * after `close`, or with a time that is not finite (it cannot be encoded), the span is lost and
   * counted once. */
  readonly add: (span: Span) => void;
  /** Take the endpoint of a new config. A new endpoint keeps the spans that wait and sends them
   * there; none stops the sends and loses (and counts) the spans that wait. */
  readonly setEndpoint: (endpoint: string | undefined) => void;
  /** The count of the spans that were lost since the start: a full buffer, a batch that the
   * endpoint refused, the `rejectedSpans` of a partial success, the spans that waited when the
   * endpoint was removed, the spans that the close could not send, and each span that cannot be
   * encoded. */
  readonly dropped: () => number;
  /** The spans that wait now, the batch in flight included. */
  readonly held: () => number;
  /** Abort the POST in flight, stop the timer, and send the spans that wait in batches of
   * {@link TRACE_BATCH_SPANS}, one after the other, inside one bound of
   * {@link TRACE_CLOSE_TIMEOUT_MS}. A batch that fails, and each span that waits when the bound
   * passes, is lost and counted. Later spans are lost and counted. */
  readonly close: () => Promise<void>;
};

/** Why spans were lost, in the `reason` of the line `spans-dropped`. */
type DropReason = "full" | "refused" | "rejected" | "removed" | "closed" | "no-endpoint" | "unencodable";

/** Make a trace exporter. */
export function createTraceExporter(opts: TraceExporterOptions): TraceExporter {
  const doFetch = opts.fetch ?? ((input, init) => fetch(input, init));
  const startTimer = opts.timer ?? unrefTimer;
  const log = opts.log ?? ((line: string) => console.error(line));
  const timeoutMs = opts.timeoutMs ?? TRACE_SEND_TIMEOUT_MS;
  const closeTimeoutMs = opts.closeTimeoutMs ?? TRACE_CLOSE_TIMEOUT_MS;

  let url = opts.endpoint !== undefined ? tracesUrl(opts.endpoint) : undefined;
  let queue: Span[] = [];
  /** The batch in flight, or the batch that waits to be sent again. */
  let pending: Span[] | undefined;
  /** The POST in flight. */
  let inFlight: AbortController | undefined;
  /** Each change of the endpoint and the close make the result of an older POST void. */
  let generation = 0;
  let backoff = 0;
  let cancelTimer: (() => void) | undefined;
  let dropped = 0;
  let dropping = false;
  let closed = false;

  const say = (line: () => string): void => {
    try {
      log(line());
    } catch {
      // A span never changes what jr2 does, also when its line cannot be printed.
    }
  };
  const held = (): number => queue.length + (pending?.length ?? 0);
  const lose = (count: number, reason: DropReason, ...facts: Array<readonly [string, string | number]>): void => {
    if (count <= 0) return;
    dropped += count;
    if (dropping) return;
    dropping = true;
    say(() => orchestratorLine("spans-dropped", ["reason", reason], ["spans", count], ...facts));
  };
  const sent = (): void => {
    if (!dropping) return;
    dropping = false;
    say(() => orchestratorLine("spans-resumed", ["dropped", dropped]));
  };
  const schedule = (ms: number): void => {
    cancelTimer?.();
    cancelTimer = startTimer(() => {
      cancelTimer = undefined;
      flush();
    }, ms);
  };
  /** Start the next send: at once when a full batch waits, else after the interval. */
  const next = (): void => {
    if (closed || url === undefined || inFlight !== undefined || held() === 0) return;
    // In a backoff, a span that comes does not move the retry: only a POST's end sets its timer.
    if (backoff > 0) {
      if (cancelTimer === undefined) schedule(backoff);
    } else if (pending === undefined && queue.length >= TRACE_BATCH_SPANS) flush();
    else if (cancelTimer === undefined) schedule(TRACE_SEND_INTERVAL_MS);
  };

  /** Post the pending batch, or the next batch of the queue. */
  const flush = (): void => {
    if (closed || url === undefined || inFlight !== undefined) return;
    cancelTimer?.();
    cancelTimer = undefined;
    const batch = pending ?? queue.splice(0, TRACE_BATCH_SPANS);
    if (batch.length === 0) return;
    pending = batch;
    // `add` takes only a span that encodes, so `encoded` is the batch's length.
    const { body, encoded } = encodeSpans(batch, opts.resource);
    const controller = new AbortController();
    inFlight = controller;
    const mine = generation;
    void post(url, body, AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)])).then((result) => {
      if (mine !== generation) return;
      inFlight = undefined;
      if (result.kind === "retry") {
        backoff = Math.min(Math.max(backoff * 2, TRACE_SEND_INTERVAL_MS), TRACE_BACKOFF_MAX_MS);
      } else {
        pending = undefined;
        backoff = 0;
        if (result.kind === "refused") lose(encoded, "refused", ["status", result.status]);
        else if (result.rejected > 0) lose(Math.min(result.rejected, encoded), "rejected");
        else sent();
      }
      next();
    });
  };

  type PostResult = { kind: "ok"; rejected: number } | { kind: "refused"; status: number } | { kind: "retry" };
  /** One POST. It never throws; it reads or cancels each answer's body. */
  const post = async (to: string, body: unknown, signal: AbortSignal): Promise<PostResult> => {
    try {
      // A redirect is not followed: the spans go to the URL that the config names and to no other.
      // A 3xx is refused, so the batch is dropped and the line names the status, which tells the
      // operator to write the final URL.
      const res = await doFetch(to, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal,
        redirect: "manual",
      });
      if (res.ok) {
        const text = await boundedText(res, TRACE_ANSWER_MAX_BYTES).catch(() => "");
        return { kind: "ok", rejected: rejectedOf(text) };
      }
      await res.body?.cancel().catch(() => {});
      return TRACE_RETRY_STATUSES.includes(res.status) ? { kind: "retry" } : { kind: "refused", status: res.status };
    } catch {
      // A network error or the timeout.
      return { kind: "retry" };
    }
  };

  return {
    add(span) {
      try {
        if (closed) return lose(1, "closed");
        if (url === undefined) return lose(1, "no-endpoint");
        if (held() >= TRACE_BUFFER_SPANS) return lose(1, "full");
        // A span that cannot be encoded is counted here, once: no retry, removal or close sees it.
        if (encodeSpan(span) === undefined) return lose(1, "unencodable");
        queue.push(span);
        next();
      } catch (err) {
        say(() => orchestratorLine("spans-failed", ["error", errorOf(err)]));
      }
    },
    setEndpoint(endpoint) {
      if (closed) return;
      const to = endpoint !== undefined ? tracesUrl(endpoint) : undefined;
      if (to === url) return;
      url = to;
      generation++;
      inFlight?.abort();
      inFlight = undefined;
      cancelTimer?.();
      cancelTimer = undefined;
      backoff = 0;
      if (url === undefined) {
        const lost = held();
        queue = [];
        pending = undefined;
        lose(lost, "removed");
        return;
      }
      next();
    },
    dropped: () => dropped,
    held,
    async close() {
      if (closed) return;
      closed = true;
      generation++;
      inFlight?.abort();
      inFlight = undefined;
      cancelTimer?.();
      cancelTimer = undefined;
      const waiting = [...(pending ?? []), ...queue];
      queue = [];
      pending = undefined;
      if (waiting.length === 0) return;
      if (url === undefined) return lose(waiting.length, "closed");
      // One bound for every batch: the batches go one after the other until it passes.
      const deadline = AbortSignal.timeout(closeTimeoutMs);
      while (waiting.length > 0 && !deadline.aborted) {
        const batch = waiting.splice(0, TRACE_BATCH_SPANS);
        const { body, encoded } = encodeSpans(batch, opts.resource);
        const result = await post(url, body, deadline);
        if (result.kind === "ok") lose(Math.min(result.rejected, encoded), "rejected");
        else lose(encoded, "closed");
      }
      lose(waiting.length, "closed");
    },
  };
}

/** The text of an answer's body when it is at most `max` bytes; else "" and the body is
 * cancelled, after at most `max` bytes were read. */
async function boundedText(res: Response, max: number): Promise<string> {
  if (res.body === null) return "";
  const declared = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > max) {
    await res.body.cancel().catch(() => {});
    return "";
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return "";
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The `partialSuccess.rejectedSpans` of an answer's body, or 0. */
function rejectedOf(text: string): number {
  if (!text) return 0;
  try {
    const parsed = JSON.parse(text) as { partialSuccess?: { rejectedSpans?: unknown } };
    const n = Number(parsed?.partialSuccess?.rejectedSpans ?? 0);
    return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
  } catch {
    return 0;
  }
}
