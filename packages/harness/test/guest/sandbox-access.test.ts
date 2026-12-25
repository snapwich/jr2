// The debt of the move of the Harness out of the Sandbox, kept in sight (ADR-0084): a module of the
// Harness that imports `node:fs`, `node:fs/promises` or `node:child_process` touches a filesystem or
// starts a process ITSELF, in the Harness's container. That is right for the Harness's own files,
// and wrong for each file and process of the Sandbox, which the Harness reaches through the guest
// agent's spawner alone (`spawner.ts`). Each module that imports one of them is named below, with one
// line: the Harness's own files, or what waits for step 2b. A new import fails this test until it
// is named here, with its reason.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CUSTODIAN_ATTACH_PATHS } from "../../src/repo/attach.ts";
import { custodianCutPaths } from "../../src/repo/cut.ts";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src");

/** The files that the Harness shares with the Orchestrator run in the Harness's container too. */
const SHARED = join(SRC, "..", "..", "agent-protocol", "src");

const ALLOWED: Readonly<Record<string, string>> = {
  // The Harness's own files.
  "turn/keep.ts": "the Harness's own files: the conversations' entries, under JR2_CONVERSATIONS_DIR",
  "engine/record.ts": "the Harness's own files: the conversations and their records, under JR2_CONVERSATIONS_DIR",
  "engine/transcript.ts": "the Harness's own files: the conversations' transcripts, under JR2_CONVERSATIONS_DIR",
  "guest/pod-kills.ts": "the Harness's own files: memory-kills.jsonl beside the conversations",
  "lib/module-paths-guard.ts": "the Harness's own files: /dev/termination-log of its own container",
  "server/custodian-main.ts":
    "the Harness's own files: /dev/termination-log and its output folder in its own container (a Custodian, ADR-0076)",
  "server/custodian-wire.ts":
    "the Harness's own files: its key pair in JR2_KEY_DIR, a memory volume of its container (ADR-0058)",
  "tools/output-folder.ts":
    "the Harness's own files: its output folder, where pi writes a long output before it is copied into the Sandbox",
  "guest/children.ts":
    "the Harness's own files: its output folder, and the Instance Harness's check that a Frame's folder is there",
  "claude-code/claude-session.ts":
    "the Harness's own files: the copy of a guest harness's session and its id, under JR2_CONVERSATIONS_DIR (ADR-0086)",
  "turn/briefing.ts":
    "waits for step 2b: the Sandbox's Size from its cgroup's memory.max: move the data to the Harness's side",
};

/** A module specifier of one of the three, in an import, an export, a require or a dynamic import. */
const SPECIFIER = /["'](?:node:)?(?:fs|fs\/promises|child_process)["']/;

test("each module that reaches a filesystem or starts a process itself is named, with its reason (ADR-0084)", () => {
  const modules = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((n) => n.endsWith(".ts"));
  const touching = modules.filter((n) => SPECIFIER.test(readFileSync(join(SRC, n), "utf8")));
  const unnamed = touching.filter((n) => !(n in ALLOWED));
  assert.deepEqual(
    unnamed,
    [],
    "these modules import node:fs, node:fs/promises or node:child_process: reach the Sandbox through the spawner, or name the module here with its reason",
  );
  const stale = Object.keys(ALLOWED).filter((n) => !touching.includes(n));
  assert.deepEqual(stale, [], "these modules no longer import any of the three: take them off the list");
  for (const [name, why] of Object.entries(ALLOWED)) {
    assert.match(why, /^(the Harness's own files: |waits for step 2b: )/, name);
  }
});

test("no file of @jr2/agent-protocol reaches a filesystem or starts a process itself (ADR-0084)", () => {
  const shared = readdirSync(SHARED, { recursive: true, encoding: "utf8" }).filter((n) => n.endsWith(".ts"));
  assert.ok(shared.includes("wire.ts"), "the shared files are where this test reads them");
  assert.deepEqual(
    shared.filter((n) => SPECIFIER.test(readFileSync(join(SHARED, n), "utf8"))),
    [],
  );
});

/** The programs of jr2's in a Sandbox of a Custodian that the Harness names (ADR-0037, ADR-0053):
 * the guest agent, and the static git-lfs beside it, which the attach and the cut call by its
 * absolute path. */
const GUEST = "/opt/jr2/bin/jr2-guest";
const GIT_LFS = "/opt/jr2/bin/git-lfs";

/** The code of a module, without its comments. */
const codeOf = (name: string): string =>
  readFileSync(join(SRC, name), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");

test("no code path of a guest transport names a path under /opt/jr2 but the guest agent and git-lfs (ADR-0037, ADR-0053)", () => {
  // The Custodian's composition, and the modules that only it and the guest's steps use.
  for (const name of [
    "server/custodian-main.ts",
    "repo/repo-network.ts",
    "provider/proxy-reach.ts",
    "repo/step-io.ts",
    "repo/cut-step.ts",
    "repo/attach.ts",
    "repo/cut.ts",
  ]) {
    const named = [...codeOf(name).matchAll(/\/opt\/jr2[^\s"'`),;]*/g)]
      .map((m) => m[0])
      .filter((p) => p !== GUEST && p !== GIT_LFS);
    assert.deepEqual(named, [], `${name} names a path of jr2's runtime volume`);
  }
  // The attach and the cut of a Custodian name git-lfs alone, by its absolute path.
  assert.doesNotMatch(JSON.stringify(CUSTODIAN_ATTACH_PATHS), /\/opt\/jr2/);
  const cutPaths = custodianCutPaths(async () => []);
  assert.equal(cutPaths.gitLfs, GIT_LFS);
  assert.doesNotMatch(JSON.stringify({ ...cutPaths, gitLfs: "" }), /\/opt\/jr2/);
  // Each process that the attach and the cut start in an apart Sandbox is checked too
  // (egress-apart.test.ts): git-lfs runs by its path, and a git-lfs on the PATH is never run.
});
