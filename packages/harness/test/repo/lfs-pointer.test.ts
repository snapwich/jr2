// `batchBlobs` reads the output of a git in the Sandbox, which Workspace code can write (H-7, TH-2):
// it reads each well-formed answer, and it throws on each header that names no object of the output.
// Each of its three callers makes the throw a fault of its own step.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { batchBlobs, pointersOfRange, type GitCall } from "../../src/repo/lfs-pointer.ts";
import { lfsFilesOf, type NetGit } from "../../src/repo/repo-network.ts";

const SHA = "a".repeat(40);

test("batchBlobs reads each blob of a well-formed answer, and skips a missing object", () => {
  const out = Buffer.from(`${SHA} blob 3\nabc\n${"b".repeat(40)} missing\n${SHA} tree 0\n\n${SHA} blob 0\n\n`);
  assert.deepEqual(
    batchBlobs(out).map((b) => b.toString()),
    ["abc", ""],
  );
});

for (const [name, text] of [
  ["a negative size", "a blob -12\n"],
  ["a size that is no number", `${SHA} blob 1e3\n`],
  ["a size that is no safe integer", `${SHA} blob 99999999999999999999\n`],
  ["a size past the end of the output", `${SHA} blob 64\nabc\n`],
] as const) {
  test(`batchBlobs throws on ${name}, and ends`, () => {
    assert.throws(() => batchBlobs(Buffer.from(text)), /git cat-file --batch gave a malformed answer/);
  });
}

test("pointersOfRange (the bundle step and the child's cut) throws on a malformed answer of cat-file --batch", async () => {
  const git: GitCall = async (args) => {
    if (args[0] === "rev-list") return { code: 0, out: Buffer.from(`${SHA}\n`), err: "" };
    if (args[1]?.startsWith("--batch-check")) return { code: 0, out: Buffer.from(`${SHA} blob 12\n`), err: "" };
    return { code: 0, out: Buffer.from("a blob -12\n"), err: "" };
  };
  await assert.rejects(pointersOfRange(git, `${SHA}\n`), /malformed answer/);
});

test("lfsFilesOf (the attach and the cut) throws on a malformed answer of cat-file --batch", async () => {
  const git: NetGit = async (args) => {
    if (args[0] === "rev-list") return { code: 0, out: Buffer.from(`${SHA} a.txt\n`), err: "" };
    if (args[1]?.startsWith("--batch-check")) return { code: 0, out: Buffer.from(`${SHA} blob 12\n`), err: "" };
    return { code: 0, out: Buffer.from("a blob -12\n"), err: "" };
  };
  await assert.rejects(lfsFilesOf(git, SHA), /malformed answer/);
});

/** A git that runs the real `git` in `dir`, as `NetGit` runs it in the clone. */
function realGit(dir: string): NetGit {
  return (args, opts) =>
    new Promise((resolve) => {
      const child = spawn("git", args, { cwd: dir });
      const out: Buffer[] = [];
      let err = "";
      child.stdout.on("data", (c: Buffer) => out.push(c));
      child.stderr.on("data", (c: Buffer) => (err += c.toString()));
      child.on("close", (code) => resolve({ code: code ?? 1, out: Buffer.concat(out), err }));
      // A git that reads no stdin can end before the write: that EPIPE is not a failure of the call.
      child.stdin.on("error", () => {});
      child.stdin.end(opts?.stdin ?? "");
    });
}

const pointerText = (name: string): string =>
  `version https://git-lfs.github.com/spec/v1\noid sha256:${createHash("sha256").update(name).digest("hex")}\nsize ${name.length}\n`;

test("lfsFilesOf gives each pointer its own path when an object is missing from the answer (TH-2)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jr2-lfs-files-"));
  try {
    const run = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
    run("init", "-q");
    for (const name of ["a.bin", "b.bin", "c.bin", "d.bin"]) await writeFile(join(dir, name), pointerText(name));
    run("add", ".");
    run("-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "pointers");
    const commit = run("rev-parse", "HEAD");
    // The object of a.bin goes from the store after the size check: `cat-file --batch` answers
    // `<sha> missing` for it, first, and each later answer is one place earlier than its request.
    const gone = run("rev-parse", "HEAD:a.bin");
    const git = realGit(dir);
    const files = await lfsFilesOf(async (args, opts) => {
      if (args[0] === "cat-file" && args[1] === "--batch") {
        await rm(join(dir, ".git", "objects", gone.slice(0, 2), gone.slice(2)));
        const answer = await git(args, opts);
        assert.match(answer.out.toString(), new RegExp(`^${gone} missing\n`));
        return answer;
      }
      return git(args, opts);
    }, commit);
    assert.deepEqual(
      files.map((f) => [f.path, f.oid]).sort(),
      ["b.bin", "c.bin", "d.bin"].map((n) => [n, createHash("sha256").update(n).digest("hex")]),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("lfsFilesOf skips an answer that names no requested object, and pairs the rest by their own ids (TH-2)", async () => {
  const [one, two, other] = ["1", "2", "3"].map((c) => c.repeat(40));
  const git: NetGit = async (args) => {
    if (args[0] === "rev-list") return { code: 0, out: Buffer.from(`${one} one.bin\n${two} two.bin\n`), err: "" };
    if (args[1]?.startsWith("--batch-check"))
      return { code: 0, out: Buffer.from(`${one} blob 200\n${two} blob 200\n`), err: "" };
    // An answer for no request, then the two answers in the other order.
    const parts = [
      [other, pointerText("other")],
      [two, pointerText("two")],
      [one, pointerText("one")],
    ];
    return { code: 0, out: Buffer.from(parts.map(([id, t]) => `${id} blob ${t!.length}\n${t}\n`).join("")), err: "" };
  };
  const files = await lfsFilesOf(git, SHA);
  assert.deepEqual(
    files.map((f) => [f.path, f.size]),
    [
      ["two.bin", 3],
      ["one.bin", 3],
    ],
  );
});
