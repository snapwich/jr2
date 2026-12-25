// The Harness and the guest agent on DIFFERENT filesystems (ADR-0084): the guest agent runs in user,
// mount and pid namespaces of its own, with a tmpfs over the apart root (`apartChildren`), so a file
// that it makes exists in its view alone. The Working tools, their path checks, the shell choice,
// the exec's folder checks and the Frame's check must each look in the Sandbox's files, through the
// spawner, and never in the Harness's own. Each fixture is made through the guest agent. Where it
// helps, a DECOY is made in the Harness's own files at the same path (under the mount point, which
// the guest agent does not see): a check that looked there would find the decoy, and fail here.

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EngineTool } from "../../src/engine/engine.ts";
import { Execs } from "../../src/guest/exec.ts";
import { frameExistsIn, runIn, type ChildPolicy } from "../../src/guest/children.ts";
import { spawnShell } from "../../src/tools/shell.ts";
import { FileOpError, SpawnError, type Spawned, type Spawner } from "../../src/guest/spawner.ts";
import { workingToolsFor } from "../../src/tools/working-tools.ts";
import type { ExecRead, MemoryKillsResponse, PodMemoryKill } from "@jr2/agent-protocol/wire";
import { harnessApp } from "../../src/server/app.ts";
import { apartChildren, type Apart } from "../support/children.ts";

let a: Apart;
let children: ChildPolicy;

before(async () => {
  a = await apartChildren({ env: { IMAGE_ENV: "from-the-image", JR2_OWN: "not for the Agent" } });
  children = a.children;
});
after(() => a?.close());

const definition = { instructions: "test", model: "anthropic/claude-x" };

/** A file made by the guest agent, in its view alone. */
async function put(path: string, data: string | Buffer): Promise<void> {
  await children.spawner.write(path, data);
}

/** A shell command run by the guest agent: for fixtures that `write` cannot make (a link). */
async function sh(command: string, cwd = a.work): Promise<string> {
  const r = await runIn(children, ["sh", "-c", command], { cwd });
  assert.equal(r.code, 0, `${command}: ${r.stderr}`);
  return r.stdout;
}

/** A decoy in the Harness's own files, under the mount point, where the guest agent does not look. */
function decoy(path: string, data = "decoy"): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, data);
}

function toolsIn(dir: string): Record<string, EngineTool> {
  return Object.fromEntries(workingToolsFor(definition, dir, { children }).map((t) => [t.name, t]));
}

async function text(tool: EngineTool, args: unknown): Promise<string> {
  const first = (await tool.execute("call-1", args as never)).content[0];
  assert.ok(first && first.type === "text");
  return first.text;
}

async function failure(tool: EngineTool, args: unknown): Promise<string> {
  return text(tool, args).then(
    (out) => assert.fail(`expected an error, got: ${out}`),
    (err: unknown) => (err instanceof Error ? err.message : String(err)),
  );
}

test("the rig is apart: what the guest agent writes is not in the Harness's files, and its pids are its own", async () => {
  await put(join(a.work, "only-there.txt"), "x");
  assert.equal(existsSync(join(a.work, "only-there.txt")), false);
  assert.deepEqual(readdirSync(a.root), [], "the Harness's side of the apart root is empty");
  assert.equal((await sh("echo $$")).trim() !== String(process.pid), true);
  assert.match(await sh("cat /proc/1/comm"), /jr2-guest/, "the guest agent is the first process of its pid namespace");
});

test("the Agents' env is the guest agent's start env, without JR2_* and the guest agent's config (ADR-0084)", async () => {
  process.env.HARNESS_ONLY_NAME = "harness-only";
  try {
    assert.equal(children.env.IMAGE_ENV, "from-the-image");
    assert.equal(children.env.HOME, a.home);
    assert.equal(children.env.TMPDIR, a.tmp);
    assert.equal(children.env.JR2_OWN, undefined);
    assert.ok(!Object.keys(children.env).some((n) => n.startsWith("JR2_GUEST_")));
    const env = await sh("env");
    assert.match(env, /^IMAGE_ENV=from-the-image$/m);
    assert.doesNotMatch(env, /HARNESS_ONLY_NAME|JR2_GUEST_/);
  } finally {
    delete process.env.HARNESS_ONLY_NAME;
  }
});

// ─── the file tools ──────────────────────────────────────────────────────────

test("read: a plain file, by a relative and an absolute path", async () => {
  const dir = join(a.work, "read");
  await put(join(dir, "plain.txt"), "plain\n");
  const { read } = toolsIn(dir);
  assert.equal(await text(read!, { path: "plain.txt" }), "plain\n");
  assert.equal(await text(read!, { path: join(dir, "plain.txt") }), "plain\n");
  assert.match(
    await failure(read!, { path: "absent.txt" }),
    /^ENOENT: no such file or directory, access '.*absent\.txt'$/,
  );
});

test("read: pi's name variants are tried in the Sandbox's files, whatever the Harness's files hold", async () => {
  const dir = join(a.work, "variants");
  // The Sandbox has the curly quote; the Harness's own files have the straight one, which pi's own
  // look would find first.
  await put(join(dir, "it’s.txt"), "curly\n");
  decoy(join(dir, "it's.txt"));
  await put(join(dir, "Shot 10.00 AM.png.txt"), "narrow\n");
  const { read } = toolsIn(dir);
  assert.equal(await text(read!, { path: "it's.txt" }), "curly\n");
  assert.equal(await text(read!, { path: "Shot 10.00 AM.png.txt" }), "narrow\n");
});

test("read: the error of an image above the bound names the file as the Sandbox has it", async () => {
  const dir = join(a.work, "large-image");
  // The Sandbox's name has the narrow no-break space of a macOS screenshot; the call has a space.
  const name = "Shot 10.00\u202fAM.png";
  const png = Buffer.alloc(3_600_000);
  Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(png);
  await put(join(dir, name), png);
  const { read } = toolsIn(dir);
  assert.match(
    await failure(read!, { path: "Shot 10.00 AM.png" }),
    new RegExp(`^Image too large to send: ${join(dir, name)} is 3\\.5MB \\(4\\.6MB as base64\\)\\. `),
  );
});

test("read: an image goes as an image, from bytes the guest agent read", async () => {
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    "base64",
  );
  await put(join(a.work, "img", "dot.png"), png);
  const result = await toolsIn(join(a.work, "img")).read!.execute("call-1", { path: "dot.png" } as never);
  assert.deepEqual(
    result.content.map((c) => c.type),
    ["text", "image"],
  );
  assert.equal((result.content[1] as { data: string }).data, png.toString("base64"));
});

test("write makes its folders and its file in the Sandbox alone; `~` is the Agents' HOME", async () => {
  const dir = join(a.work, "write");
  const { write } = toolsIn(dir);
  assert.equal(await text(write!, { path: "sub/f.txt", content: "here" }), "Successfully wrote to sub/f.txt");
  assert.equal((await children.spawner.read(join(dir, "sub", "f.txt"))).toString(), "here");
  assert.equal(existsSync(join(dir, "sub")), false);
  await text(write!, { path: "~/notes.txt", content: "home" });
  assert.equal((await children.spawner.read(join(a.home, "notes.txt"))).toString(), "home");
});

test("edit: two edits of one file, by its name and by a link to it, run one after the other, and both land", async () => {
  const dir = join(a.work, "edit");
  await put(join(dir, "a.txt"), "alpha\nbeta\n");
  await sh("ln -s a.txt alias.txt", dir);
  const { edit } = toolsIn(dir);
  for (let i = 0; i < 5; i++) {
    await put(join(dir, "a.txt"), "alpha\nbeta\n");
    await Promise.all([
      text(edit!, { path: "a.txt", edits: [{ oldText: "alpha", newText: "ALPHA" }] }),
      text(edit!, { path: "alias.txt", edits: [{ oldText: "beta", newText: "BETA" }] }),
    ]);
    assert.equal((await children.spawner.read(join(dir, "a.txt"))).toString(), "ALPHA\nBETA\n");
  }
  // In a row, the second edit reads what the first wrote.
  await text(edit!, { path: "a.txt", edits: [{ oldText: "ALPHA", newText: "one" }] });
  await text(edit!, { path: "a.txt", edits: [{ oldText: "one", newText: "two" }] });
  assert.equal((await children.spawner.read(join(dir, "a.txt"))).toString(), "two\nBETA\n");
  assert.match(
    await failure(edit!, { path: "absent.txt", edits: [{ oldText: "x", newText: "y" }] }),
    /^Could not edit file: absent\.txt\. Error code: ENOENT\.$/,
  );
});

test("find and grep search the Sandbox's files", async () => {
  const dir = join(a.work, "search");
  await put(join(dir, "src", "one.ts"), "export const needle = 1;\n");
  await put(join(dir, "src", "two.md"), "no match here\n");
  decoy(join(dir, "src", "decoy.ts"), "needle in the Harness's files\n");
  const { find, grep } = toolsIn(dir);
  assert.equal(await text(find!, { pattern: "*.ts" }), "src/one.ts");
  // The search is given `.`, so rg and plain grep both name a match `./src/…`.
  assert.match(await text(grep!, { pattern: "needle" }), /^\.\/src\/one\.ts:1:export const needle = 1;$/);
  assert.match(await failure(find!, { pattern: "*.ts", path: "nowhere" }), /^Path not found: /);
});

test("ls: there is no `ls` Working tool; `bash` lists the Sandbox's folder", async () => {
  const dir = join(a.work, "ls");
  await put(join(dir, "b.txt"), "");
  await put(join(dir, "a.txt"), "");
  decoy(join(dir, "decoy.txt"));
  const tools = toolsIn(dir);
  assert.equal(tools.ls, undefined);
  assert.equal(await text(tools.bash!, { command: "ls" }), "a.txt\nb.txt\n");
});

// ─── bash ────────────────────────────────────────────────────────────────────

test("bash runs bash in the Sandbox, in the tool's cwd, and a cwd that is only the Harness's is not there", async () => {
  const dir = join(a.work, "bash");
  await put(join(dir, "f"), "");
  const { bash } = toolsIn(dir);
  assert.equal(await text(bash!, { command: "pwd; ls" }), `${dir}\nf\n`);
  assert.match(await text(bash!, { command: 'echo "$BASH_VERSION"' }), /^\d+\.\d+/, "the shell is bash");
  assert.equal(await text(bash!, { command: "cat /proc/self/oom_score_adj" }), "1000\n");
  const harnessOnly = join(a.work, "harness-only");
  mkdirSync(harnessOnly, { recursive: true });
  assert.equal(
    await failure(toolsIn(harnessOnly).bash!, { command: "true" }),
    `Working directory does not exist: ${harnessOnly}\nCannot execute bash commands.`,
  );
});

test("a long bash output: its whole file is copied into the Sandbox, and the path the model is given is one that read and bash reach", async () => {
  const { bash, read } = toolsIn(a.work);
  const message = await text(bash!, { command: "seq 1 2500" });
  const match = /\n\n\[Showing lines 501-2500 of 2500\. Full output: (.+)\]$/.exec(message);
  assert.ok(match, message.slice(-200));
  const full = match[1]!;
  assert.ok(full.startsWith(`${join(a.tmp, "jr2-output")}/pi-bash-`), full);
  assert.equal(await text(read!, { path: full, offset: 2499 }), "2499\n2500\n");
  assert.equal(await text(bash!, { command: `tail -n 1 ${full}` }), "2500\n");
  assert.equal(existsSync(full), false, "not in the Harness's files");
  const local = readdirSync(tmpdir()).filter((n) => n === full.split("/").pop());
  assert.deepEqual(local, [], "the Harness's own copy is removed");
  // A failed command names its copy too.
  const failed = await failure(bash!, { command: "seq 1 2500; exit 3" });
  const copy = /Full output: (.+)\]\n\nCommand exited with code 3$/.exec(failed)?.[1];
  assert.ok(copy?.startsWith(`${join(a.tmp, "jr2-output")}/`), failed.slice(-200));
  assert.equal((await children.spawner.stat(copy!)).kind, "file");
});

// ─── the shell choice (shell.ts) ─────────────────────────────────────────────

test("the shell choice: /bin/bash when the Sandbox has it, else bash on PATH, else sh, each found by the spawner", async () => {
  const asked: string[] = [];
  const stub = (has: { binBash: boolean; bash: boolean }) =>
    ({
      stat: async (path: string) => {
        if (path === "/bin/bash" && has.binBash) return { kind: "file", size: 1, mtimeMs: 1, realpath: path };
        throw new FileOpError("ENOENT", `stat ${path}: no such file or directory`, path);
      },
      spawn: (req: { argv: readonly string[] }) => {
        asked.push(req.argv[0]!);
        const started =
          req.argv[0] === "bash" && !has.bash
            ? Promise.reject(new SpawnError("bash", "ENOENT", "spawn bash: no such file"))
            : Promise.resolve(42);
        started.catch(() => {});
        return { started, exited: new Promise(() => {}) } as unknown as Spawned;
      },
    }) as unknown as Spawner;
  for (const [has, want] of [
    [{ binBash: true, bash: true }, ["/bin/bash"]],
    [{ binBash: false, bash: true }, ["bash"]],
    [{ binBash: false, bash: false }, ["bash", "sh"]],
  ] as const) {
    asked.length = 0;
    await spawnShell(stub(has), ["-c", "true"], { env: {}, cwd: "/" }, {});
    assert.deepEqual(asked, want);
  }
});

// ─── the exec's checks (exec.ts) and the Frame's (main.ts) ───────────────────

/** Read until settled, as the Orchestrator does: long-polls from offset 0, the stream collected. */
async function settled(execs: Execs, id: string): Promise<ExecRead> {
  let offset = 0;
  let stream = "";
  for (;;) {
    const read = await execs.read(id, { offset, waitMs: 1_000 });
    assert.ok(read);
    stream += read.stream;
    offset = read.next;
    if (read.state === "settled") return { ...read, stream };
  }
}

test("Execs.start checks its folder in the Sandbox: one only in the Harness's files is missing, one only in the Sandbox's runs", async () => {
  const execs = new Execs({ children });
  const harnessOnly = join(a.work, "cut-harness-only");
  mkdirSync(harnessOnly, { recursive: true });
  writeFileSync(join(harnessOnly, ".git"), "gitdir: /x\n");
  execs.start("missing", { argv: ["true"], cwd: harnessOnly, root: true, timeoutMs: 10_000, tail: 4096 });
  const missing = await settled(execs, "missing");
  assert.equal(missing.output?.outcome, "exited");
  assert.equal((missing.output as { code: number }).code, 127);
  assert.match(missing.output!.tail, /no folder .*cut-harness-only: cut the Worktree first; nothing ran/);

  const tree = join(a.work, "cut-sandbox");
  await put(join(tree, "README"), "x");
  execs.start("no-root", { argv: ["true"], cwd: tree, root: true, timeoutMs: 10_000, tail: 4096 });
  assert.match((await settled(execs, "no-root")).output!.tail, /is a folder, and no Worktree root; nothing ran/);
  await put(join(tree, ".git"), "gitdir: /elsewhere\n");
  execs.start("runs", {
    argv: ["sh", "-c", "sleep 0.2; pwd; cat /proc/self/oom_score_adj"],
    cwd: tree,
    root: true,
    timeoutMs: 10_000,
    tail: 4096,
  });
  const ran = await settled(execs, "runs");
  assert.equal((ran.output as { code: number }).code, 0, ran.stream);
  assert.equal(ran.stream, `${tree}\n1000\n`, "it ran there, marked by the guest agent (ADR-0061)");
  execs.start("no-cwd", { argv: ["pwd"], timeoutMs: 10_000, tail: 4096 });
  assert.equal((await settled(execs, "no-cwd")).stream, "/\n", "no cwd is the Sandbox's root");
});

test("a kill that comes while the exec checks its folder keeps it from running", async () => {
  const execs = new Execs({ children });
  const marker = join(a.work, "killed-marker");
  execs.start("k", { argv: ["sh", "-c", `touch ${marker}`], cwd: a.work, timeoutMs: 10_000, tail: 4096 });
  assert.equal(execs.kill("k"), true);
  const read = await settled(execs, "k");
  assert.equal(read.output?.outcome, "killed");
  await assert.rejects(children.spawner.stat(marker), FileOpError);
});

test("the Frame's check looks in the Sandbox: a folder only in the Harness's files is not there", async () => {
  const exists = frameExistsIn(children);
  const harnessOnly = join(a.work, "frame-harness-only");
  mkdirSync(harnessOnly, { recursive: true });
  assert.equal(await exists(harnessOnly), false);
  await put(join(a.work, "frame", "f"), "");
  assert.equal(await exists(join(a.work, "frame")), true);
});

test("runIn's oomScoreAdj is written by the guest agent, in its pid namespace (ADR-0061)", async () => {
  const r = await runIn(children, ["sh", "-c", "sleep 0.2; cat /proc/self/oom_score_adj"], {
    cwd: "/",
    oomScoreAdj: 1000,
  });
  assert.equal(r.stdout, "1000\n");
});

// ─── the memory guard in the guest agent (ADR-0061) ─────────────────────────
// The guest agent's guard reads the cgroup folder that its seam names (`a.cgroup`), which the test
// writes through the guest agent: an unprivileged user namespace cannot set a real cgroup limit, so
// the KERNEL's limit and kill are not tested here. The kill of a real process of the Sandbox, the
// event on the wire, the spared guest agent and the Harness's record are.

test("a kill of the guest agent's guard ends the Agent's process, empties its shm, and lands in the Harness's record (ADR-0061)", async () => {
  const root = mkdtempSync(join(tmpdir(), "jr2-apart-kills-"));
  const kills = children.memoryKills;
  assert.ok(kills, "a guest agent's domain has the guest agent's kills");
  const app = harnessApp({
    longPollMs: 25,
    runSubmissionFor: () => () => new Promise<void>(() => {}),
    conversationsDir: root,
    memoryKills: (listener) => kills.onKill(listener),
    memoryTold: (teller) => kills.onTold(teller),
  });
  const watch = kills.watch({ agent: "coder", instanceId: "i1" });
  const hog = children.spawner.spawn({ argv: ["sleep", "600"], env: children.env, cwd: "/" });
  const pid = await hog.started;
  await put(join(a.shm, "segment"), "left by the hog");
  await put(join(a.cgroup, "cgroup.procs"), `1\n${pid}\n`);
  await put(join(a.cgroup, "memory.stat"), `anon ${Math.floor(1.9 * 1024 ** 3)}\nshmem 0\n`);
  // The limit last: with it the guard is on, within the second of its probe.
  await put(join(a.cgroup, "memory.max"), `${2 * 1024 ** 3}\n`);
  assert.deepEqual(await hog.exited, { code: null, signal: "SIGKILL" });
  watch.end();
  assert.equal(
    watch.verdict(),
    "killed: memory limit (peak 1.9Gi of 2Gi); use fewer workers or a larger Size",
    "the event came before the exit of the process that it ended",
  );
  assert.deepEqual(await children.spawner.readdir(a.shm), [], "the guest agent emptied its shm folder");
  assert.match(await sh("cat /proc/1/comm"), /jr2-guest/, "the guest agent spared itself");
  const listed = await memoryKills(app);
  assert.ok(listed.length >= 1);
  assert.deepEqual(
    listed.map(({ peak, limit, processes }) => ({ peak, limit, processes })),
    listed.map(() => ({ peak: "1.9Gi", limit: "2Gi", processes: undefined })),
  );
  // Below the limit again, for the next test.
  await put(join(a.cgroup, "memory.stat"), "anon 1024\nshmem 0\n");
  // A kernel kill that the guard missed: the kernel's count rises and `oom` does not, so the cause is
  // the Sandbox's. The first read of the count is the base, and the rise is reported after a second,
  // well after the guard's own kill above.
  await put(join(a.cgroup, "memory.events"), "oom 0\noom_kill 0\n");
  await new Promise((r) => setTimeout(r, 1_200));
  await put(join(a.cgroup, "memory.events"), "oom 0\noom_kill 2\n");
  let kernel: PodMemoryKill | undefined;
  for (let i = 0; i < 100 && kernel === undefined; i++) {
    kernel = (await memoryKills(app)).find((k) => k.processes !== undefined);
    if (kernel === undefined) await new Promise((r) => setTimeout(r, 50));
  }
  assert.deepEqual(
    kernel && { peak: kernel.peak, limit: kernel.limit, processes: kernel.processes, cause: kernel.cause },
    { peak: undefined, limit: "2Gi", processes: 2, cause: "sandbox" },
  );
  await put(join(a.cgroup, "memory.max"), "max\n");
});

async function memoryKills(app: ReturnType<typeof harnessApp>): Promise<PodMemoryKill[]> {
  for (let i = 0; i < 100; i++) {
    const res = await app.request("/memory-kills");
    const listed = ((await res.json()) as MemoryKillsResponse).kills;
    if (listed.length > 0) return listed;
    await new Promise((r) => setTimeout(r, 50));
  }
  return [];
}

test("the guest agent sets umask 002, so each process of the Agent writes group-writable files (ADR-0005)", async () => {
  assert.equal((await sh("umask")).trim(), "0002");
  assert.equal((await sh("touch umask-probe && stat -c %a umask-probe")).trim(), "664");
});

test("read: a file larger than one read takes is a tool error that says what to do, and the connection lives", async () => {
  const dir = join(a.work, "large");
  await sh(`mkdir -p ${dir} && truncate -s 49M ${dir}/big.bin && echo small > ${dir}/small.txt`);
  const { read } = toolsIn(dir);
  assert.match(
    await failure(read!, { path: "big.bin" }),
    /the file is larger than .*, the most that one read takes \(ADR-0084\)\. Read a part of it with bash/,
  );
  assert.equal(await text(read!, { path: "small.txt" }), "small\n", "the same connection answers the next read");
  await assert.rejects(children.spawner.read(join(dir, "small.txt"), { max: 3 }), { code: "ETOOLARGE" });
});

test("lstat looks at a link in the Sandbox, not what it names", async () => {
  const dir = join(a.work, "links");
  await sh(`mkdir -p ${dir} && echo hi > ${dir}/target && ln -s target ${dir}/link`);
  assert.deepEqual(
    { ...(await children.spawner.lstat(join(dir, "link"))), mtimeMs: 0 },
    { kind: "link", size: 6, mtimeMs: 0, target: "target" },
  );
  assert.equal((await children.spawner.lstat(join(dir, "target"))).kind, "file");
  await assert.rejects(children.spawner.lstat(join(dir, "none")), { code: "ENOENT" });
});
