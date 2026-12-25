// A Repo's identity and its cache key (ADR-0051). The url IS the identity — the string a Machine
// writes on its Repo Slot. Two spellings of one repository — `https://`, `git@…:`, `ssh://`, with or without
// `.git`, a trailing `/`, a default port, an upper-case host — resolve to ONE identity (host plus
// path, scheme and user dropped) and therefore one Repo in the Instance's Repo cache. The key is the
// identity made into a DNS-1123 label: the name of the Repo's folder in the cache, which the cache
// derives from the url itself (packages/operator/internal/instancecache/identity.go is a port of this file).
//
// Pure, no I/O. Shared by the Orchestrator (the Machine walk's bound urls, the check that two urls
// name one Repo, and the git credential that a url matches), the CLI (which groups the walk's
// bound ssh urls by the credential Secret each identity matches, for the ADR-0047 prompt — it
// judges nothing — and finds a Repo in what the cache reports), and the e2e steps (the Repo they
// find in the cache's report) — every side derives the same identity and key from the same
// string, and nothing ever writes one down.

import { createHash } from "node:crypto";
import { isAddressLike } from "./egress.ts";

export type RepoIdentity = {
  /** `host/path` for a remote (host lower-cased, a non-default port kept as `host:port`), or the
   * absolute path for a local repository. Path case is KEPT: hosts are case-insensitive, paths on
   * most forges are not. */
  identity: string;
  /** The url's host for a remote: lower-cased, with no port and no IPv6 brackets. Absent for a
   * local repository. */
  host?: string;
  /** `<slug>-<sha256(identity)[:32]>` — a DNS-1123 label of at most 49 characters: a slug of at
   * most 16 characters and 128 bits of the hash, so no one finds two identities with one key. */
  key: string;
  scheme: "https" | "http" | "ssh" | "git" | "local";
};

/** The schemes git clones from, as spelled → as named; `git+ssh` is ssh. */
const SCHEME: Record<string, RepoIdentity["scheme"]> = {
  https: "https",
  http: "http",
  ssh: "ssh",
  "git+ssh": "ssh",
  git: "git",
};

/** Default ports, dropped from the identity — `ssh://host:22/x` and `ssh://host/x` are one Repo. */
const DEFAULT_PORT: Record<string, string> = { ssh: "22", https: "443", http: "80", git: "9418" };

/** `git@host:org/repo.git` — the scp-style ssh spelling: an optional user, a host, a colon, a
 * path that is NOT `//` (that would be a scheme). */
const SCP_STYLE = /^(?:[^@/:]+@)?([^:/@]+):(?!\/\/)(.+)$/;

/** Resolve a url to its identity and cache key. Throws on an empty, relative, or unparseable url,
 * a scheme git cannot clone from, or a url that begins with `-` — the caller's spelling is the
 * error's subject. */
export function repoIdentity(url: string): RepoIdentity {
  const raw = url.trim();
  if (raw === "") throw new Error("repo url is empty");
  // No repository is spelled with a leading `-`, and git reads such an argv element as an OPTION
  // (`--upload-pack=<command>` runs a shell). A per-run url is run input, so the identity — the
  // one thing the credentials fence inspects — refuses the shape; the cache agent's `--` is the
  // second lock.
  if (raw.startsWith("-")) throw new Error(`repo url begins with "-", which git reads as an option: "${raw}"`);
  const resolved = resolveRemote(raw) ?? resolveLocal(raw);
  return { ...resolved, key: keyOf(resolved.identity) };
}

/** A host of a Repo as `proxy` and the Harness's attach read it: labels of letters, digits and `-`. */
const REPO_HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

/**
 * Why `proxy` refuses `host` (from {@link RepoIdentity.host}) as the host of a Repo, or undefined. It is the rule of
 * `parseRepo` in `packages/custodian/internal/proxy/repos.go`, which `proxy` applies at its load: a name of labels of
 * letters, digits and `-`, at most 253 characters in all, that is not an address in any spelling (`isAddressLike`,
 * ADR-0084). The host of a Repo is an Intercepted host of each Sandbox that has the Repo (ADR-0053): the Sandbox's
 * resolver answers its name, and the Sandbox's CA names no address. `httpsUrlOf` in
 * `packages/harness/src/repo/repo-network.ts` applies the same rule to a url that a run gives.
 */
export function repoHostFault(host: string): "address" | "name" | undefined {
  if (isAddressLike(host)) return "address";
  if (host.length > 253 || !REPO_HOST.test(host)) return "name";
  return undefined;
}

/** The cache key alone — `repoIdentity(url).key`. */
export function repoKey(url: string): string {
  return repoIdentity(url).key;
}

function resolveRemote(raw: string): Omit<RepoIdentity, "key"> | undefined {
  if (!raw.includes("://")) {
    const scp = SCP_STYLE.exec(raw);
    if (!scp) return undefined;
    const [, host, path] = scp as unknown as [string, string, string];
    return { scheme: "ssh", host: host.toLowerCase(), identity: remoteIdentity(host.toLowerCase(), path) };
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`repo url is not parseable: "${raw}"`);
  }
  const spelled = parsed.protocol.slice(0, -1);
  if (spelled === "file") return undefined;
  const scheme = SCHEME[spelled];
  if (scheme === undefined)
    throw new Error(
      `repo url "${raw}" has an unsupported scheme "${spelled}" — use https, http, ssh, git, or a local path`,
    );
  if (parsed.hostname === "") throw new Error(`repo url "${raw}" has no host`);
  const host = parsed.hostname.toLowerCase();
  const port = parsed.port !== "" && parsed.port !== DEFAULT_PORT[scheme] ? `:${parsed.port}` : "";
  return { scheme, host: host.replace(/^\[(.*)\]$/, "$1"), identity: remoteIdentity(host + port, parsed.pathname) };
}

function resolveLocal(raw: string): Omit<RepoIdentity, "key"> {
  const path = raw.startsWith("file://") ? new URL(raw).pathname : raw;
  if (!path.startsWith("/")) throw new Error(`repo url must be absolute or remote: "${raw}"`);
  const identity = "/" + normalizePath(path);
  return { scheme: "local", identity };
}

function remoteIdentity(host: string, path: string): string {
  const normalized = normalizePath(path);
  if (normalized === "") throw new Error(`repo url has no path: "${host}" alone names no repository`);
  return `${host}/${normalized}`;
}

/** Leading `/` off, `//` collapsed, `.` and `..` segments resolved (as `new URL()` resolves them,
 * so the hand-parsed scp form lands where the URL forms do), trailing `/` off, ONE trailing
 * `.git` off; case kept. The `.git` comes off the LAST SEGMENT — as a suffix (`repo.git`) or as the
 * whole segment (`repo/.git`, the git dir git itself clones from) — so no `/` survives it. */
function normalizePath(path: string): string {
  const segments: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") segments.pop();
    else segments.push(segment);
  }
  const last = segments.pop();
  if (last !== undefined && last !== ".git") segments.push(last.replace(/\.git$/, ""));
  return segments.join("/");
}

function keyOf(identity: string): string {
  const last =
    identity
      .split("/")
      .filter((s) => s !== "")
      .pop() ?? "";
  const slug =
    last
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 16)
      .replace(/-+$/, "") || "repo";
  // 128 bits (ADR-0051): the key names the Repo's folder in the Instance's Repo cache, and a
  // per-run url is the Agent's text. With 32 bits a search finds a url of another repository with
  // the same key in seconds, and two identities with one key share one folder.
  return `${slug}-${createHash("sha256").update(identity).digest("hex").slice(0, 32)}`;
}
