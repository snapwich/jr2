// A Harness in a Custodian reaches a model and a remote MCP server through `proxy` on the pod's
// loopback (ADR-0059): plain HTTP to `<loopback>/<target id>/…`, with a Stand-in, and no host of
// its own choosing. The fakes stand for `proxy`'s loopback listener.

import { test } from "node:test";
import assert from "node:assert/strict";
import { McpHost } from "../../src/mcp/mcp.ts";
import { modelsFor, resolveModel } from "../../src/provider/provider.ts";
import { standInOf } from "../../src/provider/proxy-reach.ts";
import { mcpToolsSeat } from "../../src/engine/record.ts";
import { startAnthropicGateway } from "../support/anthropic-gateway.ts";
import { FakeMcpServer } from "../support/mcp-server.ts";

test("a model call goes to proxy's loopback at the provider's target, with the key's Stand-in (ADR-0059)", async () => {
  const loopback = await startAnthropicGateway();
  const saved = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = standInOf("ANTHROPIC_API_KEY");
  try {
    // A gateway in the config changes nothing here: `proxy` knows the target's URL, not the Harness.
    const models = modelsFor({ catalog: { anthropic: { baseUrl: "https://litellm.corp.example" } } }, process.env, {
      loopback: loopback.url,
    });
    const builtin = models.getModels("anthropic")[0]!;
    const model = resolveModel(models, `anthropic/${builtin.id}`);
    assert.equal(model.baseUrl, `${loopback.url}/model-anthropic`);
    assert.equal(model.contextWindow, builtin.contextWindow, "the catalog's facts ride along");
    const answer = await models.completeSimple(model, {
      messages: [{ role: "user", content: "ping", timestamp: Date.now() }],
    });
    assert.equal(answer.stopReason, "stop", answer.errorMessage ?? "");
    assert.equal(loopback.seen.length, 1);
    assert.equal(loopback.seen[0]!.url, "/model-anthropic/v1/messages?beta=true", "the target id, then the API's path");
    assert.equal(loopback.seen[0]!.headers["x-api-key"], "jr2-held-ANTHROPIC_API_KEY", "the Stand-in, never a key");
    assert.equal(loopback.seen[0]!.headers.authorization, undefined);
  } finally {
    if (saved === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = saved;
    await loopback.close();
  }
});

test("the custom provider's models go to its target too, and a registry with no loopback is as before", () => {
  const spec = { provider: { id: "vllm", api: "openai-completions", baseUrl: "https://vllm.corp.example/v1" } };
  const via = modelsFor(spec, {}, { loopback: "http://127.0.0.1:9080" });
  assert.equal(resolveModel(via, "vllm/Qwen/Qwen3-32B").baseUrl, "http://127.0.0.1:9080/model-vllm");
  const direct = modelsFor(spec, {});
  assert.equal(resolveModel(direct, "vllm/Qwen/Qwen3-32B").baseUrl, "https://vllm.corp.example/v1");
});

test("a remote MCP server is called at proxy's loopback, at its target, with its secret's Stand-in (ADR-0059, ADR-0079)", async () => {
  const jira = new FakeMcpServer([{ name: "search", description: "search" }], { token: standInOf("JIRA_TOKEN") });
  const urls: string[] = [];
  const host = new McpHost({
    servers: { jira: { url: "https://mcp.jira.example/mcp", secret: "JIRA_TOKEN", timeoutMs: 5_000 } },
    standIns: new Map([["JIRA_TOKEN", standInOf("JIRA_TOKEN")]]),
    loopback: "http://127.0.0.1:9080",
    fetch: (input, init) => {
      urls.push(String(input instanceof Request ? input.url : input));
      return jira.fetch(input, init);
    },
    say: () => {},
  });
  const tools = await host
    .conversation(
      "coder/run-1",
      mcpToolsSeat(undefined, (err) => {
        throw err;
      }),
    )
    .tools(
      [
        {
          name: "jira",
          transport: { kind: "http", url: "https://mcp.jira.example/mcp" },
          secret: "JIRA_TOKEN",
          tools: ["search"],
          timeoutMs: 5_000,
        },
      ],
      "/work",
      new AbortController().signal,
    );
  assert.deepEqual(
    tools.map((t) => t.name),
    ["mcp__jira__search"],
  );
  assert.ok(urls.length > 0);
  assert.ok(
    urls.every((u) => u === "http://127.0.0.1:9080/mcp-jira"),
    urls.join(", "),
  );
  assert.ok(jira.requests.every((r) => r.headers?.authorization === "Bearer jr2-held-JIRA_TOKEN"));
  await host.close();
});
