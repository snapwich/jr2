// `jr2 down [--yes] [-n <ns>] [--context <ctx>]` (ADR-0019): remove the instance from the
// cluster — its namespace and everything `jr2 up` converged into it, its NetworkPolicies of the Fence
// included (ADR-0084). Confirms unless `--yes` (deleting a namespace takes the runs, the store PVC, and
// every Workspace object with its pair).
//
// It removes nothing that belongs to the cluster and not to this Instance: the operator with its CRDs, jr2's admission
// policies, agent-sandbox, the cluster's record, the Proofs and Kata. `jr2 cluster remove` removes those
// (cluster-remove-all.ts), and the last line of the last `jr2 down` of a cluster says so.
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

import { basename } from "node:path";
import { loadConfig } from "@jr2/orchestrator/internal";
import { pnpmDockerBuild } from "../converge/build.ts";
import { INSTANCE_NAMESPACE_SELECTOR, LABEL_INSTANCE } from "../converge/deploy.ts";
import { resolveRoot } from "../instance.ts";
import { kubectlAdmin, type KubeAdmin } from "../kube.ts";
import { activity, confirmOrBail, type Io } from "../output.ts";
import { sweepImages } from "../converge/sweep.ts";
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

  const ok =
    values.yes === true ||
    (await confirmOrBail(io, `remove instance "${name}" from context ${context} (delete namespace "${namespace}")?`));
  if (!ok) {
    activity(io, "aborted — nothing was changed");
    return 1;
  }

  activity(io, `deleting namespace "${namespace}" (runs, store, and Sandboxes go with it)`);
  await kube.deleteObject({ kind: "Namespace", name: namespace, ...ctx });

  // AFTER the delete, which is the whole mechanism (see the module doc): `deleteObject` waits, so
  // this instance's roots are gone before the roots read runs. No grace — a namespace that no
  // longer exists has no propagation window to lose a provision in.
  try {
    await sweepImages({ io, build: io.build ?? pnpmDockerBuild, kube, context, ctx });
  } catch (err) {
    // A warning, never a non-zero exit: the instance IS removed, which is what `down` promised.
    activity(io, `image sweep failed (${err instanceof Error ? err.message : err}) — the instance is still removed`);
  }

  activity(io, "removed");
  const last = await isLastInstance(kube, ctx);
  if (last) {
    activity(
      io,
      `no other Instance is on ${context}. What belongs to the cluster stays there, such as the operator, jr2's admission ` +
        "policies, Kata Containers and the Proofs on the nodes. To remove it too, run jr2 cluster remove (ADR-0019)",
    );
  }
  return 0;
}

/** Whether no Instance is left on the cluster. A list that fails gives no answer, and then `down` says nothing of it. */
async function isLastInstance(kube: Pick<KubeAdmin, "listJson">, ctx: { context?: string }): Promise<boolean> {
  try {
    return (await kube.listJson({ kind: "namespace", selector: INSTANCE_NAMESPACE_SELECTOR, ...ctx })).length === 0;
  } catch {
    return false;
  }
}
