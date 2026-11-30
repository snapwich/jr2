// agent-sandbox and the kubelet, played for the Sandbox port's tests (ADR-0001, ADR-0063): a state
// that a test names in the terms of the Orchestrator's own judgement (sandbox-watch.ts) becomes the
// cluster objects that produce it — the Sandbox's pod, made from the CR's template; agent-sandbox's
// own `Ready` message on the CR when a quota refuses the pod; the verdict on the CR for a lost one;
// a Repo's status for the pod's node. So the tests drive the real watch and its judgement, not a
// status that the cluster never writes.

import type { FakeKube } from "./_fake-kube.ts";

type Condition = { type: string; status: string; reason?: string; message?: string };
type Termination = { reason?: string; exitCode?: number; finishedAt?: string; message?: string };

/** One Repo entry for the pod's node (ADR-0053), in the words of the computed status. */
export type PlayedRepo = {
  key: string;
  fetched?: string;
  attempted?: string;
  error?: string;
  lfs?: Array<{ asked: string; error?: string }>;
};

/** What a test wants the watch to judge. */
export type Played = {
  phase?: string;
  podUID?: string;
  node?: string;
  conditions?: Condition[];
  harness?: { restartCount?: number; lastTerminated?: Termination };
  effector?: { restartCount?: number; lastTerminated?: Termination };
  /** Any container of the pod by name, as the Pod watch reads each one (ADR-0063): its restarts, its
   * last end and the uid that the kubelet reports. */
  containers?: Record<string, ContainerPlay>;
  waiting?: Array<{ container: string; reason?: string; message?: string }>;
  repos?: PlayedRepo[];
};

type ContainerPlay = { restartCount?: number; lastTerminated?: Termination; uid?: number };

const cond = (s: Played, type: string) => s.conditions?.find((c) => c.type === type);

/** The pod's node when the test names none and the pod is placed. */
export const NODE = "w1";

/** Play `state` for Sandbox `name` in `namespace`. */
export function playSandbox(api: FakeKube, name: string, state: Played, namespace = "default"): void {
  const cr = api.object("sandboxes", name);
  if (!cr) throw new Error(`no sandboxes/${name} to play`);
  if (state.phase === "Lost") {
    const lost = cond(state, "Lost");
    api.lose(
      name,
      lost?.reason ?? "PodDeleted",
      lost?.message ?? `pod ${name} was deleted; its work volume went with it`,
    );
    return;
  }
  const scheduled = cond(state, "Scheduled");
  if (scheduled?.status === "False" && scheduled.reason === "QuotaExceeded") {
    api.remove("pods", name);
    api.setStatus("sandboxes", name, {
      conditions: [
        { type: "PodScheduled", status: "Unknown", reason: "PodSchedulingUnknown" },
        {
          type: "Ready",
          status: "False",
          reason: "ReconcilerError",
          message: `Error seen: ${scheduled.message}`,
        },
      ],
    });
    return;
  }
  const template = cr.spec?.podTemplate ?? {};
  const attachment: string | undefined = template.metadata?.annotations?.["v1.multus-cni.io/default-network"];
  const declares = (template.spec?.readinessGates ?? []).length > 0;
  const placed = scheduled === undefined || scheduled.status === "True";
  const ready = state.phase === "Ready";
  const held = cond(state, "Ready");
  const repoHeld = !ready && held?.reason !== undefined && /^Repo/.test(held.reason);
  const conditions: Condition[] = [];
  if (scheduled?.status === "False") {
    conditions.push({
      type: "PodScheduled",
      status: "False",
      reason: scheduled.reason ?? "Unschedulable",
      ...(scheduled.message ? { message: scheduled.message } : {}),
    });
  } else if (placed) conditions.push({ type: "PodScheduled", status: "True" });
  // The kubelet's own condition: whether it has the pod's sandbox from the container runtime.
  const started = cond(state, "ReadyToStartContainers");
  if (started !== undefined) conditions.push({ type: "PodReadyToStartContainers", status: started.status });
  conditions.push({ type: "ContainersReady", status: ready || repoHeld ? "True" : "False" });
  conditions.push({ type: "Ready", status: ready ? "True" : "False" });
  if (declares && ready) {
    const fresh = cond(state, "ReposFresh");
    conditions.push({
      type: "jr2.dev/repos",
      status: "True",
      reason: fresh?.reason ?? "Fetched",
      ...(fresh?.message ? { message: fresh.message } : {}),
    });
  } else if (declares && repoHeld) {
    conditions.push({
      type: "jr2.dev/repos",
      status: "False",
      reason: held!.reason!,
      ...(held!.message ? { message: held!.message } : {}),
    });
  }
  const container = (n: string, facts?: ContainerPlay) => {
    const waiting = state.waiting?.find((w) => w.container === n);
    return {
      name: n,
      restartCount: facts?.restartCount ?? 0,
      ...(facts?.lastTerminated ? { lastState: { terminated: facts.lastTerminated } } : {}),
      ...(facts?.uid !== undefined ? { user: { linux: { uid: facts.uid } } } : {}),
      ...(waiting ? { state: { waiting: { reason: waiting.reason, message: waiting.message } } } : {}),
    };
  };
  const names: string[] = (template.spec?.containers ?? []).map((c: { name: string }) => c.name);
  for (const w of state.waiting ?? [])
    if (w.container !== "preflight" && !names.includes(w.container)) names.push(w.container);
  if (state.effector && !names.includes("effector")) names.push("effector");
  if (state.harness && !names.includes("harness")) names.push("harness");
  for (const n of Object.keys(state.containers ?? {})) if (!names.includes(n)) names.push(n);
  const factsOf = (n: string): ContainerPlay | undefined =>
    state.containers?.[n] ?? (n === "harness" ? state.harness : n === "effector" ? state.effector : undefined);
  const node = state.node ?? (placed ? NODE : undefined);
  api.seed("pods", {
    metadata: {
      name,
      uid: state.podUID ?? "pod-uid-1",
      // agent-sandbox's controller owner reference: the CR's UID (ADR-0001).
      ownerReferences: [{ kind: "Sandbox", name, uid: cr.metadata?.uid, controller: true, blockOwnerDeletion: true }],
      labels: { ...(template.metadata?.labels ?? {}) },
      annotations: {
        ...(template.metadata?.annotations ?? {}),
        ...(attachment
          ? { "k8s.v1.cni.cncf.io/network-status": JSON.stringify([{ name: attachment, default: true }]) }
          : {}),
      },
    },
    spec: {
      ...(node ? { nodeName: node } : {}),
      ...(declares ? { readinessGates: template.spec.readinessGates } : {}),
    },
    status: {
      phase: placed ? "Running" : "Pending",
      conditions,
      initContainerStatuses: state.waiting?.some((w) => w.container === "preflight") ? [container("preflight")] : [],
      containerStatuses: names.map((n) => container(n, factsOf(n))),
    },
  } as never);
  for (const r of state.repos ?? []) playRepo(api, r, node ?? NODE, name);
}

/** A Repo's status for one node, as the cache agent writes it (ADR-0053). */
export function playRepo(api: FakeKube, r: PlayedRepo, node: string, pod: string): void {
  const was = api.object("repos", r.key);
  const others = (was?.status?.nodes ?? []).filter((n: { node: string }) => n.node !== node);
  api.seed("repos", {
    metadata: { name: r.key, ...(was?.metadata?.uid ? { uid: was.metadata.uid } : {}) },
    status: {
      nodes: [
        ...others,
        {
          node,
          present: true,
          synced: r.error === undefined,
          ...(r.attempted ? { lastAttempt: r.attempted } : {}),
          ...(r.fetched ? { lastFetched: r.fetched } : {}),
          ...(r.error ? { lastError: r.error } : {}),
          ...(r.lfs ? { lfs: r.lfs.map((l) => ({ pod, ...l })) } : {}),
        },
      ],
    },
  } as never);
}
