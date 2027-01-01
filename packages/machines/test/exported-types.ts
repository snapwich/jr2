// `pnpm typecheck` is the test. This package has `declaration: true`, so the compiler must be able to name the
// type of each export here: the parts that a package of Machines can share. When no entry point of
// @jr2/orchestrator exports a type that it needs, the export is TS2742.

import {
  arg,
  basic,
  bearer,
  command,
  defineEvent,
  dispatch,
  http,
  jr2Setup,
  mcp,
  open,
  pool,
  push,
  query,
  script,
  secret,
  source,
  text,
  worktree,
} from "@jr2/orchestrator";
import { fromPromise } from "xstate";
import { z } from "zod";

export const token = secret("tracker");
export const openToken = secret(open);
export const auth = bearer(token);
export const openAuth = bearer(openToken);
export const login = basic("jr2", token);
export const header = text`token ${token}`;
export const who = arg("who");
export const publish = push({ pin: true });
export const verify = script(async () => "ok", { input: z.object({ suite: z.string() }), output: z.string() });
export const pinned = script(async () => "ok", { output: z.string(), pin: true });
export const page = http({ method: "GET", url: "https://api.example.com/pages", idempotent: true });
export const post = http({
  method: "POST",
  url: "https://api.example.com/pages",
  auth: bearer(token),
  input: z.object({ title: z.string() }),
  output: z.object({ id: z.string() }),
  request: ({ title }) => ({ json: { title } }),
});
export const openPage = http({ method: "GET", url: open });
export const openPost = http({ method: "POST", url: "https://api.example.com/pages", auth: bearer(openToken) });
export const openBoth = http({
  method: "POST",
  url: open,
  auth: bearer(openToken),
  headers: { "x-key": text`${openToken}` },
});
export const openStart = dispatch("other", { target: open });
export const checks = command(["check"], {
  pin: true,
  files: [{ to: "a.txt", from: "a.txt", sha256: "a".repeat(64) }],
  output: z.string(),
});
export const openBothCommand = command(open, { worktree: false, secrets: { TOKEN: openToken } });
export const tests = command(["npm", "test"]);
export const deploy = command(["deploy", arg("where")], { worktree: false, secrets: { TOKEN: token } });
export const openCommand = command(open, { timeout: "5m" });
export const cut = worktree();
export const issue = mcp.read("tracker", "issue://1", { idempotent: true });
export const comment = mcp.call("tracker", "comment", { input: z.object({ text: z.string() }) });
export const openCall = mcp.call(open, open);
export const prompt = mcp.prompt("tracker", "triage");
export const next = dispatch("other");
export const count = query(async () => 1, { output: z.number(), uses: { page } });
export const find = query(async () => 1, { input: z.object({ id: z.string() }), output: z.number(), uses: { page } });

const worker = jr2Setup({ types: {} as { input: { id: string }; output: string } }).createMachine({
  initial: "done",
  states: { done: { type: "final" } },
  output: ({ event }) => event.type,
});

export const machine = pool(worker, {
  id: "tickets",
  source: source<{ id: string }>({
    next: fromPromise(async () => null),
    wake: defineEvent({ name: "changed", description: "Look again.", audience: "external", input: z.object({}) }),
  }),
  itemId: (ticket: { id: string }) => ticket.id,
  cap: 1,
});
