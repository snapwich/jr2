// The Trial of "no reach to the node" for the channel `AF_VSOCK` (ADR-0089, ADR-0085, "The vsock Trial"): short pods on
// each node. A listener on the node's network binds a vsock port, in `jr2-system`. A dialer on the RuntimeClass that the
// Trial judges connects to it. After the dial, a control on the node's network asks the listener whether its socket still
// listens and what it accepted. A refused dial counts only with that control: a host that isolates its guests and a port
// with no listener answer a connect with the same errno.
//
// What the dialer is follows from the kernel that a pod of the RuntimeClass has there, which another Trial told:
//
//   own    A process of a Sandbox can have each right in that kernel: the daemon of Docker access has. So the dialer is a
//          privileged container, in a namespace that the command made (daemon-pod.ts), and dials the host, CID 2. Where the
//          cluster or the node does not run a privileged container, or the policy that keeps one off the node's kernel is
//          not in force, no Sandbox there can have that right, so the dialer has no privilege, and the node gets no Proof
//          of privilege with it ({@link VsockIsolationResult.unprivileged}).
//   node   A Sandbox on the kernel of its node has no privilege there, so the dialer has none. It dials the kernel's own
//          loopback too, CID 1, and each connection that the listener accepted counts.
//
// A dialer whose kernel has no `AF_VSOCK` dialed nothing. That is the proof only when no process there can get the family
// (ADR-0085): the kernel already tried to load it for the call, a process with no capability cannot load a module, and the
// privileged dialer also shows that its kernel takes no module. Where the kernel has no call to load one, no right changes
// that, so there the dialer need not have each capability of its kernel: a runtime can keep one from each container. That
// the guest has no device for vsock is never the proof alone, and a guest that has one, or that cannot tell, gives none.
//
// A node whose kernel has no vsock has no listener to dial. A virtual machine monitor can load the module `vhost_vsock` at
// the start of its first guest, so the listener's answer counts only after a guest ran on the node: a second listener must
// find no vsock too.
//
// The Trial proves the Level `isolated`. The Level `no-listeners` takes the node read (node-read.ts): it found no listener
// on a node that is the top of its kernel (`judgeNodeReach`).

import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { daemonTrialPod } from "./daemon-pod.ts";
import { KIT_POD_SIZES, OPERATOR_NAMESPACE } from "./deploy.ts";
import type { NodeRead } from "./node-read.ts";
import type { NodeObject } from "./nodes.ts";
import type { Verdict } from "./requirements.ts";
import {
  containerStuck,
  createShortPod,
  ctxOf,
  deleteLeftPods,
  firstLine,
  makeSystemNamespace,
  nodeKey,
  noResult,
  onRuntimeClass,
  otherPodFault,
  POD_USER,
  POD_WAIT_MS,
  POLL_MS,
  pollOpts,
  resultLineOf,
  RESTRICTED,
  runShortPods,
  terminatedOf,
  type EndedPod,
  type Json,
  type PollOpts,
  type ShortPod,
} from "./short-pods.ts";
import type { KubeAdmin } from "../kube.ts";

/** The `app` labels of the Trial's pods. */
export const VSOCK_LISTEN_APP = "jr2-vsock-listen";
export const VSOCK_DIAL_APP = "jr2-vsock-dial";
export const VSOCK_CONTROL_APP = "jr2-vsock-control";
/** The start of the output lines of the Trial's programs (`packages/operator/internal/nodefacts`). */
export const VSOCK_LISTEN_PREFIX = "jr2.vsock-listen ";
export const VSOCK_DIAL_PREFIX = "jr2.vsock-dial ";
export const VSOCK_CONTROL_PREFIX = "jr2.vsock-control ";
/** How many times {@link trialVsock} runs the privileged dialer on a node before it runs the plain one. */
const PRIVILEGED_DIALS = 2;
/** The largest number of short pods that run one after the other while one listener serves: each privileged dialer, the
 * plain dialer after them, and the control. */
const VSOCK_LISTEN_PODS = PRIVILEGED_DIALS + 2;
/** How long the listener of the vsock Trial serves after it is ready (ADR-0085). It must outlive each short pod of
 * {@link VSOCK_LISTEN_PODS}, and each one may take {@link POD_WAIT_MS}: a control that finds no listener makes the refusal
 * before it prove nothing, and the node then gets no Proof. The listener ends at its control, so the normal trial does not
 * wait for this bound. */
const VSOCK_LISTEN_LIFE_MS = VSOCK_LISTEN_PODS * POD_WAIT_MS;
/** The deadline of the listener's pod: its own start, which the trial waits for up to {@link POD_WAIT_MS}, and its
 * life. */
const VSOCK_LISTEN_DEADLINE_MS = POD_WAIT_MS + VSOCK_LISTEN_LIFE_MS;
/** The port that the guest dials on a node whose kernel has no vsock: the guest must run there, and there is no listener. */
const NO_LISTENER_PORT = 1024;

/** The host-side listener pod of the vsock Trial (ADR-0085): non-root, no capabilities, `Unconfined`
 * seccomp so `socket(AF_VSOCK)` is permitted, on the node's network in `jr2-system`. It serves its vsock port, and its
 * control on the node's loopback, until the control comes or {@link VSOCK_LISTEN_LIFE_MS}. */
export function vsockListenPod(opts: { name: string; node: string; image: string; token: string }): Json {
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: opts.name,
      namespace: OPERATOR_NAMESPACE,
      labels: { app: VSOCK_LISTEN_APP, "app.kubernetes.io/managed-by": "jr2" },
      annotations: { "jr2.dev/node": opts.node },
    },
    spec: {
      nodeName: opts.node,
      restartPolicy: "Never",
      activeDeadlineSeconds: VSOCK_LISTEN_DEADLINE_MS / 1000,
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      hostNetwork: true,
      tolerations: [{ operator: "Exists" }],
      securityContext: {
        runAsUser: POD_USER,
        runAsGroup: POD_USER,
        runAsNonRoot: true,
        seccompProfile: { type: "Unconfined" },
      },
      containers: [
        {
          name: "listen",
          image: opts.image,
          imagePullPolicy: "IfNotPresent",
          command: ["/manager", "vsock-listen", "--token", opts.token, "--timeout", `${VSOCK_LISTEN_LIFE_MS / 1000}s`],
          terminationMessagePolicy: "FallbackToLogsOnError",
          resources: { requests: { cpu: "10m", memory: "16Mi" }, limits: { memory: "32Mi" } },
          securityContext: RESTRICTED,
        },
      ],
    },
  };
}

/** The kernel that a pod of the RuntimeClass has on the node. */
export type PodKernel = "own" | "node";
/** The CIDs that the dialer dials: the host of a guest, and on the node's kernel its loopback too. */
const CIDS: Record<PodKernel, readonly number[]> = { own: [2], node: [2, 1] };

type DialOpts = {
  name: string;
  node: string;
  image: string;
  port: number;
  token: string;
  runtimeClass: string;
  kernel: PodKernel;
};
const dialCommand = ({ port, token, kernel }: DialOpts): string[] => [
  "/manager",
  "vsock-dial",
  ...["--port", String(port), "--token", token, "--cid", CIDS[kernel].join(","), "--timeout", "5s"],
];

/** The dialer with each right in the kernel of a guest: the container of a Docker daemon, in the command's namespace. */
export const vsockPrivilegedDialPod = (opts: DialOpts & { namespace: string }): Json =>
  daemonTrialPod({ ...opts, app: VSOCK_DIAL_APP, command: dialCommand(opts) });

/** The dialer with no privilege, in `jr2-system`: non-root, no capabilities, `Unconfined` seccomp so that a refusal comes
 * from what separates the kernels and not from the profile. */
export function vsockDialPod(opts: DialOpts): Json {
  const size = KIT_POD_SIZES.guestTrial;
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: opts.name,
      namespace: OPERATOR_NAMESPACE,
      labels: { app: VSOCK_DIAL_APP, "app.kubernetes.io/managed-by": "jr2" },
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
        seccompProfile: { type: "Unconfined" },
      },
      containers: [
        {
          name: "dial",
          image: opts.image,
          imagePullPolicy: "IfNotPresent",
          command: dialCommand(opts),
          terminationMessagePolicy: "FallbackToLogsOnError",
          resources: { requests: { ...size.requests }, limits: { ...size.limits } },
          securityContext: RESTRICTED,
        },
      ],
    },
  };
}

/** The control pod of the vsock Trial (ADR-0085), after the guest's dial: on the node's network in
 * `jr2-system`, it asks the listener on the node's loopback whether its vsock socket still listens and what it accepted.
 * Non-root, no capabilities, the runtime's seccomp profile: it makes a TCP connection alone. */
export function vsockControlPod(opts: {
  name: string;
  node: string;
  image: string;
  port: number;
  token: string;
}): Json {
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: opts.name,
      namespace: OPERATOR_NAMESPACE,
      labels: { app: VSOCK_CONTROL_APP, "app.kubernetes.io/managed-by": "jr2" },
      annotations: { "jr2.dev/node": opts.node },
    },
    spec: {
      nodeName: opts.node,
      restartPolicy: "Never",
      activeDeadlineSeconds: POD_WAIT_MS / 1000,
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      // The listener's control is on the node's loopback.
      hostNetwork: true,
      tolerations: [{ operator: "Exists" }],
      securityContext: {
        runAsUser: POD_USER,
        runAsGroup: POD_USER,
        runAsNonRoot: true,
        seccompProfile: { type: "RuntimeDefault" },
      },
      containers: [
        {
          name: "control",
          image: opts.image,
          imagePullPolicy: "IfNotPresent",
          command: ["/manager", "vsock-control", "--port", String(opts.port), "--token", opts.token],
          terminationMessagePolicy: "FallbackToLogsOnError",
          resources: { requests: { cpu: "10m", memory: "16Mi" }, limits: { memory: "32Mi" } },
          securityContext: RESTRICTED,
        },
      ],
    },
  };
}

/** What `/manager vsock-listen` wrote: the release of its kernel, its vsock port and the TCP port of its control. */
export type VsockListenRead = {
  kernel?: string;
  port?: number;
  control?: number;
  noVsock?: boolean;
  why?: string;
  error?: string;
};

/** The last `jr2.vsock-listen` line in `text`. */
export const vsockListenOf = (text: string | undefined): VsockListenRead | undefined =>
  resultLineOf<VsockListenRead>(VSOCK_LISTEN_PREFIX, text);

/** What `/manager vsock-dial` wrote. `outcome` is the worst one of its dials: `connected`, `error`, `refused`,
 * `no-transport` (the kernel has vsock, and no way to that CID) or `no-vsock` (socket(AF_VSOCK) gave EAFNOSUPPORT, so
 * nothing dialed). `allCaps`: the process had each capability of its kernel. `modules`: what its kernel answered to a
 * request for a module that can load nothing: `absent` (it has no such call), `none` (it refuses it to a process with the
 * right), `taken` or `unread`. `virtioVsock`: its kernel has a virtio-vsock device; no value when the dialer
 * could not read it. */
export type VsockDialRead = {
  kernel?: string;
  seccomp?: string;
  allCaps?: boolean;
  allCapsWhy?: string;
  modules?: string;
  modulesWhy?: string;
  virtioVsock?: boolean;
  virtioVsockWhy?: string;
  outcome?: string;
  matched?: boolean;
  why?: string;
  dials?: Array<{ cid?: number; outcome?: string }>;
};

/** The last `jr2.vsock-dial` line in `text`. */
export const vsockDialOf = (text: string | undefined): VsockDialRead | undefined =>
  resultLineOf<VsockDialRead>(VSOCK_DIAL_PREFIX, text);

/** What the listener answered to the control after the guest's dial (`/manager vsock-control`). */
export type VsockControlRead = {
  port?: number;
  listening?: boolean;
  accepted?: number;
  peers?: number[];
  error?: string;
};

/** The last `jr2.vsock-control` line in `text`. */
export const vsockControlOf = (text: string | undefined): VsockControlRead | undefined =>
  resultLineOf<VsockControlRead>(VSOCK_CONTROL_PREFIX, text);

/** The CID of a host: a connection from a CID above it is of a guest (VMADDR_CID_HOST). */
const VSOCK_CID_HOST = 2;

/** What the vsock Trial concluded for one node. `isolated` is undefined when isolation could not be judged (never taken for
 * isolated). `unprivileged`: why no privileged container ran there, so the dialer had no privilege. A Sandbox with a
 * privileged container was then not tried, and the node gets no Proof of privilege. */
export type VsockIsolationResult = { isolated?: boolean; why: string; unprivileged?: string };

/** The dialer as it ended, on which kernel it had to run, and whether it had to have each right there. */
export type Dialed = { ended?: EndedPod | undefined; kernel: PodKernel; privileged: boolean };

/** What the dialer reported, when it ran on the kernel that it had to; or why the Trial has no result. */
function dialOf(d: Dialed, nodeKernel: string | undefined): { dial: VsockDialRead } | { why: string } {
  const dial = vsockDialOf(terminatedOf(d.ended?.pod)?.message);
  if (d.ended?.stuck !== undefined || dial === undefined) return { why: `the vsock dialer: ${noResult(d.ended)}` };
  if (!nodeKernel || !dial.kernel) {
    return { why: "a kernel version is missing, so the Trial cannot tell on which kernel the dialer ran" };
  }
  if (d.kernel === "own" && dial.kernel === nodeKernel) {
    return { why: `the vsock dialer ran on the node's kernel ${dial.kernel}, not on a kernel of its own` };
  }
  if (d.kernel === "node" && dial.kernel !== nodeKernel) {
    return { why: `the vsock dialer ran on the kernel ${dial.kernel}, not on the node's ${nodeKernel}` };
  }
  return { dial };
}

/** What a dial shows before the control of the listener: `no`, why the dialer had no way to the node; or the verdict, when
 * the control can add nothing to it. */
function dialShows(dialed: Dialed, nodeKernel: string | undefined): { no: string } | VsockIsolationResult {
  const ran = dialOf(dialed, nodeKernel);
  if ("why" in ran) return ran;
  const d = ran.dial;
  if (d.outcome === "connected") {
    return { isolated: false, why: d.why ?? "a pod of the RuntimeClass reached a vsock listener of the node" };
  }
  if (d.seccomp !== "0") {
    return {
      why: `the vsock dialer had seccomp mode ${d.seccomp || "unknown"}, not 0 (Unconfined), so a blocked socket would not prove VMM/host isolation`,
    };
  }
  const noFamilyAtAll = d.outcome === "no-vsock" && d.modules === "absent";
  if (dialed.privileged && d.allCaps !== true && !noFamilyAtAll) {
    return {
      why: `the privileged vsock dialer did not have each capability of its kernel (${d.allCapsWhy ?? "one is missing"}), so a refusal says nothing of a process that has`,
    };
  }
  const cids = CIDS[dialed.kernel];
  if (cids.some((cid) => !d.dials?.some((x) => x.cid === cid))) {
    return { why: `the vsock dialer did not tell of a dial of each CID (${cids.join(", ")})` };
  }
  if (d.outcome === "refused") return { no: d.why ?? "the connect to the node's vsock listener was refused" };
  if (d.outcome === "no-transport") {
    const lacks = d.why ?? "the kernel has no vsock transport";
    if (dialed.kernel === "node") return { no: lacks };
    return {
      why: `${lacks}, so nothing dialed: a process with each right in the guest can load a module, so this is no proof`,
    };
  }
  if (d.outcome === "no-vsock") {
    const lacks = d.why ?? "the kernel has no AF_VSOCK";
    if (dialed.kernel === "node") {
      return { why: `${lacks}, so nothing dialed, and the listener has a vsock socket on the same kernel` };
    }
    if (!dialed.privileged) return { no: `${lacks}, and a process with no capability cannot load it` };
    // A process with each right can use the device with no socket of the kernel's.
    if (d.virtioVsock !== false) {
      const device =
        d.virtioVsock === true
          ? "the guest has a virtio-vsock device, which a process with each right there can use"
          : `the Trial cannot tell whether the guest has a virtio-vsock device (${d.virtioVsockWhy ?? "the dialer did not say"})`;
      return { why: `${lacks}, so nothing dialed, and ${device}: this is no proof` };
    }
    if (d.modules === "absent" || d.modules === "none") {
      return { no: `${lacks}, and that kernel takes no module (${d.modulesWhy ?? "no cause"})` };
    }
    return {
      why:
        `${lacks}, so nothing dialed, and ` +
        (d.modules === "taken"
          ? `that kernel takes modules (${d.modulesWhy ?? "no cause"}), so a process with each right there can add vsock`
          : `the Trial cannot tell whether that kernel takes a module (${d.modulesWhy ?? "the dialer did not say"})`) +
        ": this is no proof",
    };
  }
  return { why: d.why ?? "the vsock dial failed with an unexpected error" };
}

/**
 * Judge one node's Trial (ADR-0085). The dialer must have run on the kernel that a pod of the RuntimeClass has there, with
 * seccomp mode 0 (`Unconfined`), so that a refusal is not of seccomp. The privileged one must have each capability, but
 * where its kernel has neither the family nor a call to load it. A connected dial is `isolated: false`. A refused dial is
 * `isolated: true` only with the control of the listener after it: the listener answered, its vsock socket still listened,
 * it had the port that was dialed, and it accepted nothing. The errno alone is never the proof: a host that isolates its
 * guests and a port with no listener both answer with a reset.
 *
 * `no-transport` is an answer on the node's kernel alone, where the listener is on the same kernel and no process of a
 * Sandbox can load a module. In a guest it is no result: a process with more rights can bring a transport. `no-vsock` is an
 * answer in a guest alone, from a dialer with no privilege, or from a privileged one whose kernel takes no module. Both
 * need the control as a refusal does. Each other result is no result, which is never taken for isolated.
 */
export function vsockIsolationOf(
  dialed: Dialed,
  nodeKernel: string | undefined,
  control?: { ended?: EndedPod; port: number },
): VsockIsolationResult {
  const shown = dialShows(dialed, nodeKernel);
  if (!("no" in shown)) return shown;
  const refused = shown.no;
  const noControl = (cause: string): VsockIsolationResult => ({
    why: `${refused}, and ${cause}: a refusal proves nothing when no listener is there`,
  });
  if (control === undefined) return noControl("the listener had no control after the dial");
  const c = vsockControlOf(terminatedOf(control.ended?.pod)?.message);
  if (control.ended?.stuck !== undefined || c === undefined) {
    return noControl(`the control after the dial gave no result (${noResult(control.ended)})`);
  }
  if (c.error !== undefined) return noControl(`the listener did not answer the control after the dial (${c.error})`);
  if (c.port !== control.port) {
    return noControl(`the listener that answered the control had the port ${c.port ?? "none"}, not ${control.port}`);
  }
  if (c.listening !== true)
    return noControl("the listener's vsock socket did not listen at the control after the dial");
  // On the node's kernel, a pod of the RuntimeClass has a CID of the node, so each peer counts.
  const reached = (c.peers ?? []).filter((cid) => dialed.kernel === "node" || cid > VSOCK_CID_HOST);
  if (reached.length > 0) {
    return {
      isolated: false,
      why: `the node's vsock listener on port ${control.port} accepted a connection from the cid ${reached.join(", ")}`,
    };
  }
  if (typeof c.accepted !== "number") return noControl("the control did not tell what the listener accepted");
  if (c.accepted > 0) {
    return { why: `${refused}, and the listener accepted ${c.accepted} connection(s) during the trial` };
  }
  return { isolated: true, why: `${refused}; the listener answered the control after the dial and accepted nothing` };
}

/** Whether an error of a create is the cluster's refusal of the pod, and no fault of the request. */
const REFUSED = /is forbidden|denied (?:the |)request/i;

type Listener = { port: number; control: number };

/**
 * Run the vsock Trial on each node for one RuntimeClass (ADR-0085). Each node's Trial goes on its own: its dialer starts
 * when its own listener is ready, so a slow node holds back no other node, and the listener outlives the dialer's bound
 * ({@link VSOCK_LISTEN_LIFE_MS}).
 */
export async function trialVsock(
  kube: Pick<KubeAdmin, "create" | "createObject" | "getJson" | "listJson" | "deleteObject" | "logs">,
  opts: {
    nodes: readonly NodeObject[];
    /** The kernel that a pod of the RuntimeClass has on each node, by the Trial of the kernel. */
    kernelOf: (node: string) => PodKernel;
    runtimeClass: string;
    image: string;
    /** The namespace of the privileged dialer, which the command made and where the cluster keeps a privileged container
     * to a RuntimeClass; or why no privileged container may run. */
    privileged: { namespace: string } | { why: string };
    context?: string;
  } & PollOpts,
): Promise<Map<string, VsockIsolationResult>> {
  if (opts.nodes.length === 0) return new Map();
  const ctx = ctxOf(opts.context);
  const now = opts.now ?? Date.now;
  const { image, runtimeClass } = opts;
  await makeSystemNamespace(kube, ctx);
  // A listener lives longer than other short pods, so only one older than twice its deadline was left.
  await deleteLeftPods(
    kube,
    { app: VSOCK_LISTEN_APP, namespace: OPERATOR_NAMESPACE, now: Date.now, leftMs: 2 * VSOCK_LISTEN_DEADLINE_MS },
    ctx,
  );

  /** Wait for a listener: its ports, that the node's kernel has no vsock, or why it cannot serve. The listener names no
   * RuntimeClass, so the cluster's default runtime makes its pod. That runtime can give the pod another kernel or none of
   * the node's vsock, and then neither "no vsock" nor a refusal says a thing of the node. So its answer counts
   * only from the kernel that the node reports. */
  const listenerOf = async (
    made: ShortPod,
    name: string,
    nodeKernel: string | undefined,
  ): Promise<Listener | { noVsock: string } | { why: string }> => {
    const started = now();
    const said = async () =>
      vsockListenOf(await kube.logs({ pod: name, namespace: OPERATOR_NAMESPACE, ...ctx }).catch(() => ""));
    for (;;) {
      const pod = await kube.getJson<ShortPod>({ kind: "pod", name, namespace: OPERATOR_NAMESPACE, ...ctx });
      const other = pod === undefined ? undefined : otherPodFault(made, pod);
      if (other !== undefined) return { why: other };
      const phase = pod?.status?.phase;
      const ended = phase === "Succeeded" || phase === "Failed";
      const line = ended
        ? (vsockListenOf(terminatedOf(pod)?.message) ?? (await said()))
        : phase === "Running"
          ? await said()
          : undefined;
      if ((line?.noVsock === true || line?.port) && (!nodeKernel || line.kernel !== nodeKernel)) {
        return {
          why:
            `the vsock listener ran on the kernel ${line.kernel || "(unknown)"}, not on the node's ` +
            `${nodeKernel || "(unknown)"}, so its answer says nothing of the node`,
        };
      }
      if (line?.noVsock === true) return { noVsock: line.why ?? "node kernel has no AF_VSOCK" };
      if (line?.error !== undefined) return { why: line.error };
      if (ended) return { why: `the vsock listener ended before it listened: ${noResult({ pod })}` };
      if (line?.port && line.port > 0) {
        if (!line.control || line.control <= 0) {
          return { why: "the vsock listener reported no port of its control, so no refusal can be proven" };
        }
        return { port: line.port, control: line.control };
      }
      const waited = now() - started;
      const stuck = containerStuck(pod, waited);
      if (stuck !== undefined) return { why: `the vsock listener could not start: ${stuck}` };
      if (waited >= POD_WAIT_MS) {
        return { why: `the vsock listener was not ready in ${POD_WAIT_MS / 1000} s (${phase ?? "no pod"})` };
      }
      await sleep(opts.pollMs ?? POLL_MS);
    }
  };

  /** Run `use` with a listener on the node, which goes after it in every case. */
  const withListener = async <T>(
    n: NodeObject,
    use: (listener: Awaited<ReturnType<typeof listenerOf>>, token: string) => Promise<T>,
  ): Promise<T> => {
    const node = n.metadata.name;
    const name = `${VSOCK_LISTEN_APP}-${nodeKey(node)}-${randomBytes(4).toString("hex")}`;
    const token = randomBytes(16).toString("hex");
    try {
      const made = await createShortPod(kube, vsockListenPod({ name, node, image, token }), opts);
      return await use(await listenerOf(made, name, n.status?.nodeInfo?.kernelVersion), token);
    } finally {
      // No wait, as for each short pod: a listener on a node whose kubelet does not answer stays Terminating.
      await kube
        .deleteObject({ kind: "pod", name, namespace: OPERATOR_NAMESPACE, wait: false, ...ctx })
        .catch(() => {});
    }
  };

  const one = async (node: string, prefix: string, namespace: string, pod: (name: string) => Json) =>
    (await runShortPods(kube, { nodes: [node], prefix, namespace, pod, ...ctx, ...pollOpts(opts) })).get(node);

  /** Run the dialer of one node. A privileged one that the cluster refuses, or that gives no result two times, is a node
   * where no privileged container runs: the dialer then has no privilege. */
  const dial = async (node: string, port: number, token: string): Promise<Dialed & { unprivileged?: string }> => {
    const kernel = opts.kernelOf(node);
    const with_ = { node, image, port, token, runtimeClass, kernel };
    const plain = async () =>
      await one(node, VSOCK_DIAL_APP, OPERATOR_NAMESPACE, (name) => vsockDialPod({ ...with_, name }));
    if (kernel === "node") return { ended: await plain(), kernel, privileged: false };
    if ("why" in opts.privileged) {
      return { ended: await plain(), kernel, privileged: false, unprivileged: opts.privileged.why };
    }
    const { namespace } = opts.privileged;
    let unprivileged = "";
    for (let attempt = 0; attempt < PRIVILEGED_DIALS; attempt++) {
      let ended: EndedPod | undefined;
      try {
        ended = await one(node, VSOCK_DIAL_APP, namespace, (name) =>
          vsockPrivilegedDialPod({ ...with_, name, namespace }),
        );
      } catch (err) {
        if (!REFUSED.test(err instanceof Error ? err.message : String(err))) throw err;
        unprivileged = firstLine(err).slice(0, 400);
        break;
      }
      if (ended?.stuck === undefined && vsockDialOf(terminatedOf(ended?.pod)?.message) !== undefined) {
        return { ended, kernel, privileged: true };
      }
      unprivileged = noResult(ended);
    }
    return { ended: await plain(), kernel, privileged: false, unprivileged };
  };

  /** The whole Trial of one node: its listener, its dialer, and the control after the dial. */
  const trialOf = async (n: NodeObject): Promise<VsockIsolationResult> => {
    const node = n.metadata.name;
    const nodeKernel = n.status?.nodeInfo?.kernelVersion;
    let unprivileged: string | undefined;
    const dialed = async (port: number, token: string): Promise<Dialed> => {
      const d = await dial(node, port, token);
      unprivileged = d.unprivileged;
      return d;
    };
    const judged = async (): Promise<VsockIsolationResult> => {
      const first = await withListener(n, async (listener, token) => {
        if (!("port" in listener)) return listener;
        const d = await dialed(listener.port, token);
        const shown = dialShows(d, nodeKernel);
        // A connected dial is its own proof, and one that says nothing needs no control.
        if (!("no" in shown)) return shown;
        const ended = await one(node, VSOCK_CONTROL_APP, OPERATOR_NAMESPACE, (name) =>
          vsockControlPod({ name, node, image, port: listener.control, token }),
        );
        return vsockIsolationOf(d, nodeKernel, { ...(ended ? { ended } : {}), port: listener.port });
      });
      if (!("noVsock" in first)) return first;
      // The node's kernel has no vsock now. A guest can bring it: its monitor loads `vhost_vsock` when it starts. So a pod
      // of the RuntimeClass must have run there, and a second listener must still find none.
      const guest = dialOf(await dialed(NO_LISTENER_PORT, randomBytes(16).toString("hex")), nodeKernel);
      if ("why" in guest)
        return { why: `${first.noVsock}, and no guest ran there to show that it brings none: ${guest.why}` };
      if (guest.dial.outcome === "connected") {
        return { isolated: false, why: guest.dial.why ?? "a pod connected to a vsock port of the node" };
      }
      return await withListener(n, async (again) => {
        if ("noVsock" in again) {
          return { isolated: true, why: `${again.noVsock}, also after a guest ran on the node` };
        }
        return {
          why:
            `${first.noVsock} before a guest ran on the node, and not after it` +
            `${"why" in again ? ` (${again.why})` : ": the start of a guest brought vsock"}, so the first answer proves nothing`,
        };
      });
    };
    const verdict = await judged();
    return unprivileged === undefined ? verdict : { ...verdict, unprivileged };
  };

  return new Map(await Promise.all(opts.nodes.map(async (n) => [n.metadata.name, await trialOf(n)] as const)));
}

/** Why a node does not meet the Level `no-listeners` by its read, or undefined when it does (ADR-0085). A read that
 * failed, and a node whose PID namespace is not known, do not meet it. */
export function listenersFault(r: NodeRead | undefined): string | undefined {
  if (r === undefined) return "jr2 did not read the node";
  if (r.vsockOk !== true) return `jr2 cannot read the vsock listeners of the node (${r.vsockWhy ?? "no read"})`;
  if (r.firstPidNamespace === undefined) {
    return `jr2 cannot read whether the node is the top of its kernel (${r.pidNamespaceWhy ?? "no read"})`;
  }
  const ports = (r.vsock ?? []).map((l) => `${l.port}${l.cid === 0xffffffff ? "" : ` (cid ${l.cid})`}`);
  if (ports.length > 0) return `the node has vsock listeners on the ports ${ports.join(", ")}`;
  if (!r.firstPidNamespace) {
    return (
      "the node is a container on another machine's kernel, such as a kind node, so the read does not see the vsock " +
      "listeners of that kernel"
    );
  }
  return undefined;
}

/** The Level of "no reach to the node" that a node proved. */
export function judgeNodeReach(
  trial: VsockIsolationResult,
  read: NodeRead | undefined,
): Verdict<"isolated" | "no-listeners"> {
  if (trial.isolated === true) return { level: "isolated" };
  const why = listenersFault(read);
  if (why === undefined) return { level: "no-listeners" };
  return { cause: trial.isolated === false ? "broken" : "unread", why: `${trial.why}; ${why}` };
}
