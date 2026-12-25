// REDTEAM G-6 (validation, 2026-12-20). Proves: a second attach (ADR-0063) runs git in the Agent's
// own repository (`/work/<slot>/default`), whose config the Agent's uid can write, and no step of
// the attach has a deadline (`attach.ts` `exec`: `runIn` with no `timeoutMs`). Workspace code as
// uid 1000, with the stock git, adds `include.path = <a FIFO>` to that config: git waits on the open
// of the FIFO, so the attach never ends. No program is replaced and no folder of PATH is written
// (compare E-4, which needs a writable PATH folder).
// The real `attacher`, the real `jr2-guest`, the real git. Fixed: each step of the attach but the
// clone and the checkout has `ATTACH_STEP_MS` (30 s), so the second attach ends with a fault that
// names the step's command. The wait is 45 s: the bound and a margin.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  constants,
  mkdirSync,
  openSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { attacher } from "../../src/repo/attach.ts";
import { testChildren } from "../support/children.ts";

test("REDTEAM G-6: an include of a FIFO in the Agent's git config ends the next attach with a fault, in a bounded time", async () => {
  const root = mkdtempSync(join(tmpdir(), "jr2-redteam-attach-"));
  const globalConfig = join(root, "gitconfig");
  writeFileSync(globalConfig, "");
  const sealed = { GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_SYSTEM: "/dev/null" };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, env: { ...process.env, ...sealed }, encoding: "utf8" }).trim();
  const src = join(root, "src");
  mkdirSync(src);
  git(src, "init", "-q", "-b", "main");
  git(src, "-c", "user.email=t@jr2", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "one");
  const bare = join(root, "app.git");
  git(root, "clone", "-q", "--bare", src, bare);
  git(bare, "config", "uploadpack.allowFilter", "true");
  const workRoot = join(root, "work");
  const attach = attacher({
    children: testChildren({ tmp: root }),
    paths: { workRoot, cloneUrl: () => `file://${bare}`, gitLfs: "/opt/jr2/bin/git-lfs" },
    env: sealed,
    log: () => {},
  });
  const request = { slots: [{ slot: "app", url: "https://example.test/acme/app.git" }] };
  await attach(request);

  // Workspace code, as the Agent's uid: one FIFO and one line of the repository's own config.
  const fifo = join(root, "work", "fifo");
  execFileSync("mkfifo", [fifo]);
  const config = join(workRoot, "app", "default", ".git", "config");
  const clean = readFileSync(config);
  appendFileSync(config, `[include]\n\tpath = ${fifo}\n`);

  const waitMs = Number(process.env.REDTEAM_WAIT_MS ?? 45_000);
  const started = Date.now();
  const second = attach(request).then(
    () => "ended",
    (err: Error) => `failed: ${err.message.slice(0, 200)}`,
  );
  const outcome = await Promise.race([second, sleep(waitMs).then(() => "still running")]);
  console.log(`G-6: ${Date.now() - started} ms after the second attach started, it is: ${outcome}`);
  // Free the git that waits, so the test's guest agent can end: the config as it was, then one
  // writer on the FIFO.
  writeFileSync(config, clean);
  // A writer that does not wait: once jr2 stopped the git, no reader holds the FIFO (ENXIO).
  try {
    closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK));
  } catch {
    // No git waits on it.
  }
  await Promise.race([second, sleep(10_000)]);
  assert.notEqual(outcome, "still running", `the second attach did not end in ${waitMs} ms`);
  assert.match(outcome, /^failed: the attach failed: `git .*` did not end in 30 s, so jr2 stopped it/);
});
