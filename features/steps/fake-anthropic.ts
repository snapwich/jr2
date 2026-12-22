// The @kind tier's scripted Anthropic Messages model (ADR-0038, ADR-0086): the model of each Agent
// whose guest harness is Claude Code. The REAL `claude` runs in the Sandbox (`images/claude-code`),
// through the stock Harness, the real Menu and `proxy`'s route of the guest harness; only the model is
// faked. Beside the scripted OpenAI-compatible provider (`fake-provider.ts`), whose header this one
// follows:
//
//   - HTTPS under the tier's CA (the instance's `caBundle`), at the name of a Service of the
//     scenario's namespace, `anthropic`. The instance moves pi's catalog provider `anthropic` there
//     (`harness.catalog.anthropic.baseUrl`, ADR-0059), so pi's catalog keeps the facts of each model
//     (its price, its limits) and the guest admission sees Anthropic Messages.
//   - A KEY: the instance's `ANTHROPIC_API_KEY` is a Held secret, bound to this host, in `x-api-key`.
//     A request without it is refused 401 and kept. A Turn's request carries it only when `proxy`
//     swapped the Turn's Stand-in for it.
//   - HOLD and RELEASE: a request of the Turn's conversation (it offers a Menu tool) is held, its
//     stream open, until a step answers it with a tool call. A request is matched by the tool that it
//     OFFERS, not by its order.
//   - Every other request is answered at once: `jr2 up`'s preflight (one call of `ping`), Claude
//     Code's requests beside the conversation (a short text), and `count_tokens`. Each request and
//     the usage of each answer are kept, so a step compares them with what `proxy` counted.
//
// The pure wire is `features/lib/anthropic-script.ts`, which a unit test pins.

import type { IncomingHttpHeaders, IncomingMessage, Server, ServerResponse } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import {
  answerAtOnce,
  countOf,
  kindOf,
  messageOf,
  offered,
  readRequest,
  streamOf,
  sumUsage,
  toolUseId,
  TURN_USAGE,
  type Block,
  type RequestKind,
  type Usage,
} from "../lib/anthropic-script.ts";

/** One request to `/v1/messages` that carried the key. */
export type AnthropicCall = {
  kind: RequestKind;
  /** The model id that the request named. */
  model: string;
  stream: boolean;
  /** The names of the offered tools, in their order. */
  tools: string[];
  /** The whole body: where the prompt, the tool results and the restart text are. */
  raw: string;
  /** Arrival order from 1. */
  seq: number;
  /** The usage of the answer, once it was answered. */
  usage?: Usage;
  /** The request closed before an answer: its client went away, or `proxy` cut it. */
  closed?: boolean;
};

/** One request as it came, whatever its path or key: what `proxy` forwarded. */
export type ReceivedRequest = {
  method: string;
  /** The path and the query. */
  url: string;
  headers: IncomingHttpHeaders;
  /** The first `RECEIVED_BODY_CHARS` characters of the body. */
  bodyStart: string;
};

/** The most characters of a body that `received` keeps: a body can be 32 MiB. */
const RECEIVED_BODY_CHARS = 4096;

export type FakeAnthropic = {
  port: number;
  /** Every request that came, in order, with its URL and its headers (`ReceivedRequest`). */
  received: ReceivedRequest[];
  /** Every request to `/v1/messages` that carried the key, in order. */
  calls: AnthropicCall[];
  /** Requests refused 401 for not carrying the key. */
  unauthorized: Array<{ url: string; headers: IncomingHttpHeaders }>;
  /** How many requests to `/v1/messages/count_tokens` came with the key. */
  counts: () => number;
  /**
   * Answer the held request that offers `tool` with one call of it, and end the stream. `tool` is
   * a Menu event (`finish`, matched as `mcp__jr2__finish`) or one of Claude Code's own tools
   * (`Bash`). Waits for such a request. Gives the request that it answered.
   */
  release(tool: string, input: Record<string, unknown>, opts?: ReleaseOpts): Promise<AnthropicCall>;
  /** Wait until a request that offers `tool` is held, and leave it held. Gives the request. */
  holding(tool: string, opts?: Omit<ReleaseOpts, "usage">): Promise<AnthropicCall>;
  /** Mark the end of the scenario's converge (`jr2 up`): each request up to now is the converge's. */
  markConverged(): void;
  /** Each request after the converge's mark, in order: the requests of the scenario's runs. */
  sinceConverge(): AnthropicCall[];
  /** The sum of the usage of each answer to a request after the converge that is not a preflight. */
  answered(): Usage;
  /** Forget every request, and cut each one that is held (`shared-kind.ts`). */
  reset(): void;
  close(): Promise<void>;
};

/** Which held request a `release` answers, and how. */
export type ReleaseOpts = {
  /** Text that the request's body holds. */
  saying?: string;
  /** Only a request that came after this one (its `seq`). */
  after?: number;
  /** How long to wait for such a request, in ms: 120 s by default. The first Turn of a guest harness
   * checks `claude --version` first. */
  ms?: number;
  /** The usage of the answer. Default `TURN_USAGE`. */
  usage?: Usage;
};

type Held = { call: AnthropicCall; res: ServerResponse; keepalive: NodeJS.Timeout; done: boolean };

export async function startFakeAnthropic(opts: {
  /** The leaf of the name that the pods reach this server by. */
  tls: { cert: string; key: string };
  /** The key that each request must carry in `x-api-key`. */
  apiKey: string;
}): Promise<FakeAnthropic> {
  const calls: AnthropicCall[] = [];
  const unauthorized: FakeAnthropic["unauthorized"] = [];
  const received: ReceivedRequest[] = [];
  const held: Held[] = [];
  const sockets = new Set<Socket>();
  let seq = 0;
  let counts = 0;
  /** The last request of the converge (`markConverged`). */
  let converged = 0;

  const server: Server = createServer(opts.tls, (req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (raw += chunk));
    req.on("end", () => {
      received.push({
        method: req.method ?? "",
        url: req.url ?? "",
        headers: { ...req.headers },
        bodyStart: raw.slice(0, RECEIVED_BODY_CHARS),
      });
      if (req.headers["x-api-key"] !== opts.apiKey) {
        unauthorized.push({ url: req.url ?? "", headers: req.headers });
        answerError(res, 401, "authentication_error", "invalid x-api-key");
        return;
      }
      const path = (req.url ?? "").split("?")[0];
      if (req.method === "POST" && path?.endsWith("/v1/messages/count_tokens")) {
        counts += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(countOf(raw)));
        return;
      }
      if (req.method !== "POST" || !path?.endsWith("/v1/messages")) {
        answerError(res, 404, "not_found_error", `this model serves POST /v1/messages, not ${req.method} ${path}`);
        return;
      }
      const read = readRequest(raw);
      if (!read) {
        answerError(res, 400, "invalid_request_error", "the body is not a JSON object");
        return;
      }
      seq += 1;
      const call: AnthropicCall = {
        kind: kindOf(read.tools, raw),
        model: read.model ?? "",
        stream: read.stream,
        tools: read.tools,
        raw,
        seq,
      };
      calls.push(call);
      const now = answerAtOnce(call.kind, seq);
      if (now) {
        answer(res, call, now.blocks, now.usage);
        return;
      }
      // A request of the Turn's conversation: held, with its stream open. The model is still
      // writing its answer, which is what an Agent that still thinks looks like to the Machine.
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const entry: Held = {
        call,
        res,
        // SSE comments: every parser ignores them, and they keep the stream busy while steps run.
        keepalive: setInterval(() => res.write(": keepalive\n\n"), 5000),
        done: false,
      };
      held.push(entry);
      res.on("close", () => {
        if (!entry.done) call.closed = true;
        finish(entry);
      });
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  const port = await new Promise<number>((resolve) => {
    server.listen(0, "0.0.0.0", () => resolve((server.address() as AddressInfo).port));
  });

  const find = (tool: string, o: Omit<ReleaseOpts, "usage">): Promise<Held> =>
    until(
      () =>
        held.find(
          (h) =>
            !h.done &&
            offered(h.call.tools, tool) !== undefined &&
            (o.saying === undefined || h.call.raw.includes(o.saying)) &&
            (o.after === undefined || h.call.seq > o.after),
        ),
      () =>
        `a held request of the Turn that offers "${tool}"` +
        (o.saying === undefined ? "" : ` and holds "${o.saying}"`) +
        (o.after === undefined ? "" : ` after request ${o.after}`) +
        ` (held: ${JSON.stringify(held.map((h) => ({ seq: h.call.seq, done: h.done, closed: h.call.closed ?? false })))}; ` +
        `${calls.length} request(s) with the key: ${JSON.stringify(calls.map((c) => `${c.seq}:${c.kind}`))}; ` +
        `${unauthorized.length} without it)`,
      o.ms,
    );

  return {
    port,
    calls,
    received,
    unauthorized,
    counts: () => counts,
    release: async (tool, input, o = {}) => {
      const entry = await find(tool, o);
      const name = offered(entry.call.tools, tool)!;
      entry.done = true;
      clearInterval(entry.keepalive);
      const usage = o.usage ?? TURN_USAGE;
      entry.call.usage = usage;
      const block: Block = { type: "tool_use", id: toolUseId(entry.call.seq), name, input };
      entry.res.end(streamOf(`msg_${entry.call.seq}`, entry.call.model, [block], usage));
      return entry.call;
    },
    holding: async (tool, o = {}) => (await find(tool, o)).call,
    markConverged: () => {
      converged = seq;
    },
    sinceConverge: () => calls.filter((c) => c.seq > converged),
    answered: () =>
      sumUsage(calls.flatMap((c) => (c.seq > converged && c.kind !== "preflight" && c.usage ? [c.usage] : []))),
    reset: () => {
      for (const entry of held.splice(0)) {
        if (entry.done) continue;
        finish(entry);
        entry.res.destroy();
      }
      for (const kept of [calls, received, unauthorized]) kept.length = 0;
      counts = 0;
      converged = seq;
    },
    close: async () => {
      for (const entry of held) finish(entry);
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    },
  };
}

/** Answer at once, as a stream or as JSON, as the request asked, and keep the usage. */
function answer(res: ServerResponse, call: AnthropicCall, blocks: Block[], usage: Usage): void {
  call.usage = usage;
  const id = `msg_${call.seq}`;
  if (call.stream) {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.end(streamOf(id, call.model, blocks, usage));
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(messageOf(id, call.model, blocks, usage)));
}

/** Anthropic's error JSON. */
function answerError(res: ServerResponse, status: number, type: string, message: string): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ type: "error", error: { type, message } }));
}

/** A held request is over: answered, cut, or closed with the server. */
function finish(entry: Held): void {
  if (entry.done) return;
  entry.done = true;
  clearInterval(entry.keepalive);
}

/** Poll until `pick` gives something. The failure says what was seen. */
async function until<T>(pick: () => T | undefined, what: () => string, ms = 120_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const found = pick();
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what()}`);
    await sleep(200);
  }
}
