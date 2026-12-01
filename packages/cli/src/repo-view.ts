// The read-only view of an Instance's Repo cache on each Sandbox node (ADR-0085, ADR-0051). A privileged container in
// a Kata guest can remount a read-only hostPath read-write and write the node's folder; a read-only bind mount on the
// node stops it. So the init container `view` of the cache agent's DaemonSet (`deploy.ts`) makes a read-only bind
// mount of `/var/lib/jr2/<namespace>/repos` at `/var/lib/jr2/<namespace>/view` on each Sandbox node, and ends. The
// removal of the Instance by `jr2 down` removes the view: the removal form of the DaemonSet unmounts it on each node,
// before the namespace goes. A namespace deleted in another way takes the DaemonSet and leaves the mount.

import { REPO_CACHE } from "@jr2/orchestrator/internal";
import { repoViewPath, repoViewRemoval, REPO_VIEW_PREFIX } from "./deploy.ts";
import type { KubeAdmin } from "./kube.ts";

/** How long the removal form may take on each node. */
const REMOVE_WAIT_S = 120;

type DaemonSetObject = {
  metadata: { name: string; namespace?: string; labels?: Record<string, string> };
  spec?: {
    selector?: unknown;
    template?: {
      metadata?: { labels?: Record<string, string> };
      spec?: Record<string, unknown> & { initContainers?: Array<{ name?: string }> };
    };
  };
};

type Ended = { terminated?: { message?: string } };

const firstLine = (err: unknown): string => (err instanceof Error ? err.message : String(err)).split("\n")[0]!.trim();

/** Whether this converge applies the `view` init container for the first time in the Instance: the cache agent's
 * DaemonSet is not there, or has no such init container. A read that fails throws. */
export async function repoViewIsNew(
  kube: Pick<KubeAdmin, "listJson">,
  opts: { namespace: string; context?: string },
): Promise<boolean> {
  const [ds] = await kube.listJson<DaemonSetObject>({
    kind: "daemonset",
    fieldSelector: `metadata.name=${REPO_CACHE}`,
    namespace: opts.namespace,
    ...(opts.context !== undefined ? { context: opts.context } : {}),
  });
  return !(ds?.spec?.template?.spec?.initContainers ?? []).some((c) => c.name === "view");
}

/** The part that the question lists for the view, the first time. */
export function describeRepoView(namespace: string): string[] {
  return [
    `repo cache: this converge adds a privileged init container \`view\` to the DaemonSet ${namespace}/${REPO_CACHE} ` +
      `(ADR-0085). On each Sandbox node it makes a read-only bind mount of ${repoViewPath(namespace).replace(/view$/, "repos")} ` +
      `at ${repoViewPath(namespace)}, with the mount propagation Bidirectional, and ends; a Sandbox mounts its ` +
      "Repo cache from that view. The mount stays on each node until `jr2 down` removes the Instance. Only `jr2 down` " +
      "removes it: when the namespace is deleted in another way, the mount stays on each node until the node restarts " +
      `(to remove it by hand, as root: \`umount ${repoViewPath(namespace)}\`, then \`rmdir ${repoViewPath(namespace)}\`).`,
  ];
}

/**
 * Unmount the view on each node of the cache agent's DaemonSet, with its removal form, and wait for it. Then the
 * caller deletes the DaemonSet (with the namespace, or by name). No DaemonSet: nothing to do. A step that fails
 * warns, with the mount that may stay and how to remove it: the removal of the Instance goes on.
 */
export async function removeRepoView(
  kube: Pick<KubeAdmin, "listJson" | "apply" | "waitRollout" | "logs">,
  opts: { namespace: string; context?: string; log: (line: string) => void },
): Promise<void> {
  const ctx = opts.context !== undefined ? { context: opts.context } : {};
  const byHand =
    `on a node that keeps it, run \`umount ${repoViewPath(opts.namespace)}\` as root, then ` +
    `\`rmdir ${repoViewPath(opts.namespace)}\``;
  let ds: DaemonSetObject | undefined;
  try {
    [ds] = await kube.listJson<DaemonSetObject>({
      kind: "daemonset",
      fieldSelector: `metadata.name=${REPO_CACHE}`,
      namespace: opts.namespace,
      ...ctx,
    });
  } catch (err) {
    opts.log(
      `warning: jr2 cannot read the DaemonSet ${opts.namespace}/${REPO_CACHE} (${firstLine(err)}), so it did not ` +
        `remove the read-only view of the Repo cache; ${byHand}`,
    );
    return;
  }
  if (ds === undefined) return;
  if (!(ds.spec?.template?.spec?.initContainers ?? []).some((c) => c.name === "view" || c.name === "view-remove")) {
    return;
  }
  opts.log(`repo cache: removing the read-only view ${repoViewPath(opts.namespace)} from each node`);
  let failed: unknown;
  try {
    await kube.apply({
      manifest: JSON.stringify(repoViewRemoval({ ...ds, metadata: { ...ds.metadata, namespace: opts.namespace } })),
      ...ctx,
    });
    await kube.waitRollout({
      kind: "daemonset",
      name: REPO_CACHE,
      namespace: opts.namespace,
      timeoutSeconds: REMOVE_WAIT_S,
      ...ctx,
    });
  } catch (err) {
    failed = err;
  }
  // Each pod of the removal form says what it did; one that failed keeps the view. A removal that fails exits 1, so
  // the kubelet starts it again and the rollout does not end: its last result is then in `lastState`.
  const pods = await kube
    .listJson<{
      metadata: { name: string };
      spec?: { nodeName?: string };
      status?: { initContainerStatuses?: Array<{ name?: string; state?: Ended; lastState?: Ended }> };
    }>({ kind: "pod", selector: `app=${REPO_CACHE}`, namespace: opts.namespace, ...ctx })
    .catch(() => []);
  for (const p of pods) {
    const status = p.status?.initContainerStatuses?.find((s) => s.name === "view-remove");
    const message = status?.state?.terminated?.message ?? status?.lastState?.terminated?.message ?? "";
    const at = message.lastIndexOf(REPO_VIEW_PREFIX);
    if (at >= 0 && message.slice(at + REPO_VIEW_PREFIX.length).startsWith("fail")) {
      opts.log(
        `warning: ${p.spec?.nodeName ?? p.metadata.name} keeps the read-only view: ` +
          `${message.slice(at + REPO_VIEW_PREFIX.length).trim()}; ${byHand}`,
      );
    }
  }
  if (failed !== undefined) {
    opts.log(`warning: the read-only view was not removed from each node (${firstLine(failed)}); ${byHand}`);
  }
}
