// The attach (ADR-0063) through REAL git: per Repo Slot a clone of the Repo's url, `default/` on the
// Binding's base, and what a second attach after a kill finds (ADR-0004, ADR-0051). Each step runs
// through a guest agent, as the Harness of a Custodian runs it. The url here is a `file://` url of a
// bare repository (the `cloneUrl` seam), so no `proxy` is needed; egress-apart.test.ts runs the
// attach against a stand-in `proxy` and cache, with Git LFS and the cache's word.
//
// The developer's own git config is sealed out: `GIT_CONFIG_SYSTEM=/dev/null`, and a temp file as
// the global config.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AttachFault, attacher, attachFault } from "../src/attach.ts";
import { lfsHookText } from "../src/repo-network.ts";
import { testChildren } from "./support/children.ts";

const URL_ = "https://example.test/acme/app.git";
const IDENTITY = "example.test/acme/app";
const KEY = "example-test-acme-app-12345678";
/** jr2's git-lfs by its path. No file of these Repos is an LFS file, so git never starts it. */
const GIT_LFS = "/opt/jr2/bin/git-lfs";

async function layout() {
  const root = await mkdtemp(join(tmpdir(), "jr2-harness-attach-"));
  const globalConfig = join(root, "gitconfig");
  await writeFile(globalConfig, "");
  const sealed = { GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_SYSTEM: "/dev/null" };
  const env = { ...process.env, ...sealed };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const src = join(root, "src");
  await mkdir(src);
  git(src, "init", "-q", "-b", "main");
  const commit = (m: string) =>
    git(src, "-c", "user.email=t@jr2", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", m);
  commit("one");
  git(src, "branch", "develop");
  commit("two");
  const remotes = join(root, "remotes");
  await mkdir(remotes);
  const bare = join(remotes, "app.git");
  git(root, "clone", "-q", "--bare", src, bare);
  git(bare, "config", "uploadpack.allowFilter", "true");
  const workRoot = join(root, "work");
  const children = testChildren({ tmp: root });
  const attach = attacher({
    children,
    paths: {
      workRoot,
      cloneUrl: (s) => `file://${join(remotes, `${s.slot === "app" ? "app" : s.key}.git`)}`,
      gitLfs: GIT_LFS,
    },
    env: sealed,
    log: () => {},
  });
  /** A clone as the first attach makes it, before its checkout: what a kill can leave. */
  const cloneOnly = async (dflt: string) => {
    await mkdir(join(dflt, ".."), { recursive: true });
    git(root, "clone", "-q", "--no-checkout", `file://${bare}`, dflt);
  };
  return { root, src, bare, remotes, git, workRoot, globalConfig, attach, cloneOnly };
}

test("attach clones each slot from its url, keeps gc off, and cuts no Worktree", async () => {
  const l = await layout();
  const res = await l.attach({ slots: [{ slot: "app", url: URL_, identity: IDENTITY, key: KEY }] });
  const dflt = join(l.workRoot, "app", "default");
  assert.deepEqual(res, { repos: { app: join(l.workRoot, "app") }, bases: { app: "main" } });
  assert.equal(l.git(dflt, "branch", "--show-current"), "main", "default/ stays on the real default branch");
  assert.equal(l.git(dflt, "worktree", "list", "--porcelain").split("worktree ").length, 2, "only the clone");
  assert.equal(l.git(dflt, "config", "gc.auto"), "0");
  assert.equal(l.git(dflt, "config", "maintenance.auto"), "false");
  assert.equal(l.git(dflt, "remote", "get-url", "origin"), `file://${l.bare}`);
  assert.equal(l.git(dflt, "config", "--local", "jr2.base"), "main");
  // No `git lfs install`: nothing global, and no hooksPath anywhere.
  assert.equal((await readFile(l.globalConfig, "utf8")).includes("lfs"), false);
  assert.throws(() => l.git(dflt, "config", "core.hooksPath"));
});

test("a ref that IS the default branch keeps the branch attached", async () => {
  const l = await layout();
  const res = await l.attach({ slots: [{ slot: "app", url: URL_, identity: IDENTITY, key: KEY, ref: "main" }] });
  const dflt = join(l.workRoot, "app", "default");
  assert.equal(l.git(dflt, "symbolic-ref", "--short", "HEAD"), "main");
  assert.equal(res.bases.app, "main");
});

test("a ref to another branch: default/ holds it, tracked, and the frozen default branch goes", async () => {
  const l = await layout();
  const res = await l.attach({ slots: [{ slot: "app", url: URL_, identity: IDENTITY, key: KEY, ref: "develop" }] });
  const dflt = join(l.workRoot, "app", "default");
  assert.equal(l.git(dflt, "symbolic-ref", "--short", "HEAD"), "develop");
  assert.equal(l.git(dflt, "rev-parse", "HEAD"), l.git(l.src, "rev-parse", "develop"));
  assert.equal(l.git(dflt, "branch", "--list", "main"), "", "a stale local main cannot answer a cut");
  assert.equal(res.bases.app, "develop");
});

test("a ref to a tag or a commit: default/ is detached there, and it is the base", async () => {
  const l = await layout();
  l.git(l.src, "tag", "v3", "develop");
  l.git(l.bare, "fetch", "-q", l.src, "refs/tags/v3:refs/tags/v3");
  const res = await l.attach({ slots: [{ slot: "app", url: URL_, identity: IDENTITY, key: KEY, ref: "v3" }] });
  const dflt = join(l.workRoot, "app", "default");
  assert.equal(l.git(dflt, "rev-parse", "HEAD"), l.git(l.src, "rev-parse", "v3"));
  assert.equal(l.git(dflt, "branch", "--show-current"), "");
  assert.equal(res.bases.app, "v3");
});

test("a re-attach changes nothing: an Agent's edit, and a moved remote-tracking ref", async () => {
  const l = await layout();
  const req = { slots: [{ slot: "app", url: URL_, identity: IDENTITY, key: KEY, ref: "develop" }] };
  const first = await l.attach(req);
  const dflt = join(l.workRoot, "app", "default");
  l.git(dflt, "update-ref", "refs/remotes/origin/develop", l.git(l.src, "rev-parse", "main"));
  await writeFile(join(dflt, "edit"), "an Agent's edit in default/");
  const second = await l.attach(req);
  assert.deepEqual(second, first);
  assert.ok(existsSync(join(dflt, "edit")));
  assert.equal(l.git(dflt, "rev-parse", "HEAD"), l.git(l.src, "rev-parse", "develop"));
});

test("attach is idempotent: a second attach finds everything present and answers the same paths", async () => {
  const l = await layout();
  const req = { slots: [{ slot: "app", url: URL_, identity: IDENTITY, key: KEY }] };
  const first = await l.attach(req);
  const dflt = join(l.workRoot, "app", "default");
  await writeFile(join(dflt, "work-in-progress"), "kept");
  const second = await l.attach(req);
  assert.deepEqual(second, first);
  assert.ok(existsSync(join(dflt, "work-in-progress")), "default/ is not reset");
});

test("a failed step names its slot and carries git's own stderr", async () => {
  const l = await layout();
  const err = await l
    .attach({
      slots: [
        { slot: "app", url: URL_, identity: IDENTITY, key: KEY },
        { slot: "infra", url: "https://example.test/infra.git", identity: "example.test/infra", key: "missing-repo" },
      ],
    })
    .then(
      () => assert.fail("expected the attach to fail"),
      (e: unknown) => e,
    );
  assert.ok(err instanceof AttachFault);
  assert.equal(err.slot, "infra");
  assert.match(err.message, /slot "infra"/);
  assert.match(err.message, /git clone/);
  assert.match(err.message, /missing-repo/, "git's own words name the absent repository");
});

test("attachFault refuses a slot that starts with a dot, and keeps a dot inside a name", () => {
  const slot = { slot: "app", url: "u", identity: "i", key: "k" };
  for (const name of [".jr2", ".hidden"]) {
    assert.match(
      attachFault({ slots: [{ ...slot, slot: name }] }) ?? "",
      /cannot start with "\.", because \/work\/\.jr2\/ is reserved for jr2 \(ADR-0075\)/,
    );
  }
  assert.equal(attachFault({ slots: [{ ...slot, slot: "v2.x" }] }), undefined);
});

test("attachFault refuses a body that is not an AttachRequest, naming what is wrong", () => {
  const slot = { slot: "app", url: URL_, identity: IDENTITY, key: KEY };
  assert.equal(attachFault({ slots: [slot] }), undefined);
  assert.equal(attachFault({ slots: [{ ...slot, ref: "main" }] }), undefined);
  assert.match(attachFault(undefined) ?? "", /AttachRequest/);
  assert.match(attachFault({ slots: [] }) ?? "", /names no Repo Slot/);
  assert.match(attachFault({ slots: [{ ...slot, key: undefined }] }) ?? "", /key/);
  assert.match(attachFault({ slots: [{ ...slot, ref: 3 }] }) ?? "", /ref/);
  // The slot and key are directory names under /work and /repos: never a path out of them.
  for (const bad of ["..", ".", "a/b", ""]) {
    assert.match(attachFault({ slots: [{ ...slot, slot: bad }] }) ?? "", /slot/, `slot ${bad}`);
    assert.match(attachFault({ slots: [{ ...slot, key: bad }] }) ?? "", /key/, `key ${bad}`);
  }
  assert.match(attachFault({ slots: [slot, slot] }) ?? "", /twice/);
});

// --- What a second attach finds ----------------------------------------------------------------------

const LFS_HOOKS = ["post-checkout", "post-commit", "post-merge", "pre-push"] as const;

test("the attach writes git-lfs's four hooks by absolute path, and only where the clone has none", async () => {
  const l = await layout();
  const dflt = join(l.workRoot, "app", "default");
  const mine = "#!/bin/sh\necho mine\n";
  await l.attach({ slots: [{ slot: "app", url: URL_, identity: IDENTITY, key: KEY }] });
  const hooks = join(dflt, ".git", "hooks");
  // A hook that a user wrote after the first attach.
  await writeFile(join(hooks, "post-commit"), mine, { mode: 0o755 });
  await l.attach({ slots: [{ slot: "app", url: URL_, identity: IDENTITY, key: KEY }] });
  assert.equal(await readFile(join(hooks, "post-commit"), "utf8"), mine, "a hook that a user wrote stays");
  for (const hook of LFS_HOOKS.filter((h) => h !== "post-commit")) {
    assert.equal(await readFile(join(hooks, hook), "utf8"), lfsHookText(hook, GIT_LFS), hook);
    assert.ok(((await stat(join(hooks, hook))).mode & 0o111) !== 0, `${hook} is executable`);
  }
  assert.deepEqual(
    (await readdir(hooks)).filter((f) => f.includes("jr2-tmp")),
    [],
    "no temp file is left",
  );
});

test("a kill between the clone and the checkout: the next attach clones again and places default/ on the base", async () => {
  const l = await layout();
  const dflt = join(l.workRoot, "app", "default");
  await l.cloneOnly(dflt);
  const res = await l.attach({ slots: [{ slot: "app", url: URL_, identity: IDENTITY, key: KEY, ref: "develop" }] });
  assert.equal(res.bases.app, "develop");
  assert.equal(l.git(dflt, "symbolic-ref", "--short", "HEAD"), "develop");
  assert.equal(l.git(dflt, "rev-parse", "HEAD"), l.git(l.src, "rev-parse", "develop"));
  assert.equal(l.git(dflt, "status", "--porcelain"), "", "default/ holds the base's files");
  assert.equal(l.git(dflt, "config", "--local", "jr2.base"), "develop");
});

/** A file in the base, so that a checkout writes something: `a.txt` and `b.txt` on main. */
function withFiles(l: Awaited<ReturnType<typeof layout>>) {
  execFileSync("sh", ["-c", "printf 'aaa\\n' > a.txt && printf 'bbb\\n' > b.txt"], { cwd: l.src });
  l.git(l.src, "add", ".");
  l.git(l.src, "-c", "user.email=t@jr2", "-c", "user.name=t", "commit", "-q", "-m", "files");
  l.git(l.src, "push", "-q", l.bare, "main");
}

test("a kill inside the checkout: the next attach clones again and places default/", async () => {
  const l = await layout();
  withFiles(l);
  const dflt = join(l.workRoot, "app", "default");
  await l.cloneOnly(dflt);
  // What a checkout killed half way leaves: one file half written, the index lock, a ref lock.
  await writeFile(join(dflt, "a.txt"), "aa");
  await writeFile(join(dflt, ".git", "index.lock"), "");
  await writeFile(join(dflt, ".git", "HEAD.lock"), "");
  await writeFile(join(dflt, ".git", "refs", "heads", "main.lock"), "");
  const res = await l.attach({ slots: [{ slot: "app", url: URL_, identity: IDENTITY, key: KEY }] });
  assert.equal(res.bases.app, "main");
  assert.equal(l.git(dflt, "rev-parse", "HEAD"), l.git(l.src, "rev-parse", "main"));
  assert.equal(l.git(dflt, "status", "--porcelain"), "", "default/ holds the base's files");
  assert.equal(await readFile(join(dflt, "a.txt"), "utf8"), "aaa\n");
  assert.equal(existsSync(join(dflt, ".git", "index.lock")), false);
});

test("an empty Repo attaches: no checkout, and an empty base", async () => {
  const l = await layout();
  l.git(l.root, "init", "-q", "--bare", join(l.remotes, "empty.git"));
  const req = { slots: [{ slot: "e", url: URL_, identity: IDENTITY, key: "empty" }] };
  assert.deepEqual((await l.attach(req)).bases, { e: "" });
  assert.deepEqual((await l.attach(req)).bases, { e: "" }, "a second attach also works");
});

test("a key that an Agent gave a second value: a second attach sets one value again", async () => {
  const l = await layout();
  const req = { slots: [{ slot: "app", url: URL_, identity: IDENTITY, key: KEY }] };
  await l.attach(req);
  const dflt = join(l.workRoot, "app", "default");
  l.git(dflt, "config", "--add", "filter.lfs.required", "false");
  l.git(dflt, "config", "--add", "gc.auto", "5");
  await l.attach(req);
  assert.equal(l.git(dflt, "config", "--get-all", "filter.lfs.required"), "true");
  assert.equal(l.git(dflt, "config", "--get-all", "gc.auto"), "0");
});

test("an empty Repo, then an Agent's work in default/ and the remote's first commit: a re-attach keeps the work", async () => {
  const l = await layout();
  const bare = join(l.remotes, "empty.git");
  l.git(l.root, "init", "-q", "--bare", bare);
  const req = { slots: [{ slot: "e", url: URL_, identity: IDENTITY, key: "empty" }] };
  assert.deepEqual((await l.attach(req)).bases, { e: "" });
  const dflt = join(l.workRoot, "e", "default");
  // An Agent's commit, and an edit that it did not commit yet.
  await writeFile(join(dflt, "work.txt"), "committed\n");
  l.git(dflt, "add", "work.txt");
  l.git(dflt, "-c", "user.email=a@jr2", "-c", "user.name=a", "commit", "-q", "-m", "agent");
  const agentCommit = l.git(dflt, "rev-parse", "HEAD");
  await writeFile(join(dflt, "work.txt"), "edited\n");
  // The remote gets its first commit.
  const other = join(l.root, "other");
  l.git(l.root, "init", "-q", "-b", "main", other);
  l.git(other, "-c", "user.email=t@jr2", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "first");
  l.git(other, "push", "-q", bare, "main");
  // A live git of the Agent's holds the index.
  await writeFile(join(dflt, ".git", "index.lock"), "");
  assert.deepEqual((await l.attach(req)).bases, { e: "" }, "the recorded base stays");
  assert.equal(await readFile(join(dflt, "work.txt"), "utf8"), "edited\n", "the edit stays");
  assert.equal(l.git(dflt, "rev-parse", "HEAD"), agentCommit, "the commit stays");
  assert.ok(existsSync(join(dflt, ".git", "index.lock")), "the attach removes no lock of a placed clone");
});

test("a clone whose jr2.base someone removed: a re-attach forces nothing, keeps the work, and records the base", async () => {
  const l = await layout();
  withFiles(l);
  const req = { slots: [{ slot: "app", url: URL_, identity: IDENTITY, key: KEY, ref: "develop" }] };
  await l.attach(req);
  const dflt = join(l.workRoot, "app", "default");
  l.git(dflt, "config", "--unset", "jr2.base");
  await writeFile(join(dflt, "work.txt"), "uncommitted\n");
  l.git(dflt, "-c", "core.hooksPath=/dev/null", "checkout", "-q", "-b", "agent-work");
  await writeFile(join(dflt, ".git", "index.lock"), "");
  assert.deepEqual((await l.attach(req)).bases, { app: "develop" });
  assert.equal(l.git(dflt, "symbolic-ref", "--short", "HEAD"), "agent-work", "no checkout ran");
  assert.equal(await readFile(join(dflt, "work.txt"), "utf8"), "uncommitted\n");
  assert.ok(existsSync(join(dflt, ".git", "index.lock")), "no lock was removed");
  assert.equal(l.git(dflt, "config", "--local", "jr2.base"), "develop");
});

test("a re-attach writes no key that holds its value, and removes only a config.lock that a kill left", async () => {
  const l = await layout();
  const req = { slots: [{ slot: "app", url: URL_, identity: IDENTITY, key: KEY }] };
  await l.attach(req);
  const dflt = join(l.workRoot, "app", "default");
  const lock = join(dflt, ".git", "config.lock");
  // A git of an Agent's holds the config now: a re-attach that has nothing to write does not wait on it.
  await writeFile(lock, "");
  assert.deepEqual((await l.attach(req)).bases, { app: "main" });
  assert.ok(existsSync(lock), "a young lock stays");
  // A kill in a write of an earlier re-attach: an old lock, and a key to write again.
  const old = new Date(Date.now() - 5 * 60_000);
  await utimes(lock, old, old);
  execFileSync("sh", ["-c", `printf '[gc]\\n\\tauto = 5\\n' >> ${JSON.stringify(join(dflt, ".git", "config"))}`]);
  assert.deepEqual((await l.attach(req)).bases, { app: "main" });
  assert.equal(existsSync(lock), false, "the old lock went");
  assert.equal(l.git(dflt, "config", "--get-all", "gc.auto"), "0");
});
