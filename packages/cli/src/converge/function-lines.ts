// What `jr2 up` and `jr2 check` print of the Scripts and the Queries of an Instance (ADR-0090), from the data that the
// Orchestrator's walk gives (`functionViews`): the lines under `effects:`, and the line of the pool of ready script pods.
// Pure, so that a test holds each form.

import {
  functionBounds,
  scriptNodeClasses,
  type JR2Config,
  type LoadedWorkflow,
  type QueryView,
  type ScriptView,
} from "@jr2/orchestrator/internal";

/**
 * The lines of the Scripts and the Queries, each one with no indent. A Script has its Workspace, and whether it is pinned and
 * idempotent. A Query has its hosts, its methods and the names of its secrets, and then a line for each call with
 * `reads: true`: such a call could write, only the author says that it does not, and the function chooses what it sends.
 */
export function functionLines(views: ReadonlyArray<ScriptView | QueryView>): string[] {
  return views.flatMap((view) => (view.kind === "script" ? [scriptLine(view)] : queryLines(view)));
}

const quoted = (names: readonly string[]): string => names.map((n) => `"${n}"`).join(", ");
const secretsText = (names: readonly string[]): string => (names.length ? `secrets ${quoted(names)}` : "no secret");
/** The slot, and the `customize()` route to its Machine, as each other line of `effects:` has them. */
const slotText = ({ slot, path }: ScriptView | QueryView): string =>
  `${slot}${path?.length ? ` (on ${path.map((k) => `"${k}"`).join(" → ")})` : ""}`;

function scriptLine(view: ScriptView): string {
  const where = view.workspace;
  const workspace =
    where === undefined
      ? "no Workspace"
      : where.path === undefined
        ? "the Workspace of a Machine that a state invokes with no key"
        : where.path.length === 0
          ? "the Workspace of the Workflow"
          : `the Workspace ${where.path.map((k) => `"${k}"`).join(" → ")}`;
  const seat = view.pin ? `a Command pod of ${workspace}, pinned, no secret` : `the Sandbox of ${workspace}`;
  return (
    `${slotText(view)}: script — ${view.timeoutMs / 1000}s, in a script pod, its programs in ${seat}` +
    (view.idempotent ? ", idempotent" : "")
  );
}

function queryLines(view: QueryView): string[] {
  const ops = view.calls.flatMap((c) => (c.kind === "mcp" ? [`mcp ${c.op}`] : []));
  const methods = [...view.methods, ...new Set(ops)].join(", ");
  return [
    `${slotText(view)}: query — ${view.timeoutMs / 1000}s, in a query pod, ${methods} to ${view.hosts.join(", ")}, ` +
      secretsText(view.secrets),
    ...view.calls.flatMap((call) => {
      if (call.reads === undefined) return [];
      const what = call.kind === "http" ? `http ${call.method}` : `mcp call ${call.server}/${call.tool ?? "?"}`;
      const to = call.host !== undefined ? ` to ${call.host}` : "";
      return [`  ${view.slot}.${call.name}: ${what}${to}, reads: true, ${secretsText(call.secrets)} — ${call.reads}`];
    }),
  ];
}

/** How many ready script pods the Instance holds, for each selection that a Workspace with a Script has (ADR-0052), or
 * undefined when no Workflow has a Script. */
export function readyScriptPodsLine(
  workflows: readonly LoadedWorkflow[],
  config: JR2Config | undefined,
): string | undefined {
  const classes = scriptNodeClasses(workflows);
  if (classes.length === 0) return undefined;
  const { readyScriptPods } = functionBounds(config?.functions);
  const sizes = classes.map((nodeClass) => {
    const size = readyScriptPods(nodeClass);
    const of = nodeClass === undefined ? "the Instance's own nodes" : `the Node class "${nodeClass}"`;
    return `${size} for ${of}${size === 0 ? " (each Script there waits for a new pod)" : ""}`;
  });
  return `functions: ready script pods: ${sizes.join(", ")} (functions.readyScriptPods, ADR-0052)`;
}
