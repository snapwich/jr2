// The Trials of "a kernel of its own" and of "the pod's limits hold" (ADR-0089), which read short pods with no privilege.
// One runs on the RuntimeClass of a Sandbox (`/manager guest-read` of the operator image), and prints the release and the
// boot_id of its kernel, the seccomp mode of its process, and what a call that the profile `RuntimeDefault` blocks did.
// After it, a control runs on the same node with no RuntimeClass (`/manager kernel-read`): it prints which kernel runs
// there now, because the version that the node's API object holds can be of the boot before.
//
// The kernel of a Sandbox is its own when both facts differ from the control's: two kernels of one release differ in the
// boot_id. The limits hold when the mode is 2 and the call was blocked: a mode alone does not show a profile that permits
// each call. The limits have one more clause, which is of the cluster and not of a node: it refuses a privileged pod on
// the node's kernel ({@link nodePrivilegeFault}).

import { setTimeout as sleep } from "node:timers/promises";
import { SANDBOX_PRIVILEGED_POLICY } from "@jr2/orchestrator/internal";
import { NO_RUNTIME_CLASS } from "./cluster-record.ts";
import { KIT_POD_SIZES, OPERATOR_NAMESPACE } from "./deploy.ts";
import { daemonProbePod } from "./daemon-pod.ts";
import { deniedByPodSecurity, deniedByPolicy, dryRun } from "./dry-run.ts";
import type { Fault, Verdict } from "./requirements.ts";
import {
  firstLine,
  noResult,
  onRuntimeClass,
  POD_USER,
  POD_WAIT_MS,
  resultLineOf,
  RESTRICTED,
  runShortPods,
  saidClass,
  terminatedOf,
  type EndedPod,
  type Json,
  type PollOpts,
} from "./short-pods.ts";
import type { KubeAdmin } from "../kube.ts";

/** The `app` labels of the Trial's pods: the one that stands for a Sandbox, and its control. */
export const GUEST_TRIAL_APP = "jr2-guest-trial";
export const KERNEL_CONTROL_APP = "jr2-kernel-control";
/** The start of the result line of `/manager kernel-read`. */
export const KERNEL_READ_PREFIX = "jr2.kernel-read ";
/** How long the Pod Security level of a new namespace may take to be in force. */
const SETTLE_MS = 5_000;
/** The start of the result line of `/manager guest-read` (`packages/operator/internal/nodefacts`). */
export const GUEST_READ_PREFIX = "jr2.guest-read ";

/** A pod of the Trial on one node, in `jr2-system`, with no privilege. The label of its app is its one label of a kind, so
 * nothing takes it for a pod of a Sandbox. */
function readerPod(opts: {
  app: string;
  program: string;
  name: string;
  node: string;
  image: string;
  runtimeClass: string;
}): Json {
  const size = KIT_POD_SIZES.guestTrial;
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: opts.name,
      namespace: OPERATOR_NAMESPACE,
      labels: { app: opts.app, "app.kubernetes.io/managed-by": "jr2" },
      annotations: { "jr2.dev/node": opts.node },
    },
    spec: {
      nodeName: opts.node,
      ...onRuntimeClass(opts.runtimeClass),
      restartPolicy: "Never",
      activeDeadlineSeconds: POD_WAIT_MS / 1000,
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      tolerations: [{ operator: "Exists" }],
      securityContext: {
        runAsUser: POD_USER,
        runAsGroup: POD_USER,
        runAsNonRoot: true,
        seccompProfile: { type: "RuntimeDefault" },
      },
      containers: [
        {
          name: "trial",
          image: opts.image,
          imagePullPolicy: "IfNotPresent",
          command: ["/manager", opts.program],
          terminationMessagePolicy: "FallbackToLogsOnError",
          resources: { requests: { ...size.requests }, limits: { ...size.limits } },
          securityContext: RESTRICTED,
        },
      ],
    },
  };
}

type PodOpts = { name: string; node: string; image: string };
/** The Trial's pod of one node: on the RuntimeClass of a Sandbox, as a Sandbox. */
export const guestTrialPod = (opts: PodOpts & { runtimeClass: string }): Json =>
  readerPod({ ...opts, app: GUEST_TRIAL_APP, program: "guest-read" });
/** The control of one node: with no RuntimeClass. */
export const kernelControlPod = (opts: PodOpts): Json =>
  readerPod({ ...opts, app: KERNEL_CONTROL_APP, program: "kernel-read", runtimeClass: NO_RUNTIME_CLASS });

/** Which kernel a pod runs on. An empty fact is one that the pod could not read, with its cause in `kernelWhy`. */
export type KernelRead = { kernel?: string; bootId?: string; kernelWhy?: string };
/** What the pod on the RuntimeClass read of its own kernel (`/manager guest-read`). */
export type GuestRead = KernelRead & {
  seccomp?: string;
  seccompWhy?: string;
  blockedCall?: string;
  blockedCallWhy?: string;
};

/** The guest read in the termination message of the Trial's pod, when it has one. */
export const guestReadOf = (message: string | undefined): GuestRead | undefined =>
  resultLineOf<GuestRead>(GUEST_READ_PREFIX, message);

/** The pods of one node as they ended: the one on the RuntimeClass, and the control, which runs when the first one gave a
 * result. */
export type GuestPods = { guest?: EndedPod; control?: EndedPod };

/** Run the Trial's pods on each node: the one on the RuntimeClass, and after it the control. A node that changed its
 * kernel between the two has a control whose release is not the one that the node reported before them. */
export async function runGuestTrial(
  kube: Pick<KubeAdmin, "createObject" | "getJson" | "listJson" | "deleteObject">,
  opts: { nodes: readonly string[]; runtimeClass: string; image: string; context?: string } & PollOpts,
): Promise<Map<string, GuestPods>> {
  const { image, runtimeClass } = opts;
  const on = { ...opts, namespace: OPERATOR_NAMESPACE };
  const guests = await runShortPods(kube, {
    ...on,
    prefix: GUEST_TRIAL_APP,
    pod: (name, node) => guestTrialPod({ name, node, image, runtimeClass }),
  });
  const controls = await runShortPods(kube, {
    ...on,
    nodes: opts.nodes.filter((n) => guestReadOf(terminatedOf(guests.get(n)?.pod)?.message) !== undefined),
    prefix: KERNEL_CONTROL_APP,
    pod: (name, node) => kernelControlPod({ name, node, image }),
  });
  return new Map(
    opts.nodes.map((n) => {
      const [guest, control] = [guests.get(n), controls.get(n)];
      return [n, { ...(guest ? { guest } : {}), ...(control ? { control } : {}) }];
    }),
  );
}

const read = (v: unknown): v is string => typeof v === "string" && v !== "";
const unread = (why: string): Fault => ({ cause: "unread", why });

/** Judge the pods of one node, whose API object gave the kernel version `nodeKernel` before them. A pod that gave no
 * result fails both Requirements. */
export function judgeGuest(
  pods: GuestPods | undefined,
  runtimeClass: string,
  nodeKernel: string | undefined,
): { kernel: Verdict<"own">; limits: Verdict<"full"> } {
  const on = `a pod on ${saidClass(runtimeClass)}`;
  const g = pods?.guest?.stuck === undefined ? guestReadOf(terminatedOf(pods?.guest?.pod)?.message) : undefined;
  if (g === undefined) {
    const fault = unread(`${on} gave no result: ${noResult(pods?.guest)}`);
    return { kernel: fault, limits: fault };
  }
  return { kernel: kernelOf(g, pods?.control, on, nodeKernel), limits: limitsOf(g, on) };
}

function kernelOf(
  g: GuestRead,
  control: EndedPod | undefined,
  on: string,
  nodeKernel: string | undefined,
): Verdict<"own"> {
  const c =
    control?.stuck === undefined
      ? resultLineOf<KernelRead>(KERNEL_READ_PREFIX, terminatedOf(control?.pod)?.message)
      : undefined;
  // One fact that is equal shows the node's kernel, whatever else is not known.
  if (read(g.kernel) && (g.kernel === c?.kernel || g.kernel === nodeKernel)) {
    return { cause: "broken", why: `${on} runs on the node's kernel ${g.kernel}` };
  }
  if (read(g.bootId) && g.bootId === c?.bootId) {
    return { cause: "broken", why: `${on} runs on the node's kernel: its boot_id is the one of the node, ${g.bootId}` };
  }
  if (!nodeKernel) return unread("the node reports no kernel version, so jr2 cannot compare with it");
  if (!read(g.kernel) || !read(g.bootId)) {
    return unread(`${on} could not read which kernel it runs on (${g.kernelWhy ?? "no cause"})`);
  }
  if (c === undefined) return unread(`the control pod on the node's kernel gave no result: ${noResult(control)}`);
  if (!read(c.kernel) || !read(c.bootId)) {
    return unread(`the control pod could not read which kernel the node runs (${c.kernelWhy ?? "no cause"})`);
  }
  if (c.kernel !== nodeKernel) {
    return unread(
      `the control pod, which names no RuntimeClass, ran on the kernel ${c.kernel}, and the node reports ${nodeKernel}: ` +
        "the node changed its kernel, or its default runtime gives a pod another one, so jr2 has nothing to compare with",
    );
  }
  return { level: "own" };
}

function limitsOf(g: GuestRead, on: string): Verdict<"full"> {
  if (g.blockedCall === "allowed") {
    return {
      cause: "broken",
      why: `a call that the seccomp profile RuntimeDefault blocks succeeded in ${on}: the runtime does not apply the pod's profile`,
    };
  }
  if (!read(g.seccomp)) return unread(`${on} could not read its seccomp mode (${g.seccompWhy ?? "no cause"})`);
  if (g.seccomp !== "2") {
    return {
      cause: "broken",
      why: `${on} has the seccomp mode ${g.seccomp}, not 2: the runtime does not apply the pod's seccomp profile`,
    };
  }
  if (g.blockedCall !== "blocked") {
    return unread(
      `${on} could not tell whether the seccomp profile blocks a call (${g.blockedCallWhy ?? "it did not say"})`,
    );
  }
  return { level: "full" };
}

/**
 * The clause of the limits that is of the cluster: it refuses a privileged pod on the node's kernel in `namespace`, which
 * has the label of an Instance and the Pod Security level `restricted`. The question is a server-side dry run of a pod with
 * a privileged container and no RuntimeClass. The denial must be of Pod Security or of jr2's policy `jr2-sandbox-privileged`:
 * another one says nothing of the next pod. Gives the fault, or undefined when the clause holds.
 */
export async function nodePrivilegeFault(
  kube: Pick<KubeAdmin, "dryRunCreate">,
  opts: { namespace: string; context?: string } & PollOpts,
): Promise<Fault | undefined> {
  const now = opts.now ?? Date.now;
  const started = now();
  let said = await dryRun(kube, daemonProbePod(opts.namespace, {}), opts);
  // The API server learns the label of a new namespace from a watch.
  while (said.admitted && now() - started < SETTLE_MS) {
    await sleep(opts.pollMs ?? 1_000);
    said = await dryRun(kube, daemonProbePod(opts.namespace, {}), opts);
  }
  if (said.admitted) {
    return {
      cause: "broken",
      why:
        "the cluster admits a privileged pod on the node's kernel in the namespace of an Instance at the Pod Security " +
        "level `restricted` (a server-side dry run, which makes nothing): its Pod Security admission is off, or it exempts " +
        "that namespace or this user",
    };
  }
  if (deniedByPodSecurity(said.why) || deniedByPolicy(said.why, SANDBOX_PRIVILEGED_POLICY)) return undefined;
  return unread(
    "the cluster refused a privileged pod on the node's kernel (a server-side dry run), and the refusal is not of Pod " +
      `Security: ${firstLine(said.why).slice(0, 400)}`,
  );
}
