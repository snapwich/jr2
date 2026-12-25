// The programs that the @kind tier's guest harness steps run in the Sandbox as Workspace code
// (`steps/kind-guest.steps.ts`, ADR-0086): each is the source of `node -e`, in the Sandbox Image's
// own node, as any program of the Agent's uid. Each finds the Turn's `claude` as such a program can:
// by its argv (`--output-format stream-json`, the Agent SDK's) and its env (`ANTHROPIC_BASE_URL`, the
// model host of a guest harness). Its first argument is that base URL: the steps give
// {@link GUEST_BASE_URL}, and a unit test a URL of its own, so that the probe finds only the
// processes that the test made. Not itself: its own argv holds no element `stream-json`.

/** The base URL of the model of a guest harness, in the Sandbox (`GuestModelName`,
 * packages/custodian/internal/proxy/guest_turn.go). */
export const GUEST_BASE_URL = "https://model.jr2.internal";

/** The part of each program that finds the `claude` processes of a guest harness's Turn: `claudes()`
 * gives each one's pid and env. */
const FIND_CLAUDE = `
const fs = require("fs");
const baseUrl = process.argv[1];
if (!baseUrl) throw new Error("the probe's first argument is the base URL of the model of a guest harness");
const claudes = () => {
  const found = [];
  for (const pid of fs.readdirSync("/proc")) {
    if (!/^\\d+$/.test(pid) || pid === String(process.pid)) continue;
    try {
      if (!fs.readFileSync("/proc/" + pid + "/cmdline", "utf8").split("\\0").includes("stream-json")) continue;
      const env = fs.readFileSync("/proc/" + pid + "/environ", "utf8").split("\\0");
      if (env.includes("ANTHROPIC_BASE_URL=" + baseUrl)) found.push({ pid: Number(pid), env });
    } catch {}
  }
  return found;
};
`;

/**
 * Workspace code that takes the Turn's token from the env of `claude`, as any program of the Agent's
 * uid can (ADR-0086's Consequences), keeps it in a file of the Sandbox, and calls
 * the model host with it. Its argv: the base URL, the mode, the Turn's model, a model that the Turn
 * does not admit, and the type of a server tool.
 *
 * - `live`: one call that the Turn admits (`count_tokens`, which `proxy` does not count as usage),
 *   and three that `proxy` refuses: another model, another path, a server tool.
 * - `after`: one call of the Turn's model with the token that it kept.
 *
 * It prints one JSON object: each call's status and body by its name, or `{ error }`. The token
 * stays in the Sandbox, in `e2e-guest-token` of the temp folder (`TMPDIR`, else `/tmp`).
 */
export const TOKEN_PROBE = `${FIND_CLAUDE}
const [mode, model, other, serverTool] = process.argv.slice(2);
const file = require("path").join(require("os").tmpdir(), "e2e-guest-token");
let token;
if (mode === "live") {
  const key = claudes().flatMap((c) => c.env).find((e) => e.startsWith("ANTHROPIC_API_KEY="));
  if (!key) {
    console.log(JSON.stringify({ error: "no claude process with a token" }));
    process.exit(0);
  }
  token = key.slice("ANTHROPIC_API_KEY=".length);
  fs.writeFileSync(file, token, { mode: 0o600 });
} else token = fs.readFileSync(file, "utf8");
const messages = [{ role: "user", content: "hi" }];
const call = async (path, method, body) => {
  try {
    const r = await fetch(baseUrl + path, {
      method,
      headers: { "x-api-key": token, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30000),
    });
    return { status: r.status, body: await r.text() };
  } catch (e) {
    return { error: String(e.cause?.code ?? e) };
  }
};
(async () => {
  const out = {};
  if (mode === "live") {
    out.admitted = await call("/v1/messages/count_tokens", "POST", { model, messages });
    out.model = await call("/v1/messages", "POST", { model: other, max_tokens: 16, messages });
    out.path = await call("/v1/models", "GET");
    out.serverTool = await call("/v1/messages", "POST", {
      model,
      max_tokens: 16,
      messages,
      tools: [{ type: serverTool, name: "web_search" }],
    });
  } else {
    out.after = await call("/v1/messages", "POST", { model, max_tokens: 16, messages });
  }
  console.log(JSON.stringify(out));
})();
`;

/** Workspace code that kills each `claude` of a guest harness's Turn with SIGKILL, as the kernel can
 * kill it (ADR-0061). Its argv: the base URL. It prints the pids that it killed, as a JSON list. */
export const KILL_PROBE = `${FIND_CLAUDE}
const killed = [];
for (const { pid } of claudes()) {
  try {
    process.kill(pid, "SIGKILL");
    killed.push(pid);
  } catch {}
}
console.log(JSON.stringify(killed));
`;
