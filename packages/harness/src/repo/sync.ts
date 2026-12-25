// The sync (ADR-0067): after every push whose published commit is not the Agent's own, the Agent's
// branch moves to the published commits, HERE, in the Harness container, on `POST /sync`. The
// Workspace's Effector re-created the Agent's commits — as signed copies, or as one squashed commit,
// signed or not — and pushed them; their bundle travels to this container through the
// Orchestrator, never through a shared volume (the Worktree stays read-only on the credentialed
// side). The sync reads no signature. The procedure:
//
//   0. `published == source`: the push published the Agent's own commit — `skipped`, nothing
//      changes.
//   1. The bundle, when the request carries one: `git bundle verify`, then `git bundle unbundle`
//      (objects only; no ref of the bundle is written).
//   2. `published` is a commit, and its tree is `source`'s — else `not-synced`.
//   3. A rebase whose branch is this one, or a merge, cherry-pick, revert or sequence in a worktree
//      whose HEAD is this branch: `busy`, and nothing changes.
//   4. T, the branch now: T is `published`, or `published` is in T's history — `already`. `source`
//      is not in T's history — `not-synced` (the Agent rewrote; the next push decides). More than
//      `SYNC_MAX_COMMITS` commits after `source` — `not-synced` too. Else every commit after
//      `source` is copied as its raw object with only its parent lines changed (`source` →
//      `published`, an earlier copy → its new id), an old `gpgsig` dropped.
//   5. The new tip's tree is T's — else `not-synced`.
//   6. `git update-ref refs/heads/<branch> <new> <T>`: a compare-and-swap, so a commit made while
//      the sync ran is never lost; on a lost race, again from 4, at most 3 times.
//
// The whole sync has `SYNC_DEADLINE_MS`; past it, it stops and moves nothing (`not-synced`).
//
// So the files, the index, HEAD and the stash never change: one ref moves, and commit objects are
// written. Every git call runs under a cleared environment and a config that names no hook, no
// fsmonitor, no alternate-refs command and no maintenance (measured: with them, a planted
// reference-transaction hook moved the branch back after a "synced"). The answer is a report, not a
// fact: the Agent owns the repository and can move the branch at any time, so the next push trusts
// none of it and derives everything again from the remote and the Agent's objects.
//
// The repository is the Agent's, so every git call also runs in the Sandbox, through the guest agent
// (`children.ts`, ADR-0084): a filter or a textconv that the shared `.git/config` names runs in
// git's process there, and never in the Harness's pod. The bundle is written and removed, and the
// repository's git dirs are listed and their state files read, through the guest agent too. The
// Harness process touches no path of the Agent's.

import { randomUUID } from "node:crypto";
import { runIn, type ChildPolicy } from "../guest/children.ts";
import type { FileOps } from "../guest/spawner.ts";
import { isAbsolute, join, resolve } from "node:path";
import type { SyncAnswer, SyncRequest } from "@jr2/agent-protocol/wire";

/** The config every sync git call gets: nothing the Agent's repository names runs, and no index of
 * commits or objects that an Agent can write changes what git reads. A commit-graph gives each
 * commit its tree, its parents and its generation, and a multi-pack-index gives each object its
 * place in a pack; git 2.56 reads both without a check of the object's hash, so a forged file in
 * `objects/info` or `objects/pack` gives a commit another tree. With them off, git reads each commit
 * from its object. */
const CLEAN = [
  "-c",
  "core.commitGraph=false",
  "-c",
  "core.multiPackIndex=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "gc.auto=0",
  "-c",
  "maintenance.auto=false",
  "-c",
  "core.logAllRefUpdates=always",
  "-c",
  "core.alternateRefsCommand=true",
];

/** The most commits after the pushed one that a sync copies. Each costs two git processes in the
 * Sandbox, one after the other, and the Harness runs one sync at a time: so a branch that Workspace
 * code filled with commits after the pin would hold the queue for hours (2.5 ms a commit on a local
 * guest agent, with no bound but `rev-list`'s buffer). An Agent commits a few times while a push
 * runs; above the bound the sync moves nothing, and the next push decides, as for a rewritten
 * branch. */
export const SYNC_MAX_COMMITS = 1000;

/** The longest that one sync runs, its git calls together: then it stops, and moves nothing. Each
 * git call has its own 120 s too. */
export const SYNC_DEADLINE_MS = 5 * 60_000;

/** A full commit id: sha-1 or sha-256, as the Effector's pairs are. */
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const BRANCH = /^[A-Za-z0-9._/-]+$/;

/** What `POST /sync` refuses before anything runs: a body that is not a sync request. */
export function syncFault(body: unknown, workRoot = "/work"): string | undefined {
  if (typeof body !== "object" || body === null) return "a sync request is an object";
  const b = body as Record<string, unknown>;
  if (typeof b.worktree !== "string" || !isAbsolute(b.worktree) || !resolve(b.worktree).startsWith(`${workRoot}/`)) {
    return `worktree must be an absolute path under ${workRoot}`;
  }
  if (typeof b.branch !== "string" || !BRANCH.test(b.branch) || b.branch.includes("..")) {
    return "branch is not a branch name the sync moves";
  }
  if (typeof b.published !== "string" || !SHA.test(b.published)) return "published is not a full commit id";
  if (typeof b.source !== "string" || !SHA.test(b.source)) return "source is not a full commit id";
  if (b.bundle !== undefined && typeof b.bundle !== "string") return "bundle is base64 text";
  return undefined;
}

/** The tests' seams: an env beside the cleared one, and a call just before each compare-and-swap
 * (where a test commits, as the Agent can while the sync runs). Production sets neither. */
type SyncSeams = {
  env?: NodeJS.ProcessEnv;
  beforeMove?: () => Promise<void>;
  /** A test's bounds, in place of `SYNC_MAX_COMMITS` and `SYNC_DEADLINE_MS`. */
  maxCommits?: number;
  deadlineMs?: number;
};

/**
 * The sync, bound to the work root. Calls are serialized: two syncs of one branch would race on
 * its ref. `children` is the domain, where its git runs (ADR-0076).
 */
export function syncer(opts: SyncSeams & { children: ChildPolicy }) {
  let queue: Promise<unknown> = Promise.resolve();
  return (req: SyncRequest): Promise<SyncAnswer> => {
    const run = queue.then(() => sync(req, opts));
    queue = run.catch(() => {});
    return run;
  };
}

/** The sync, in its deadline: past it, each git call that runs stops, and the answer says so. A
 * branch that moved keeps its answer: the deadline can only come after that move. */
async function sync(req: SyncRequest, seams: SyncSeams & { children: ChildPolicy }): Promise<SyncAnswer> {
  if (req.published === req.source)
    return { sync: "skipped", reason: "the push published your own commit: nothing to move" };
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), seams.deadlineMs ?? SYNC_DEADLINE_MS);
  try {
    const answer = await syncIn(req, seams, deadline.signal);
    if (!deadline.signal.aborted || answer.sync === "synced") return answer;
    return {
      sync: "not-synced",
      reason: `the sync did not end in ${Math.round((seams.deadlineMs ?? SYNC_DEADLINE_MS) / 1000)} s, so jr2 moved nothing`,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function syncIn(
  req: SyncRequest,
  seams: SyncSeams & { children: ChildPolicy },
  signal: AbortSignal,
): Promise<SyncAnswer> {
  // The bundle is in the domain's TMPDIR, written and at the end removed by the spawner, and its git
  // reads it there (ADR-0076). Its git reads no global config (`GIT_CONFIG_GLOBAL`), so its HOME is
  // the domain's own.
  let bundle: string | undefined;
  try {
    const env: NodeJS.ProcessEnv = {
      PATH: "/usr/local/bin:/usr/bin:/bin",
      HOME: seams.children.env.HOME ?? "/nonexistent",
      LC_ALL: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_TERMINAL_PROMPT: "0",
      ...seams.env,
    };
    const git = (args: string[], input?: string) =>
      run(seams.children, req.worktree, env, [...CLEAN, ...args], signal, input);
    const ref = `refs/heads/${req.branch}`;

    if (req.bundle !== undefined) {
      const file = join(seams.children.env.TMPDIR ?? "/tmp", `jr2-sync-${randomUUID()}.bundle`);
      bundle = file;
      try {
        await seams.children.spawner.write(file, Buffer.from(req.bundle, "base64"));
      } catch {
        return { sync: "not-synced", reason: "the published commits' bundle could not be written in your TMPDIR" };
      }
      if ((await git(["bundle", "verify", "-q", file])).code !== 0) {
        return { sync: "not-synced", reason: "the published commits' bundle did not verify against your repository" };
      }
      if ((await git(["bundle", "unbundle", file])).code !== 0) {
        return { sync: "not-synced", reason: "the published commits could not be read from their bundle" };
      }
    }
    if ((await git(["cat-file", "-t", req.published])).out !== "commit") {
      return { sync: "not-synced", reason: "your repository does not hold the published commit" };
    }
    const tree = async (c: string) => (await git(["rev-parse", `${c}^{tree}`])).out;
    if ((await tree(req.published)) !== (await tree(req.source))) {
      return { sync: "not-synced", reason: "the published commit's files are not your commit's" };
    }
    const busy = await busyWith(req, git, seams.children.spawner);
    if (busy) return { sync: "busy", reason: busy };

    for (let tries = 1; tries <= 3; tries++) {
      const t = (await git(["rev-parse", "-q", "--verify", ref])).out;
      if (!SHA.test(t)) return { sync: "not-synced", reason: `your repository has no branch ${req.branch}` };
      const isAncestor = async (a: string, b: string) => (await git(["merge-base", "--is-ancestor", a, b])).code === 0;
      if (t === req.published || (await isAncestor(req.published, t))) return { sync: "already" };
      if (!(await isAncestor(req.source, t))) {
        return {
          sync: "not-synced",
          reason: "your branch no longer holds the pushed commit: it was amended, rebased or reset",
        };
      }
      // One more than the bound is enough to know that the branch holds more.
      const max = seams.maxCommits ?? SYNC_MAX_COMMITS;
      const list = (await git(["rev-list", `--max-count=${max + 1}`, "--topo-order", t, "--not", req.source])).out;
      const commits = list ? list.split("\n").reverse() : [];
      if (commits.length > max) {
        return {
          sync: "not-synced",
          reason:
            `your branch holds more than ${max} commits after the pushed commit, and the sync copies at most ${max}: ` +
            "jr2 did not move it. The next push decides from your branch as it is",
        };
      }
      const mapped = new Map<string, string>([[req.source, req.published]]);
      for (const c of commits) {
        if (signal.aborted) return { sync: "not-synced", reason: "the sync stopped at its deadline" };
        const raw = await git(["cat-file", "commit", c]);
        if (raw.code !== 0) return { sync: "not-synced", reason: `commit ${c.slice(0, 12)} could not be read` };
        const copy = await git(["hash-object", "-t", "commit", "-w", "--stdin"], rewrite(raw.raw, mapped));
        if (!SHA.test(copy.out)) return { sync: "not-synced", reason: `commit ${c.slice(0, 12)} could not be copied` };
        mapped.set(c, copy.out);
      }
      const next = mapped.get(t) ?? req.published;
      if ((await tree(next)) !== (await tree(t))) {
        return { sync: "not-synced", reason: "the moved branch would not hold your files — a jr2 defect" };
      }
      await seams.beforeMove?.();
      if (signal.aborted) return { sync: "not-synced", reason: "the sync stopped at its deadline" };
      // The move is not stopped by the deadline, only by its own 120 s: a stop between git's write
      // of the ref and its exit would answer "moved nothing" for a branch that moved.
      const moved = await run(
        seams.children,
        req.worktree,
        env,
        [...CLEAN, "update-ref", "-m", `jr2 sync to ${req.published}`, ref, next, t],
        undefined,
      );
      if (moved.code !== 0) continue; // the Agent committed while the sync ran: again, from its new tip
      const now = (await git(["rev-parse", ref])).out;
      return { sync: "synced", from: t, to: SHA.test(now) ? now : next, replayed: commits.length, tries };
    }
    return { sync: "not-synced", reason: "your branch kept moving while jr2 moved it" };
  } finally {
    // An unlink removes the name, never what a link there names.
    if (bundle !== undefined) await seams.children.spawner.unlink(bundle).catch(() => {});
  }
}

/** One raw commit object with only its parent lines changed, and an old signature dropped. */
function rewrite(raw: string, mapped: Map<string, string>): string {
  const cut = raw.indexOf("\n\n");
  const head = cut < 0 ? raw : raw.slice(0, cut);
  const body = cut < 0 ? "" : raw.slice(cut);
  const out: string[] = [];
  let inSig = false;
  for (const line of head.split("\n")) {
    if (inSig && line.startsWith(" ")) continue;
    inSig = false;
    if (line.startsWith("gpgsig ") || line.startsWith("gpgsig-sha256 ")) {
      inSig = true;
      continue;
    }
    if (line.startsWith("parent ")) {
      const p = line.slice("parent ".length);
      out.push(`parent ${mapped.get(p) ?? p}`);
      continue;
    }
    out.push(line);
  }
  return out.join("\n") + body;
}

/** Why the branch cannot move now, or undefined: a rebase of it, or an operation in progress in a
 * worktree whose HEAD is it. Listed and read as files in the repository's git dirs, by the
 * spawner: the Harness touches no path there itself. */
async function busyWith(
  req: SyncRequest,
  git: (args: string[]) => Promise<{ code: number; out: string }>,
  files: FileOps,
): Promise<string | undefined> {
  const common = resolve(req.worktree, (await git(["rev-parse", "--git-common-dir"])).out);
  const dirs = [common];
  try {
    for (const name of await files.readdir(join(common, "worktrees"))) dirs.push(join(common, "worktrees", name));
  } catch {
    // no linked worktree
  }
  const ref = `refs/heads/${req.branch}`;
  const read = async (p: string) => (await files.read(p).catch(() => Buffer.alloc(0))).toString("utf8").trim();
  const exists = (p: string) =>
    files.stat(p).then(
      () => true,
      () => false,
    );
  for (const dir of dirs) {
    for (const rebase of ["rebase-merge", "rebase-apply"]) {
      if ((await read(join(dir, rebase, "head-name"))) === ref) return "a rebase of your branch is in progress";
    }
    if ((await read(join(dir, "HEAD"))) !== `ref: ${ref}`) continue;
    for (const op of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "sequencer"]) {
      if (await exists(join(dir, op))) return `a ${opName(op)} is in progress on your branch`;
    }
  }
  return undefined;
}

function opName(op: string): string {
  return op === "MERGE_HEAD"
    ? "merge"
    : op === "CHERRY_PICK_HEAD"
      ? "cherry-pick"
      : op === "REVERT_HEAD"
        ? "revert"
        : "sequence";
}

async function run(
  children: ChildPolicy,
  cwd: string,
  env: NodeJS.ProcessEnv,
  args: string[],
  signal: AbortSignal | undefined,
  input?: string,
): Promise<{ code: number; out: string; raw: string }> {
  const r = await runIn(children, ["git", ...args], {
    cwd,
    env,
    ...(signal !== undefined ? { signal } : {}),
    maxBuffer: 64 << 20,
    timeoutMs: 120_000,
    encoding: "latin1",
    ...(input !== undefined ? { input: Buffer.from(input, "latin1") } : {}),
  });
  const code = r.error === undefined ? 0 : typeof r.code === "number" ? r.code : 1;
  return { code, out: r.stdout.trim(), raw: r.stdout };
}
