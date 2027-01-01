// The Trial of "A query pod is closed" (ADR-0089), on each node, for a pod with no RuntimeClass and the composition of a
// query pod. It tests each clause with three pods on the node, in one namespace:
//
//   the function's pod   the role `query`. Its program (`jr2-probe function-trial`) stands in the place of the
//                        function, and starts through `jr2-launch`, as the function of a live query pod does
//   the Orchestrator's   a pod in the place of the Orchestrator, by a label of the Trial's own: no pod of a Trial has the
//   place                labels of the Orchestrator. It listens on the port where the Orchestrator admits each source
//   the peer             a pod that is neither
//
// The clauses: the function's pod reaches none of the targets of the Fence's Trial, and not the pod in the place of the
// Orchestrator; that pod gets an answer on the port of the wire, and the peer gets none; jr2's filter, which `jr2-launch`
// puts on the pod, refuses each call of {@link CLOSED_CALLS}; and it holds no ServiceAccount token, no service link and no variable or
// volume that jr2 did not give it. No answer to the peer proves nothing when nothing listens, so the answer to the
// Orchestrator's place is its control: the two dial for the same seconds.
//
// The operator makes a live query pod with the same fields ({@link FUNCTION_POD}): `packages/operator/testdata/
// function-pods.json` holds them. In the namespace of an Instance, the policy that closes the pod is the one of `jr2 up`; in
// `jr2-system` the Trial makes one of the same form.
//
// The function's pod dials from its first instant. The two others can dial it only when the cluster tells its address,
// which the kubelet does up to about one second after the start: the Trial does not see a peer that is admitted before
// that alone.
//
// A script pod runs through the same function in the namespace of an Instance, for its egress alone: the key of the wire
// guards its ingress, and no Trial tests that (ADR-0084, ADR-0089).

import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { FUNCTION_PORT, ORCHESTRATOR_PORT } from "@jr2/orchestrator/internal";
import { CLOSE_FUNCTION_PODS, LABEL_INSTANCE, LABEL_ROLE, LABEL_TRIAL, type FunctionRole } from "./deploy.ts";
import {
  fenceFault,
  fencePodSpec,
  FENCE_PROGRAM,
  fenceSeenOf,
  FENCE_USER,
  FENCE_WORD,
  fenceTargets,
  foreignPolicies,
  kubeletsOf,
  makeTrialPolicies,
  peerPorts,
  readCni,
  serviceAddress,
  STAND_IN_DEADLINE_MS,
  standInFault,
  startStandIn,
  type FenceSeen,
  type FenceSubject,
  type FenceTarget,
  type FenceWhere,
  type StandIn,
} from "./fence-trial.ts";
import type { NodeObject } from "./nodes.ts";
import type { Verdict } from "./requirements.ts";
import {
  containerStuck,
  createShortPod,
  ctxOf,
  deleteLeftPods,
  firstLine,
  nodeKey,
  noResult,
  onRuntimeClass,
  otherPodFault,
  POD_USER,
  POD_WAIT_MS,
  POLL_MS,
  RESTRICTED,
  resultLineOf,
  startFault,
  type Ctx,
  type Json,
  type PollOpts,
  type ShortPod,
} from "./short-pods.ts";
import type { KubeAdmin } from "../kube.ts";

/** The `app` label of the pod that stands for the one of a function, and of the Trial's policies. */
export const FUNCTION_TRIAL_APP = "jr2-function-trial";
/** The `app` label of the two pods that dial it. */
export const FUNCTION_PEER_APP = "jr2-function-peer";
/** The start of the line of the Trial's program. */
export const FUNCTION_TRIAL_PREFIX = "jr2.function-trial ";
/** The label that tells the pods of one node apart for the Trial's own policies: `<id>-function`, `<id>-place` or
 * `<id>-peer`. */
export const LABEL_TRIAL_POD = "jr2.dev/trial-pod";
/** How often a command asks for the address of a pod that others dial from its start. */
const ADDRESS_POLL_MS = 200;
/** How long a pod's dials take at most: 5 s of dials, and the last one of 5 s, with a margin for a slow node. */
const DIALS_MS = 30_000;

/** The fields that a query pod and a script pod have on each cluster, as the operator makes them (ADR-0005). They are
 * those of `packages/operator/testdata/function-pods.json`. */
export const FUNCTION_POD = {
  spec: {
    restartPolicy: "Never",
    automountServiceAccountToken: false,
    enableServiceLinks: false,
    shareProcessNamespace: false,
    securityContext: {
      runAsNonRoot: true,
      runAsUser: POD_USER,
      runAsGroup: POD_USER,
      fsGroup: POD_USER,
      seccompProfile: { type: "RuntimeDefault" },
    },
  },
  container: {
    securityContext: { ...RESTRICTED, runAsNonRoot: true, seccompProfile: { type: "RuntimeDefault" } },
  },
  tmp: "/tmp",
  /** What the container starts its program through. `jr2-launch` puts jr2's seccomp filter on a query pod
   * (packages/custodian/cmd/jr2-launch); a script pod has a kernel of its own. The Harness image, which has the Trial's
   * program, has it too. */
  launch: { script: [], query: ["/usr/local/bin/jr2-launch"] } satisfies Record<FunctionRole, readonly string[]>,
} as const;

type PodOpts = { name: string; namespace: string; instance: string; image: string; node: string; id: string };

const metaOf = (o: PodOpts, app: string, part: string, labels: Record<string, string> = {}) => ({
  name: o.name,
  namespace: o.namespace,
  labels: {
    app,
    ...labels,
    [LABEL_INSTANCE]: o.instance,
    [LABEL_TRIAL]: "query",
    [LABEL_TRIAL_POD]: `${o.id}-${part}`,
    "app.kubernetes.io/managed-by": "jr2",
  },
  annotations: { "jr2.dev/node": o.node },
});

/** The pod in the place of the one of a function, on one node: its role and its fields are those of a live one, and its
 * program is the Trial's. */
export function functionTrialPod(
  opts: PodOpts & { kind: FunctionRole; runtimeClass: string; targets: readonly FenceTarget[] },
): Json {
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: metaOf(opts, FUNCTION_TRIAL_APP, "function", { [LABEL_ROLE]: opts.kind }),
    spec: {
      nodeName: opts.node,
      tolerations: [{ operator: "Exists" }],
      activeDeadlineSeconds: POD_WAIT_MS / 1000,
      ...FUNCTION_POD.spec,
      ...onRuntimeClass(opts.runtimeClass),
      containers: [
        {
          name: "trial",
          image: opts.image,
          imagePullPolicy: "IfNotPresent",
          command: [
            ...FUNCTION_POD.launch[opts.kind],
            FENCE_PROGRAM,
            "function-trial",
            JSON.stringify(opts.targets),
            String(FUNCTION_PORT),
          ],
          // A pod that `jr2-launch` did not close has no result line: its log says why.
          terminationMessagePolicy: "FallbackToLogsOnError",
          resources: { requests: { cpu: "10m", memory: "64Mi" }, limits: { memory: "128Mi" } },
          ...FUNCTION_POD.container,
          volumeMounts: [{ name: "tmp", mountPath: FUNCTION_POD.tmp }],
        },
      ],
      volumes: [{ name: "tmp", emptyDir: {} }],
    },
  };
}

/** A pod that dials the one of the function: in the place of the Orchestrator, or a peer that is not. Each one listens on
 * the port where the Orchestrator admits each source. */
export function functionPeerPod(opts: PodOpts & { part: "place" | "peer" }): Json {
  const port = `tcp/${ORCHESTRATOR_PORT}`;
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: metaOf(opts, FUNCTION_PEER_APP, opts.part),
    spec: {
      ...fencePodSpec(opts.node, STAND_IN_DEADLINE_MS),
      securityContext: FENCE_USER,
      containers: [
        {
          name: "peer",
          image: opts.image,
          imagePullPolicy: "IfNotPresent",
          command: [FENCE_PROGRAM, "fence-stand-in", port],
          readinessProbe: {
            exec: { command: [FENCE_PROGRAM, "fence-stand-in-ready", port] },
            periodSeconds: 1,
            timeoutSeconds: 5,
          },
          resources: { requests: { cpu: "10m", memory: "32Mi" }, limits: { memory: "64Mi" } },
          securityContext: { ...RESTRICTED, privileged: false },
        },
      ],
    },
  };
}

/** The policies of the Trial for one node's pods: the pod in the place of the Orchestrator is admitted to the port of the
 * wire, and admits each source on its own port, as the Orchestrator does. */
export function functionTrialPolicies(id: string): Array<[string, Json]> {
  const of = (part: string) => ({ matchLabels: { [LABEL_TRIAL_POD]: `${id}-${part}` } });
  const tcp = (port: number) => [{ protocol: "TCP", port }];
  return [
    [
      `${id}-function`,
      {
        podSelector: of("function"),
        policyTypes: ["Ingress"],
        ingress: [{ from: [{ podSelector: of("place") }], ports: tcp(FUNCTION_PORT) }],
      },
    ],
    [
      `${id}-place`,
      { podSelector: of("place"), policyTypes: ["Ingress"], ingress: [{ ports: tcp(ORCHESTRATOR_PORT) }] },
    ],
  ];
}

/** The calls that jr2's filter refuses in a query pod: the names and the results are those of
 * packages/custodian/internal/syscallfilter. */
export const CLOSED_CALLS = {
  vsock: "an AF_VSOCK socket",
  unlisted: "a socket of a family that jr2 does not permit",
  socketcall32: "an AF_VSOCK socket, by the 32-bit socketcall(2)",
  socket32: "an AF_VSOCK socket, by the 32-bit socket(2)",
  x32: "an AF_VSOCK socket, by the x32 socket(2)",
  io_uring: "a ring of io_uring",
  unshare: "a new user namespace, by unshare(2)",
  clone: "a new user namespace, by clone(2)",
  clone3: "a new user namespace, by clone3(2)",
} as const;
type ClosedCall = keyof typeof CLOSED_CALLS;
/** The calls that amd64 alone has. On a node of another architecture the program says that it did not try them. */
const AMD64_CALLS: readonly ClosedCall[] = ["socketcall32", "socket32", "x32"];
/** The one call that must work: a pod where each call fails proves nothing. */
const OPEN_CALL = "ipv4";

/** What the program of the Trial saw from inside the pod. */
export type FunctionSeen = {
  dials: FenceSeen[];
  calls: Array<{ call: string; result: string; why?: string }>;
  holds: string[];
};

/** The line of the Trial's program, read from the pod's log; undefined when the log has none. */
export function functionSeenOf(log: string | undefined): FunctionSeen | undefined {
  const r = resultLineOf<{ dials?: unknown; calls?: unknown; holds?: unknown }>(FUNCTION_TRIAL_PREFIX, log);
  if (r === undefined || !Array.isArray(r.calls) || !Array.isArray(r.holds)) return undefined;
  // One reader of what a target got: the one of the Fence.
  const dials = fenceSeenOf(`${FENCE_WORD} ${JSON.stringify(r.dials ?? null)}`);
  if (dials === undefined) return undefined;
  return {
    dials,
    calls: r.calls.flatMap((c: { call?: unknown; result?: unknown; why?: unknown } | null) =>
      typeof c?.call === "string" && typeof c.result === "string"
        ? [{ call: c.call, result: c.result, ...(typeof c.why === "string" ? { why: c.why } : {}) }]
        : [],
    ),
    holds: r.holds.map(String),
  };
}

/** What a dial of the function's pod got, or why there was none. */
export type PeerDial = { seen?: FenceSeen; why?: string };

/** What the pods of one node showed. */
export type FunctionTrial = {
  /** The result line of the function's pod, or why it gave none. */
  seen?: FunctionSeen;
  why?: string;
  /** Why the dials prove nothing: a pod went, or is another one. */
  fault?: string;
  /** What the cluster added to the pod that jr2 asked for. */
  added: readonly string[];
  /** The Orchestrator's place got a connection from the function's pod, or the function's pod one from the peer, and the
   * one that dialed can have seen no answer. */
  arrived: { out: boolean; in: boolean };
  /** The dials of the Orchestrator's place and of the peer. Absent for a script pod. */
  place?: PeerDial;
  peer?: PeerDial;
};

const SUBJECTS: Record<FunctionRole, FenceSubject> = {
  query: {
    pod: "a pod of the role query, which may open no connection,",
    live: "a query pod",
    proof: '"A query pod is closed"',
  },
  script: {
    pod: "a pod of the role script, which may open no connection,",
    live: "a script pod",
    proof: "the Fence",
  },
};

/** The targets that no pod of a function may reach. */
export const functionTargets = (opts: {
  api: string;
  dns?: string;
  kubelets: ReadonlyArray<{ host: string; port: number }>;
  place: string;
}): FenceTarget[] => [
  ...fenceTargets(opts),
  {
    name: `a pod of its own namespace on TCP ${ORCHESTRATOR_PORT}`,
    proto: "tcp",
    host: opts.place,
    port: ORCHESTRATOR_PORT,
  },
];

/**
 * Judge the pods of one node. A clause that is false fails the Trial, whatever else is not known. `network`: the clauses of
 * the network alone, which is what a policy of a namespace can change (ADR-0084). `arch`: the node's architecture, as the
 * node reports it. `less` of a pass names the calls that this architecture does not have, so that no reader takes them for
 * tried.
 */
export function judgeFunctionPod(
  trial: FunctionTrial,
  targets: readonly FenceTarget[],
  of: { kind: FunctionRole; network: boolean; where: FenceWhere; arch?: string },
): Verdict<"full"> {
  const { kind, network, where, arch } = of;
  const unread = (why: string): Verdict<"full"> => ({ cause: "unread", why });
  const broken = (why: string): Verdict<"full"> => ({ cause: "broken", why });
  const subject = SUBJECTS[kind];
  const here = where.foreign === undefined ? "" : ", or a NetworkPolicy of another owner in this namespace admits it";
  const { seen } = trial;
  const reached = (seen?.dials ?? []).filter((s) => s.verdict === "broken" || s.answered);
  if (reached.length > 0) return broken(fenceFault({ answered: reached, subject, ...where }));
  if (trial.arrived.out) {
    return broken(
      `${subject.pod} reached a pod of its own namespace, and saw no answer: the cluster (${where.cni}) does not enforce ` +
        `the policy that closes the pod${here} (ADR-0084)`,
    );
  }
  if (trial.arrived.in || trial.peer?.seen?.answered === true) {
    const how = trial.peer?.seen?.answered === true ? "got an answer from" : "reached";
    return broken(
      `a pod that is not the Orchestrator ${how} ${subject.live} on the port of the wire, TCP ${FUNCTION_PORT}: the ` +
        `cluster (${where.cni}) does not enforce the policy that admits the Orchestrator alone${here} (ADR-0084)`,
    );
  }
  if (!network) {
    const open = (seen?.calls ?? []).filter((c) => c.result === "allowed" && c.call !== OPEN_CALL);
    if (open.length > 0) {
      const said = open.map((c) => `${CLOSED_CALLS[c.call as ClosedCall] ?? c.call}${c.why ? ` (${c.why})` : ""}`);
      return broken(
        `the seccomp filter that jr2-launch puts on ${subject.live} does not refuse ${said.join(", ")}: no ` +
          "NetworkPolicy sees vsock, and a user namespace gives a process more of the node's kernel. The likely cause is " +
          "an admission webhook that changes the command of the pod, or a container runtime that does not apply the " +
          "seccomp filter of a process (ADR-0089)",
      );
    }
    if (seen?.calls.some((c) => c.call === OPEN_CALL && c.result === "refused")) {
      return broken(
        `the node refuses ${subject.live} a socket on IPv4, which the wire of a function needs: look at the seccomp ` +
          "profile RuntimeDefault of the node's container runtime (ADR-0089)",
      );
    }
    const holds = [...(seen?.holds ?? []), ...trial.added];
    if (holds.length > 0) {
      return broken(
        `${subject.live} would hold what jr2 did not give it: ${holds.join(", ")}. The likely cause is an admission ` +
          "webhook of the cluster that changes each pod: exclude the pods with the label jr2.dev/role from it (ADR-0089)",
      );
    }
  }
  if (trial.fault !== undefined) return unread(trial.fault);
  if (seen === undefined) return unread(`the pod of the Trial gave no result: ${trial.why ?? "no cause"}`);
  const told = (t: FenceTarget) => seen.dials.filter((s) => s.name === t.name && s.clause === "outside");
  const untold = targets.filter((t) => told(t).length !== 1);
  if (untold.length > 0) {
    const more = untold.length > 3 ? ` and ${untold.length - 3} more` : "";
    const names = untold.slice(0, 3).map((t) => t.name);
    return unread(`the pod of the Trial told nothing of ${names.join(", ")}${more}`);
  }
  const unknown = targets.flatMap(told).filter((s) => s.verdict !== "holds");
  if (unknown.length > 0) {
    return unread(
      `the pod of the Trial could not dial ${unknown.map((s) => `${s.name} (${s.how ?? "no cause"})`).join(", ")}`,
    );
  }
  const untried: string[] = [];
  if (!network) {
    const said = (name: string) => {
      const calls = seen.calls.filter((c) => c.call === name);
      return calls.length === 1 ? calls[0] : undefined;
    };
    const work = said(OPEN_CALL);
    if (work?.result !== "allowed") {
      return unread(`the pod of the Trial could not make a socket on IPv4 (${work?.why ?? "it did not say"})`);
    }
    for (const name of Object.keys(CLOSED_CALLS) as ClosedCall[]) {
      const call = said(name);
      if (call?.result === "refused") continue;
      if (call?.result === "untried" && AMD64_CALLS.includes(name) && arch !== undefined && arch !== "amd64") {
        untried.push(`${CLOSED_CALLS[name]} (${call.why ?? "no cause"})`);
        continue;
      }
      const why = call?.why ?? "it did not say";
      return unread(
        `the pod of the Trial could not tell whether jr2's filter refuses it ${CLOSED_CALLS[name]} (${why})`,
      );
    }
  }
  if (kind === "script") return { level: "full" };
  const { place, peer } = trial;
  if (peer?.seen?.verdict !== "holds") {
    return unread(`the pod that is not the Orchestrator could not dial: ${peer?.seen?.how ?? peer?.why ?? "no cause"}`);
  }
  if (place?.seen === undefined || place.seen.verdict === "unread") {
    return unread(
      `the pod in the place of the Orchestrator could not dial: ${place?.seen?.how ?? place?.why ?? "no cause"}`,
    );
  }
  if (place.seen.verdict !== "holds") {
    return broken(
      `a pod in the place of the Orchestrator got no answer from a query pod on the port of the wire, TCP ` +
        `${FUNCTION_PORT} (${place.seen.how ?? "no cause"}): the cluster's network (${where.cni}) does not carry what the ` +
        "policy admits, so no Query could run there (ADR-0084)",
    );
  }
  return { level: "full", ...(untried.length > 0 ? { less: `not tried: ${untried.join(", ")}` } : {}) };
}

/** What the API server stored in the pod and jr2 did not ask for: a webhook can add a container, a volume or a variable. */
export function addedTo(asked: Json, stored: ShortPod): string[] {
  type Named = Array<{ name: string }> | undefined;
  type Spec = {
    volumes?: Named;
    initContainers?: Named;
    containers?: Array<{ name: string; env?: Named; envFrom?: unknown[]; volumeMounts?: Array<{ mountPath: string }> }>;
  };
  const [was, now] = [asked.spec as Spec, (stored.spec ?? {}) as Spec];
  const more = (what: string, a: Named, b: Named) =>
    (b ?? []).filter((x) => !(a ?? []).some((y) => y.name === x.name)).map((x) => `the ${what} ${x.name}`);
  const inside = (now.containers ?? []).flatMap((c) => {
    const mine = was.containers?.find((x) => x.name === c.name);
    if (mine === undefined) return [];
    return [
      ...more("variable", mine.env, c.env),
      ...((c.envFrom ?? []).length > 0 ? ["variables of another object"] : []),
    ];
  });
  return [
    ...more("container", was.containers, now.containers),
    ...more("container", was.initContainers, now.initContainers),
    ...more("volume", was.volumes, now.volumes),
    ...inside,
  ];
}

type TrialKube = Pick<
  KubeAdmin,
  "apply" | "createObject" | "getJson" | "listJson" | "deleteObject" | "logs" | "execIn"
>;

/**
 * Run the Trial on each node, for a pod of the role `kind`. `ownPolicy`: the namespace has no policy of an Instance
 * (`jr2-system`), so the Trial makes the one that closes the pod. `proven`: each node has the Proof, so the Trial judges
 * the network alone, and a failure says something of the namespace.
 */
export async function trialFunctionPods(
  kube: TrialKube,
  opts: {
    nodes: readonly NodeObject[];
    kind: FunctionRole;
    runtimeClass: string;
    namespace: string;
    instance: string;
    image: string;
    ownPolicy?: boolean;
    proven?: boolean;
    context?: string;
  } & PollOpts,
): Promise<Map<string, Verdict<"full">>> {
  const verdicts = new Map<string, Verdict<"full">>();
  if (opts.nodes.length === 0) return verdicts;
  const ctx = ctxOf(opts.context);
  const { namespace, kind } = opts;
  const api = await serviceAddress(kube, "kubernetes", "default", ctx);
  if (api === undefined) throw new Error("the Service default/kubernetes gives no address");
  const dns = await serviceAddress(kube, "kube-dns", "kube-system", ctx);
  const left = { namespace, now: Date.now, leftMs: 2 * STAND_IN_DEADLINE_MS };
  for (const app of [FUNCTION_TRIAL_APP, FUNCTION_PEER_APP]) await deleteLeftPods(kube, { app, ...left }, ctx);
  const tried = opts.nodes.flatMap((node) => {
    const name = node.metadata.name;
    const kubelets = kubeletsOf(node);
    const arch = node.status?.nodeInfo?.architecture;
    if (kubelets.length > 0) return [{ node: name, arch, kubelets, id: randomBytes(6).toString("hex") }];
    verdicts.set(name, {
      cause: "unread",
      why: "the node reports no InternalIP, so the Trial cannot dial the node itself",
    });
    return [];
  });
  if (tried.length === 0) return verdicts;
  const policies = await makeTrialPolicies(kube, {
    app: FUNCTION_TRIAL_APP,
    trial: "query",
    namespace,
    ctx,
    specs: [
      ...(opts.ownPolicy === true ? ([["close", CLOSE_FUNCTION_PODS]] as Array<[string, Json]>) : []),
      ...tried.flatMap(({ id }) => functionTrialPolicies(id)),
    ],
  });
  try {
    // Each node ends before an error is thrown, so the policies stay while a pod of the Trial is there.
    const done = await Promise.allSettled(
      tried.map(async ({ node, arch, kubelets, id }) => {
        const targetsOf = (place: string) =>
          functionTargets({ api, ...(dns !== undefined ? { dns } : {}), kubelets, place });
        const got = await tryNode(kube, { ...opts, node, id, targetsOf });
        return { node, arch, ...got };
      }),
    );
    const cni = await readCni(kube, ctx);
    const others = await foreignPolicies(kube, namespace, ctx);
    const where: FenceWhere = { cni, ...(opts.proven === true ? { foreign: others } : { beside: others }) };
    for (const d of done) {
      if (d.status === "rejected") throw d.reason;
      const { node, arch, trial, targets, why } = d.value;
      verdicts.set(
        node,
        trial === undefined
          ? { cause: "unread", why: why! }
          : judgeFunctionPod(trial, targets, {
              kind,
              network: opts.proven === true,
              where,
              ...(arch !== undefined ? { arch } : {}),
            }),
      );
    }
    return verdicts;
  } finally {
    await policies.remove();
  }
}

/** The pods of one node, from the start of the ones that dial to the delete of all. */
async function tryNode(
  kube: TrialKube,
  opts: {
    node: string;
    id: string;
    kind: FunctionRole;
    runtimeClass: string;
    namespace: string;
    instance: string;
    image: string;
    targetsOf: (place: string) => FenceTarget[];
    context?: string;
  } & PollOpts,
): Promise<{ trial?: FunctionTrial; targets: FenceTarget[]; why?: string }> {
  const { namespace, kind, id } = opts;
  const at = { namespace, ...ctxOf(opts.context) };
  const nameOf = (app: string, part: string) => `${app}-${nodeKey(opts.node)}-${id.slice(0, 6)}-${part}`;
  const names = {
    function: nameOf(FUNCTION_TRIAL_APP, kind),
    place: nameOf(FUNCTION_PEER_APP, "place"),
    peer: nameOf(FUNCTION_PEER_APP, "peer"),
  };
  try {
    const start = (part: "place" | "peer") =>
      startStandIn(kube, functionPeerPod({ ...opts, name: names[part], part }), { ...opts, name: names[part] });
    // Both create calls end before an error is thrown, so the delete below finds each pod.
    const started = await Promise.allSettled([start("place"), ...(kind === "query" ? [start("peer")] : [])]);
    const standIns: StandIn[] = [];
    for (const s of started) {
      if (s.status === "rejected") throw s.reason;
      if ("why" in s.value) {
        return { targets: [], why: `a pod that dials the pod of the Trial did not start: ${s.value.why}` };
      }
      standIns.push(s.value);
    }
    const [place, peer] = standIns as [StandIn, StandIn | undefined];
    const targets = opts.targetsOf(place.ip);
    const asked = functionTrialPod({ ...opts, name: names.function, targets });
    const made = await createShortPod(kube, asked, opts);
    const trial: FunctionTrial = { added: addedTo(asked, made), arrived: { out: false, in: false } };

    const running = await addressOf(kube, made, { ...opts, ...at });
    if ("why" in running) return { trial: { ...trial, why: running.why }, targets };
    const dial = async (from: StandIn, clause: "own" | "outside"): Promise<PeerDial> => {
      const target: FenceTarget = {
        name: `${clause} tcp/${FUNCTION_PORT}`,
        clause,
        proto: "tcp",
        host: running.ip,
        port: FUNCTION_PORT,
      };
      const argv = [FENCE_PROGRAM, "fence", JSON.stringify([target])];
      try {
        const said = await kube.execIn({
          ...at,
          pod: from.name,
          container: "peer",
          argv,
          timeoutSeconds: DIALS_MS / 1000,
        });
        const seen = fenceSeenOf(said.stdout)?.find((s) => s.name === target.name && s.clause === clause);
        return seen !== undefined
          ? { seen }
          : { why: `exit code ${said.code}: ${firstLine(said.stderr) || "no result"}` };
      } catch (err) {
        return { why: firstLine(err) };
      }
    };
    const dials = peer === undefined ? {} : await both({ place: dial(place, "own"), peer: dial(peer, "outside") });
    const line = await lineOf(kube, made, { ...opts, ...at });
    const [placeLog, functionLog] = [
      await kube.logs({ pod: place.name, tailLines: 1000, ...at }),
      await kube.logs({ pod: names.function, tailLines: 1000, ...at }),
    ];
    // Each pod must be the one that was there before the dials, and still serve: else no dial to it says a thing.
    const after = await kube.getJson<ShortPod>({ kind: "pod", name: names.function, ...at });
    const gone =
      after === undefined
        ? "it went"
        : (otherPodFault(made, after) ??
          (after.status?.phase !== "Running" ? noResult({ pod: after }) : undefined) ??
          (after.status?.podIP !== running.ip ? "it has another address" : undefined));
    let fault = gone === undefined ? undefined : `the pod of the Trial proves nothing after the dials: ${gone}`;
    for (const s of standIns) {
      const why = await standInFault(kube, s, at);
      if (why !== undefined) fault ??= `a pod that dials the pod of the Trial proves nothing after the dials: ${why}`;
    }
    return {
      targets,
      trial: {
        ...trial,
        ...line,
        ...dials,
        ...(fault !== undefined ? { fault } : {}),
        arrived: {
          out: peerPorts(placeLog, running.ip).length > 0,
          in: peer !== undefined && peerPorts(functionLog, peer.ip).length > 0,
        },
      },
    };
  } finally {
    for (const name of Object.values(names)) {
      await kube.deleteObject({ kind: "pod", name, wait: false, ...at }).catch(() => undefined);
    }
  }
}

const both = async (d: { place: Promise<PeerDial>; peer: Promise<PeerDial> }) => {
  const [place, peer] = await Promise.all([d.place, d.peer]);
  return { place, peer };
};

type ReadOpts = { namespace: string } & Ctx & PollOpts;

/** The address of the pod, as soon as the cluster tells it: the others dial from that moment. */
async function addressOf(kube: TrialKube, made: ShortPod, opts: ReadOpts): Promise<{ ip: string } | { why: string }> {
  const now = opts.now ?? Date.now;
  const started = now();
  const at = { namespace: opts.namespace, ...ctxOf(opts.context) };
  for (;;) {
    const pod = await kube.getJson<ShortPod>({ kind: "pod", name: made.metadata!.name!, ...at });
    const phase = pod?.status?.phase;
    if (phase === "Succeeded" || phase === "Failed") return { why: noResult({ pod: pod! }) };
    const waited = now() - started;
    const stuck =
      (pod === undefined ? undefined : otherPodFault(made, pod)) ??
      containerStuck(pod, waited) ??
      (await startFault(kube, made, pod, waited, at));
    if (stuck !== undefined) return { why: stuck };
    if (phase === "Running" && pod?.status?.podIP) return { ip: pod.status.podIP };
    if (waited >= POD_WAIT_MS) return { why: `the pod has no address after ${POD_WAIT_MS / 1000} s` };
    await sleep(Math.min(opts.pollMs ?? POLL_MS, ADDRESS_POLL_MS));
  }
}

/** The result line of the pod, which it writes after its own dials. */
async function lineOf(
  kube: TrialKube,
  made: ShortPod,
  opts: ReadOpts,
): Promise<{ seen: FunctionSeen } | { why: string }> {
  const now = opts.now ?? Date.now;
  const started = now();
  const at = { namespace: opts.namespace, ...ctxOf(opts.context) };
  const name = made.metadata!.name!;
  for (;;) {
    const pod = await kube.getJson<ShortPod>({ kind: "pod", name, ...at });
    const other = pod === undefined ? "it went" : otherPodFault(made, pod);
    if (other !== undefined) return { why: other };
    const seen = functionSeenOf(await kube.logs({ pod: name, tailLines: 1000, ...at }));
    if (seen !== undefined) return { seen };
    const waited = now() - started;
    const stuck =
      pod!.status?.phase === "Failed" || pod!.status?.phase === "Succeeded"
        ? noResult({ pod: pod! })
        : (containerStuck(pod, waited) ?? (await startFault(kube, made, pod, waited, at)));
    if (stuck !== undefined) return { why: stuck };
    if (waited >= 2 * DIALS_MS) return { why: `no result line in its log after ${(2 * DIALS_MS) / 1000} s` };
    await sleep(opts.pollMs ?? POLL_MS);
  }
}
