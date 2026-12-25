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
import { Readable } from "node:stream";
import { setImmediate as tick } from "node:timers/promises";
import { runIn, type ChildPolicy } from "../../src/guest/children.ts";
import type { CutAnswer, CutPaths } from "../../src/repo/cut.ts";
import { bundleHandoff, type BundleOptions } from "../../src/handoff/handoff-bundle.ts";
import { landHandoff, landingExecs } from "../../src/handoff/handoff-land.ts";
import type { Execs } from "../../src/guest/exec.ts";
import type { ExecOutcome, HandoffFrame } from "@jr2/agent-protocol/wire";
import { fakeFetches } from "../support/fetches.ts";
import { apartChildren, type Apart } from "../support/children.ts";
import { held } from "../support/held.ts";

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

  // The child: its own clone of the real remote, the cache's fresh word on each fetch, and a git-lfs
  // whose `fetch` puts the objects that the cache holds into the clone's store: the Repo's objects
  // of `piped` and `linked`, and not `kept`, which only the Handoff carries.
  const cache = join(child.root, "cache");
  await sh(
    child,
    `mkdir -p ${child.work}/app ${cache} ${child.root}/bin && git clone -q ${remote} ${child.work}/app/default`,
  );
  for (const name of ["piped", "linked"] as const) {
    await child.children.spawner.write(join(cache, objects[name].oid), objects[name].bytes);
  }
  const gitLfs = join(child.root, "bin", "git-lfs");
  await child.children.spawner.write(
    gitLfs,
    `#!/bin/sh
[ "$1" = fetch ] || exit 9
for f in ${cache}/*; do
  oid=$(basename "$f")
  d=".git/lfs/objects/$(echo "$oid" | cut -c1-2)/$(echo "$oid" | cut -c3-4)"
  mkdir -p "$d" && cp "$f" "$d/$oid"
done
`,
  );
  await sh(child, `chmod 755 ${gitLfs}`);
  childPaths = { workRoot: child.work, gitLfs, fetches: fakeFetches().read };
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
  // The FIFO of the parent's store did not land: the object is the cache's, a regular file.
  assert.equal(await sh(child, `test -f ${store(objects.piped.oid)} && echo file || echo other`), "file");
  assert.equal(await sh(child, `sha256sum ${store(objects.piped.oid)} | cut -c1-64`), objects.piped.oid);
  assert.equal(await sh(child, `test -e ${child.work}/.jr2/handoffs/${id} && echo there || echo gone`), "gone");
});

test("a bundle that comes in parts of 1 byte costs the step about its bytes, and each byte goes on (ADR-0088)", async () => {
  // Below the size of a data frame, so that the step holds each byte until the last one.
  const size = 60_000;
  // V8 compiles this path in its first parts, which costs up to 2 MiB one time, at any size of the bundle.
  const warm = 10_000;
  let before = 0;
  let cost = 0;
  const parts = async function* () {
    for (let i = 0; i < size; i++) {
      // As the parts of a connection come: V8 frees some of what a turn of the event loop used only after it.
      if (i % 100 === 0) await tick();
      if (i === warm) before = held();
      if (i === size - 1) cost = held() - before;
      yield Buffer.from([i % 251]);
    }
  };
  const real = parent.children.spawner;
  const spawner = new Proxy(real, {
    get: (_, name) => {
      if (name === "readStream") {
        return (...args: Parameters<typeof real.readStream>) =>
          args[1] === "handoff.bundle"
            ? { opened: Promise.resolve({ size, links: 1 }), body: Readable.from(parts(), { highWaterMark: 1 }) }
            : real.readStream(...args);
      }
      const value: unknown = Reflect.get(real, name, real);
      return typeof value === "function" ? (value as () => unknown).bind(real) : value;
    },
  });
  const got = await collect(take({}, { ...parent.children, spawner }));
  assert.deepEqual(got.frames.at(-1), { end: true });
  const bundle = got.parts.get("bundle")!;
  assert.equal(bundle.length, size);
  assert.ok(bundle.every((b, i) => b === i % 251));
  // It was above 5 MiB with a Buffer for each part.
  assert.ok(cost < 2, `${cost} MiB for ${size - warm} bytes`);
});

test("in the child, a FIFO in place of the landed bundle is refused and holds nothing; a link in place of a landed object is left out, and the cut is refused when no store holds it", async () => {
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
  // The cache does not hold `kept`, so no store holds it: the cut is refused, naming the file.
  const refused = await cutIn(linked, join(child.work, "app", "linked"), "fix/linked");
  assert.equal(refused.outcome, "refused", JSON.stringify(refused));
  assert.match((refused as { reason: string }).reason, /kept\.bin/);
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
          // The wrapper is the step's git by a seam: jr2 takes the image's git from the system
          // folders, never from the Agents' PATH (ADR-0037).
          {
            workRoot: wrapped.work,
            deadlineMs: 20_000,
            git: { git: join(dir, "git"), path: wrapped.children.env.PATH! },
          },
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

/** A Sandbox of its own (with `env`), whose Worktree's head holds a Git LFS pointer to each of
 * `blobs`, each in its clone's store: its tree, its head, and the oids in the order of the step,
 * sorted. */
async function sandboxWith(blobs: { size: number; byte: number }[], env?: Record<string, string>) {
  const a = await apartChildren(env ? { env } : {});
  const clone = join(a.work, "app", "default");
  const tree = join(a.work, "app", "coder");
  await sh(
    a,
    `mkdir -p ${a.work}/app && git clone -q ${remote} ${clone} && git -C ${clone} worktree add -q -b fix/one ${tree} main`,
  );
  const oids: string[] = [];
  for (const [i, { size, byte }] of blobs.entries()) {
    const oid = createHash("sha256").update(Buffer.alloc(size, byte)).digest("hex");
    oids.push(oid);
    const store = join(clone, ".git", "lfs", "objects", oid.slice(0, 2), oid.slice(2, 4));
    const octal = byte.toString(8).padStart(3, "0");
    await sh(a, `mkdir -p ${store} && head -c ${size} /dev/zero | tr '\\0' '\\${octal}' > ${store}/${oid}`);
    await a.children.spawner.write(join(tree, `big${i}.bin`), lfsPointer(oid, size));
  }
  await sh(a, `cd ${tree} && echo big > big.txt && git add . && git commit -qm big`);
  const tip = await sh(a, `git -C ${tree} rev-parse HEAD`);
  return { a, tree, tip, oids: oids.sort() };
}

/** The frames of a stream as they came, `data` among them, each with the key of its part. */
function framesOf(all: Buffer): { frame: HandoffFrame; key: string | undefined }[] {
  const out: { frame: HandoffFrame; key: string | undefined }[] = [];
  let key: string | undefined;
  let at = 0;
  while (at < all.length) {
    const nl = all.indexOf(0x0a, at);
    const frame = JSON.parse(all.subarray(at, nl).toString()) as HandoffFrame;
    at = nl + 1;
    if ("bundle" in frame) key = "bundle";
    if ("lfs" in frame) key = frame.lfs;
    out.push({ frame, key });
    if ("data" in frame) at += frame.data;
  }
  return out;
}

/** Wait up to 15 s until `ok` holds: a loaded host can be slow to start the step and fill its queue. */
async function eventually(ok: () => boolean | Promise<boolean>): Promise<boolean> {
  for (let i = 0; i < 300; i++) {
    if (await ok()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return ok();
}

const within = <T>(p: Promise<T>, ms: number, what: string): Promise<T> =>
  Promise.race([
    p,
    new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`${what}: not within ${ms} ms`)), ms).unref()),
  ]);

test("a reader that cancels kills the step's git (its process group, SIGKILL), and cancels the stream read that is open", async () => {
  // A git of the Agents' PATH whose `bundle create` hangs, as a git at a slow disk does: the cancel
  // must end it, with its child.
  const dir = mkdtempSync(join(host, "hang-"));
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(
    join(dir, "git"),
    `#!/bin/sh\nfor a in "$@"; do [ "$a" = bundle ] && { sleep 600; exit 0; }; done\nexec '${real}' "$@"\n`,
  );
  chmodSync(join(dir, "git"), 0o755);
  const hung = await sandboxWith([], { PATH: `${dir}:${process.env.PATH ?? "/usr/bin:/bin"}` });
  const big = await sandboxWith([{ size: 8 << 20, byte: 7 }]);
  try {
    // The git: the reader cancels while `git bundle create` runs.
    const spawned: { argv: readonly string[]; exited: Promise<{ signal: string | null }> }[] = [];
    const spawner = hung.a.children.spawner;
    const realSpawn = spawner.spawn.bind(spawner);
    (spawner as { spawn: typeof realSpawn }).spawn = ((...args: Parameters<typeof realSpawn>) => {
      const proc = realSpawn(...args);
      spawned.push({ argv: args[0].argv, exited: proc.exited });
      return proc;
    }) as typeof realSpawn;
    const stream = bundleHandoff(
      hung.a.children,
      { path: hung.tree, head: hung.tip },
      // The hanging git by a seam, as above.
      { workRoot: hung.a.work, deadlineMs: 60_000, git: { git: join(dir, "git"), path: hung.a.children.env.PATH! } },
    );
    const reader = stream.getReader();
    const first = reader.read();
    const bundling = () => spawned.find((s) => s.argv.includes("bundle"));
    assert.ok(await eventually(() => bundling() !== undefined), "the step ran `git bundle create`");
    // The wrapper's sleep is in the group: it is there before the cancel.
    assert.ok(await eventually(async () => (await sh(hung.a, "pgrep -x sleep || true")) !== ""));
    await reader.cancel();
    const exit = await within(bundling()!.exited, 15_000, "the exit of the step's git");
    assert.equal(exit.signal, "SIGKILL");
    assert.ok(
      await eventually(async () => (await sh(hung.a, "pgrep -x sleep || true")) === ""),
      "the git's child ended with its group",
    );
    assert.deepEqual(await first, { done: true, value: undefined });

    // The read: the reader cancels while the step reads a large object, paused behind it.
    const sent: { id: number; kind: string; body: { path?: string } }[] = [];
    const bigSpawner = big.a.children.spawner;
    const realSend = bigSpawner.sendOn.bind(bigSpawner);
    (bigSpawner as { sendOn: typeof realSend }).sendOn = (live, id, kind, body, opens) => {
      sent.push({ id, kind, body: body as { path?: string } });
      return realSend(live, id, kind, body, opens);
    };
    const reads: { path: string; body: { destroyed: boolean } }[] = [];
    const realRead = bigSpawner.readStream.bind(bigSpawner);
    (bigSpawner as { readStream: typeof realRead }).readStream = (root, path, opts) => {
      const r = realRead(root, path, opts);
      reads.push({ path: `${root}/${path}`, body: r.body });
      return r;
    };
    const stream2 = bundleHandoff(
      big.a.children,
      { path: big.tree, head: big.tip },
      { workRoot: big.a.work, highWaterMark: 64 << 10, deadlineMs: 60_000 },
    );
    const reader2 = stream2.getReader();
    await reader2.read();
    const object = () => reads.filter((r) => r.path.endsWith(big.oids[0]!)).at(-1);
    const objectRead = () => sent.filter((f) => f.kind === "streamRead" && f.body.path!.endsWith(big.oids[0]!)).at(-1);
    assert.ok(await eventually(() => object() !== undefined && !object()!.body.destroyed), "the object is read");
    await reader2.cancel();
    assert.ok(await eventually(() => object()!.body.destroyed), "the read's body is destroyed");
    const id = objectRead()!.id;
    assert.ok(
      await eventually(() => sent.some((f) => f.kind === "cancel" && f.id === id)),
      "the guest agent was told to cancel the stream read",
    );
    // No credit goes after the cancel: the guest agent reads no more of the file.
    const at = sent.findIndex((f) => f.kind === "cancel" && f.id === id);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(sent.slice(at + 1).filter((f) => f.kind === "credit" && f.id === id).length, 0);
  } finally {
    hung.a.close();
    big.a.close();
  }
});

test("the deadline's clock runs again when the reader catches up: a step that then waits is refused at the deadline, after each byte of the part before", async () => {
  // Two objects: the reader holds the step paused in the first past the deadline; then the read of
  // the second gives nothing, as a guest agent that does not send does.
  const s = await sandboxWith([
    { size: 4 << 20, byte: 7 },
    { size: 4 << 20, byte: 9 },
  ]);
  try {
    const [firstOid, stalledOid] = s.oids as [string, string];
    const spawner = s.a.children.spawner;
    const realRead = spawner.readStream.bind(spawner);
    const stalled: Readable[] = [];
    let opens = 0;
    (spawner as { readStream: typeof realRead }).readStream = (root, path, opts) => {
      if (!path.endsWith(stalledOid)) return realRead(root, path, opts);
      // The first open is the check of its size; the second is the read that hangs.
      if (++opens === 1) return realRead(root, path, opts);
      const body = new Readable({ read() {} });
      stalled.push(body);
      return { opened: Promise.resolve({ size: 4 << 20, links: 1 }), body };
    };
    const stream = bundleHandoff(
      s.a.children,
      { path: s.tree, head: s.tip },
      { workRoot: s.a.work, highWaterMark: 64 << 10, deadlineMs: 3_000 },
    );
    const reader = stream.getReader();
    const first = await reader.read();
    await new Promise((r) => setTimeout(r, 4_000));
    const chunks: Buffer[] = first.done ? [] : [Buffer.from(first.value)];
    const resumed = Date.now();
    const all = (async () => {
      for (;;) {
        const n = await reader.read();
        if (n.done) return Buffer.concat(chunks);
        chunks.push(Buffer.from(n.value));
      }
    })();
    const bytes = await within(all, 15_000, "the stream's end");
    // The clock ran again at the resume: the refusal comes within the time that was left.
    assert.ok(Date.now() - resumed < 10_000);
    const frames = framesOf(bytes);
    assert.deepEqual(frames.at(-1)!.frame, { refused: "the bundle step passed its deadline of 3 s" });
    // The pause did not count: each byte of the first object came before the refusal.
    let firstBytes = 0;
    let at = 0;
    for (const { frame, key } of frames) {
      const nl = bytes.indexOf(0x0a, at);
      at = nl + 1;
      if ("data" in frame) {
        if (key === firstOid) firstBytes += frame.data;
        at += frame.data;
      }
    }
    assert.equal(firstBytes, 4 << 20);
    assert.ok(
      frames.some(({ frame }) => "lfs" in frame && frame.lfs === stalledOid),
      "the step went on to the second",
    );
    assert.equal(stalled.length, 1);
    assert.ok(stalled[0]!.destroyed, "the read that waited is ended at the deadline");
  } finally {
    s.a.close();
  }
});

test("a guest agent that sends a part a byte at a time gives few data frames, not one for each part", async () => {
  // An Agent cannot choose the guest agent's parts, but the guest agent's word is the Sandbox's: each
  // frame is work for the Orchestrator, so the step gathers the bytes.
  const n = 3000;
  const s = await sandboxWith([{ size: n, byte: 5 }]);
  try {
    const oid = s.oids[0]!;
    const spawner = s.a.children.spawner;
    const realRead = spawner.readStream.bind(spawner);
    (spawner as { readStream: typeof realRead }).readStream = (root, path, opts) => {
      const r = realRead(root, path, opts);
      if (!path.endsWith(oid)) return r;
      const body = Readable.from(
        (async function* () {
          for await (const part of r.body as AsyncIterable<Buffer>) {
            for (const byte of part) {
              await new Promise((done) => setImmediate(done));
              yield Buffer.from([byte]);
            }
          }
        })(),
        { objectMode: false },
      );
      body.on("close", () => r.body.destroy());
      return { opened: r.opened, body };
    };
    const got = await collect(
      bundleHandoff(s.a.children, { path: s.tree, head: s.tip }, { workRoot: s.a.work, deadlineMs: 30_000 }),
    );
    assert.deepEqual(got.frames.at(-1), { end: true });
    assert.deepEqual(got.parts.get(oid), Buffer.alloc(n, 5));
    const data = framesOf(got.all).filter(({ frame, key }) => "data" in frame && key === oid).length;
    assert.ok(data <= 2, `${data} data frames for ${n} bytes`);
  } finally {
    s.a.close();
  }
});
