// A namespace that a command makes for one Trial and deletes after it (ADR-0089). A Proof comes only from a place where
// the cluster's admin alone can make or change a pod: `jr2-system`, or such a namespace. A Trial needs its own namespace
// where the labels of a namespace decide the answer: the label of an Instance, which jr2's admission policies select, and
// the Pod Security level.
//
// Its label `jr2.dev/trial` says that it is no Instance's. A command that a signal stops deletes it, the next command
// deletes one that an earlier command left, and `jr2 cluster remove` deletes each one.

import { randomBytes } from "node:crypto";
import { LABEL_INSTANCE, LABEL_TRIAL } from "./deploy.ts";
import { POD_SECURITY_ENFORCE } from "./pod-security.ts";
import type { Ctx } from "./short-pods.ts";
import { removeOnSignals } from "../signals.ts";
import type { KubeAdmin } from "../kube.ts";

/** The value of `jr2.dev/instance` on the pods of a Trial in `jr2-system`, where no Instance is: no Instance has it, so no
 * policy and no watch of one selects them. */
export const NO_INSTANCE = "jr2-trial";

/** How old a namespace of a Trial must be before a later command deletes it as one that a stopped command left. It is
 * longer than each Trial of a command that still runs. */
const NAMESPACE_LEFT_MS = 60 * 60_000;

/** The labels of a namespace that stands for the one of an Instance, at a Pod Security level. The policy
 * `jr2-sandbox-privileged` selects the key of the Instance's label. Its value is empty, so the policy
 * `jr2-operator-boundary` keeps the operator out of it as out of each namespace of no Instance. */
export const asInstance = (level: "restricted" | "privileged"): Record<string, string> => ({
  [LABEL_INSTANCE]: "",
  [POD_SECURITY_ENFORCE]: level,
});

type Kube = Pick<KubeAdmin, "create" | "listJson" | "deleteObject">;

/** Make a namespace with `labels` for one Trial, run `use` with its name, and delete it in every case. */
export async function withTrialNamespace<T>(
  kube: Kube,
  opts: { trial: string; labels?: Record<string, string>; ctx: Ctx },
  use: (namespace: string) => Promise<T>,
): Promise<T> {
  const { trial, ctx } = opts;
  await deleteTrialNamespaces(kube, ctx, NAMESPACE_LEFT_MS).catch(() => []);
  const name = `jr2-trial-${trial}-${randomBytes(4).toString("hex")}`;
  // A namespace that this command did not make is another party's, and stays. A create with no answer can have made it.
  let ours = true;
  // No wait for the namespace to go: a pod on a node whose kubelet does not answer holds it.
  const remove = async () => {
    if (ours) await kube.deleteObject({ kind: "namespace", name, wait: false, ...ctx }).catch(() => undefined);
  };
  const unhook = removeOnSignals(remove);
  try {
    const made = await kube.create({
      manifest: JSON.stringify({
        apiVersion: "v1",
        kind: "Namespace",
        metadata: { name, labels: { "app.kubernetes.io/managed-by": "jr2", [LABEL_TRIAL]: trial, ...opts.labels } },
      }),
      ...ctx,
    });
    // Another party made one with this random name: it is not the command's own, so no result of it counts.
    ours = made === "created";
    if (!ours) throw new Error(`the namespace ${name} was there before jr2 made it`);
    return await use(name);
  } finally {
    await remove();
    unhook();
  }
}

/** Delete each namespace of a Trial that is older than `olderThanMs`, and give their names. */
export async function deleteTrialNamespaces(
  kube: Pick<KubeAdmin, "listJson" | "deleteObject">,
  ctx: Ctx,
  olderThanMs = 0,
): Promise<string[]> {
  const found = await kube.listJson<{ metadata: { name: string; creationTimestamp?: string } }>({
    kind: "namespace",
    selector: LABEL_TRIAL,
    ...ctx,
  });
  const names = found.flatMap(({ metadata: { name, creationTimestamp } }) =>
    olderThanMs === 0 || Date.now() - Date.parse(creationTimestamp ?? "") >= olderThanMs ? [name] : [],
  );
  for (const name of names) await kube.deleteObject({ kind: "namespace", name, wait: false, ...ctx });
  return names;
}
