// `jr2 cluster prove` (ADR-0089): run each Trial on each node, for each RuntimeClass of the cluster's record, and write
// the Proofs. The Trial of a query pod runs one time on each node, because such a pod names no RuntimeClass. It installs
// nothing and asks nothing. With `operator.manage: false`, `jr2 up` writes no Proof, so the cluster's admin runs this
// command. `jr2 cluster init` ends with the same step ({@link proveNodes}).
//
// The exit code is 0 when at least one node can serve a Sandbox, at least one can serve a query pod, and the operator's bound
// holds. It is the rule of `jr2 up`, which leaves out a node that fails and refuses only when no node is left. So a node
// that fails beside one that serves is no failure of the command: the last lines name the nodes that serve, and then the
// ones that are left out. A node with `work` at `group` serves the Sandbox of a Workspace with no Repo Slot, so it serves,
// and the line names it. A bound whose policy is not on the cluster was not tried, and does not count.
//
// A lower Level is for the whole cluster, so the command offers one only when no node can serve a Sandbox.

import { clusterNodes } from "./cluster-images.ts";
import { readClusterRecord, runtimeClassesOf, type ClusterRecord } from "./converge/cluster-record.ts";
import { OPERATOR_NAMESPACE } from "./converge/deploy.ts";
import { KATA_RECORD, recordNodes, type NodeRead } from "./converge/node-read.ts";
import { liveUnproven } from "./converge/live-sandboxes.ts";
import type { Excluded, NodeObject } from "./converge/nodes.ts";
import { boundFails, operatorLine, trialOperatorBound } from "./converge/operator-trial.ts";
import { needsOf, QUERY_POD } from "./converge/proofs.ts";
import {
  afterAccept,
  groupOnlyNodes,
  lowerLevelOffers,
  NO_ACL_WORKSPACE,
  nodeStates,
  queryNodes,
  reportLines,
  unservedNodes,
  wasTried,
  type NodeState,
  type Offer,
  type Verdict,
} from "./converge/requirements.ts";
import { ctxOf, pollOpts, saidClass, type PollOpts } from "./converge/short-pods.ts";
import { EACH_TRIAL, recordProofs, runQueryTrials, runTrials, type TrialImages } from "./converge/trials.ts";
import type { KubeAdmin } from "./kube.ts";

export type ProveKube = Pick<
  KubeAdmin,
  | "apply"
  | "create"
  | "createObject"
  | "replace"
  | "getJson"
  | "listJson"
  | "deleteObject"
  | "logs"
  | "execIn"
  | "patchMeta"
  | "label"
  | "dryRunCreate"
>;

export type ClusterProveOpts = {
  /** A label selector of nodes, as `kubectl` takes it. Absent: each node. */
  selector?: string;
  context?: string;
  /** The images of the command's pods, for the nodes of the list. Called only before a pod that runs one. */
  images: (nodes: readonly NodeObject[]) => Promise<TrialImages>;
  log: (line: string) => void;
} & PollOpts;

/** What a node read does, said before each read that no question came before: the read asks nothing, and the one thing
 * that it leaves on a node is the kernel module `vsock_diag` (ADR-0085). */
export const nodeReadNotice = (command: string): string =>
  `${command}: reads each node with a short pod in ${OPERATOR_NAMESPACE} (on the node's network, in its PID namespace, ` +
  `with the node's /dev read-only), and records what it reads in ${OPERATOR_NAMESPACE}/${KATA_RECORD}. On a node whose ` +
  "kernel has vsock, the read loads the kernel module vsock_diag where it is not loaded, as `ss -A vsock` does; the " +
  "module stays until the node restarts. The read changes nothing else on a node (ADR-0085).";

export const excludedLines = (excluded: readonly Excluded[]): string[] =>
  excluded.map((e) => `  left out: ${e.name}: ${e.reason}`);

/** No Instance asks here, so a node counts when it serves the Workspace that needs the least. */
const EACH_KIND = { noAcl: true } as const;

/** What a run of the Trials showed: what holds on each node now for a Sandbox and for a query pod, and the operator's bound. */
export type Proved = { states: readonly NodeState[]; query: readonly NodeState[]; bound: Verdict };

/** Run each Trial on `nodes`, write the Proofs, and print the report, with each live Sandbox on a node that lost a Proof
 * that it needs. The operator's bound is of the cluster and no node's, so its line is in the report alone. */
export async function proveNodes(
  kube: ProveKube,
  opts: {
    nodes: readonly NodeObject[];
    excluded: readonly Excluded[];
    reads: ReadonlyMap<string, NodeRead>;
    record: ClusterRecord;
    images: TrialImages;
    context?: string;
    log: (line: string) => void;
  } & PollOpts,
): Promise<Proved> {
  const ctx = ctxOf(opts.context);
  const bound = await trialOperatorBound(kube, { ...ctx, ...pollOpts(opts) });
  const at = new Date((opts.now ?? Date.now)()).toISOString();
  const tried = await runTrials(kube, { ...opts, tried: EACH_TRIAL, at });
  const { nodes, reads, log } = opts;
  tried.push(
    ...(await runQueryTrials(kube, { ...ctx, ...pollOpts(opts), nodes, reads, image: opts.images.harness, log })),
  );
  const all = nodeStates(await recordProofs(kube, { nodes, results: tried, record: opts.record, at, ...ctx }), at);
  const states = all.filter((s) => s.runtimeClass !== QUERY_POD);
  const query = all.filter((s) => s.runtimeClass === QUERY_POD);
  const also = [operatorLine(bound)];
  const report = { record: opts.record, states, what: "node", docker: "tried", ...EACH_KIND, also } as const;
  for (const line of reportLines({ ...report, query: { states: query, workflows: [] } })) opts.log(line);
  for (const line of excludedLines(opts.excluded)) opts.log(line);
  const live = { record: opts.record, nodes: opts.nodes, states, otherNodes: false, ...ctx };
  for (const line of await liveUnproven(kube, live)) opts.log(line);
  return { states, query, bound };
}

const noTrial = ({ states, query }: Pick<Proved, "states" | "query">): boolean =>
  !states.some(wasTried) && !query.some(wasTried);

/** The nodes where a Trial ran: those that can serve a Sandbox, and those that can serve none. */
function sandboxNodesOf(states: readonly NodeState[], record: ClusterRecord): { served: string[]; unserved: string[] } {
  const unserved = unservedNodes(states, needsOf(record, EACH_KIND));
  const tried = [...new Set(states.filter(wasTried).map((s) => s.node))];
  return { served: tried.filter((n) => !unserved.includes(n)), unserved };
}

/** The end of a run of the Trials: the exit code, and each lower Level that would let a node serve, when none does. */
export function proveOutcome(
  { states, query, bound }: Proved,
  record: ClusterRecord,
): { code: 0 | 1; offers: Offer[] } {
  const { served } = sandboxNodesOf(states, record);
  return {
    code: served.length > 0 && queryNodes(query).proven.length > 0 && !boundFails(bound) ? 0 : 1,
    offers: served.length > 0 ? [] : lowerLevelOffers(states, record, EACH_KIND),
  };
}

/** The last lines of a command whose Trials ran. */
export function outcomeLines(command: string, proved: Proved, record: ClusterRecord): string[] {
  const { proven, unserved } = queryNodes(proved.query);
  return [
    ...nodeOutcome(command, proved, record),
    ...(unserved.length > 0
      ? [
          `${command}: ${proven.length > 0 ? `${proven.join(", ")} can serve a query pod, and ` : ""}` +
            `${unserved.join(", ")} can serve no query pod (ADR-0089): the lines "left out for a Query" have the cause`,
        ]
      : []),
    ...(boundFails(proved.bound)
      ? [`${command}: the operator's bound is not proven (ADR-0001, ADR-0089): the line "operator" above has the cause`]
      : []),
  ];
}

function nodeOutcome(command: string, { states, query }: Proved, record: ClusterRecord): string[] {
  if (!states.some(wasTried)) {
    const classes = runtimeClassesOf(record).map(saidClass).join(" or ");
    const none = noTrial({ states, query }) ? "no Trial ran" : "no Trial of a Sandbox ran";
    const unread = states.some((s) => [...s.faults.values()].some((f) => f.cause === "untried"));
    return [
      unread
        ? `${command}: ${none}: jr2 could read no node that can run a pod with ${classes} (ADR-0085, ADR-0089)`
        : `${command}: ${none}: no node can run a pod with ${classes}, which the cluster's record names (ADR-0089)`,
    ];
  }
  const { served, unserved } = sandboxNodesOf(states, record);
  if (served.length > 0) {
    const group = groupOnlyNodes(states, record);
    const only = group.length > 0 ? `, ${group.join(", ")} only one of ${NO_ACL_WORKSPACE} (ADR-0005, ADR-0089)` : "";
    const who = unserved.length === 0 ? "each node where a Trial ran" : served.join(", ");
    return [
      `${command}: ${who} can serve a Sandbox${only}`,
      ...(unserved.length > 0
        ? [
            `${command}: ${unserved.join(", ")} can serve none, and no Sandbox lands there (ADR-0089): the lines "left ` +
              'out" have the cause',
          ]
        : []),
    ];
  }
  return [
    `${command}: ${unserved.join(", ")} can serve no Sandbox (ADR-0089)`,
    ...lowerLevelOffers(states, record, EACH_KIND).map(
      (o) =>
        `  to accept a lower Level for the whole cluster: jr2 cluster accept ${o.requirement} ${o.level}, then ` +
        `jr2 cluster prove${afterAccept(o)}`,
    ),
  ];
}

/** Run `jr2 cluster prove`. Returns the exit code. */
export async function clusterProve(kube: ProveKube, opts: ClusterProveOpts): Promise<number> {
  const ctx = ctxOf(opts.context);
  const poll = pollOpts(opts);
  const record = await readClusterRecord(kube, ctx);
  const { nodes, excluded } = await clusterNodes(kube, opts);
  if (nodes.length === 0) {
    opts.log("cluster prove: each node is cordoned, so there is no node to try");
    for (const line of excludedLines(excluded)) opts.log(line);
    return 1;
  }
  const images = await opts.images(nodes);
  opts.log(nodeReadNotice("cluster prove"));
  const reads = await recordNodes(kube, { nodes, image: images.operator, ...ctx, ...poll });
  const proved = await proveNodes(kube, { nodes, excluded, reads, record, images, log: opts.log, ...ctx, ...poll });
  for (const line of outcomeLines("cluster prove", proved, record)) opts.log(line);
  return proveOutcome(proved, record).code;
}
