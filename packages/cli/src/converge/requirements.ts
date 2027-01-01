// The Requirements of a Sandbox at the cluster (ADR-0089), as jr2 judges and reports them: what each Trial showed on each
// node for each RuntimeClass, which nodes can serve a Sandbox with it, the lines of the report, and the lower Level that
// can cover a failure. Pure: the Trials run in trials.ts, the Proofs are in proofs.ts, and the cluster's record is in
// cluster-record.ts.

import {
  LOWER_LEVELS,
  NO_RUNTIME_CLASS,
  runtimeClassesOf,
  type ClusterRecord,
  type LowerableRequirement,
  type LowerLevel,
} from "./cluster-record.ts";
import {
  needsOf,
  PROOF_KEYS,
  QUERY_NEEDS,
  unmetNeeds,
  type Need,
  type Proof,
  type ProofKey,
  type ProofValue,
  type WorkspaceKind,
} from "./proofs.ts";

/**
 * Why a Trial did not pass. `broken`: the property is false there. `unread`: the Trial gave no result, or it could not
 * read a fact, which is never a pass. `absent`: no Trial ran, because no pod on that RuntimeClass can run on the node.
 * `untried`: no Trial ran, because the node read gave no result, so jr2 knows nothing of the node.
 */
export type Fault = { cause: "broken" | "unread" | "absent" | "untried"; why: string };
/** What a Trial showed: what it proved, or why it proved nothing. `less` is why it proved no more than that. */
export type Verdict<L extends ProofValue = ProofValue> = { level: L; less?: string } | Fault;
export type TrialResult = { node: string; runtimeClass: string; requirement: ProofKey } & Verdict;

/** The name in the report of each Requirement, and of each function that has a Proof. */
export const REQUIREMENT_NAMES: Record<ProofKey, string> = {
  fence: "fence",
  kernel: "kernel",
  "node-reach": "node reach",
  limits: "limits",
  privilege: "privilege",
  work: "work",
  docker: "docker",
  query: "query pod",
};

/** What holds on one node for one RuntimeClass: the Proofs, and why each other one is missing. `jr2 up` with
 * `operator.manage: false` makes one from the Proofs on the node alone, with no fault. */
export type NodeState = {
  node: string;
  runtimeClass: string;
  proofs: ReadonlyMap<ProofKey, Proof>;
  faults: ReadonlyMap<ProofKey, Fault>;
  /** Why a Trial proved no more than what the Proof holds, where it said why. */
  less?: ReadonlyMap<ProofKey, string>;
  /** Why no Sandbox of this Instance lands there, whatever the Proofs say: a fact of the Instance's Sizes, and no fault of
   * a Requirement. */
  left?: string;
};

/** The states that the results of the Trials give, in the order of the results. `at` is the time of the Trials. */
export function nodeStates(results: readonly TrialResult[], at: string): NodeState[] {
  type Open = NodeState & {
    proofs: Map<ProofKey, Proof>;
    faults: Map<ProofKey, Fault>;
    less?: Map<ProofKey, string>;
  };
  const states = new Map<string, Open>();
  for (const r of results) {
    const key = `${r.runtimeClass}/${r.node}`;
    const of: Open = states.get(key) ?? {
      node: r.node,
      runtimeClass: r.runtimeClass,
      proofs: new Map(),
      faults: new Map(),
    };
    states.set(key, of);
    if ("level" in r) {
      of.proofs.set(r.requirement, { level: r.level, at });
      if (r.less !== undefined) (of.less ??= new Map()).set(r.requirement, r.less);
    } else of.faults.set(r.requirement, { cause: r.cause, why: r.why });
  }
  return [...states.values()];
}

/** Why no Trial ran in this state: no pod of the RuntimeClass can run on the node, or the node read gave no result. */
const notTried = (s: NodeState): Fault | undefined =>
  [...s.faults.values()].find((f) => f.cause === "absent" || f.cause === "untried");

/** Whether a Trial ran in this state. */
export const wasTried = (s: NodeState): boolean => notTried(s) === undefined;

/** The nodes that a Trial tried and that can serve no Sandbox: on no RuntimeClass do their Proofs meet the needs. */
export function unservedNodes(states: readonly NodeState[], needs: readonly Need[]): string[] {
  const tried = states.filter(wasTried);
  const served = new Set(tried.filter((s) => unmetNeeds(needs, s.proofs).length === 0).map((s) => s.node));
  return [...new Set(tried.map((s) => s.node))].filter((n) => !served.has(n));
}

/**
 * Where a Sandbox lands (ADR-0089), as the operator chooses it: the first RuntimeClass of the record that has a node of
 * `nodes` whose Proofs meet `needs`, with each such node. One case differs: a node that lost the label which a
 * RuntimeClass selects is no node here, and the operator, which reads no RuntimeClass, still counts its Proofs until the
 * next Trial takes them away. Undefined when no RuntimeClass has one. Docker access needs a
 * RuntimeClass with a name.
 */
export function landingOf(
  states: readonly NodeState[],
  opts: { record: ClusterRecord; needs: readonly Need[]; docker: boolean; nodes: readonly string[] },
): { runtimeClass: string; nodes: string[] } | undefined {
  for (const runtimeClass of runtimeClassesOf(opts.record)) {
    if (opts.docker && runtimeClass === NO_RUNTIME_CLASS) continue;
    const nodes = states
      .filter(
        (s) =>
          s.runtimeClass === runtimeClass &&
          opts.nodes.includes(s.node) &&
          wasTried(s) &&
          s.left === undefined &&
          unmetNeeds(opts.needs, s.proofs).length === 0,
      )
      .map((s) => s.node);
    if (nodes.length > 0) return { runtimeClass, nodes };
  }
  return undefined;
}

/** What keeps a Sandbox with `needs` off the node of `s`: one text for each cause, with the Requirements that it fails.
 * One cause can fail each Trial of a node. A node where no Trial ran has that one cause. */
export function faultTexts(s: NodeState, needs: readonly Need[]): string[] {
  const none = notTried(s);
  if (none !== undefined) return [none.why];
  if (s.left !== undefined) return [s.left];
  const why = new Map<string, string[]>();
  for (const need of unmetNeeds(needs, s.proofs)) {
    const text = whyUnmet(s, need);
    why.set(text, [...(why.get(text) ?? []), REQUIREMENT_NAMES[need.requirement]]);
  }
  return [...why].map(([text, names]) => `${names.join(", ")}: ${text}`);
}

/** Why a state does not meet one need, in the words of its Trial. */
export function whyUnmet(s: Pick<NodeState, "proofs" | "faults" | "less">, need: Need): string {
  const fault = s.faults.get(need.requirement);
  if (fault !== undefined) return fault.why;
  const proof = s.proofs.get(need.requirement);
  if (proof === undefined) return "no Proof on the node";
  if (need.requirement === "work") return whyGroup(s);
  return `the Trial proved the Level ${proof.level}, and the cluster's record does not accept it`;
}

/** Why `work` is `group` in this state. With no Trial of this command, the Proof alone says it. */
const whyGroup = (s: Pick<NodeState, "less">): string =>
  s.less?.get("work") ?? "the Proof on the node is `group`: `/work` takes no default ACL there";

/** What a node takes where `work` is `group` (ADR-0005). */
export const NO_ACL_WORKSPACE = "a Workspace with no Repo Slot";
/** What needs `work` at `full`. */
export const ACL_WORKSPACE = "a Workspace with a Repo Slot";

/** The nodes that serve only a Workspace that needs no default ACL: on some RuntimeClass their Proofs meet the needs of
 * one, and on none those of the others. */
export function groupOnlyNodes(
  states: readonly NodeState[],
  record: ClusterRecord,
  kind: WorkspaceKind = {},
): string[] {
  const out = new Set(unservedNodes(states, needsOf(record, kind)));
  for (const node of unservedNodes(states, needsOf(record, { ...kind, noAcl: true }))) out.delete(node);
  return [...out];
}

const row = (name: string, state: string, text = "") =>
  `  ${name.padEnd(12)}${text ? `${state.padEnd(12)} ${text}` : state}`;
const nodesOf = (met: number, all: number) => `${met} of ${all} node${all === 1 ? "" : "s"}`;
const neededBy = (workflows: readonly string[]) =>
  `(needed by workflow ${workflows.map((w) => JSON.stringify(w)).join(", ")})`;

/** The nodes where a query pod can land, and those where a Trial ran and none can. */
export function queryNodes(states: readonly NodeState[]): { proven: string[]; unserved: string[] } {
  const proven = states.filter((s) => unmetNeeds(QUERY_NEEDS, s.proofs).length === 0).map((s) => s.node);
  return { proven, unserved: unservedNodes(states, QUERY_NEEDS) };
}

/** What the report says of "A query pod is closed": the states are of the nodes where a query pod can land. `workflows`
 * are those with a Query. Empty: the Trial ran with no Instance that needs it. */
export type QueryReport = { states: readonly NodeState[]; workflows: readonly string[] };

function queryLines({ states, workflows }: QueryReport): string[] {
  const tried = states.filter(wasTried);
  const { proven } = queryNodes(states);
  const by = workflows.length === 0 ? "(needed by a Query)" : neededBy(workflows);
  const of = states.length === 0 ? "no node runs an ordinary pod right now" : nodesOf(proven.length, tried.length);
  return [
    row(REQUIREMENT_NAMES.query, proven.length === 0 ? "not proven" : "proven", `${of} ${by}`),
    ...states.flatMap((s) => faultTexts(s, QUERY_NEEDS).map((text) => `  left out for a Query: ${s.node}: ${text}`)),
  ];
}

/** The Proofs that each Sandbox can need, with Docker access or with none. */
const DOCKER_SHARED: ReadonlySet<ProofKey> = new Set(["fence", "kernel", "node-reach", "limits", "work"]);

const saidLevel = (record: ClusterRecord, requirement: ProofKey) =>
  Object.hasOwn(record.accepted, requirement) ? record.accepted[requirement as LowerableRequirement] : undefined;

/**
 * The report (ADR-0089): for each RuntimeClass, one line for each Requirement that a Sandbox needs, then each node that a
 * Sandbox on that RuntimeClass cannot land on, with why. `what` is what the nodes are: `Sandbox node` in `jr2 up`. `also` are
 * lines of Requirements that no node proves, such as the operator's bound.
 */
export function reportLines(opts: {
  record: ClusterRecord;
  states: readonly NodeState[];
  what: string;
  /** The Workflows with Docker access, which has needs of its own. Empty or absent: none has it. `tried`: the Trials of
   * them ran with no Instance that needs them. */
  docker?: readonly string[] | "tried";
  /** Some Workspace needs no default ACL, so `work` at `group` leaves no node out. A line says what such a node takes, also
   * when another fault leaves it out: an admin can accept a lower Level for that fault. */
  noAcl?: boolean;
  /** The Node classes whose selection has the node (ADR-0052); the Instance's own selection has no name. */
  nodeClasses?: (node: string) => readonly string[];
  /** "A query pod is closed", which is of no RuntimeClass. Absent: no Workflow has a Query, and no Trial of it ran. */
  query?: QueryReport;
  also?: ReadonlyArray<{ name: string; state: string; text?: string }>;
}): string[] {
  const nodeOf = (node: string) => {
    const classes = opts.nodeClasses?.(node) ?? [];
    if (classes.length === 0) return node;
    return `${node} (Node class ${classes.map((c) => JSON.stringify(c)).join(", ")})`;
  };
  const lines: string[] = [];
  const noAcl = opts.noAcl === true;
  const needs = needsOf(opts.record, { noAcl });
  const workflows = opts.docker === undefined || opts.docker === "tried" ? [] : opts.docker;
  const docker = opts.docker === "tried" || workflows.length > 0;
  const dockerBy = workflows.length === 0 ? "(needed by Docker access)" : neededBy(workflows);
  // What Docker access needs and a Sandbox with none does not. A kernel of its own is one where the admin accepted `node`,
  // and it has its line above.
  const dockerNeeds = docker
    ? needsOf(opts.record, { docker, noAcl }).filter((n) => !DOCKER_SHARED.has(n.requirement))
    : [];
  for (const runtimeClass of new Set(opts.states.map((s) => s.runtimeClass))) {
    const all = opts.states.filter((s) => s.runtimeClass === runtimeClass);
    const tried = all.filter(wasTried);
    const count = (n: number) => `${n} ${opts.what}${n === 1 ? "" : "s"}`;
    const said = runtimeClass === NO_RUNTIME_CLASS ? "no RuntimeClass" : `RuntimeClass ${runtimeClass}`;
    lines.push(`requirements: ${count(tried.length)}, ${said}`);
    for (const requirement of PROOF_KEYS) {
      const forDocker = dockerNeeds.find((n) => n.requirement === requirement);
      if (forDocker !== undefined) {
        const met = tried.filter((s) => unmetNeeds([forDocker], s.proofs).length === 0).length;
        const of = `${nodesOf(met, tried.length)} ${dockerBy}`;
        lines.push(row(REQUIREMENT_NAMES[requirement], met === 0 ? "not proven" : "proven", of));
        continue;
      }
      const need = needs.find((n) => n.requirement === requirement);
      const accepted = saidLevel(opts.record, requirement);
      if (need === undefined && accepted === undefined) continue;
      const covers =
        accepted !== undefined ? `${accepted.level}, accepted by the cluster's record of ${accepted.date}` : "";
      if (need === undefined) {
        lines.push(row(REQUIREMENT_NAMES[requirement], "lowered", covers));
        continue;
      }
      const met = tried.filter((s) => unmetNeeds([need], s.proofs).length === 0);
      const full = met.filter((s) => s.proofs.get(requirement)?.level === need.levels[0]);
      const of = nodesOf(met.length, tried.length);
      if (met.length === 0) lines.push(row(REQUIREMENT_NAMES[requirement], "not proven", of));
      else if (requirement === "work" && full.length < met.length)
        // The second value of a function, which no record accepts.
        lines.push(row(REQUIREMENT_NAMES[requirement], "proven", `${of} (group on ${met.length - full.length})`));
      else if (full.length === met.length) lines.push(row(REQUIREMENT_NAMES[requirement], "proven", of));
      else lines.push(row(REQUIREMENT_NAMES[requirement], "lowered", `${covers}, ${of}`));
    }
    for (const s of all) {
      const texts = faultTexts(s, needs);
      for (const text of texts) lines.push(`  left out: ${nodeOf(s.node)}: ${text}`);
      if (noAcl && wasTried(s) && s.proofs.get("work")?.level === "group") {
        lines.push(`  only for ${NO_ACL_WORKSPACE}: ${nodeOf(s.node)}: ${REQUIREMENT_NAMES.work}: ${whyGroup(s)}`);
      }
      if (!docker || !wasTried(s) || s.left !== undefined) continue;
      // A node that fails only what Docker access needs still serves each other Sandbox. One that is left out already has
      // each cause that is of Docker access alone here, so that no Requirement is `not proven` with no cause.
      const told = new Set(unmetNeeds(needs, s.proofs).map((n) => whyUnmet(s, n)));
      const more =
        texts.length === 0
          ? needsOf(opts.record, { docker, noAcl })
          : dockerNeeds.filter((n) => !told.has(whyUnmet(s, n)));
      for (const text of faultTexts(s, more)) {
        lines.push(`  left out for Docker access: ${nodeOf(s.node)}: ${text}`);
      }
    }
  }
  if (opts.query !== undefined) lines.push(...queryLines(opts.query));
  for (const a of opts.also ?? []) lines.push(row(a.name, a.state, a.text));
  return lines;
}

/** What each lower Level gives up, as the question of `jr2 cluster accept` and of `jr2 cluster init` states it. */
export const LOWER_LEVEL_RISKS: { [R in LowerableRequirement]: Record<(typeof LOWER_LEVELS)[R][number], string> } = {
  kernel: {
    node:
      "a Sandbox can share the kernel of its node, so code that escapes its container holds the node and each pod on " +
      "it. Docker access still needs a kernel of its own",
  },
  "node-reach": {
    "no-listeners":
      "a Sandbox lands on a node where one read found no vsock listener in the node's network namespace. The read sees " +
      "no listener of another container, and none that starts later, and a Sandbox can reach those",
    open:
      "nothing is proven of the reach of a Sandbox to its node. A Sandbox can connect to each vsock listener of the " +
      "node's kernel, and the Fence does not see vsock",
  },
};

/** One lower Level that would cover a failure. `groupOnly` are the nodes of it that then serve only a Workspace with no Repo
 * Slot, because `work` is `group` there. */
export type Offer = {
  requirement: LowerableRequirement;
  level: LowerLevel;
  nodes: string[];
  whys: string[];
  groupOnly: string[];
};

/** The end of each text that offers a lower Level: what the nodes do not serve after the accept either. */
export const afterAccept = ({ groupOnly }: Offer): string =>
  groupOnly.length === 0
    ? ""
    : `. After it, ${groupOnly.join(", ")} serves only ${NO_ACL_WORKSPACE}, because \`work\` is \`group\` there (ADR-0005)`;

/**
 * The lower Levels that would cover what failed (ADR-0089), for each node that serves no Sandbox now. A node gives an offer
 * only when the Levels together make it serve a Sandbox on one RuntimeClass: a lower Level lowers each Instance of the
 * cluster, so jr2 never offers one that gains no node. The Fence and the limits have no lower Level, so a node that fails
 * one of them, and a node whose pod did not start, give no offer. For each Requirement it is the highest Level that covers
 * each of those nodes. `kind` is the Workspace that the nodes do not serve: `work` has no lower Level, so a node with
 * `group` gives an offer only for one that needs no default ACL. Docker access needs a kernel of its own whatever the
 * admin accepts, so no Level of the kernel helps it.
 */
export function lowerLevelOffers(
  states: readonly NodeState[],
  record: ClusterRecord,
  kind: WorkspaceKind = {},
): Offer[] {
  const needs = needsOf(record, kind);
  const lowerable = (n: Need): n is Need & { requirement: LowerableRequirement } =>
    Object.hasOwn(LOWER_LEVELS, n.requirement) && !(kind.docker && n.requirement === "kernel");
  const covered = unservedNodes(states, needs).flatMap((node) => {
    // The first RuntimeClass, in the order of the record, that lower Levels alone can cover.
    for (const state of states.filter((s) => s.node === node && wasTried(s) && s.left === undefined)) {
      const unmet = unmetNeeds(needs, state.proofs);
      if (unmet.every(lowerable)) return unmet.map((need) => ({ state, need }));
    }
    return [];
  });
  const offers = (Object.keys(LOWER_LEVELS) as LowerableRequirement[]).flatMap((requirement): Offer[] => {
    const of = covered.filter((c) => c.need.requirement === requirement);
    if (of.length === 0) return [];
    const noListeners = of.every(({ state }) => state.proofs.get("node-reach")?.level === "no-listeners");
    return [
      {
        requirement,
        level: requirement === "kernel" ? "node" : noListeners ? "no-listeners" : "open",
        nodes: of.map(({ state }) => state.node),
        whys: of.map(({ state, need }) => `${state.node}: ${whyUnmet(state, need)}`),
        groupOnly: [],
      },
    ];
  });
  // What the nodes serve when the admin accepts each of them.
  const accepted = { ...record.accepted };
  for (const { requirement, level } of offers) Object.assign(accepted, { [requirement]: { level, date: "" } });
  const group = groupOnlyNodes(states, { ...record, accepted }, { docker: kind.docker === true });
  return offers.map((o) => ({ ...o, groupOnly: o.nodes.filter((n) => group.includes(n)) }));
}
