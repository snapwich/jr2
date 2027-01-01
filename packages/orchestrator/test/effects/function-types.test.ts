// The types of the authoring surface of Scripts and Queries, and the new options of `command`, `http` and `mcp`
// (ADR-0067, ADR-0090). `tsc` is the test: the code below never runs, because not all of it is built.

import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import type { InputFrom, OutputFrom } from "xstate";
import { gate } from "../../src/authoring/gate.ts";
import { source } from "../../src/authoring/pool.ts";
import { jr2Setup } from "../../src/authoring/setup.ts";
import type { WorkspaceHandles } from "../../src/authoring/workspace.ts";
import { defineEvent } from "../../src/turns/define-event.ts";
import { command } from "../../src/effects/command-effect.ts";
import { arg, fileAt } from "../../src/effects/effect.ts";
import { file, secret } from "../../src/effects/http-parts.ts";
import { http } from "../../src/effects/http-effect.ts";
import { mcp } from "../../src/effects/mcp-effect.ts";
import { open } from "../../src/turns/open.ts";
import { faultOf, passed, returnedOf } from "../../src/effects/outcome.ts";
import { CallError, query, retry, type Calls } from "../../src/effects/query-effect.ts";
import { script } from "../../src/effects/script-effect.ts";
import type { AnyWorktreePath } from "../../src/effects/worktree.ts";

type Same<A, B> = (<X>() => X extends A ? 1 : 2) extends <X>() => X extends B ? 1 : 2 ? true : false;
const same = <A, B>(_: Same<A, B>) => {};

const Verdict = z.object({ verdict: z.enum(["red", "green"]) });

export function scripts() {
  const verify = script(
    async ($, { version }) => {
      const pkg = await $({ nothrow: true, maxOutput: "4Mi" })`npm pkg get version ${["--json"]}`;
      if (!pkg.ok) throw new Error(pkg.stderr);
      const bytes: Uint8Array = await $.read("a.bin", { bytes: true });
      const text: string = await $.read("a.txt");
      await $.write("b.txt", text + bytes.length);
      await $.exec(["git", "add", "b.txt"], { timeout: "1m" });
      // @ts-expect-error a result of a program is no argument: write its stdout
      await $`echo ${pkg}`;
      return { verdict: version === pkg.stdout ? "green" : "red" };
    },
    { input: z.object({ version: z.string() }), output: Verdict },
  );
  same<InputFrom<typeof verify>, { version: string } & { worktree?: AnyWorktreePath }>(true);
  const pinned = script(async ($, { sha }) => ({ verdict: sha === $.cwd ? "red" : "green" }), {
    output: Verdict,
    pin: true,
  });
  same<InputFrom<typeof pinned>["sha"], string>(true);
  // @ts-expect-error a pinned Script needs the commit
  same<InputFrom<typeof pinned>, { worktree: AnyWorktreePath }>(true);
  same<InputFrom<typeof pinned>["worktree"], AnyWorktreePath>(true);
  script(async ($) => {
    // @ts-expect-error a Script holds no secret
    await $({ env: { NPM_TOKEN: secret("npm") } })`npm publish`;
    return { verdict: "green" };
  }, options);
  // @ts-expect-error no schema reads the input whose type the function states
  script(async (_$, { version }: { version: string }) => ({ verdict: version ? "red" : "green" }), options);
  // @ts-expect-error the same with a pin
  script(async (_$, { version }: { version: string }) => ({ verdict: version ? "red" : "green" }), pinning);
  script(async (_$, { sha }: { sha: string }) => ({ verdict: sha ? "red" : "green" }), pinning);
  script(async (_$, { a }: { a: number }) => ({ verdict: a ? "red" : "green" }), {
    ...options,
    input: z.object({ a: z.number() }),
  });
  // The state gives what the schema reads, and the function gets what the schema gives.
  const paged = script(async (_$, { page, n }) => ({ verdict: page + n > 1 ? "red" : "green" }), {
    output: Verdict,
    input: z.object({ page: z.number().default(1), n: z.string().transform(Number) }),
  });
  same<InputFrom<typeof paged>["page"], number | undefined>(true);
  same<InputFrom<typeof paged>["n"], string>(true);
  // @ts-expect-error a function returns a value
  script(async () => {}, { output: z.void() });
  // @ts-expect-error a function returns a value
  script(async () => undefined, { output: z.undefined() });
  script(
    async ($) => {
      const argv = ["git", "status"];
      await $.exec(argv);
      return { verdict: "red" };
    },
    { output: Verdict.optional() },
  );
  // @ts-expect-error the schema takes no value too, and a function returns one
  script(async () => undefined, { output: Verdict.optional() });
  // @ts-expect-error the Workspace states the image
  script(green, { output: Verdict, pin: true, image: "node:24" });
  // @ts-expect-error a Script has no Effects
  script(green, { output: Verdict, uses: {} });
  // @ts-expect-error a Script holds no secret
  script(green, { output: Verdict, secrets: { NPM_TOKEN: secret("npm") } });
  // @ts-expect-error the value does not agree with the `output` schema
  script(async () => ({ verdict: "blue" }), { output: Verdict });
  // @ts-expect-error `output` is required
  script(async () => 1, {});
  const output = {} as OutputFrom<typeof verify>;
  if (passed(output)) same<typeof output.value, { verdict: "red" | "green" }>(true);
  same<ReturnType<typeof returnedOf<typeof output>>, { verdict: "red" | "green" } | undefined>(true);
  if (output.outcome === "threw" || output.outcome === "invalid") same<typeof output.message, string>(true);
  if (output.outcome === "unknown") same<typeof output.reason, string>(true);
  // @ts-expect-error only `returned` has a value
  if (output.outcome === "timeout") return output.value;
  same<ReturnType<typeof faultOf>, string | undefined>(true);
  return faultOf(output);
}
const options = { output: Verdict };
const pinning = { output: Verdict, pin: true } as const;
const green = async () => ({ verdict: "green" }) as const;

/** The state of a Script gives the Worktree under a body with Repo Slots, and that of a Query gives none. */
export function states() {
  const verify = script(green, { output: Verdict, input: z.object({ version: z.string() }) });
  const uses = { runs: http({ method: "GET", url: "https://example.com", idempotent: true }) };
  const ci = query(green, { output: Verdict, uses, input: z.object({ path: z.string() }) });
  const withSlots = jr2Setup({
    types: {} as { context: { workspace: WorkspaceHandles<"app"> } },
    actors: { verify, ci },
  });
  withSlots.createMachine({
    context: {} as never,
    invoke: {
      src: "verify",
      input: ({ context }) => ({ version: "1", worktree: `${context.workspace.repos.app}/default` }),
    },
  });
  withSlots.createMachine({
    context: {} as never,
    // The `path` of a Query is the author's own key.
    invoke: { src: "ci", input: { path: "docs/a.md" } },
  });
  withSlots.createMachine({
    context: {} as never,
    // @ts-expect-error the Script names no Worktree
    invoke: { src: "verify", input: () => ({ version: "1" }) },
  });
  jr2Setup({ actors: { verify } }).createMachine({ invoke: { src: "verify", input: () => ({ version: "1" }) } });
}

/** What a look and a Source read with. */
export function readsOf() {
  const uses = { runs: http({ method: "GET", url: "https://example.com", idempotent: true }) };
  const ci = query(green, { output: Verdict, uses, input: z.object({ sha: z.string() }) });
  const verify = script(green, { output: Verdict, idempotent: true });
  gate({
    meta: z.object({ sha: z.string() }),
    delivers: [approve],
    look: {
      read: ci,
      input: ({ sha }) => ({ sha }),
      until: (out) => (returnedOf(out)?.verdict === "green" ? { type: "approve" } : undefined),
    },
  });
  // @ts-expect-error a Script is no read of a look
  gate({ delivers: [approve], look: { read: verify, input: () => ({}), until: () => undefined } });
  const list = query(async () => [{ id: "a" }], { output: z.array(z.object({ id: z.string() })), uses });
  source({ read: list, items: (out) => returnedOf(out) ?? [] });
  // @ts-expect-error a Script is no read of a Source
  source({ read: verify, items: () => [{ id: "a" }] });
}
const approve = defineEvent({ name: "approve", input: z.object({}) });

export function queries() {
  const runs = http({
    method: "GET",
    url: "https://api.github.com/repos",
    idempotent: true,
    input: z.object({ sha: z.string(), page: z.number() }),
    request: ({ sha, page }) => ({ query: { sha, page: String(page) } }),
    output: z.object({ total: z.number() }),
  });
  const raw = http({ method: "GET", url: "https://example.com", idempotent: true });
  const search = http({ method: "POST", url: "https://example.com", reads: true });
  const tool = mcp.call("tickets", "find", { reads: true, output: z.object({ id: z.string() }) });
  const uses = { runs, raw, search, tool };
  const total = async (calls: Calls<typeof uses>, sha: string) => (await calls.runs({ sha, page: 1 })).value.total;
  const ci = query(
    async (calls, { sha }) => {
      const answer = await retry(() => calls.raw(undefined, { nothrow: [404] }), { tries: 2 });
      same<typeof answer.status, number>(true);
      const { value } = await calls.tool();
      try {
        return { verdict: (await total(calls, sha)) > 0 && value.id ? "green" : "red" } as const;
      } catch (error) {
        if (error instanceof CallError && error.status === 404) return { verdict: "red" } as const;
        throw error;
      }
    },
    { input: z.object({ sha: z.string() }), output: Verdict, uses },
  );
  same<InputFrom<typeof ci>, { sha: string }>(true);
  // @ts-expect-error no schema reads the input whose type the function states
  query(async (_calls, { sha }: { sha: string }) => ({ verdict: sha ? "red" : "green" }), { output: Verdict, uses });
  const paged = query(async (_calls, { n }) => ({ verdict: n > 1 ? "red" : "green" }), {
    output: Verdict,
    uses,
    input: z.object({ n: z.string().transform(Number) }),
  });
  same<InputFrom<typeof paged>, { n: string }>(true);

  const put = http({ method: "PUT", url: "https://example.com", idempotent: true });
  const unmarked = http({ method: "GET", url: "https://example.com" });
  const post = http({ method: "POST", url: "https://example.com", idempotent: true });
  const write = mcp.call("tickets", "close", { idempotent: true });
  // @ts-expect-error a PUT is a write
  query(green, { output: Verdict, uses: { put } });
  // @ts-expect-error a GET needs `idempotent: true`
  query(green, { output: Verdict, uses: { unmarked } });
  // @ts-expect-error a POST needs `reads: true`
  query(green, { output: Verdict, uses: { post } });
  // @ts-expect-error a tool needs `reads: true`
  query(green, { output: Verdict, uses: { write } });
  // @ts-expect-error a Script is no call
  query(green, { output: Verdict, uses: { s: script(green, { output: Verdict }) } });
  // @ts-expect-error a definition with an Open part is no call yet
  query(green, { output: Verdict, uses: { search: http({ method: "POST", url: open, reads: true }) } });
  // @ts-expect-error `reads` is for a POST
  http({ method: "GET", url: "https://example.com", reads: true });
  // @ts-expect-error a definition has no other key
  http({ method: "GET", url: "https://example.com", timeOut: "1s" });
  // @ts-expect-error a prompt takes no `output`
  mcp.prompt("notes", "x", { output: Verdict });
}

/** What the outputs of `http` and `mcp` have, with an `output` schema and with none. */
export function outputs() {
  const typed = http({ method: "GET", url: "https://example.com", output: Verdict });
  const raw = http({ method: "GET", url: "https://example.com" });
  const input = z.object({ hash: z.string() });
  const upload = http({
    method: "PUT",
    url: "https://example.com",
    input,
    body: file<typeof input>("a.tgz", { sha256: ({ hash }) => hash }),
    output: Verdict,
  });
  same<InputFrom<typeof upload>, { hash: string } & { worktree?: AnyWorktreePath }>(true);
  const a = {} as OutputFrom<typeof typed>;
  if (passed(a)) same<typeof a.value, { verdict: "red" | "green" }>(true);
  else if (a.outcome === "invalid") same<typeof a.status, number>(true);
  same<ReturnType<typeof returnedOf<OutputFrom<typeof upload>>>, { verdict: "red" | "green" } | undefined>(true);
  const b = {} as OutputFrom<typeof raw>;
  same<ReturnType<typeof returnedOf<typeof b>>, undefined>(true);
  if (passed(b)) same<typeof b.body, string | undefined>(true);
  // A 404 is a `response` too, so the type keeps it where `passed` is false.
  else if (b.outcome === "response") same<typeof b.status, number>(true);
  // @ts-expect-error with no schema there is no `invalid`
  if (b.outcome === "invalid") return;
  const c = {} as OutputFrom<ReturnType<typeof find>>;
  if (passed(c)) same<typeof c.value, { id: string }>(true);
  else if (c.outcome === "returned") same<typeof c.text, string>(true);
  const d = {} as OutputFrom<ReturnType<typeof post>>;
  if (passed(d)) same<typeof d.isError, false>(true);
  const e = {} as OutputFrom<ReturnType<typeof page>>;
  if (passed(e)) same<typeof e.value, { id: string }>(true);
}
const find = () => mcp.call("tickets", "find", { output: z.object({ id: z.string() }) });
const post = () => mcp.call("tickets", "post");
const page = () => mcp.read("tickets", "file:///a.json", { output: z.object({ id: z.string() }) });

export function commands() {
  const publish = command(["npm", "publish", fileAt("package.tgz")], {
    secrets: { NPM_TOKEN: secret("npm-token") },
    env: { CI: "1", NPM_CONFIG_USERCONFIG: fileAt("npmrc") },
    files: [
      { to: "package.tgz", from: arg("tarball"), sha256: arg("sha256") },
      { to: "npmrc", text: "registry=https://registry.npmjs.org" },
    ],
    idempotent: true,
  });
  same<InputFrom<typeof publish>["tarball"], string>(true);
  same<InputFrom<typeof publish>["sha256"], string>(true);
  const view = command(["npm", "view", arg("name"), "--json"], { worktree: false, output: Verdict });
  same<InputFrom<typeof view>["name"], string>(true);
  same<InputFrom<typeof view>["worktree"], undefined>(true);
  const output = {} as OutputFrom<typeof view>;
  if (passed(output)) same<typeof output.value, { verdict: "red" | "green" }>(true);
  same<InputFrom<ReturnType<typeof pinned>>["sha"], string>(true);
  // @ts-expect-error the Workspace states the image
  command(["npm", "test"], { image: "node:24" });
  // @ts-expect-error the same, beside an option that a command has
  command(["npm", "test"], { pin: true, image: "node:24" });
  // @ts-expect-error the program is no file of `files`
  command([fileAt("run.sh")]);
  // @ts-expect-error a command with a secret takes no `output`
  command(["gh", "api"], { secrets: { GH_TOKEN: secret("gh") }, output: Verdict });
  // @ts-expect-error a secret is in `secrets`
  command(["gh"], { env: { GH_TOKEN: secret("gh") } });
}
const pinned = () => command(["npm", "test"], { pin: true });

test("`fileAt` names a file of a command", () => {
  assert.deepEqual(fileAt("npmrc"), { fileAt: "npmrc" });
});
