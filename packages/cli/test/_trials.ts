// What the pods of the Trials say, and what the cluster's admission answers to their dry runs (ADR-0089), for the fake
// clusters of the tests. By default each property holds. A test makes one false, or makes one fact not readable.

import { DOCKER_TRIAL_APP, WORK_TRIAL_APP } from "../src/converge/function-trials.ts";
import { FENCE_STAND_IN_APP, FENCE_TRIAL_APP, type FenceTarget } from "../src/converge/fence-trial.ts";
import { CLOSED_CALLS, FUNCTION_PEER_APP, FUNCTION_TRIAL_APP } from "../src/converge/query-trial.ts";
import { GUEST_TRIAL_APP, KERNEL_CONTROL_APP } from "../src/converge/guest-trial.ts";
import { VSOCK_CONTROL_APP, VSOCK_DIAL_APP } from "../src/converge/vsock-trial.ts";

export type Json = Record<string, any>;

/** The kernel of a guest, and the boot_id of the guest and of the node. */
export const GUEST_KERNEL = "6.18.56";
export const GUEST_BOOT = "guest-boot";
export const NODE_KERNEL = "6.6.87";
export const NODE_BOOT = "node-boot";
/** The address of the pod that dials. */
export const DIALER_IP = "10.244.0.9";

export const guestLine = (over: object = {}): string =>
  `jr2.guest-read ${JSON.stringify({ kernel: GUEST_KERNEL, bootId: GUEST_BOOT, seccomp: "2", blockedCall: "blocked", ...over })}`;
export const controlLine = (over: object = {}): string =>
  `jr2.kernel-read ${JSON.stringify({ kernel: NODE_KERNEL, bootId: NODE_BOOT, ...over })}`;
export const dialLine = (over: object = {}): string =>
  `jr2.vsock-dial ${JSON.stringify({
    kernel: GUEST_KERNEL,
    seccomp: "0",
    allCaps: true,
    outcome: "refused",
    why: "connect refused (ECONNREFUSED)",
    dials: [{ cid: 2, outcome: "refused" }],
    ...over,
  })}`;
/** The line of a dialer with no privilege on the kernel of its node. */
export const nodeDialLine = (over: object = {}): string =>
  dialLine({
    kernel: NODE_KERNEL,
    allCaps: false,
    dials: [
      { cid: 2, outcome: "refused" },
      { cid: 1, outcome: "refused" },
    ],
    ...over,
  });
/** The Fence's line for the targets of a pod: each holds, but those that `over` answers for. */
export const fenceLine = (
  targets: readonly FenceTarget[],
  over: (t: FenceTarget) => object | undefined = () => undefined,
): string =>
  `jr2.fence-trial ${JSON.stringify(
    targets.map((t) => ({
      name: t.name,
      clause: t.clause ?? "outside",
      verdict: "holds",
      answered: t.clause === "own",
      how: t.clause === "own" ? "connected" : "timeout",
      atEnd: t.clause === "own",
      ...over(t),
    })),
  )}`;

/** The line of the pod of a function for its targets: no dial got an answer, and each call was refused but the
 * one that must work. */
export const functionLine = (
  targets: readonly FenceTarget[],
  over: { dials?: (t: FenceTarget) => object | undefined; calls?: Record<string, object>; holds?: string[] } = {},
): string =>
  `jr2.function-trial ${JSON.stringify({
    dials: JSON.parse(fenceLine(targets, over.dials).slice("jr2.fence-trial ".length)),
    calls: ["ipv4", ...Object.keys(CLOSED_CALLS)].map((call) => ({
      call,
      result: call === "ipv4" ? "allowed" : "refused",
      ...over.calls?.[call],
    })),
    holds: over.holds ?? [],
  })}`;

/** What a pod that dials the one of a function says of its one target: the pod in the place of the Orchestrator gets an
 * answer, and the peer none. */
export const execFence = (
  argv: readonly string[],
  over?: (t: FenceTarget) => object | undefined,
): { code: number; stdout: string; stderr: string } => ({
  code: 0,
  stdout: `${fenceLine(JSON.parse(argv[2]!) as FenceTarget[], over)}\n`,
  stderr: "",
});

export const ended = (message: string): Json => ({
  phase: "Succeeded",
  podIP: DIALER_IP,
  containerStatuses: [{ state: { terminated: { message, exitCode: 0 } } }],
});

/** How the pod of a Trial ends: its status, and its log. Undefined for a pod of no Trial. `say` gives another
 * termination message for an app on a node. */
export function trialPod(
  pod: Json,
  say: (app: string, node: string) => string | undefined = () => undefined,
): { status: Json; log?: string } | undefined {
  const app = pod.metadata.labels?.app as string;
  const said = say(app, pod.spec.nodeName as string);
  const command = pod.spec.containers[0].command as string[];
  const by: Record<string, () => string> = {
    [GUEST_TRIAL_APP]: () => guestLine(),
    [KERNEL_CONTROL_APP]: () => controlLine(),
    [WORK_TRIAL_APP]: () => 'jr2.work-trial {"result":"works"}',
    [DOCKER_TRIAL_APP]: () => 'jr2.docker-read {"result":"works"}',
    [VSOCK_CONTROL_APP]: () => 'jr2.vsock-control {"port":41234,"listening":true,"accepted":0}',
    [VSOCK_DIAL_APP]: () =>
      command[command.indexOf("--cid") + 1] === "2,1"
        ? nodeDialLine()
        : dialLine(pod.spec.containers[0].securityContext.privileged === true ? {} : { allCaps: false }),
    [FENCE_TRIAL_APP]: () => fenceLine(JSON.parse(command[2]!) as FenceTarget[]),
  };
  if (app === FENCE_STAND_IN_APP || app === FUNCTION_PEER_APP || app === FUNCTION_TRIAL_APP) {
    const last = [...(pod.metadata.name as string)].reduce((sum, c) => (sum * 31 + c.charCodeAt(0)) % 200, 7);
    return {
      status: {
        phase: "Running",
        podIP: `10.244.0.${last + 20}`,
        containerStatuses: [{ ready: true, restartCount: 0, state: {} }],
      },
      log:
        app === FUNCTION_TRIAL_APP
          ? `jr2.fence-stand-in {"ports":["tcp/8445"]}\n${said ?? functionLine(JSON.parse(command.at(-2)!) as FenceTarget[])}\n`
          : 'jr2.fence-stand-in {"ports":["udp/53","tcp/53","tcp/80","tcp/443","tcp/7443","tcp/7444"]}\n',
    };
  }
  const line = said ?? by[app]?.();
  return line === undefined ? undefined : { status: ended(line) };
}

type Term = { matchExpressions?: Array<{ key: string; operator: string; values?: string[] }> };
const nodeTerms = (pod: Json): Term[] =>
  pod.spec.affinity?.nodeAffinity?.requiredDuringSchedulingIgnoredDuringExecution?.nodeSelectorTerms ?? [];
const onKernelProof = (pod: Json, runtimeClass: string): boolean =>
  nodeTerms(pod).length > 0 &&
  nodeTerms(pod).every((t) =>
    (t.matchExpressions ?? []).some(
      (e) =>
        e.key === `kernel.proof.jr2.dev.node-restriction.kubernetes.io/${runtimeClass}` &&
        e.operator === "In" &&
        String(e.values) === "own",
    ),
  );

/** What the kubelet makes of a pod with a `nodeName` whose required node affinity the node's labels do not meet, or
 * undefined when it runs it (measured on kind, 2026-12-26). */
export function rejectedByNode(pod: Json, labels: Record<string, string> = {}): Json | undefined {
  const terms = nodeTerms(pod);
  const meets = (t: Term) => (t.matchExpressions ?? []).every((e) => (e.values ?? []).includes(labels[e.key]!));
  if (terms.length === 0 || terms.some(meets)) return undefined;
  return { phase: "Failed", reason: "NodeAffinity", message: "Pod was rejected: Predicate NodeAffinity failed" };
}

/** The admission of a cluster, as the Trials' dry runs ask it. By default each policy of jr2 is in force. */
export class FakeAdmission {
  /** The labels of each namespace. */
  namespaces = new Map<string, Record<string, string>>();
  /** The policy `jr2-sandbox-privileged`, the Pod Security admission, and the policy `jr2-operator-boundary`. */
  guard = true;
  podSecurity = true;
  boundary = true;
  /** Whether the policy `jr2-operator-boundary` is on the cluster at all. */
  boundaryThere = true;
  /** Another party's refusal of each privileged pod that jr2's policy admits, and of each one that it must deny. */
  refusePrivileged?: string;
  refuseBare?: string;
  /** Another cause that refuses the write of the operator's ServiceAccount. */
  refuseOperator?: string;
  /** Each dry run, with the user that it was made as. */
  asked: Array<{ object: Json; as?: string }> = [];

  /** The refusal of a server-side dry run, or undefined when the cluster admits it. */
  refusal(object: Json, as?: string): string | undefined {
    this.asked.push({ object, ...(as !== undefined ? { as } : {}) });
    const labels = this.namespaces.get(object.metadata.namespace) ?? {};
    const denied = (policy: string) =>
      `Error from server (Forbidden): ValidatingAdmissionPolicy '${policy}' with binding '${policy}' denied request: no`;
    if (object.kind === "ConfigMap") {
      if (this.refuseOperator !== undefined) return this.refuseOperator;
      return this.boundary && this.boundaryThere && !labels["jr2.dev/instance"]
        ? denied("jr2-operator-boundary")
        : undefined;
    }
    if (this.podSecurity && labels["pod-security.kubernetes.io/enforce"] === "restricted") {
      return (
        `Error from server (Forbidden): pods "${object.metadata.name}" is forbidden: violates PodSecurity ` +
        `"restricted:latest": privileged (container "dockerd" must not set securityContext.privileged=true)`
      );
    }
    const runtimeClass = object.spec.runtimeClassName as string | undefined;
    if (runtimeClass !== undefined && onKernelProof(object, runtimeClass)) return this.refusePrivileged;
    if (this.refuseBare !== undefined) return this.refuseBare;
    return this.guard ? denied("jr2-sandbox-privileged") : undefined;
  }
}
