// The `command` Effect (ADR-0067): `command(argv)`, an actor slot that runs one program in the
// Workspace's Sandbox. It binds `commandWith` (effect.ts) to the real exec port of the Harness wire.

import {
  commandWith,
  type Arg,
  type CommandOptions,
  type EffectLogic,
  type CommandInput,
  type CommandOutput,
  type EnvOpenParts,
  type OpenCommandInput,
} from "./effect.ts";
import type { OpenOf, OpenEffect } from "./open-effect.ts";
import type { open } from "../turns/open.ts";
import { createExecPort } from "../turns/harness-client.ts";
import { harnessWireOf } from "../turns/harness-transport.ts";

/**
 * Make a `command` Effect: an actor slot that runs one program in the Workspace's Sandbox when a
 * state invokes it. Put it under `actors` and invoke it by its key: `actors: { tests:
 * command(["node", "--test"]) }`, then `invoke: { src: "tests", onDone: … }`.
 *
 * `argv` is a list, never shell text: each entry is one argument. An `arg("name")` entry is filled
 * from the invoke's `input` (`input: { name: "…" }`), as one argument whatever its text. To use a
 * shell, write it: `["sh", "-c", "…"]`.
 *
 * Where it runs:
 * - With no Effect secret in `env`, in the enclosing Workspace's Sandbox, beside the Agent. It runs
 *   in the Worktree that `worktree` of the invoke's input names, or in `/work` in a Workspace with
 *   no Repo Slot. The Agent's Working tools also run there.
 * - With an Effect secret in `env`, in a Command pod of that Workspace, which the Effector of its
 *   Custodian drives, against a commit of the branch. This is the branch tip when it starts, or
 *   with `pin: true` the commit that the invoke's `input.sha` names. The output then says
 *   `dirty: true` when the Worktree held edits that the command did not see.
 *
 * Every outcome is output for `onDone`, never an error: `{ outcome: "exited", code, tail }`,
 * `{ outcome: "timeout", tail }`, `{ outcome: "killed", signal, tail }`, or `{ outcome: "unknown",
 * reason }` when jr2 cannot know what happened. `tail` is the end of the output stream.
 *
 * After an Orchestrator restart:
 * - A command with no Effect secret in `env` never runs twice. jr2 attaches to it again, or settles
 *   `unknown`.
 * - A command with an Effect secret in `env` runs again, in a new Command pod, when the Effector no
 *   longer holds it. It runs against the same commit. If jr2 has no commit for it, it settles
 *   `unknown`.
 *
 * When the state exits, the command stops: jr2 kills its process group. `onError` is only for a
 * Machine or config defect.
 *
 * It refuses, when you call it:
 * - an empty `argv`: `command(argv): argv is a non-empty list — each entry one argument, never
 *   shell text`
 * - an entry that is not a string or `arg()`: `command(argv): an argv entry is a string or
 *   arg("name"), got <entry>`
 * - a `timeout` that is not a positive duration: `command: timeout "<timeout>" is not a positive
 *   duration (like "90s", "10m", "1h")`
 * - an `env` name that is not a variable name, or `PATH`, `HOME` or `TMPDIR`: ``command(argv, {
 *   env }): "<name>" is not a variable the author sets — PATH, HOME and TMPDIR are the Effector's
 *   (ADR-0067)``
 * - `pin: true` with no Effect secret in `env`: ``command(argv, { pin: true }) names no secret in
 *   its env: `pin` chooses the commit a credentialed command runs against in a Command pod, and a
 *   command that names no secret runs in the live Worktree (ADR-0067) — name its secret,
 *   command(argv, { env: { NAME: secret("x") }, pin: true }), or drop `pin` ``
 *
 * And when it starts, with no Effect secret in `env`:
 * - outside a `workspace()`: `command "<slot>" runs in the Sandbox of a Workspace, and
 *   its state is not inside a workspace() — invoke it from a Workspace's body (ADR-0067)`
 * - no `worktree` under Repo Slots: `` command "<slot>" runs under a Workspace with Repo Slots
 *   (<slots>) and its input names no `worktree`: say which, a Worktree that a cut gave or
 *   `<slot>/default` ``
 * - an `arg()` with no string in `input`: `command "<slot>": argv slot <<name>> has no string
 *   value in its input (got <type>) — map it in the invoke's input`. The angle brackets around the
 *   arg's name are in the text: `argv slot <file>`. `<type>` is `nothing` when `input` has no such
 *   field, or the type of its value, such as `number`.
 *
 * And when it starts, with an Effect secret in `env`:
 * - outside a `workspace()`: `command "<slot>" runs in the Effector of a Workspace's Custodian, and
 *   its state is not inside a workspace() — invoke it from a Workspace's body (ADR-0067)`
 * - a Workspace with no Repo Slot: `command "<slot>" runs under a Workspace with no Repo Slot: a
 *   command with an Effect secret runs against one commit of a Repo Slot's branch, and there is
 *   none — declare a Repo Slot, or name no secret in its env, and it runs in /work beside the Agent
 *   (ADR-0051)`. `jr2 up` refuses it first, with the same reason
 * - a `worktree` that no cut made in this Sandbox: the output is `exited` 127, with `no cut made
 *   <path> in this Sandbox: cut it with worktree()` in its tail. A detached Worktree gets the same
 *   form
 * - `pin: true` and an `input.sha` that is not a full commit id: `command "<slot>" (pin): its
 *   input's sha is not a full commit id`
 * - an `arg()` with no string in `input`: the same text as above.
 *
 * @param argv - The program and its arguments: strings and `arg("name")` entries. Or `open`, in a
 *   Machine that you publish as a package, for the Instance that registers it to bind with
 *   `customize()`.
 * @param options - Optional. `timeout`: `"90s"`, `"10m"` or `"1h"`, default
 *   `"10m"`; when it expires, the output is `timeout`. `tail`: how many characters of the end of
 *   the output stream to keep, default 4096. `env`: environment variables. Each value is
 *   `secret("name")` for the value of an Effect secret, or `secret("name").path` for the path of a
 *   file that holds it. `pin`: `true` to run against the commit in `input.sha`. Use `pin` only
 *   with an Effect secret in `env`.
 * @returns The actor logic of the Effect's slot. Its output is a `CommandOutput`.
 *
 * @example
 * ```ts
 * import { z } from "zod";
 * import {
 *   arg,
 *   command,
 *   fail,
 *   isReady,
 *   jr2Setup,
 *   workspace,
 *   worktree,
 *   type Workspaced,
 * } from "@jr2/orchestrator";
 *
 * const runInput = z.object({ branch: z.string() });
 * type BodyInput = Workspaced<z.infer<typeof runInput>, "app">;
 *
 * const testTree = (context: BodyInput) => `${context.workspace.repos.app}/test` as const;
 *
 * const body = jr2Setup({
 *   types: {} as { input: BodyInput; context: BodyInput },
 *   actors: {
 *     cut: worktree(),
 *     tests: command(["node", "--test", arg("file")], { timeout: "5m" }),
 *     fail: fail(),
 *   },
 * }).createMachine({
 *   id: "check",
 *   context: ({ input }) => input,
 *   on: { "workspace.lost": ".lost" },
 *   initial: "cutting",
 *   states: {
 *     cutting: {
 *       invoke: {
 *         src: "cut",
 *         input: ({ context }) => ({ path: testTree(context), branch: context.branch }),
 *         onDone: [{ guard: ({ event }) => isReady(event.output), target: "testing" }, { target: "notCut" }],
 *       },
 *     },
 *     testing: {
 *       invoke: {
 *         src: "tests",
 *         input: ({ context }) => ({ file: "test/greet.test.js", worktree: testTree(context) }),
 *         onDone: [
 *           {
 *             guard: ({ event }) => event.output.outcome === "exited" && event.output.code === 0,
 *             target: "passed",
 *           },
 *           { target: "failed" },
 *         ],
 *       },
 *     },
 *     passed: { type: "final" },
 *     // Not final states: each one fails the run, and the run ends `failed`.
 *     failed: { invoke: { src: "fail", input: { reason: "the test did not pass" } } },
 *     notCut: { invoke: { src: "fail", input: { reason: "the Worktree was not cut" } } },
 *     lost: { invoke: { src: "fail", input: { reason: "the Sandbox is gone" } } },
 *   },
 * });
 *
 * export const machine = workspace(body, {
 *   input: runInput,
 *   repos: { app: "https://github.com/you/app.git" },
 * });
 * ```
 *
 * @see docs/concepts/effects.md
 * @see docs/guides/run-a-command-or-call-a-url.md
 * @see docs/reference/decisions/0067-an-effect-is-an-actor-slot-and-runs-at-most-once-unless-marked-idempotent.md
 * @see docs/reference/decisions/0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md
 */
export function command<const A extends readonly (string | Arg)[], const Opt extends CommandOptions = CommandOptions>(
  argv: A,
  options?: Opt,
): EffectLogic<CommandInput<A, Opt["pin"], Opt>, CommandOutput> & OpenOf<EnvOpenParts<Opt>>;

/**
 * Make a `command` Effect whose argv is Open: `command(open, options)`, in a Machine that you
 * publish as a package. The Instance that registers the Machine binds the argv one time:
 * `customize(machine, { effects: { <slot>: { argv } } })`. {@link command} tells the rest, and
 * what it refuses.
 *
 * @param argv - `open`.
 * @param options - Optional. The same options as for a written argv.
 * @returns The actor logic of the Effect's slot. Its output is a `CommandOutput`.
 *
 * @see docs/guides/bind-open-parts.md
 * @see docs/reference/decisions/0054-the-kit-ships-machines-and-a-shipped-machine-leaves-its-parts-open.md
 */
export function command<const Opt extends CommandOptions = CommandOptions>(
  argv: typeof open,
  options?: Opt,
): EffectLogic<OpenCommandInput<Opt["pin"], Opt>, CommandOutput> & OpenEffect<"argv" | EnvOpenParts<Opt>>;
export function command(
  argv: readonly (string | Arg)[] | typeof open,
  options: CommandOptions = {},
  // The implementation of the overloads above: each one states the input type.
): EffectLogic<any, CommandOutput> {
  // THE authoring surface for a `command` Effect (ADR-0067). `argv` is never shell text — an
  // `arg("x")` entry is ONE argument, filled from the invoke's input — and `sh -c` is the author's
  // explicit choice. Bound to the real exec port here; `commandWith` in effect.ts is the seam the
  // unit tests share.
  //
  // An Open argv (ADR-0054) is the composer's to bind with `customize()`; see open-effect.ts.
  return commandWith(
    (endpoint, pinned) => createExecPort({ baseUrl: endpoint, ...harnessWireOf(pinned) }),
    argv as readonly (string | Arg)[],
    options,
  );
}
