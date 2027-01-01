// The end of the programs of an Effect whose state exited (ADR-0067, ADR-0090). The state goes on at once, and the row of the
// Effect says `aborted`. The programs end after that, and jr2 can stop before they did. So the row keeps where they are
// (`left`) until their end is done, and the restore of the run ends them one time.

import { errorOf, orchestratorLine } from "../lib/log.ts";
import type { ExecPortFactory } from "../turns/exec-port.ts";
import { createExecPort } from "../turns/harness-client.ts";
import { harnessWireOf } from "../turns/harness-transport.ts";
import type { boundRun } from "../turns/registration.ts";
import { programsGone, type ProgramsLeft } from "./effect.ts";
import type { EffectorPortFactory } from "./effector-wire.ts";
import { keptWithin } from "./exec-drive.ts";
import { endFunction } from "./function-run.ts";
import { effectorTargetOf, sandboxEffectorPort } from "./sandbox-effect.ts";
import { scriptsClientOf, type ScriptsPortFactory } from "./scripts-client.ts";

type Binding = NonNullable<ReturnType<typeof boundRun>>;

/** The ways to the programs. A test gives its own. */
export type ProgramPorts = {
  readonly exec: ExecPortFactory;
  readonly effector: EffectorPortFactory;
  readonly scripts: ScriptsPortFactory;
};

const REAL: ProgramPorts = {
  exec: (endpoint, pinned) => createExecPort({ baseUrl: endpoint, ...harnessWireOf(pinned) }),
  effector: sandboxEffectorPort,
  scripts: scriptsClientOf,
};

/** How long a restore tries to end the programs of one row. A seam for the tests. */
export const PROGRAM_END_TIMING = { withinMs: 60_000, againMs: 500 };

/** End the programs that the rows of a restored run leave, and the function of a Script with them. Each row gets one try,
 * which has a bound: after it the programs have their own timeout. */
export async function endProgramsLeft(
  binding: Binding,
  left: ReadonlyArray<readonly [string, ProgramsLeft]>,
  ports: ProgramPorts = REAL,
): Promise<void> {
  await Promise.all(
    left.map(async ([effect, where]) => {
      try {
        if (where.in === "sandbox") await endInSandbox(binding, where, ports);
        else await endInCommandPod(binding, effect, where, ports);
      } catch (err) {
        // The Sandbox went during the try, with each program in it: nothing failed.
        const row = binding.effectRow?.(effect);
        if (row?.state === "aborted" && row.left === undefined) return;
        console.error(
          orchestratorLine("program-end-failed", ["run", binding.runId], ["effect", effect], ["error", errorOf(err)]),
        );
      }
      // A host that parks the run again leaves the row as it is: the next restore tries again.
      if (!binding.hostStopping && !binding.functions?.stopping.aborted) programsGone(binding, effect);
    }),
  );
}

async function endInSandbox(
  binding: Binding,
  { endpoint, placement, exec, cut, object }: Extract<ProgramsLeft, { in: "sandbox" }>,
  ports: ProgramPorts,
): Promise<void> {
  const port = ports.exec(endpoint, binding.harnessPinned?.(placement));
  const kept = keptWithin(() => (cut ? port.kill(exec) : port.endCalls(exec)), PROGRAM_END_TIMING.withinMs);
  const [programs, fn] = await Promise.all([
    kept,
    object === undefined ? undefined : endInScriptPod(binding, object, exec).then(() => undefined, errorOf),
  ]);
  const faults = [
    ...(programs ? [] : [`the Harness of "${placement}" did not take the end of its programs`]),
    ...(fn === undefined ? [] : [`the script pod "${object}" did not take the end of the function: ${fn}`]),
  ];
  if (faults.length > 0) throw new Error(faults.join("; "));
}

/** The script pod of a Script with no `pin` serves the next Scripts of its Workspace, so it stays and only the function
 * ends. An Orchestrator that has no cluster has no such pod. */
async function endInScriptPod(binding: Binding, object: string, id: string): Promise<void> {
  const { functions } = binding;
  if (functions === undefined) return;
  const signal = AbortSignal.any([AbortSignal.timeout(PROGRAM_END_TIMING.withinMs), functions.stopping]);
  await endFunction(functions.runner, object, id, signal);
}

async function endInCommandPod(
  binding: Binding,
  effect: string,
  { sandbox, script }: Extract<ProgramsLeft, { in: "command-pod" }>,
  ports: ProgramPorts,
): Promise<void> {
  const signal = AbortSignal.timeout(PROGRAM_END_TIMING.withinMs);
  const what = script === undefined ? "a command" : "a Script";
  const stop = async (): Promise<void> => {
    const target = await effectorTargetOf(binding, sandbox, what, signal);
    if (target === undefined) throw signal.reason;
    if (script === undefined) await ports.effector(target).stop(effect, signal);
    else await ports.scripts(target).end(script, signal);
  };
  const stopped = await stop().then(() => undefined, errorOf);
  // The operator deletes the pod with its object, and each program is in that pod.
  const pods = binding.commandPods;
  if (pods === undefined) {
    if (stopped !== undefined) throw new Error(stopped);
    return;
  }
  for (;;) {
    try {
      await pods.release(effect);
      return;
    } catch (err) {
      if (signal.aborted) throw new Error(`${errorOf(err)}${stopped === undefined ? "" : `; ${stopped}`}`);
      await new Promise((resolve) => setTimeout(resolve, PROGRAM_END_TIMING.againMs));
    }
  }
}
