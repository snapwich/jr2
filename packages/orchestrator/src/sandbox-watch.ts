// The one watch (ADR-0063): every Sandbox of this Instance, held in memory and pushed to whoever
// subscribes to a name. agent-sandbox makes a Sandbox's pod (ADR-0001), and its status has no pod
// UID, no restart count and no last end, so the Orchestrator watches three kinds in its namespace
// and judges each Sandbox itself:
//
//   Sandboxes  agent-sandbox's CRs, by the `jr2.dev/run` label that each one this process writes
//              carries: the template, the asks, the Lease's marks, the scheduler's condition, a
//              quota's refusal of the pod create, and jr2's own record of the pod and its verdict
//   Pods       their pods, by the template's label `sandbox.jr2.dev/name`: the UID, the node,
//              Ready with the Repo readiness gate, the place on the Fence, each container's
//              restarts, last end and wait
//   Repos      each Repo's status for each node: the landing of an ask (ADR-0053)
//
// What a subscriber gets is a {@link SandboxObject}: the CR's metadata and what its template
// mounts, with the status the Orchestrator computes from the CR, its pod and the Repos. It replaces
// every poll the Orchestrator made — the provision's Ready wait, the fetch ask's wait on its landing
// (ADR-0053), and Continuity (ADR-0021) — and the first list after start IS the restore reconcile
// (ADR-0012).
//
// The watch also writes jr2's record on the CR (ADR-0021), and nothing else: the UID of the first
// pod it sees (`jr2.dev/pod-uid`), with the template label `jr2.dev/pod-created` that makes jr2's
// admission policy refuse a second pod, in one patch; and the verdict `jr2.dev/lost` once that pod
// is gone or ended. A Sandbox is Ready only for the pod whose UID is recorded, so no attach reaches
// a pod that was not recorded. A pod that went while no Orchestrator ran gets its verdict from the
// first list after the start.
//
// Each loop is list → watch → watch → … and it is honest about what it does not know:
//
//   - list: the cache becomes the list, and every name whose object changed (or went) is told.
//   - watch from the last resourceVersion, with bookmarks and `timeoutSeconds=240`. EVERY
//     bookmark's resourceVersion is kept, so a resume after a quiet period starts from a recent
//     point rather than one the API server may have compacted away.
//   - the server closes the watch → resume from the last resourceVersion. So does
//     `UND_ERR_BODY_TIMEOUT`: fetch's 300s body timeout is a quiet stream, not a failure.
//   - ANY `ERROR` event → re-list. A resume that is too old arrives as `ERROR` with code 410
//     INSIDE an HTTP 200; no other ERROR leaves the resourceVersion usable either.
//   - anything else (the API server unreachable, a refused request) → back off, then resume.
//
// A subscriber hears only what the cluster said: a Sandbox that is there, or one a list or a
// DELETED event says is gone. A dropped watch says nothing, so it tells nobody anything — unknown
// is never loss (ADR-0021). A DELETED event of the Pod watch is not loss either: a pod whose label
// changed leaves a watch with a label selector the same way, so the pod is read by its name first.

import { KubeError, PODS, REPOS, SANDBOXES, type KubeClient, type KubeKind, type KubeObject } from "./kube-client.ts";
import {
  ANNOTATION_LOST,
  ANNOTATION_POD_UID,
  askedAnnotation,
  LABEL_POD_CREATED,
  LABEL_SANDBOX_NAME,
  lfsAnnotation,
  REPO_GATE_CONDITION,
} from "./names.ts";

/** Multus's name for a pod's default network (ADR-0084): `<namespace>/<attachment>` on a Sandbox pod. */
export const DEFAULT_NETWORK_ANNOTATION = "v1.multus-cni.io/default-network";
/** Where Multus reports the networks it gave the pod: only Multus acts on the annotation above. */
export const NETWORK_STATUS_ANNOTATION = "k8s.v1.cni.cncf.io/network-status";

/** A container of a pod template, as far as this process reads one. */
export type TemplateContainer = {
  name: string;
  resources?: { limits?: { memory?: string; cpu?: string } };
  [k: string]: unknown;
};

/** agent-sandbox's Sandbox CR (`agents.x-k8s.io/v1beta1`), the fields jr2 writes and reads. */
export type AgentSandbox = KubeObject & {
  spec?: {
    podTemplate?: {
      metadata?: { labels?: Record<string, string>; annotations?: Record<string, string> };
      spec?: {
        containers?: TemplateContainer[];
        volumes?: Array<{ name: string; hostPath?: { path?: string }; [k: string]: unknown }>;
        [k: string]: unknown;
      };
    };
    service?: boolean;
    shutdownPolicy?: string;
    shutdownTime?: string;
  };
  /** agent-sandbox's own: `PodScheduled` copied from the pod, its `Ready`, `Finished`. */
  status?: { conditions?: Condition[]; nodeName?: string };
};

/** A pod, the fields the Pod watch reads. */
export type PodObject = KubeObject & {
  metadata?: { ownerReferences?: Array<{ uid?: string; controller?: boolean }> };
  spec?: { nodeName?: string; readinessGates?: Array<{ conditionType: string }> };
  status?: {
    phase?: string;
    reason?: string;
    message?: string;
    conditions?: Condition[];
    containerStatuses?: PodContainerStatus[];
    initContainerStatuses?: PodContainerStatus[];
  };
};

/** One container's status, as the kubelet writes it. */
export type PodContainerStatus = {
  name: string;
  restartCount?: number;
  state?: { waiting?: { reason?: string; message?: string } };
  lastState?: { terminated?: Termination };
  /** The identity the container runs as (the kubelet reports it on a Kata pod too). */
  user?: { linux?: { uid?: number } };
};

/** A Repo, the fields its status holds for each node (ADR-0051, ADR-0053). */
export type RepoObject = KubeObject & {
  status?: {
    nodes?: Array<{
      node: string;
      present?: boolean;
      synced?: boolean;
      lastAttempt?: string;
      lastFetched?: string;
      lastError?: string;
      lfs?: Array<{ pod: string; asked: string; error?: string }>;
    }>;
  };
};

/**
 * A Sandbox as the Orchestrator judges it: the CR's metadata, the template's own labels and
 * annotations (the asks ride there, ADR-0053), what the template mounts and gives the Harness, and
 * the status computed from the CR, its pod and the Repos.
 */
export type SandboxObject = KubeObject & {
  template?: { labels?: Record<string, string>; annotations?: Record<string, string> };
  spec?: {
    /** The Repo keys whose node cache the pod mounts (ADR-0051). */
    repos?: Array<{ key: string }>;
    /** The Harness container's share of the Size (ADR-0060): what a memory kill hit. */
    resources?: { limits?: { memory?: string; cpu?: string } };
    /** The pod's place on the Fence (ADR-0084): its slot's attachment, `jr2-fence-<i>`. */
    network?: { attachment?: string };
    /** The containers of the pod template, init containers left out, in order (ADR-0001): `harness`,
     * then `user`, `effector`, `dockerd` where the pod has them; with their arguments, where the
     * Docker daemon's names its access (ADR-0085). */
    containers?: Array<{ name: string; args?: string[] }>;
  };
  status?: SandboxStatus;
};

/** The status the Orchestrator computes (ADR-0063). */
export type SandboxStatus = {
  /** `Pending`, `Ready`, `Terminating` — or `Lost` (ADR-0021): the Sandbox's one pod is gone or
   * terminal. Terminal: a Lost Sandbox is never Pending or Ready again. */
  phase?: SandboxPhase;
  /** The pod under the Sandbox's name. */
  podUID?: string;
  /** The node of the pod, once the scheduler placed it: on the Fence, where the Orchestrator's dial
   * to the pod goes through that node's Custodian pod (ADR-0084). */
  node?: string;
  /** `Ready`, `ReposFresh`; `Scheduled` — the pod's scheduling, `False` with the scheduler's reason
   * (`Unschedulable`) or a quota's refusal of the create (`QuotaExceeded`) and their own words
   * (ADR-0063, ADR-0064); `ReadyToStartContainers` — the pod's `PodReadyToStartContainers`, `False`
   * while the kubelet has no sandbox of the pod from the container runtime (it waits on a volume,
   * or the runtime failed to make it; on jr2's Kata, the guest did not start, ADR-0085); and
   * `Lost`, `True` once the phase is Lost, with the pod's reason (`Evicted`, `NodeShutdown`, ...) or
   * jr2's (`PodDeleted`, `NodeLost`, `PodFailed`, `PodSucceeded`) and the pod's message. */
  conditions?: Condition[];
  /** Per Repo key, what the node cache did about the latest ask (ADR-0053). */
  repos?: SandboxRepoStatus[];
  /** Each container of the pod by name: its restarts, its last end and its uid (ADR-0061, ADR-0063). */
  containers?: Record<string, ContainerFacts>;
  /** Every waiting container of the pod, init containers first, in the kubelet's words (ADR-0063) —
   * the only evidence of a container that never starts. */
  waiting?: ContainerWaiting[];
};

/** How a container last ended, in the kubelet's words. `message` is its termination message: the
 * container's last log lines, by `FallbackToLogsOnError` (ADR-0063). */
export type Termination = { reason?: string; exitCode?: number; finishedAt?: string; message?: string };

/** One container of the pod. */
export type ContainerFacts = { restartCount: number; lastTerminated?: Termination; uid?: number };

/** A Sandbox's phase as the Orchestrator judges it. `Lost` is terminal (ADR-0021). */
export type SandboxPhase = "Pending" | "Ready" | "Terminating" | "Lost" | (string & {});

/** One waiting container of the pod. */
export type ContainerWaiting = { container: string; reason?: string; message?: string };

/** One condition, of a CR or a pod. */
export type Condition = { type: string; status: string; reason?: string; message?: string };

/** The standing per-key Repo entry on a Sandbox (ADR-0053). */
export type SandboxRepoStatus = {
  key: string;
  asked?: string;
  fetched?: string;
  attempted?: string;
  error?: string;
  /** The latest LFS ask for this key and what the node cache did about it (ADR-0053). `asked` is
   * the `at` of the Sandbox's own `jr2.dev/lfs-<key>` mark; `answered` is the `at` of the mark the
   * cache agent served last, and an `answered` before `asked` is an older ask's answer; `error` is
   * git-lfs's words when an object of the mark that `answered` names is still not in the cache. It
   * goes with `answered`, also when `answered` is before `asked`: an ask that waits on that earlier
   * mark is answered by it. */
  lfs?: { asked?: string; answered?: string; error?: string };
};

/** The verdict jr2 writes on the CR (ADR-0021): why the Sandbox's one pod is gone or ended. */
export type PodLoss = { reason: string; message: string };

/** What a subscriber is handed: the Sandbox as the cluster now says it is, or `undefined` for
 * one the cluster says is gone. */
export type SandboxListener = (sandbox: SandboxObject | undefined) => void;

export interface SandboxWatch {
  /** Resolves once the first list of each kind has landed — before it, the cache knows nothing. */
  synced(): Promise<void>;
  /** The Sandbox as last seen, or `undefined` for none. Meaningful only once synced. */
  get(name: string): SandboxObject | undefined;
  /** Hear every change to one name. Once synced, the listener is called at once with what the
   * cache holds (on a later tick), then on every event and every re-list that changes it. */
  subscribe(name: string, listener: SandboxListener): () => void;
  /** A CR that this process just wrote, judged with the pod and the Repos that the watch holds: a
   * patch answers the object as it stands, before its watch event arrives. */
  view(cr: AgentSandbox): SandboxObject;
  /** A Repo as last seen, for the soft affinity of a new pod (ADR-0052). */
  repo(key: string): RepoObject | undefined;
  /** End the loops. */
  stop(): void;
}

/** The ask a watch makes (ADR-0063): the API server closes it well inside fetch's 300s body
 * timeout. */
export const WATCH_TIMEOUT_SECONDS = 240;

export type SandboxWatchOptions = {
  namespace: string;
  /** This Instance's Sandboxes. Default: every CR this Orchestrator provisions carries `jr2.dev/run`;
   * the namespace is the Instance's own (ADR-0019), so no Instance label is needed to tell them apart. */
  labelSelector?: string;
  /** Back-off after a failed list or watch request: doubling from this, capped at 30s. Default 500ms. */
  backoffMs?: number;
  /** How long a record or a verdict that the API server refused waits before it is tried again.
   * Default 2s. */
  judgeRetryMs?: number;
  /** Where a failure line goes. Default `console.warn`. */
  log?: (line: string) => void;
};

/** Start the loops. They run until `stop()`; nothing they meet ends them. */
export function watchSandboxes(client: KubeClient, opts: SandboxWatchOptions): SandboxWatch {
  const log = opts.log ?? ((line: string) => console.warn(line));
  const backoffMs = opts.backoffMs ?? 500;
  const judgeRetryMs = opts.judgeRetryMs ?? 2_000;
  const ns = opts.namespace;
  const controller = new AbortController();
  const listeners = new Map<string, Set<SandboxListener>>();
  let isSynced = false;
  let onSynced!: () => void;
  const syncedP = new Promise<void>((resolve) => (onSynced = resolve));

  const repoKeysOf = (name: string): string[] => keysOf(crs.cache.get(name));
  const view = (cr: AgentSandbox | undefined): SandboxObject | undefined =>
    cr === undefined ? undefined : judgeSandbox(cr, pods.cache.get(cr.metadata?.name ?? ""), repos.cache, ns);

  const tell = (name: string) => {
    if (!isSynced) return;
    const object = view(crs.cache.get(name));
    for (const l of [...(listeners.get(name) ?? [])]) {
      try {
        l(object);
      } catch (err) {
        log(`jr2: a Sandbox listener for "${name}" threw: ${(err as Error).message}`);
      }
    }
  };

  // --- the record and the verdict (ADR-0021) ------------------------------------------------------
  const judging = new Set<string>();
  const again = new Set<string>();
  const judge = (name: string): void => {
    if (!isSynced || controller.signal.aborted) return;
    if (judging.has(name)) {
      again.add(name);
      return;
    }
    judging.add(name);
    void record(name)
      .catch((err: unknown) => {
        log(`jr2: the record of Sandbox "${name}" failed, retrying in ${judgeRetryMs}ms: ${(err as Error).message}`);
        // The stop clears the timer; a timer that fired takes its listener away, or each try of a
        // long refusal would add one more to the signal.
        const cancel = () => clearTimeout(timer);
        const timer = setTimeout(() => {
          controller.signal.removeEventListener("abort", cancel);
          judge(name);
        }, judgeRetryMs);
        controller.signal.addEventListener("abort", cancel, { once: true });
      })
      .finally(() => {
        judging.delete(name);
        if (again.delete(name)) judge(name);
      });
  };
  /** One step of jr2's record for one Sandbox: the first pod's UID, or the verdict on it. */
  const record = async (name: string): Promise<void> => {
    const cr = crs.cache.get(name);
    if (cr === undefined || cr.metadata?.deletionTimestamp) return;
    const notes = cr.metadata?.annotations ?? {};
    if (notes[ANNOTATION_LOST] !== undefined) return;
    const recorded = notes[ANNOTATION_POD_UID];
    let pod = ownedPod(cr, pods.cache.get(name));
    if (recorded === undefined) {
      // The first pod, before anything is attached to it: one patch records it and puts the label
      // on the template that makes jr2's policy refuse a second pod (ADR-0021).
      const uid = pod?.metadata?.uid;
      if (pod === undefined || uid === undefined || pod.metadata?.deletionTimestamp) return;
      await client.patch(SANDBOXES, ns, name, {
        metadata: { annotations: { [ANNOTATION_POD_UID]: uid } },
        spec: { podTemplate: { metadata: { labels: { [LABEL_POD_CREATED]: "true" } } } },
      });
      return;
    }
    if (pod === undefined) {
      // Gone from the watch. A pod whose label changed leaves it the same way: read it by name.
      pod = ownedPod(cr, await client.get<PodObject>(PODS, ns, name));
    }
    const loss = podLoss(name, recorded, pod);
    if (loss === undefined) return;
    await client.patch(SANDBOXES, ns, name, {
      metadata: { annotations: { [ANNOTATION_LOST]: JSON.stringify(loss) } },
    });
  };

  const crs = watchKind<AgentSandbox>(client, SANDBOXES, {
    namespace: ns,
    labelSelector: opts.labelSelector ?? "jr2.dev/run",
    backoffMs,
    log,
    what: "Sandbox",
    changed: (name) => {
      tell(name);
      judge(name);
    },
    synced: () => maybeSynced(),
  });
  const pods = watchKind<PodObject>(client, PODS, {
    namespace: ns,
    labelSelector: LABEL_SANDBOX_NAME,
    backoffMs,
    log,
    what: "Sandbox pod",
    changed: (name) => {
      tell(name);
      judge(name);
    },
    synced: () => maybeSynced(),
  });
  const repos = watchKind<RepoObject>(client, REPOS, {
    namespace: ns,
    backoffMs,
    log,
    what: "Repo",
    // A Repo's change reaches each Sandbox whose pod mounts it.
    changed: (key) => {
      for (const name of crs.cache.keys()) if (repoKeysOf(name).includes(key)) tell(name);
    },
    synced: () => maybeSynced(),
  });

  /** The first list of each kind has landed: every name anyone waits on is told, and each Sandbox
   * is judged — that is the reconcile. */
  function maybeSynced(): void {
    if (isSynced || !crs.listed || !pods.listed || !repos.listed) return;
    isSynced = true;
    for (const name of new Set([...crs.cache.keys(), ...listeners.keys()])) tell(name);
    for (const name of crs.cache.keys()) judge(name);
    onSynced();
  }

  return {
    synced: () => syncedP,
    get: (name) => view(crs.cache.get(name)),
    subscribe(name, listener) {
      let set = listeners.get(name);
      if (!set) listeners.set(name, (set = new Set()));
      set.add(listener);
      // Already synced: what the cache holds now is this subscriber's first answer. Later, so a
      // caller can finish wiring before it hears anything.
      if (isSynced) {
        queueMicrotask(() => {
          if (listeners.get(name)?.has(listener)) listener(view(crs.cache.get(name)));
        });
      }
      return () => {
        set.delete(listener);
        if (set.size === 0 && listeners.get(name) === set) listeners.delete(name);
      };
    },
    view: (cr) => view(cr)!,
    repo: (key) => repos.cache.get(key),
    stop: () => {
      controller.abort();
      crs.stop();
      pods.stop();
      repos.stop();
    },
  };
}

// --- the judgement: a CR, its pod and the Repos → the status (pure) --------------------------------

/** The jr2 reasons of a loss (ADR-0021); a terminal pod's own `status.reason` is used when it has one. */
const REASON_POD_DELETED = "PodDeleted";
const REASON_NODE_LOST = "NodeLost";
const REASON_POD_FAILED = "PodFailed";
const REASON_POD_SUCCEEDED = "PodSucceeded";
/** The Ready reason while the Fence's attachment is not the pod's default network (ADR-0084). */
const REASON_NOT_ON_THE_FENCE = "NotOnTheFence";
/** The Ready reason while the pod's UID is not recorded yet: nothing attaches to it before. */
const REASON_NOT_RECORDED = "PodNotRecorded";
/** The Scheduled reason while a ResourceQuota refuses the pod create (ADR-0064). */
export const REASON_QUOTA_EXCEEDED = "QuotaExceeded";
/** The Repo gate's reasons (ADR-0051), as the cache agent writes them. */
const REASON_REPO_PENDING = "RepoPending";
const REASON_FETCHED = "Fetched";

/**
 * Why the pod whose UID was recorded is lost (ADR-0021), or undefined when it is not. `pod` is the
 * pod under the Sandbox's name, read by name when the watch no longer holds it; undefined when
 * there is none.
 */
export function podLoss(name: string, recorded: string, pod: PodObject | undefined): PodLoss | undefined {
  if (pod === undefined) {
    return { reason: REASON_POD_DELETED, message: `pod ${name} was deleted; its work volume went with it` };
  }
  if (pod.metadata?.uid !== recorded) {
    return {
      reason: REASON_POD_DELETED,
      message: `pod ${name} (uid ${recorded}) was deleted; its work volume went with it`,
    };
  }
  if (pod.metadata?.deletionTimestamp) {
    // A pod on a node that is gone stays Terminating until someone forces it, so waiting for its
    // DELETED event would wait without end: the control plane's reason names the lost node.
    const loss = { reason: REASON_POD_DELETED, message: `pod ${name} is being deleted; its work volume goes with it` };
    for (const c of pod.status?.conditions ?? []) {
      if (c.type !== "DisruptionTarget" || c.status !== "True") continue;
      if (c.reason === "DeletionByTaintManager" || c.reason === "DeletionByPodGC") loss.reason = REASON_NODE_LOST;
      if (c.message) loss.message = c.message;
    }
    return loss;
  }
  const phase = pod.status?.phase;
  if (phase === "Failed" || phase === "Succeeded") {
    return {
      reason: pod.status?.reason || (phase === "Succeeded" ? REASON_POD_SUCCEEDED : REASON_POD_FAILED),
      message: pod.status?.message || `pod ${name} ended (${phase}); its work volume went with it`,
    };
  }
  return undefined;
}

/** The verdict on the CR, or undefined for none or for one that cannot be read. */
export function recordedLoss(cr: AgentSandbox | undefined): PodLoss | undefined {
  const raw = cr?.metadata?.annotations?.[ANNOTATION_LOST];
  if (raw === undefined) return undefined;
  try {
    const v = JSON.parse(raw) as Partial<PodLoss>;
    return { reason: v.reason || REASON_POD_DELETED, message: v.message || "its pod is gone or ended" };
  } catch {
    return { reason: REASON_POD_DELETED, message: raw };
  }
}

/** The attachment a CR's template puts the pod on (`<namespace>/jr2-fence-<i>` → `jr2-fence-<i>`). */
export function attachmentOf(cr: AgentSandbox | undefined): string | undefined {
  const value = cr?.spec?.podTemplate?.metadata?.annotations?.[DEFAULT_NETWORK_ANNOTATION];
  return value === undefined ? undefined : value.slice(value.indexOf("/") + 1);
}

/** The Repo keys whose node cache a CR's template mounts: its `repo-<key>` hostPath volumes. */
export function keysOf(cr: AgentSandbox | undefined): string[] {
  return (cr?.spec?.podTemplate?.spec?.volumes ?? []).flatMap((v) =>
    v.name.startsWith("repo-") && v.hostPath !== undefined ? [v.name.slice("repo-".length)] : [],
  );
}

/**
 * The pod under the Sandbox's name when this CR is its controller, else `undefined` (ADR-0001):
 * agent-sandbox's controller owner reference on the pod carries the CR's UID. A pod of another
 * owner is no pod of this Sandbox. That is the pod of an earlier CR of the same name (a retry takes
 * the same name, ADR-0075) that a watch which lags still holds: to record its UID on the new CR
 * would make jr2's policy refuse the new CR's first pod, and its end would make the new Sandbox Lost.
 */
export function ownedPod(cr: AgentSandbox, pod: PodObject | undefined): PodObject | undefined {
  const uid = cr.metadata?.uid;
  if (pod === undefined || uid === undefined) return undefined;
  return pod.metadata?.ownerReferences?.some((r) => r.controller === true && r.uid === uid) ? pod : undefined;
}

/**
 * A Sandbox as the Orchestrator judges it (ADR-0021, ADR-0063): pure, from the CR, the pod under its
 * name, and the Repos. Ready is the pod's Ready (the Repo readiness gate included) for the recorded
 * pod, on the Fence; Lost is the verdict on the CR or the recorded pod's own end. A pod that this CR
 * does not own counts as no pod.
 */
export function judgeSandbox(
  cr: AgentSandbox,
  named: PodObject | undefined,
  repos: ReadonlyMap<string, RepoObject>,
  namespace: string,
): SandboxObject {
  const pod = ownedPod(cr, named);
  const name = cr.metadata?.name ?? "";
  const template = cr.spec?.podTemplate;
  const harness = template?.spec?.containers?.find((c) => c.name === "harness");
  const attachment = attachmentOf(cr);
  const keys = keysOf(cr);
  const out: SandboxObject = {
    ...(cr.apiVersion ? { apiVersion: cr.apiVersion } : {}),
    ...(cr.kind ? { kind: cr.kind } : {}),
    ...(cr.metadata ? { metadata: cr.metadata } : {}),
    template: { ...(template?.metadata ?? {}) },
    spec: {
      repos: keys.map((key) => ({ key })),
      ...(harness?.resources ? { resources: harness.resources } : {}),
      ...(attachment !== undefined ? { network: { attachment } } : {}),
      containers: (template?.spec?.containers ?? []).map((c) => ({
        name: c.name,
        ...(Array.isArray(c["args"]) ? { args: c["args"] as string[] } : {}),
      })),
    },
  };
  const status: SandboxStatus = { phase: "Pending", conditions: [] };
  out.status = status;
  const set = (c: Condition) => status.conditions!.push(c);
  if (cr.metadata?.deletionTimestamp) {
    status.phase = "Terminating";
    return out;
  }
  const recorded = cr.metadata?.annotations?.[ANNOTATION_POD_UID];
  // The pod facts, when there is a pod under the name.
  if (pod !== undefined) {
    if (pod.metadata?.uid) status.podUID = pod.metadata.uid;
    if (pod.spec?.nodeName) status.node = pod.spec.nodeName;
    status.containers = containersOf(pod);
    const waiting = waitingOf(pod);
    if (waiting.length) status.waiting = waiting;
    if (status.node) status.repos = repoStatuses(cr, keys, status.node, repos);
  }
  // Lost: the verdict on the CR, or the recorded pod's own end, which the verdict will say.
  const loss =
    recordedLoss(cr) ?? (recorded !== undefined && pod !== undefined ? podLoss(name, recorded, pod) : undefined);
  if (loss !== undefined) {
    status.phase = "Lost";
    set({ type: "Ready", status: "False", reason: loss.reason, message: loss.message });
    set({ type: "Lost", status: "True", reason: loss.reason, message: loss.message });
    return out;
  }
  set(scheduledOf(cr, pod));
  const sandboxMade = pod === undefined ? undefined : conditionIn(pod.status?.conditions, "PodReadyToStartContainers");
  if (sandboxMade !== undefined) {
    set({
      type: "ReadyToStartContainers",
      status: sandboxMade.status,
      ...(sandboxMade.reason ? { reason: sandboxMade.reason } : {}),
      ...(sandboxMade.message ? { message: sandboxMade.message } : {}),
    });
  }
  const ready: Condition = { type: "Ready", status: "False", reason: "PodNotReady", message: "pod is not yet Ready" };
  if (pod === undefined) {
    const theirs = conditionIn(cr.status?.conditions, "Ready");
    if (theirs?.message) {
      ready.reason = theirs.reason ?? ready.reason;
      ready.message = theirs.message;
    }
    set(ready);
    return out;
  }
  const gate = conditionIn(pod.status?.conditions, REPO_GATE_CONDITION);
  const declares = (pod.spec?.readinessGates ?? []).some((g) => g.conditionType === REPO_GATE_CONDITION);
  let isReady = conditionIn(pod.status?.conditions, "Ready")?.status === "True";
  if (!isReady) {
    const unscheduled = conditionIn(pod.status?.conditions, "PodScheduled");
    if (unscheduled?.status === "False") {
      ready.reason = unscheduled.reason || "Unschedulable";
      ready.message = unscheduled.message ?? ready.message;
    } else if (declares && gate !== undefined && gate.status !== "True") {
      // The cache agent's verdict holds the pod (ADR-0051): its reason and words.
      ready.reason = gate.reason ?? REASON_REPO_PENDING;
      ready.message = gate.message ?? ready.message;
    } else if (
      declares &&
      gate === undefined &&
      conditionIn(pod.status?.conditions, "ContainersReady")?.status === "True"
    ) {
      ready.reason = REASON_REPO_PENDING;
      ready.message = `the cache agent on node ${status.node ?? "?"} has not judged the pod's Repos yet`;
    }
  }
  // Only Multus acts on the default-network annotation. On a node where Multus did not act on the
  // pod, the pod has the cluster's network and its exec probe of 127.0.0.1 still passes, so the
  // pod's Ready alone does not show that it is on the Fence (ADR-0084). Multus's own report does.
  if (isReady && attachment !== undefined && !onTheFence(pod, `${namespace}/${attachment}`)) {
    isReady = false;
    ready.reason = REASON_NOT_ON_THE_FENCE;
    ready.message =
      `pod reports Ready, but Multus does not report ${namespace}/${attachment} as its default network ` +
      `(annotation ${NETWORK_STATUS_ANNOTATION}): the pod is not on the Fence; check Multus on node ${status.node ?? "?"}`;
  }
  // Nothing attaches to a pod whose UID is not recorded (ADR-0021).
  if (isReady && recorded !== pod.metadata?.uid) {
    isReady = false;
    ready.reason = REASON_NOT_RECORDED;
    ready.message = `pod ${name} is Ready, and jr2 has not recorded its UID yet`;
  }
  if (isReady) {
    status.phase = "Ready";
    ready.status = "True";
    ready.reason = "PodReady";
    ready.message = keys.length ? "pod reports Ready and every Repo is present on its node" : "pod reports Ready";
    // Freshness degrades, absence does not (ADR-0051): the gate passed, with the cache agent's
    // word on whether each cache was fetched since the pod was made.
    if (declares && gate?.status === "True") {
      const fetched = (gate.reason ?? REASON_FETCHED) === REASON_FETCHED;
      set({
        type: "ReposFresh",
        status: fetched ? "True" : "False",
        reason: gate.reason ?? REASON_FETCHED,
        ...(gate.message ? { message: gate.message } : {}),
      });
    }
  }
  set(ready);
  return out;
}

/** The pod's scheduling (ADR-0063, ADR-0064): the pod's own condition, or with no pod the CR's copy
 * of it, or a quota's refusal of the create in the CR's `Ready` message (no pod exists). */
function scheduledOf(cr: AgentSandbox, pod: PodObject | undefined): Condition {
  const of = (c: Condition | undefined): Condition | undefined =>
    c === undefined
      ? undefined
      : {
          type: "Scheduled",
          status: c.status,
          reason: c.reason || (c.status === "True" ? "Scheduled" : "Unschedulable"),
          ...(c.message ? { message: c.message } : {}),
        };
  if (pod !== undefined) {
    return (
      of(conditionIn(pod.status?.conditions, "PodScheduled")) ?? {
        type: "Scheduled",
        status: "Unknown",
        reason: "SchedulingPending",
        message: "the scheduler has not placed the pod yet",
      }
    );
  }
  const refused = quotaRefusal(conditionIn(cr.status?.conditions, "Ready")?.message);
  if (refused !== undefined) {
    return { type: "Scheduled", status: "False", reason: REASON_QUOTA_EXCEEDED, message: refused };
  }
  const theirs = conditionIn(cr.status?.conditions, "PodScheduled");
  return (
    (theirs?.status === "False" ? of(theirs) : undefined) ?? {
      type: "Scheduled",
      status: "Unknown",
      reason: "SchedulingPending",
      message: "the scheduler has not placed the pod yet",
    }
  );
}

/** A ResourceQuota's refusal of the pod create, in the API server's words, out of agent-sandbox's
 * `Ready` message (`Error seen: pods "<name>" is forbidden: exceeded quota: …`), or undefined. */
export function quotaRefusal(message: string | undefined): string | undefined {
  if (message === undefined || !message.includes("exceeded quota")) return undefined;
  return message.replace(/^Error seen:\s*/, "");
}

/** Each container of the pod by name, in one way (ADR-0063): restarts, last end, uid. */
function containersOf(pod: PodObject): Record<string, ContainerFacts> {
  const out: Record<string, ContainerFacts> = {};
  for (const c of [...(pod.status?.initContainerStatuses ?? []), ...(pod.status?.containerStatuses ?? [])]) {
    const t = c.lastState?.terminated;
    const uid = c.user?.linux?.uid;
    out[c.name] = {
      restartCount: c.restartCount ?? 0,
      ...(t !== undefined ? { lastTerminated: termination(t) } : {}),
      ...(uid !== undefined ? { uid } : {}),
    };
  }
  return out;
}

const termination = (t: Termination): Termination => ({
  ...(t.reason !== undefined ? { reason: t.reason } : {}),
  ...(t.exitCode !== undefined ? { exitCode: t.exitCode } : {}),
  ...(t.finishedAt ? { finishedAt: t.finishedAt } : {}),
  ...(t.message ? { message: t.message } : {}),
});

/** Every waiting container, init containers first (they run first), in the kubelet's words. */
function waitingOf(pod: PodObject): ContainerWaiting[] {
  return [...(pod.status?.initContainerStatuses ?? []), ...(pod.status?.containerStatuses ?? [])].flatMap((c) => {
    const w = c.state?.waiting;
    return w === undefined
      ? []
      : [
          {
            container: c.name,
            ...(w.reason ? { reason: w.reason } : {}),
            ...(w.message ? { message: w.message } : {}),
          },
        ];
  });
}

/** Multus's report names `want` as the pod's default network. Absent or unreadable is false. */
function onTheFence(pod: PodObject, want: string): boolean {
  try {
    const networks = JSON.parse(pod.metadata?.annotations?.[NETWORK_STATUS_ANNOTATION] ?? "") as Array<{
      name?: string;
      default?: boolean;
    }>;
    return networks.find((n) => n.default)?.name === want;
  } catch {
    return false;
  }
}

const conditionIn = (list: Condition[] | undefined, type: string): Condition | undefined =>
  list?.find((c) => c.type === type);

/**
 * The standing report on the caches this Sandbox mounts (ADR-0053): per key, what it asked its node
 * for and what that node's cache agent has done about it since. `asked` is the later of the CR's
 * creation and the key's ask mark, raised to the next whole second, the granularity of each stamp
 * that can answer it. `error` is scoped to an attempt made for that ask.
 */
function repoStatuses(
  cr: AgentSandbox,
  keys: string[],
  node: string,
  repos: ReadonlyMap<string, RepoObject>,
): SandboxRepoStatus[] {
  const notes = cr.spec?.podTemplate?.metadata?.annotations ?? {};
  const created = Date.parse(cr.metadata?.creationTimestamp ?? "");
  return keys.map((key) => {
    const mark = Date.parse(notes[askedAnnotation(key)] ?? "");
    const askedMs = Math.max(
      Number.isNaN(created) ? 0 : created,
      Number.isNaN(mark) ? 0 : Math.ceil(mark / 1000) * 1000,
    );
    const asked = new Date(askedMs).toISOString().replace(/\.000Z$/, "Z");
    const entry = repos.get(key)?.status?.nodes?.find((n) => n.node === node);
    const out: SandboxRepoStatus = { key, asked };
    if (entry !== undefined) {
      if (entry.lastAttempt) out.attempted = entry.lastAttempt;
      if (entry.lastFetched) out.fetched = entry.lastFetched;
      const attempted = Date.parse(entry.lastAttempt ?? "");
      if (!entry.synced && entry.lastError && !Number.isNaN(attempted) && attempted >= askedMs) {
        out.error = entry.lastError;
      }
    }
    const lfs = lfsStatus(notes[lfsAnnotation(key)], cr.metadata?.name ?? "", entry);
    if (lfs !== undefined) out.lfs = lfs;
    return out;
  });
}

/** The state of this Sandbox's last LFS ask on one key (ADR-0053): its mark's `at`, and the answer
 * that the node's entry holds for this Sandbox's pod (the pod has the Sandbox's name). */
function lfsStatus(
  raw: string | undefined,
  pod: string,
  entry: NonNullable<NonNullable<RepoObject["status"]>["nodes"]>[number] | undefined,
): SandboxRepoStatus["lfs"] {
  if (raw === undefined) return undefined;
  let asked: string | undefined;
  try {
    asked = (JSON.parse(raw) as { at?: string }).at;
  } catch {
    return undefined;
  }
  if (typeof asked !== "string") return undefined;
  const item = entry?.lfs?.find((i) => i.pod === pod);
  return { asked, ...(item ? { answered: item.asked, ...(item.error ? { error: item.error } : {}) } : {}) };
}

// --- one kind's list and watch -----------------------------------------------------------------------

type KindWatch<T extends KubeObject> = {
  cache: Map<string, T>;
  readonly listed: boolean;
  stop(): void;
};

/** The list → watch loop of one kind, its cache, and a word to `changed` for each name that changed
 * (or went) — every name, on a re-list. */
function watchKind<T extends KubeObject>(
  client: KubeClient,
  kind: KubeKind,
  opts: {
    namespace: string;
    labelSelector?: string;
    backoffMs: number;
    log: (line: string) => void;
    what: string;
    changed: (name: string) => void;
    synced: () => void;
  },
): KindWatch<T> {
  const cache = new Map<string, T>();
  const controller = new AbortController();
  const state = { listed: false };
  const backoffFloor = opts.backoffMs;
  const selector = opts.labelSelector ? { labelSelector: opts.labelSelector } : {};

  /** The cache becomes the list; told: every name whose object changed or went. */
  const replace = (items: T[]) => {
    const before = new Map(cache);
    cache.clear();
    for (const item of items) {
      const name = item.metadata?.name;
      if (name) cache.set(name, item);
    }
    const first = !state.listed;
    state.listed = true;
    if (first) opts.synced();
    for (const name of new Set([...before.keys(), ...cache.keys()])) {
      if (first || before.get(name)?.metadata?.resourceVersion !== cache.get(name)?.metadata?.resourceVersion) {
        opts.changed(name);
      }
    }
  };

  const loop = async () => {
    let rv: string | undefined;
    let backoff = backoffFloor;
    while (!controller.signal.aborted) {
      try {
        if (rv === undefined) {
          const list = await client.list<T>(kind, opts.namespace, selector);
          replace(list.items);
          rv = list.resourceVersion;
        }
        const events = client.watch<T>(kind, opts.namespace, {
          resourceVersion: rv,
          ...selector,
          timeoutSeconds: WATCH_TIMEOUT_SECONDS,
          signal: controller.signal,
        });
        let heard = false;
        for await (const event of events) {
          if (event.type === "ERROR") {
            // 410 Gone (too old) or anything else: this resourceVersion cannot be trusted.
            rv = undefined;
            break;
          }
          heard = true;
          backoff = backoffFloor; // the stream is healthy
          const object = event.object;
          const next = object.metadata?.resourceVersion;
          if (next) rv = next;
          if (event.type === "BOOKMARK") continue;
          const name = object.metadata?.name;
          if (!name) continue;
          if (event.type === "DELETED") cache.delete(name);
          else cache.set(name, object);
          opts.changed(name);
        }
        // The server closed the watch (its timeout, or after an ERROR): resume at once — unless it
        // said nothing but an ERROR, or nothing at all, which a healthy server does not do twice:
        // a beat keeps a misbehaving one from being asked in a hot loop.
        if (!heard) await sleep(backoffFloor, controller.signal);
      } catch (err) {
        if (controller.signal.aborted) return;
        // fetch's body timeout: the stream was quiet for 300s. A resume, not a failure.
        if (isBodyTimeout(err)) continue;
        // A 410 on the request itself (not inside the stream) is the same verdict as the event.
        if (err instanceof KubeError && err.status === 410) rv = undefined;
        opts.log(`jr2: the ${opts.what} watch failed, retrying in ${backoff}ms: ${(err as Error).message}`);
        await sleep(backoff, controller.signal);
        backoff = Math.min(backoff * 2, 30_000);
      }
    }
  };
  void loop();

  return {
    cache,
    get listed() {
      return state.listed;
    },
    stop: () => controller.abort(),
  };
}

/** Undici's code for a body that sent nothing for its `bodyTimeout` — on the error or its cause. */
function isBodyTimeout(err: unknown): boolean {
  const code = (e: unknown) => (e as { code?: unknown } | null)?.code;
  return (
    code(err) === "UND_ERR_BODY_TIMEOUT" || code((err as { cause?: unknown } | null)?.cause) === "UND_ERR_BODY_TIMEOUT"
  );
}

/** Wait `ms`, or less if the loop stops. The abort listener goes when the timer fires: the loop's
 * signal lives as long as the process, and one listener per back-off would pile up on it. */
const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
