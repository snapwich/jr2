// The short pods of jr2 (ADR-0085, "A short pod of jr2's has a bound"): the node read and each pod of a Trial run as one
// pod that ends, on one node, and jr2 reads its result from its termination message. The rules are the same for each:
// the API refuses each pod of a new namespace until the cluster makes its ServiceAccount `default`, so the apply is made
// again for a time; the pods of the same kind that an interrupted command left are deleted first; a pod that cannot
// start has a cause, from the runtime's second failure; and each wait has a bound.
//
// jr2 creates each pod, keeps the uid that the API server gave, and reads a result and an event only of that pod: one that
// another party put at the same name gives no result ({@link otherPodFault}). A result makes a Proof on the node only when
// the pod ran in `jr2-system` or in a namespace that the command made (ADR-0089).

import { createHash, randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { NO_RUNTIME_CLASS } from "./cluster-record.ts";
import { OPERATOR_NAMESPACE } from "./deploy.ts";
import { failedSandbox, NAMESPACE_SA_WAIT_MS, type KubeAdmin } from "../kube.ts";

export type Json = Record<string, unknown>;
export type Ctx = { context?: string };
export const ctxOf = (context?: string): Ctx => (context !== undefined ? { context } : {});
/** The clock and the poll of a wait, which a test replaces. */
export type PollOpts = { pollMs?: number; now?: () => number };
export const pollOpts = (o: PollOpts): PollOpts => ({
  ...(o.pollMs !== undefined ? { pollMs: o.pollMs } : {}),
  ...(o.now ? { now: o.now } : {}),
});
export const firstLine = (err: unknown): string =>
  (err instanceof Error ? err.message : String(err)).split("\n")[0]!.trim();

/** How long a command waits for its own short pod to end. */
export const POD_WAIT_MS = 180_000;
/** How long a pod may wait before the kubelet's reason for it counts. */
export const POD_GRACE_MS = 20_000;
export const POLL_MS = 2_000;
/** The API's refusal of a pod in a namespace that has no ServiceAccount `default` yet. */
export const NO_SERVICE_ACCOUNT =
  /error looking up service account [^\s:]+\/default: serviceaccount "default" not found/;
/** The waits of a container that does not start. */
const CANNOT_START = /ImagePullBackOff|ErrImagePull|CreateContainerConfigError|InvalidImageName/;

/** The security context of the container of each short pod. */
export const RESTRICTED = {
  readOnlyRootFilesystem: true,
  allowPrivilegeEscalation: false,
  capabilities: { drop: ["ALL"] },
};
/** The user and the group of each short pod. */
export const POD_USER = 65532;

/** The part of a pod's spec that names the RuntimeClass of a Trial: nothing for {@link NO_RUNTIME_CLASS}, which is a pod
 * that names none. */
export const onRuntimeClass = (runtimeClass: string): { runtimeClassName?: string } =>
  runtimeClass === NO_RUNTIME_CLASS ? {} : { runtimeClassName: runtimeClass };

/** A RuntimeClass as a text names it. */
export const saidClass = (runtimeClass: string): string =>
  runtimeClass === NO_RUNTIME_CLASS ? "no RuntimeClass" : `the RuntimeClass ${runtimeClass}`;

/** A short, stable part of a pod name for a node: node names can be 253 characters long. */
export const nodeKey = (node: string): string => createHash("sha256").update(node).digest("hex").slice(0, 10);

type PodContainer = { image?: string; command?: string[]; args?: string[] };
type ContainerStatus = {
  name?: string;
  ready?: boolean;
  restartCount?: number;
  state?: {
    terminated?: { message?: string; exitCode?: number; reason?: string };
    waiting?: { reason?: string; message?: string };
  };
};

export type ShortPod = {
  metadata?: { name?: string; uid?: string; deletionTimestamp?: string };
  spec?: {
    nodeName?: string;
    runtimeClassName?: string;
    initContainers?: PodContainer[];
    containers?: PodContainer[];
  };
  status?: {
    phase?: string;
    /** Why the kubelet did not run the pod, such as a node selector that its node does not have. */
    reason?: string;
    message?: string;
    podIP?: string;
    initContainerStatuses?: ContainerStatus[];
    containerStatuses?: ContainerStatus[];
  };
};

/** A short pod as it ended, or why it cannot start (or did not end). */
export type EndedPod = { pod?: ShortPod; stuck?: string };

/** The state of the container of a pod that ended. */
export const terminatedOf = (pod: ShortPod | undefined) => pod?.status?.containerStatuses?.[0]?.state?.terminated;

/** Why a short pod gave no result: what stopped it, or how it ended and the end of what it wrote. */
export function noResult(ended: EndedPod | undefined): string {
  if (ended?.stuck !== undefined) return ended.stuck;
  const t = terminatedOf(ended?.pod);
  const status = ended?.pod?.status;
  const wrote = (t?.message ?? status?.message ?? "").trim().slice(-300);
  return `the pod ended with no result (${t?.reason ?? status?.reason ?? status?.phase ?? "unknown"})${wrote ? `: ${wrote}` : ""}`;
}

/** The object of the last line in `text` that starts with `prefix`, or undefined when there is none. */
export function resultLineOf<T extends object>(prefix: string, text: string | undefined): T | undefined {
  const s = text ?? "";
  const at = s.lastIndexOf(prefix);
  if (at < 0) return undefined;
  try {
    const v = JSON.parse(s.slice(at + prefix.length).split("\n")[0]!) as unknown;
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as T) : undefined;
  } catch {
    return undefined;
  }
}

/** Make `jr2-system` when the cluster has none: a create that takes "exists" for done, with no label (the namespace is
 * the cluster's, not an Instance's). */
export async function makeSystemNamespace(kube: Pick<KubeAdmin, "create">, ctx: Ctx): Promise<void> {
  await kube.create({
    manifest: JSON.stringify({ apiVersion: "v1", kind: "Namespace", metadata: { name: OPERATOR_NAMESPACE } }),
    ...ctx,
  });
}

/** Why the container of a pod does not start, when the kubelet says so and the pod had time. */
export function containerStuck(pod: ShortPod | undefined, waitedMs: number): string | undefined {
  const waiting = [...(pod?.status?.initContainerStatuses ?? []), ...(pod?.status?.containerStatuses ?? [])]
    .map((c) => c.state?.waiting)
    .find((w) => w?.reason !== undefined && CANNOT_START.test(w.reason));
  if (waiting === undefined || waitedMs < POD_GRACE_MS) return undefined;
  return `${waiting.reason}: ${waiting.message ?? ""}`.trim();
}

/** Create one short pod, and give it as the API server stored it. The API refuses each pod of a namespace until the
 * cluster's controller manager makes its ServiceAccount `default`, and a command can make the namespace only just before.
 * The create is made again while the API gives that refusal, so the command reads no ServiceAccount, and its user needs no
 * right on them. */
export async function createShortPod(
  kube: Pick<KubeAdmin, "createObject">,
  pod: Json,
  opts: Ctx & PollOpts,
): Promise<ShortPod> {
  const now = opts.now ?? Date.now;
  const manifest = JSON.stringify(pod);
  const end = now() + NAMESPACE_SA_WAIT_MS;
  for (;;) {
    try {
      const made = await kube.createObject<ShortPod>({ manifest, ...ctxOf(opts.context) });
      if (!made.metadata?.uid) throw new Error("the API server gave a short pod of jr2's no uid");
      return made;
    } catch (err) {
      if (!NO_SERVICE_ACCOUNT.test(err instanceof Error ? err.message : String(err)) || now() >= end) throw err;
      await sleep(opts.pollMs ?? POLL_MS);
    }
  }
}

/** Why `read`, a pod that a read by name gave, is not the pod `made` that jr2 created, or undefined when it is. A pod's
 * image can change after its create, so what the pod runs and where it runs are compared too. */
export function otherPodFault(made: ShortPod, read: ShortPod): string | undefined {
  const runs = (p: ShortPod) =>
    JSON.stringify([
      p.spec?.nodeName,
      p.spec?.runtimeClassName,
      [...(p.spec?.initContainers ?? []), ...(p.spec?.containers ?? [])].map((c) => [c.image, c.command, c.args]),
    ]);
  if (read.metadata?.uid !== undefined && read.metadata.uid === made.metadata?.uid && runs(read) === runs(made)) {
    return undefined;
  }
  return `the pod ${made.metadata?.name ?? ""} is not the pod that jr2 created: another party replaced or changed it`;
}

type EventObject = { reason?: string; message?: string; count?: number; lastTimestamp?: string };

/**
 * Why the kubelet cannot start a pod of jr2's, by the events of the pod itself, or undefined. `made` is the pod as jr2
 * created it: only the events of its uid count, because another pod can have had the name. A pod that cannot start says
 * why only in its events: the runtime's (FailedCreatePodSandBox), a volume's (FailedMount), or the kubelet's admission.
 * Its container waits in ContainerCreating meanwhile. The kubelet makes a failed sandbox again, and one failure can be a
 * guest that did not start in time, so the runtime's reason counts from its second failure (`failedSandbox`).
 */
export async function startFault(
  kube: Pick<KubeAdmin, "listJson">,
  made: ShortPod,
  pod: ShortPod | undefined,
  waitedMs: number,
  opts: { namespace: string } & Ctx,
): Promise<string | undefined> {
  const creating = pod?.status?.containerStatuses?.[0]?.state?.waiting;
  const early =
    creating === undefined || creating.reason === "ContainerCreating" || creating.reason === "PodInitializing";
  if (waitedMs < POD_GRACE_MS || !early || pod?.status?.phase === "Running") return undefined;
  const events = await kube
    .listJson<EventObject>({ kind: "event", fieldSelector: `involvedObject.uid=${made.metadata?.uid}`, ...opts })
    .catch(() => [] as EventObject[]);
  const sandbox = failedSandbox(events);
  if (sandbox) return `FailedCreatePodSandBox (${sandbox.tries} tries): ${sandbox.message.slice(0, 600)}`;
  const failed = events.filter((e) => ["FailedMount", "UnexpectedAdmissionError"].includes(e.reason ?? "")).pop();
  return failed && `${failed.reason}: ${(failed.message ?? "").trim().slice(0, 600)}`;
}

/** How old a short pod must be before a later command deletes it as one that an interrupted command left: twice the
 * time that a command waits for its own pod, so no command still waits for it. */
export const SHORT_POD_LEFT_MS = 2 * POD_WAIT_MS;

/** Delete each short pod of this `app` in the namespace that an interrupted command left (older than
 * {@link SHORT_POD_LEFT_MS}). The pod ends at its `activeDeadlineSeconds`, and its object stays until a delete: in the
 * namespace of an Instance, this delete at the next converge, or the removal of the namespace by `jr2 down`. A read
 * or a delete that fails leaves the pods for the next command: it stops no command. */
export async function deleteLeftPods(
  kube: Pick<KubeAdmin, "listJson" | "deleteObject">,
  opts: { app: string; namespace: string; now: () => number; leftMs?: number },
  ctx: Ctx,
): Promise<void> {
  const pods = await kube
    .listJson<{ metadata: { name: string; creationTimestamp?: string } }>({
      kind: "pod",
      selector: `app=${opts.app}`,
      namespace: opts.namespace,
      ...ctx,
    })
    .catch(() => []);
  for (const p of pods) {
    const born = Date.parse(p.metadata.creationTimestamp ?? "");
    if (Number.isNaN(born) || opts.now() - born < (opts.leftMs ?? SHORT_POD_LEFT_MS)) continue;
    await kube
      .deleteObject({ kind: "pod", name: p.metadata.name, namespace: opts.namespace, wait: false, ...ctx })
      .catch(() => {});
  }
}

/**
 * Create one short pod on each node in `namespace`, wait for each to end, and give each node's pod as it ended (or the
 * kubelet's reason when it cannot start). The pods go in every case. First it deletes the pods of the same `app` that
 * an interrupted command left there.
 */
export async function runShortPods(
  kube: Pick<KubeAdmin, "createObject" | "getJson" | "listJson" | "deleteObject">,
  opts: {
    nodes: readonly string[];
    pod: (name: string, node: string) => Json;
    prefix: string;
    namespace: string;
    context?: string;
    pollMs?: number;
    now?: () => number;
  },
): Promise<Map<string, EndedPod>> {
  const ctx = ctxOf(opts.context);
  const now = opts.now ?? Date.now;
  const tag = randomBytes(3).toString("hex");
  const names = new Map(opts.nodes.map((n) => [n, `${opts.prefix}-${nodeKey(n)}-${tag}`]));
  const out = new Map<string, EndedPod>();
  if (opts.nodes.length === 0) return out;
  // The wall clock: a pod's creationTimestamp is the API server's time, not the poll clock of this command.
  await deleteLeftPods(kube, { app: opts.prefix, namespace: opts.namespace, now: Date.now }, ctx);
  try {
    // Each create ends before the first refusal is thrown, so the delete below finds each pod that was made.
    const creates = await Promise.allSettled(
      [...names].map(
        async ([node, name]) =>
          [node, await createShortPod(kube, opts.pod(name, node), { ...ctx, ...pollOpts(opts) })] as const,
      ),
    );
    const made = new Map(
      creates.map((c) => {
        if (c.status === "rejected") throw c.reason;
        return c.value;
      }),
    );
    const started = now();
    while (out.size < names.size) {
      for (const [node, name] of names) {
        if (out.has(node)) continue;
        const pod = await kube.getJson<ShortPod>({ kind: "pod", name, namespace: opts.namespace, ...ctx });
        const other = pod === undefined ? undefined : otherPodFault(made.get(node)!, pod);
        if (other !== undefined) {
          out.set(node, { stuck: other });
          continue;
        }
        const phase = pod?.status?.phase;
        if (phase === "Succeeded" || phase === "Failed") {
          out.set(node, { pod: pod! });
          continue;
        }
        const waited = now() - started;
        const failed = await startFault(kube, made.get(node)!, pod, waited, { namespace: opts.namespace, ...ctx });
        if (failed !== undefined) {
          out.set(node, { stuck: failed });
          continue;
        }
        const waiting = pod?.status?.containerStatuses?.[0]?.state?.waiting;
        const stuck = containerStuck(pod, waited);
        if (stuck !== undefined) {
          out.set(node, { stuck });
          continue;
        }
        if (waited >= POD_WAIT_MS) {
          out.set(node, {
            stuck: `the pod did not end in ${POD_WAIT_MS / 1000} s (${waiting?.reason ?? phase ?? "no pod"})`,
          });
        }
      }
      if (out.size < names.size) await sleep(opts.pollMs ?? POLL_MS);
    }
  } finally {
    for (const name of names.values()) {
      // No wait for the pod to go: a pod on a node whose kubelet does not answer stays Terminating, and the command
      // would wait for it with no end. The next command deletes a pod that stays (`deleteLeftPods`).
      await kube.deleteObject({ kind: "pod", name, namespace: opts.namespace, wait: false, ...ctx }).catch(() => {});
    }
  }
  return out;
}
