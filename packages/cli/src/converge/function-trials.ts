// The Trials of what a Sandbox needs to function, which are no Requirement (ADR-0089): each gives a Proof as a Requirement
// does, so a node where one fails is left out for the Sandboxes that need it.
//
//   work     two users share an emptyDir, as on `/work` (ADR-0005). The group is the pod's `fsGroup`, as the work group is,
//            and the two users have it in common alone. The Proof is `group` when the first user writes a file that the second
//            one made for that group. It is `full` when also a default ACL works: the first user sets one on a folder, the
//            second one makes a file there for itself alone, and the first one has the rights of the group on it. Three containers of one pod, one after the other, on
//            the RuntimeClass (`/manager work-trial`), in `jr2-system`.
//   docker   the kernel's overlay works on the folder of Docker's data, and its packet filter answers, without which the
//            daemon does not start, in a privileged container, which must also start (`/manager docker-read`, daemon-pod.ts),
//            in a namespace that the command made.
//
// Neither reads what kind of mount the folder is: the Trial judges what happens there.

import { daemonTrialPod } from "./daemon-pod.ts";
import { KIT_POD_SIZES, OPERATOR_NAMESPACE } from "./deploy.ts";
import type { FunctionValue } from "./proofs.ts";
import type { Verdict } from "./requirements.ts";
import {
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

/** The `app` labels of the Trials' pods. */
export const WORK_TRIAL_APP = "jr2-work-trial";
export const DOCKER_TRIAL_APP = "jr2-docker-trial";
/** The start of the result line of each program (`packages/operator/internal/nodefacts`). */
export const WORK_TRIAL_PREFIX = "jr2.work-trial ";
export const DOCKER_READ_PREFIX = "jr2.docker-read ";
/** Where the pods mount their emptyDir. */
const WORK_DIR = "/work";
const DOCKER_DATA_DIR = "/var/lib/docker";
/** The second user of the Trial of `work`, with a primary group of its own, and the `fsGroup` that it shares with the
 * first. */
const OTHER_USER = POD_USER - 1;
const SHARED_GROUP = POD_USER - 2;

/** The pod of the Trial of `work` on one node. */
export function workTrialPod(opts: { name: string; node: string; image: string; runtimeClass: string }): Json {
  const size = KIT_POD_SIZES.guestTrial;
  const step = (name: "acl" | "file" | "read", runAsUser: number) => ({
    name,
    image: opts.image,
    imagePullPolicy: "IfNotPresent",
    command: ["/manager", "work-trial", "--dir", WORK_DIR, "--step", name, "--group", String(SHARED_GROUP)],
    terminationMessagePolicy: "FallbackToLogsOnError",
    resources: { requests: { ...size.requests }, limits: { ...size.limits } },
    securityContext: { ...RESTRICTED, runAsUser, runAsGroup: runAsUser },
    volumeMounts: [{ name: "work", mountPath: WORK_DIR }],
  });
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: opts.name,
      namespace: OPERATOR_NAMESPACE,
      labels: { app: WORK_TRIAL_APP, "app.kubernetes.io/managed-by": "jr2" },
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
        fsGroup: SHARED_GROUP,
        seccompProfile: { type: "RuntimeDefault" },
      },
      initContainers: [step("acl", POD_USER), step("file", OTHER_USER)],
      containers: [step("read", POD_USER)],
      volumes: [{ name: "work", emptyDir: {} }],
    },
  };
}

type FunctionRead = { result?: string; why?: string };

/** Judge the pod of one node by its line. Each text but `works`, and `group` of `work`, is a failure. */
export function judgeFunction(
  ended: EndedPod | undefined,
  of: { prefix: string; what: string; runtimeClass: string },
): Verdict<FunctionValue> {
  const on = `${of.what} on ${saidClass(of.runtimeClass)}`;
  const r =
    ended?.stuck === undefined ? resultLineOf<FunctionRead>(of.prefix, terminatedOf(ended?.pod)?.message) : undefined;
  if (r === undefined) return { cause: "unread", why: `${on} gave no result: ${noResult(ended)}` };
  if (r.result === "works") return { level: "full" };
  const why = `${on}: ${r.why ?? "it gave no cause"}`;
  if (r.result === "group" && of.prefix === WORK_TRIAL_PREFIX) return { level: "group", less: why };
  return { cause: r.result === "broken" ? "broken" : "unread", why };
}

type Kube = Pick<KubeAdmin, "createObject" | "getJson" | "listJson" | "deleteObject">;
type TrialOpts = { nodes: readonly string[]; runtimeClass: string; image: string; context?: string } & PollOpts;

const judged = (ended: ReadonlyMap<string, EndedPod>, opts: TrialOpts, of: { prefix: string; what: string }) =>
  new Map(opts.nodes.map((n) => [n, judgeFunction(ended.get(n), { ...of, runtimeClass: opts.runtimeClass })]));

/** Run the Trial of `work` on each node. */
export async function trialWork(kube: Kube, opts: TrialOpts): Promise<Map<string, Verdict<FunctionValue>>> {
  const ended = await runShortPods(kube, {
    ...opts,
    prefix: WORK_TRIAL_APP,
    namespace: OPERATOR_NAMESPACE,
    pod: (name, node) => workTrialPod({ name, node, image: opts.image, runtimeClass: opts.runtimeClass }),
  });
  return judged(ended, opts, { prefix: WORK_TRIAL_PREFIX, what: "an emptyDir that two users of a pod share" });
}

/** Run the Trial of `docker` on each node, in `namespace`, which the command made. */
export async function trialDocker(
  kube: Kube,
  opts: TrialOpts & { namespace: string },
): Promise<Map<string, Verdict<FunctionValue>>> {
  const ended = await runShortPods(kube, {
    ...opts,
    prefix: DOCKER_TRIAL_APP,
    pod: (name, node) =>
      daemonTrialPod({
        app: DOCKER_TRIAL_APP,
        name,
        node,
        namespace: opts.namespace,
        image: opts.image,
        runtimeClass: opts.runtimeClass,
        command: ["/manager", "docker-read", "--data", DOCKER_DATA_DIR],
        dataDir: DOCKER_DATA_DIR,
      }),
  });
  return judged(ended, opts, { prefix: DOCKER_READ_PREFIX, what: "Docker's data in a privileged container" });
}
