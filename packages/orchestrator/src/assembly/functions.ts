// The Scripts and the Queries of the loaded Workflows (ADR-0090): why one of them cannot run, and what a person sees of
// each one before a run. Both read the plain data of the Machines, so they run no function.

import type { JR2Config } from "../config/config.ts";
import { isStdioServer } from "../config/config.ts";
import { addressFaults } from "../authoring/function-address.ts";
import {
  placedEffectsOf,
  routeText,
  workspacePodsOf,
  type CarriedEffect,
  type CarriedQuery,
  type CarriedScript,
  type WorkspacePod,
} from "../authoring/parts.ts";
import { needsASlot, targetText } from "../effects/effect.ts";
import type { LoadedWorkflow } from "./assembly-checks.ts";

/** Two slots of one name are two slots, and so is one slot that two routes reach. */
const keyOf = (effect: CarriedEffect): string => JSON.stringify([effect.route, effect.name]);

/** The Workspace of each Script that one encloses, by the key of the Script. */
function workspacesOfScripts(workflow: LoadedWorkflow): Map<string, WorkspacePod> {
  return new Map(
    workspacePodsOf(workflow.machine).flatMap((pod) =>
      (pod.scripts ?? []).map((script) => [keyOf(script), pod] as const),
    ),
  );
}

/** The Node class of each Workspace that has a Script, each one time, and undefined for the Instance's own selection: the
 * selections for which jr2 holds ready script pods (ADR-0052). Empty: no Workflow has a Script. */
export function scriptNodeClasses(workflows: readonly LoadedWorkflow[]): (string | undefined)[] {
  const pods = workflows.flatMap(({ machine }) => workspacePodsOf(machine));
  return [...new Set(pods.filter((pod) => pod.scripts !== undefined).map((pod) => pod.nodeClass))];
}

/**
 * Why a Script or a Query of these Workflows cannot run, one line for each fault: a Script with no Workspace around it, a
 * pinned Script in a Workspace with no Repo Slot (ADR-0051), and a Script or a Query with no address, which no pod could
 * find. Only a registered Machine tells the first two: a body is a Machine of its own before `workspace()` encloses it.
 *
 * The line text follows `refusing: ` in `jr2 up`'s output; the prefix is the caller's.
 */
export function functionRefusals(workflows: readonly LoadedWorkflow[]): string[] {
  const lines: string[] = [];
  for (const workflow of workflows) {
    const say = (fault: string): void => void lines.push(`workflow "${workflow.name}": ${fault}`);
    const workspaces = workspacesOfScripts(workflow);
    for (const effect of placedEffectsOf(workflow.machine)) {
      if (effect.kind !== "script") continue;
      const who = `script "${effect.name}"${routeText(effect.route)}`;
      const pod = workspaces.get(keyOf(effect));
      if (pod === undefined) {
        say(
          `${who} is in no Workspace, and a Script starts its programs in the Sandbox of one — invoke it from the body ` +
            "of a workspace(); a function that only reads from a service is a Query, which needs none (ADR-0090)",
        );
        continue;
      }
      const why = pod.noSlot ? needsASlot("script", effect) : undefined;
      if (why !== undefined) say(`${who} runs in a Workspace that has no Repo Slot: ${why} (ADR-0051, ADR-0090)`);
    }
    for (const fault of addressFaults(workflow.machine, `workflows/${workflow.name}.ts`)) say(fault);
  }
  return lines;
}

/** Where a slot is: its Workflow, its key, and the `customize()` route to its Machine, `undefined` below a Machine that a
 * state invokes with no key. The read of a look is `<slot>.look`, and that of a Source is `read`. */
type SlotView = { workflow: string; slot: string; path: readonly string[] | undefined };

/** What a person sees of a Script before a run. */
export type ScriptView = SlotView & {
  kind: "script";
  /** The `customize()` route to its `workspace()`, and whether that one has no Repo Slot. Absent: no Workspace encloses
   * the Script, which {@link functionRefusals} refuses. */
  workspace?: { path: readonly string[] | undefined; noSlot: boolean };
  /** Its programs run in a Command pod on the commit of the input. */
  pin: boolean;
  /** jr2 runs it again after a loss. */
  idempotent: boolean;
  timeoutMs: number;
};

/** One call of a Query. `host` has the port when it is not that of the scheme. */
export type QueryCallView = {
  /** Its name in `uses`. */
  name: string;
  /** Its host. Absent for an `mcp` whose server the config does not have. */
  host?: string;
  /** The names of the secrets that its Effector adds to it. */
  secrets: string[];
  /** The definition has `reads: true`: what the function sends could write, and only the author says that it does not. The
   * text says what the function chooses, and what to do. */
  reads?: string;
} & ({ kind: "http"; method: string } | { kind: "mcp"; op: "call" | "read" | "prompt"; server: string; tool?: string });

/** What a person sees of a Query before a run. */
export type QueryView = SlotView & {
  kind: "query";
  timeoutMs: number;
  maxCalls: number;
  /** The hosts, the HTTP methods and the names of the secrets of all its calls, each one time. */
  hosts: string[];
  methods: string[];
  secrets: string[];
  /** Each call, by its name in `uses`. Those with `reads` are for a line of their own. */
  calls: QueryCallView[];
};

/** The Scripts and the Queries of these Workflows as data, for the lines of `jr2 up` (ADR-0090): one entry for each slot
 * at each route. `config` gives the host and the secret of an `mcp` server, which no Machine names (ADR-0079). */
export function functionViews(
  workflows: readonly LoadedWorkflow[],
  config: JR2Config | undefined,
): (ScriptView | QueryView)[] {
  return workflows.flatMap((workflow) => {
    const workspaces = workspacesOfScripts(workflow);
    return placedEffectsOf(workflow.machine).flatMap((effect): (ScriptView | QueryView)[] => {
      if (effect.kind === "script") return [scriptView(workflow.name, effect, workspaces.get(keyOf(effect)))];
      if (effect.kind === "query") return [queryView(workflow.name, effect, config)];
      return [];
    });
  });
}

function scriptView(workflow: string, script: CarriedScript, pod: WorkspacePod | undefined): ScriptView {
  const { name, path, pin, idempotent, timeoutMs } = script;
  return {
    kind: "script",
    workflow,
    slot: name,
    path,
    ...(pod ? { workspace: { path: pod.path, noSlot: pod.noSlot === true } } : {}),
    pin,
    idempotent,
    timeoutMs,
  };
}

function queryView(workflow: string, query: CarriedQuery, config: JR2Config | undefined): QueryView {
  const { name, path, timeoutMs, maxCalls } = query;
  const calls = Object.entries(query.uses).map(([call, parts]) => callView(call, parts, config));
  const once = (all: string[]): string[] => [...new Set(all)];
  return {
    kind: "query",
    workflow,
    slot: name,
    path,
    timeoutMs,
    maxCalls,
    hosts: once(calls.flatMap(({ host }) => host ?? [])),
    methods: once(calls.flatMap((call) => (call.kind === "http" ? call.method : []))),
    secrets: once(calls.flatMap(({ secrets }) => secrets)),
    calls,
  };
}

const ONLY_READS = "give it a token that can only read";

function callView(name: string, parts: CarriedQuery["uses"][string], config: JR2Config | undefined): QueryCallView {
  if (parts.kind === "http") {
    return {
      name,
      kind: "http",
      method: parts.method,
      host: new URL(targetText(parts)).host,
      secrets: [...parts.secrets],
      ...(parts.reads ? { reads: `the function chooses the body of this ${parts.method}: ${ONLY_READS}` } : {}),
    };
  }
  const server = config?.mcp?.[parts.server];
  const remote = server === undefined || isStdioServer(server) ? undefined : server;
  const url = remote !== undefined && URL.canParse(remote.url) ? new URL(remote.url) : undefined;
  return {
    name,
    kind: "mcp",
    op: parts.op,
    server: parts.server,
    ...(parts.tool !== undefined ? { tool: parts.tool } : {}),
    ...(url ? { host: url.host } : {}),
    secrets: remote?.secret === undefined ? [] : [remote.secret],
    ...(parts.reads ? { reads: `the function chooses the arguments of this tool: ${ONLY_READS}` } : {}),
  };
}
