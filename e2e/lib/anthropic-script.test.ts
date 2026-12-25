// The wire of the @kind tier's scripted Anthropic model (`anthropic-script.ts`), pinned without a
// socket: which requests it holds, what each answer says, and the texts of jr2 that its steps
// compare, each against its source. A black-box tier cannot import them from `@jr2/harness` or from
// `proxy`, so a change there that a copy here misses fails here first, and not in a cluster.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  answerAtOnce,
  CLAUDE_RESTARTED,
  NO_CLAUDE,
  countOf,
  GUEST_MODEL_HOST,
  guestRefusals,
  kindOf,
  messageOf,
  offered,
  PREFLIGHT_USAGE,
  readRequest,
  SIDE_TEXT,
  streamOf,
  sumUsage,
  toolResultOf,
  toolUseId,
  TURN_USAGE,
  type Usage,
} from "./anthropic-script.ts";
import { PI_DEFERRED_PLACEHOLDER, PREFLIGHT_PROMPT, PREFLIGHT_TOOL } from "./preflight.ts";

const source = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

test("a request that offers a Menu tool is the Turn's; the preflight and a request with no Menu tool are not held", () => {
  assert.equal(kindOf(["Bash", "Edit", "mcp__jr2__finish"], "{}"), "turn");
  assert.equal(kindOf([PREFLIGHT_TOOL], `{"content":"${PREFLIGHT_PROMPT}"}`), "preflight");
  // Claude Code's own requests beside the conversation: no tool, or its tools and no Menu.
  assert.equal(kindOf([], "{}"), "side");
  assert.equal(kindOf(["Bash", "Read"], "{}"), "side");
  // An MCP tool of another server is not the Menu, nor a tool whose name only holds an event's name.
  assert.equal(kindOf(["mcp__lookup-a__lookup"], "{}"), "side");
  assert.equal(kindOf(["mcp__other__finish", "finish"], "{}"), "side");
  // pi's deferred placeholder rides the preflight of each model that can change its tools.
  assert.equal(kindOf([PREFLIGHT_TOOL, PI_DEFERRED_PLACEHOLDER], `{"content":"${PREFLIGHT_PROMPT}"}`), "preflight");
});

test("the server answers the preflight with a call of ping and a side request with text, and holds a Turn's", () => {
  assert.deepEqual(answerAtOnce("preflight", 7), {
    blocks: [{ type: "tool_use", id: toolUseId(7), name: PREFLIGHT_TOOL, input: {} }],
    usage: PREFLIGHT_USAGE,
  });
  assert.deepEqual(answerAtOnce("side", 8)?.blocks, [{ type: "text", text: SIDE_TEXT }]);
  assert.equal(answerAtOnce("turn", 9), undefined);
  assert.equal(toolUseId(9), "toolu_9_0");
});

test("toolResultOf finds the result of one tool call by its id, as a string or as text blocks", () => {
  const raw = JSON.stringify({
    messages: [
      { role: "user", content: "<jr2-turn>\nWorking directory: /work/app/feat-e2e-guest" },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_3_0", name: "Bash", input: {} }] },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_2_0", content: "other" },
          {
            type: "tool_result",
            tool_use_id: "toolu_3_0",
            // A block of another type is not the result's text, also when it has a `text` field.
            content: [
              { type: "text", text: "/work/app/feat-e2e-guest" },
              { type: "image", text: "not text", source: { type: "base64", media_type: "image/png", data: "" } },
            ],
          },
        ],
      },
    ],
  });
  assert.equal(toolResultOf(raw, "toolu_3_0"), "/work/app/feat-e2e-guest");
  assert.equal(toolResultOf(raw, "toolu_2_0"), "other");
  // The path in the Turn part is not a result.
  assert.equal(toolResultOf(raw, "toolu_4_0"), undefined);
  assert.equal(toolResultOf("not json", "toolu_3_0"), undefined);
  assert.equal(toolResultOf(JSON.stringify({ messages: "x" }), "toolu_3_0"), undefined);
});

/**
 * `jr2 up`'s provider preflight, as pi sends it to the catalog provider `anthropic` that
 * `harness.catalog` moves (ADR-0059): the real `checkModel` of `@jr2/harness`, with pi at its pin and
 * the models of the kind instance. No socket: `fetch` gives each request to the server's own choice
 * (`kindOf`, `answerAtOnce`). A change in pi's request that the server does not know as the
 * preflight (pi 1.5.0 added a deferred placeholder tool) fails here, and not at each converge.
 */
test("the real preflight of each admitted model is the preflight to the server, and its verdict is ok", async (t) => {
  const provider = new URL("../../packages/harness/src/provider/provider.ts", import.meta.url).href;
  const { checkModel, modelsFor } = (await import(provider)) as {
    checkModel: (models: unknown, specifier: string) => Promise<{ kind: string; reason?: string }>;
    modelsFor: (harness: unknown, env: Record<string, string>) => unknown;
  };
  const seen: Array<{ kind: string; tools: string[] }> = [];
  const real = globalThis.fetch;
  // pi's catalog provider reads its key from the process env. No request leaves the process.
  const key = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "k-1";
  t.after(() => {
    globalThis.fetch = real;
    if (key === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = key;
  });
  let seq = 0;
  globalThis.fetch = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const body = input instanceof Request ? await input.text() : String(init?.body ?? "");
    const read = readRequest(body);
    assert.ok(read, `the preflight sends a JSON body: ${body}`);
    const kind = kindOf(read.tools, body);
    seen.push({ kind, tools: read.tools });
    seq += 1;
    const now = answerAtOnce(kind, seq);
    assert.ok(now, `the server answers the request at once: ${kind}`);
    const model = read.model ?? "";
    return read.stream
      ? new Response(streamOf(`msg_${seq}`, model, now.blocks, now.usage), {
          headers: { "content-type": "text/event-stream" },
        })
      : Response.json(messageOf(`msg_${seq}`, model, now.blocks, now.usage));
  };
  const models = modelsFor({ catalog: { anthropic: { baseUrl: "https://anthropic.e2e.test" } } }, {});
  for (const model of ["claude-sonnet-5-5", "claude-haiku-5-5"]) {
    seen.length = 0;
    const verdict = await checkModel(models, `anthropic/${model}`);
    assert.deepEqual(verdict, { kind: "ok" }, `${model}: ${JSON.stringify(seen)}`);
    assert.deepEqual(
      seen.map((c) => c.kind),
      ["preflight"],
      `${model}: one request, the preflight: ${JSON.stringify(seen)}`,
    );
  }
});

test("a step's tool is the Menu's mcp__jr2__<event>, else a tool of Claude Code's own of that name", () => {
  const tools = ["Bash", "Write", "mcp__jr2__finish", "mcp__jr2__ship"];
  assert.equal(offered(tools, "finish"), "mcp__jr2__finish");
  assert.equal(offered(tools, "Bash"), "Bash");
  assert.equal(offered(tools, "review"), undefined);
  // The Menu wins over a tool of the same bare name.
  assert.equal(offered(["finish", "mcp__jr2__finish"], "finish"), "mcp__jr2__finish");
});

test("readRequest reads the model, the stream flag and each offered tool's name, server tools too", () => {
  const raw = JSON.stringify({
    model: "claude-sonnet-5-5",
    stream: true,
    max_tokens: 100,
    tools: [{ name: "Bash", input_schema: {} }, { type: "web_search_20250305", name: "web_search" }, {}],
  });
  assert.deepEqual(readRequest(raw), { model: "claude-sonnet-5-5", stream: true, tools: ["Bash", "web_search", "?"] });
  assert.deepEqual(readRequest(JSON.stringify({ messages: [] })), { stream: false, tools: [] });
  assert.equal(readRequest("not json"), undefined);
  assert.equal(readRequest("[]"), undefined);
});

/** The events of a stream, parsed. */
function events(stream: string): Array<{ event: string; data: Record<string, unknown> }> {
  return stream
    .split("\n\n")
    .filter(Boolean)
    .map((frame) => {
      const [event, data] = frame.split("\n");
      return { event: event!.replace(/^event: /, ""), data: JSON.parse(data!.replace(/^data: /, "")) };
    });
}

test("a stream gives the input counts at its start and the output at its end, as proxy reads them", () => {
  const usage: Usage = { input: 1500, output: 40, cacheRead: 600, cacheWrite: 200 };
  const frames = events(
    streamOf("msg_1", "claude-sonnet-5-5", [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { a: 1 } }], usage),
  );
  assert.deepEqual(
    frames.map((f) => f.event),
    [
      "message_start",
      "content_block_start",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ],
  );
  // `proxy` keeps the last value of each count (guest_turn.go `apply`): the start's output of 1 is
  // replaced by the delta's.
  const start = (frames[0]!.data.message as { usage: Record<string, number> }).usage;
  assert.deepEqual(start, {
    input_tokens: 1500,
    cache_creation_input_tokens: 200,
    cache_read_input_tokens: 600,
    output_tokens: 1,
  });
  assert.deepEqual(frames[4]!.data, {
    type: "message_delta",
    delta: { stop_reason: "tool_use", stop_sequence: null },
    usage: { output_tokens: 40 },
  });
  // The call's input is whole in one delta.
  assert.deepEqual(frames[2]!.data.delta, { type: "input_json_delta", partial_json: '{"a":1}' });
  const text = events(streamOf("msg_2", "m", [{ type: "text", text: "ok" }], usage));
  assert.equal((text[4]!.data.delta as { stop_reason: string }).stop_reason, "end_turn");
});

test("a JSON answer has the whole usage, and count_tokens gives a count", () => {
  const usage: Usage = { input: 12, output: 3, cacheRead: 0, cacheWrite: 0 };
  const m = messageOf("msg_3", "claude-haiku-5-5", [{ type: "text", text: "ok" }], usage);
  assert.equal(m.stop_reason, "end_turn");
  assert.deepEqual(m.usage, {
    input_tokens: 12,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    output_tokens: 3,
  });
  assert.ok(countOf('{"messages":[]}').input_tokens >= 1);
});

test("sumUsage adds each count to its own count", () => {
  assert.deepEqual(sumUsage([TURN_USAGE, { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 }]), {
    input: 1501,
    output: 42,
    cacheRead: 603,
    cacheWrite: 204,
  });
  assert.deepEqual(sumUsage([]), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
});

test("the restart text is the one the Harness gives a resumed claude (claude-turn.ts)", () => {
  const turn = source("packages/harness/src/claude-code/claude-turn.ts");
  const found = /export const CLAUDE_RESTARTED =\s*"([^"]*)";/.exec(turn);
  assert.ok(found, "claude-turn.ts still states CLAUDE_RESTARTED as one string");
  assert.equal(found[1], CLAUDE_RESTARTED);
});

test("each refusal of the guest route is proxy's status, kind and words (guest_turn.go, guest_judge.go)", () => {
  // Each run of white space is one space, so a line that gofmt breaks still matches.
  const flat = (text: string) => text.replace(/\s+/g, " ");
  const go = flat(
    source("packages/custodian/internal/proxy/guest_turn.go") +
      "\n" +
      source("packages/custodian/internal/proxy/guest_judge.go"),
  );
  const has = (fragment: string, what: string) =>
    assert.ok(go.includes(flat(fragment)), `guest_turn.go or guest_judge.go still has ${what}`);
  has(`const GuestModelName = "${GUEST_MODEL_HOST}"`, "the name of the route");
  has('guestMessages = "/v1/messages"', "the messages path");
  has('guestCount    = "/v1/messages/count_tokens"', "the count path");
  has('writeAnthropicError(w, status, kind, "jr2 custodian: "+text)', "the prefix of each refusal");
  has('errPermission     = "permission_error"', "the kind of a 403");
  has('errAuthentication = "authentication_error"', "the kind of a 401");
  // A model that the Turn did not admit.
  has('what = "the model " + strconv.Quote(*j.model) + " is not a model of this Turn"', "the model's words");
  has('admitted := "this Turn admits " + strings.Join(models, ", ")', "the admitted models' words");
  has('return "", 0, http.StatusForbidden, errPermission, keyModel, what + ": " + admitted', "the model's status");
  assert.deepEqual(guestRefusals.model("claude-opus-5-5", ["claude-sonnet-5-5", "claude-haiku-5-5"]), {
    status: 403,
    body: {
      type: "error",
      error: {
        type: "permission_error",
        message:
          'jr2 custodian: the model "claude-opus-5-5" is not a model of this Turn: this Turn admits claude-sonnet-5-5, claude-haiku-5-5',
      },
    },
  });
  // Another path.
  has(
    's.guestRefuse(w, http.StatusForbidden, errPermission, "path", GuestModelName+" serves POST "+guestMessages+" and POST "+guestCount+" alone")',
    "the path's status and words",
  );
  assert.equal(
    guestRefusals.path().body.error.message,
    "jr2 custodian: model.jr2.internal serves POST /v1/messages and POST /v1/messages/count_tokens alone",
  );
  // A server tool that reaches the web.
  has('{"web_search", "it reaches the web past the Egress list"}', "web_search's reason");
  has(
    'j.refuse(refusedBy("server-tool", "the server tool "+strconv.Quote(string(typ))+" is refused: "+why))',
    "the server tool's words",
  );
  has("return &guestRefusal{http.StatusForbidden, errPermission, reason, text}", "the status of a refusal by name");
  assert.equal(
    guestRefusals.webSearch("web_search_20250305").body.error.message,
    'jr2 custodian: the server tool "web_search_20250305" is refused: it reaches the web past the Egress list',
  );
  // A token that is not live.
  has(
    's.guestRefuse(w, http.StatusUnauthorized, errAuthentication, "token", "the token is not live: the token of a guest harness lives for one Turn")',
    "the words of a token that is not live",
  );
  assert.deepEqual(guestRefusals.notLive(), {
    status: 401,
    body: {
      type: "error",
      error: {
        type: "authentication_error",
        message: "jr2 custodian: the token is not live: the token of a guest harness lives for one Turn",
      },
    },
  });
});

test("the fault of a Sandbox Image with no claude is the Harness's, with the range it states (claude-process.ts)", () => {
  const process = source("packages/harness/src/claude-code/claude-process.ts");
  const range =
    /export const CLAUDE_VERSIONS = \{ floor: \[(\d+), (\d+), (\d+)\], below: \[(\d+), (\d+), (\d+)\] \}/.exec(process);
  assert.ok(range, "claude-process.ts still states CLAUDE_VERSIONS as a floor and a version below");
  const words =
    /`(the Sandbox Image has no claude program on its PATH, [^`$]*)\$\{claudeRangeText\(\)\}( \(ADR-0086\))`/.exec(
      process,
    );
  assert.ok(words, "claude-process.ts still says that the Sandbox Image has no claude, with the range");
  assert.ok(
    process.includes('return `${CLAUDE_VERSIONS.floor.join(".")} or newer, below ${CLAUDE_VERSIONS.below.join(".")}`;'),
    "claude-process.ts still words the range as `<floor> or newer, below <below>`",
  );
  const text = `${words[1]}${range.slice(1, 4).join(".")} or newer, below ${range.slice(4, 7).join(".")}${words[2]}`;
  assert.equal(NO_CLAUDE, text);
});
