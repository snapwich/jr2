// The parts of a `command` (ADR-0067, ADR-0068): what is refused when the Machine loads, where the
// command runs, and the output that the author gets from the answer of the Harness and of the Effector.

import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import {
  commandParts,
  podOutputOf,
  sandboxOutputBound,
  sandboxOutputOf,
  tailOf,
  type CommandOptions,
} from "../../src/effects/command-parts.ts";
import { arg, fileAt, inputKeysOf, needsASlot, placementOf, runsOnCommit } from "../../src/effects/effect.ts";
import { secret, text } from "../../src/effects/http-parts.ts";
import { open } from "../../src/turns/open.ts";
import { answerOf, ran } from "../_effects.ts";

const SHA = "a".repeat(64);
const parts = (options: CommandOptions = {}) => commandParts(["make", arg("target")], options);
/** A definition that the types refuse too: the load check is what a plain JS author meets. */
const refused = (options: object, why: RegExp, argv: unknown[] = ["make"]) =>
  assert.throws(() => commandParts(argv as string[], options as CommandOptions), why, JSON.stringify(options));

const X = { X: secret("x") };
const file = { to: "a.txt", from: "a.txt", sha256: SHA };
const note = { to: "note", text: "hello" };

test("a secret, `pin` or `files` puts a command in a Command pod; `env`, `stdin` and `output` do not (ADR-0067)", () => {
  const where = (options: CommandOptions) => {
    const p = parts(options);
    return [placementOf(p), runsOnCommit(p)];
  };
  assert.deepEqual(where({}), ["harness", false]);
  assert.deepEqual(where({ env: { CI: "1" }, stdin: "x", output: z.string() }), ["harness", false]);
  assert.deepEqual(where({ secrets: X }), ["sandbox", true]);
  assert.deepEqual(where({ secrets: X, worktree: false }), ["sandbox", false]);
  assert.deepEqual(where({ secrets: X, files: [note] }), ["sandbox", false]);
  assert.deepEqual(where({ files: [file] }), ["sandbox", false]);
  assert.deepEqual(where({ pin: true }), ["sandbox", true]);
  assert.deepEqual(where({ pin: true, files: [file] }), ["sandbox", true]);
  assert.deepEqual(where({ secrets: { X: secret(open) } }), ["sandbox", true]);
});

test("the parts name each secret once, also one in the text of a file, and the input has a key for each arg()", () => {
  const p = parts({
    secrets: { B: secret("b"), B_FILE: secret("b").path },
    files: [
      { to: "npmrc", text: text`//registry/:_authToken=${secret("a")}` },
      { to: "app.tgz", from: arg("tarball"), sha256: arg("digest") },
    ],
  });
  assert.deepEqual(p.secrets, ["a", "b"]);
  assert.deepEqual(p.secretEnv, { B: { secret: "b" }, B_FILE: { secret: "b", path: true } });
  assert.deepEqual([...(inputKeysOf(p) ?? [])].sort(), ["digest", "tarball", "target", "worktree"]);
  assert.deepEqual(inputKeysOf(parts({ secrets: X, worktree: false })), ["target"]);
  assert.equal(p.tail, 4096);
  assert.equal(p.timeoutMs, 3_600_000, "one hour");
  assert.doesNotThrow(() => JSON.stringify(p), "plain data");
});

test("`idempotent: true` is refused on each command whose bytes are not fixed, and on one in the Sandbox (ADR-0067)", () => {
  const mark = { idempotent: true };
  refused(mark, /this one runs in the Sandbox/);
  refused({ ...mark, env: { CI: "1" } }, /this one runs in the Sandbox/);
  refused({ ...mark, secrets: X }, /runs on the tip of a branch/);
  refused({ ...mark, files: [{ to: "a.txt", from: "a.txt" }] }, /"a\.txt" names no `sha256`/);
  for (const fixed of [
    { pin: true },
    { pin: true, secrets: X, files: [file] },
    { worktree: false as const, secrets: X },
    { files: [file] },
    { files: [note], secrets: X },
  ]) {
    assert.equal(parts({ ...fixed, idempotent: true }).idempotent, true, JSON.stringify(fixed));
  }
});

test("options that do not go together are refused when the Machine loads (ADR-0067, ADR-0068)", () => {
  refused({ worktree: false, pin: true }, /write one of them/);
  refused({ worktree: false, files: [file] }, /names no Worktree, and files: "a\.txt"/);
  refused({ worktree: false }, /names no secret and no `files`, so it runs in the Sandbox/);
  refused({ worktree: true, secrets: X }, /`worktree` is `false` or absent/);
  assert.doesNotThrow(() => parts({ worktree: false, files: [note] }));
  refused({ pin: true, files: [{ to: "a.txt", from: "a.txt" }] }, /is the Agent's file and names no `sha256`/);
  const output = z.object({});
  refused({ output, secrets: X }, /takes no command with a secret/);
  refused({ output, secrets: { X: secret(open) } }, /takes no command with a secret/);
  refused({ output, files: [{ to: "f", text: text`${secret("x")}` }] }, /takes no command with a secret/);
});

test("an `output` that is not a zod schema is refused when the Machine loads, as for http and mcp (ADR-0067)", () => {
  for (const output of [{}, 1, null])
    refused({ output: output as never }, /command\(\{ output \}\): `output` is a zod schema/);
});

test("`env` takes plain values, and `secrets` takes secrets (ADR-0067)", () => {
  refused({ env: { X: secret("x") } }, /write it in `secrets`/);
  refused({ env: { X: arg("x") } }, /never comes from the input/);
  refused({ env: { X: 1 } }, /is a string or fileAt/);
  refused({ secrets: { X: "plain" } }, /a plain value goes in `env`/);
  refused({ env: { X: "1" }, secrets: X }, /X is in `env` and in `secrets`/);
  for (const name of ["PATH", "HOME", "TMPDIR"]) {
    refused({ env: { [name]: "/x" } }, /PATH, HOME and TMPDIR are jr2's/);
    refused({ secrets: { [name]: secret("x") } }, /PATH, HOME and TMPDIR are jr2's/);
  }
  refused({ env: { "a-b": "1" } }, /is not the name of a variable/);
  refused({ stdin: arg("x") }, /stdin is a string of the definition/);
  for (const tail of [-1, 1.5, 65_537]) refused({ tail }, /tail is a whole number from 0 to 65536/);
});

test("a command takes no image: the Workspace states one for all its Command pods (ADR-0068, ADR-0090)", () => {
  assert.throws(
    () => commandParts(["npm", "test"], { pin: true, image: "node:24" } as CommandOptions),
    /"image" is not an option: .*workspace\(body, \{ effector: \{ image \} \}\)/,
  );
});

test("argv: a program of the image first, and a fileAt() names a `to` of `files` (ADR-0068)", () => {
  refused({}, /argv is a non-empty list/, []);
  refused({}, /argv\[0\] names the program, and it is empty/, [""]);
  refused({}, /an argv entry is a string, arg\("name"\) or fileAt\("name"\)/, ["make", 1]);
  refused({ files: [note] }, /never a file of `files`/, [fileAt("note")]);
  refused({ files: [note] }, /fileAt\("other"\) names no `to`/, ["cat", fileAt("other")]);
  refused({ env: { F: fileAt("note") } }, /fileAt\("note"\) names no `to`/);
});

test("`files`: each fault of the author is refused when the Machine loads (ADR-0068)", () => {
  const files = (list: unknown, why: RegExp) => refused({ files: list }, why);
  files([], /a list of 1 to 64 files/);
  files(
    Array.from({ length: 65 }, (_, n) => ({ to: `f${n}`, text: "" })),
    /a list of 1 to 64 files/,
  );
  for (const to of ["", "/a", "../a", "a/./b", "a//b"]) files([{ to, text: "" }], /is not a relative path/);
  files([{ to: arg("x"), text: "" }], /`to` is a literal/);
  files([note, note], /the `to` of two files/);
  files([{ to: "a" }], /has one of `from` and `text`/);
  files([{ ...file, text: "" }], /has one of `from` and `text`/);
  files([{ ...note, mode: 0o755 }], /has a key "mode"/);
  files([{ ...note, sha256: SHA }], /only a `from` file has a `sha256`/);
  for (const from of ["/etc/passwd", "../x", ""]) files([{ to: "a", from }], /`from` is a path beneath the Worktree/);
  for (const sha256 of [undefined, "", "none", SHA.toUpperCase(), 7]) {
    files([{ to: "a", from: "a", sha256 }], /`sha256` is 64 lowercase hex characters/);
  }
  files([{ to: "a", text: text`${secret(open) as never}` }], /an Open secret of a command goes in `secrets`/);
  files([{ to: "a", text: "x".repeat((1 << 20) + 1) }], /at most 1 MiB/);
});

test("a Workspace with no Repo Slot: only a command that runs on a commit needs one, and the text names the fix (ADR-0051)", () => {
  assert.match(needsASlot("command", { commit: true })!, /write `worktree: false`.*in `files`, or declare a Repo Slot/);
  assert.match(needsASlot("command", { commit: true, pin: true })!, /`pin: true`.*declare one: repos/);
  assert.equal(needsASlot("command"), undefined);
});

test("the answer of the Harness: stdout and stderr apart, each with its tail, and `ok` for code 0", () => {
  const of = (end: Parameters<typeof answerOf>[0], options: CommandOptions = {}) =>
    sandboxOutputOf(parts(options), options.output, answerOf(end));
  assert.deepEqual(of({ outcome: "exited", code: 0, stdout: "abc", stderr: "xyz" }, { tail: 2 }), ran(0, "bc", "yz"));
  assert.deepEqual(of({ outcome: "exited", code: 2, stdout: "a", stderr: "b" }), ran(2, "a", "b"));
  assert.deepEqual(of({ outcome: "timeout", stdout: "abc" }, { tail: 0 }), {
    outcome: "timeout",
    ok: false,
    stdout: "",
    stderr: "",
  });
  assert.deepEqual(of({ outcome: "killed", signal: "SIGTERM" }), {
    outcome: "killed",
    ok: false,
    signal: "SIGTERM",
    stdout: "",
    stderr: "",
  });
  const none = "jr2: could not start nope; nothing was run\n";
  assert.deepEqual(of({ outcome: "not-started", reason: "could not start nope" }, { tail: 0 }), ran(127, "", none));
  assert.deepEqual(of({ outcome: "unknown", reason: "gone" }), { outcome: "unknown", reason: "gone" });
  assert.equal(sandboxOutputOf(parts(), undefined, { head: { state: "running" }, bytes: new Uint8Array() }), undefined);
  for (const head of [null, { state: "settled" }, { state: "settled", answer: { call: "write" } }]) {
    assert.equal(sandboxOutputOf(parts(), undefined, { head, bytes: new Uint8Array() })?.outcome, "unknown");
  }
  const short = answerOf({ outcome: "exited", code: 0, stdout: "abc" });
  assert.equal(sandboxOutputOf(parts(), undefined, { ...short, bytes: short.bytes.subarray(1) })?.outcome, "unknown");
});

test("an `output` schema reads the whole stdout, up to 1 MiB, before the tail cuts it, and only for code 0 (ADR-0067)", () => {
  const output = z.object({ s: z.string() });
  const options = { output, tail: 3 };
  const of = (end: Parameters<typeof answerOf>[0]) => sandboxOutputOf(parts(options), output, answerOf(end));
  assert.ok(sandboxOutputBound(parts(options)) > 1 << 20, "a stdout of 1 MiB is whole");
  const s = "x".repeat(10_000);
  assert.deepEqual(of({ outcome: "exited", code: 0, stdout: JSON.stringify({ s }), stderr: "warn" }), {
    outcome: "exited",
    ok: true,
    code: 0,
    value: { s },
    stderr: "arn",
  });
  const { reason, ...invalid } = of({ outcome: "exited", code: 0, stdout: "no json" }) as { reason: string };
  assert.match(reason, /^stdout is not JSON: /);
  assert.deepEqual(invalid, { outcome: "invalid", ok: true, code: 0, stdout: "son", stderr: "" });
  assert.match(
    (of({ outcome: "exited", code: 0, stdout: "x".repeat((1 << 20) + 1) }) as { reason: string }).reason,
    /longer than 1048576 bytes/,
  );
  assert.deepEqual(of({ outcome: "exited", code: 1, stdout: "no json" }), ran(1, "son"));
});

test("`tail: 0` with an `output` schema: the value stays, or a reason that can quote `stdout` (ADR-0067)", () => {
  const output = z.object({ s: z.string() });
  const of = (stdout: string) =>
    sandboxOutputOf(parts({ output, tail: 0 }), output, answerOf({ outcome: "exited", code: 0, stdout, stderr: "w" }));
  assert.deepEqual(of('{"s":"a"}'), { outcome: "exited", ok: true, code: 0, value: { s: "a" }, stderr: "" });
  const { reason, ...invalid } = of("no json") as { reason: string };
  assert.match(reason, /^stdout is not JSON: .*no json/);
  assert.deepEqual(invalid, { outcome: "invalid", ok: true, code: 0, stdout: "", stderr: "" });
});

test("the `output` schema of a command holds the rules of `http` and `mcp`: plain JSON, no throw, and UTF-8 (ADR-0067)", () => {
  const reasonOf = (output: z.ZodType, stdout: string) =>
    (sandboxOutputOf(parts({ output }), output, answerOf({ outcome: "exited", code: 0, stdout })) as { reason: string })
      .reason;
  const date = z.string().transform((s) => new Date(s));
  assert.match(reasonOf(date, '"2026-01-01"'), /not plain JSON: \(root\) is a Date/);
  const asynchronous = z.string().refine(async () => true);
  assert.match(reasonOf(asynchronous, '"a"'), /the output schema did not read stdout/);

  const output = z.object({ v: z.string() });
  const bytes = Buffer.concat([Buffer.from('{"v":"1'), Buffer.from([0xff]), Buffer.from('"}')]);
  const head = answerOf({ outcome: "exited", code: 0, stdout: "x".repeat(bytes.length) }).head;
  const changed = sandboxOutputOf(parts({ output }), output, { head, bytes }) as { outcome: string; reason: string };
  assert.equal(
    changed.outcome,
    "invalid",
    "a byte that is not UTF-8 would give a value that the program did not write",
  );
  assert.match(changed.reason, /not UTF-8/);
});

test("a command in a Command pod that jr2 stopped is never a success", () => {
  const stopped = { outcome: "exited", ok: false, signal: "SIGTERM", stdout: "", stderr: "" } as const;
  const { outcome: _outcome, ...rest } = stopped;
  assert.deepEqual(podOutputOf(parts(), undefined, stopped), { ...rest, outcome: "killed" });
  assert.deepEqual(podOutputOf(parts(), undefined, { ...stopped, code: 0 }), { ...rest, outcome: "killed" });
  assert.deepEqual(podOutputOf(parts(), undefined, { ...stopped, code: 3 }), ran(3, ""));
});

test("a tail never starts with half of a character", () => {
  assert.equal(tailOf("a\u{1F600}b", 2), "b");
  assert.equal(tailOf("a\u{1F600}b", 3), "\u{1F600}b");
  assert.equal(tailOf("abc", 0), "");
});
