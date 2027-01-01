// `jr2 init [dir] [--name <n>]` (ADR-0009): scaffold a new instance folder — the minimum `jr2 up`
// can converge and `jr2 run` can drive. v1 scope: the root marker (`jr2.config.ts`), a package.json, a
// `tsconfig.json` the instance typechecks against (an editor's language service reads it, and so
// does `jr2 up`, which refuses to converge a folder the compiler rejects — ADR-0050), a
// `.gitignore` for the runtime `.jr2/`, ONE starter workflow (`ping`) that runs end-to-end with no
// Workspace/Agent — a small "respond directly" Machine to trim down and build on — and
// `images/default/Dockerfile`, the Sandbox Image every Workspace falls back to (ADR-0037), and
// the `AGENTS.md` an Assistant reads first (ADR-0072). A `CLAUDE.md` that imports it is written
// only where Claude Code needs one: a `CLAUDE.md` in a folder above the Instance, or a
// `.claude/CLAUDE.md` on that path, makes Claude Code read no `AGENTS.md` by itself. Where none
// exists, Claude Code reads each `AGENTS.md` on the path, and a `CLAUDE.md` in
// the Instance would keep it from the `AGENTS.md` of a repo that holds the Instance.
//
// What it does NOT scaffold is as deliberate: there is no `agents/` folder and no `images/` scan,
// because a Machine carries its own Agents and Sandbox Images (ADR-0049) and only what the CLI
// names by string is discovered from files (ADR-0050). `workflows/` is the one discovered folder.
//
// Templates mirror `templates/default/` verbatim (that folder is the model instance, ADR-0054) —
// byte-for-byte except package.json's `name`/`description`, which are per-instance.
// `test/init.test.ts` enforces that; without it the two drift silently, and since the manifest
// carries the kit version that same test is the version-bump tripwire (bump the kit, re-render the
// template). Existing files are left untouched (init is additive); created paths are reported on
// stderr. A user's own AGENTS.md or CLAUDE.md that keeps an Assistant from the docs index gets one
// hint line under its skip line, and a `CLAUDE.md` that init creates gets one line that names the
// file that made it necessary (ADR-0072).
//
// ONE template serves both checkout and installed mode (ADR-0043) — a branch there would mean the
// tested output and the shipped output diverge. So the scaffold names no package manager, and pins
// @jr2/* at the exact running version: 0.x minors break, and the checkout resolves that literal
// to its own packages via `linkWorkspacePackages: true`. The number is the CLI's OWN (ADR-0056),
// not the orchestrator's `KIT_VERSION`: a global `jr2` with no Instance around it must scaffold
// without a peer resolved, and the two numbers are equal by construction (one release train,
// lockstep — ADR-0055).
//
// The `AGENTS.md` block is the one scaffolded text that comes from the Kit, not from this file: the
// bundle of the CLI's own peer `@jr2/orchestrator`, when that peer is the version the scaffold pins.
// A global `jr2` has that peer (npm installs a global's peers with it, and a checkout links it), so
// a fresh folder indexes its docs before the first install — an Assistant can write the first
// Machine before the first `jr2 up`. Without the bundle (a checkout before `docs:build`), the
// markers stay empty, and the install of an Instance fills them through the `postinstall` script (or
// `jr2 up` does). The template mirrors the file with the block taken out, since the block is
// generated and nothing generated is committed (ADR-0072).

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { parseCommand } from "../command-table.ts";
import {
  AGENTS_MD,
  AGENTS_MD_SCRIPT,
  BEGIN_MARKER,
  CLAUDE_MD,
  claudeFileOnPath,
  END_MARKER,
  placeAgentsBlock,
  readAgentsBlock,
  scaffoldAgentsMd,
} from "../converge/agents-md.ts";
import { CLI_ROOT, CLI_VERSION, resolvePackage, type ResolvedPackage } from "../kit-version.ts";
import { activity, type Io } from "../output.ts";

export async function init(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parseCommand("init", args);

  const dir = positionals[0] ? resolve(io.cwd, String(positionals[0])) : io.cwd;
  const name = (values.name as string | undefined) ?? basename(dir);

  // The file that makes Claude Code read no `AGENTS.md` by itself, if one is on the path.
  const claudeFile = claudeFileOnPath(dir);
  // `wanted: false` is a file that init does not create, but whose hint it gives when one exists.
  const files: Array<{ path: string; content: string; wanted?: boolean; note?: string }> = [
    { path: "package.json", content: packageJson(name) },
    { path: "tsconfig.json", content: TSCONFIG_JSON },
    { path: "jr2.config.ts", content: CONFIG_TS },
    { path: ".gitignore", content: GITIGNORE },
    { path: join("workflows", "ping.ts"), content: PING_TS },
    { path: join("images", "default", "Dockerfile"), content: IMAGE_DOCKERFILE },
    { path: AGENTS_MD, content: scaffoldAgentsMd(scaffoldBlock(resolvePackage("@jr2/orchestrator", CLI_ROOT))) },
    {
      path: "CLAUDE.md",
      content: CLAUDE_MD,
      wanted: claudeFile !== undefined,
      note:
        claudeFile && `it imports AGENTS.md: with ${claudeFile}, Claude Code reads AGENTS.md only through an import`,
    },
  ];

  activity(io, `jr2 init — scaffolding ${name} in ${dir}`);
  for (const file of files) {
    const full = join(dir, file.path);
    if (await exists(full)) {
      activity(io, `  skip   ${file.path} (exists)`);
      const hint = await existingHint(file.path, full);
      if (hint) activity(io, `         ${hint}`);
      continue;
    }
    if (file.wanted === false) continue;
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, file.content);
    activity(io, `  create ${file.path}`);
    if (file.note) activity(io, `         ${file.note}`);
  }
  activity(io, "done — install dependencies (npm, pnpm, or bun), then `jr2 up` and `jr2 run ping`");
  return 0;
}

/** The block `init` writes between the markers: the bundle of `peer` when it is the exact version
 * the scaffold pins, else nothing (the `postinstall` script fills it once the Instance resolves its Kit). */
export function scaffoldBlock(peer: ResolvedPackage | undefined, pinned: string = CLI_VERSION): string | undefined {
  return peer && peer.version === pinned ? readAgentsBlock(peer.root) : undefined;
}

/** One line for a user's own `AGENTS.md` or `CLAUDE.md` that init left alone and that keeps an
 * Assistant from the docs index (ADR-0072): a file with no markers has opted out, and beside a
 * `CLAUDE.md`, Claude Code reads `AGENTS.md` only when the `CLAUDE.md` imports it. Said, never
 * fixed: the file is the user's. */
export async function existingHint(path: string, full: string): Promise<string | undefined> {
  if (path === AGENTS_MD) {
    const place = placeAgentsBlock(await readFile(full, "utf8"));
    if (place.kind === "opted-out")
      return `AGENTS.md has no jr2-docs markers: add the lines ${BEGIN_MARKER} and ${END_MARKER}, and jr2 up fills them`;
    if (place.kind === "broken") return `AGENTS.md: ${place.reason}, so jr2 up does not update the jr2 block`;
    return undefined;
  }
  if (path === "CLAUDE.md" && !/^@AGENTS\.md\s*$/m.test(await readFile(full, "utf8")))
    return "CLAUDE.md does not import AGENTS.md: add the line @AGENTS.md, so that Claude Code reads it";
  return undefined;
}

async function exists(path: string): Promise<boolean> {
  try {
    await readFile(path);
    return true;
  } catch {
    return false;
  }
}

// The scaffold declares the tool every script it writes runs. `typescript` is the one that had to
// be learned the hard way, and `jr2 up` now RUNS this compiler as a converge gate (ADR-0050), so it
// is load-bearing twice over: the scaffold ships a `typecheck` script but named no compiler, so `tsc`
// resolved to whatever happened to be hoisted — in an installed instance that is `@jr2/cli`'s own
// transitive `ts-blank-space` → `typescript`, which floats across MAJORS. A scaffolded folder
// checked its kit's sources with a compiler the kit never ran, and reported ~120 errors in
// @jr2/orchestrator that the kit's own gate does not see. The range is the kit's own (ADR-0043's
// rule for `@jr2/*`, applied to the checker): the instance's PROGRAM includes the kit's `.ts`
// sources — zero-build, `exports` point at source — so the compiler is part of the contract, not
// the user's choice, and it moves when the kit moves.
//
// `zod` is the other import the scaffold's own files do not make but every Machine an author writes
// does: each defineEvent and each input schema is a zod object, and the Reference's examples start
// with `import { z } from "zod"`. A strict node_modules (pnpm) does not let the Instance import a
// package it does not list, so without it a Machine copied from the bundled Reference is refused by
// `jr2 up`'s typecheck (ADR-0050). npm hoisted it, by accident. The range is the kit's own.
//
// `postinstall` runs `jr2 agents-md`, which keeps the block of AGENTS.md at the installed Kit version
// (ADR-0072; the form of the script is explained at `AGENTS_MD_SCRIPT`).
//
// `check` runs `jr2 check`: the typecheck AND the load of each Workflow, which `jr2 up` runs first
// (ADR-0050). `typecheck` alone does not load a module, so it misses each refusal of
// `createMachine`, `defineEvent` and `workspace()`. The `jr2` it runs is the Instance's own
// `@jr2/cli`, which strips the types of the kit sources under `node_modules`.
function packageJson(name: string): string {
  return `${JSON.stringify(
    {
      name,
      version: "0.0.0",
      private: true,
      type: "module",
      scripts: { postinstall: AGENTS_MD_SCRIPT, check: "jr2 check", typecheck: "tsc --noEmit" },
      dependencies: { "@jr2/orchestrator": CLI_VERSION, xstate: "^5.18.0", zod: "^4.4.3" },
      devDependencies: { "@jr2/cli": CLI_VERSION, "@types/node": "^26.0.1", typescript: "^5.6.0" },
    },
    null,
    2,
  )}\n`;
}

// The instance's compiler options live in @jr2/orchestrator, not here: a scaffolded folder resolves
// them from node_modules, so they arrive with the dependency and stay in step with the engine.
const TSCONFIG_JSON = `{
  "extends": "@jr2/orchestrator/tsconfig.instance.json",
  "include": ["**/*.ts"]
}
`;

const CONFIG_TS = `import { defineConfig } from "@jr2/orchestrator";

export default defineConfig({
  git: {
    // The fence (ADR-0051): a per-run repo url — run input, a ticket field — must match an entry here or the
    // attach refuses it, so nothing can spend this cluster's credential against an arbitrary host. \`*\` matches
    // every host. Narrow it to yours (\`match: "github.com/yourorg/"\`) before anything untrusted can start a run.
    // The longest match wins, and the url's scheme picks the credential: an ssh url takes \`sshKey\`, a Kubernetes
    // Secret (\`jr2 up\` offers to make it), and an https url takes \`token\`, the name of an entry of \`secrets\`
    // below. With no \`token\`, an https url is cloned with no credential. An entry also PUSHES: a \`push()\` whose
    // Repo Slot url it matches — a per-run url included — spends the same token or key (ADR-0051, ADR-0067).
    credentials: [{ match: "*", sshKey: { secretRef: { name: "jr2-git-ssh" } } }],
    // For private https repos: add token: "GITHUB_TOKEN" to the entry, and that name to \`secrets\`.
  },
  // Every secret of the Instance, one list (ADR-0068). Where each goes is read, never declared — a pod gets
  // what something in it names. A model key goes to the pods whose Agents' provider reads it, and a
  // \`workspace()\` that lists a name under \`secrets\` gets that one: the Custodian holds it and the Agent sees
  // only a Stand-in (ADR-0059). One an Effect names with \`secret("name")\` is a file in that Effect's Effector
  // alone. One that \`git.credentials\` names as a \`token\` goes to what clones and pushes. \`hosts\` says where a held
  // value may go. Read a value from .env with \`value\`, never commit it, or name a key of a Kubernetes Secret with
  // \`valueFrom: { secretKeyRef: { name, key } }\` in its place.
  // secrets: [{ name: "ANTHROPIC_API_KEY", value: process.env.ANTHROPIC_API_KEY }],
  sandbox: {
    // No key here names a RuntimeClass or lowers what a Sandbox requires of its cluster: those are facts of the
    // cluster, and its admin states them with \`jr2 cluster init\` and \`jr2 cluster accept\` (ADR-0089).
    //
    // Where Sandboxes land (ADR-0052): by default wherever an ordinary pod lands — not cordoned, no taint — and
    // the Repo cache agent follows the same set. No node label is needed. To admit a tainted pool or narrow to
    // a labeled one, name it in raw pod-spec shapes; \`jr2 up\` reports the Sandbox nodes it sees.
    // nodeSelector: { pool: "agents" }, tolerations: [{ key: "gpu", operator: "Exists" }],
  },
});
`;

// The scaffolded Sandbox Image (ADR-0037). Scaffolding it is the point: `images/default` is the
// middle leg of the resolution chain (a `workspace()`'s `image` option → `images/default` → the
// stock Sandbox Image), so writing it out makes the fallback a visible convention rather than magic
// — and it is the ONE path jr2 still checks by convention, so a local Machine never has to spell
// `import.meta.resolve("../images/default")` for its own instance's toolchain. It has ZERO jr2
// knowledge by contract — no ARG, no `FROM` of a Kit image, nothing about /opt/jr2 — because jr2
// injects its runtime at POD time and never builds a stage on top of this file. It also satisfies
// the floor by construction — a POSIX shell, git, and a HOME that its user can write — so the
// `preflight` init container that checks it at the pod's start passes without the author ever
// meeting it.
const IMAGE_DOCKERFILE = `# A Sandbox Image (ADR-0037): the tools your agents can reach, and the shell you get with
# \`jr2 workspace shell\`. This file is yours — jr2 never rewrites it and reads nothing out of it.
#
# The build context is THIS directory (\`images/default/\`), so \`COPY\` paths are relative to it and
# nothing outside it can invalidate the image's content hash.
#
# jr2 never builds on top of this file. Your image is run byte-for-byte: when the pod starts, an init
# container copies jr2's guest agent and its static tools to /opt/jr2, and jr2 sets the container's
# command to /opt/jr2/bin/jr2-guest, so the guest agent is the container's first process. Your
# \`ENTRYPOINT\`/\`CMD\` do not run — a container has one command and the guest agent must own it. jr2
# appends (never prepends) /opt/jr2/bin to PATH — so a toolchain YOU pin wins. Your \`USER\` and
# \`HOME\` are respected, dotfiles included; declare neither and the pod runs uid 1000 with
# HOME=/home/jr2. A process you need running anyway gets its own seat: the User Container (\`user:\`
# on \`workspace()\`, ADR-0005).
#
# The floor of this image, which the init container \`preflight\` checks in it before the guest agent
# starts. A failure stops the pod and names the fix:
#   - \`/bin/sh\`, a POSIX shell;
#   - \`git\` on the PATH — the agent clones, worktrees, and commits with the git you chose. With no
#     identity here, the agent commits as \`jr2 Agent <agent@jr2.invalid>\`, jr2's default at the lowest
#     rung of git's config: an identity you set at any level wins over it (ADR-0037);
#   - a HOME that the image's user can write, for \`git config --global\`.
# jr2's programs are static, so the C library of the base does not matter: glibc and musl (alpine)
# both do.
#
# This one folder is a path convention; there is no \`images/\` scan (ADR-0049/0050). A SECOND Sandbox
# Image is a docker context that travels with the Machine that names it — put the folder beside the
# workflow module and pass \`image: import.meta.resolve("./my-image")\` to \`workspace()\`, and \`jr2 up\`
# finds it by walking the registered Machines. \`image\` also takes a registry REF (anything that is
# not a \`file:\` URL) for an image you baked and host yourself, which jr2 never builds. This instance
# builds it once a registered Machine composes a Sandbox (a \`workspace()\` with \`repos\`).

FROM node:24-slim

RUN apt-get update \\
  && apt-get install -y --no-install-recommends git ca-certificates \\
  && rm -rf /var/lib/apt/lists/*

# Your agents' toolchain goes here — compilers, CLIs, language servers, dotfiles.
`;

const GITIGNORE = `# Runtime state the orchestrator writes under the instance root (ADR-0009): the sqlite snapshot store
# and the dev server's live address. Never checked in.
.jr2/
node_modules/

# Deployment-varying values + creds this instance's jr2.config.ts reads from the environment; the
# \`jr2\` CLI loads this file automatically (ADR-0019). Never checked in.
.env
`;

const PING_TS = `// The simplest jr2 workflow: no Agent, no Workspace, no data plane at all. A Machine is free to "just
// respond to the request" with a plain actor (ADR-0001: a worktree is one piece a coding Machine bolts on) —
// this is that case, and the one workflow that runs end-to-end on a fresh instance before any Sandbox /
// Harness infrastructure exists. Filename \`ping.ts\` → workflow "ping".
//
// Shape: take the run input, invoke a plain \`fromPromise\` actor, fold its result into context, finish.
// \`jr2 run ping --input '{"message":"hi"}'\` → the run reaches \`done\` and \`jr2 status\` shows the reply.
//
// Module contract (ADR-0011/0015): one named export — \`machine\`. ping takes no workflow event and
// declares no door, so plain xstate \`setup()\` is enough. A Machine with a door (a zod \`input\` on
// \`createMachine\`, ADR-0033) uses \`jr2Setup\`, also when it takes no event: then it leaves out
// \`events\`, as in \`jr2Setup()\`. \`setup()\` does not read that \`input\`, so \`jr2 up\` refuses a
// zod \`input\` on a Machine that \`setup()\` made.
//
// The next step is a Machine the kit already ships (ADR-0054). \`@jr2/machines\` exports \`task\` — one
// prompt, one Workspace, one human says done — and a Workflow is only the name an Instance
// registers a Machine under, so the whole of \`workflows/task.ts\` is:
//
//   import { customize } from "@jr2/orchestrator";
//   import { task } from "@jr2/machines";
//
//   export const machine = customize(task, {
//     repos: { target: { url: "https://github.com/you/repo.git" } },
//     agents: { coder: { model: "anthropic/claude-haiku-5-5" } },
//   });
//
// A packaged Machine leaves the parts it cannot honestly fill OPEN: it does not know your
// repository and cannot pay for your model. \`jr2 up\` refuses an Open part nobody bound and prints
// the \`customize\` line that binds it, so forgetting one stops the converge instead of spending
// money on a model you never chose. Add \`@jr2/machines\` to this folder's dependencies when you
// write that file. \`ping\` stays Agent-free on purpose: it is the workflow that runs before any
// model provider, Harness, or Sandbox exists.

import { setup, assign, fromPromise } from "xstate";

type Input = { message?: string };
type Ctx = { message: string; reply?: string };

export const machine = setup({
  types: {} as { context: Ctx; input: Input },
  actors: {
    // A plain actor — no Harness, no Sandbox. Stands in for any non-Agent compute a workflow runs.
    respond: fromPromise<string, { message: string }>(async ({ input }) => \`pong: \${input.message}\`),
  },
}).createMachine({
  id: "ping",
  context: ({ input }) => ({ message: input.message ?? "ping" }),
  initial: "responding",
  states: {
    responding: {
      invoke: {
        src: "respond",
        input: ({ context }) => ({ message: context.message }),
        onDone: { target: "done", actions: assign({ reply: ({ event }) => event.output }) },
      },
    },
    done: { type: "final" },
  },
});
`;
