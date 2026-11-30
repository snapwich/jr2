// jr2's own Sandbox kind of before agent-sandbox (ADR-0001): the CRD `sandboxes.core.jr2.dev`, which the operator's
// manifest installed with three ClusterRoles for it. No part of jr2 writes it, reads it for a run or reconciles it now:
// each Sandbox of jr2 is agent-sandbox's. A cluster that an earlier jr2 converged still has the CRD, and maybe objects
// of it, each with its pod, which no controller ends.
//
// `jr2 up` (with the operator that jr2 manages) and `jr2 down --all` delete the CRD and the three ClusterRoles when the
// cluster has the CRD and no object of it is left. While one is left they keep the CRD and name each object: a delete
// of the CRD deletes each object at once with its pod, and the pod can hold work that nobody pushed. The objects go
// when the person who owns their work deletes them; the next converge then removes the CRD. A read that fails keeps
// the CRD, with a warning: this cleanup never fails a converge or a removal.

import { isMissingResourceType, type KubeAdmin, type KubeObject } from "./kube.ts";

/** The CRD of jr2's own Sandbox kind of before agent-sandbox, and the full name of the kind for kubectl. */
export const OLD_SANDBOX_CRD = "sandboxes.core.jr2.dev";
/** The ClusterRoles that the operator's manifest installed for the kind. */
export const OLD_SANDBOX_ROLES = ["jr2-sandbox-admin-role", "jr2-sandbox-editor-role", "jr2-sandbox-viewer-role"];
/** How many objects a line names before it gives a count. */
const NAMED = 10;

/**
 * Delete jr2's old Sandbox CRD and its ClusterRoles when no object of the kind is left; else keep them and name each
 * object that is left. Says one line when it removes or keeps something, and nothing when the cluster has no such CRD.
 */
export async function removeOldSandboxKind(
  kube: Pick<KubeAdmin, "listJson" | "deleteObject">,
  opts: { context?: string; log: (line: string) => void },
): Promise<void> {
  const ctx = opts.context !== undefined ? { context: opts.context } : {};
  let left: KubeObject[];
  try {
    const [crd] = await kube.listJson<KubeObject>({
      kind: "customresourcedefinition",
      fieldSelector: `metadata.name=${OLD_SANDBOX_CRD}`,
      ...ctx,
    });
    if (crd === undefined) return;
    left = await kube.listJson<KubeObject>({ kind: OLD_SANDBOX_CRD, allNamespaces: true, ...ctx });
  } catch (err) {
    // The CRD went between the two reads: nothing is left to remove.
    if (isMissingResourceType(err)) return;
    opts.log(
      `warning: jr2 cannot read the CRD ${OLD_SANDBOX_CRD} of its Sandbox kind of before agent-sandbox, or its ` +
        `objects (${firstLine(err)}), so it keeps the CRD; a later converge removes it when no object of it is left`,
    );
    return;
  }
  if (left.length > 0) {
    const names = left.map((o) => `${o.metadata.namespace ?? ""}/${o.metadata.name}`).sort();
    opts.log(
      `warning: ${names.length} Sandbox${names.length === 1 ? "" : "es"} of jr2's kind of before agent-sandbox ` +
        `${names.length === 1 ? "is" : "are"} left (${names.slice(0, NAMED).join(", ")}` +
        `${names.length > NAMED ? `, and ${names.length - NAMED} more` : ""}), so jr2 keeps the CRD ${OLD_SANDBOX_CRD} and its ` +
        `ClusterRoles ${OLD_SANDBOX_ROLES.join(", ")}: the CRD's removal deletes each such Sandbox at once with its pod. ` +
        "No controller ends them now. Delete each one when " +
        `its work is no longer needed (\`kubectl delete ${OLD_SANDBOX_CRD} -n <namespace> <name>\`; its pod goes ` +
        "with it), and the next converge removes the CRD and the ClusterRoles",
    );
    return;
  }
  opts.log(
    `removing the CRD ${OLD_SANDBOX_CRD} of jr2's Sandbox kind of before agent-sandbox, which has no object left, ` +
      `and its ClusterRoles ${OLD_SANDBOX_ROLES.join(", ")}`,
  );
  try {
    for (const role of OLD_SANDBOX_ROLES) await kube.deleteObject({ kind: "clusterrole", name: role, ...ctx });
    await kube.deleteObject({ kind: "customresourcedefinition", name: OLD_SANDBOX_CRD, ...ctx });
  } catch (err) {
    opts.log(
      `warning: jr2 could not remove the CRD ${OLD_SANDBOX_CRD} or its ClusterRoles (${firstLine(err)}); a later ` +
        "converge tries again",
    );
  }
}

const firstLine = (err: unknown): string => (err instanceof Error ? err.message : String(err)).split("\n")[0]!.trim();
