// An Agent's project context (ADR-0062): the context files (`AGENTS.md`, `CLAUDE.md`) from its
// working directory and the folders above it, up to a bound that the Workspace sets, and the skills
// in `<cwd>/.pi/skills`, as pi-coding-agent finds them (`loadProjectContextFiles`, `loadSkills`,
// `formatSkillsForPrompt`). And, when the Sandbox Image has one, the image user's context
// (`~/.pi/agent` in the Agents' HOME): its context file and its skills. They go in the system prompt
// between the Agent's instructions and the Briefing's standing part.
//
// No program of jr2's but the guest agent is in the Sandbox (ADR-0084). So the Harness reads the
// project context ITSELF, through the guest agent, as data (`project-context-guest.ts`): the same
// files in the same order, each path as it is in the Sandbox, at most 256 KiB in all. The files are
// the Agents' data: a read that fails, or a text past the bound, gives no project context. The Turn
// goes on without it, and the pod log has one line.
//
// A context file or a skill that git ignores is in no diff and in no `git status`, so the read
// leaves it out, in every Worktree, by the rules that the Agents' own git reads (ADR-0062).
//
// The bound is the Harness's, not pi's: pi's walk goes up to `/`. The Harness reads the context files
// in each folder from the working directory up to the bound (`contextBound`), and no folder above.
//
// It is loaded once for each conversation and folder, at the first Submission there, and kept in
// memory, so the system prompt is the same bytes on each later Submission and the provider's
// prefix cache holds (ADR-0029). A Harness restart loads it again.

import { logLine } from "@jr2/agent-protocol/log-line";
import { join, normalize, relative, sep } from "node:path";
import type { ChildPolicy } from "../guest/children.ts";
import { loadThroughGuest } from "./project-context-guest.ts";
import type { AgentDefinition } from "@jr2/agent-protocol/wire";

/** The most bytes of the project context: each byte goes in every request of the conversation. */
export const PROJECT_CONTEXT_MAX_BYTES = 256 * 1024;
/** How long the read may take. */
export const PROJECT_CONTEXT_TIMEOUT_MS = 20_000;
/** Where a Workspace's Repo Slots are (ADR-0075): `/work/<slot>/<name>` is a clone or a Worktree. */
const WORK_ROOT = "/work";

/** How far up the context files are read: to the Agent's Worktree, or to `/work` (the
 * `workspace()`'s `projectContext`, which the pod's `JR2_PROJECT_CONTEXT` carries). */
export type ContextScope = "worktree" | "workspace";

/** The scope that `JR2_PROJECT_CONTEXT` names. Any other value, or none, is `"worktree"`: the
 * narrower one. */
export function contextScopeOf(value: string | undefined): ContextScope {
  return value === "workspace" ? "workspace" : "worktree";
}

/** One context file, as the read found it. */
export type ContextFile = { path: string; content: string };
/** The project context: the context files, outermost first, and pi's skills text ("" for none). */
export type ProjectContext = { files: ContextFile[]; skills: string };

/**
 * True when an Agent in `cwd` gets a project context: it has Working tools, and `cwd` is `/work` or
 * a folder in it (ADR-0075), not in jr2's own `/work/.jr2`. A Menu-only Agent has no files.
 */
export function hasProjectContext(workspace: AgentDefinition["workspace"], cwd: string, workRoot = WORK_ROOT): boolean {
  if (workspace === "none") return false;
  const at = normalize(cwd).replace(/\/+$/, "");
  if (at === workRoot) return true;
  if (!at.startsWith(`${workRoot}/`)) return false;
  return !at.slice(workRoot.length + 1).startsWith(".");
}

/**
 * The folder where the walk of the context files stops (ADR-0062), from a `cwd` that
 * {@link hasProjectContext} accepts. `"workspace"`: `/work`. `"worktree"`: the Worktree's root,
 * `/work/<slot>/<name>`, when `cwd` is in one (ADR-0075 cuts each Worktree, and clones each slot's
 * `default`, at exactly that depth); in `/work` or in a slot's folder, which no Worktree holds,
 * `cwd` itself. The rule reads the path, not the folder: a `.git` that the Agent removes or makes
 * does not move it.
 */
export function contextBound(cwd: string, scope: ContextScope, workRoot = WORK_ROOT): string {
  const at = normalize(cwd).replace(/\/+$/, "");
  if (scope === "workspace") return workRoot;
  const [slot, name] = relative(workRoot, at).split(sep);
  return slot && name ? join(workRoot, slot, name) : at;
}

/**
 * The project context as the system prompt carries it, in pi-coding-agent's frame (its
 * `project_context` and `skills` sections, at the pin): "" when there is none.
 */
export function projectContextText(ctx: ProjectContext): string {
  const sections: string[] = [];
  if (ctx.files.length > 0) {
    const body = [
      "Project-specific instructions and guidelines:",
      ...ctx.files.map(
        ({ path, content }) => `<project_instructions path="${path}">\n${content}\n</project_instructions>`,
      ),
    ].join("\n\n");
    sections.push(`<project_context>\n${body}\n</project_context>`);
  }
  const skills = ctx.skills.trim();
  if (skills !== "") sections.push(`<skills>\n${skills}\n</skills>`);
  return sections.join("\n\n");
}

/** The names of the domain's env that say which config files its git reads: `HOME` (the global
 * config and excludes), `XDG_CONFIG_HOME`, and the global and system files. */
const GIT_CONFIG_NAMES = ["HOME", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM"];

/** The domain env's git config names. */
export function gitConfigEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of GIT_CONFIG_NAMES) if (env[name] !== undefined) out[name] = env[name]!;
  return out;
}

/** git's env in the Sandbox for the reads through the guest agent: the Agents' PATH (the image's),
 * their git config names, and no replace ref. */
export function guestGitEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  return {
    PATH: env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    LC_ALL: "C",
    GIT_TERMINAL_PROMPT: "0",
    ...gitConfigEnv(env),
    GIT_NO_REPLACE_OBJECTS: "1",
  };
}

/** The image user's folder in the Sandbox, as the guest agent reads it (ADR-0062): `~/.pi/agent`
 * in the Agents' HOME, or none when HOME is not an absolute path. */
export function sandboxUserDir(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const home = env.HOME;
  if (home === undefined || !home.startsWith("/")) return undefined;
  return join(normalize(home), ".pi", "agent");
}

export type LoadOptions = {
  signal?: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
  /** How far up the context files are read. Default `"worktree"`. */
  scope?: ContextScope;
  /** Where the Repo Slots are. Default `/work` (ADR-0075); a test names its own folder. */
  workRoot?: string;
  /** The image user's folder in the Sandbox. Default: `~/.pi/agent` in the Agents' HOME
   * ({@link sandboxUserDir}); a test names its own folder. */
  userDir?: string;
};

/**
 * Load the project context of `cwd` through the guest agent (ADR-0062, ADR-0084): the files are kept
 * within the scope's bound ({@link contextBound}). An abort answers `aborted`.
 */
export async function loadProjectContext(
  children: ChildPolicy,
  cwd: string,
  opts: LoadOptions = {},
): Promise<ProjectContext | { fault: string } | "aborted"> {
  const at = normalize(cwd).replace(/(.)\/+$/, "$1");
  return loadThroughGuest(children, {
    cwd: at,
    bound: contextBound(at, opts.scope ?? "worktree", opts.workRoot ?? WORK_ROOT),
    userDir: opts.userDir ?? sandboxUserDir(children.env),
    maxBytes: opts.maxBytes ?? PROJECT_CONTEXT_MAX_BYTES,
    timeoutMs: opts.timeoutMs ?? PROJECT_CONTEXT_TIMEOUT_MS,
    gitEnv: guestGitEnv(children.env),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
}

/** What {@link projectContexts} loads with: {@link LoadOptions}. */
export type ContextOptions = Omit<LoadOptions, "signal">;

/**
 * The project context text for one conversation, by folder: each folder loads once, and its text
 * (or "" after a failure, which `log` says once) is the same on each later Submission. A load that
 * an abort stopped is not kept: no request carried it.
 */
export function projectContexts(
  children: ChildPolicy,
  log: (line: string) => void,
  opts: ContextOptions = {},
): (cwd: string, signal: AbortSignal) => Promise<string> {
  const kept = new Map<string, string>();
  return async (cwd, signal) => {
    const held = kept.get(cwd);
    if (held !== undefined) return held;
    const loaded = await loadProjectContext(children, cwd, { ...opts, signal });
    if (loaded === "aborted") return "";
    let text = "";
    if ("fault" in loaded) {
      log(
        logLine("harness", [
          ["action", "no-project-context"],
          ["cwd", cwd],
          ["error", loaded.fault],
          ["msg", "its read through the guest agent failed (ADR-0062)"],
        ]),
      );
    } else {
      text = projectContextText(loaded);
    }
    kept.set(cwd, text);
    return text;
  };
}
