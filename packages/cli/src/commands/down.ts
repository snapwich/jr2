// `jr2 down [--all] [--yes] [-n <ns>] [--context <ctx>]` (ADR-0019): remove the instance from the
// cluster — its namespace and everything `jr2 up` converged into it, its NetworkPolicies of the Fence
// included (ADR-0084). Confirms unless `--yes` (deleting a namespace takes the runs, the store PVC, and
// every Workspace object with its pair). `--all` also uninstalls the per-cluster operator with its three
// CRDs (whose delete takes each Workspace, Command and Function object of the cluster) and the admission policy that
// bounds its writes, `jr2-operator-boundary`, with its binding (ADR-0001), the admission policy of
// Docker access, `jr2-sandbox-privileged`, with its binding (ADR-0085), and jr2's admission policies of
// agent-sandbox, in each case, and the agent-sandbox that jr2 installed (ADR-0019): its CRD and its
// controller only while no Sandbox of another owner exists, because a delete of the CRD deletes each
// Sandbox of each owner at once and such a Sandbox is never ended with no controller; an agent-sandbox
// of another owner stays. `--all` refuses while another namespace has the Instance label, and names each one: the
// parts that it removes are what each Instance on the cluster needs.
//
// `jr2 down` installs and removes nothing on a node, as `jr2 up` does (ADR-0019): what `jr2 cluster init` installed
// stays until `jr2 cluster remove` (ADR-0085). `--all` deletes the cluster's record, and then takes the Proofs off the
// nodes: no Proof stays when its RuntimeClass leaves the record (ADR-0089). It takes them one more time after
// `jr2-system` went, because no record names the Proof of a query pod, so a command that runs at the same time and writes
// that one back does not take it off.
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
import { loadConfig, SANDBOX_PRIVILEGED_POLICY } from "@jr2/orchestrator/internal";
import { pnpmDockerBuild } from "../converge/build.ts";
import { uninstallAgentSandbox } from "../converge/agent-sandbox-install.ts";
import { removeDockerGuard } from "../converge/docker-guard.ts";
import { OPERATOR_BOUNDARY, removeOperatorBoundary } from "../converge/operator-boundary.ts";
import { CLUSTER_RECORD, RECORD_OBJECT } from "../converge/cluster-record.ts";
import {
  INSTANCE_NAMESPACE_SELECTOR,
  KIT_VERSION,
  LABEL_INSTANCE,
  OPERATOR_NAMESPACE,
  operatorManifest,
} from "../converge/deploy.ts";
import type { NodeObject } from "../converge/nodes.ts";
import { proofLabel, QUERY_POD, QUERY_PROOF } from "../converge/proofs.ts";
import { deleteTrialNamespaces } from "../converge/trial-namespace.ts";
import { takeProofs } from "../converge/trials.ts";
import { resolveRoot } from "../instance.ts";
import { kubectlAdmin } from "../kube.ts";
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

  // `--all` removes what each Instance of the cluster needs: the operator, its CRDs (with each Workspace, Command
  // and Function object of the cluster), the admission policies (with them, the refusal of a privileged pod in a namespace that
  // Docker access made `privileged`), jr2's record of the nodes and the capability key. So it refuses while another
  // namespace has the Instance label, and names each one. No flag overrides it: the user removes each other Instance
  // first, with a `jr2 down` of its own.
  if (values.all) {
    let others: Array<{ namespace: string; instance: string }>;
    try {
      others = (
        await kube.listJson<{ metadata: { name: string; labels?: Record<string, string> } }>({
          kind: "namespace",
          // A namespace that a stopped command left of a Trial is no Instance, and goes below (ADR-0089).
          selector: INSTANCE_NAMESPACE_SELECTOR,
          ...ctx,
        })
      )
        .filter((n) => n.metadata.name !== namespace)
        .map((n) => ({ namespace: n.metadata.name, instance: n.metadata.labels?.[LABEL_INSTANCE] ?? n.metadata.name }));
    } catch (err) {
      activity(
        io,
        `refusing: jr2 down --all cannot list the namespaces of ${context} ` +
          `(${(err instanceof Error ? err.message : String(err)).split("\n")[0]!.trim()}), so it cannot know that ` +
          `no other jr2 Instance is there. Give the user of this context \`list\` on namespaces, or run jr2 down ` +
          "with no --all. Nothing was changed.",
      );
      return 1;
    }
    if (others.length > 0) {
      activity(
        io,
        `refusing: jr2 down --all removes the operator, its CRDs and jr2's admission policies, which each jr2 ` +
          `Instance on ${context} needs, and ${others.length === 1 ? "another Instance is" : "other Instances are"} ` +
          `there: ${others.map((o) => `namespace "${o.namespace}" (instance "${o.instance}")`).join(", ")}. ` +
          "Remove each of them first with jr2 down in its folder, then run jr2 down --all again. To remove this " +
          "Instance alone, run jr2 down with no --all. Nothing was changed.",
      );
      return 1;
    }
  }

  const scope = values.all
    ? " AND the per-cluster operator with its CRDs workspaces.jr2.dev, commands.jr2.dev and " +
      "functions.jr2.dev, which deletes each Workspace, Command and Function object of the cluster; the admission " +
      `policy of Docker access ${SANDBOX_PRIVILEGED_POLICY} with its binding; and the admission ` +
      "policy jr2-sandbox-created-once with its binding, and the agent-sandbox that jr2 " +
      "installed, with its CRD; while the cluster has a Sandbox of another owner, the CRD and the controller stay, " +
      `with a warning; and the admission policy of the operator ${OPERATOR_BOUNDARY} with its binding. The Kata ` +
      "Containers that jr2 cluster init installed " +
      "stay: jr2 cluster remove removes them. The namespace jr2-system goes with the operator. Before all of that, jr2 " +
      "deletes the cluster's record (the names of its RuntimeClasses and each lower Level that its admin accepted), and " +
      "then each Proof on each node, so each node needs its Trials again (ADR-0089)"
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

  // The record, then the Proofs, then the rest (ADR-0089). The admission policy `jr2-sandbox-privileged` reads the Proofs
  // alone, so one that stays would admit a privileged container on a RuntimeClass that a later record does not name. A
  // command that writes Proofs reads the record after its writes, so one that runs at the same time finds the record gone
  // and takes its own Proofs off, but for the one of a query pod, which goes one more time below. Before the Instance too:
  // `--all` runs only while the Instance is there, so after a refusal here, a later run can do it all.
  const takeEachProof = async () =>
    takeProofs(kube, {
      nodes: await kube.listJson<NodeObject>({ kind: "node", ...ctx }),
      kept: [],
      queryPod: true,
      ...ctx,
    });
  if (values.all) {
    activity(io, `deleting the cluster's record (${RECORD_OBJECT})`);
    await kube.deleteObject({ kind: "configmap", name: CLUSTER_RECORD, namespace: OPERATOR_NAMESPACE, ...ctx });
    activity(io, "taking each Proof off each node");
    try {
      await takeEachProof();
    } catch (err) {
      throw new Error(
        `${(err as Error).message}\nThe cluster's record is deleted, a node can still have a Proof, and nothing else was ` +
          "removed. Fix the cause, then run jr2 down --all again (ADR-0089).",
        { cause: err },
      );
    }
  }

  activity(io, `deleting namespace "${namespace}" (runs, store, and Sandboxes go with it)`);
  await kube.deleteObject({ kind: "Namespace", name: namespace, ...ctx });

  let code = 0;
  // BEFORE the sweep, not after: while the operator Deployment stands, its pod is a live root and
  // the operator image would survive its own uninstall.
  if (values.all) {
    // No Kata removal: `jr2 down` removes no runtime from a node, as `jr2 up` installs none. What `jr2 cluster init`
    // installed stays until `jr2 cluster remove` (ADR-0019, ADR-0085).
    // The admission policy of Docker access (ADR-0085): no Instance is left for it to judge.
    await removeDockerGuard(kube, { ...ctx, log: (line) => activity(io, line) });
    await uninstallAgentSandbox(kube, { ...ctx, log: (line) => activity(io, line) });
    for (const left of await deleteTrialNamespaces(kube, ctx)) {
      activity(io, `deleting namespace "${left}", which a stopped command left of a Trial`);
    }
    activity(io, "uninstalling the operator (jr2-system)");
    // The image ref doesn't matter for a delete-by-manifest; the object names do.
    await kube.deleteManifest({ manifest: await operatorManifest(`jr2-operator:${KIT_VERSION}`), ...ctx });
    // The policy that bounds the operator's writes (ADR-0001), after the operator: it bounds the operator to the end.
    await removeOperatorBoundary(kube, { ...ctx, log: (line) => activity(io, line) });
    // The pods of a Trial run in `jr2-system`, so no Trial of a query pod can pass from here.
    try {
      await takeEachProof();
    } catch (err) {
      activity(
        io,
        "warning: jr2 could not make sure that the Proof of a query pod is off each node: " +
          `${err instanceof Error ? err.message : err}\nA jr2 command that ran at the same time can have written it back. ` +
          `To take it off, run: kubectl label nodes --all ${proofLabel(QUERY_PROOF, QUERY_POD)}- (ADR-0089)`,
      );
      code = 1;
    }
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
  return code;
}
