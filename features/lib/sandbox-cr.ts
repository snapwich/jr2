// A Sandbox CR as the tiers read it (ADR-0001, ADR-0021): agent-sandbox's `Sandbox`, with the whole
// pod in its template, and jr2's record on it — the pod's UID that the Orchestrator recorded, and its
// verdict when that pod is gone or ended. The Orchestrator's own judgement lives in its memory; a
// step reads what the cluster holds, as `jr2 workspace ls` does.

/** The kind, by its full name: `kubectl get sandbox` can mean another kind on a cluster that has two. */
export const SANDBOX_KIND = "sandboxes.agents.x-k8s.io";

export type SandboxCR = {
  metadata: {
    name: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
    creationTimestamp?: string;
    deletionTimestamp?: string;
  };
  spec?: {
    shutdownTime?: string;
    podTemplate?: {
      metadata?: { labels?: Record<string, string>; annotations?: Record<string, string> };
      spec?: { volumes?: Array<{ name: string; hostPath?: unknown }> };
    };
  };
  /** agent-sandbox's own conditions: `Ready` is the pod's Ready with an address. */
  status?: { conditions?: Array<{ type: string; status: string; reason?: string; message?: string }> };
};

/** `Lost` by jr2's verdict, `Terminating` while deleted, `Ready` when the pod is Ready and its UID is
 * recorded (nothing attaches before), else `Pending`. */
export function sandboxPhase(cr: SandboxCR): "Lost" | "Terminating" | "Ready" | "Pending" {
  const notes = cr.metadata.annotations ?? {};
  if (notes["jr2.dev/lost"] !== undefined) return "Lost";
  if (cr.metadata.deletionTimestamp) return "Terminating";
  const ready = cr.status?.conditions?.some((c) => c.type === "Ready" && c.status === "True");
  return ready && notes["jr2.dev/pod-uid"] !== undefined ? "Ready" : "Pending";
}

/** The Fence attachment that the template puts the pod on (`jr2-fence-<i>`), or "". */
export function attachmentOf(cr: SandboxCR): string {
  const value = cr.spec?.podTemplate?.metadata?.annotations?.["v1.multus-cni.io/default-network"] ?? "";
  return value.slice(value.indexOf("/") + 1);
}

/** The Repo keys whose node cache the pod mounts. */
export function repoKeysOf(cr: SandboxCR): string[] {
  return (cr.spec?.podTemplate?.spec?.volumes ?? []).flatMap((v) =>
    v.name.startsWith("repo-") && v.hostPath !== undefined ? [v.name.slice("repo-".length)] : [],
  );
}

/** The asks of a Sandbox (ADR-0053) ride its pod template's annotations. */
export function templateAnnotations(cr: SandboxCR): Record<string, string> {
  return cr.spec?.podTemplate?.metadata?.annotations ?? {};
}
