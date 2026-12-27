// A server-side dry run as a question to the cluster's admission (ADR-0089): it makes nothing, and the API server gives
// the answer, so no pod of a namespace can give it. A denial proves a thing only when it names what denied: another cause
// says nothing of the policy that the question is about.

import { setTimeout as sleep } from "node:timers/promises";
import { ctxOf, NO_SERVICE_ACCOUNT, POLL_MS, type Json, type PollOpts } from "./short-pods.ts";
import { NAMESPACE_SA_WAIT_MS, type KubeAdmin } from "../kube.ts";

/** What the cluster answered: it admits the object, or the whole text of its refusal. */
export type DryRun = { admitted: true } | { admitted: false; why: string };

/** Ask whether the cluster admits `object`, as the user `as` when it is there. A new namespace refuses each pod until the
 * cluster makes its ServiceAccount `default`: that is no answer, and the question is asked again. */
export async function dryRun(
  kube: Pick<KubeAdmin, "dryRunCreate">,
  object: Json,
  opts: { as?: string; context?: string } & PollOpts,
): Promise<DryRun> {
  const now = opts.now ?? Date.now;
  const end = now() + NAMESPACE_SA_WAIT_MS;
  for (;;) {
    try {
      await kube.dryRunCreate({
        manifest: JSON.stringify(object),
        ...(opts.as !== undefined ? { as: opts.as } : {}),
        ...ctxOf(opts.context),
      });
      return { admitted: true };
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      if (!NO_SERVICE_ACCOUNT.test(why) || now() >= end) return { admitted: false, why };
      await sleep(opts.pollMs ?? POLL_MS);
    }
  }
}

/** Whether the refusal is a denial of the ValidatingAdmissionPolicy `policy`. */
export const deniedByPolicy = (why: string, policy: string): boolean =>
  why.includes(`ValidatingAdmissionPolicy '${policy}'`) && why.includes("denied request");

/** Whether the refusal is one of Pod Security for a privileged container. */
export const deniedByPodSecurity = (why: string): boolean =>
  /violates PodSecurity "/.test(why) && why.includes("must not set securityContext.privileged=true");
