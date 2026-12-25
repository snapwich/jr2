// A clone over the Sandbox's network (ADR-0051, ADR-0053, ADR-0075): what the attach and the cut of
// a Harness in a Custodian share. git is the image's own, found in the system folders and started
// by its absolute path (`findImageGit`). git-lfs is jr2's static one beside the guest agent
// (`/opt/jr2/bin/git-lfs`, ADR-0037), also by its absolute path. Each process of this work gets a
// PATH that jr2 fixes: that git's folder, then the system folders. So an Agent that writes a folder
// early on the Sandbox's PATH chooses no program that the attach, the cut, a checkout's filter or
// git-lfs's own git calls run. Each request goes through the Sandbox's resolver and the Fence
// to `proxy`, which sends a Repo's fetch to the Instance's cache.
//
//   - `origin` is the Repo's own https url (`httpsUrlOf`): `https://<host>[:<port>]/<path>.git`,
//     also for a Repo whose url is an ssh url, so `git remote -v` shows the Repo.
//   - The clone filters blobs (`--filter=blob:limit=1m`, ADR-0051). A checkout that needs a larger
//     blob gets it from the cache, by git's own lazy fetch, or first by `prefetchBlobs`.
//   - A large file comes by git-lfs through `proxy` (ADR-0053): `<git-lfs> fetch origin <commit>`
//     before the checkout, at the LFS endpoint of `origin` itself (`lfsUrlOf`).
//
// Each output of git here is the Sandbox's data: bounded, and a path in it is only named in a
// message, never acted on.

import { isIP } from "node:net";
import type { GitBytes } from "./lfs-pointer.ts";
import { batchBlobsById, lastLine, MAX_POINTER, pointerOf } from "./lfs-pointer.ts";

/** Run git, with these arguments, a stdin, and a time bound. */
export type NetGit = (args: readonly string[], opts?: { stdin?: string; timeoutMs?: number }) => Promise<GitBytes>;

/** The blobs that a clone takes at once (ADR-0051): a larger one comes when a checkout needs it. */
export const CLONE_FILTER = "--filter=blob:limit=1m";

/** A host name as `proxy` takes it (`parseRepo` in packages/custodian/internal/proxy/repos.go). */
const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

/**
 * Why `proxy` refuses `host` (lower-case, no IPv6 brackets) as the host of a Repo, or undefined: an address in any
 * spelling (an IPv4 or IPv6 address, a name whose last label is a number, decimal or `0x` and hex, which a URL parser
 * and `inet_aton` read as an address, or `localhost` and each name below it; ADR-0084), or a name that is not labels
 * of letters, digits and `-`, at most 253 characters in all. It is the rule of `parseRepo` in
 * packages/custodian/internal/proxy/repos.go, and of `repoHostFault` in `@jr2/orchestrator`, which `jr2 up` applies to
 * a bound url. The Harness cannot import that package, so a test holds the two equal.
 */
export function repoHostFault(host: string): "address" | "name" | undefined {
  const last = host.slice(host.lastIndexOf(".") + 1);
  if (
    isIP(host) !== 0 ||
    /^[0-9]+$/.test(last) ||
    /^0x[0-9a-f]*$/i.test(last) ||
    host === "localhost" ||
    host.endsWith(".localhost")
  ) {
    return "address";
  }
  if (host.length > 253 || !HOST.test(host)) return "name";
  return undefined;
}
const SEGMENT = /^[A-Za-z0-9._~-]+$/;
const SCP = /^(?:([A-Za-z0-9._-]+)@)?([^:/@]+):(.+)$/;

/**
 * The Repo's own https url, which the attach clones and `git remote -v` shows (ADR-0053): read as
 * `proxy` and the cache read a Repo's url (`parseRepo`), so that the clone's requests land on the
 * path that `proxy` sends to the cache. An https url keeps its port; an http, ssh or scp-like url
 * becomes https on 443. Throws, with the reason, for a url that the cache would refuse.
 */
export function httpsUrlOf(raw: string): string {
  if (raw === "" || raw.length > 512) throw new Error("the url is empty or longer than 512 bytes");
  if (raw.startsWith("-")) throw new Error("the url starts with '-'");
  if (!/^[\x21-\x7e]+$/.test(raw)) {
    throw new Error("the url holds a space, a control character or a character that is not ASCII");
  }
  let scheme: string;
  let host: string;
  let port = "";
  let path: string;
  const sep = raw.indexOf("://");
  if (sep >= 0) {
    scheme = raw.slice(0, sep).toLowerCase();
    if (scheme === "git+ssh") scheme = "ssh";
    if (!["https", "http", "ssh"].includes(scheme)) {
      throw new Error(`the scheme "${scheme}" is not one that the cache fetches from (https, http, ssh)`);
    }
    let u: URL;
    try {
      // `URL` reads only special schemes' hosts well: read each as https, after its scheme.
      u = new URL(`https://${raw.slice(sep + 3)}`);
    } catch {
      throw new Error("the url does not parse");
    }
    if (u.search !== "" || u.hash !== "" || raw.includes("?") || raw.includes("#") || raw.includes("%")) {
      throw new Error("the url has a query, a fragment or an escaped character");
    }
    if (u.password !== "") throw new Error("the url holds a password");
    // `URL` takes out dot segments: read them in the url as written.
    if (
      raw
        .slice(sep + 3)
        .split("/")
        .includes("..")
    )
      throw new Error("the url's path holds '..'");
    host = u.hostname.toLowerCase();
    // The port as written: `URL` drops 443 for https only.
    const authority = raw
      .slice(sep + 3)
      .split("/")[0]!
      .replace(/^.*@/, "");
    const colon = authority.lastIndexOf(":");
    port = colon >= 0 ? authority.slice(colon + 1) : "";
    path = u.pathname;
  } else {
    const m = SCP.exec(raw);
    if (m === null || m[3]!.startsWith("//")) throw new Error("the url is neither <scheme>://… nor [user@]host:path");
    scheme = "ssh";
    host = m[2]!.toLowerCase();
    path = m[3]!;
  }
  if (repoHostFault(host) !== undefined) {
    throw new Error(`the url's host "${host}" is not a DNS name`);
  }
  const defaults: Record<string, string> = { ssh: "22", https: "443", http: "80" };
  if (port === defaults[scheme]) port = "";
  if (port !== "" && !(/^[0-9]{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535)) {
    throw new Error(`the url's port "${port}" is not a port`);
  }
  const segs: string[] = [];
  for (const s of path.split("/")) {
    if (s === "" || s === ".") continue;
    if (s === "..") throw new Error("the url's path holds '..'");
    if (!SEGMENT.test(s)) throw new Error("a segment of the url's path holds a character outside [A-Za-z0-9._~-]");
    segs.push(s);
  }
  const last = segs.pop();
  if (last !== undefined && last !== ".git") segs.push(last.replace(/\.git$/, ""));
  if (segs.length === 0) throw new Error("the url has no path");
  const httpsPort = scheme === "https" && port !== "" ? `:${port}` : "";
  return `https://${host}${httpsPort}/${segs.join("/")}.git`;
}

/** The LFS endpoint of an https `origin` (git-lfs's own rule for an https remote). The attach writes
 * it as `lfs.url`, which wins over a `.lfsconfig`, so git-lfs asks at the Repo's own path. */
export const lfsUrlOf = (origin: string): string => `${origin.replace(/\/+$/, "")}/info/lfs`;

/** jr2's static git-lfs in a Sandbox: copied beside the guest agent by the init container (ADR-0037). */
export const GUEST_GIT_LFS = "/opt/jr2/bin/git-lfs";

/**
 * The system folders of a Sandbox Image, in the order of the usual default PATH. ADR-0037's floor
 * is `git` on the system PATH. No Agent can write these folders unless it runs as root, and then it
 * can change each program of the image anyway. A folder that the image adds to its PATH, such as
 * `/go/bin` (mode 1777 in the official golang images) or `~/.local/bin`, is not one of them.
 */
export const SYSTEM_PATH = ["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"] as const;

/** The image's git, by its absolute path, and the PATH of each process of jr2's git work: that
 * git's folder, then the system folders. git-lfs and git's own helpers find `git` on this PATH. */
export type ImageGit = { git: string; path: string };

/** Run a program in the Sandbox with this env; its exit code and stdout. */
export type ProbeRun = (
  argv: readonly string[],
  env: Record<string, string>,
) => Promise<{ code: number | null; out: string }>;

/**
 * Find the image's git in the system folders (ADR-0037), never on the Sandbox's PATH: a folder that
 * an Agent can write early on that PATH must not choose the program that jr2's attach and cut run,
 * nor the `git` that git-lfs runs for each of its git calls (ADR-0053). The probe is `command -v git`
 * of `/bin/sh` with the system folders alone as its PATH; its answer is the Sandbox's data, so only
 * `<a system folder>/git` is taken. Throws, naming the floor, when no git is there.
 */
export async function findImageGit(run: ProbeRun): Promise<ImageGit> {
  const system = SYSTEM_PATH.join(":");
  const r = await run(["/bin/sh", "-c", "command -v git"], { PATH: system, LC_ALL: "C" });
  const found = r.code === 0 ? r.out.trim() : "";
  const folder = SYSTEM_PATH.find((d) => found === `${d}/git`);
  if (folder === undefined) {
    throw new Error(
      `the Sandbox Image has no git in its system folders (${system}): ADR-0037's floor is git on the system PATH`,
    );
  }
  return { git: found, path: [folder, ...SYSTEM_PATH.filter((d) => d !== folder)].join(":") };
}

/** A path that a filter's command or a hook names with no quote: an absolute path of plain characters. */
const PLAIN_PATH = /^\/[A-Za-z0-9._/-]+$/;

function plainPath(gitLfs: string): string {
  if (!PLAIN_PATH.test(gitLfs))
    throw new Error(`the git-lfs path ${JSON.stringify(gitLfs)} is not a plain absolute path`);
  return gitLfs;
}

/** git-lfs's filter, by the absolute path `gitLfs` (ADR-0053): what `git lfs install` writes, with
 * the program's path in place of `git-lfs` on the PATH. */
export function lfsFilter(gitLfs: string = GUEST_GIT_LFS): ReadonlyArray<readonly [string, string]> {
  const p = plainPath(gitLfs);
  return [
    ["filter.lfs.process", `${p} filter-process`],
    ["filter.lfs.clean", `${p} clean -- %f`],
    ["filter.lfs.smudge", `${p} smudge -- %f`],
    ["filter.lfs.required", "true"],
  ];
}

/** git-lfs's four hooks, which git-lfs writes for itself where none is (ADR-0053). */
export const LFS_HOOKS = ["post-checkout", "post-commit", "post-merge", "pre-push"] as const;

/** The text of git-lfs's hook `hook`, which calls git-lfs by the absolute path `gitLfs`: git-lfs's
 * own hook calls `git lfs` on the PATH (ADR-0053). */
export function lfsHookText(hook: (typeof LFS_HOOKS)[number], gitLfs: string = GUEST_GIT_LFS): string {
  return `#!/bin/sh\nexec ${plainPath(gitLfs)} ${hook} "$@"\n`;
}

/** Run git-lfs, with these arguments, in the clone, with a time bound. */
export type NetLfs = (args: readonly string[], opts?: { timeoutMs?: number }) => Promise<GitBytes>;

/** A Git LFS file of a commit: the path that names it (one of them), its object, its size. */
export type LfsFile = { path: string; oid: string; size: number };

/** The most objects of a commit's tree that this reads. */
const MAX_TREE = 2_000_000;

/**
 * The Git LFS files of `commit`: each blob of its tree of at most 1 KiB whose text is a pointer.
 * Read with no lazy fetch: a blob that a filtered clone does not hold is larger than a pointer.
 * `git` runs in the clone.
 */
export async function lfsFilesOf(git: NetGit, commit: string): Promise<LfsFile[]> {
  const listed = await git([
    "rev-list",
    "--objects",
    "--no-walk",
    "--missing=allow-promisor",
    `--filter=blob:limit=${MAX_POINTER + 1}`,
    commit,
  ]);
  if (listed.code !== 0) throw new Error(`the objects of ${commit} could not be listed: ${lastLine(listed)}`);
  const paths = new Map<string, string>();
  for (const line of listed.out.toString("utf8").split("\n").slice(0, MAX_TREE)) {
    const sp = line.indexOf(" ");
    if (sp <= 0) continue;
    const sha = line.slice(0, sp);
    if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha) && !paths.has(sha)) paths.set(sha, line.slice(sp + 1, sp + 1025));
  }
  if (paths.size === 0) return [];
  const kinds = await git(["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"], {
    stdin: [...paths.keys()].map((s) => `${s}\n`).join(""),
  });
  if (kinds.code !== 0) throw new Error(`the objects of ${commit} could not be read: ${lastLine(kinds)}`);
  const small = kinds.out
    .toString("utf8")
    .split("\n")
    .map((l) => l.split(" "))
    .filter(([, type, size]) => type === "blob" && Number(size) <= MAX_POINTER)
    .map(([sha]) => sha!);
  if (small.length === 0) return [];
  const blobs = await git(["cat-file", "--batch"], { stdin: small.map((s) => `${s}\n`).join("") });
  if (blobs.code !== 0) throw new Error(`the small blobs of ${commit} could not be read: ${lastLine(blobs)}`);
  const out: LfsFile[] = [];
  // Each answer goes with the request that its own header names, never with the request at its
  // position: a `<sha> missing` line, or lines that Workspace code wrote, move the position (TH-2).
  // An answer that names no requested object, or names one a second time, is skipped, as a missing
  // object is.
  const asked = new Set(small);
  for (const { id, blob } of batchBlobsById(blobs.out)) {
    const path = paths.get(id);
    if (!asked.has(id) || path === undefined) continue;
    asked.delete(id);
    const p = pointerOf(blob.toString("utf8"));
    if (p !== undefined && p.size > 0) out.push({ path, oid: p.oid, size: p.size });
  }
  return out;
}

/** The path of an object in an LFS store (`<git dir>/lfs`). */
export const lfsObjectPath = (store: string, oid: string): string =>
  `${store}/objects/${oid.slice(0, 2)}/${oid.slice(2, 4)}/${oid}`;

/**
 * The files of `files` whose object the store `store` does not hold at its size. `size` gives the
 * size of a file, or undefined when it is not there. git-lfs too checks a stored object by its size.
 */
export async function notStored(
  files: readonly LfsFile[],
  store: string,
  size: (path: string) => Promise<number | undefined>,
): Promise<LfsFile[]> {
  const out: LfsFile[] = [];
  for (const f of files) if ((await size(lfsObjectPath(store, f.oid))) !== f.size) out.push(f);
  return out;
}

/**
 * Get each blob of `commit`'s tree that the filtered clone does not hold, in one fetch from
 * `origin`, as git's own lazy fetch asks for them (ADR-0051). Undefined when each is there now; else
 * git's words. `git` runs in the clone.
 */
export async function prefetchBlobs(git: NetGit, commit: string, timeoutMs?: number): Promise<string | undefined> {
  const listed = await git(["rev-list", "--objects", "--no-walk", "--missing=print", commit]);
  if (listed.code !== 0) return `the objects of ${commit} could not be listed: ${lastLine(listed)}`;
  const missing = listed.out
    .toString("utf8")
    .split("\n")
    .filter((l) => /^\?(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(l))
    .map((l) => l.slice(1))
    .slice(0, MAX_TREE);
  if (missing.length === 0) return undefined;
  const fetched = await git(
    [
      "-c",
      "fetch.negotiationAlgorithm=noop",
      "fetch",
      "origin",
      "--no-tags",
      "--no-write-fetch-head",
      "--recurse-submodules=no",
      "--filter=blob:none",
      "--stdin",
    ],
    { stdin: missing.map((s) => `${s}\n`).join(""), ...(timeoutMs !== undefined ? { timeoutMs } : {}) },
  );
  if (fetched.code !== 0)
    return `the ${missing.length} large blobs of ${commit} could not be fetched: ${lastLine(fetched)}`;
  return undefined;
}

/** At most this many files are named when large files cannot be had. */
const NAMED = 5;

/** The words for the files `missing` of `of`, with `why`. */
export function describeLfs(missing: readonly LfsFile[], of: string, why: string): string {
  const named = missing
    .slice(0, NAMED)
    .map((m) => `${m.path} (${m.oid.slice(0, 12)})`)
    .join("; ");
  const more = missing.length > NAMED ? `; and ${missing.length - NAMED} more` : "";
  const files = missing.length === 1 ? "the large file" : `${missing.length} large files`;
  return `${why} ${files} of ${of}: ${named}${more}`;
}

/**
 * Ask for the Git LFS objects of `commit` that the clone's store does not hold (ADR-0053,
 * ADR-0075): `<git-lfs> fetch origin <commit>`, through `proxy` to the cache, within `budgetMs`.
 * Undefined when each is held after it; else the refusal, which names the files. With no time left
 * (`budgetMs` of zero or less) no ask goes.
 */
export async function askLfs(opts: {
  git: NetGit;
  lfs: NetLfs;
  commit: string;
  store: string;
  size: (path: string) => Promise<number | undefined>;
  budgetMs?: number;
}): Promise<string | undefined> {
  const files = await lfsFilesOf(opts.git, opts.commit);
  if (files.length === 0) return undefined;
  const before = await notStored(files, opts.store, opts.size);
  if (before.length === 0) return undefined;
  if (opts.budgetMs !== undefined && opts.budgetMs <= 0) {
    return describeLfs(before, opts.commit, "the Effect's timeout left no time to ask the cache for");
  }
  const r = await opts.lfs(["fetch", "origin", opts.commit], {
    ...(opts.budgetMs !== undefined ? { timeoutMs: Math.floor(opts.budgetMs) } : {}),
  });
  const after = await notStored(before, opts.store, opts.size);
  if (after.length === 0) return undefined;
  const why = r.code === 0 ? "git-lfs got no object" : lastLine(r) || `git-lfs fetch ended ${r.code}`;
  return describeLfs(after, opts.commit, `the cache cannot get (${why.replace(/[\x00-\x1f\x7f]/g, " ")})`);
}
