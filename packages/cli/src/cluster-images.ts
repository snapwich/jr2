// The nodes and the images of the `jr2 cluster` commands, which have no Instance (ADR-0085, ADR-0089).

import {
  choosePlatforms,
  detectKitCheckout,
  imageDelivery,
  kitImageRefs,
  publishedKitRefs,
  type BuildPort,
} from "./converge/build.ts";
import { sandboxNodes, type NodeObject, type SandboxNodes } from "./converge/nodes.ts";
import { kindCluster } from "./converge/sweep.ts";
import type { TrialImages } from "./converge/trials.ts";
import type { KubeAdmin } from "./kube.ts";

/** The nodes of a command: each node that its label selector selects and that is not cordoned, whatever its taints. An
 * Instance can tolerate any taint (`sandbox.tolerations`, ADR-0052), and the command reads no Instance, so it tolerates
 * each taint, as its pods do. The reason of a left-out node names no setting of an Instance. A selection with no node is
 * a refusal: a selector that is wrong is never a run with nothing to do. */
export async function clusterNodes(
  kube: Pick<KubeAdmin, "listJson">,
  opts: { selector?: string; context?: string },
): Promise<SandboxNodes> {
  const selected = await kube.listJson<NodeObject>({
    kind: "node",
    ...(opts.selector !== undefined ? { selector: opts.selector } : {}),
    ...(opts.context !== undefined ? { context: opts.context } : {}),
  });
  if (selected.length === 0) {
    throw new Error(
      opts.selector !== undefined
        ? `the label selector ${JSON.stringify(opts.selector)} selects no node of the cluster`
        : "the cluster has no node",
    );
  }
  return sandboxNodes(selected, { tolerations: [{ operator: "Exists" }] });
}

/**
 * Where the images of the command's short pods come from (ADR-0085). It is the rule of `jr2 up` (ADR-0038). Installed
 * from npm, they are the published tags of the Kit version, re-homed by `kitRegistry` (ADR-0044). In a kit checkout,
 * those tags are not published until their release, and a published tag of the same version is not the checkout's code.
 * So the images are built from the checkout, at the address of their sources and of the nodes' platform, and delivered
 * by the path that `jr2 up` delivers them by ({@link imageDelivery}). The command reads no `jr2.config.ts`, so it has no
 * `registry`: in a checkout it delivers to a kind cluster only, and refuses another context before it changes anything.
 * The build happens once, at the first pod.
 */
export async function trialImageSource(opts: {
  build: BuildPort;
  /** Where the checkout detection starts (`Io.kitDir`). */
  kitDir?: string;
  /** The name of the kube context. */
  context: string;
  kitRegistry?: string;
  log: (line: string) => void;
}): Promise<(nodes: readonly NodeObject[]) => Promise<TrialImages>> {
  const kitRoot = await detectKitCheckout(opts.kitDir);
  if (!kitRoot) {
    const { operator, harness } = publishedKitRefs(opts.kitRegistry);
    return async () => ({ operator, harness });
  }
  const cluster = kindCluster(opts.context);
  if (!cluster) throw checkoutNotKind(opts.context);
  let built: Promise<TrialImages> | undefined;
  return (nodes) =>
    (built ??= (async () => {
      const { platforms } = choosePlatforms({
        nodeArches: nodes.map((n) => n.status?.nodeInfo?.architecture ?? "").filter(Boolean),
      });
      const refs = await kitImageRefs(kitRoot, { platforms });
      opts.log(`images: kit checkout at ${kitRoot} — building the Kit images operator and harness from source`);
      const delivery = imageDelivery(opts.build, {
        platforms,
        cluster,
        undeliverable: () => checkoutNotKind(opts.context),
        log: opts.log,
      });
      for (const which of ["operator", "harness"] as const) await delivery.kitImage(kitRoot, which, refs[which]);
      return { operator: refs.operator, harness: refs.harness };
    })());
}

/** The refusal in a kit checkout against a context that is not a kind cluster. */
function checkoutNotKind(context: string): Error {
  return new Error(
    `context ${context} is not a kind cluster — in a kit checkout, this command builds the images of its node read ` +
      "and its Trials, and delivers them by kind load only: it reads no jr2.config.ts, so it has no `registry` to push " +
      "to. Run it against a kind cluster, or run the jr2 CLI installed from npm, which uses the published images " +
      "(ADR-0038)",
  );
}
