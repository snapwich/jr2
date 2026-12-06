// A Handoff carried between two Sandboxes whose files the Harness does not share (ADR-0076,
// ADR-0080, ADR-0084): two apart guest agents (`apartChildren`), the parent's and the child's. The
// bundle step, the land and the child's cut each run in this process, and each git command and each
// file op of them in its own Sandbox, through its guest agent. The real remote is outside both apart
// roots, so both clones reach it, as both reach the Instance's cache.

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runIn, type ChildPolicy } from "../src/children.ts";
import type { CutAnswer, CutPaths } from "../src/cut.ts";
import { bundleHandoff, type BundleOptions } from "../src/handoff-bundle.ts";
import { landHandoff, landingExecs } from "../src/handoff-land.ts";
import type { Execs } from "../src/exec.ts";
import type { ExecOutcome, HandoffFrame } from "../src/wire.ts";
import { apartChildren, type Apart } from "./support/children.ts";

const CUT_ARGV = ["/opt/jr2/bin/node", "/opt/jr2/src/cut.ts"];
const GIT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Coder",
  GIT_AUTHOR_EMAIL: "coder@example.test",
  GIT_COMMITTER_NAME: "Coder",
  GIT_COMMITTER_EMAIL: "coder@example.test",
};

let host: string;
let remote: string;
let parent: Apart;
let child: Apart;
let childExecs: Execs;
let childPaths: CutPaths;
/** The coder's Worktree in the parent, its head, and its Git LFS objects. */
let coder: string;
let head: string;
const objects: Record<"kept" | "piped" | "linked", { oid: string; bytes: Buffer }> = {} as never;

async function sh(a: Apart, command: string): Promise<string> {
  const r = await runIn(a.children, ["sh", "-c", command], {
    cwd: a.root,
    env: { ...a.children.env, ...GIT_ENV },
    timeoutMs: 30_000,
  });
  assert.equal(r.code, 0, `${command}: ${r.stderr}`);
  return r.stdout.trim();
}

const lfsPointer = (oid: string, size: number) =>
  `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${size}\n`;

before(async () => {
  host = mkdtempSync(join(tmpdir(), "handoff-apart-"));
  remote = join(host, "remote.git");
  execFileSync("git", ["init", "-q", "-b", "main", "--bare", remote]);
  const seed = join(host, "seed");
  execFileSync("git", ["clone", "-q", remote, seed], { stdio: "ignore" });
  writeFileSync(join(seed, "a.txt"), "a\n");
  const g = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: seed, stdio: "ignore" });
  g("add", ".");
  g("commit", "-qm", "base");
  g("push", "-q", "origin", "HEAD:main");

  parent = await apartChildren();
  child = await apartChildren();
  // The parent: its clone, and the coder's branch with a commit and three Git LFS pointers, whose
  // objects its store holds.
  coder = join(parent.work, "app", "coder");
  const clone = join(parent.work, "app", "default");
  await sh(
    parent,
    `mkdir -p ${parent.work}/app && git clone -q ${remote} ${clone} && git -C ${clone} worktree add -q -b fix/one ${coder} main`,
  );
  for (const name of ["kept", "piped", "linked"] as const) {
    const bytes = Buffer.from(`the large file ${name}\n`.repeat(100));
    const oid = createHash("sha256").update(bytes).digest("hex");
    objects[name] = { oid, bytes };
    const store = join(clone, ".git", "lfs", "objects", oid.slice(0, 2), oid.slice(2, 4));
    await sh(parent, `mkdir -p ${store}`);
    await parent.children.spawner.write(join(store, oid), bytes);
    await parent.children.spawner.write(join(coder, `${name}.bin`), lfsPointer(oid, bytes.length));
  }
  await parent.children.spawner.write(join(coder, "fix.txt"), "the fix\n");
  await sh(parent, `cd ${coder} && git add . && git commit -qm 'the fix'`);
  head = await sh(parent, `git -C ${coder} rev-parse HEAD`);
  // In the parent's store, a FIFO in place of one object and a link in place of another.
  const at = (oid: string) => join(clone, ".git", "lfs", "objects", oid.slice(0, 2), oid.slice(2, 4), oid);
  await sh(parent, `rm ${at(objects.piped.oid)} && mkfifo ${at(objects.piped.oid)}`);
  await sh(
    parent,
    `printf 'the large file linked' > ${parent.root}/secret && rm ${at(objects.linked.oid)} && ln -s ${parent.root}/secret ${at(objects.linked.oid)}`,
  );

  // The child: its own clone of the real remote, and a jr2-lfs that finds no large file missing.
  await sh(child, `mkdir -p ${child.work}/app ${child.root}/bin && git clone -q ${remote} ${child.work}/app/default`);
  await child.children.spawner.write(
    join(child.root, "bin", "jr2-lfs"),
    `#!/bin/sh\necho '${JSON.stringify({ pointers: 0, asked: 0, missing: [] })}'\n`,
  );
  await sh(child, `chmod 755 ${child.root}/bin/jr2-lfs`);
  childPaths = {
    workRoot: child.work,
    lock: [],
    gitLfs: "/nonexistent/git-lfs",
    jr2Lfs: join(child.root, "bin", "jr2-lfs"),
  };
  childExecs = landingExecs(child.children, child.work, childPaths);
});
after(() => {
  parent?.close();
  child?.close();
  if (host) rmSync(host, { recursive: true, force: true });
});

/** The stream's bytes, and its frames but `data`, with each part's bytes by `bundle` or its oid. */
async function collect(stream: ReadableStream<Uint8Array>) {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(Buffer.from(c));
  const all = Buffer.concat(chunks);
  const frames: HandoffFrame[] = [];
  const parts = new Map<string, Buffer>();
  let key: string | undefined;
  let at = 0;
  while (at < all.length) {
    const nl = all.indexOf(0x0a, at);
    const f = JSON.parse(all.subarray(at, nl).toString()) as HandoffFrame;
    at = nl + 1;
    if ("data" in f) {
      parts.set(key!, Buffer.concat([parts.get(key!) ?? Buffer.alloc(0), all.subarray(at, at + f.data)]));
      at += f.data;
      continue;
    }
    frames.push(f);
    if ("bundle" in f) key = "bundle";
    if ("lfs" in f) key = f.lfs;
  }
  return { all, frames, parts };
}

const take = (opts: BundleOptions = {}, from: ChildPolicy = parent.children) =>
  bundleHandoff(from, { path: coder, head }, { workRoot: parent.work, ...opts });

/** The body of the child's land: the source's parts and their end, as the Orchestrator writes it. */
const bodyOf = (all: Buffer) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new Uint8Array(all));
      c.close();
    },
  });

async function cutIn(id: string, path: string, branch = "fix/one"): Promise<CutAnswer> {
  assert.equal(
    childExecs.start(id, {
      argv: [...CUT_ARGV, JSON.stringify({ id, base: "main", path, branch, handoff: head })],
      cwd: child.work,
      step: "cut",
      timeoutMs: 60_000,
      tail: 8000,
    }),
    "started",
  );
  let out: ExecOutcome | undefined;
  while (out === undefined) out = (await childExecs.read(id, { offset: 0, waitMs: 1000 }))?.output;
  assert.equal(out.outcome, "exited", JSON.stringify(out));
  return JSON.parse(out.tail.trim().split("\n").pop()!) as CutAnswer;
}

const land = (id: string, all: Buffer) =>
  landHandoff(child.children, id, bodyOf(all), { workRoot: child.work, started: (x) => childExecs.knows(x) });

test("a Handoff carried between two apart Sandboxes: the bundle and its one good Git LFS object; a FIFO and a link in the parent's store are left out and hold nothing", async () => {
  const started = Date.now();
  const got = await collect(take({ deadlineMs: 20_000 }));
  assert.ok(Date.now() - started < 15_000, "no read waited at the FIFO");
  assert.deepEqual(got.frames.at(-1), { end: true });
  assert.deepEqual(
    got.frames.filter((f) => "lfs" in f).map((f) => (f as { lfs: string }).lfs),
    [objects.kept.oid],
  );
  assert.deepEqual(got.parts.get(objects.kept.oid), objects.kept.bytes);

  const id = "0b7c5e1a-4d2f-4c55-9a51-6f1d2e3c4b5a";
  assert.deepEqual(await land(id, got.all), { landed: true });
  assert.equal(
    await sh(child, `cat ${child.work}/.jr2/handoffs/${id}/lfs/${objects.kept.oid} | sha256sum | cut -c1-64`),
    objects.kept.oid,
  );

  const final = join(child.work, "app", "final");
  const answer = await cutIn(id, final);
  assert.equal(answer.outcome, "ready", JSON.stringify(answer));
  assert.equal((answer as { found: string }).found, "handoff");
  assert.equal(await sh(child, `git -C ${final} log -1 --format='%H %an %s'`), `${head} Coder the fix`);
  assert.equal(await sh(child, `cat ${final}/fix.txt`), "the fix");
  const store = (oid: string) =>
    `${child.work}/app/default/.git/lfs/objects/${oid.slice(0, 2)}/${oid.slice(2, 4)}/${oid}`;
  assert.equal(await sh(child, `sha256sum ${store(objects.kept.oid)} | cut -c1-64`), objects.kept.oid);
  assert.equal(await sh(child, `test -e ${store(objects.piped.oid)} && echo there || echo gone`), "gone");
  assert.equal(await sh(child, `test -e ${child.work}/.jr2/handoffs/${id} && echo there || echo gone`), "gone");
});

test("in the child, a FIFO in place of the landed bundle is refused and holds nothing; a link in place of a landed object is left out", async () => {
  const got = await collect(take());
  const piped = "1d2e3c4b-0b7c-4c55-9a51-6f1d2e3c4b5a";
  assert.deepEqual(await land(piped, got.all), { landed: true });
  const folder = `${child.work}/.jr2/handoffs/${piped}`;
  await sh(child, `rm ${folder}/bundle && mkfifo ${folder}/bundle`);
  const started = Date.now();
  const answer = await cutIn(piped, join(child.work, "app", "piped"), "fix/piped");
  assert.deepEqual(answer, { outcome: "refused", reason: "the Handoff's bundle is not a regular file" });
  assert.ok(Date.now() - started < 15_000);

  const linked = "2e3c4b5a-0b7c-4c55-9a51-6f1d2e3c4b5a";
  assert.deepEqual(await land(linked, got.all), { landed: true });
  const lfs = `${child.work}/.jr2/handoffs/${linked}/lfs/${objects.kept.oid}`;
  // The same bytes, through a link: the safe read refuses the link, so the object is not taken.
  await sh(child, `cp ${lfs} ${child.root}/copy && rm ${lfs} && ln -s ${child.root}/copy ${lfs}`);
  const store = `${child.work}/app/default/.git/lfs/objects/${objects.kept.oid.slice(0, 2)}/${objects.kept.oid.slice(2, 4)}/${objects.kept.oid}`;
  await sh(child, `rm -f ${store}`);
  const ready = await cutIn(linked, join(child.work, "app", "linked"), "fix/linked");
  assert.equal(ready.outcome, "ready", JSON.stringify(ready));
  assert.equal(await sh(child, `test -e ${store} && echo there || echo gone`), "gone");
});

test("in the parent, a FIFO or a link in place of the bundle that git wrote is refused, and no read waits", async () => {
  // A git of the Agents' PATH that, after it wrote the bundle, puts a FIFO or a link in its place.
  for (const plant of ['mkfifo "$f"', 'ln -s /etc/hostname "$f"']) {
    const dir = mkdtempSync(join(host, "wrap-"));
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    writeFileSync(
      join(dir, "git"),
      `#!/bin/sh\n'${real}' "$@"; rc=$?\nprev=""; make=0\nfor a in "$@"; do\n  if [ "$make" = 1 ] && [ "$prev" = -q ]; then f="$a"; rm -f "$f"; ${plant}; fi\n  [ "$a" = create ] && make=1\n  prev="$a"\ndone\nexit $rc\n`,
    );
    chmodSync(join(dir, "git"), 0o755);
    const wrapped = await apartChildren({ env: { PATH: `${dir}:${process.env.PATH ?? "/usr/bin:/bin"}` } });
    try {
      // A Sandbox of its own, whose PATH finds the wrapper first: a clone and a commit to hand off.
      const clone = join(wrapped.work, "app", "default");
      await sh(
        wrapped,
        `mkdir -p ${wrapped.work}/app && git clone -q ${remote} ${clone} && git -C ${clone} worktree add -q -b fix/one ${wrapped.work}/app/coder main && cd ${wrapped.work}/app/coder && echo x > x.txt && git add . && git commit -qm x`,
      );
      const tip = await sh(wrapped, `git -C ${wrapped.work}/app/coder rev-parse HEAD`);
      const started = Date.now();
      const got = await collect(
        bundleHandoff(
          wrapped.children,
          { path: `${wrapped.work}/app/coder`, head: tip },
          { workRoot: wrapped.work, deadlineMs: 20_000 },
        ),
      );
      assert.deepEqual(got.frames, [{ refused: "the bundle is not a regular file" }], plant);
      assert.ok(Date.now() - started < 15_000, plant);
    } finally {
      wrapped.close();
    }
  }
});

test("the deadline counts the step's own time: a reader that holds the step paused past the deadline gets each byte and the end", async () => {
  // A large object in a Sandbox of its own, and a reader that takes the first chunk and then waits
  // longer than the deadline.
  const big = await apartChildren();
  try {
    const clone = join(big.work, "app", "default");
    const tree = join(big.work, "app", "coder");
    await sh(
      big,
      `mkdir -p ${big.work}/app && git clone -q ${remote} ${clone} && git -C ${clone} worktree add -q -b fix/one ${tree} main`,
    );
    const bytes = Buffer.alloc(3 << 20, 7);
    const oid = createHash("sha256").update(bytes).digest("hex");
    const store = join(clone, ".git", "lfs", "objects", oid.slice(0, 2), oid.slice(2, 4));
    await sh(big, `mkdir -p ${store} && head -c ${bytes.length} /dev/zero | tr '\\0' '\\7' > ${store}/${oid}`);
    await big.children.spawner.write(join(tree, "big.bin"), lfsPointer(oid, bytes.length));
    await sh(big, `cd ${tree} && git add . && git commit -qm big`);
    const tip = await sh(big, `git -C ${tree} rev-parse HEAD`);
    const stream = bundleHandoff(
      big.children,
      { path: tree, head: tip },
      { workRoot: big.work, highWaterMark: 64 << 10, deadlineMs: 3_000 },
    );
    const reader = stream.getReader();
    const first = await reader.read();
    await new Promise((r) => setTimeout(r, 4_000));
    const got = await collect(
      new ReadableStream<Uint8Array>({
        start(c) {
          if (!first.done) c.enqueue(first.value);
        },
        async pull(c) {
          const next = await reader.read();
          if (next.done) c.close();
          else c.enqueue(next.value);
        },
      }),
    );
    assert.deepEqual(got.frames.at(-1), { end: true }, JSON.stringify(got.frames.slice(-2)));
    assert.deepEqual(got.parts.get(oid), bytes);
  } finally {
    big.close();
  }
});
