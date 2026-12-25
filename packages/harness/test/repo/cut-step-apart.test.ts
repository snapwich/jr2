// The cut as a step of the Harness, on a filesystem that only the guest agent sees (ADR-0075,
// ADR-0076, ADR-0084): the apart rig (`apartChildren`). The remote, the clone and the Worktrees are
// made and read through the guest agent; on this process's side the same paths are an empty folder,
// and no `node` of jr2's is in the apart Sandbox. So a cut that answers `ready` ran its code here,
// and each git command and each file op of it in the Sandbox. The exec goes through `Execs`, as the
// Orchestrator's start does: `step: "cut"`, with the program's argv.

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { runIn, type ChildPolicy } from "../../src/guest/children.ts";
import type { CutAnswer, CutPaths } from "../../src/repo/cut.ts";
import type { Execs } from "../../src/guest/exec.ts";
import { landingExecs } from "../../src/handoff/handoff-land.ts";
import type { ExecOutcome, ExecRequest } from "@jr2/agent-protocol/wire";
import { apartChildren, type Apart } from "../support/children.ts";
import { fakeFetches } from "../support/fetches.ts";

let a: Apart;
let children: ChildPolicy;
let execs: Execs;
let paths: CutPaths;

const CUT_ARGV = ["/opt/jr2/bin/node", "/opt/jr2/src/cut.ts"];

/** A Git LFS pointer, as `printf` text: an object that no store holds, so a cut of it asks git-lfs. */
const POINTER = `version https://git-lfs.github.com/spec/v1\\noid sha256:${"a".repeat(64)}\\nsize 5\\n`;

async function sh(command: string, cwd = a.root): Promise<string> {
  const r = await runIn(children, ["sh", "-c", command], {
    cwd,
    env: {
      ...children.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    },
    timeoutMs: 30_000,
  });
  assert.equal(r.code, 0, `${command}: ${r.stderr}`);
  return r.stdout.trim();
}

before(async () => {
  a = await apartChildren();
  children = a.children;
  // A remote with `main`, `feature` and `media` (a branch with a Git LFS file), and a clone of it:
  // all in the apart Sandbox.
  await sh(
    [
      "git init -q --bare -b main remote.git",
      "git clone -q remote.git seed",
      "cd seed && echo a > a.txt && git add . && git commit -qm first && git push -q origin main",
      "git switch -qc feature && echo f > f.txt && git add . && git commit -qm feature && git push -q origin feature",
      `git switch -qc media main && printf '${POINTER}' > big.bin && git add . && git commit -qm media && git push -q origin media`,
      `cd .. && mkdir -p ${a.work}/app && git clone -q remote.git ${a.work}/app/default`,
      `mkdir -p ${a.root}/bin`,
    ].join(" && "),
  );
  paths = { workRoot: a.work, gitLfs: "/nonexistent/git-lfs", fetches: fakeFetches().read };
  execs = landingExecs(children, a.work, paths);
});
after(() => a?.close());

/** Start one exec and wait for its output. */
async function exec(id: string, req: ExecRequest): Promise<ExecOutcome> {
  assert.equal(execs.start(id, req), "started");
  for (;;) {
    const r = await execs.read(id, { offset: 0, waitMs: 1000 });
    if (r?.output !== undefined) return r.output;
  }
}

let ids = 0;
/** The cut's exec, as the Orchestrator sends it, and its answer. */
async function cutExec(req: Record<string, unknown>, timeoutMs = 60_000): Promise<CutAnswer> {
  const id = (req.id as string | undefined) ?? `e${++ids}`;
  const out = await exec(`x${++ids}`, {
    argv: [...CUT_ARGV, JSON.stringify({ base: "main", ...req, id })],
    cwd: a.work,
    step: "cut",
    timeoutMs,
    tail: 8000,
  });
  assert.equal(out.outcome, "exited", JSON.stringify(out));
  assert.equal((out as { code: number }).code, 0, JSON.stringify(out));
  return JSON.parse(out.tail.trim().split("\n").pop()!) as CutAnswer;
}

const ready = (x: CutAnswer) => {
  assert.equal(x.outcome, "ready", JSON.stringify(x));
  return x as Extract<CutAnswer, { outcome: "ready" }>;
};
const refusal = (x: CutAnswer): string => {
  assert.equal(x.outcome, "refused", JSON.stringify(x));
  return (x as { reason: string }).reason;
};

test("a cut of a new branch runs in the Harness, and its Worktree is in the Sandbox alone", async () => {
  const path = join(a.work, "app", "fix");
  const got = ready(await cutExec({ id: "c1", path, branch: "fix" }));
  assert.equal(got.found, "none");
  assert.equal(got.branch, "fix");
  assert.equal(got.head, await sh("git -C seed rev-parse main"));
  assert.equal(await sh(`git -C ${path} rev-parse --abbrev-ref HEAD`), "fix");
  assert.equal(await sh(`cat ${path}/a.txt`), "a");
  assert.equal(await sh(`git -C ${path} status --porcelain`), "", "the Worktree's index is the cut's");
  assert.equal(existsSync(path), false, "nothing of the Worktree is in the Harness's files");
  assert.equal(existsSync(join(a.work, "app", "default", ".git")), false);

  // A re-cut: `held` under another id, and the first answer under the same id.
  assert.equal(ready(await cutExec({ id: "c2", path, branch: "fix" })).found, "held");
  assert.equal(ready(await cutExec({ id: "c2", path, branch: "fix" })).found, "held");
  // A branch that the remote has: tracked.
  const feature = ready(await cutExec({ path: join(a.work, "app", "feat"), branch: "feature" }));
  assert.equal(feature.found, "remote");
  assert.equal(await sh(`git -C ${join(a.work, "app", "feat")} rev-parse --abbrev-ref @{u}`), "origin/feature");
});

test("a refused cut changes nothing in the Sandbox", async () => {
  const before = await sh(`git -C ${a.work}/app/default for-each-ref --format='%(refname) %(objectname)'`);
  assert.match(
    refusal(await cutExec({ path: join(a.work, "app", "m"), branch: "taken", expect: "existing" })),
    /taken does not exist, and this cut makes nothing/,
  );
  assert.match(
    refusal(await cutExec({ path: join(a.work, "app", "fix"), branch: "other" })),
    /was cut for fix, not other/,
  );
  assert.match(refusal(await cutExec({ path: join(a.work, "nope", "x"), branch: "x" })), /no Repo Slot "nope"/);
  assert.equal(await sh(`git -C ${a.work}/app/default for-each-ref --format='%(refname) %(objectname)'`), before);
  assert.equal(await sh(`test -e ${a.work}/app/m && echo there || echo gone`), "gone");
});

test("a record that an Agent wrote is not acted on: a forged `cutting` record removes nothing, and a forged record of the path refuses the cut", async () => {
  const records = `${a.work}/app/default/.git/jr2-cuts`;
  await sh(`mkdir -p ${a.root}/precious && echo keep > ${a.root}/precious/f && mkdir -p ${records}`);
  // A record of a path outside the slot, and one whose name is not its path's: neither is undone.
  const forged = (path: string) =>
    JSON.stringify({ state: "cutting", id: "x", path, found: "none", made: { folder: true } }).replace(/'/g, "");
  await sh(`printf '%s' '${forged(`${a.root}/precious`)}' > ${records}/precious.json`);
  await sh(`printf '%s' '${forged(join(a.work, "app", "fix"))}' > ${records}/other.json`);
  await sh(`printf 'not json' > ${records}/w.json && mkdir -p ${a.work}/app/w`);
  ready(await cutExec({ path: join(a.work, "app", "fresh"), branch: "fresh" }));
  assert.equal(await sh(`cat ${a.root}/precious/f`), "keep");
  assert.equal(await sh(`test -e ${a.work}/app/fix/a.txt && echo there`), "there");
  assert.match(refusal(await cutExec({ path: join(a.work, "app", "w"), branch: "w" })), /not in jr2's form/);
  assert.equal(await sh(`test -d ${a.work}/app/w && echo there`), "there", "an Agent's folder stays");
});

test("an exec with the cut's argv and no `step` is an Agent's command: it runs its argv in the Sandbox, where no node of jr2's is", async () => {
  const out = await exec("plain", {
    argv: [...CUT_ARGV, JSON.stringify({ id: "p", base: "main", path: join(a.work, "app", "p"), branch: "p" })],
    cwd: a.work,
    timeoutMs: 30_000,
    tail: 4000,
  });
  assert.equal(out.outcome, "exited");
  assert.equal((out as { code: number }).code, 127, JSON.stringify(out));
  assert.equal(await sh(`test -e ${a.work}/app/p && echo there || echo gone`), "gone");
});

test("a cut that its timeout stops kills what it runs in the Sandbox, settles `timeout`, and frees the clone's lock", async () => {
  // A git-lfs whose ask for the large files of `media` takes 600 seconds.
  const slow = join(a.root, "bin", "slow-lfs");
  await sh(`printf '#!/bin/sh\\nsleep 600\\n' > ${slow} && chmod 755 ${slow}`);
  const slowExecs = landingExecs(children, a.work, { ...paths, gitLfs: slow });
  assert.equal(
    slowExecs.start("slow", {
      argv: [...CUT_ARGV, JSON.stringify({ id: "s", base: "main", path: join(a.work, "app", "s"), branch: "media" })],
      cwd: a.work,
      step: "cut",
      timeoutMs: 3000,
      tail: 4000,
    }),
    "started",
  );
  let out: ExecOutcome | undefined;
  while (out === undefined) out = (await slowExecs.read("slow", { offset: 0, waitMs: 1000 }))?.output;
  assert.equal(out.outcome, "timeout");
  // The slow ask ended with its group: no `sleep 600` is left in the Sandbox.
  await sh("for i in 1 2 3 4 5 6 7 8 9 10; do pgrep -f '[s]leep 600' >/dev/null || exit 0; sleep 0.5; done; exit 1");
  // The next cut of the clone takes the lock, and repairs what the stopped one left.
  ready(await cutExec({ path: join(a.work, "app", "after"), branch: "after" }));
  assert.equal(await sh(`test -e ${a.work}/app/s && echo there || echo gone`), "gone");
});

test("a kill of a cut that runs settles `killed`", async () => {
  const slow = join(a.root, "bin", "slow-lfs");
  const slowExecs = landingExecs(children, a.work, { ...paths, gitLfs: slow });
  slowExecs.start("k", {
    argv: [...CUT_ARGV, JSON.stringify({ id: "k", base: "main", path: join(a.work, "app", "k"), branch: "media" })],
    cwd: a.work,
    step: "cut",
    timeoutMs: 60_000,
    tail: 4000,
  });
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(slowExecs.kill("k"), true);
  const out = (await slowExecs.read("k", { offset: 0 }))?.output;
  assert.deepEqual(out?.outcome, "killed");
  ready(await cutExec({ path: join(a.work, "app", "after2"), branch: "after2" }));
});
