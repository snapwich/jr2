// The Requirements of one Instance in `jr2 up` (ADR-0089, ADR-0052): which Trials it needs, on which nodes, which node
// can serve which Workspace, the refusal when a selection has nodes and none can serve a Workspace, and the report.
//
// Two different things run here, at two points of the converge:
//
//   1. The Trials of the Proofs, before the converge builds its other images: those that `jr2 cluster prove` runs, by the
//      same code and in the same places, on the nodes of each selection in use. jr2 writes their results on the nodes.
//      With `operator.manage: false` none of them runs: the Proofs on the nodes are all that `jr2 up` reads.
//   2. What is a fact of the Instance's own namespace, when its policies are there: the Fence on one proven node of each
//      selection, and what the cluster's admission says of a privileged container there. It gates this converge alone, also
//      with `operator.manage: false`. A pod of an Instance's namespace can be another party's, so its answer is no Proof.

import { NO_RUNTIME_CLASS, runtimeClassesOf, type ClusterRecord } from "./cluster-record.ts";
import { trialFence } from "./fence-trial.ts";
import { nodePrivilegeFault } from "./guest-trial.ts";
import { onMachine, type CheckedInstance } from "./instance-check.ts";
import { liveUnproven } from "./live-sandboxes.ts";
import type { NodeRead } from "./node-read.ts";
import { excludedBecause, type NodeObject, type NodeSet, type SetMember } from "./nodes.ts";
import { needsOf, unmetNeeds, type WorkspaceKind } from "./proofs.ts";
import { trialFunctionPods } from "./query-trial.ts";
import {
  ACL_WORKSPACE,
  afterAccept,
  faultTexts,
  landingOf,
  lowerLevelOffers,
  nodeStates,
  reportLines,
  wasTried,
  type NodeState,
  type QueryReport,
  type TrialResult,
  type Verdict,
} from "./requirements.ts";
import { ctxOf, pollOpts, saidClass, type Ctx, type PollOpts } from "./short-pods.ts";
import { isUnread, provenStates, recordProofs, runTrials, triedFor, withRetry, type TrialImages } from "./trials.ts";
import type { KubeAdmin } from "../kube.ts";

/** Which set of Sandbox nodes a line is of (ADR-0052): nothing for the Instance's own. */
export const ofClass = (nodeClass: string | undefined): string =>
  nodeClass === undefined ? "" : ` of the Node class ${JSON.stringify(nodeClass)}`;

/** The Workflows of some Workspaces, each once, quoted for a line. */
export const workflowNames = (members: readonly SetMember[]): string =>
  [...new Set(members.map((m) => m.workflow))].map((w) => JSON.stringify(w)).join(", ");

/** The named RuntimeClasses of the record: the ones that a Sandbox with Docker access can use. */
export const namedClasses = (record: ClusterRecord): string[] =>
  runtimeClassesOf(record).filter((c) => c !== NO_RUNTIME_CLASS);

/** The refusal of each Machine with Docker access where the cluster's record names no RuntimeClass (ADR-0089): the
 * admission policy cannot tell one pod with no RuntimeClass from another. Empty when there is nothing to refuse. */
export function unnamedClassRefusal(record: ClusterRecord, docker: CheckedInstance["docker"]): string[] {
  if (namedClasses(record).length > 0) return [];
  return docker.map(
    (d) =>
      `refusing: workflow "${d.workflow}"${onMachine(d.path)} has a workspace() with Docker access, and the cluster's ` +
      "record names no RuntimeClass. Docker access needs a RuntimeClass with the Proof of a kernel of its own, because " +
      "the daemon's container is privileged there (ADR-0089, ADR-0085). The cluster's admin runs `jr2 cluster init`, " +
      "which names one, or set `docker: false` on that workspace() (or with customize() where it is registered). " +
      "Nothing was applied.",
  );
}

/** What the Workspaces of an Instance can need of a node, the least first (ADR-0089): each kind that is not the first one
 * needs one Proof more, Docker access or a default ACL on `/work`, or the two. */
const KINDS: readonly WorkspaceKind[] = [{ noAcl: true }, {}, { docker: true, noAcl: true }, { docker: true }];
const sameKind = (a: WorkspaceKind, b: WorkspaceKind): boolean => !a.docker === !b.docker && !a.noAcl === !b.noAcl;

/** Where the Sandboxes of one kind of Workspace land: another kind can use another RuntimeClass. No RuntimeClass: no node
 * serves one now. */
export type Place = { kind: WorkspaceKind; nodes: string[]; runtimeClass?: string };
/** Where the Sandboxes of one set land, by the kind of their Workspace. The first place is of the Workspace that needs the
 * least, and `of` gives the one of a member. */
export type Landing = { nodeClass?: string; set: NodeSet; places: Place[]; of: (member: SetMember) => Place };

/** What a place that is not the first one of its set is for: what its Workspace needs more than the first one. */
export function placeWords(place: Place, first: Place): string {
  if (!place.kind.docker) return ACL_WORKSPACE;
  return first.kind.noAcl && !place.kind.noAcl ? `Docker access of ${ACL_WORKSPACE}` : "Docker access";
}

/** How many nodes of one selection a Trial in the Instance's namespace tries at most when none gives a result: after some,
 * the cause is of the namespace or of the cluster, and each one more waits for the same cause. */
const THERE_NODES = 3;

/** The proven nodes of one selection for one RuntimeClass. */
export type ProvenPlace = { runtimeClass: string; nodes: readonly string[] };

/**
 * Run a Trial in the Instance's namespace on one proven node of each place (ADR-0084). The node has the Proof, so a failure
 * is of the namespace. A Trial with no result can be a fault of its node alone, so the next node is tried, up to
 * {@link THERE_NODES}. Gives the lines of the refusal, each with the node and the clause, and no line when it passed.
 */
export async function tryOnProven(opts: {
  places: readonly ProvenPlace[];
  namespace: string;
  log: (line: string) => void;
  /** The start of each line. */
  word: string;
  /** The Trial, and what it shows, in the words of the refusal. */
  trial: string;
  holds: string;
  adrs: string;
  passed?: (node: string) => void;
  run: (runtimeClass: string, nodes: readonly string[]) => Promise<ReadonlyMap<string, Verdict>>;
}): Promise<string[]> {
  const { namespace, log, word } = opts;
  let open = opts.places
    .filter((p) => p.nodes.length > 0)
    .map(({ runtimeClass, nodes }) => ({ runtimeClass, left: nodes.slice(0, THERE_NODES), unread: [] as string[] }));
  const verdicts = new Map<string, Verdict>();
  const at = (runtimeClass: string, node: string) => `${node}, with ${saidClass(runtimeClass)}`;
  const broken = new Set<string>();
  const untold = new Set<string>();
  while (open.length > 0) {
    for (const runtimeClass of new Set(open.map((a) => a.runtimeClass))) {
      const next = open.filter((a) => a.runtimeClass === runtimeClass).map((a) => a.left[0]!);
      const names = [...new Set(next)].filter((node) => !verdicts.has(at(runtimeClass, node)));
      if (names.length === 0) continue;
      log(`${word}: a Trial in the namespace ${namespace}, on ${names.join(", ")}, with ${saidClass(runtimeClass)}`);
      const said = await opts.run(runtimeClass, names);
      for (const node of names) {
        verdicts.set(at(runtimeClass, node), said.get(node) ?? { cause: "unread", why: "the Trial gave no result" });
      }
    }
    open = open.filter((a) => {
      const node = a.left.shift()!;
      const where = at(a.runtimeClass, node);
      const v = verdicts.get(where)!;
      if ("level" in v) {
        opts.passed?.(node);
        return false;
      }
      const line = `  ${where}: ${v.why}`;
      if (v.cause !== "unread") {
        broken.add(line);
        return false;
      }
      a.unread.push(line);
      if (a.left.length > 0) {
        log(`${word}: the Trial gave no result, so jr2 tries the next node:${line}`);
        return true;
      }
      for (const l of a.unread) untold.add(l);
      return false;
    });
  }
  if (broken.size === 0 && untold.size === 0) return [];
  return [
    ...(broken.size > 0
      ? [`refusing: ${opts.holds} does not hold in the namespace ${namespace} (${opts.adrs}):`, ...broken]
      : []),
    ...(untold.size > 0
      ? [
          `refusing: ${opts.trial} gave no result in the namespace ${namespace}, so jr2 cannot tell whether ` +
            `${opts.holds} holds there (${opts.adrs}):`,
          ...untold,
        ]
      : []),
    "  Fix the cause, then run `jr2 up` again.",
  ];
}

export type RequirementsKube = Pick<
  KubeAdmin,
  | "apply"
  | "create"
  | "createObject"
  | "getJson"
  | "listJson"
  | "deleteObject"
  | "logs"
  | "execIn"
  | "patchMeta"
  | "dryRunCreate"
>;
type Kube = RequirementsKube;

export type InstanceRequirementsOpts = {
  record: ClusterRecord;
  /** The node sets of the selections in use (ADR-0052), and the nodes of their union. */
  sets: readonly NodeSet[];
  nodes: readonly NodeObject[];
  /** The Workspaces with Docker access. */
  docker: CheckedInstance["docker"];
  /** `operator.manage`. */
  manage: boolean;
  instance: string;
  namespace: string;
  context?: string;
  log: (line: string) => void;
} & PollOpts;

/** The Requirements of the Instance's Sandboxes at one converge. Each method that can refuse gives the lines of the
 * refusal, and no line when the converge goes on. */
export class InstanceRequirements {
  /** What holds on each node now: from the Trials, or with `operator.manage: false` from the Proofs alone. */
  states: NodeState[] = [];
  /** The time of the Trials (RFC 3339, in UTC). */
  at: string;
  private readonly kube: Kube;
  private readonly opts: InstanceRequirementsOpts;
  private readonly ctx: Ctx;
  private readonly poll: PollOpts;
  /** The nodes where a Trial of this converge showed that the Fence holds. */
  private readonly held = new Set<string>();

  constructor(kube: Kube, opts: InstanceRequirementsOpts) {
    this.kube = kube;
    this.opts = opts;
    this.ctx = ctxOf(opts.context);
    this.poll = pollOpts(opts);
    this.at = new Date((opts.now ?? Date.now)()).toISOString();
  }

  /** `operator.manage: false`: read the Proofs on the nodes, and refuse when no node of a selection can serve a
   * Workspace of it. It runs before the first write of the converge. */
  async readProofs(): Promise<string[]> {
    this.states = await provenStates(this.kube, { nodes: this.opts.nodes, record: this.opts.record, ...this.ctx });
    return this.refusals();
  }

  /** The first point: the Trials of the Proofs, and one write for each node. */
  async runTrials(opts: { reads: ReadonlyMap<string, NodeRead>; images: TrialImages }): Promise<string[]> {
    const { nodes, record, log } = this.opts;
    this.at = new Date((this.opts.now ?? Date.now)()).toISOString();
    const results: TrialResult[] = await runTrials(this.kube, {
      ...this.ctx,
      ...this.poll,
      ...opts,
      nodes,
      record,
      tried: triedFor(record, this.opts.docker.length > 0),
      at: this.at,
      log,
    });
    this.states = nodeStates(
      await recordProofs(this.kube, { nodes, results, record, at: this.at, ...this.ctx }),
      this.at,
    );
    for (const s of this.states) if (s.proofs.has("fence")) this.held.add(s.node);
    return this.refusals();
  }

  /** The nodes where a Trial of this converge showed that the Fence holds, on any RuntimeClass. A Proof that an earlier
   * command wrote is not one: with `operator.manage: false` they are the nodes of {@link tryFenceThere} alone. */
  fenceHeld(): ReadonlySet<string> {
    return this.held;
  }

  /** Leave some nodes out for the Sandboxes of this Instance on some RuntimeClasses, each with why: a `/dev/shm` that holds
   * no VM of a Size that can land there. It is a fact of the Sizes, so it takes no Proof away. */
  leaveOut(runtimeClasses: readonly string[], gaps: ReadonlyArray<{ node: string; why: string }>): string[] {
    const why = new Map(gaps.map((g) => [g.node, g.why]));
    this.states = this.states.map((s) =>
      runtimeClasses.includes(s.runtimeClass) && why.has(s.node) ? { ...s, left: why.get(s.node)! } : s,
    );
    return this.refusals();
  }

  /** The nodes that {@link leaveOut} left out, by RuntimeClass, sorted. The operator reads no Size of a node's `/dev/shm`,
   * so the converged ConfigMap names them, and no Sandbox of this Instance lands there. */
  leftOutNodes(): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const s of this.states) if (s.left !== undefined) (out[s.runtimeClass] ??= []).push(s.node);
    for (const nodes of Object.values(out)) nodes.sort();
    return out;
  }

  /** The second point, in the Instance's namespace, whose policies are there: the Fence on one node of each selection where
   * a Sandbox lands, for each RuntimeClass that one uses there. The node has the Proof of the Fence, so a failure is of the
   * namespace, and refuses the converge. */
  async tryFenceThere(image: string): Promise<string[]> {
    const { nodes, namespace, instance, log } = this.opts;
    return await tryOnProven({
      places: this.places(),
      namespace,
      log,
      word: "fence",
      trial: "the Fence's Trial",
      holds: "the Fence",
      adrs: "ADR-0084, ADR-0089",
      passed: (node) => this.held.add(node),
      run: (runtimeClass, names) =>
        fenceOn(this.kube, {
          ...this.ctx,
          ...this.poll,
          nodes: nodes.filter((n) => names.includes(n.metadata.name)),
          runtimeClass,
          namespace,
          instance,
          image,
          proven: true,
        }),
    });
  }

  /** The second point for an Instance with a Script (ADR-0084): a pod with the role and the RuntimeClass of a script pod,
   * on one proven node of each selection, reaches nothing. Its ingress is not tried: the key of the wire guards it. */
  async tryScriptThere(image: string): Promise<string[]> {
    const { nodes, namespace, instance, log } = this.opts;
    return await tryOnProven({
      places: this.places(),
      namespace,
      log,
      word: "script pod",
      trial: "the Trial of a script pod",
      holds: "the policy that closes a script pod",
      adrs: "ADR-0084, ADR-0090",
      run: (runtimeClass, names) =>
        functionOn(this.kube, {
          ...this.ctx,
          ...this.poll,
          nodes: nodes.filter((n) => names.includes(n.metadata.name)),
          kind: "script",
          runtimeClass,
          namespace,
          instance,
          image,
        }),
    });
  }

  /** The proven nodes of each selection, for each RuntimeClass that a Sandbox uses there, each RuntimeClass one time. */
  private places(): ProvenPlace[] {
    return this.landings().flatMap(({ places }) =>
      places.flatMap(({ runtimeClass, nodes }, i) =>
        runtimeClass === undefined || places.findIndex((p) => p.runtimeClass === runtimeClass) < i
          ? []
          : [{ runtimeClass, nodes }],
      ),
    );
  }

  /** The second point for an Instance with no Docker access: the cluster must refuse a privileged pod on the node's kernel
   * in its namespace. With Docker access, `checkDockerGuard` asks the same of the policy. */
  async askPrivilegeThere(): Promise<string[]> {
    const { namespace } = this.opts;
    const fault = await nodePrivilegeFault(this.kube, { namespace, ...this.ctx, ...this.poll });
    if (fault === undefined) return [];
    return [`refusing: the limits of a pod do not hold in the namespace ${namespace} (ADR-0089): ${fault.why}`];
  }

  /** Where a Sandbox of this kind of Workspace lands in the set, by what holds now. */
  private placeOf(set: NodeSet, kind: WorkspaceKind): Place {
    const landing = landingOf(this.states, {
      record: this.opts.record,
      needs: needsOf(this.opts.record, kind),
      docker: kind.docker === true,
      nodes: set.nodes.map((n) => n.metadata.name),
    });
    return { kind, nodes: [], ...landing };
  }

  /** Where the Sandboxes of each set land, by what holds now. */
  landings(): Landing[] {
    return this.opts.sets.map((set) => {
      const least: WorkspaceKind = set.members.some((m) => m.noAcl) ? { noAcl: true } : {};
      const kinds = KINDS.filter((k) => sameKind(k, least) || set.members.some((m) => sameKind(m, k)));
      const places = kinds.map((k) => this.placeOf(set, k));
      return {
        ...(set.nodeClass !== undefined ? { nodeClass: set.nodeClass } : {}),
        set,
        places,
        of: (member) => places.find((p) => sameKind(p.kind, member))!,
      };
    });
  }

  /** The refusals of each selection that has nodes and none that can serve a Workspace of it (ADR-0089). A selection with
   * no node refuses nothing (ADR-0052). Each refusal has each cause that keeps its Workflows off each node, so that one
   * reading gives the whole path. One refusal names each Workflow whose causes and advice are the same. */
  private refusals(): string[] {
    return this.opts.sets.flatMap((set) => {
      if (set.nodes.length === 0) return [];
      const found: Array<{ forDocker: boolean; members: SetMember[]; why: string[] }> = [];
      for (const kind of KINDS) {
        const members = set.members.filter((m) => sameKind(m, kind));
        if (members.length === 0 || this.placeOf(set, kind).runtimeClass !== undefined) continue;
        // Docker access is what no node gives, when a node serves the same Workspace with none.
        const forDocker =
          kind.docker === true && this.placeOf(set, { ...kind, docker: false }).runtimeClass !== undefined;
        const why = this.whyNone(set, kind, forDocker);
        const same = found.find((f) => f.forDocker === forDocker && f.why.join("\n") === why.join("\n"));
        if (same !== undefined) same.members.push(...members);
        else found.push({ forDocker, members, why });
      }
      return found.flatMap(({ forDocker, members, why }) => {
        // The Machines, by their route, where Docker access is what no node gives.
        const machines = this.opts.docker
          .filter((d) => members.some((m) => m.workflow === d.workflow))
          .map((d) => `"${d.workflow}"${onMachine(d.path)}`);
        const who = forDocker
          ? `the Docker access of workflow ${[...new Set(machines)].join(", ")}`
          : `a Sandbox of workflow ${workflowNames(members)}`;
        return [
          `refusing: no Sandbox node${ofClass(set.nodeClass)} proves what ${who} requires of its cluster (ADR-0089):`,
          ...why,
        ];
      });
    });
  }

  /** The lines of a refusal after the first one: why each node of the set does not serve this kind of Workspace, and what
   * helps it. */
  private whyNone(set: NodeSet, kind: WorkspaceKind, forDocker: boolean): string[] {
    const needs = needsOf(this.opts.record, kind);
    const nodes = set.nodes.map((n) => n.metadata.name);
    const mine = this.states.filter(
      (s) => nodes.includes(s.node) && !(kind.docker && s.runtimeClass === NO_RUNTIME_CLASS),
    );
    const tried = mine.filter(wasTried);
    const failed = new Set(tried.flatMap((s) => unmetNeeds(needs, s.proofs).map((n) => n.requirement)));
    const lines = mine.flatMap((s) =>
      faultTexts(s, needs).map((text) => `  ${s.node}, with ${saidClass(s.runtimeClass)}: ${text}`),
    );
    // The nodes where `work` is `group` on each RuntimeClass that a Trial tried there.
    const group = nodes.filter((node) => {
      const of = tried.filter((s) => s.node === node);
      return !kind.noAcl && of.length > 0 && of.every((s) => s.proofs.get("work")?.level === "group");
    });
    if (group.length > 0) {
      lines.push(
        `  on ${group.join(", ")} no lower Level helps: \`/work\` there takes no default ACL, and the attach sets one on ` +
          "the folder of each Repo Slot (ADR-0005). Give the Workspace a node whose runtime takes default ACLs, or take " +
          "the Repo Slots out of the workspace()",
      );
    }
    const noDocker = "set `docker: false` on that workspace() (or with customize() where it is registered)";
    const dockerFails = forDocker || (kind.docker === true && (failed.has("privilege") || failed.has("docker")));
    if (!this.opts.manage) {
      lines.push(
        "  With operator.manage: false, jr2 up writes no Proof. The cluster's admin runs " +
          "`jr2 cluster prove`, or `jr2 cluster init` where the cluster has no runtime for Sandboxes. Then run " +
          "`jr2 up` again. Nothing was applied.",
      );
      if (dockerFails) lines.push(`  Or ${noDocker}: Docker access has no lower Level`);
      return lines;
    }
    // Of a node where no Trial ran, jr2 knows nothing of the kernel. When none ran at all, the cluster can have no runtime.
    if (failed.has("kernel") || tried.length === 0) {
      lines.push(
        "  the cluster's admin gives each Sandbox a kernel of its own: `jr2 cluster init` installs jr2's Kata on nodes " +
          "with KVM, and `jr2 cluster init --runtime-class <name>` names a RuntimeClass that the cluster has; then run " +
          "`jr2 up` again",
      );
    }
    if (dockerFails) lines.push(`  Docker access has no lower Level: or ${noDocker}`);
    for (const o of lowerLevelOffers(mine, this.opts.record, kind)) {
      lines.push(
        `  the cluster's admin can accept a lower Level for the whole cluster: \`jr2 cluster accept ${o.requirement} ` +
          `${o.level}\`; then run \`jr2 up\` again${afterAccept(o)}`,
      );
    }
    return lines;
  }

  /** The report. `also` are the lines of the Requirements that no node proves, and `query` what holds for a query pod. */
  report(also: ReadonlyArray<{ name: string; state: string; text?: string }>, query?: QueryReport): string[] {
    return [
      ...(this.states.length === 0 ? ["requirements: no Sandbox node right now, so no Trial ran"] : []),
      ...reportLines({
        record: this.opts.record,
        states: this.states,
        what: "Sandbox node",
        docker: [...new Set(this.opts.docker.map((d) => d.workflow))],
        noAcl: this.opts.sets.some((s) => s.members.some((m) => m.noAcl)),
        nodeClasses: (node) =>
          this.opts.sets.flatMap((s) =>
            s.nodeClass !== undefined && s.nodes.some((n) => n.metadata.name === node) ? [s.nodeClass] : [],
          ),
        ...(query !== undefined ? { query } : {}),
        also,
      }),
    ];
  }

  /** One line for each live Sandbox of the Instance whose node has no Proof that it needs now. */
  async liveUnproven(allNodes: readonly NodeObject[]): Promise<string[]> {
    return await liveUnproven(this.kube, {
      record: this.opts.record,
      nodes: allNodes,
      states: this.states,
      otherNodes: true,
      namespace: this.opts.namespace,
      ...this.ctx,
    });
  }
}

type FenceOn = {
  nodes: readonly NodeObject[];
  runtimeClass: string;
  namespace: string;
  instance: string;
  image: string;
  proven?: boolean;
  context?: string;
} & PollOpts;

/** The Trial of a pod of a function in the namespace of an Instance, on nodes that have the Proof: its network alone. It
 * gives no Proof. */
export const functionOn = (
  kube: Kube,
  opts: Omit<Parameters<typeof trialFunctionPods>[1], "ownPolicy" | "proven">,
): Promise<Map<string, Verdict>> =>
  withRetry<Verdict>(
    opts.nodes,
    (of) => trialFunctionPods(kube, { ...opts, nodes: of, proven: true }),
    isUnread,
    (why) => ({ cause: "unread", why }),
  );

/** The Fence's Trial in the namespace of an Instance. It gives no Proof. */
const fenceOn = (kube: Kube, opts: FenceOn): Promise<Map<string, Verdict>> =>
  withRetry<Verdict>(
    opts.nodes,
    (of) => trialFence(kube, { ...opts, nodes: of }),
    isUnread,
    (why) => ({ cause: "unread", why }),
  );

/**
 * The Fence of the Instance Custodian (ADR-0084), whose pod is an ordinary pod with no RuntimeClass. The Trial runs in the
 * Instance's namespace, as that pod does, on each node where an ordinary pod lands, but those of `held`, where a Trial of
 * this converge showed that the Fence holds. It gives no Proof. `off` are the nodes where the Fence did not hold, or where
 * the Trial gave no result: `jr2 up` keeps the pod off them. `holds` are the others. When it holds on none, `refuse`.
 */
export async function tryCustodianFence(
  kube: Kube,
  opts: Omit<FenceOn, "runtimeClass" | "proven"> & { held: ReadonlySet<string> },
): Promise<{ refuse: boolean; lines: string[]; off: string[]; holds: string[] }> {
  const nodes = opts.nodes.filter((n) => excludedBecause(n, undefined) === undefined);
  if (nodes.length === 0) {
    return { refuse: false, lines: ["warning: fence: no node runs an ordinary pod right now"], off: [], holds: [] };
  }
  const open = nodes.filter((n) => !opts.held.has(n.metadata.name));
  const verdicts =
    open.length === 0
      ? new Map<string, Verdict>()
      : await fenceOn(kube, { ...opts, nodes: open, runtimeClass: NO_RUNTIME_CLASS });
  const failed = open.flatMap(({ metadata: { name } }) => {
    const v = verdicts.get(name) ?? { cause: "unread", why: "the Trial gave no result" };
    return "level" in v ? [] : [{ node: name, line: `  ${name}: ${v.why}` }];
  });
  const off = failed.map((f) => f.node).sort();
  if (off.length === nodes.length) {
    return {
      refuse: true,
      lines: [
        "refusing: the Fence holds on no node, and the Instance Custodian needs it (ADR-0084):",
        ...failed.map((f) => f.line),
        "  Fix the cause, then run `jr2 up` again.",
      ],
      off,
      holds: [],
    };
  }
  const holds = nodes.map((n) => n.metadata.name).filter((n) => !off.includes(n));
  const lines = [`fence: holds for the Instance Custodian on ${holds.join(", ")}`];
  if (off.length > 0) {
    lines.push(
      `warning: fence: jr2 keeps the Instance Custodian off ${off.join(", ")}, where no Trial showed that the Fence ` +
        "holds (ADR-0084):",
      ...failed.map((f) => f.line),
    );
  }
  return { refuse: false, lines, off, holds };
}
