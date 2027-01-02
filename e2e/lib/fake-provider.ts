// The @kind tier's scripted MODEL (ADR-0038). The pod runs the STOCK Harness now — the dev Harness
// image is gone — so the only thing this tier still fakes is the LLM. Substitution moved from the
// image to the provider: `harness.provider` already accepts any OpenAI-compatible `baseUrl`, so
// pointing the instance at this endpoint runs the real `@jr2/harness` with pi, the real Menu, and
// the real Working tools, while the test still chooses every turn's shape. That is what makes this
// tier a SECOND pi canary beside the conformance suite.
//
// And it is a provider that wants a KEY (ADR-0059): HTTPS, under a CA the instance names as its
// `caBundle`, and every request without `Authorization: Bearer <key>` is refused 401 and counted.
// The key is the value of `harness.provider.secret` — a held secret — so the only way a turn request carries it is
// the Custodian's swap. Beside it, on another port, the UNBOUND ECHO: an HTTPS listener the key is
// not bound to, which records what it received, so a Stand-in sent there can be seen arriving as it
// left.
//
// Ported from `packages/harness/test/support/rig.ts`'s `startFakeProvider`, with four deltas the
// @kind placement forces:
//
//  1. The PREFLIGHT is answered at once. `jr2 up`'s provider preflight (ADR-0019) runs the stock
//     Harness's `provider-preflight.ts` in the check pod, beside a Custodian, so it streams like a
//     Turn and offers one `ping` tool with the prompt "Call the ping tool."; it demands a tool call, on every
//     scenario's converge. A fake that parked it as a Turn would fail 100% of scenarios at `Given
//     the kind instance is serving`. A non-streaming completion and `GET /models` are answered too.
//  2. A HOLD/RELEASE queue instead of a fixed script array. A parked turn is a held provider
//     request: the Machine parks because the model has not answered yet, which is exactly what a
//     real Agent that is still thinking looks like. "The Agent calls X" is the host RELEASING that
//     request with a tool call. It must never be a plain-text answer — a turn that settles
//     `completed` with no pick burns the no-signal nudge budget and then faults (ADR-0016).
//  3. Binds 0.0.0.0 and reports its PORT, so the World can publish a pod-reachable base URL
//     (localhost never works from a pod — ADR-0019 says so in `HarnessProvider.baseUrl`). The
//     @kind World gives that address a name, a Service of the scenario's namespace, and its
//     certificate names it, which is what the Custodian verifies (ADR-0084).
//  4. Holds the request that FOLLOWS a tool result too: after a Working-tool call, or a pick that
//     leaves the Turn open, the Harness asks the model again, and that request parks until a step
//     releases it. After a pick that ENDS the Turn no request follows: the Harness ends the run at
//     that step boundary, and the Orchestrator's sweep settles the submission `ended`, whether it
//     landed first or not (ADR-0024).
//
// Releases are matched by the OFFERED TOOL, not by arrival order: a request an earlier turn left
// parked can sit beside the next state's fresh one. A model can only answer with a tool it was
// offered, so "the request offering `ship`" names a turn that may pick `ship`.

import type { IncomingMessage, IncomingHttpHeaders, Server, ServerResponse } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { isPreflight } from "./preflight.ts";

/** The model of `titles` in the tier's config (ADR-0031), and the one title that it writes. */
export const TITLE_MODEL = "model-title";
export const SCRIPTED_TITLE = "What the team does next";

/** One request body as the provider received it. `tools` is where the Menu is visible: the whole
 * Menu, the same on every Turn of the conversation (ADR-0029; as `mcp__jr2__<name>`, the
 * model-facing name `menu-tools.ts` mints), plus the Working tools the definition's `workspace` left
 * in place (ADR-0028). The Turn's Allowed picks are in the prompt's Turn part, not here (ADR-0062). */
export type RecordedCall = {
  /** Model-facing tool names, in the order the Harness offered them. */
  tools: string[];
  /** The model id the request named — `<model>` after the provider prefix (ADR-0018). */
  model?: string;
  /** True for a turn request; false for `jr2 up`'s converge-time preflight (`isPreflight`), and for the
   * question for a run's title. */
  stream: boolean;
  /** The whole body, serialized — where a tool RESULT is visible (the messages a step asserts on). */
  raw: string;
  /** Arrival order from 1, across preflight and turn requests alike. */
  seq: number;
};

export type FakeProvider = {
  /** The listening port — the World composes the pod-reachable base URL from it. */
  port: number;
  /** Every request body received WITH the key, in order. */
  calls: RecordedCall[];
  /** Requests refused 401 for not carrying the key — a turn request among them is a key that never
   * reached the wire. */
  unauthorized: Array<{ url: string; headers: IncomingHttpHeaders }>;
  /** The headers of every request to a path that ends in `/probe`, key or not (ADR-0076). */
  probes: IncomingHttpHeaders[];
  /** The unbound echo's port, and every request it received. */
  echo: { port: number; seen: Array<{ url: string; headers: IncomingHttpHeaders }> };
  /**
   * Answer the parked turn request that was offered `tool` with a call to it, then let the stream
   * finish. `tool` is the bare name (`finish`, or a Working tool like `bash`); the Menu's
   * `mcp__jr2__` prefix is matched and emitted for you. Waits for such a request to arrive.
   */
  release(tool: string, args: Record<string, unknown>, opts?: ReleaseOpts): Promise<void>;
  /** Wait until a turn request that was offered `tool` is parked here, and leave it parked: the
   * model is still writing its answer. `tool` is named as in `release`. */
  holding(tool: string): Promise<void>;
  /** Wait until a parked turn request that was offered `tool` closed with no answer: the Harness cut
   * it, which is what an ADR-0024 abort does to the request it ends. */
  cut(tool: string): Promise<void>;
  /** Forget every request, and cut each one that is parked: the next scenario of the worker starts
   * with a model that no run has called (`shared-kind.ts`). */
  reset(): void;
  close(): Promise<void>;
};

/** Which parked request a `release` answers, beyond the offered tool. */
export type ReleaseOpts = {
  /** Text that the request's body holds: an Agent's instructions name the Agent when several Agents
   * share one Menu, as a coder and a reviewer of one Machine do. */
  saying?: string;
  /** How long to wait for such a request, in ms: 90 s by default. A nested Workspace's first Turn
   * comes after its Sandbox is up. */
  ms?: number;
};

/** One turn request, parked with its SSE stream already open (see `release`). */
type Held = {
  call: RecordedCall;
  res: ServerResponse;
  keepalive: NodeJS.Timeout;
  done: boolean;
  /** `release` answered it; a request that is `done` and not `released` was cut by the caller. */
  released?: boolean;
};

/** Every model this endpoint claims to serve. The id is committed in the instance config's
 * `harness.provider.models` too — a custom provider id has no catalog entry, so unset token limits
 * resolve to 0 and leave Compaction no budget (ADR-0036). */
const MODEL_ID = "model-x";

export async function startFakeProvider(opts: {
  /** The leaf this endpoint serves: for the name the pods reach it by. */
  tls: { cert: string; key: string };
  /** The unbound echo's leaf, when it is not `tls`: an IP SAN for the address the pods reach it at. */
  echoTls?: { cert: string; key: string };
  /** The key every request must carry as `Authorization: Bearer <key>`. */
  apiKey: string;
}): Promise<FakeProvider> {
  const calls: RecordedCall[] = [];
  const unauthorized: FakeProvider["unauthorized"] = [];
  const probes: IncomingHttpHeaders[] = [];
  const held: Held[] = [];
  const sockets = new Set<Socket>();
  let seq = 0;

  const server: Server = createServer(opts.tls, (req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => (raw += chunk));
    req.on("end", () => {
      // The PROBE path (ADR-0076): what a confined child sends with a held secret its `workspace()`
      // grants. Recorded before the key check, because what the step asserts is the header the
      // Custodian put on it, not this endpoint's verdict.
      if (req.url?.endsWith("/probe")) {
        probes.push(req.headers);
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("probe\n");
        return;
      }
      // The key or nothing (ADR-0059). A request carries it only if its Custodian swapped the
      // Stand-in for it: a Custodian pod's and the check pod's alike.
      if (req.headers.authorization !== `Bearer ${opts.apiKey}`) {
        unauthorized.push({ url: req.url ?? "", headers: req.headers });
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "no valid key" } }));
        return;
      }
      // Anything that is not a completion is the model LIST (`GET /models`, the first half of the
      // converge preflight). Answered unconditionally: this fake serves exactly one model.
      if (!req.url?.includes("chat/completions")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: MODEL_ID, object: "model" }] }));
        return;
      }

      const body = JSON.parse(raw) as {
        stream?: boolean;
        model?: string;
        tools?: Array<{ function?: { name?: string } }>;
      };
      seq += 1;
      const tools = (body.tools ?? []).map((t) => t.function?.name ?? "?");
      const preflight = isPreflight(tools, raw);
      const call: RecordedCall = {
        tools,
        ...(body.model ? { model: body.model } : {}),
        stream: body.stream === true && !preflight && body.model !== TITLE_MODEL,
        raw,
        seq,
      };
      calls.push(call);

      if (preflight && body.stream === true) {
        // `jr2 up`'s preflight (ADR-0019): one trivial completion that MUST answer with a tool call,
        // proving the endpoint can do tool calling at all. Answered as a stream, as a Turn is.
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        streamToolCall(res, "ping", "{}");
        return;
      }
      if (body.model === TITLE_MODEL) {
        // The model of `titles` (ADR-0031): answered at once, because no step releases it.
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        const chunk = (choice: object): string =>
          `data: ${JSON.stringify({ id: "title", object: "chat.completion.chunk", model: TITLE_MODEL, choices: [{ index: 0, ...choice }] })}\n\n`;
        res.write(chunk({ delta: { role: "assistant", content: SCRIPTED_TITLE }, finish_reason: null }));
        res.end(`${chunk({ delta: {}, finish_reason: "stop" })}data: [DONE]\n\n`);
        return;
      }
      if (!call.stream) {
        // A completion that does not stream: answer whatever single tool it offered.
        answerPreflight(res, call.tools[0] ?? "ping");
        return;
      }

      // A turn request: park it. The Machine is now waiting on a model that has not answered —
      // which is the state every @kind scenario starts a step from.
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const entry: Held = {
        call,
        res,
        // SSE comments: legal, ignored by every parser, and the reason a request can be parked for
        // a minute of `kubectl` steps without any intermediary calling the socket idle.
        keepalive: setInterval(() => res.write(": keepalive\n\n"), 5000),
        done: false,
      };
      held.push(entry);
      res.on("close", () => finish(entry));
    });
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  const port = await new Promise<number>((resolve) => {
    server.listen(0, "0.0.0.0", () => resolve((server.address() as AddressInfo).port));
  });

  // The unbound echo: another port, and its own leaf when the endpoint has a name — a target no
  // held secret is bound to, so the Custodian tunnels to it untouched and whatever the Harness sent
  // is what arrives.
  const echoSeen: FakeProvider["echo"]["seen"] = [];
  const echo: Server = createServer(opts.echoTls ?? opts.tls, (req, res) => {
    echoSeen.push({ url: req.url ?? "", headers: req.headers });
    req.resume();
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("echo\n");
  });
  echo.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  const echoPort = await new Promise<number>((resolve) => {
    echo.listen(0, "0.0.0.0", () => resolve((echo.address() as AddressInfo).port));
  });

  return {
    port,
    calls,
    unauthorized,
    probes,
    echo: { port: echoPort, seen: echoSeen },
    release: async (tool, args, opts = {}) => {
      const wanted = [`mcp__jr2__${tool}`, tool];
      const entry = await until(
        () =>
          held.find(
            (h) =>
              !h.done &&
              h.call.tools.some((t) => wanted.includes(t)) &&
              (opts.saying === undefined || h.call.raw.includes(opts.saying)),
          ),
        // Lazily rendered: what makes a miss debuggable is the menus seen by the TIME IT GAVE UP,
        // not the (usually empty) set at the moment the step started polling. The total request
        // count is in the message because it splits the two failure classes an empty menu list
        // cannot: "the pod never reached this endpoint at all" (0 requests — look at the network
        // and the Custodian pod's logs) vs "requests arrived but no turn ever parked" (preflights
        // only, or a stream that closed early — look at the turn admission).
        () =>
          `a parked turn request offering "${tool}" (menus seen: ${JSON.stringify(held.map((h) => h.call.tools))}; ` +
          `${calls.length} request(s) ever received, ${calls.filter((c) => c.stream).length} streaming)` +
          (opts.saying === undefined ? "" : `, that holds "${opts.saying}"`),
        opts.ms,
      );
      const name = wanted.find((w) => entry.call.tools.includes(w))!;
      entry.released = true;
      streamToolCall(entry.res, name, JSON.stringify(args));
      finish(entry);
    },
    holding: async (tool) => {
      const wanted = [`mcp__jr2__${tool}`, tool];
      await until(
        () => held.find((h) => !h.done && h.call.tools.some((t) => wanted.includes(t))),
        () =>
          `a parked turn request offering "${tool}" (menus seen: ${JSON.stringify(held.map((h) => h.call.tools))}; ` +
          `${calls.length} request(s) ever received)`,
      );
    },
    cut: async (tool) => {
      const wanted = [`mcp__jr2__${tool}`, tool];
      await until(
        () => held.find((h) => h.done && !h.released && h.call.tools.some((t) => wanted.includes(t))),
        () =>
          `a parked turn request offering "${tool}" that the Harness closed with no answer ` +
          `(held: ${JSON.stringify(held.map((h) => ({ tools: h.call.tools, done: h.done, released: h.released ?? false })))})`,
      );
    },
    reset: () => {
      for (const entry of held.splice(0)) {
        if (entry.done) continue;
        finish(entry);
        entry.res.destroy();
      }
      for (const kept of [calls, unauthorized, probes, echoSeen]) kept.length = 0;
    },
    close: async () => {
      for (const entry of held) finish(entry);
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      await new Promise<void>((resolve, reject) => echo.close((err) => (err ? reject(err) : resolve())));
    },
  };
}

/** Mark a parked request settled and stop its keepalive — from `release`, from `close`, and from
 * the socket closing under us (which is what an ADR-0024 abort does to the request it ends). */
function finish(entry: Held): void {
  if (entry.done) return;
  entry.done = true;
  clearInterval(entry.keepalive);
}

/** The non-streaming answer shape of a completion: `choices[0].message.tool_calls`. */
function answerPreflight(res: ServerResponse, toolName: string): void {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      id: `chatcmpl-preflight`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: MODEL_ID,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "call_preflight", type: "function", function: { name: toolName, arguments: "{}" } }],
          },
          finish_reason: "tool_calls",
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }),
  );
}

/** Finish a parked stream as one tool call. The name is the MODEL-FACING one (`mcp__jr2__<tool>`
 * for a Menu pick — `menu-tools.ts` mints it and pi matches on it), and `finish_reason: "tool_calls"` is
 * what makes pi execute rather than end the turn. */
function streamToolCall(res: ServerResponse, name: string, args: string): void {
  const id = `chatcmpl-${Date.now()}`;
  const created = Math.floor(Date.now() / 1000);
  const frame = (delta: unknown, finish_reason: string | null = null, usage?: unknown): void => {
    res.write(
      `data: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created,
        model: MODEL_ID,
        choices: [{ index: 0, delta, finish_reason }],
        ...(usage ? { usage } : {}),
      })}\n\n`,
    );
  };
  frame({ role: "assistant" });
  frame({ tool_calls: [{ index: 0, id: `call_${created}`, type: "function", function: { name, arguments: "" } }] });
  frame({ tool_calls: [{ index: 0, function: { arguments: args } }] });
  frame({}, "tool_calls", { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 });
  res.write("data: [DONE]\n\n");
  res.end();
}

/** Poll until `pick` answers something. Everything here waits on a real pod's real turn loop, so
 * the budget is generous and the failure message carries what WAS seen. */
async function until<T>(pick: () => T | undefined, what: () => string, ms = 90_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const found = pick();
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what()}`);
    await sleep(200);
  }
}
