// The attach (ADR-0063): the post-Ready step that puts a Workspace's Repos into `/work`
// (ADR-0004, ADR-0051). The Harness of a Custodian runs it on `POST /attach`, and each of its steps
// runs in the Sandbox, through the guest agent. Each Repo is cloned over the Sandbox's network from
// its own https url, which `proxy` sends to the Instance's cache. Its steps are in the TSDoc of
// `attach` below.
//
// Every step is guarded or naturally idempotent, so a second attach (a restarted Orchestrator,
// ADR-0012) finds everything present and answers the same paths. Each of its processes gets the
// `umask 002` that the guest agent sets for each program that it starts (ADR-0037).
// Each step runs its program directly, so a hostile ref or url is an argument, never syntax (the
// one shell, which writes a hook, gets the path and the text as arguments), and a failure names its
// slot, its step, and git's own stderr. Each step runs with the domain's env (`children.ts`): a
// second attach runs git in a clone whose `.git/config` an Agent can write, and a filter or a hook
// there runs in git's process. The slot's folder is made in the Sandbox too: the Harness process
// makes nothing under `/work`.

import { logLine } from "@jr2/agent-protocol/log-line";
import { runIn, type ChildPolicy, type RunResult } from "../guest/children.ts";
import {
  askLfs,
  CLONE_FILTER,
  GUEST_GIT_LFS,
  httpsUrlOf,
  LFS_HOOKS as GUEST_LFS_HOOKS,
  lfsFilter,
  lfsHookText,
  lfsUrlOf,
  findImageGit,
  type ImageGit,
  type NetGit,
  type NetLfs,
} from "./repo-network.ts";
import { FileOpError } from "../guest/spawner.ts";
import { repoOf, staleOf, staleWarning, type FetchesReader, type RepoFetches } from "../provider/proxy-reach.ts";
import type { AttachRequest, AttachResponse, AttachSlot } from "@jr2/agent-protocol/wire";

/**
 * Where the attach works (ADR-0051, ADR-0053): the Sandbox's `/work`. The attach runs the image's
 * git, and jr2's static git-lfs by its absolute path (`gitLfs`, default `GUEST_GIT_LFS`, ADR-0037).
 * `cloneUrl` and `gitLfs` are seams of the tests (a url that needs no `proxy`, a git-lfs of the
 * host); the default url is the Repo's own https url (`httpsUrlOf`).
 */
export type AttachPaths = {
  workRoot: string;
  cloneUrl?: (s: AttachSlot) => string;
  gitLfs?: string;
  /** `proxy`'s record of what the Instance's cache said of each fetch (ADR-0053), read before and
   * after a clone: its word on the clone's asks is the attach's freshness. Absent: no word is read,
   * and no slot is called stale. */
  fetches?: FetchesReader;
};

/** The Custodian's paths: the Sandbox's `/work`. */
export const CUSTODIAN_ATTACH_PATHS: AttachPaths = { workRoot: "/work" };

/** The copy of the trust bundle in `/work`, which each clone's config names (ADR-0005, ADR-0059):
 * so each seat's git trusts the Sandbox's CA for `origin`, with no env of jr2's. */
export const WORK_BUNDLE = ".jr2/bundle.crt";

/** A step of the attach failed. `slot` names the Repo Slot it failed for, when it was one. */
export class AttachFault extends Error {
  readonly slot: string | undefined;
  constructor(message: string, slot?: string) {
    super(message);
    this.name = "AttachFault";
    this.slot = slot;
  }
}

/**
 * The attach, bound to its paths. Calls are serialized: two attaches racing on one clone would
 * each see it absent and the second `git clone` would fail on the first's directory. `children` is
 * how each step starts (ADR-0076); `env` is a seam for the tests (a sealed git config) over the
 * domain's env.
 */
export function attacher(opts: {
  children: ChildPolicy;
  paths?: AttachPaths;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
}) {
  const paths = opts.paths ?? CUSTODIAN_ATTACH_PATHS;
  const children = opts.children;
  const env = { ...children.env, ...opts.env };
  const log = opts.log ?? ((line: string) => console.error(line));
  let queue: Promise<unknown> = Promise.resolve();
  return (req: AttachRequest): Promise<AttachResponse> => {
    const run = queue.then(() => attach(req, paths, children, env, log));
    queue = run.catch(() => {});
    return run;
  };
}

/**
 * The attach (ADR-0051, ADR-0053), per Repo Slot in declaration order:
 *
 *   1. `mkdir <work>/<slot>`, and the default ACL of ADR-0005 on it before the clone fills it, which
 *      the guest agent sets itself (`stampAcl`).
 *   2. `git clone --no-checkout --filter=blob:limit=1m -- <the Repo's https url> <slot>/default`:
 *      the request goes through the Sandbox's resolver and the Fence to `proxy`, which sends it to
 *      the Instance's cache. The url is the Repo's own, so `git remote -v` shows it, and a push
 *      from a seat gets `proxy`'s 403 with the reason (ADR-0005).
 *   3. The clone's config: the copy of the trust bundle in `/work` (`http.sslCAInfo`), `gc.auto=0`
 *      and `maintenance.auto=false` (ADR-0004), git-lfs's filter by its absolute path and `lfs.url`
 *      at `origin`'s own LFS endpoint, and git-lfs's four hooks, each by that path, where the clone
 *      has none (ADR-0053). No `git lfs install`.
 *   4. The base's large files by `<git-lfs> fetch origin <commit>` (`askLfs`), then `default/` on
 *      the base, one time (`placeDefault`).
 *
 * Freshness (ADR-0051, ADR-0053): the attach reads `proxy`'s count of the Repo's asks before its
 * clone and the cache's word after it, as a cut reads them for its fetch. A clone that the cache
 * served with no remote fetch that passed (`stale`), or of which the cache gave no word, goes on,
 * on the objects that the cache holds, and its slot is in the answer's `stale` with ADR-0053's
 * warning. An attach that finds the clone made does no fetch, and says nothing of freshness.
 *
 * A clone that a kill left before `default/` was placed or checked out holds no work, so it goes,
 * and the attach clones again. Each step runs in the Sandbox, through the guest agent.
 */
async function attach(
  req: AttachRequest,
  paths: AttachPaths,
  children: ChildPolicy,
  domainEnv: NodeJS.ProcessEnv,
  log: (line: string) => void,
): Promise<AttachResponse> {
  if (req.slots.length === 0) {
    throw new AttachFault(
      "the attach names no Repo Slot — nothing to attach (a Workspace with no Repo Slot skips the attach, ADR-0051)",
    );
  }
  // The image's git by its absolute path, and a PATH that jr2 fixes, for each step of the attach
  // and for git-lfs's own git calls (ADR-0037, ADR-0053): no folder that an Agent can write.
  let image: ImageGit;
  try {
    image = await findImageGit(async (argv, probeEnv) => {
      const r = await runIn(children, argv, { cwd: "/", env: probeEnv, maxBuffer: 4096 });
      return { code: r.code, out: r.stdout };
    });
  } catch (err) {
    throw new AttachFault(`the attach failed: ${(err as Error).message}`);
  }
  const net: Env = {
    children,
    env: { ...domainEnv, PATH: image.path, GIT_TERMINAL_PROMPT: "0" },
    git: image.git,
  };
  const bundle = await workBundle(paths.workRoot, net, log);
  const gitLfs = paths.gitLfs ?? GUEST_GIT_LFS;
  const repos: Record<string, string> = {};
  const bases: Record<string, string> = {};
  const stale: Record<string, string> = {};
  let acl = true;
  for (const s of req.slots) {
    let url: string;
    try {
      url = paths.cloneUrl ? paths.cloneUrl(s) : httpsUrlOf(s.url);
    } catch (err) {
      throw new AttachFault(
        `the attach of slot "${s.slot}" failed: the Repo's url ${JSON.stringify(s.url.slice(0, 200))} has no https form that the cache takes: ${(err as Error).message}`,
        s.slot,
      );
    }
    const slotDir = `${paths.workRoot}/${s.slot}`;
    const dflt = `${slotDir}/default`;
    repos[s.slot] = slotDir;
    await run("make the slot's folder", s.slot, "mkdir", ["-p", "--", slotDir], net);
    if (acl) acl = await stampAcl(paths.workRoot, s.slot, net, log);
    if ((await exists(net, `${dflt}/.git`)) && !(await placedOrCheckedOut(dflt, net))) {
      // No checkout yet, so no person or Agent worked here: a kill cut the first attach short.
      await run("remove a clone that a kill cut short", s.slot, "rm", ["-rf", "--", dflt], net);
    }
    if (!(await exists(net, `${dflt}/.git`))) {
      const word = paths.fetches ? await freshnessOf(paths.fetches, s.slot, url) : undefined;
      await runGit(
        "git clone",
        s.slot,
        [
          "clone",
          "--no-checkout",
          ...(s.clone === "full" ? [] : [CLONE_FILTER]),
          ...(bundle !== undefined ? ["--config", `http.sslCAInfo=${bundle}`] : []),
          "--",
          url,
          dflt,
        ],
        net,
        "none",
      );
      const warned = await word?.();
      if (warned !== undefined) {
        stale[s.slot] = warned;
        log(
          logLine("harness", [
            ["action", "attach-warn"],
            ["slot", s.slot],
            ["msg", warned],
          ]),
        );
      }
    }
    await removeStaleConfigLock(dflt, s.slot, net);
    if (!(await holds(dflt, "remote.origin.url", url, net))) {
      await runGit("set origin's url", s.slot, ["-C", dflt, "remote", "set-url", "origin", "--", url], net);
    }
    if (bundle !== undefined) await setKey(dflt, s.slot, "trust the Sandbox's CA", "http.sslCAInfo", bundle, net);
    await setKey(dflt, s.slot, "turn off gc", "gc.auto", "0", net);
    await setKey(dflt, s.slot, "turn off maintenance", "maintenance.auto", "false", net);
    for (const [key, value] of [...lfsFilter(gitLfs), ["lfs.url", lfsUrlOf(url)] as const]) {
      await setKey(dflt, s.slot, `set ${key}`, key, value, net);
    }
    await writeLfsHooks(dflt, s.slot, gitLfs, net);
    bases[s.slot] = await placeDefault(
      dflt,
      s,
      (base, commit) => askNetworkLfs(dflt, s, base, commit, gitLfs, net),
      net,
    );
  }
  return { repos, bases, ...(Object.keys(stale).length > 0 ? { stale } : {}) };
}

/**
 * The cache's word on one clone (ADR-0053): `proxy`'s count of the Repo's asks is read now, before
 * the clone, and the answer reads the results after it, by ADR-0053's rule (`staleOf`): undefined
 * when each ask of the clone was `fresh`, else the warning. A record that cannot be read is stale
 * too: nothing confirmed what the clone holds. The Repo is found by the identity of `url`, else by
 * the slot.
 */
async function freshnessOf(
  fetches: FetchesReader,
  slot: string,
  url: string,
): Promise<() => Promise<string | undefined>> {
  let identity: string | undefined;
  try {
    identity = httpsUrlOf(url)
      .replace(/^https:\/\//, "")
      .replace(/\.git$/, "");
  } catch {
    identity = undefined;
  }
  const entry = async (): Promise<RepoFetches | undefined | string> => {
    try {
      return repoOf(await fetches(), slot, identity);
    } catch (err) {
      return `the record of the fetches cannot be read at proxy: ${(err as Error).message.slice(0, 200)}`;
    }
  };
  const before = await entry();
  return async () => {
    if (typeof before === "string") return staleWarning(`no count of asks before the clone: ${before}`);
    const after = await entry();
    if (typeof after === "string") return staleWarning(after);
    return staleOf(before?.count ?? 0, after);
  };
}

/** git in `cwd`, in the domain, as a {@link NetGit}. A run that its time bound ends says so. */
function netGit(env: Env, cwd: string): NetGit {
  return async (args, opts = {}) => {
    const started = Date.now();
    const r = await runIn(env.children, [env.git, ...(cwd === "/" ? [] : ["-C", cwd]), ...args], {
      cwd: "/",
      env: env.env,
      // latin1 keeps each byte: `cat-file --batch` is read by its byte counts.
      encoding: "latin1",
      maxBuffer: 64 * 1024 * 1024,
      ...(opts.stdin !== undefined ? { input: opts.stdin } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: Math.max(1, opts.timeoutMs) } : {}),
    });
    const late = opts.timeoutMs !== undefined && r.code === null && Date.now() - started >= opts.timeoutMs;
    const said = Buffer.from(r.stderr, "latin1").toString("utf8").trim();
    const err = late ? `${said}\n${args.slice(0, 2).join(" ")} did not end in time`.trim() : said;
    return { code: r.code ?? 1, out: Buffer.from(r.stdout, "latin1"), err };
  };
}

/** git-lfs by its absolute path `gitLfs`, in the clone `cwd`, in the domain, as a {@link NetLfs}. */
function netLfs(env: Env, gitLfs: string, cwd: string): NetLfs {
  return async (args, opts = {}) => {
    const r = await runIn(env.children, [gitLfs, ...args], {
      cwd,
      env: env.env,
      maxBuffer: 8 * 1024 * 1024,
      ...(opts.timeoutMs !== undefined ? { timeoutMs: Math.max(1, opts.timeoutMs) } : {}),
    });
    return { code: r.code ?? 1, out: Buffer.from(r.stdout), err: r.stderr.trim() || (r.error?.message ?? "") };
  };
}

/** Ask for the large files of the base's commit before the checkout (ADR-0053). */
async function askNetworkLfs(
  dflt: string,
  s: AttachSlot,
  base: string,
  commit: string,
  gitLfs: string,
  env: Env,
): Promise<void> {
  const git = netGit(env, dflt);
  const sha = await git(["rev-parse", "--verify", "-q", `${commit}^{commit}`]);
  if (sha.code !== 0) return;
  const step = "get the base's large files";
  let refusal: string | undefined;
  try {
    refusal = await askLfs({
      git,
      lfs: netLfs(env, gitLfs, dflt),
      commit: sha.out.toString("utf8").trim(),
      store: `${dflt}/.git/lfs`,
      size: async (path) => {
        const st = await env.children.spawner.stat(path).catch(() => undefined);
        return st?.kind === "file" ? st.size : undefined;
      },
    });
  } catch (err) {
    refusal = (err as Error).message;
  }
  if (refusal !== undefined) {
    throw new AttachFault(`the attach of slot "${s.slot}" failed at ${step} of ${base}: ${refusal}`, s.slot);
  }
}

/**
 * Copy the Sandbox's trust bundle (the file that its `GIT_SSL_CAINFO`, else its `SSL_CERT_FILE`,
 * names) into `/work`, and give the path that a clone's config names; undefined when the Sandbox's
 * env names no bundle (ADR-0005, ADR-0059). The copy is a file of `/work`, so each seat reads it.
 * Workspace code can change it, and then breaks only its own trust.
 */
async function workBundle(workRoot: string, env: Env, log: (line: string) => void): Promise<string | undefined> {
  const from = env.env.GIT_SSL_CAINFO || env.env.SSL_CERT_FILE;
  if (from === undefined || !from.startsWith("/")) return undefined;
  const spawner = env.children.spawner;
  let pem: Buffer;
  try {
    pem = await spawner.read(from, { max: 8 << 20 });
  } catch (err) {
    log(
      logLine("harness", [
        ["action", "attach-warn"],
        ["path", from],
        ["error", (err as Error).message],
        ["msg", "the Sandbox's trust bundle cannot be read: no copy in /work"],
      ]),
    );
    return undefined;
  }
  const [dir, name] = WORK_BUNDLE.split("/") as [string, string];
  await spawner.mkdir(workRoot, dir);
  await spawner.remove(workRoot, `${WORK_BUNDLE}.tmp`).catch(() => {});
  await spawner.writeFile(workRoot, `${WORK_BUNDLE}.tmp`, pem, { mode: 0o644 });
  await spawner.rename(workRoot, `${WORK_BUNDLE}.tmp`, WORK_BUNDLE);
  return `${workRoot}/${dir}/${name}`;
}

/**
 * The default ACL of ADR-0005 on a slot's folder, before the clone fills it. The guest agent sets it
 * itself (`default-acl`), with no program of the image. A file system with no POSIX ACL gets a
 * warning, and sharing falls back to the umask (ADR-0005). False when no later slot needs a try.
 */
async function stampAcl(workRoot: string, slot: string, env: Env, log: (line: string) => void): Promise<boolean> {
  try {
    await env.children.spawner.defaultAcl(workRoot, slot);
    return true;
  } catch (err) {
    const unsupported = err instanceof FileOpError && err.code === "ENOTSUP";
    log(
      unsupported
        ? logLine("harness", [
            ["action", "attach-warn"],
            ["path", workRoot],
            [
              "msg",
              "the file system of /work takes no POSIX ACL: no default ACL on the Repo Slots' folders; sharing falls back to the umask (ADR-0005)",
            ],
          ])
        : logLine("harness", [
            ["action", "attach-warn"],
            ["path", `${workRoot}/${slot}`],
            ["error", (err as Error).message],
            ["msg", "no default ACL on the slot's folder; sharing falls back to the umask (ADR-0005)"],
          ]),
    );
    return !unsupported;
  }
}

/**
 * git-lfs's four hooks, each calling git-lfs by its absolute path `gitLfs`, only where the clone has
 * no such hook (ADR-0053): a hook that a user wrote stays.
 */
async function writeLfsHooks(dflt: string, slot: string, gitLfs: string, env: Env): Promise<void> {
  const hooks = `${dflt}/.git/hooks`;
  await run("make the hooks folder", slot, "mkdir", ["-p", "--", hooks], env);
  for (const hook of GUEST_LFS_HOOKS) {
    await run(
      `write the ${hook} hook`,
      slot,
      "sh",
      ["-c", WRITE_IF_ABSENT, "sh", `${hooks}/${hook}`, lfsHookText(hook, gitLfs)],
      env,
    );
  }
}

/** `$1` gets the text `$2`, only when `$1` is not there (a link that names nothing counts as there).
 * The text goes to a temp name and then moves, so a kill leaves no half hook. */
const WRITE_IF_ABSENT = `[ -e "$1" ] || [ -L "$1" ] || { printf '%s' "$2" > "$1.jr2-tmp" && chmod 755 "$1.jr2-tmp" && mv -f "$1.jr2-tmp" "$1"; }`;

/** The clone's config holds `value` as the one value of `key`. */
async function holds(dflt: string, key: string, value: string, env: Env): Promise<boolean> {
  const r = await exec("git", ["-C", dflt, "config", "--local", "--null", "--get-all", key], env);
  return r.code === 0 && r.stdout === `${value}\0`;
}

/**
 * Give `key` the one value `value`, when the clone does not hold it already. `--replace-all`: an Agent
 * can add a second value (`git config --add`), and a plain set then fails.
 */
async function setKey(dflt: string, slot: string, step: string, key: string, value: string, env: Env): Promise<void> {
  if (await holds(dflt, key, value, env)) return;
  await runGit(step, slot, ["-C", dflt, "config", "--replace-all", key, value], env);
}

/** A `config.lock` older than this is a kill's: git holds the lock for the time of one write. */
const STALE_LOCK_MS = 60_000;

/**
 * Remove a `config.lock` that a kill left in an earlier attach's write, so that no later write (the
 * attach's or an Agent's) fails on it. A lock that a live git holds is younger than `STALE_LOCK_MS`.
 */
async function removeStaleConfigLock(dflt: string, slot: string, env: Env): Promise<void> {
  const lock = `${dflt}/.git/config.lock`;
  const st = await env.children.spawner.stat(lock).catch(() => undefined);
  if (st === undefined || st.kind !== "file" || Date.now() - st.mtimeMs < STALE_LOCK_MS) return;
  await run("remove the config lock that a kill left", slot, "rm", ["-f", "--", lock], env);
}

/**
 * Put `default/` on the Binding's base, one time. The answer is the base that each cut sends (a
 * branch name, a tag or a commit), held in the clone's config, because an Agent can move HEAD.
 *
 * No `ref`, or a `ref` that IS the default branch: the clone's own attached branch, and nothing else.
 * Another branch: that branch, attached and tracked. A tag or a commit: detached there. In the last
 * two, the local default branch goes: it holds no work, nothing holds it, and it would freeze at the
 * clone, so a cut of it finds `origin/<default>` and tracks it.
 *
 * The clone has no checkout yet. The base's large files come first, then a forced checkout, so a kill
 * at any step before the checkout leaves a clone that the next attach removes and clones again. A
 * kill after the checkout leaves an index, and the next attach only records the base. No hook runs
 * in this checkout: git-lfs's hooks are for the people and Agents that work in the clone.
 */
async function placeDefault(
  dflt: string,
  s: AttachSlot,
  ask: (base: string, commit: string) => Promise<void>,
  env: Env,
): Promise<string> {
  const placed = await placedBase(dflt, env);
  if (placed !== undefined) return placed;
  const git = (step: string, args: string[]) => runGit(step, s.slot, ["-C", dflt, ...args], env);
  const checkout = (args: string[]) =>
    runGit(
      "check out the base",
      s.slot,
      ["-C", dflt, "-c", "core.hooksPath=/dev/null", "checkout", ...args],
      env,
      "none",
    );
  const head = await exec("git", ["-C", dflt, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"], env);
  const dfltBranch = head.stdout.trim().replace(/^origin\//, "");
  const base = s.ref ?? dfltBranch;
  const tracked =
    base !== dfltBranch &&
    (await exec("git", ["-C", dflt, "rev-parse", "--verify", "-q", `refs/remotes/origin/${base}`], env)).code === 0;
  const commit = base === dfltBranch ? "HEAD" : tracked ? `refs/remotes/origin/${base}` : await baseOf(dflt, base, env);
  // An empty Repo: no base commit, so nothing to check out (as before the LFS ask).
  const empty =
    base === dfltBranch &&
    (await exec("git", ["-C", dflt, "rev-parse", "--verify", "-q", "HEAD^{commit}"], env)).code !== 0;
  if (empty) {
    await git("record the base", ["config", "--local", "jr2.base", base]);
    return base;
  }
  if (await exists(env, `${dflt}/.git/index`)) {
    // The checkout ran (git writes the index last), and `jr2.base` is not there: a kill after the
    // checkout, or someone removed the key. People and Agents can work here, so nothing is forced. The
    // frozen default branch goes only when it holds no work of its own (`-d`, not `-D`).
    if (base !== dfltBranch && dfltBranch !== "") {
      await exec("git", ["-C", dflt, "branch", "-d", "--", dfltBranch], env);
    }
    await git("record the base", ["config", "--local", "jr2.base", base]);
    return base;
  }
  await ask(base, commit);
  if (base === dfltBranch) await checkout(["-f"]);
  else if (tracked) await checkout(["-f", "-B", base, "--track", `origin/${base}`]);
  else await checkout(["-f", "--detach", commit]);
  if (base !== dfltBranch && dfltBranch !== "") {
    const frozen = await exec("git", ["-C", dflt, "rev-parse", "--verify", "-q", `refs/heads/${dfltBranch}`], env);
    if (frozen.code === 0) await git("drop the frozen default branch", ["branch", "-D", "--", dfltBranch]);
  }
  await git("record the base", ["config", "--local", "jr2.base", base]);
  return base;
}

/**
 * The base that `default/` was placed on, or undefined when it was not placed yet. A key that is
 * there is a placement, also with the value "": an empty Repo's base, which has no commit yet.
 */
async function placedBase(dflt: string, env: Env): Promise<string | undefined> {
  const placed = await exec("git", ["-C", dflt, "config", "--local", "jr2.base"], env);
  return placed.code === 0 ? placed.stdout.trim() : undefined;
}

/**
 * `default/` was placed, or its checkout ran. Only a clone with neither is one that a kill left in
 * the first attach, before any person or Agent worked in it, and only that clone is mended. The
 * marker is in config that an Agent can write, so the index is a second sign: a clone with no
 * checkout has no index.
 */
async function placedOrCheckedOut(dflt: string, env: Env): Promise<boolean> {
  return (await placedBase(dflt, env)) !== undefined || (await exists(env, `${dflt}/.git/index`));
}

/**
 * Why a body is not an `AttachRequest`, or undefined when it is. The slot becomes a folder name
 * under `/work`, so it may not be a path out of it, and it cannot start with `.`, so that it cannot
 * reach `/work/.jr2/`.
 */
export function attachFault(body: unknown): string | undefined {
  const b = body as Partial<AttachRequest> | undefined;
  if (b === null || typeof b !== "object") return "the attach body must be an AttachRequest { slots } (ADR-0063)";
  if (!Array.isArray(b.slots) || b.slots.length === 0) {
    return "the attach names no Repo Slot — nothing to attach (a Workspace with no Repo Slot skips the attach, ADR-0051)";
  }
  const seen = new Set<string>();
  for (const s of b.slots as Array<Partial<Record<keyof AttachSlot, unknown>>>) {
    if (s === null || typeof s !== "object") return "each attach slot must be { slot, url, ref? }";
    if (!isName(s.slot)) return `attach slot ${JSON.stringify(s.slot)}: the slot must be a plain directory name`;
    if (s.slot.startsWith(".")) {
      return `attach slot "${s.slot}": a Repo Slot name cannot start with ".", because /work/.jr2/ is reserved for jr2 (ADR-0075)`;
    }
    if (seen.has(s.slot)) return `attach slot "${s.slot}" is named twice`;
    seen.add(s.slot);
    if (typeof s.url !== "string" || s.url === "") return `attach slot "${s.slot}" has no url`;
    if (s.ref !== undefined && (typeof s.ref !== "string" || s.ref === "")) {
      return `attach slot "${s.slot}": ref must be a non-empty string`;
    }
    if (s.clone !== undefined && s.clone !== "full") return `attach slot "${s.slot}": clone is "full" or absent`;
  }
  return undefined;
}

function isName(v: unknown): v is string {
  return typeof v === "string" && v !== "" && v !== "." && v !== ".." && !v.includes("/");
}

/**
 * The commit-ish a Binding's `ref` names inside the clone: the remote-tracking branch
 * `refs/remotes/origin/<ref>` when the clone has one, else `<ref>` as written (a tag, a sha). A
 * fresh clone holds ONE local branch, so git's "worktree add" DWIM on a bare branch name would
 * create the BASE branch and discard `-b` — the Agent would commit on the base it was meant to
 * branch FROM. Naming the remote-tracking ref outright leaves nothing to guess.
 */
async function baseOf(dflt: string, ref: string, env: Env): Promise<string> {
  const remote = `refs/remotes/origin/${ref}`;
  const r = await exec("git", ["-C", dflt, "rev-parse", "--verify", "-q", remote], env);
  return r.code === 0 ? remote : ref;
}

/** A path is present — the old script's `[ -d … ] ||` guards. Asked in the domain, as git sees it. */
async function exists(env: Env, path: string): Promise<boolean> {
  return env.children.spawner.stat(path).then(
    () => true,
    () => false,
  );
}

async function runGit(step: string, slot: string | undefined, args: string[], env: Env, timeoutMs?: number | "none") {
  return run(step, slot, "git", args, env, timeoutMs);
}

async function run(
  step: string,
  slot: string | undefined,
  file: string,
  args: string[],
  env: Env,
  timeoutMs?: number | "none",
) {
  const r = await exec(file, args, env, timeoutMs);
  if (r.code === 0) return;
  const said = r.stderr.trim() || r.stdout.trim() || r.error?.message || `exited ${r.code}`;
  const where = slot === undefined ? "the attach" : `the attach of slot "${slot}"`;
  throw new AttachFault(`${where} failed at ${step}: ${said}`, slot);
}

type ExecResult = RunResult;

/** How a step starts: the domain, and the env the step runs with. `git`: the image's git by its
 * absolute path (`findImageGit`), which a step that names `git` runs. */
type Env = { children: ChildPolicy; env: NodeJS.ProcessEnv; git: string };

/**
 * The longest that one step of the attach runs, unless it is the clone or the checkout. Each such
 * step reads or writes a few lines of a clone's config, or of one folder, in milliseconds. From the
 * second attach on, they run git in a clone whose `.git/config` the Agent's uid writes, and one line
 * there (an `include` of a FIFO) holds git with no end: then the attach, which runs one at a time,
 * would never end, and no later attach of the Workspace would run. The clone and the checkout take
 * the time that the Repo's size takes, so they have no such bound.
 */
export const ATTACH_STEP_MS = 30_000;

function exec(
  file: string,
  args: string[],
  env: Env,
  timeoutMs: number | "none" = ATTACH_STEP_MS,
): Promise<ExecResult> {
  // From `/`: each step names its paths, and the Harness's own folder is no repository of the step's.
  const program = file === "git" ? env.git : file;
  return runIn(env.children, [program, ...args], {
    cwd: "/",
    env: env.env,
    maxBuffer: 8 * 1024 * 1024,
    ...(timeoutMs === "none" ? {} : { timeoutMs }),
  }).then((r) => {
    // A step that its deadline ended fails the attach, with the step's command: no check reads
    // its exit as an answer.
    if (timeoutMs !== "none" && r.code === null && (r.error as { killed?: boolean } | undefined)?.killed === true) {
      const command = [file, ...args].join(" ").slice(0, 300);
      throw new AttachFault(
        `the attach failed: \`${command}\` did not end in ${timeoutMs / 1000} s, so jr2 stopped it`,
      );
    }
    return r;
  });
}
