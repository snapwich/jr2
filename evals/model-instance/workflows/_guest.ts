// The @model tier's guest harness axis (ADR-0066, ADR-0086): one switch, read from the profile copy
// (`_profile.ts`), that gives the claim workflows' seats Claude Code as their guest harness. The
// claims stay the same workflows, with the same prompts and the same measures; only a Menu-only
// seat's definition changes (below), and with it its standing Briefing. Off the axis, each
// helper here gives back what it was given, so a run of jr2's own engine runs the same Machines as
// before.
//
// A guest harness runs in the Agent's Sandbox, so the axis changes the seats:
//
//   - `guestAgent` names the guest harness in a definition. A Menu-only seat (`workspace: "none"`)
//     has no Sandbox, and `jr2 up` refuses a guest harness on it (ADR-0086, ADR-0031); on the axis
//     it becomes a `"read"` seat, with instructions that say what the seat has.
//   - `guestWorkspace` runs a Menu-only claim's Machine in a `workspace()` with no Repo Slot, where
//     its seat's Turns run in the Sandbox, in `/work` (ADR-0051).
//   - `guestImage` gives a claim's `workspace()` the Sandbox Image with `claude` (`images/claude-code`):
//     the user installs `claude` in the Sandbox Image, and jr2 does not bring it (ADR-0086).
//
// Only the seats that the `@claude-code` scenarios measure take the axis. Each other seat stays on
// jr2's engine: a Menu-only seat inside a claim's Workspace (`ticket`'s planner), and the reviewer,
// whose picks must be its own (ADR-0086's consequence: Workspace code can act as an Agent with a
// guest harness while its Turn is open, and the coder's code is in the reviewer's Sandbox).
//
// `_`-prefixed, so workflow discovery skips it: this module is imported, never registered.

import type { z } from "zod";
import { assign, type AnyStateMachine } from "xstate";
import {
  fail,
  jr2Setup,
  workspace,
  type AgentDefinition,
  type HostInjectedInput,
  type Workspaced,
} from "@jr2/orchestrator";
import { profile } from "./_profile.ts";

/** The guest harness of the tier's seats, or `undefined` for jr2's own engine. */
export const GUEST_HARNESS = profile.guestHarness;

/** The Sandbox Image with `claude` at the version that ADR-0086 measured (`images/claude-code`). */
const GUEST_IMAGE = import.meta.resolve("../images/claude-code");

/**
 * The definition with the axis's guest harness, or the definition as it is off the axis. A Menu-only
 * definition becomes a `"read"` seat, whose instructions are `inSandbox`: the definition's own say
 * that the seat has no files and no shell, which is false in a Sandbox.
 */
export function guestAgent(definition: AgentDefinition, inSandbox?: string): AgentDefinition {
  if (GUEST_HARNESS === undefined) return definition;
  if (definition.workspace !== "none") return { ...definition, guestHarness: GUEST_HARNESS };
  if (inSandbox === undefined)
    throw new Error("a Menu-only seat on the guest harness axis needs the instructions of its seat in a Sandbox");
  return { ...definition, workspace: "read", instructions: inSandbox, guestHarness: GUEST_HARNESS };
}

/** The `image` option of a claim's `workspace()`: the image with `claude` on the axis, none off it
 * (the Instance's `images/default`). */
export function guestImage(): { image?: string } {
  return GUEST_HARNESS === undefined ? {} : { image: GUEST_IMAGE };
}

/** The run input of a claim's Machine, with the handles of the Workspace around it. */
type SeatInput = Workspaced<Record<string, unknown> & HostInjectedInput, never>;
type SeatContext = SeatInput & { output?: unknown };

/**
 * A Menu-only claim's Machine, as the axis runs it: off the axis the Machine itself; on it, the
 * Machine invoked in the body of a `workspace()` with no Repo Slot and the image with `claude`. The
 * door moves to the `workspace()`, and the body gives the claim the run input. The claim's output is
 * the run's output, as the `workspace()` forwards a body's; a Failure of the claim goes up and fails the run,
 * as it does at the root. A lost Sandbox fails the run with the outcome `lost`.
 */
export function guestWorkspace(claim: AnyStateMachine, door: z.ZodObject): AnyStateMachine {
  if (GUEST_HARNESS === undefined) return claim;
  const body = jr2Setup({
    types: {} as { context: SeatContext; input: SeatInput; output: unknown },
    actors: { claim, fail: fail() },
  }).createMachine({
    id: `${claim.id}-in-sandbox`,
    context: ({ input }) => input,
    on: { "workspace.lost": ".lost" },
    initial: "running",
    states: {
      running: {
        invoke: {
          src: "claim",
          // The claim's door does not name the handles: it gets the run input alone.
          input: ({ context }: { context: SeatContext }) => {
            const { workspace: _handles, output: _output, ...run } = context;
            return run;
          },
          onDone: { target: "done", actions: assign({ output: ({ event }) => event.output }) },
        },
      },
      done: { type: "final" },
      lost: {
        invoke: { src: "fail", input: { reason: "the Sandbox was lost", detail: { outcome: "lost" } } },
      },
    },
    output: ({ context }: { context: SeatContext }) => context.output,
  });
  return workspace(body, { input: door, image: GUEST_IMAGE }) as AnyStateMachine;
}
