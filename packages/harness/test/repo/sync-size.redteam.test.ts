// REDTEAM E-3 (validation, 2026-12-20). Proves: the sync (`sync.ts`, ADR-0067) copies EACH commit
// that the Agent's branch holds after the pushed commit, with two git processes for each, in the
// Harness's one serialized queue, with no bound on the count, no bound on the whole time and no
// abort. The branch is the Sandbox's: Workspace code can commit on it at any time. (A commit object
// of 48 MiB was also tried on 2026-12-20: the sync answered `not-synced` and the Harness's rss rose
// by 34 MiB, so the size of one commit is no defect.)
// Fixed: a sync copies at most `SYNC_MAX_COMMITS` (1000) commits, and above that it answers
// `not-synced` with the reason at once; the whole sync has `SYNC_DEADLINE_MS`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SYNC_MAX_COMMITS, syncer } from "../../src/repo/sync.ts";
import { testChildren } from "../support/children.ts";

const AGENT = {
  GIT_AUTHOR_NAME: "Agent",
  GIT_AUTHOR_EMAIL: "agent@example.test",
  GIT_COMMITTER_NAME: "Agent",
  GIT_COMMITTER_EMAIL: "agent@example.test",
};

async function pod() {
  const root = await mkdtemp(join(tmpdir(), "jr2-redteam-sync-"));
  const globalConfig = join(root, "gitconfig");
  await writeFile(globalConfig, "");
  const env = { ...process.env, ...AGENT, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_SYSTEM: "/dev/null" };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 1 << 30,
    }).trim();
  const tree = join(root, "work", "app", "default");
  await mkdir(tree, { recursive: true });
  git(tree, "init", "-q", "-b", "main");
  await writeFile(join(tree, "README.md"), "base\n");
  git(tree, "add", ".");
  git(tree, "commit", "-q", "-m", "base");
  git(tree, "checkout", "-q", "-b", "jr2/work");
  await writeFile(join(tree, "a.txt"), "a\n");
  git(tree, "add", ".");
  git(tree, "commit", "-q", "-m", "one");
  const source = git(tree, "rev-parse", "HEAD");
  // The published commit: one squashed commit with the Agent's tree, as the Effector makes it. It is
  // in the Agent's repository already here, so the sync needs no bundle.
  const published = execFileSync("git", ["commit-tree", `${source}^{tree}`, "-p", "main", "-m", "squashed"], {
    cwd: tree,
    env: { ...env, GIT_COMMITTER_NAME: "jr2 bot", GIT_COMMITTER_EMAIL: "bot@example.test" },
    encoding: "utf8",
  }).trim();
  const sync = syncer({ children: testChildren({ tmp: root }), env: { GIT_CONFIG_GLOBAL: globalConfig } });
  return { root, tree, git, source, published, sync, env };
}

test("REDTEAM E-3a: a sync of more commits after the pushed one than its bound moves nothing, at once", async () => {
  const p = await pod();
  const COMMITS = Number(process.env.REDTEAM_COMMITS ?? 2000);
  // Workspace code commits on the branch after the pin: `git fast-import` makes them quickly.
  let stream = "";
  for (let i = 0; i < COMMITS; i++) {
    stream +=
      `commit refs/heads/jr2/work\ncommitter Agent <agent@example.test> ${1800000000 + i} +0000\n` +
      `data 2\nc\n${i === 0 ? `from ${p.source}\n` : ""}\n`;
  }
  execFileSync("git", ["fast-import", "--quiet"], { cwd: p.tree, env: p.env, input: stream });
  const started = Date.now();
  const answer = await p.sync({ worktree: p.tree, branch: "jr2/work", published: p.published, source: p.source });
  const ms = Date.now() - started;
  console.log(
    `E-3a: ${COMMITS} commits after the pushed one: sync ${JSON.stringify(answer).slice(0, 120)} in ${ms} ms ` +
      `(${(ms / COMMITS).toFixed(1)} ms for each commit; one sync at a time in this Harness)`,
  );
  // Above the bound the sync moves nothing, and says why; below it, it copies them.
  if (COMMITS > SYNC_MAX_COMMITS) {
    assert.equal(answer.sync, "not-synced");
    assert.match((answer as { reason: string }).reason, /more than 1000 commits after the pushed commit/);
  } else {
    assert.equal(answer.sync, "synced");
  }
  assert.ok(ms < 5_000, `the sync held the Harness's sync queue for ${ms} ms for ${COMMITS} commits`);
});
