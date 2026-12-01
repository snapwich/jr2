// `jr2 down [--all] [--yes] [-n <ns>] [--context <ctx>]` (ADR-0019): remove the instance from the
// cluster — its namespace and everything `jr2 up` converged into it. Confirms unless `--yes`
// (deleting a namespace takes the runs, the store PVC, the Instance Harness's conversations PVC
// (ADR-0031), and every live Sandbox with it). `--all` also uninstalls the
// per-cluster operator, and what `jr2 up` installed for the Fence (ADR-0084): the rule table and the
// bridge on each node (the DaemonSet jr2-fence-node removes them, then goes), the admission policies with
// their bindings, and a Multus that carries jr2's annotation, with its CustomResourceDefinition, unless the cluster has a NetworkAttachmentDefinition
// of another owner (then both stay, with a warning) — only sane when this was the cluster's
// last instance. That is the caller's judgment, except for an Instance that holds a VLAN range of
// the Fence: its claim is in `jr2-system`, so `--all` refuses while another namespace that is still
// there holds one. Each Instance that needs the Fence holds a range, so past that refusal no
// Instance needs what `--all` removes. The plugin files, the files of jr2's Multus on each node and the kernel module
// 8021q stay on the nodes. `--all` also removes the Kata Containers that jr2 installed (ADR-0085), by kata-deploy's
// cleanup; a Kata of another owner stays. A step of that removal that fails is a warning, and the other removals go on. And the admission policy of Docker access, `jr2-sandbox-privileged`, with its binding (ADR-0085). And jr2's
// admission policies of agent-sandbox, in each case, and the agent-sandbox that jr2 installed (ADR-0019): its CRD and
// its controller only while no Sandbox of another owner exists, because a delete of the CRD deletes each Sandbox of each
// owner at once and such a Sandbox is never ended with no controller; an agent-sandbox of another owner stays. And
// jr2's Sandbox CRD of before agent-sandbox, with its ClusterRoles, when no object of it is left.
//
// Each `jr2 down` removes the read-only view of the Instance's Repo cache from each node first (ADR-0085): the cache
// agent's DaemonSet, in its removal form, unmounts it, and then the namespace goes.
//
// It also sweeps IMAGES — on the host daemon that built them and, on kind, on every node (ADR-0039).
// Content addressing means ten Dockerfile iterations leave ten full images per store — invisible to
// `kubectl`, on the developer's own disk, and discovered at 100% full rather than at the moment
// anyone would think to pass a flag. Hence: by default, not behind a flag.
//
// The MECHANISM is the delete that just happened, not a name match: with this instance's namespace
// gone, its image map, its Sandboxes, and its pods are gone with it, so its images are unreachable
// by construction — while every other instance's roots still protect everything they share, kit
// refs included. Nothing here parses a tag.
//
// What the namespace delete does NOT reclaim: the node cache directories under
// `/var/lib/jr2/<namespace>/repos` (ADR-0051). The cache agent evicts a Repo's copy on its resource's
// deletion, but the DaemonSet dies with the namespace before it can act on the Repos going with it,
// so the bare clones stay on each node. They are inert — nothing mounts or refreshes them — and
// bounded by the node's disk; on kind they live inside the node container and go with the cluster.

import { basename } from "node:path";
import { loadConfig, SANDBOX_PRIVILEGED_POLICY } from "@jr2/orchestrator/internal";
import { pnpmDockerBuild } from "../build.ts";
import { otherHolders, releaseRanges } from "../fence.ts";
import { uninstallAgentSandbox } from "../agent-sandbox-install.ts";
import { uninstallFence } from "../fence-install.ts";
import { removeDockerGuard } from "../docker-guard.ts";
import { KATA_DIRECT_VOLUME_FOLDERS, KATA_DIRECT_VOLUMES, uninstallKata } from "../kata-install.ts";
import { removeOldSandboxKind } from "../old-sandbox-kind.ts";
import { removeRepoView } from "../repo-view.ts";
import { KIT_VERSION, LABEL_INSTANCE, operatorManifest } from "../deploy.ts";
import { resolveRoot } from "../instance.ts";
import { kubectlAdmin } from "../kube.ts";
import { activity, confirmOrBail, type Io } from "../output.ts";
import { sweepImages } from "../sweep.ts";
import { parseCommand } from "../command-table.ts";

export async function down(args: string[], io: Io): Promise<number> {
  const { values } = parseCommand("down", args);

  const root = resolveRoot(io.cwd);
  const config = (await loadConfig(root)) ?? {};
  const name = config.name ?? basename(root);
  const namespace = (values.namespace as string | undefined) ?? name;
  const kube = io.kubeAdmin ?? kubectlAdmin;
  const context = (values.context as string | undefined) ?? (await kube.context());
  if (!context) throw new Error("no kube context — nothing to remove from");
  const ctx = values.context ? { context: values.context as string } : {};

  const ns = await kube.getJson({ kind: "namespace", name: namespace, ...ctx });
  const owner = ns?.metadata.labels?.[LABEL_INSTANCE];
  if (!ns || !owner) {
    activity(io, `not deployed here — namespace "${namespace}" on ${context} holds no jr2 instance`);
    return 1;
  }
  if (owner !== name) {
    activity(io, `refusing: namespace "${namespace}" on ${context} belongs to another instance ("${owner}")`);
    return 1;
  }

  // The Fence's range claims are in `jr2-system`, and `--all` deletes it with the operator. Another
  // Instance that holds a range would keep its Custodian and its pods on that range, and the next
  // `jr2 up` of a third could claim it (ADR-0084). An Instance with no claim is the caller's
  // judgment, as before: nothing here can see it.
  if (values.all) {
    const holders = await otherHolders(kube, { namespace, ...ctx });
    if (holders.length > 0) {
      activity(
        io,
        `refusing --all: the Instances in namespace${holders.length === 1 ? "" : "s"} ` +
          `${holders.map((h) => `"${h}"`).join(", ")} still hold a VLAN range of the Fence, and its claim in ` +
          `jr2-system would go with the operator (ADR-0084). Remove ${holders.length === 1 ? "it" : "them"} ` +
          "with `jr2 down` first, or run `jr2 down` without --all",
      );
      return 1;
    }
  }

  const scope = values.all
    ? " AND the per-cluster operator, the Fence's rule table and its bridge jr2fence0 on each node, the DaemonSet " +
      "jr2-fence-node that loads the table, the Fence's admission policies jr2-fence-guard-pods and " +
      "jr2-fence-guard-attachments with their bindings, and a Multus that jr2 installed with its " +
      "CustomResourceDefinition, which deletes each NetworkAttachmentDefinition of the cluster; when the cluster has " +
      "a NetworkAttachmentDefinition of another owner, jr2 keeps its Multus and says so; and the Kata Containers " +
      "that jr2 installed, by kata-deploy's cleanup, which restarts containerd on each such node and leaves an " +
      "empty imports = [] line in its config.toml, the empty folders /opt/kata and /etc/crio, /run/lock with the " +
      "empty file kata-deploy.lock, the empty folder /run/kata that Kata's runtime made, " +
      `${KATA_DIRECT_VOLUMES} with ${KATA_DIRECT_VOLUME_FOLDERS}, and the loaded modules ` +
      "vhost, vhost_net and vhost_vsock, and vsock_diag, which jr2's read of each node loads; and the admission " +
      `policy of Docker access ${SANDBOX_PRIVILEGED_POLICY} with its binding; and the admission ` +
      "policies jr2-sandbox-created-once and jr2-repo-gate with their bindings, and the agent-sandbox that jr2 " +
      "installed, with its CRD; while the cluster has a Sandbox of another owner, the CRD and the controller stay, " +
      "with a warning; " +
      "and jr2's Sandbox CRD of before agent-sandbox, sandboxes.core.jr2.dev, with its three ClusterRoles, when no " +
      "object of it is left (else they stay, with a warning)"
    : "";
  const ok =
    values.yes === true ||
    (await confirmOrBail(
      io,
      `remove instance "${name}" from context ${context} (delete namespace "${namespace}"${scope})?`,
    ));
  if (!ok) {
    activity(io, "aborted — nothing was changed");
    return 1;
  }

  // The read-only view of the Repo cache on each node goes with the Instance (ADR-0085): the cache agent's
  // DaemonSet unmounts it, before the namespace takes the DaemonSet.
  await removeRepoView(kube, { namespace, ...ctx, log: (line) => activity(io, line) });
  activity(io, `deleting namespace "${namespace}" (runs, store, and Sandboxes go with it)`);
  await kube.deleteObject({ kind: "Namespace", name: namespace, ...ctx });
  // After the namespace is gone (the delete waits), so that no pod of it is still on a VLAN of its
  // range when another Instance claims the range (ADR-0084).
  for (const range of await releaseRanges(kube, { namespace, ...ctx })) {
    activity(io, `gave back VLAN range ${range} of the Fence`);
  }

  // BEFORE the sweep, not after: while the operator Deployment stands, its pod is a live root and
  // the operator image would survive its own uninstall.
  if (values.all) {
    await uninstallKata(kube, {
      ...(config.kitRegistry ? { kitRegistry: config.kitRegistry } : {}),
      ...ctx,
      log: (line) => activity(io, line),
    });
    await uninstallFence(kube, { ...ctx, log: (line) => activity(io, line) });
    // The admission policy of Docker access (ADR-0085): no Instance is left for it to judge.
    await removeDockerGuard(kube, { ...ctx, log: (line) => activity(io, line) });
    await uninstallAgentSandbox(kube, { ...ctx, log: (line) => activity(io, line) });
    activity(io, "uninstalling the operator (jr2-system)");
    // The image ref doesn't matter for a delete-by-manifest; the object names do.
    await kube.deleteManifest({ manifest: await operatorManifest(`jr2-operator:${KIT_VERSION}`), ...ctx });
    await removeOldSandboxKind(kube, { ...ctx, log: (line) => activity(io, line) });
  }

  // AFTER both deletes, which is the whole mechanism (see the module doc): `deleteObject` waits, so
  // this instance's roots are gone before the roots read runs. No grace — a namespace that no
  // longer exists has no propagation window to lose a provision in. `kubectl delete -f` waits on
  // the operator Deployment but not on its pods, so a terminating operator pod can still hold its
  // image one more round; the next `jr2 gc` collects it, and excluding terminating pods instead
  // would let a sweep take an image out from under a mid-roll one.
  try {
    await sweepImages({ io, build: io.build ?? pnpmDockerBuild, kube, context, ctx });
  } catch (err) {
    // A warning, never a non-zero exit: the instance IS removed, which is what `down` promised.
    activity(io, `image sweep failed (${err instanceof Error ? err.message : err}) — the instance is still removed`);
  }

  activity(io, "removed");
  return 0;
}
