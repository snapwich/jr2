// An Agent's project context, read by the Harness ITSELF through the guest agent (ADR-0062,
// ADR-0076, ADR-0084). With a guest agent, no program of jr2's but the guest agent is in the
// Sandbox, so no child there runs pi's loader (`project-context-main.ts` is the confined child's
// path). The Harness does pi's walk here, as data: for each folder from the working directory up to
// the bound it asks the guest agent for the names that pi's loaders read there, and asks git, in the
// Sandbox, about each file that it finds. It runs nothing from what it reads: the text only goes in
// jr2's copy of pi's frame (`projectContextText`).
//
// What it reads is the Sandbox's data. Each read has a bound: at most `maxBytes` (256 KiB) in all,
// counted over every byte read (the context files, the skill files, pi's ignore files, the `.git`
// files, and each blob that git prints); a whole time (`timeoutMs`); and bounds on the folders and
// the names that the skills walk visits. A load that passes a bound is a fault: no project context,
// and one line in the Harness's log (`projectContexts`). Nothing that a file holds can throw out of
// this module or make it hold more than its bounds.
//
// The same files in the same order as pi's `loadProjectContextFiles` and `loadSkills` at the pin,
// and the same rules of git as `project-context-main.ts` (ADR-0062). Where this differs:
// - The walk asks for no folder above the bound (ADR-0062: "asks for no folder above the bound");
//   pi's walk reads them, and the confined path drops their files after.
// - The image user's folder (`~/.pi/agent` in the Sandbox's HOME) is read with no link at any part:
//   each read there is a safe read beneath that folder (ADR-0076), so a link there loads nothing, and
//   no name but those of pi's loaders is asked for (not `auth.json`, `settings.json`, `models.json`).
//   pi follows a link there.
// - A file of the walk is read at its real path (a `stat` gives it) by the safe read, so a link that
//   is swapped in after the `stat` is refused, not followed.
// - The names of a folder come sorted (the guest agent's `readdir`); pi takes the file system's
//   order, which only matters for two skills with one name.

import { createRequire } from "node:module";
import { basename, dirname, join, posix, relative, resolve } from "node:path";
import { formatSkillsForPrompt, parseFrontmatter, type Skill } from "@earendil-works/pi-coding-agent";
import { runIn, type ChildPolicy } from "./children.ts";
import { FileOpError, SpawnerGoneError, TOO_LARGE, type StatAnswer } from "./spawner.ts";
import type { ContextFile, ProjectContext } from "./project-context.ts";

/** pi's matcher of ignore rules (`ignore`, pi's own dependency at the pin), for its skill folders'
 * `.gitignore`, `.ignore` and `.fdignore`. */
type Ignore = { add(patterns: string[]): Ignore; ignores(path: string): boolean };
const ignore = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"))("ignore") as () => Ignore;

/** pi's context file names in one folder, in its order (`loadContextFileFromDir`, at the pin). */
const CONTEXT_NAMES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];
/** pi's ignore files in a skills folder (`IGNORE_FILE_NAMES`, at the pin). */
const IGNORE_FILE_NAMES = [".gitignore", ".ignore", ".fdignore"];

/** The bounds of the skills walk: the folders that it goes into, the names that it looks at in all,
 * and how deep it goes. pi has none; a Sandbox can make a folder of any size. */
export const SKILL_WALK_BOUNDS = { folders: 256, names: 4096, depth: 16 } as const;
/** How long one git command may run. */
const GIT_MS = 10_000;
/** The most bytes of a git answer that is not a blob (a top, an index entry). */
const GIT_SMALL = 64 * 1024;

export type GuestLoad = {
  cwd: string;
  /** The folder where the walk stops (`contextBound`). */
  bound: string;
  /** The image user's folder in the Sandbox (`<HOME>/.pi/agent`), or none. */
  userDir: string | undefined;
  maxBytes: number;
  timeoutMs: number;
  signal?: AbortSignal;
  /** git's env in the Sandbox: the Agents' PATH and git config names, and no replace ref. */
  gitEnv: Record<string, string>;
};

/** Why the load stops: a bound, a timeout, or the spawner's end. */
class Stop extends Error {}

/** The repo that judges the files of a real folder (`project-context-main.ts`). */
type Repo = { top: string } | "none" | "unknown";

const within = (path: string, folder: string): boolean =>
  path === folder || path.startsWith(folder.endsWith("/") ? folder : `${folder}/`);

const stripBom = (text: string): string => text.replace(/^﻿/, "");

/**
 * Load the project context of `opts.cwd` through the guest agent of `children` (ADR-0062). It gives
 * the context, a fault in words, or `aborted` when `opts.signal` aborted.
 */
export async function loadThroughGuest(
  children: ChildPolicy,
  opts: GuestLoad,
): Promise<ProjectContext | { fault: string } | "aborted"> {
  const loader = new Loader(children, opts);
  try {
    return await loader.load();
  } catch (err) {
    if (opts.signal?.aborted) return "aborted";
    if (err instanceof Stop) return { fault: err.message };
    if (err instanceof SpawnerGoneError) return { fault: `the guest agent's connection ended: ${err.message}` };
    return { fault: err instanceof Error ? err.message : String(err) };
  } finally {
    loader.end();
  }
}

class Loader {
  readonly #children: ChildPolicy;
  readonly #o: GuestLoad;
  readonly #stop = new AbortController();
  readonly #timer: ReturnType<typeof setTimeout>;
  readonly #onAbort: () => void;
  #left: number;
  #why: string | undefined;
  readonly #repos = new Map<string, Promise<Repo>>();
  #cwdRepo: Repo = "unknown";

  constructor(children: ChildPolicy, opts: GuestLoad) {
    this.#children = children;
    this.#o = opts;
    this.#left = opts.maxBytes;
    this.#timer = setTimeout(() => this.#halt(`it ran longer than ${opts.timeoutMs} ms`), opts.timeoutMs);
    this.#timer.unref?.();
    this.#onAbort = () => this.#halt("aborted");
    opts.signal?.addEventListener("abort", this.#onAbort, { once: true });
    if (opts.signal?.aborted) this.#halt("aborted");
  }

  end(): void {
    clearTimeout(this.#timer);
    this.#o.signal?.removeEventListener("abort", this.#onAbort);
    this.#halt("ended");
  }

  #halt(why: string): void {
    if (this.#stop.signal.aborted) return;
    this.#why = why;
    this.#stop.abort();
  }

  /** `p`, or a Stop when the load must stop first. */
  async #step<T>(p: Promise<T>): Promise<T> {
    p.catch(() => {});
    if (this.#stop.signal.aborted) throw new Stop(this.#why ?? "stopped");
    return await new Promise<T>((resolveStep, reject) => {
      const onStop = () => reject(new Stop(this.#why ?? "stopped"));
      this.#stop.signal.addEventListener("abort", onStop, { once: true });
      p.then(
        (v) => {
          this.#stop.signal.removeEventListener("abort", onStop);
          resolveStep(v);
        },
        (e: unknown) => {
          this.#stop.signal.removeEventListener("abort", onStop);
          reject(e);
        },
      );
    });
  }

  /** Count `n` bytes read against the bound of the whole load. */
  #spend(n: number): void {
    this.#left -= n;
    if (this.#left < 0) throw new Stop(`it read more than ${this.#o.maxBytes} bytes`);
  }

  get #files() {
    return this.#children.spawner;
  }

  /** A file op's answer, or undefined when the op failed (the path is not there, or not a file):
   * a spawner that ended stops the load. */
  async #maybe<T>(p: Promise<T>): Promise<T | undefined> {
    try {
      return await this.#step(p);
    } catch (err) {
      if (err instanceof FileOpError && err.code !== TOO_LARGE) return undefined;
      if (err instanceof FileOpError) throw new Stop(`it read more than ${this.#o.maxBytes} bytes`);
      throw err;
    }
  }

  #stat(path: string): Promise<StatAnswer | undefined> {
    return this.#maybe(this.#files.stat(path));
  }

  /** pi's `canonicalizePath`: the real path, or the path itself when it cannot be resolved. */
  async #canonical(path: string): Promise<string> {
    return (await this.#stat(path))?.realpath ?? path;
  }

  /** The text of the regular file `real` (a real path, with no link in it), by the safe read. */
  async #readAt(root: string, rel: string): Promise<string | undefined> {
    const got = await this.#maybe(
      this.#files.readFile(root, rel, { max: Math.max(0, this.#left), signal: this.#stop.signal }),
    );
    if (got === undefined) return undefined;
    this.#spend(got.data.length);
    return stripBom(got.data.toString("utf8"));
  }

  /** The text of the file at `path` of the walk: its real path, then the safe read there, which a
   * link swapped in after the stat cannot pass. */
  async #readReal(path: string): Promise<string | undefined> {
    const st = await this.#stat(path);
    if (st === undefined || st.kind !== "file") return undefined;
    const real = st.realpath;
    if (real === "/" || !real.startsWith("/")) return undefined;
    return this.#readAt(dirname(real), basename(real));
  }

  /** The text of `rel` in the image user's folder, with no link at any part. */
  #readUser(rel: string): Promise<string | undefined> {
    return this.#readAt(this.#o.userDir!, rel);
  }

  /** git in the Sandbox, in `dir`: its exit code (null when it did not run or was stopped) and its
   * stdout. `maxOut` bounds the stdout; a blob's bytes count against the load. */
  async #git(dir: string, args: string[], maxOut = GIT_SMALL): Promise<{ code: number | null; out: string }> {
    const r = await this.#step(
      runIn(this.#children, ["git", "-c", "core.fsmonitor=false", "-C", dir, ...args], {
        cwd: "/",
        env: this.#o.gitEnv,
        timeoutMs: GIT_MS,
        maxBuffer: maxOut,
        signal: this.#stop.signal,
      }),
    );
    if (
      r.error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" &&
      maxOut !== GIT_SMALL &&
      /^stdout/.test(r.error.message)
    ) {
      throw new Stop(`it read more than ${this.#o.maxBytes} bytes`);
    }
    return { code: r.error === undefined ? 0 : typeof r.code === "number" ? r.code : null, out: r.stdout };
  }

  // ─── the repo, as project-context-main.ts judges it ───────────────────────

  async #hasGit(folder: string): Promise<boolean> {
    for (let at = folder; ; at = dirname(at)) {
      if ((await this.#maybe(this.#files.lstat(join(at, ".git")))) !== undefined) return true;
      if (dirname(at) === at) return false;
    }
  }

  #repoOf(folder: string): Promise<Repo> {
    let known = this.#repos.get(folder);
    if (known === undefined) {
      known = (async (): Promise<Repo> => {
        if (!(await this.#hasGit(folder))) return "none";
        const r = await this.#git(folder, ["rev-parse", "--show-toplevel"]);
        const top = r.out.split("\n")[0]!;
        return r.code === 0 && top !== "" && within(folder, top) ? { top } : "unknown";
      })();
      this.#repos.set(folder, known);
    }
    return known;
  }

  async #indexEntry(
    top: string,
    rel: string,
  ): Promise<{ mode: string; id: string } | "conflict" | "error" | undefined> {
    const r = await this.#git(top, ["--literal-pathspecs", "ls-files", "--stage", "-z", "--", `./${rel}`]);
    if (r.code !== 0) return "error";
    let conflict = false;
    for (const record of r.out.split("\0")) {
      const tab = record.indexOf("\t");
      if (tab < 0 || record.slice(tab + 1) !== rel) continue;
      const [mode, id, stage] = record.slice(0, tab).split(" ");
      if (!/^[0-7]{6}$/.test(mode ?? "") || !/^[0-9a-f]{40,64}$/.test(id ?? "")) return "error";
      if (stage === "0") return { mode: mode!, id: id! };
      conflict = true;
    }
    return conflict ? "conflict" : undefined;
  }

  async #blob(top: string, id: string): Promise<string | undefined> {
    const r = await this.#git(top, ["cat-file", "blob", id], Math.max(1, this.#left + 1));
    if (r.code !== 0) return undefined;
    this.#spend(Buffer.byteLength(r.out));
    return stripBom(r.out);
  }

  /** What loads for the file at `path` (`judge` of project-context-main.ts): the index's text for a
   * tracked file, `work()` for a file that git neither tracks nor ignores, else undefined. */
  async #judge(path: string, work: () => Promise<string | undefined>, follow = true): Promise<string | undefined> {
    if (this.#cwdRepo === "none") return work();
    const dirReal = (await this.#stat(dirname(path)))?.realpath;
    if (dirReal === undefined) return undefined;
    const real = join(dirReal, basename(path));
    let repo: Repo = this.#cwdRepo;
    if (repo !== "unknown" && !within(real, repo.top)) {
      // Only a folder above the top, which the bound can reach, has a repo of its own here.
      repo = within(repo.top, dirname(real)) ? await this.#repoOf(dirname(real)) : "unknown";
      if (repo === "none") return work();
    }
    if (repo === "unknown") return undefined;
    const top = repo.top;
    const rel = relative(top, real);
    const entry = await this.#indexEntry(top, rel);
    if (entry === "error" || entry === "conflict") return undefined;
    if (entry !== undefined) {
      if (entry.mode === "100644" || entry.mode === "100755") return this.#blob(top, entry.id);
      if (entry.mode !== "120000" || !follow) return undefined;
      // A tracked link: the file that the index's link names, as the index has it.
      const target = await this.#blob(top, entry.id);
      if (target === undefined || target.startsWith("/")) return undefined;
      const named = posix.normalize(posix.join(posix.dirname(rel), target));
      if (named.startsWith("../") || named === "..") return undefined;
      const file = join(top, named);
      return this.#judge(file, () => this.#readReal(file), false);
    }
    const st = await this.#maybe(this.#files.lstat(real));
    if (st === undefined) return undefined;
    if (st.kind === "link") {
      if (!follow) return undefined;
      const named = (await this.#stat(real))?.realpath;
      if (named === undefined) return undefined;
      return this.#judge(named, () => this.#readReal(named), false);
    }
    // Not tracked: it loads when git does not ignore it. Exit 1 is "not ignored".
    return (await this.#git(top, ["check-ignore", "-q", "--", `./${rel}`])).code === 1 ? work() : undefined;
  }

  // ─── the context files (pi's loadProjectContextFiles) ─────────────────────

  /** The first of pi's names in a folder of the walk that is a file: its path. */
  async #contextFileIn(dir: string, after?: string): Promise<string | undefined> {
    const names = after === undefined ? CONTEXT_NAMES : CONTEXT_NAMES.slice(CONTEXT_NAMES.indexOf(after) + 1);
    for (const name of names) {
      const st = await this.#stat(join(dir, name));
      if (st?.kind === "file") return join(dir, name);
    }
    return undefined;
  }

  /** The context file of the image user's folder: the first of pi's names there that is a file
   * that the safe read reads (no link). */
  async #userContextFile(): Promise<ContextFile | undefined> {
    for (const name of CONTEXT_NAMES) {
      const content = await this.#readUser(name);
      if (content !== undefined) return { path: join(this.#o.userDir!, name), content };
    }
    return undefined;
  }

  /** The context file of `path`'s folder as git shows it: `path`, or the next name after it in
   * pi's order (`shown` of project-context-main.ts). */
  async #shown(path: string): Promise<ContextFile | undefined> {
    for (let at: string | undefined = path; at !== undefined; ) {
      const file: string = at;
      const content = await this.#judge(file, () => this.#readReal(file));
      if (content !== undefined) return { path: file, content };
      at = await this.#contextFileIn(dirname(file), basename(file));
    }
    return undefined;
  }

  /** pi's `findGitPaths` from `cwd`: the repo's folder and its common git folder, or none. */
  async #gitPaths(cwd: string): Promise<{ repoDir: string; commonGitDir: string } | undefined> {
    for (let dir = cwd; ; dir = dirname(dir)) {
      const gitPath = join(dir, ".git");
      const st = await this.#stat(gitPath);
      if (st?.kind === "file") {
        const content = (await this.#readReal(gitPath))?.trim();
        if (content === undefined) return undefined;
        if (content.startsWith("gitdir: ")) {
          const gitDir = resolve(dir, content.slice(8).trim());
          if ((await this.#stat(join(gitDir, "HEAD"))) === undefined) return undefined;
          const commonPath = join(gitDir, "commondir");
          let commonGitDir = gitDir;
          if ((await this.#stat(commonPath)) !== undefined) {
            const common = await this.#readReal(commonPath);
            if (common === undefined) return undefined;
            commonGitDir = resolve(gitDir, common.trim());
          }
          return { repoDir: dir, commonGitDir };
        }
      } else if (st?.kind === "directory") {
        if ((await this.#stat(join(gitPath, "HEAD"))) === undefined) return undefined;
        return { repoDir: dir, commonGitDir: gitPath };
      }
      if (dirname(dir) === dir) return undefined;
    }
  }

  /** pi's `findShadowedContextFile`: the main repo's context file that a nested linked worktree's
   * own copy shadows, or none. */
  async #shadowed(cwd: string): Promise<string | undefined> {
    const paths = await this.#gitPaths(cwd);
    if (paths === undefined) return undefined;
    const common = await this.#canonical(paths.commonGitDir);
    const worktreeRoot = await this.#canonical(paths.repoDir);
    const mainRoot = dirname(common);
    if (!within(worktreeRoot, mainRoot) || worktreeRoot === mainRoot) return undefined;
    if ((await this.#canonical(join(mainRoot, ".git"))) !== common) return undefined;
    const own = await this.#contextFileIn(worktreeRoot);
    return own === undefined ? undefined : join(mainRoot, basename(own));
  }

  async #contextFiles(): Promise<ContextFile[]> {
    const out: ContextFile[] = [];
    if (this.#o.userDir !== undefined) {
      const user = await this.#userContextFile();
      if (user !== undefined) out.push(user);
    }
    const shadowed = await this.#shadowed(this.#o.cwd);
    const found: string[] = [];
    // From the working directory up to the bound, and no folder above it (ADR-0062).
    for (let dir = this.#o.cwd; ; dir = dirname(dir)) {
      const file = await this.#contextFileIn(dir);
      const isShadowed =
        shadowed !== undefined && file !== undefined && join(await this.#canonical(dir), basename(file)) === shadowed;
      if (file !== undefined && !isShadowed) found.unshift(file);
      if (dir === this.#o.bound || dirname(dir) === dir) break;
    }
    for (const file of found) {
      const shown = await this.#shown(file);
      if (shown !== undefined) out.push(shown);
    }
    return out;
  }

  // ─── the skills (pi's loadSkills, includeDefaults) ────────────────────────

  #walked = { folders: 0, names: 0 };

  /** A skill of pi's `loadSkillFromFile` from `text`, or undefined when the text is no skill. */
  #skillOf(filePath: string, text: string): Skill | undefined {
    let frontmatter: Record<string, unknown>;
    try {
      frontmatter = parseFrontmatter(text).frontmatter as Record<string, unknown>;
    } catch {
      return undefined;
    }
    const { description, name } = frontmatter;
    if (typeof description !== "string" || description.trim() === "") return undefined;
    const baseDir = dirname(filePath);
    return {
      name: typeof name === "string" && name !== "" ? name : basename(baseDir),
      description,
      filePath,
      baseDir,
      disableModelInvocation: frontmatter["disable-model-invocation"] === true,
    } as unknown as Skill;
  }

  /** The kind of `name` in `dir` as pi sees it: a link is what it names (pi's `statSync`), except
   * in the image user's folder, where a link is nothing. */
  async #entryKind(dir: string, name: string, user: boolean): Promise<"file" | "directory" | "other" | undefined> {
    const path = join(dir, name);
    const l = await this.#maybe(this.#files.lstat(path));
    if (l === undefined) return undefined;
    if (l.kind !== "link") return l.kind;
    if (user) return undefined;
    return (await this.#stat(path))?.kind;
  }

  /** The text of a skill file found by the walk: in the image user's folder by the safe read there,
   * else at its real path. */
  #skillText(path: string, user: boolean): Promise<string | undefined> {
    if (!user) return this.#readReal(path);
    const rel = relative(this.#o.userDir!, path);
    if (rel === "" || rel.startsWith("..")) return Promise.resolve(undefined);
    return this.#readUser(rel);
  }

  /** pi's `loadSkillsFromDirInternal`, within the walk's bounds. */
  async #skillsIn(
    dir: string,
    includeRootFiles: boolean,
    user: boolean,
    ig: Ignore,
    root: string,
    depth: number,
  ): Promise<Skill[]> {
    const skills: Skill[] = [];
    if (depth > SKILL_WALK_BOUNDS.depth) throw new Stop(`its skills folder is deeper than ${SKILL_WALK_BOUNDS.depth}`);
    if (++this.#walked.folders > SKILL_WALK_BOUNDS.folders) {
      throw new Stop(`its skills folders are more than ${SKILL_WALK_BOUNDS.folders}`);
    }
    const left = SKILL_WALK_BOUNDS.names - this.#walked.names;
    let names: string[] | undefined;
    try {
      names = await this.#step(this.#files.readdir(dir, { max: left }));
    } catch (err) {
      if (err instanceof FileOpError && err.code === TOO_LARGE) {
        throw new Stop(`its skills folders hold more than ${SKILL_WALK_BOUNDS.names} names`);
      }
      if (err instanceof FileOpError) return skills;
      throw err;
    }
    this.#walked.names += names.length;
    // pi's ignore files of this folder, with their patterns from the walk's root.
    const relDir = relative(root, dir);
    const prefix = relDir ? `${relDir}/` : "";
    for (const file of IGNORE_FILE_NAMES) {
      if (!names.includes(file)) continue;
      const text = user ? await this.#skillText(join(dir, file), true) : await this.#readReal(join(dir, file));
      if (text === undefined) continue;
      const patterns = text
        .split(/\r?\n/)
        .map((line) => prefixIgnorePattern(line, prefix))
        .filter((line): line is string => Boolean(line));
      if (patterns.length > 0) ig.add(patterns);
    }
    if (names.includes("SKILL.md")) {
      const kind = await this.#entryKind(dir, "SKILL.md", user);
      const path = join(dir, "SKILL.md");
      if (kind === "file" && !ig.ignores(relative(root, path))) {
        const text = await this.#skillText(path, user);
        const skill = text === undefined ? undefined : this.#skillOf(path, text);
        if (skill !== undefined) skills.push(skill);
        return skills;
      }
    }
    for (const name of names) {
      if (name.startsWith(".") || name === "node_modules") continue;
      const kind = await this.#entryKind(dir, name, user);
      if (kind === undefined) continue;
      const path = join(dir, name);
      const relPath = relative(root, path);
      if (ig.ignores(kind === "directory" ? `${relPath}/` : relPath)) continue;
      if (kind === "directory") {
        skills.push(...(await this.#skillsIn(path, false, user, ig, root, depth + 1)));
        continue;
      }
      if (kind !== "file" || !includeRootFiles || !name.endsWith(".md")) continue;
      const text = await this.#skillText(path, user);
      const skill = text === undefined ? undefined : this.#skillOf(path, text);
      if (skill !== undefined) skills.push(skill);
    }
    return skills;
  }

  /** A skills folder of pi's: the walk, when the folder is there (with no link in the user's). */
  async #skillsFolder(dir: string, user: boolean): Promise<Skill[]> {
    if (user) {
      const kind = await this.#entryKind(dirname(dir), basename(dir), true);
      if (kind !== "directory") return [];
    } else if ((await this.#stat(dir)) === undefined) {
      return [];
    }
    return this.#skillsIn(dir, true, user, ignore(), dir, 0);
  }

  /** `skill` as git shows it (`shownSkill` of project-context-main.ts). */
  async #shownSkill(skill: Skill, user: boolean): Promise<Skill | undefined> {
    if (user) return skill;
    const text = await this.#judge(skill.filePath, () => this.#readReal(skill.filePath));
    if (text === undefined) return undefined;
    const shown = this.#skillOf(skill.filePath, text);
    return shown === undefined ? undefined : ({ ...skill, ...shown, baseDir: skill.baseDir } as Skill);
  }

  async #skills(): Promise<string> {
    const byName = new Map<string, { skill: Skill; user: boolean }>();
    const seen = new Set<string>();
    const add = async (skills: Skill[], user: boolean) => {
      for (const skill of skills) {
        const key = await this.#canonical(skill.filePath);
        if (seen.has(key)) continue;
        if (byName.has(skill.name)) continue;
        byName.set(skill.name, { skill, user });
        seen.add(key);
      }
    };
    if (this.#o.userDir !== undefined) await add(await this.#skillsFolder(join(this.#o.userDir, "skills"), true), true);
    await add(await this.#skillsFolder(join(this.#o.cwd, ".pi", "skills"), false), false);
    const kept: Skill[] = [];
    for (const { skill, user } of byName.values()) {
      const shown = await this.#shownSkill(skill, user);
      if (shown !== undefined) kept.push(shown);
    }
    return formatSkillsForPrompt(kept, "read");
  }

  async load(): Promise<ProjectContext> {
    const realCwd = (await this.#stat(this.#o.cwd))?.realpath;
    this.#cwdRepo = realCwd === undefined ? "unknown" : await this.#repoOf(realCwd);
    const files = await this.#contextFiles();
    const skills = await this.#skills();
    return { files, skills };
  }
}

/** pi's `prefixIgnorePattern` (skills.js, at the pin). */
function prefixIgnorePattern(line: string, prefix: string): string | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("#") && !trimmed.startsWith("\\#")) return null;
  let pattern = line;
  let negated = false;
  if (pattern.startsWith("!")) {
    negated = true;
    pattern = pattern.slice(1);
  } else if (pattern.startsWith("\\!")) {
    pattern = pattern.slice(1);
  }
  if (pattern.startsWith("/")) pattern = pattern.slice(1);
  const prefixed = prefix ? `${prefix}${pattern}` : pattern;
  return negated ? `!${prefixed}` : prefixed;
}
