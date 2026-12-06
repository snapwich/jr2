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
import { CUSTODIAN_ATTACH_PATHS } from "../src/attach.ts";
import { custodianCutPaths } from "../src/cut.ts";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");

const ALLOWED: Readonly<Record<string, string>> = {
  // The Harness's own files.
  "keep.ts": "the Harness's own files: the conversations' entries, under JR2_CONVERSATIONS_DIR",
  "record.ts": "the Harness's own files: the conversations and their records, under JR2_CONVERSATIONS_DIR",
  "transcript.ts": "the Harness's own files: the conversations' transcripts, under JR2_CONVERSATIONS_DIR",
  "pod-kills.ts": "the Harness's own files: memory-kills.jsonl beside the conversations",
  "module-paths-guard.ts": "the Harness's own files: /dev/termination-log of its own container",
  "pod-main.ts": "the Harness's own files: /dev/termination-log of its own container",
  "custodian-main.ts":
    "the Harness's own files: /dev/termination-log and its output folder in its own container (a Custodian, ADR-0076)",
  "custodian-wire.ts":
    "the Harness's own files: its key pair in JR2_KEY_DIR, a memory volume of its container (ADR-0058)",
  "output-folder.ts":
    "the Harness's own files: its output folder, where pi writes a long output before it is copied into the Sandbox",
  "startup.ts":
    "the Harness's own files: its own process's gitconfig check, and the git of the Instance Harness, which has no Sandbox",
  // The confined-child path, which goes with the old design.
  "spawner.ts": "waits for step 2b: the confined child (`effector confine … -- effector spawner`), a local process",
  "children.ts":
    "waits for step 2b: the confined child's rules and probe (`harnessRules`, `probeLandlock`, `ownReal`); the rest is the Harness's own files (Stand-ins, output folder, the Instance Harness's Frame check)",
  "memory-guard.ts":
    "waits for step 2b: the guard of the confined child and of the Instance Harness, each in its own container; with a guest agent the guest agent guards the Sandbox's cgroup (Go, ADR-0061) and this module is not used",
  // What must move into the guest agent, or to the Harness's side.
  "project-context.ts":
    "waits for step 2b: the confined child's path alone, the user-context mount checks (stat, mountinfo, lstat); with a guest agent the Harness reads the project context through the guest agent (project-context-guest.ts, ADR-0062)",
  "project-context-main.ts":
    "waits for step 2b: the confined child's loader, a Node child that walks AGENTS.md and skills; with a guest agent no child runs (ADR-0062)",
  "step-io-local.ts":
    "waits for step 2b: the confined child's seam of jr2's steps, when the cut runs as a program in the Sandbox (node's fs, its git, the flock); with a guest agent each step goes through the guest agent (step-io.ts, ADR-0076)",
  "handoff-bundle-main.ts":
    "waits for step 2b: the confined child's bundle step, a Node program in the Sandbox; with a guest agent the Harness runs the step itself (handoff-guest.ts, ADR-0080)",
  "handoff-land-main.ts":
    "waits for step 2b: the confined child's land process, a Node program in the Sandbox; with a guest agent the Harness lands the files itself (handoff-guest.ts, ADR-0080)",
  "workspace-shell.ts":
    "waits for step 2b: a person's shell socket in the Harness folder, which the CLI reaches by `kubectl exec` into the Sandbox pod",
  "briefing.ts":
    "waits for step 2b: the Sandbox's Size from its cgroup's memory.max: move the data to the Harness's side",
};

/** A module specifier of one of the three, in an import, an export, a require or a dynamic import. */
const SPECIFIER = /["'](?:node:)?(?:fs|fs\/promises|child_process)["']/;

test("each module that reaches a filesystem or starts a process itself is named, with its reason (ADR-0084)", () => {
  const modules = readdirSync(SRC).filter((n) => n.endsWith(".ts"));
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
  for (const name of ["custodian-main.ts", "repo-network.ts", "proxy-reach.ts", "step-io.ts", "cut-step.ts"]) {
    const named = [...codeOf(name).matchAll(/\/opt\/jr2[^\s"'`),;]*/g)]
      .map((m) => m[0])
      .filter((p) => p !== GUEST && p !== GIT_LFS);
    assert.deepEqual(named, [], `${name} names a path of jr2's runtime volume`);
  }
  // It takes none of the old composition's paths: the node cache, jr2's LFS and fetch programs,
  // the cut's lock program, jr2's gitconfig on the runtime volume.
  const main = codeOf("custodian-main.ts");
  for (const old of ["POD_PATHS", "POD_CUT_PATHS", "RUNTIME_GITCONFIG", "RUNTIME_BIN", "CONFINER", "readStandIns"]) {
    assert.doesNotMatch(main, new RegExp(`\\b${old}\\b`), `custodian-main.ts uses ${old}`);
  }
  // The attach and the cut of a Custodian name git-lfs alone, by its absolute path: no program of
  // the old design (jr2-lfs, jr2-upload-pack, the cut's lock).
  assert.doesNotMatch(JSON.stringify(CUSTODIAN_ATTACH_PATHS), /\/opt\/jr2/);
  const cutPaths = custodianCutPaths(async () => []);
  assert.equal(cutPaths.gitLfs, GIT_LFS);
  assert.doesNotMatch(JSON.stringify({ ...cutPaths, gitLfs: "" }), /\/opt\/jr2|jr2-lfs|jr2-upload-pack/);
  // Each process that the attach and the cut start in an apart Sandbox is checked too
  // (egress-apart.test.ts): git-lfs runs by its path, and a git-lfs on the PATH is never run.
});
