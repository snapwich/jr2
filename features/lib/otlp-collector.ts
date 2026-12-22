// A small OTLP/HTTP collector for the steps that read the spans of the Orchestrator (ADR-0087): an
// HTTP server in the test process that takes `POST /v1/traces` with an OTLP JSON body and keeps each
// span, read into a plain form that a step asserts on. With `hang`, it takes each request and never
// answers it, as a trace store that hangs does.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/** The path of the OTLP/HTTP traces signal. */
export const TRACES_PATH = "/v1/traces";

/** An attribute value, read from its OTLP `AnyValue`: an `intValue` is a number. */
export type CollectedValue = string | number | boolean;

/** One span, read from the OTLP JSON. Times are nanoseconds since the epoch, as `bigint`. */
export type CollectedSpan = {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  start: bigint;
  end: bigint;
  attributes: Record<string, CollectedValue>;
  events: Array<{ name: string; at: bigint; attributes: Record<string, CollectedValue> }>;
  droppedEvents: number;
  links: Array<{ traceId: string; spanId: string }>;
  /** The status code: 2 is ERROR; absent when the span has no status. */
  status?: number;
  /** The attributes of the span's resource. */
  resource: Record<string, CollectedValue>;
};

/** A collector that runs: its base URL, what it kept, and its close. */
export type Collector = {
  /** The base URL, as a config names it: the exporter adds `/v1/traces`. */
  readonly url: string;
  /** The port that it listens on. */
  readonly port: number;
  /** Each span that it kept, in the order that they came. */
  spans(): CollectedSpan[];
  /** The number of requests that came to `/v1/traces`. */
  posts(): number;
  /** Forget every span (`steps/shared-kind.ts`). */
  reset(): void;
  /** Stops the server and ends each request that it holds. */
  close(): Promise<void>;
};

type OtlpAnyValue = {
  stringValue?: string;
  intValue?: string | number;
  doubleValue?: number;
  boolValue?: boolean;
};
type OtlpAttribute = { key: string; value: OtlpAnyValue };

function valueOf(value: OtlpAnyValue): CollectedValue {
  if (value.stringValue !== undefined) return value.stringValue;
  if (value.intValue !== undefined) return Number(value.intValue);
  if (value.doubleValue !== undefined) return value.doubleValue;
  if (value.boolValue !== undefined) return value.boolValue;
  throw new Error(`not an attribute value of jr2's: ${JSON.stringify(value)}`);
}

function attributesOf(list: readonly OtlpAttribute[] | undefined): Record<string, CollectedValue> {
  const out: Record<string, CollectedValue> = {};
  for (const a of list ?? []) out[a.key] = valueOf(a.value);
  return out;
}

/** Each span of an OTLP JSON body (an `ExportTraceServiceRequest`), read. A body that is not of
 * that shape throws. */
export function readOtlp(body: unknown): CollectedSpan[] {
  const request = body as {
    resourceSpans?: Array<{
      resource?: { attributes?: OtlpAttribute[] };
      scopeSpans?: Array<{ spans?: Array<Record<string, unknown>> }>;
    }>;
  };
  if (!Array.isArray(request?.resourceSpans)) throw new Error(`not an OTLP traces body: ${JSON.stringify(body)}`);
  const out: CollectedSpan[] = [];
  for (const rs of request.resourceSpans) {
    const resource = attributesOf(rs.resource?.attributes);
    for (const ss of rs.scopeSpans ?? []) {
      for (const s of ss.spans ?? []) {
        const span = s as {
          traceId: string;
          spanId: string;
          parentSpanId?: string;
          name: string;
          kind: number;
          startTimeUnixNano: string;
          endTimeUnixNano: string;
          attributes?: OtlpAttribute[];
          events?: Array<{ name: string; timeUnixNano: string; attributes?: OtlpAttribute[] }>;
          droppedEventsCount?: number;
          links?: Array<{ traceId: string; spanId: string }>;
          status?: { code?: number };
        };
        out.push({
          traceId: span.traceId,
          spanId: span.spanId,
          ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
          name: span.name,
          kind: span.kind,
          start: BigInt(span.startTimeUnixNano),
          end: BigInt(span.endTimeUnixNano),
          attributes: attributesOf(span.attributes),
          events: (span.events ?? []).map((e) => ({
            name: e.name,
            at: BigInt(e.timeUnixNano),
            attributes: attributesOf(e.attributes),
          })),
          droppedEvents: span.droppedEventsCount ?? 0,
          links: (span.links ?? []).map((l) => ({ traceId: l.traceId, spanId: l.spanId })),
          ...(span.status?.code !== undefined ? { status: span.status.code } : {}),
          resource,
        });
      }
    }
  }
  return out;
}

/**
 * Start a collector on an ephemeral port of `host` (default `127.0.0.1`; a pod in the kind cluster
 * reaches `0.0.0.0`). It answers each good POST with `{}`, and 400 to a body that does not read.
 * With `hang`, it answers nothing.
 */
export async function startCollector(opts: { host?: string; hang?: boolean } = {}): Promise<Collector> {
  const kept: CollectedSpan[] = [];
  const held = new Set<ServerResponse>();
  let posts = 0;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== "POST" || req.url !== TRACES_PATH) {
      res.writeHead(404).end();
      return;
    }
    posts++;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      if (opts.hang) {
        held.add(res);
        return;
      }
      try {
        kept.push(...readOtlp(JSON.parse(Buffer.concat(chunks).toString("utf8"))));
      } catch (err) {
        res.writeHead(400, { "content-type": "text/plain" }).end(String(err));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  const host = opts.host ?? "127.0.0.1";
  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => resolve((server.address() as AddressInfo).port));
  });
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    spans: () => [...kept],
    posts: () => posts,
    reset: () => {
      kept.length = 0;
      posts = 0;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const res of held) res.destroy();
        held.clear();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
