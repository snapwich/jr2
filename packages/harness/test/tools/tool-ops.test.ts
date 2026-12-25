// pi's Working tools with jr2's operations (ADR-0027, ADR-0061, ADR-0076): the claims that jr2
// makes over upstream's tools. Every file op and every shell runs in the Sandbox, through a real
// guest agent, and the shell has the domain's env alone. A signal death is never exit 0; the memory
// guard's verdict is the call's answer; the bash tool's whole output is a file in the Agents' TMPDIR
// that `read` reads.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, createDeflate } from "node:zlib";
import type { EngineTool } from "../../src/engine/engine.ts";
import type { GuardOwner, GuardWatch } from "../../src/guest/kill-board.ts";
import { workingToolsFor } from "../../src/tools/working-tools.ts";
import { useOutputDir } from "../../src/guest/children.ts";
import { testChildren } from "../support/children.ts";

// The run's own TMPDIR, where the domain writes. This process's TMPDIR becomes the output folder
// below, so each test makes its folders here.
const base = realpathSync(tmpdir());
const cwd = mkdtempSync(join(base, "jr2-tool-ops-"));
// The Harness's output folder: this process's TMPDIR, as `useOutputDir` makes it in a pod.
const output = mkdtempSync(join(base, "jr2-tool-ops-output-"));
const children = testChildren({
  work: cwd,
  tmp: base,
  standIns: new Map([
    ["ANTHROPIC_API_KEY", "jr2-held-ANTHROPIC_API_KEY.model-secret"],
    ["JIRA_TOKEN", "jr2-held-JIRA_TOKEN.granted-secret"],
  ]),
  granted: ["JIRA_TOKEN"],
});
useOutputDir(output);
const definition = { instructions: "test", model: "anthropic/claude-x" };

function toolsIn(
  dir: string,
  opts: { guard?: { watch: (owner?: GuardOwner) => GuardWatch }; owner?: GuardOwner } = {},
): Record<string, EngineTool> {
  const tools = workingToolsFor(definition, dir, { children, ...opts } as Parameters<typeof workingToolsFor>[2]);
  return Object.fromEntries(tools.map((t) => [t.name, t]));
}

async function text(tool: EngineTool, args: unknown, signal?: AbortSignal): Promise<string> {
  const first = (await tool.execute("call-1", args as never, signal)).content[0];
  assert.ok(first && first.type === "text");
  return first.text;
}

async function failure(tool: EngineTool, args: unknown, signal?: AbortSignal): Promise<string> {
  return text(tool, args, signal).then(
    (out) => assert.fail(`expected an error, got: ${out}`),
    (err: unknown) => (err instanceof Error ? err.message : String(err)),
  );
}

const bash = (command: string, timeout?: number) => ({ command, ...(timeout === undefined ? {} : { timeout }) });

// ─── the file tools ──────────────────────────────────────────────────────────

test("a relative path resolves against the tools' cwd, the Frame's (ADR-0057), and write makes its folders", async () => {
  const dir = mkdtempSync(join(base, "jr2-tool-ops-"));
  const { write, read } = toolsIn(dir);
  assert.equal(await text(write!, { path: "sub/f.txt", content: "here" }), "Successfully wrote to sub/f.txt");
  assert.equal(readFileSync(join(dir, "sub", "f.txt"), "utf8"), "here");
  assert.equal(await text(read!, { path: "sub/f.txt" }), "here");
});

test("the file tools reach what bash reaches: outside the Worktree, by `..`, by an absolute path, by a link", async () => {
  const dir = mkdtempSync(join(base, "jr2-tool-ops-"));
  const outside = mkdtempSync(join(base, "jr2-tool-ops-outside-"));
  writeFileSync(join(outside, "notes"), "outside\n");
  symlinkSync(join(outside, "notes"), join(dir, "to-notes"));
  symlinkSync(outside, join(dir, "to-folder"));
  const { read, write } = toolsIn(dir);
  for (const path of [`../${outside.split("/").pop()}/notes`, join(outside, "notes"), "to-notes", "to-folder/notes"]) {
    assert.equal(await text(read!, { path }), "outside\n", path);
  }
  await text(write!, { path: "to-folder/new", content: "x" });
  assert.equal(readFileSync(join(outside, "new"), "utf8"), "x");
});

/** A PNG of `side` x `side` grey pixels, all zero: a few hundred KB that decode to side² × 4 bytes. */
async function pngBomb(side: number): Promise<Buffer> {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const head = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([head, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(side, 0);
  ihdr.writeUInt32BE(side, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // greyscale
  const deflate = createDeflate({ level: 9 });
  const parts: Buffer[] = [];
  deflate.on("data", (d: Buffer) => parts.push(d));
  const done = new Promise((resolve) => deflate.on("end", resolve));
  const row = Buffer.alloc(side + 1);
  for (let y = 0; y < side; y++) {
    if (!deflate.write(row)) await new Promise((resolve) => deflate.once("drain", resolve));
  }
  deflate.end();
  await done;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", Buffer.concat(parts)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// ADR-0061: the memory guard protects the domain, not the Harness process. So `read` decodes no
// image in this process: pi's resize and its BMP conversion would decode the whole image here, and
// a small file can hold a large image. An image goes to the model as its bytes, with no resize and
// no dimension note, and a BMP is omitted, as before the upstream tools.
test("read decodes no image in the Harness: a PNG bomb is sent as its bytes, and a BMP is omitted (ADR-0061)", async () => {
  const dir = mkdtempSync(join(base, "jr2-tool-ops-"));
  const bomb = await pngBomb(10_000);
  assert.ok(bomb.length < 1024 * 1024, `the file is small: ${bomb.length} bytes`);
  writeFileSync(join(dir, "bomb.png"), bomb);
  const bmp = Buffer.alloc(58);
  bmp.write("BM", 0, "ascii");
  bmp.writeUInt32LE(58, 2);
  bmp.writeUInt32LE(54, 10);
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(1, 18);
  bmp.writeInt32LE(1, 22);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(24, 28);
  writeFileSync(join(dir, "dot.bmp"), bmp);
  const { read } = toolsIn(dir);
  const before = process.resourceUsage().maxRSS;
  const result = await read!.execute("call-1", { path: "bomb.png" } as never);
  const grew = (process.resourceUsage().maxRSS - before) * 1024;
  assert.deepEqual(result.content, [
    { type: "text", text: "Read image file [image/png]" },
    { type: "image", data: bomb.toString("base64"), mimeType: "image/png" },
  ]);
  assert.ok(grew < 100 * 1024 * 1024, `the Harness's peak memory grew ${Math.round(grew / 1024 / 1024)} MB`);
  const omitted = await read!.execute("call-2", { path: "dot.bmp" } as never);
  assert.deepEqual(omitted.content, [
    {
      type: "text",
      text: "Read image file [image/bmp]\n[Image omitted: configure an imageProcessor to convert BMP images.]",
    },
  ]);
});

// An image stays in the conversation, and each later request to the model sends it again: `read`
// sends one only below pi's own bound for an image, 4.5 MB of base64, and else the call fails with
// an error that tells the model what to do.
test("read sends an image below 4.5MB of base64, and an image at or above the bound is an error that the model can act on", async () => {
  const dir = mkdtempSync(join(base, "jr2-tool-ops-"));
  const png = await pngBomb(1);
  // The most bytes whose base64 is below 4.5 MB: ceil(n / 3) * 4 < 4,718,592.
  const most = 3_538_941;
  const below = Buffer.concat([png, Buffer.alloc(most - png.length)]);
  // Its base64 is 4,718,592 bytes, the bound itself.
  const at = Buffer.concat([png, Buffer.alloc(most + 1 - png.length)]);
  // Its base64 is 4,718,596 bytes, 4 bytes above the bound: the size rounds up, never to the bound.
  const above = Buffer.concat([png, Buffer.alloc(most + 4 - png.length)]);
  writeFileSync(join(dir, "below.png"), below);
  writeFileSync(join(dir, "at.png"), at);
  writeFileSync(join(dir, "above.png"), above);
  const { read } = toolsIn(dir);
  const sent = await read!.execute("call-1", { path: "below.png" } as never);
  assert.deepEqual(sent.content[1], { type: "image", data: below.toString("base64"), mimeType: "image/png" });
  const rule =
    "read sends an image only when its base64 is less than 4.5MB. " +
    "Make a smaller copy of the image, with fewer pixels or as a JPEG, and read the copy.";
  assert.equal(
    await failure(read!, { path: "at.png" }),
    `Image too large to send: ${join(dir, "at.png")} is 3.4MB (4.5MB as base64). ${rule}`,
  );
  assert.equal(
    await failure(read!, { path: "above.png" }),
    `Image too large to send: ${join(dir, "above.png")} is 3.4MB (4.6MB as base64). ${rule}`,
  );
});

test("two parallel edits of one file run one after the other, and both land", async () => {
  const dir = mkdtempSync(join(base, "jr2-tool-ops-"));
  writeFileSync(join(dir, "a.txt"), "alpha\nbeta\n");
  const { edit } = toolsIn(dir);
  await Promise.all([
    text(edit!, { path: "a.txt", edits: [{ oldText: "alpha", newText: "ALPHA" }] }),
    text(edit!, { path: join(dir, "a.txt"), edits: [{ oldText: "beta", newText: "BETA" }] }),
  ]);
  assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "ALPHA\nBETA\n");
});

// ADR-0076: the Harness process has a HOME of its own, which the domain cannot reach. pi expands
// `~` to this process's HOME, so jr2 expands it first: `~` is the domain's HOME, the folder that
// `bash` expands `~` to.
test("~ in a path is the domain's HOME, not the Harness process's own (ADR-0076)", async () => {
  const dir = mkdtempSync(join(base, "jr2-tool-ops-"));
  const home = children.env.HOME!;
  const own = process.env.HOME;
  process.env.HOME = mkdtempSync(join(base, "jr2-harness-own-home-"));
  try {
    const { read, write, edit, find } = toolsIn(dir);
    await text(write!, { path: "~/notes/tilde.txt", content: "in the domain's HOME\n" });
    assert.equal(readFileSync(join(home, "notes", "tilde.txt"), "utf8"), "in the domain's HOME\n");
    assert.equal(existsSync(join(process.env.HOME, "notes")), false, "nothing in the Harness's HOME");
    await text(edit!, { path: "@~/notes/tilde.txt", edits: [{ oldText: "domain's", newText: "Agent's" }] });
    assert.match(await text(read!, { path: "~/notes/tilde.txt" }), /in the Agent's HOME/);
    assert.equal(await text(find!, { pattern: "*.txt", path: "~/notes" }), "tilde.txt");
  } finally {
    process.env.HOME = own;
  }
});

// ─── bash ────────────────────────────────────────────────────────────────────

test("a command that exits 0 answers its output with stderr, and a non-zero exit is pi's error", async () => {
  const t = toolsIn(cwd).bash!;
  assert.equal(await text(t, bash("echo out; echo err >&2")), "out\nerr\n");
  assert.equal(await text(t, bash("true")), "(no output)");
  assert.equal(await failure(t, bash("echo partial; exit 3")), "partial\n\n\nCommand exited with code 3");
});

test("a command killed by a signal is an error, never exit 0 (ADR-0061): the command's, and the shell's own", async () => {
  const t = toolsIn(cwd).bash!;
  // The command's own process dies by SIGKILL: `bash -c` alone would exec it as the top process.
  const message = await failure(t, bash("echo started; sh -c 'kill -9 $$'"));
  assert.match(message, /^started\n/);
  assert.match(message, /Command exited with code 137$/);
  assert.match(await failure(t, bash("kill -TERM $BASHPID")), /Command exited with code 143$/);
  // `$$` is the shell that `shell.ts` spawned: its exit has no code, only the signal.
  assert.equal(await failure(t, bash("echo started; kill -9 $$")), "started\n\n\nCommand exited with code 137");
});

test(
  "every command starts at oom_score_adj 1000, and its children inherit it",
  { skip: !existsSync("/proc/self/oom_score_adj") },
  async () => {
    const t = toolsIn(cwd).bash!;
    assert.equal(await text(t, bash("cat /proc/self/oom_score_adj")), "1000\n");
    assert.equal(await text(t, bash("sh -c 'cat /proc/$$/oom_score_adj'")), "1000\n");
  },
);

test("the wrapper leaves the command's shell as it was: no jr2 variables leak, syntax errors are the command's", async () => {
  const t = toolsIn(cwd).bash!;
  assert.equal(await text(t, bash("env | grep JR2_BASH || echo clean")), "clean\n");
  assert.equal(await text(t, bash("cd / && pwd")), "/\n");
  assert.match(await failure(t, bash("echo 'unterminated")), /Command exited with code 2$/);
  assert.equal(await text(t, bash("x=1\nif [ $x = 1 ]; then\n  echo multi\nfi")), "multi\n");
  assert.equal(await text(t, bash("pwd")), `${cwd}\n`, "the command runs in the tool's cwd");
});

test("a timeout, an abort, an invalid timeout and a missing working directory read in pi's words", async () => {
  const t = toolsIn(cwd).bash!;
  assert.equal(await failure(t, bash("sleep 10", 0.3)), "Command timed out after 0.3 seconds");
  // The bound lets a slow computer start the shell and echo before the timeout ends it.
  assert.match(await failure(t, bash("echo before; sleep 10", 2)), /^before\n\n\nCommand timed out after 2 seconds$/);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 200);
  assert.equal(await failure(t, bash("sleep 10"), controller.signal), "Command aborted");
  assert.equal(await failure(t, bash("true", -1)), "Invalid timeout: must be a finite number of seconds");
  const gone = join(cwd, "missing");
  assert.equal(
    await failure(toolsIn(gone).bash!, bash("echo hi")),
    `Working directory does not exist: ${gone}\nCannot execute bash commands.`,
  );
});

test("a background process that keeps the pipes open does not hold the call", async () => {
  const started = Date.now();
  assert.equal(await text(toolsIn(cwd).bash!, bash("(sleep 15 &) ; echo done")), "done\n");
  // A call that the background process held would take 15 s or more.
  assert.ok(Date.now() - started < 10_000, "the call returned before the background process ended");
});

// ADR-0076: pi passes this process's env to the shell; jr2's shell has the domain's env alone. It
// holds the Stand-in that the workspace() grants, under its own name, and not a model key's
// Stand-in the grant does not name, or any variable of the Harness's own env.
test("bash's shell has the domain's env alone: a name that only the Harness process holds is absent", async () => {
  process.env.HARNESS_ONLY_NAME = "harness-only-value";
  try {
    const env = await text(toolsIn(cwd).bash!, bash("env"));
    assert.doesNotMatch(env, /HARNESS_ONLY_NAME|harness-only-value/);
    assert.doesNotMatch(env, /^PI_/m, "no pi session variable");
    assert.match(env, /^JIRA_TOKEN=jr2-held-JIRA_TOKEN\.granted-secret$/m);
    assert.doesNotMatch(env, /model-secret|ANTHROPIC_API_KEY/);
    assert.doesNotMatch(env, /^JR2_(?!CPUS=)/m, "no jr2 variable of the Harness's own reaches the child");
    assert.match(env, new RegExp(`^HOME=${children.env.HOME}$`, "m"));
    assert.match(env, new RegExp(`^TMPDIR=${children.env.TMPDIR}$`, "m"));
  } finally {
    delete process.env.HARNESS_ONLY_NAME;
  }
});

test("more than 2000 lines: the tail, and the whole output in a file of the Agents' TMPDIR, which `read` reads", async () => {
  const { bash: t, read } = toolsIn(cwd);
  const message = await text(t!, bash("seq 1 2500"));
  const match = /\n\n\[Showing lines 501-2500 of 2500\. Full output: (.+)\]$/.exec(message);
  assert.ok(match, message.slice(-200));
  assert.ok(message.startsWith("501\n502\n"), "the kept text is the last 2000 lines");
  const full = match[1]!;
  // The Sandbox does not share the Harness's files, so the whole output is copied into a folder of
  // the Agents' TMPDIR (ADR-0084).
  const folder = join(children.env.TMPDIR!, "jr2-output");
  assert.ok(full.startsWith(`${folder}/`), full);
  assert.equal(await text(read!, { path: full, offset: 2499 }), "2499\n2500\n");
  assert.match(await text(t!, bash(`tail -n 1 ${full}`)), /^2500$/m);
});

// ─── the memory guard (ADR-0061, ADR-0062) ──────────────────────────────────

test("when the memory guard fired during the call, its verdict is the call's answer, and the watch is told", async () => {
  const verdict = "killed: memory limit (peak 1.9Gi of 2Gi); use fewer workers or a larger Size";
  let ended = 0;
  let told = 0;
  const guard = {
    watch: (): GuardWatch => ({ end: () => void ended++, verdict: () => verdict, told: () => void told++ }),
  };
  const t = toolsIn(cwd, { guard }).bash!;
  assert.equal(await failure(t, bash("echo partial")), `partial\n\n${verdict}`);
  // The exit code is the kill's: it goes. The output stays.
  assert.equal(await failure(t, bash("echo partial; exit 137")), `partial\n\n${verdict}`);
  assert.equal(await failure(t, bash("exit 137")), verdict);
  // A timeout stays: the kill did not make it.
  assert.equal(await failure(t, bash("sleep 5", 0.2)), `Command timed out after 0.2 seconds\n\n${verdict}`);
  assert.equal(ended, 4, "the watch ended with each call");
  assert.equal(told, 4, "each answer that carries the verdict tells its conversation");
});

test("a call is watched as its conversation's, so a kill knows whose call it told", async () => {
  const owners: unknown[] = [];
  const guard = {
    watch: (owner?: GuardOwner): GuardWatch => (
      owners.push(owner),
      { end: () => {}, verdict: () => undefined, told: () => {} }
    ),
  };
  const owner = { agent: "coder", instanceId: "run/body/coder" } as GuardOwner;
  assert.equal(await text(toolsIn(cwd, { guard, owner }).bash!, bash("echo ok")), "ok\n");
  assert.deepEqual(owners, [owner]);
});
