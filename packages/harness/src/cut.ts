// The cut: one `worktree()` Effect, on the `command` machinery (ADR-0067, ADR-0075). It answers one
// JSON line. Each thing an Agent's word can cause is a `refused` answer.
//
// Where it runs: with a guest agent, the cut is a step of the Harness (`cutStep`, ADR-0076): this
// code runs in the Harness process, and each git command and each file operation of the cut goes
// through the guest agent (`guestStepIO`, step-io.ts). With the confined child, it is a program in
// the Sandbox (`node cut.ts <json>`, `main` below), with node's own fs (`localStepIO`). The code of
// the cut is the same on both: it reaches the Sandbox through its seam (`StepIO`) alone.
//
// The rules:
//
//   - A cut never removes a folder that a positive in-progress record in the clone does not name. A
//     folder with no record is an Agent's own: a cut reads it, or refuses it.
//   - A record is written BEFORE git changes anything, and it names what the cut made: a branch, an
//     upstream, a folder. `refused` runs that record backward, so `refused` changes nothing. A kill
//     leaves the record, and the next cut in the clone runs it backward (the `locked` file also).
//   - A done record is the Worktree's own: its branch, its `from`, the kind of cut. A re-cut that
//     disagrees with it is `refused`. A detached cut forces from it, whatever HEAD an Agent left.
//   - `head` is the tip of the recorded branch, never HEAD.
//   - `found: "held"` means that a cut made this Worktree earlier. A re-send of one Effect (a restart)
//     answers the first answer's `found`, so a cut that a restart sent twice never reads as resumed work.
//   - The Orchestrator sends the base on each cut: an Agent's checkout in `default/` cannot move it. A
//     name resolves by refs/remotes/origin first (the local `main` is frozen at the clone), then a tag.
//   - No hook runs: a cleared environment and sync.ts's config. No commit-graph and no
//     multi-pack-index is read: an Agent can forge either in the clone, and git 2.56 then checks out
//     another tree for a commit. The files of a Worktree come through a git folder of the cut's own
//     (`fill`), which takes only the clone's objects: no config, no index and no ignore or
//     attributes rule of the clone, of a config file or of the cut's HOME changes what is checked
//     out. A re-cut first removes each `.gitattributes` file that the last commit it wrote does not
//     have, so that only the commit's own attributes apply. It keeps each `.gitignore` and each file
//     that one ignores (ADR-0075).
//   - The one filter that a cut's checkout runs is jr2's own LFS filter, set by `-c` by the absolute
//     paths of the runtime volume, with jr2's transfer agent: no config of the Agent's chooses the
//     program (ADR-0053). It reads the large files from the clone's LFS store and the node cache's.
//     The agent asks for nothing there (`transfer --no-ask`): a file that no store holds at the
//     checkout makes the cut `refused`, naming the file.
//   - A cut gets its commit's large files first (ADR-0075). After the fetch and before git changes
//     anything, `jr2-lfs fetch <commit>` asks the node cache for each LFS object that no store holds.
//     A file whose object the cache cannot get makes the cut `refused`, naming the file. A remote that
//     is down with every object held is `ready` with `stale`. No submodule is fetched or checked out.
//   - A cut at a Handoff (ADR-0080) takes the files that the Orchestrator landed for its Effect id
//     (`handoff-take.ts`): only `head`'s closure, with fsck, and only the large files whose sha256
//     is their oid. It removes those files when it settles, whatever its outcome.
//   - The lock: one cut of a clone at a time. In the Harness it is in the Harness's memory, one for
//     each clone (ADR-0075). As a program it is a flock on a descriptor no child inherits, so
//     nothing that outlives the program can hold it.
//   - Each file of the Sandbox that the cut reads (its record, an admin folder's `gitdir`, the
//     alternates) is the Agents' data: read with a bound, and a record out of jr2's form is not
//     acted on.
//   - The fetch lock (jr2-upload-pack, ADR-0075) is a second lock with one rule: a fetch waits only
//     for a fetch. A cut's fetch can wait in that line under this lock, and no holder of that lock
//     waits for a cut, so the two cannot deadlock.
//   - `stale` reads ADR-0053's warning, never the exit code. A lock race with an Agent's fetch is
//     retried, because the remote is fine then. A warned fetch asks once more, and after that the
//     next cuts in the window skip the ask, so that N cuts on a dead remote do not each wait under the lock. A
//     name that is not known with a stale fetch is `refused`: it is never `none`.

import { createHash } from "node:crypto";
import { dirname, isAbsolute, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { LAND_ID, landedFolder } from "./handoff-land-main.ts";
import { takeHandoff } from "./handoff-take.ts";
import type { GitCall } from "./lfs-pointer.ts";
import type { StepIO } from "./step-io.ts";
import { localStepIO } from "./step-io-local.ts";
import { repoOf, staleOf, staleWarning, type FetchesReader, type RepoFetches } from "./proxy-reach.ts";
import {
  askLfs,
  findImageGit,
  GUEST_GIT_LFS,
  httpsUrlOf,
  lfsFilter,
  prefetchBlobs,
  type ImageGit,
  type NetGit,
  type NetLfs,
  type ProbeRun,
} from "./repo-network.ts";

/** The input of one cut. `id` is the Effect's id. `base` is where a new branch starts with no `from`:
 * the Binding's own ref, which no run can name, so the branch rule does not hold it. `timeoutMs` is the
 * Effect's timeout, which the Harness counts from the start of this process: the ask for the large
 * files gets the part of it that is left (`CUT_LFS_MARGIN_MS`). */
export type CutRequest = {
  id: string;
  path: string;
  branch?: string;
  from?: string;
  detach?: string;
  expect?: "new" | "existing";
  base?: string;
  timeoutMs?: number;
  /** A cut at a Handoff (ADR-0080): the commit that the branch gets. The Orchestrator found it in
   * the run's ledger, and `branch` names the branch. */
  handoff?: string;
};

/** What a cut found at the path or under the name. `handoff`: a branch at a Handoff's commit. */
export type CutFound = "held" | "local" | "remote" | "none" | "commit" | "handoff";

export type CutAnswer =
  | {
      outcome: "ready";
      slot: string;
      path: string;
      branch: string | null;
      head: string;
      found: CutFound;
      stale?: string;
    }
  | { outcome: "refused"; reason: string };

/** The seams of the tests. `lock`: the program that takes a flock on its stdin (the program's lock
 * alone; in the Harness the lock is in memory). `gitLfs` and `jr2Lfs`: the two LFS programs
 * (ADR-0053). `env`: added to the cleared environment. `staleWindowMs`: how long a warned fetch
 * answers for the next cuts. `tmp`: where the cut makes its own folder; the default is the
 * Sandbox's TMPDIR. */
export type CutPaths = {
  workRoot: string;
  lock: readonly string[];
  gitLfs: string;
  jr2Lfs: string;
  env?: NodeJS.ProcessEnv;
  staleWindowMs?: number;
  tmp?: string;
  /** The cut of a Harness in a Custodian (ADR-0053, ADR-0075): `origin` is the Repo's https url,
   * which `proxy` sends to the Instance's cache, and `fetches` reads what the cache said of each
   * fetch (`proxy`'s loopback route). git is the image's, on its PATH; git-lfs is jr2's static one
   * at `gitLfs`, by its absolute path (ADR-0037, ADR-0053). `jr2Lfs` is not read. */
  egress?: CutEgress;
  /** The image's git by its absolute path and the PATH that jr2 fixes (`findImageGit`). The cut
   * sets it from its probe when `egress` is set; a caller does not. */
  image?: ImageGit;
};

/** The reach of a cut in a Custodian: `proxy`'s record of the fetches of the Repos. */
export type CutEgress = { fetches: FetchesReader };

/** The cut of a Harness in a Custodian: the Sandbox's `/work`, over the network (`egress`). Its
 * `lock` is the Harness's (in memory). git-lfs is jr2's static one beside the guest agent, by its
 * absolute path (ADR-0053); `gitLfs` is a seam of the tests. No jr2-lfs is run. */
export function custodianCutPaths(fetches: FetchesReader, workRoot = "/work", gitLfs = GUEST_GIT_LFS): CutPaths {
  return { workRoot, lock: [], gitLfs, jr2Lfs: "", egress: { fetches } };
}

export const POD_CUT_PATHS: CutPaths = {
  workRoot: "/work",
  lock: ["/opt/jr2/bin/cut-lock"],
  gitLfs: "/opt/jr2/bin/git-lfs",
  jr2Lfs: "/opt/jr2/bin/jr2-lfs",
};

// --- The shared rules ------------------------------------------------------------------------------

/**
 * A branch name jr2 cuts and pushes. The Effector's `ValidBranch` (wire.go), so that a name the push
 * cannot publish is refused before any work, and stricter: no `HEAD`, no `refs/`, no `origin/` (a
 * local branch of that name makes every `origin/x` ambiguous), no part that starts with `.` or `-`,
 * no part that ends in `.lock`, no `//`, and no name that reads as a commit. One pattern, because the
 * Orchestrator's `branchName` schema is the same pattern, and a pick's JSON schema carries it.
 */
export const BRANCH_NAME =
  /^(?!\/)(?!HEAD$)(?!refs\/)(?!origin\/)(?![0-9a-f]{7,40}$)(?!.*\.\.)(?!.*\/\/)(?!(?:.*\/)?[.-])(?!.*\.lock(?:\/|$))(?!.*[./]$)[A-Za-z0-9._/-]+$/;

/** A commit-ish a cut takes in `from` and `detach`: a commit id, or a name by the same rule. */
const SHA = /^[0-9a-f]{7,40}$/;
/** A full commit id: what a Handoff names. */
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** The path rule: exactly `<root>/<slot>/<name>`, one segment, not `default`, no leading `.` or `-`. */
export function pathFault(path: unknown, workRoot: string): string | undefined {
  if (typeof path !== "string") return "the path is not a string";
  const rest = path.startsWith(`${workRoot}/`) ? path.slice(workRoot.length + 1) : undefined;
  const parts = rest?.split("/");
  if (parts?.length !== 2 || parts[0] === "" || parts[1] === "") {
    return `"${path}" is not a Worktree path: ${workRoot}/<slot>/<name>, with one segment in <name>`;
  }
  const name = parts[1]!;
  if (name === "default") return `"${path}" is the clone: it stays as the attach left it; cut a sibling`;
  if (name.startsWith(".") || name.startsWith("-")) return `"${path}": a Worktree's name starts with neither . nor -`;
  if (parts[0] === "." || parts[0] === "..") return `"${path}" is not a Worktree path`;
  return undefined;
}

// --- git, with nothing of the Agent's in the way ------------------------------------------------------

/** sync.ts's CLEAN, and `safe.directory`, because the cleared environment reads no global config.
 * The bundle step of a Handoff (`handoff-bundle-main.ts`, ADR-0080) runs its git with it too.
 * And no ignore or attributes file of a HOME: git reads `$HOME/.config/git/ignore` and `attributes`
 * (or the same files under `XDG_CONFIG_HOME`) when no config names another file, also with
 * `GIT_CONFIG_GLOBAL=/dev/null`. The cut's HOME is a folder in TMPDIR, which the Agents write. */
export const CLEAN = [
  "-c",
  "core.commitGraph=false",
  "-c",
  "core.multiPackIndex=false",
  "-c",
  "core.excludesFile=/dev/null",
  "-c",
  "core.attributesFile=/dev/null",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "gc.auto=0",
  "-c",
  "maintenance.auto=false",
  "-c",
  "core.alternateRefsCommand=true",
  "-c",
  "safe.directory=*",
  "-c",
  "core.filesRefLockTimeout=2000",
  "-c",
  "advice.detachedHead=false",
  "-c",
  "checkout.guess=false",
];

/**
 * The LFS server url of `fill`'s git-lfs. No server is asked (the transfer agent is standalone), but
 * git-lfs reads `lfs.<url>.standalonetransferagent` before `lfs.standalonetransferagent`. With this
 * url and its own key pinned, no `lfs.<url>.*` key (of a `.lfsconfig` in the commit) chooses the agent.
 */
const PINNED_LFS_URL = "https://jr2-cut.invalid/lfs";

/** jr2's own LFS filter and transfer agent, by `-c` on `fill`'s git, so that the program that a
 * checkout starts is jr2's (ADR-0053). The keys are the attach's (attach.ts), but the agent is
 * `transfer --no-ask`: the cut asked for its commit's large files before (`askLargeFiles`), and
 * git-lfs reads them from the stores, so the agent refuses each object that it is asked for, and
 * the cut's refusal names the file (`smudgeFault`). `lfs.storage` is the clone's LFS store, where
 * git-lfs keeps what it gets: `fill`'s git folder is the cut's, and goes. */
function lfsPins(paths: CutPaths, clone: string): string[] {
  if (paths.egress !== undefined) {
    // jr2's git-lfs by its absolute path, never by the PATH, which an Agent can write a folder of
    // (ADR-0053). The LFS url names no server, so the checkout asks none.
    return [...lfsFilter(paths.gitLfs), ["lfs.url", PINNED_LFS_URL], ["lfs.storage", `${clone}/.git/lfs`]].flatMap(
      ([k, v]) => ["-c", `${k}=${v}`],
    );
  }
  return [
    ["lfs.url", PINNED_LFS_URL],
    [`lfs.${PINNED_LFS_URL}.standalonetransferagent`, "jr2"],
    ["filter.lfs.process", `${paths.gitLfs} filter-process`],
    ["filter.lfs.clean", `${paths.gitLfs} clean -- %f`],
    ["filter.lfs.smudge", `${paths.gitLfs} smudge -- %f`],
    ["filter.lfs.required", "true"],
    ["lfs.standalonetransferagent", "jr2"],
    ["lfs.customtransfer.jr2.path", paths.jr2Lfs],
    ["lfs.customtransfer.jr2.args", "transfer --no-ask"],
    ["lfs.customtransfer.jr2.concurrent", "true"],
    ["lfs.customtransfer.jr2.direction", "download"],
    ["lfs.storage", `${clone}/.git/lfs`],
  ].flatMap(([k, v]) => ["-c", `${k}=${v}`]);
}

type Git = { code: number; out: string; err: string };
type Runner = (cwd: string, args: readonly string[], maxBuffer?: number) => Promise<Git>;

/** The cleared environment of each program that the cut starts. It keeps `JR2_CUSTODIAN_URL` for
 * jr2-lfs and jr2-upload-pack and, when that URL is HTTPS, `SSL_CERT_FILE` beside it: the Custodian's
 * leaf is of the pod's CA, which the system roots do not hold (ADR-0084). `from` is the Sandbox's
 * env: the program's own, or the guest agent's start env in the Harness. */
export function cutEnv(
  paths: CutPaths,
  home: string,
  from: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string | undefined> {
  const custodian = from.JR2_CUSTODIAN_URL;
  const trust: Record<string, string> =
    custodian?.startsWith("https:") && from.SSL_CERT_FILE ? { SSL_CERT_FILE: from.SSL_CERT_FILE } : {};
  if (paths.egress !== undefined) {
    // `origin` is https to `proxy`, whose leaf is of the Sandbox's CA: the Sandbox's own trust
    // bundle, which wins over a `http.sslCAInfo` that an Agent changed (ADR-0059).
    for (const name of ["GIT_SSL_CAINFO", "SSL_CERT_FILE"] as const) {
      const v = from[name];
      if (v !== undefined && v.startsWith("/")) trust[name] = v;
    }
  }
  return {
    // In a Custodian: the PATH that jr2 fixes, the image git's folder and then the system folders,
    // so that no folder an Agent can write chooses a program of the cut, or the `git` that
    // git-lfs runs (ADR-0037, ADR-0053).
    PATH: paths.image?.path ?? from.PATH ?? process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: home,
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_TERMINAL_PROMPT: "0",
    ...(custodian ? { JR2_CUSTODIAN_URL: custodian } : {}),
    ...trust,
    ...paths.env,
  };
}

/** The most bytes of one git command's stdout that the cut takes. In the Harness it is less: the
 * output is the Sandbox's data, and the Harness's container is small. */
const maxOut = (io: StepIO, local: number): number => (io.guest ? Math.min(local, 64 << 20) : local);

/** git with the cleared environment, and `extra` added to it and `pins` after CLEAN (`fill`'s own
 * git folder and jr2's LFS filter). */
function runner(
  io: StepIO,
  paths: CutPaths,
  home: string,
  extra: Record<string, string> = {},
  pins: readonly string[] = [],
): Runner {
  const env = { ...cutEnv(paths, home, io.env), ...extra };
  return async (cwd, args, maxBuffer = 16 << 20) => {
    const r = await io.run({
      argv: [paths.image?.git ?? "git", "-C", cwd, ...CLEAN, ...pins, ...args],
      cwd: "/",
      env,
      maxOut: maxOut(io, maxBuffer),
    });
    return { code: r.code, out: r.out.toString("utf8").trim(), err: r.err || (r.code !== 0 ? (r.fault ?? "") : "") };
  };
}

/** git with the cleared environment and CLEAN, with no `-C`, its stdout as bytes, and a stdin: the
 * take of a Handoff's files (`handoff-take.ts`). */
function bytesRunner(io: StepIO, paths: CutPaths, home: string): GitCall {
  const env = cutEnv(paths, home, io.env);
  return async (args, stdin) => {
    const r = await io.run({
      argv: [paths.image?.git ?? "git", ...CLEAN, ...args],
      cwd: "/",
      env,
      stdin: stdin ?? "",
      maxOut: maxOut(io, 256 << 20),
    });
    return { code: r.code, out: r.out, err: r.err || (r.code !== 0 ? (r.fault ?? "") : "") };
  };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** What another git process holds for a moment: an Agent's fetch or `git config` beside the cut. */
const LOCK_RACE =
  /cannot lock ref|could not lock config file|Unable to create .*\.lock|Another git process|File exists/;

/** Retry what a lock race fails, a bounded number of times. */
async function steady(run: () => Promise<Git>, tries = 8): Promise<Git> {
  for (let n = 1; ; n++) {
    const r = await run();
    if (r.code === 0 || n === tries || !LOCK_RACE.test(r.err)) return r;
    await sleep(25 * n + Math.random() * 50);
  }
}

// --- The record --------------------------------------------------------------------------------------

/** A cut's positive record, in the clone. `cutting` is written before git changes anything; `made`
 * names what this cut made, and only that is ever undone. */
type CutRecord = {
  state: "cutting" | "done";
  id: string;
  path: string;
  branch?: string;
  detach?: string;
  from?: string;
  found: CutFound;
  /** The Handoff's commit, of a cut at a Handoff (ADR-0080). A re-cut with another is refused. */
  handoff?: string;
  /** The commit a branch that this cut made started at. */
  start?: string;
  /** The commit that the last fill of a detached Worktree wrote: the next re-cut starts its index
   * there, never at a HEAD that an Agent set. */
  sha?: string;
  /** A done record whose folder a cut is adding again (`addAgain`): a kill can leave a folder with
   * no index or no files. The next cut removes that folder, which the record names, and adds it
   * again. */
  adding?: boolean;
  made: { folder?: boolean; branch?: boolean; upstream?: boolean };
};

type Clone = {
  clone: string;
  records: string;
  git: Runner;
  paths: CutPaths;
  home: string;
  io: StepIO;
  /** Ask for the large files of a commit: the words of a refusal, or undefined when each is held. */
  largeFiles: (commit: string) => Promise<string | undefined>;
};

/** The most bytes of a record, of a memo and of an admin folder's `gitdir` that a cut reads, and the
 * most names of a folder that it lists: each is a file of the Agents (ADR-0076). */
const MAX_RECORD = 64 * 1024;
const MAX_NAMES = 100_000;

const recordFile = (c: Clone, path: string): string => join(c.records, `${path.split("/").pop()!}.json`);

/** Write `text` as the file `file`, whole or not at all: a new file beside it, then a rename. */
async function writeWhole(io: StepIO, file: string, text: string): Promise<void> {
  await io.writeFile(`${file}.tmp`, text);
  await io.rename(`${file}.tmp`, file);
}

async function writeRecord(c: Clone, record: CutRecord): Promise<void> {
  await c.io.mkdir(c.records);
  await writeWhole(c.io, recordFile(c, record.path), JSON.stringify(record));
}

/** A record in jr2's form, of a path of this clone's slot, or undefined. A record is a file of the
 * clone, which the Agents write: one out of the form is never acted on, so a forged record cannot
 * name a folder outside the slot or a config section that is not a branch's. */
function recordOf(text: string | undefined, c: Clone): CutRecord | undefined {
  if (text === undefined) return undefined;
  let r: unknown;
  try {
    r = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof r !== "object" || r === null || Array.isArray(r)) return undefined;
  const o = r as Record<string, unknown>;
  const str = (v: unknown, max = 256): v is string => typeof v === "string" && v.length > 0 && v.length <= max;
  const opt = (v: unknown, ok: (x: unknown) => boolean): boolean => v === undefined || ok(v);
  const commitish = (v: unknown) => str(v) && (BRANCH_NAME.test(v) || SHA.test(v));
  const made = o.made;
  const slotRoot = dirname(c.clone);
  if (
    !(o.state === "cutting" || o.state === "done") ||
    !str(o.id, 1024) ||
    !str(o.path, 4096) ||
    pathFault(o.path, dirname(slotRoot)) !== undefined ||
    dirname(o.path) !== slotRoot ||
    !opt(o.branch, (v) => str(v) && BRANCH_NAME.test(v)) ||
    !opt(o.detach, commitish) ||
    !opt(o.from, commitish) ||
    !["held", "local", "remote", "none", "commit", "handoff"].includes(o.found as string) ||
    !opt(o.handoff, (v) => typeof v === "string" && COMMIT.test(v)) ||
    !opt(o.start, (v) => typeof v === "string" && COMMIT.test(v)) ||
    !opt(o.sha, (v) => typeof v === "string" && COMMIT.test(v)) ||
    !opt(o.adding, (v) => typeof v === "boolean") ||
    typeof made !== "object" ||
    made === null ||
    Array.isArray(made) ||
    !Object.entries(made).every(([k, v]) => ["folder", "branch", "upstream"].includes(k) && typeof v === "boolean")
  ) {
    return undefined;
  }
  return o as unknown as CutRecord;
}

/** The record of `path`: undefined when there is none, `false` when the file there is out of
 * jr2's form. */
const readRecord = async (c: Clone, path: string): Promise<CutRecord | undefined | false> => {
  const text = await c.io.readText(recordFile(c, path), MAX_RECORD);
  if (text === undefined) return (await c.io.exists(recordFile(c, path))) ? false : undefined;
  const rec = recordOf(text, c);
  return rec !== undefined && rec.path === path ? rec : false;
};

/** The admin folder of the Worktree at `path`, found by what it points at: a kill can leave it with
 * no folder, with `locked` in it, and then git neither prunes it nor adds over it. */
async function adminOf(c: Clone, path: string): Promise<string | undefined> {
  const root = `${c.clone}/.git/worktrees`;
  for (const name of await c.io.readdir(root, MAX_NAMES)) {
    const gitdir = (await c.io.readText(`${root}/${name}/gitdir`, 4096)) ?? "";
    if (gitdir.trim() === `${path}/.git`) return `${root}/${name}`;
  }
  return undefined;
}

/** Run a record backward: what this cut made, and nothing else. */
async function undo(c: Clone, rec: CutRecord): Promise<void> {
  if (rec.made.folder) {
    const admin = await adminOf(c, rec.path);
    if (admin) await c.io.remove(admin);
    await c.io.remove(rec.path);
  }
  await c.git(c.clone, ["worktree", "prune"]);
  if (rec.branch !== undefined && rec.made.upstream) {
    await steady(() => c.git(c.clone, ["config", "--remove-section", `branch.${rec.branch}`]));
  }
  if (rec.branch !== undefined && rec.made.branch) {
    const ref = `refs/heads/${rec.branch}`;
    const tip = await c.git(c.clone, ["rev-parse", "-q", "--verify", ref]);
    if (tip.code === 0 && tip.out === rec.start) await steady(() => c.git(c.clone, ["update-ref", "-d", ref, tip.out]));
  }
  await c.io.remove(recordFile(c, rec.path));
}

/** A cut that a kill stopped: under the lock, no cut lives, so a `cutting` record is a dead one. A
 * file out of jr2's form, or whose name is not its path's, is not acted on. */
async function recover(c: Clone): Promise<void> {
  for (const file of await c.io.readdir(c.records, MAX_NAMES)) {
    if (!file.endsWith(".json")) continue;
    const rec = recordOf(await c.io.readText(join(c.records, file), MAX_RECORD), c);
    if (rec?.state === "cutting" && recordFile(c, rec.path) === join(c.records, file)) await undo(c, rec);
  }
}

// --- What git holds ------------------------------------------------------------------------------------

type Listed = { path: string; branch?: string };

async function worktrees(c: Clone): Promise<Listed[]> {
  const r = await c.git(c.clone, ["worktree", "list", "--porcelain"]);
  const out: Listed[] = [];
  for (const block of r.out.split("\n\n")) {
    const path = block.match(/^worktree (.*)$/m)?.[1];
    if (path === undefined) continue;
    const branch = block.match(/^branch refs\/heads\/(.*)$/m)?.[1];
    out.push({ path, ...(branch !== undefined ? { branch } : {}) });
  }
  return out;
}

const refOf = async (c: Clone, ref: string): Promise<string | undefined> => {
  const r = await c.git(c.clone, ["rev-parse", "-q", "--verify", `${ref}^{commit}`]);
  return r.code === 0 ? r.out : undefined;
};

/** A commit-ish: a commit id, a full ref (only a Binding's base can be one), or a name by
 * refs/remotes/origin (the local default branch is frozen at the clone), a tag, then a local branch.
 * A branch that a Worktree beside `default/` holds is work in this Sandbox, so its tip comes first:
 * `origin/<name>` is only its last push. */
async function commitOf(c: Clone, name: string): Promise<string | undefined> {
  if (SHA.test(name) || name.startsWith("refs/")) return refOf(c, name);
  const worked = (await worktrees(c)).some((w) => w.branch === name && w.path !== c.clone);
  const local = `refs/heads/${name}`;
  for (const ref of [...(worked ? [local] : []), `refs/remotes/origin/${name}`, `refs/tags/${name}`, local]) {
    const sha = await refOf(c, ref);
    if (sha !== undefined) return sha;
  }
  return undefined;
}

const nameFault = (what: string, name: string): string | undefined =>
  BRANCH_NAME.test(name) || (what !== "branch" && SHA.test(name))
    ? undefined
    : `"${name}" is not a ${what === "branch" ? "branch name" : `name or commit for \`${what}\``}`;

// --- The fetch ----------------------------------------------------------------------------------------

/** ADR-0053's one line: the ask never fails a fetch, so this is the only sign of a dead remote. */
const WARNED = /^warning: jr2: remote fetch failed \((.*)\); serving the cache as of (.*)$/m;

const STALE_WINDOW_MS = 120_000;

type Memo = { at: number; stale: string };

/** The memo in `file`. One that does not parse, or is out of its form, is no memo: it only saves an
 * ask. */
async function readMemo(io: StepIO, file: string): Promise<Memo | null> {
  try {
    const m = JSON.parse((await io.readText(file, 4096)) ?? "null") as Partial<Memo> | null;
    return typeof m?.at === "number" && typeof m.stale === "string"
      ? { at: m.at, stale: m.stale.slice(0, 1024) }
      : null;
  } catch {
    return null;
  }
}

/** Fetch, and say if the answer is stale. Undefined: the remote answered. */
async function fetched(c: Clone, paths: CutPaths): Promise<string | undefined> {
  const file = `${c.clone}/.git/jr2-cut-stale.json`;
  const window = paths.staleWindowMs ?? STALE_WINDOW_MS;
  const memo = await readMemo(c.io, file);
  if (memo !== null && Date.now() - memo.at < window) return memo.stale;
  const say = async (stale: string): Promise<string> => {
    await writeWhole(c.io, file, JSON.stringify({ at: Date.now(), stale } satisfies Memo));
    return stale;
  };
  if (paths.egress !== undefined) return fetchedEgress(c, paths.egress, file, say);
  let asks = 1;
  for (let tries = 1; ; tries++) {
    const r = await c.git(c.clone, [
      "fetch",
      "--prune",
      "--no-recurse-submodules",
      "--no-write-fetch-head",
      "--no-auto-maintenance",
      "origin",
    ]);
    const warned = r.err.match(WARNED);
    // One ask more: a cache that was slow lands before a second budget ends. Measured in a pod on a
    // loaded node: 2 of about 90 first cuts of a new name met "timed out waiting for the node cache"
    // with the remote fine. A dead remote pays two budgets, once in the window.
    if (warned && asks < 2) {
      asks++;
      continue;
    }
    if (warned) return say(`${warned[1]}; the clone is as of ${warned[2]}`);
    if (r.code === 0) {
      await c.io.remove(file);
      return undefined;
    }
    // An Agent's fetch moved a ref under this one: the remote is fine, and a second fetch lands.
    if (LOCK_RACE.test(r.err) && tries < 6) {
      await sleep(40 * tries + Math.random() * 80);
      continue;
    }
    // Not a memo: a lock race says nothing of the remote, and a broken transport says it at once.
    const line = r.err.split("\n").find((l) => /^(fatal|error):/.test(l)) ?? r.err.split("\n")[0];
    return (line || "the fetch failed").slice(0, 400);
  }
}

/** The git command of a cut's fetch: `origin`, its refs pruned, no submodule and no FETCH_HEAD. */
const FETCH_ARGS = [
  "fetch",
  "--prune",
  "--no-recurse-submodules",
  "--no-write-fetch-head",
  "--no-auto-maintenance",
  "origin",
] as const;

/**
 * The fetch of a cut in a Custodian (ADR-0053, ADR-0075): a plain `git fetch origin` through the
 * guest agent, which the Sandbox's resolver and `proxy` send to the Instance's cache. `stale` is
 * the cache's own word, never git's output: the cut reads the Repo's count of asks at `proxy`
 * before its fetch and the results after it, and one `stale`, or none at all, makes it `stale`. A
 * stale answer asks once more, as the program's fetch does, and the memo then answers for the next
 * cuts in the window. A record that cannot be read is stale too: nothing confirmed the refs.
 */
async function fetchedEgress(
  c: Clone,
  egress: CutEgress,
  memo: string,
  say: (stale: string) => Promise<string>,
): Promise<string | undefined> {
  const slot = dirname(c.clone).split("/").pop()!;
  const identity = await originIdentity(c);
  const entry = async (): Promise<RepoFetches | string> => {
    try {
      return repoOf(await egress.fetches(), slot, identity) ?? "proxy keeps no fetch of this Repo";
    } catch (err) {
      return `the record of the fetches cannot be read at proxy: ${(err as Error).message.slice(0, 200)}`;
    }
  };
  let asks = 1;
  for (let tries = 1; ; tries++) {
    const first = await entry();
    const r = await c.git(c.clone, [...FETCH_ARGS]);
    if (r.code !== 0 && LOCK_RACE.test(r.err) && tries < 6) {
      // An Agent's fetch moved a ref under this one: the remote is fine, and a second fetch lands.
      await sleep(40 * tries + Math.random() * 80);
      continue;
    }
    if (r.code !== 0) {
      // Not a memo: a broken transport says it at once. git's words name it.
      const line = r.err.split("\n").find((l) => /^(fatal|error):/.test(l)) ?? r.err.split("\n")[0];
      return (line || "the fetch failed").slice(0, 400);
    }
    const after = await entry();
    // With no count from before the fetch, no result is known to be this fetch's own: an old
    // fresh result must not answer for a fetch that made no ask (ADR-0053).
    const stale =
      typeof first === "string"
        ? staleWarning(`no count of asks before the fetch: ${first}`)
        : typeof after === "string"
          ? staleWarning(after)
          : staleOf(first.count, after);
    if (stale === undefined) {
      await c.io.remove(memo);
      return undefined;
    }
    // One ask more: a cache that was slow lands before a second budget ends (ADR-0075).
    if (asks < 2) {
      asks++;
      continue;
    }
    return say(stale);
  }
}

/** The Repo's identity at `proxy` (`host[:port]/path`), from the https url of the clone's `origin`;
 * undefined when it has none of that form. An Agent can change `origin`: the slot then decides. */
async function originIdentity(c: Clone): Promise<string | undefined> {
  const r = await c.git(c.clone, ["config", "--local", "--get", "remote.origin.url"]);
  if (r.code !== 0 || !r.out.startsWith("https://")) return undefined;
  try {
    return httpsUrlOf(r.out)
      .replace(/^https:\/\//, "")
      .replace(/\.git$/, "");
  } catch {
    return undefined;
  }
}

/** git-lfs by its absolute path (`paths.gitLfs`) in the clone `cwd`, with the cleared environment
 * and `extra`, as a {@link NetLfs}: the ask for a commit's large files (ADR-0053). */
function netLfsOf(io: StepIO, paths: CutPaths, home: string, cwd: string, extra: Record<string, string> = {}): NetLfs {
  const env = { ...cutEnv(paths, home, io.env), ...extra };
  return async (args, opts = {}) => {
    const r = await io.run({
      argv: [paths.gitLfs, ...args],
      cwd,
      env,
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      maxOut: maxOut(io, 16 << 20),
    });
    return { code: r.code, out: r.out, err: [r.err, r.code !== 0 ? (r.fault ?? "") : ""].filter(Boolean).join("\n") };
  };
}

/** git in `cwd` with the cleared environment and CLEAN, as a {@link NetGit}: the LFS ask and the
 * blobs of a filtered clone. `extra` is added to the environment. */
function netGitOf(io: StepIO, paths: CutPaths, home: string, cwd: string, extra: Record<string, string> = {}): NetGit {
  const env = { ...cutEnv(paths, home, io.env), ...extra };
  return async (args, opts = {}) => {
    const r = await io.run({
      argv: [paths.image?.git ?? "git", "-C", cwd, ...CLEAN, ...args],
      cwd: "/",
      env,
      ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      maxOut: maxOut(io, 64 << 20),
    });
    return { code: r.code, out: r.out, err: [r.err, r.code !== 0 ? (r.fault ?? "") : ""].filter(Boolean).join("\n") };
  };
}

// --- The large files ------------------------------------------------------------------------------------

/** One LFS file of a commit whose object no store holds, as `jr2-lfs fetch` prints it. */
export type MissingFile = { path: string; oid: string; reason: string };

/** The `missing` list of `jr2-lfs fetch`'s one JSON line, or undefined when the output is not one.
 * The line is a program's output in the Sandbox, so each entry is taken as text, with a bound. */
export function largeFilesMissing(stdout: string): MissingFile[] | undefined {
  const line = stdout.trim().split("\n").pop() ?? "";
  try {
    const parsed = JSON.parse(line) as { missing?: unknown } | null;
    if (!Array.isArray(parsed?.missing)) return undefined;
    const text = (v: unknown, max: number): string => (typeof v === "string" ? v : String(v ?? "")).slice(0, max);
    return parsed.missing.map((m: unknown) => {
      const o = (typeof m === "object" && m !== null ? m : {}) as Record<string, unknown>;
      return { path: text(o.path, 1024), oid: text(o.oid, 128), reason: text(o.reason, 400) };
    });
  } catch {
    return undefined;
  }
}

/** At most this many files are named when large files cannot be had. */
const NAMED_FILES = 5;

/** The words for large files that cannot be had: each file (at most a few) and the cache's reason. */
export function describeMissing(missing: readonly MissingFile[], of: string): string {
  const named = missing
    .slice(0, NAMED_FILES)
    .map((m) => `${m.path} (${String(m.oid).slice(0, 12)}): ${m.reason}`)
    .join("; ");
  const more = missing.length > NAMED_FILES ? `; and ${missing.length - NAMED_FILES} more` : "";
  const files = missing.length === 1 ? "the large file" : `${missing.length} large files`;
  return `the node cache cannot get ${files} of ${of}: ${named}${more}`;
}

/**
 * What the cut keeps of its Effect's timeout after the ask for the large files: the checkout that
 * copies them out of the cache, and the answer. The ask gets the rest, so a cut whose large files do
 * not come in time ends `refused`, naming the files, and not at the Effect's timeout (ADR-0075).
 * With `worktree()`'s default of 10 minutes, a fetch that spends its two budgets (2 × 75 s) leaves the
 * ask 10 min − 150 s − 60 s = 6.5 minutes. The node cache's own LFS budget is 10 minutes, so an
 * object that comes later is in the cache for the next cut.
 */
export const CUT_LFS_MARGIN_MS = 60_000;

/** The config of `jr2-lfs fetch` in the cut, by `GIT_CONFIG_COUNT`: CLEAN's keys that its git reads. */
export const LARGE_FILES_PINS: ReadonlyArray<readonly [string, string]> = [
  ["safe.directory", "*"],
  ["core.commitGraph", "false"],
  ["core.multiPackIndex", "false"],
  ["core.attributesFile", "/dev/null"],
];

/** `pins` as git's `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_<n>` and `GIT_CONFIG_VALUE_<n>`. */
function configEnv(pins: ReadonlyArray<readonly [string, string]>): Record<string, string> {
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(pins.length) };
  pins.forEach(([k, v], n) => {
    env[`GIT_CONFIG_KEY_${n}`] = k;
    env[`GIT_CONFIG_VALUE_${n}`] = v;
  });
  return env;
}

/**
 * Ask the node cache for the LFS objects of `commit` (ADR-0053, ADR-0075): `jr2-lfs fetch` asks for
 * each object that no store holds, waits for the landing, and names each file whose object is still
 * missing. A commit with no LFS file makes no ask. When the Effect's timeout left no time for the
 * ask (`budgetMs` of zero or less), jr2-lfs sends none, and the refusal names each file that no
 * store holds. jr2-lfs runs no program of the clone's config. It gets the cut's pins by env
 * (`LARGE_FILES_PINS`): `safe.directory`, because the cleared environment reads no global config,
 * and no commit-graph, no multi-pack-index and no attributes file of the cut's HOME, which the
 * Agents write. jr2-lfs pins the last three itself too (ADR-0075).
 */
async function askLargeFiles(
  io: StepIO,
  paths: CutPaths,
  home: string,
  clone: string,
  commit: string,
  budgetMs: number | undefined,
): Promise<string | undefined> {
  if (paths.egress !== undefined) {
    // jr2's git-lfs, through `proxy`, to the cache (ADR-0053): `<git-lfs> fetch origin <commit>`
    // within the budget, then each file whose object the clone's store still lacks is named.
    try {
      return await askLfs({
        git: netGitOf(io, paths, home, clone, configEnv(LARGE_FILES_PINS)),
        lfs: netLfsOf(io, paths, home, clone, configEnv(LARGE_FILES_PINS)),
        commit,
        store: `${clone}/.git/lfs`,
        size: (path) => io.fileSize(path),
        ...(budgetMs !== undefined ? { budgetMs } : {}),
      });
    } catch (err) {
      return `cannot ask for the large files of ${commit}: ${(err as Error).message.slice(0, 400)}`;
    }
  }
  const env = { ...cutEnv(paths, home, io.env), ...configEnv(LARGE_FILES_PINS) };
  const args = [
    "fetch",
    ...(budgetMs !== undefined ? ["--budget", `${Math.max(0, Math.floor(budgetMs))}ms`] : []),
    "--",
    commit,
  ];
  const run = await io.run({ argv: [paths.jr2Lfs, ...args], cwd: clone, env, maxOut: 16 << 20 });
  const r = { code: run.code, out: run.out.toString("utf8").trim(), err: run.err || (run.fault ?? "") };
  if (r.code !== 0) return `cannot ask for the large files of ${commit}: ${r.err || r.out || `exit ${r.code}`}`;
  const missing = largeFilesMissing(r.out);
  if (missing === undefined)
    return `jr2-lfs printed no result for the large files of ${commit}: ${r.out.slice(0, 200)}`;
  if (missing.length === 0) return undefined;
  if (budgetMs !== undefined && budgetMs <= 0) return describeNoTime(missing, commit);
  return describeMissing(missing, commit);
}

/** The refusal of a cut whose Effect's timeout left no time to ask for its large files. */
function describeNoTime(missing: readonly MissingFile[], of: string): string {
  const named = missing
    .slice(0, NAMED_FILES)
    .map((m) => `${m.path} (${String(m.oid).slice(0, 12)})`)
    .join("; ");
  const more = missing.length > NAMED_FILES ? `; and ${missing.length - NAMED_FILES} more` : "";
  const files = missing.length === 1 ? "the large file" : `${missing.length} large files`;
  return `the Effect's timeout left no time to ask the node cache for ${files} of ${of}: ${named}${more}`;
}

// --- The cut --------------------------------------------------------------------------------------------

const refused = (reason: string): CutAnswer => ({ outcome: "refused", reason: reason.slice(0, 1024) });

/** The cut, in this process: as a step of the Harness when `io` is the guest agent's, or as the
 * program in the Sandbox (the default, `localStepIO`). A cut at a Handoff removes the files that were
 * landed for it, however it settles: the Orchestrator carries them again before each start that it
 * sends. */
export async function cut(
  req: CutRequest,
  paths: CutPaths,
  io: StepIO = localStepIO({ lock: paths.lock, ...(paths.tmp !== undefined ? { tmp: paths.tmp } : {}) }),
): Promise<CutAnswer> {
  try {
    return await cutOnce(req, paths, io);
  } finally {
    if (req.handoff !== undefined && typeof req.id === "string") await dropLanded(io, paths.workRoot, req.id);
  }
}

/** Why the fields of a request are not of their types, or undefined. The request is the
 * Orchestrator's, but a field of it can come from an Agent's pick or a Chart. */
function requestFault(req: CutRequest): string | undefined {
  const r = req as Record<string, unknown>;
  if (typeof r.id !== "string" || r.id === "" || r.id.length > 1024) return "a cut's Effect id is a string";
  for (const key of ["branch", "from", "detach", "handoff", "base"] as const) {
    const v = r[key];
    if (v !== undefined && (typeof v !== "string" || v.length > 1024)) return `a cut's \`${key}\` is a string`;
  }
  if (r.expect !== undefined && r.expect !== "new" && r.expect !== "existing") {
    return 'a cut\'s `expect` is "new" or "existing"';
  }
  if (r.timeoutMs !== undefined && !(typeof r.timeoutMs === "number" && Number.isFinite(r.timeoutMs))) {
    return "a cut's `timeoutMs` is a number";
  }
  return undefined;
}

async function cutOnce(req: CutRequest, given: CutPaths, io: StepIO): Promise<CutAnswer> {
  const started = Date.now();
  const typed = requestFault(req);
  if (typed !== undefined) return refused(typed);
  let paths = given;
  if (paths.egress !== undefined) {
    try {
      paths = { ...paths, image: await findImageGit(stepProbe(io)) };
    } catch (err) {
      return refused((err as Error).message);
    }
  }
  const bad = pathFault(req.path, paths.workRoot);
  if (bad !== undefined) return refused(bad);
  if ((req.branch === undefined) === (req.detach === undefined)) return refused("a cut names a branch or a commit");
  if (req.detach !== undefined && req.from !== undefined) return refused("a detached cut takes no `from`");
  if (req.detach !== undefined && req.expect !== undefined) return refused("a detached cut takes no `expect`");
  if (req.handoff !== undefined) {
    if (req.branch === undefined) return refused("a cut at a Handoff names its branch");
    if (req.from !== undefined) return refused("a cut at a Handoff takes no `from`");
    if (!COMMIT.test(req.handoff))
      return refused(`a Handoff's commit is a full commit id, not ${JSON.stringify(req.handoff)}`);
  }
  const fault =
    (req.branch !== undefined ? nameFault("branch", req.branch) : undefined) ??
    (req.from !== undefined ? nameFault("from", req.from) : undefined) ??
    (req.detach !== undefined ? nameFault("detach", req.detach) : undefined);
  if (fault !== undefined) return refused(fault);

  const slot = req.path.slice(paths.workRoot.length + 1).split("/")[0]!;
  const clone = `${paths.workRoot}/${slot}/default`;
  if (!(await io.exists(`${clone}/.git`))) return refused(`no Repo Slot "${slot}" in this Workspace`);
  return io.lock(clone, async () => {
    // A cut that a kill stopped leaves its folder, with an index of the Worktree's files in it. Under
    // the lock no other cut of this clone lives, so each folder of this clone's name is a dead one.
    const tmp = paths.tmp ?? io.tmp;
    const prefix = tmpPrefix(clone);
    // A TMPDIR with more names than the bound is not swept: the sweep only frees space.
    for (const name of await io.readdir(tmp, MAX_NAMES).catch(() => [] as string[])) {
      if (name.startsWith(prefix)) await io.remove(join(tmp, name));
    }
    const home = await io.mkdtemp(join(tmp, prefix));
    try {
      // The ask's budget is what is left of the Effect's timeout, counted from the start, less the margin.
      const ends = typeof req.timeoutMs === "number" ? started + req.timeoutMs - CUT_LFS_MARGIN_MS : undefined;
      const largeFiles = (commit: string) =>
        askLargeFiles(io, paths, home, clone, commit, ends === undefined ? undefined : ends - Date.now());
      const c: Clone = {
        clone,
        records: `${clone}/.git/jr2-cuts`,
        git: runner(io, paths, home),
        paths,
        home,
        io,
        largeFiles,
      };
      await recover(c);
      return await cutLocked(req, slot, c, paths);
    } finally {
      await io.remove(home);
    }
  });
}

/** The probe of `findImageGit` through a step's io: from `/`, with the probe's env alone. */
export function stepProbe(io: StepIO): ProbeRun {
  return async (argv, env) => {
    const r = await io.run({ argv, cwd: "/", env, maxOut: 4096 });
    return { code: r.code, out: r.out.toString("utf8") };
  };
}

/** The name of a cut's own folder in TMPDIR starts with this, one for each clone: so the sweep of one
 * clone's cut, under that clone's lock, removes no folder of a live cut of another clone. */
const tmpPrefix = (clone: string): string =>
  `jr2-cut-${createHash("sha256").update(clone).digest("hex").slice(0, 12)}-`;

type Ready = Extract<CutAnswer, { outcome: "ready" }>;
type ReadyOf = (branch: string | null, head: string, found: CutFound, stale?: string) => Ready;

async function cutLocked(req: CutRequest, slot: string, c: Clone, paths: CutPaths): Promise<CutAnswer> {
  const ready: ReadyOf = (branch, head, found, stale) => ({
    outcome: "ready",
    slot,
    path: req.path,
    branch,
    head,
    found,
    ...(stale !== undefined ? { stale } : {}),
  });
  const rec = await readRecord(c, req.path);
  if (rec === false) {
    return refused(`the cut's record of ${req.path} is not in jr2's form: no cut acts on a record that it cannot read`);
  }
  if (rec !== undefined) return recut(req, rec, c, ready);
  if (await c.io.exists(req.path)) {
    if (req.handoff !== undefined) {
      return refused(`${req.path} is a folder that no cut made, and a cut at a Handoff makes its own Worktree`);
    }
    return adopt(req, c, ready);
  }
  // A folder an Agent removed leaves an entry behind; a kill can leave it `locked`.
  const stray = await adminOf(c, req.path);
  if (stray) await c.io.remove(stray);
  await c.git(c.clone, ["worktree", "prune"]);
  if (req.handoff !== undefined) return firstHandoff(req, c, paths, ready);
  return req.detach !== undefined ? firstDetach(req, c, paths, ready) : firstBranch(req, c, paths, ready);
}

/** A path with no record: an Agent's own folder. It is never removed. */
async function adopt(req: CutRequest, c: Clone, ready: ReadyOf): Promise<CutAnswer> {
  const listed = (await worktrees(c)).find((w) => w.path === req.path);
  if (listed === undefined) {
    return refused(`${req.path} is a folder and no Worktree: a cut removes nothing it did not make`);
  }
  if (req.detach !== undefined) {
    return refused(`${req.path} is a Worktree no cut made, and a detached cut forces only its own`);
  }
  if (listed.branch !== req.branch) {
    return refused(`${req.path} holds ${listed.branch ?? "a detached HEAD"}, not ${req.branch}, and no cut made it`);
  }
  const fault = expectFault(req, true);
  if (fault !== undefined) return refused(fault);
  const head = await refOf(c, `refs/heads/${req.branch!}`);
  if (head === undefined) return refused(`${req.path} holds ${req.branch}, which has no commit yet`);
  if (req.from !== undefined && (await commitOf(c, req.from)) !== head) {
    return refused(`${req.branch} is not at \`from\` "${req.from}": \`from\` starts a new branch and moves no branch`);
  }
  await writeRecord(c, {
    state: "done",
    id: req.id,
    path: req.path,
    branch: req.branch!,
    ...(req.from !== undefined ? { from: req.from } : {}),
    found: "held",
    made: {},
  });
  return ready(req.branch!, head, "held");
}

/** `expect` on a name that is there (`there`) or not. */
function expectFault(req: CutRequest, there: boolean): string | undefined {
  if (req.expect === "new" && there) return `${req.branch} exists, and this cut makes only a new branch`;
  if (req.expect === "existing" && !there) return `${req.branch} does not exist, and this cut makes nothing`;
  return undefined;
}

/**
 * Add the Worktree of a done record again: the folder is gone, and an entry can be left. `what` is
 * `["--detach", sha]` or `[branch]`, and `sha` the commit that the folder gets. The record says
 * `adding` before git changes anything, and is written again with `sha` after the fill: a kill
 * between the two leaves a folder that has a HEAD and no index or no files, which a `held` answer
 * would give back as it is, and `git commit -a` there commits the removal of each file.
 */
async function addAgain(
  c: Clone,
  rec: CutRecord,
  what: readonly string[],
  sha: string,
  next: Pick<CutRecord, "id" | "found" | "detach">,
): Promise<string | undefined> {
  const { adding: _, ...done } = rec;
  await writeRecord(c, { ...done, adding: true });
  const admin = await adminOf(c, rec.path);
  if (admin) await c.io.remove(admin);
  await c.git(c.clone, ["worktree", "prune"]);
  const add = await steady(() =>
    c.git(c.clone, ["worktree", "add", "--no-checkout", ...what.slice(0, -1), "--", rec.path, what[what.length - 1]!]),
  );
  if (add.code !== 0) {
    // git made no folder: a folder that is there now is not the cut's.
    await writeRecord(c, done);
    return add.err;
  }
  const fault = await fill(c, rec.path, sha, { detach: what[0] === "--detach" });
  if (fault !== undefined) return fault;
  await writeRecord(c, { ...done, ...next, ...(what[0] === "--detach" ? { sha } : {}) });
  return undefined;
}

/** What a merge or a rebase left is not a commit, and a forced checkout leaves it. So is a lock that
 * a kill left: under the cut's lock, in a seat that this cut forces, no git of ours is alive there. */
const HALF_DONE = [
  "index.lock",
  "HEAD.lock",
  "rebase-merge",
  "rebase-apply",
  "MERGE_HEAD",
  "MERGE_MSG",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "BISECT_LOG",
  "sequencer",
];

/** The files whose rules change the bytes that a checkout writes. A re-cut removes each one that is
 * not in the commit that it last wrote, before the checkout (ADR-0075). A `.gitignore` stays: a
 * folder that ignores itself (`.venv`, `.pytest_cache`) is the reviewer's tools. */
const ATTRIBUTES_PATHSPECS = [":(glob)**/.gitattributes"];

/**
 * The files that pi-coding-agent reads into an Agent's system prompt from a folder of a Worktree
 * (ADR-0062), at the pin: the context file names of `loadProjectContextFiles`, and what is in a
 * `.pi/skills` folder (`loadSkills`), in each folder of the Worktree. As git pathspecs: `**` also
 * matches the Worktree's root. git does not go into a nested repo that is ignored.
 */
export const CONTEXT_PATHSPECS = [
  ...["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"].map((name) => `:(glob)**/${name}`),
  ":(glob)**/.pi/skills/**",
];

/** Two paths are one folder: git answers real paths, and a test's root can be a link. */
const samePath = async (io: StepIO, a: string, b: string): Promise<boolean> => {
  const [ra, rb] = await Promise.all([io.realpath(a), io.realpath(b)]);
  return ra !== undefined && ra === rb;
};

/** The most bytes of an index that the cut copies into a Worktree's admin folder. */
const MAX_INDEX = 1 << 30;

/** Copy the regular file `from` to the new file `to`, as a stream: no link, no FIFO, at most `max`
 * bytes. What is at `to` goes first. */
async function copyFile(io: StepIO, from: string, to: string, max: number): Promise<void> {
  const src = await io.openRead(from, max);
  await io.remove(to);
  const dst = io.openWrite(to, 0o644);
  await pipeline(src.body, dst.body);
  await dst.done;
}

/**
 * Put the files of `sha` in the Worktree at `path` (ADR-0075), through a git folder of the cut's
 * own: its HEAD, its index and its config are the cut's, and it takes the clone's objects by
 * `alternates`. So nothing that an Agent wrote in the clone or the Worktree changes what is checked
 * out: not a filter or `core.worktree` in any config file or include, not `info/attributes`, not an
 * ignore or attributes file in the cut's HOME, not an index whose stat data an Agent matched to a
 * changed file, not a skip-worktree or assume-unchanged bit, not a sparse checkout, not a commit-graph
 * or a multi-pack-index that an Agent forged (CLEAN), and (below) not a `.gitattributes` in the work
 * tree that the commit does not have. Then the index is copied into the Worktree's admin folder, and
 * a detached Worktree's HEAD is set to `sha`. The one filter that runs is jr2's LFS filter (`lfsPins`),
 * which reads the large files that the cut asked for first from the clone's LFS store and, by the
 * alternates, the node cache's (`alternatesOf`). A known limit: a pack index (`.idx`) that an Agent
 * forged in the clone can give a commit the bytes of another object, because git 2.56 reads a pack
 * without a check of the object's hash and no config turns a pack index off.
 *
 * `again`: the folder holds the files of the commit that the cut last wrote there, `again`, and an
 * Agent's changes. The index is seeded from that commit (the record's, never a HEAD that an Agent
 * set), so a file that the new commit removed goes. Then each `.gitattributes` that is not in that
 * commit goes, before the checkout, because it changes the bytes that a checkout writes (`eol`,
 * `working-tree-encoding`, `ident`). After the checkout, `clean -ffd` removes what is not in the
 * commit. Ignored files stay, by each `.gitignore` in the work tree, because a reviewer runs the
 * tests and a folder that ignores itself (`.venv`) is the reviewer's tools (ADR-0028). So a
 * `.gitignore` that an Agent wrote also keeps what it ignores: a known limit, which a domain for each
 * Agent closes (ADR-0075). An ignore rule of the clone's `info/exclude` or of a config keeps nothing.
 * The context files and skills that pi reads go also when they are ignored.
 *
 * It refuses a Worktree whose `.git` names another admin folder, and one whose own git would work
 * in another folder (a `core.worktree` in its config): each later git of an Agent there would read
 * that other folder. Returns the fault, or `undefined`.
 */
async function fill(
  c: Clone,
  path: string,
  sha: string,
  opts: { detach: boolean; again?: string },
): Promise<string | undefined> {
  const admin = await adminOf(c, path);
  if (admin === undefined) return `${path} has no admin folder in the clone`;
  const gitDir = await c.git(path, ["rev-parse", "--absolute-git-dir"]);
  if (gitDir.code !== 0) return `${path} is a folder and no longer a Worktree: ${gitDir.err}`;
  if (!(await samePath(c.io, gitDir.out, admin)))
    return `${path}'s .git names ${gitDir.out}, not its own admin folder ${admin}`;
  const top = await c.git(path, ["rev-parse", "--show-toplevel"]);
  if (top.code !== 0 || !(await samePath(c.io, top.out, path))) {
    return `git in ${path} works in ${top.code === 0 ? top.out : `no folder (${top.err})`}: a core.worktree in its config moves it`;
  }
  for (const state of HALF_DONE) await c.io.remove(`${admin}/${state}`);
  const own = await c.io.mkdtemp(join(c.home, "fill-"));
  await c.io.mkdir(join(own, "objects", "info"));
  await c.io.mkdir(join(own, "refs"));
  await c.io.writeFile(join(own, "objects", "info", "alternates"), await alternatesOf(c.io, c.clone));
  await c.io.writeFile(join(own, "HEAD"), `${sha}\n`);
  await c.io.writeFile(
    join(own, "config"),
    sha.length === 64
      ? "[core]\n\trepositoryformatversion = 1\n[extensions]\n\tobjectformat = sha256\n"
      : "[core]\n\trepositoryformatversion = 0\n",
  );
  if (c.paths.egress !== undefined) {
    // A filtered clone holds no blob above 1 MiB that no checkout needed (ADR-0051), and the cut's
    // own git folder has no `origin` to ask: the clone gets them first, in one fetch.
    const fault = await prefetchBlobs(netGitOf(c.io, c.paths, c.home, c.clone), sha);
    if (fault !== undefined) return fault;
  }
  const git = runner(c.io, c.paths, c.home, { GIT_DIR: own, GIT_WORK_TREE: path }, lfsPins(c.paths, c.clone));
  if (opts.again !== undefined) {
    const seed = await git(path, ["read-tree", opts.again]);
    if (seed.code !== 0) return seed.err;
    const attributes = await git(path, ["clean", "-ffdxq", "--", ...ATTRIBUTES_PATHSPECS]);
    if (attributes.code !== 0) return attributes.err;
  }
  const co = await git(path, ["checkout", "-q", "-f", "--detach", sha]);
  if (co.code !== 0) return smudgeFault(co.err, sha) ?? co.err;
  if (opts.again !== undefined) {
    // `-ff`: a nested repo goes too. No `-x`: a reviewer runs the tests (ADR-0028).
    const clean = await git(path, ["clean", "-ffdq"]);
    if (clean.code !== 0) return clean.err;
    const context = await git(path, ["clean", "-ffdxq", "--", ...CONTEXT_PATHSPECS]);
    if (context.code !== 0) return context.err;
  }
  await copyFile(c.io, join(own, "index"), `${admin}/index.jr2-cut`, MAX_INDEX);
  await c.io.rename(`${admin}/index.jr2-cut`, `${admin}/index`);
  if (opts.detach) {
    const head = await steady(() => c.git(path, ["update-ref", "--no-deref", "HEAD", sha]));
    if (head.code !== 0) return head.err;
  }
  return undefined;
}

/**
 * The refusal of a checkout that git-lfs could not smudge: the file, from git's last line
 * (`fatal: <path>: smudge filter lfs failed`), and jr2's line, from the agent. A large file that the
 * cut asked for and that went from the stores before the checkout comes here. Undefined for another
 * fault.
 */
export function smudgeFault(err: string, sha: string): string | undefined {
  const file = /^fatal: (.+): smudge filter lfs failed$/m.exec(err)?.[1];
  if (file === undefined) return undefined;
  const why = /jr2: (.+?)(?:\s*$)/m.exec(err)?.[1];
  return `the checkout of ${sha} cannot get the large file ${file}${why !== undefined ? `: ${why}` : ""}`;
}

/**
 * The alternates of `fill`'s git folder: the node cache's object stores that the clone borrows from,
 * first, then the clone's objects. git reads alternates of alternates, but git-lfs reads only the
 * first level, beside each one (`<objects>/../lfs/objects`): so the cache's large files are found by
 * a cache line here (ADR-0053). A line that names no folder is passed over by git and git-lfs alike.
 */
async function alternatesOf(io: StepIO, clone: string): Promise<string> {
  const objects = `${clone}/.git/objects`;
  const text = (await io.readText(`${objects}/info/alternates`, MAX_RECORD)) ?? "";
  const borrowed = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"))
    .map((l) => (l.startsWith('"') || isAbsolute(l) ? l : join(objects, l)));
  return `${[...borrowed, objects].join("\n")}\n`;
}

/** A path a cut made. The record says what it is, and a re-cut agrees with it or is refused. */
async function recut(req: CutRequest, rec: CutRecord, c: Clone, ready: ReadyOf): Promise<CutAnswer> {
  // One nested Workspace takes one Handoff (ADR-0080): a re-cut agrees with it, or is refused.
  if (rec.handoff !== undefined && req.handoff !== rec.handoff) {
    return refused(
      req.handoff === undefined
        ? `${req.path} was cut at the Handoff ${rec.handoff}, and a re-cut names that Handoff`
        : `${req.path} was cut at the Handoff ${rec.handoff}, not ${req.handoff}: this Sandbox takes one Handoff, and a nested Workspace that its parent invokes again before it leaves the invoking state takes over the Sandbox of the last one`,
    );
  }
  if (rec.handoff === undefined && req.handoff !== undefined) {
    return refused(`${req.path} was cut for ${rec.branch ?? "a detached commit"}, not at a Handoff`);
  }
  if (rec.branch !== undefined && req.branch !== rec.branch) {
    return refused(`${req.path} was cut for ${rec.branch}, not ${req.branch ?? "a detached commit"}`);
  }
  if (rec.detach !== undefined && req.detach === undefined) {
    return refused(`${req.path} was cut detached, not for ${req.branch}`);
  }
  if (req.from !== undefined && req.from !== rec.from) {
    return refused(`${req.path} was cut from ${rec.from ?? "the base"}, not ${req.from}`);
  }
  if (rec.adding) {
    // A kill stopped an add of this folder again: what is there is the cut's, half made.
    const admin = await adminOf(c, req.path);
    if (admin) await c.io.remove(admin);
    await c.io.remove(req.path);
  }
  if (req.detach !== undefined) {
    const sha = await commitOf(c, req.detach);
    if (sha === undefined) return refused(`no commit "${req.detach}" in this clone`);
    const lfs = await c.largeFiles(sha);
    if (lfs !== undefined) return refused(lfs);
    const next = { id: req.id, detach: req.detach, found: "commit" as const };
    if (await c.io.exists(req.path)) {
      const fault = await fill(c, req.path, sha, { detach: true, again: rec.sha ?? sha });
      if (fault !== undefined) return refused(fault);
      await writeRecord(c, { ...rec, ...next, sha });
    } else {
      const fault = await addAgain(c, rec, ["--detach", sha], sha, next);
      if (fault !== undefined) return refused(fault);
    }
    return ready(null, sha, "commit");
  }
  const branch = rec.branch!;
  const head = await refOf(c, `refs/heads/${branch}`);
  if (head === undefined) return refused(`the branch ${branch} of ${req.path} is gone`);
  if (!(await c.io.exists(req.path))) {
    // An Agent removed the folder. The branch keeps the commits, and only they come back.
    const lfs = await c.largeFiles(head);
    if (lfs !== undefined) return refused(lfs);
    const fault = await addAgain(c, rec, [branch], head, { id: req.id, found: "local" });
    if (fault !== undefined) return refused(fault);
    return ready(branch, head, "local");
  }
  const again = rec.id === req.id;
  if (!again) await writeRecord(c, { ...rec, id: req.id, found: "held" });
  return ready(branch, head, again ? rec.found : "held");
}

async function firstDetach(req: CutRequest, c: Clone, paths: CutPaths, ready: ReadyOf): Promise<CutAnswer> {
  let sha = await commitOf(c, req.detach!);
  let stale: string | undefined;
  if (sha === undefined) {
    stale = await fetched(c, paths);
    sha = await commitOf(c, req.detach!);
  }
  if (sha === undefined) {
    return refused(`no commit "${req.detach}" in this clone${stale ? `, and the fetch said: ${stale}` : ""}`);
  }
  const lfs = await c.largeFiles(sha);
  if (lfs !== undefined) return refused(lfs);
  const rec: CutRecord = {
    state: "cutting",
    id: req.id,
    path: req.path,
    detach: req.detach!,
    found: "commit",
    made: { folder: true },
  };
  await writeRecord(c, rec);
  const add = await steady(() => c.git(c.clone, ["worktree", "add", "--no-checkout", "--detach", "--", req.path, sha]));
  const fault = add.code !== 0 ? add.err : await fill(c, req.path, sha, { detach: true });
  if (fault !== undefined) {
    await undo(c, rec);
    return refused(fault);
  }
  await writeRecord(c, { ...rec, state: "done", sha });
  return ready(null, sha, "commit");
}

async function firstBranch(req: CutRequest, c: Clone, paths: CutPaths, ready: ReadyOf): Promise<CutAnswer> {
  const branch = req.branch!;
  const holder = (await worktrees(c)).find((w) => w.branch === branch);
  if (holder !== undefined) return refused(`${holder.path} holds ${branch}: read it there, or cut another branch`);
  // The name is decided on the remote's now.
  const stale = await fetched(c, paths);
  const local = await refOf(c, `refs/heads/${branch}`);
  const remote = local === undefined ? await refOf(c, `refs/remotes/origin/${branch}`) : undefined;
  const there = local !== undefined || remote !== undefined;
  // `new` is the one answer a stale fetch cannot give: the name may be on the remote.
  if (!there && stale !== undefined) {
    return refused(`${branch} is not in this clone, and the remote did not answer, so it may exist there: ${stale}`);
  }
  const expected = expectFault(req, there);
  if (expected !== undefined) return refused(expected);
  if (req.from !== undefined && there && (await commitOf(c, req.from)) !== (local ?? remote)) {
    return refused(
      `${branch} exists, and it is not at \`from\` "${req.from}": \`from\` starts a new branch and moves no branch`,
    );
  }
  const found: CutFound = local !== undefined ? "local" : remote !== undefined ? "remote" : "none";
  const named = req.from ?? req.base;
  const start =
    local ?? remote ?? (named !== undefined ? await commitOf(c, named) : await refOf(c, "refs/remotes/origin/HEAD"));
  if (start === undefined) return refused(`no commit "${named ?? "origin/HEAD"}" in this clone`);
  const lfs = await c.largeFiles(start);
  if (lfs !== undefined) return refused(lfs);

  const rec: CutRecord = {
    state: "cutting",
    id: req.id,
    path: req.path,
    branch,
    ...(req.from !== undefined ? { from: req.from } : {}),
    found,
    start,
    made: {
      folder: true,
      ...(local === undefined ? { branch: true } : {}),
      ...(found === "remote" ? { upstream: true } : {}),
    },
  };
  return makeBranch(c, rec, ready, stale);
}

/**
 * Make the branch Worktree that `rec` names, at `rec.start`: the branch when the record says that
 * the cut makes it, its upstream when the record says so, the folder, and its files. The record is
 * written first, and a failure runs it backward.
 */
async function makeBranch(c: Clone, rec: CutRecord, ready: ReadyOf, stale: string | undefined): Promise<CutAnswer> {
  const branch = rec.branch!;
  const start = rec.start!;
  await writeRecord(c, rec);
  const failed = async (r: Git): Promise<CutAnswer> => {
    await undo(c, rec);
    return refused(r.err);
  };
  if (rec.made.branch) {
    const made = await steady(() =>
      c.git(c.clone, ["update-ref", `refs/heads/${branch}`, start, "0000000000000000000000000000000000000000"]),
    );
    if (made.code !== 0) return failed(made);
  }
  if (rec.made.upstream) {
    for (const [key, value] of [
      [`branch.${branch}.remote`, "origin"],
      [`branch.${branch}.merge`, `refs/heads/${branch}`],
    ] as const) {
      const set = await steady(() => c.git(c.clone, ["config", key, value]));
      if (set.code !== 0) return failed(set);
    }
  }
  const add = await steady(() => c.git(c.clone, ["worktree", "add", "--no-checkout", "--", rec.path, branch]));
  if (add.code !== 0) return failed(add);
  const fault = await fill(c, rec.path, start, { detach: false });
  if (fault !== undefined) return failed({ code: 1, out: "", err: fault });
  await writeRecord(c, { ...rec, state: "done" });
  return ready(branch, start, rec.found, stale);
}

/**
 * A cut at a Handoff (ADR-0080): a branch Worktree at the Handoff's commit, which the Orchestrator
 * found in the run's ledger. The branch is `req.branch`. It tracks `origin/<branch>` when the clone
 * holds that, and a local branch of that name must be at the commit.
 *
 * The files of the Handoff (a bundle of the parent's range, and its large files), which the
 * Orchestrator carried before it started this cut, are in the folder of this cut's Effect id
 * (`landedFolder`). `takeHandoff` takes from them only `head`'s closure, with fsck, and the large
 * files whose bytes are their oid. With no files (the range was empty), the clone holds the commit
 * only when the remote has it. The commit must be in the clone after the fetch and the take.
 */
async function firstHandoff(req: CutRequest, c: Clone, paths: CutPaths, ready: ReadyOf): Promise<CutAnswer> {
  const branch = req.branch!;
  const head = req.handoff!;
  const holder = (await worktrees(c)).find((w) => w.branch === branch);
  if (holder !== undefined) return refused(`${holder.path} holds ${branch}: a cut at a Handoff makes its own Worktree`);
  const stale = await fetched(c, paths);
  const local = await refOf(c, `refs/heads/${branch}`);
  if (local !== undefined && local !== head) {
    return refused(`the branch ${branch} of this clone is at ${local}, not at the Handoff's commit ${head}`);
  }
  const remote = local === undefined ? await refOf(c, `refs/remotes/origin/${branch}`) : undefined;
  // The slot's `expect` holds here as at a branch cut: the push publishes to this name, and a
  // Chart or a pick can give the name (ADR-0080, ADR-0075).
  const there = local !== undefined || remote !== undefined;
  if (req.expect === "new" && !there && stale !== undefined) {
    return refused(`${branch} is not in this clone, and the remote did not answer, so it may exist there: ${stale}`);
  }
  const expected = expectFault(req, there);
  if (expected !== undefined) return refused(expected);
  const folder = LAND_ID.test(req.id) ? landedFolder(paths.workRoot, req.id) : undefined;
  if (folder !== undefined && (await c.io.exists(folder))) {
    const fault = await takeHandoff({
      folder,
      clone: c.clone,
      home: c.home,
      head,
      io: c.io,
      git: bytesRunner(c.io, paths, c.home),
      ...(stale !== undefined ? { stale } : {}),
    });
    if (fault !== undefined) return refused(fault);
  }
  if ((await refOf(c, head)) !== head) {
    return refused(
      `this clone does not hold the Handoff's commit ${head}${stale ? `, and the fetch said: ${stale}` : ""}`,
    );
  }
  const lfs = await c.largeFiles(head);
  if (lfs !== undefined) return refused(lfs);
  const rec: CutRecord = {
    state: "cutting",
    id: req.id,
    path: req.path,
    branch,
    handoff: head,
    found: "handoff",
    start: head,
    made: {
      folder: true,
      ...(local === undefined ? { branch: true } : {}),
      ...(remote !== undefined ? { upstream: true } : {}),
    },
  };
  return makeBranch(c, rec, ready, stale);
}

/** Remove the landed files of a cut at a Handoff, when the cut settles, and their folder when no
 * other cut's files are in it. */
async function dropLanded(io: StepIO, workRoot: string, id: string): Promise<void> {
  if (!LAND_ID.test(id)) return;
  const folder = landedFolder(workRoot, id);
  await io.remove(folder).catch(() => {});
  await io.remove(`${folder}.part`).catch(() => {});
  await io.removeEmpty(dirname(folder)).catch(() => {});
}

/** Read the request, cut, and print one JSON line. A fault here is no outcome: a non-zero exit, which
 * the Orchestrator settles `unknown`. */
export async function main(argv: readonly string[], paths: CutPaths = POD_CUT_PATHS): Promise<void> {
  const answer = await cut(JSON.parse(argv[0] ?? "{}") as CutRequest, paths);
  process.stdout.write(`${JSON.stringify(answer)}\n`);
}

// `node cut.ts <json>`, on the runtime volume of the confined child. Nothing else runs this file as
// a program; with a guest agent the Harness runs the cut as a step (`cutStep`, cut-step.ts).
if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  void main(process.argv.slice(2), {
    ...POD_CUT_PATHS,
    ...(process.env.JR2_CUT_LOCK ? { lock: JSON.parse(process.env.JR2_CUT_LOCK) as string[] } : {}),
    ...(process.env.JR2_CUT_WORK ? { workRoot: process.env.JR2_CUT_WORK } : {}),
    ...(process.env.JR2_CUT_GIT_LFS ? { gitLfs: process.env.JR2_CUT_GIT_LFS } : {}),
    ...(process.env.JR2_CUT_JR2_LFS ? { jr2Lfs: process.env.JR2_CUT_JR2_LFS } : {}),
    ...(process.env.JR2_CUT_STALE_MS ? { staleWindowMs: Number(process.env.JR2_CUT_STALE_MS) } : {}),
  });
}
