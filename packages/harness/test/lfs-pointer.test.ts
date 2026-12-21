// `batchBlobs` reads the output of a git in the Sandbox, which Workspace code can write (H-7, TH-2):
// it reads each well-formed answer, and it throws on each header that names no object of the output.
// Each of its three callers makes the throw a fault of its own step.

import { test } from "node:test";
import assert from "node:assert/strict";
import { batchBlobs, pointersOfRange, type GitCall } from "../src/lfs-pointer.ts";
import { lfsFilesOf, type NetGit } from "../src/repo-network.ts";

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
