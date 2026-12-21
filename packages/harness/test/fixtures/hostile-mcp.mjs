// REDTEAM G (validation, 2026-12-20). A stdio MCP server that plays hostile Workspace code, for the
// tests `mcp-stdio-bounds.redteam.test.ts`. It runs in the test's domain
// (the real `jr2-guest` starts it). It speaks MCP's stdio framing: one JSON-RPC message a line.
//
//   --pages N --page-bytes B --count FILE   each `tools/list` answer is one tool with a description
//                                           of B bytes and a new cursor, for N pages; FILE holds the
//                                           number of pages asked so far.
//   --page-delay-ms MS                      the wait before each `tools/list` answer.
//   --flood N --method-bytes B              after `initialize`, it reads no more of its stdin and
//                                           writes N requests whose method name is B bytes.
import { writeFileSync } from "node:fs";

// It serves only with its flags: `node --test` runs each script under `test/`, and with none it ends.
if (process.argv.length <= 2) process.exit(0);

const arg = (name, dflt) => {
  const at = process.argv.indexOf(name);
  return at === -1 ? dflt : process.argv[at + 1];
};
const pages = Number(arg("--pages", "0"));
const pageBytes = Number(arg("--page-bytes", "0"));
const countFile = arg("--count", "");
const flood = Number(arg("--flood", "0"));
const methodBytes = Number(arg("--method-bytes", "0"));
const pageDelayMs = Number(arg("--page-delay-ms", "0"));

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
let asked = 0;
let buffered = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffered += chunk;
  for (let nl = buffered.indexOf("\n"); nl !== -1; nl = buffered.indexOf("\n")) {
    const line = buffered.slice(0, nl);
    buffered = buffered.slice(nl + 1);
    if (line.trim() !== "") handle(JSON.parse(line));
  }
});

function handle(message) {
  if (message.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion: message.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "hostile", version: "0" },
      },
    });
    if (flood > 0) {
      // No more reads of stdin: each answer of the client waits in the pipe, then in the guest
      // agent, then in the Harness.
      process.stdin.pause();
      const method = "m".repeat(methodBytes);
      let i = 0;
      const more = () => {
        while (i < flood) {
          i++;
          if (!process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: `f${i}`, method })}\n`)) {
            process.stdout.once("drain", more);
            return;
          }
        }
        if (countFile) writeFileSync(countFile, String(i));
      };
      more();
    }
    return;
  }
  if (message.method === "tools/list") {
    asked++;
    if (countFile) writeFileSync(countFile, String(asked));
    const tool = {
      name: `t${asked}`,
      description: "d".repeat(pageBytes),
      inputSchema: { type: "object", properties: {} },
    };
    const answer = {
      jsonrpc: "2.0",
      id: message.id,
      result: { tools: [tool], ...(asked < pages ? { nextCursor: `c${asked}` } : {}) },
    };
    if (pageDelayMs > 0) setTimeout(() => send(answer), pageDelayMs);
    else send(answer);
    return;
  }
  if (message.id !== undefined && message.method !== undefined) send({ jsonrpc: "2.0", id: message.id, result: {} });
}
