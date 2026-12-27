// The Trial of the operator's bound (ADR-0089, ADR-0001): the operator writes only in the namespaces of Instances. The
// question is a server-side dry run of a ConfigMap as the operator's ServiceAccount, in a namespace that the command
// made. With no label of an Instance on the namespace, the admission policy `jr2-operator-boundary` must deny it, and the
// denial must name it. With the label, the cluster must admit it.
//
// A Role and a RoleBinding in that namespace let the ServiceAccount create a ConfigMap there: with no operator on the
// cluster, RBAC would deny the write first, and that denial says nothing of the policy. The user of the command needs the
// right to impersonate the ServiceAccount. It is a fact of the cluster, so no node has a Proof of it. A cluster that has no
// such policy has nothing to try: jr2 says "not tried", with the command that applies it.

import { setTimeout as sleep } from "node:timers/promises";
import { LABEL_INSTANCE, OPERATOR_NAMESPACE } from "./deploy.ts";
import { deniedByPolicy, dryRun, type DryRun } from "./dry-run.ts";
import { OPERATOR_BOUNDARY, OPERATOR_SERVICE_ACCOUNT, OPERATOR_USERNAME } from "./operator-boundary.ts";
import { POD_SECURITY_ENFORCE } from "./pod-security.ts";
import type { Fault, Verdict } from "./requirements.ts";
import { ctxOf, firstLine, POLL_MS, type PollOpts } from "./short-pods.ts";
import { NO_INSTANCE, withTrialNamespace } from "./trial-namespace.ts";
import type { KubeAdmin } from "../kube.ts";

/** How long a new policy, a new RoleBinding and a new label of the namespace may take to be in force: the API server reads
 * each from a watch. */
const SETTLE_MS = 30_000;
const NAME = "jr2-operator-check";

const cannotImpersonate = (why: string): boolean => /cannot impersonate/.test(why);
const unread = (why: string): Fault => ({ cause: "unread", why });
/** What puts the policy on a cluster. */
const APPLIES = "jr2 cluster init applies it, and so does a jr2 up that runs the operator";
const said = (why: string): string => firstLine(why).slice(0, 400);

/** Run the Trial. A step that the cluster refuses, such as the namespace, is no result: a failure with its cause. A policy
 * that is not on the cluster is `untried`; one that is there with no binding is tried, and does not hold. */
export async function trialOperatorBound(
  kube: Pick<KubeAdmin, "apply" | "create" | "listJson" | "deleteObject" | "label" | "dryRunCreate">,
  opts: { context?: string } & PollOpts,
): Promise<Verdict<"full">> {
  const ctx = ctxOf(opts.context);
  const now = opts.now ?? Date.now;
  try {
    const policies = await kube.listJson<{ metadata: { name: string } }>({ kind: "validatingadmissionpolicy", ...ctx });
    if (!policies.some((p) => p.metadata.name === OPERATOR_BOUNDARY)) {
      return {
        cause: "untried",
        why: `the admission policy ${OPERATOR_BOUNDARY} is not on the cluster. ${APPLIES}`,
      };
    }
    // No pod runs in it. For a time the operator can write there, so it admits no privileged pod.
    const labels = { [POD_SECURITY_ENFORCE]: "restricted" };
    return await withTrialNamespace(
      kube,
      { trial: "operator", labels, ctx },
      async (namespace): Promise<Verdict<"full">> => {
        const role = { apiGroup: "rbac.authorization.k8s.io", kind: "Role", name: NAME };
        const items = [
          {
            apiVersion: "rbac.authorization.k8s.io/v1",
            kind: "Role",
            metadata: { name: NAME, namespace },
            rules: [{ apiGroups: [""], resources: ["configmaps"], verbs: ["create"] }],
          },
          {
            apiVersion: "rbac.authorization.k8s.io/v1",
            kind: "RoleBinding",
            metadata: { name: NAME, namespace },
            roleRef: role,
            subjects: [{ kind: "ServiceAccount", name: OPERATOR_SERVICE_ACCOUNT, namespace: OPERATOR_NAMESPACE }],
          },
        ];
        await kube.apply({ manifest: JSON.stringify({ apiVersion: "v1", kind: "List", items }), ...ctx });
        /** Ask until `want` is the answer, or no later one can be, and give the last answer. */
        const ask = async (want: (a: DryRun) => boolean): Promise<DryRun> => {
          const end = now() + SETTLE_MS;
          for (;;) {
            const object = { apiVersion: "v1", kind: "ConfigMap", metadata: { name: NAME, namespace } };
            const answer = await dryRun(kube, object, { ...opts, as: OPERATOR_USERNAME });
            if (want(answer) || (!answer.admitted && cannotImpersonate(answer.why)) || now() >= end) return answer;
            await sleep(opts.pollMs ?? POLL_MS);
          }
        };
        const denied = (a: DryRun) => !a.admitted && deniedByPolicy(a.why, OPERATOR_BOUNDARY);

        const outside = await ask(denied);
        if (outside.admitted) {
          return {
            cause: "broken",
            why:
              "the cluster admits a write of the operator's ServiceAccount in a namespace of no Instance (a server-side dry " +
              `run, which makes nothing): the admission policy ${OPERATOR_BOUNDARY} is not in force. ${APPLIES}`,
          };
        }
        if (cannotImpersonate(outside.why)) {
          return unread(
            `the user of this command cannot ask as the operator's ServiceAccount (${said(outside.why)}). Give it the verb ` +
              `impersonate on the serviceaccount ${OPERATOR_SERVICE_ACCOUNT} of ${OPERATOR_NAMESPACE}`,
          );
        }
        if (!denied(outside)) {
          return unread(
            "a write of the operator's ServiceAccount in a namespace of no Instance was refused, and not by the admission " +
              `policy ${OPERATOR_BOUNDARY}: ${said(outside.why)}`,
          );
        }
        await kube.label({ kind: "namespace", name: namespace, labels: { [LABEL_INSTANCE]: NO_INSTANCE }, ...ctx });
        const inside = await ask((a) => a.admitted);
        if (inside.admitted) return { level: "full" };
        const why = `the cluster refuses a write of the operator's ServiceAccount in the namespace of an Instance: ${said(inside.why)}`;
        return denied(inside) ? { cause: "broken", why } : unread(why);
      },
    );
  } catch (err) {
    return unread(`jr2 could not ask the cluster: ${firstLine(err)}`);
  }
}

/** Whether the bound was tried and did not hold. A Trial with no result counts: it is never a pass. */
export const boundFails = (v: Verdict): boolean => "cause" in v && v.cause !== "untried";

/** The line of the report for the operator's bound. */
export const operatorLine = (v: Verdict): { name: string; state: string; text?: string } =>
  "level" in v
    ? { name: "operator", state: "proven" }
    : { name: "operator", state: boundFails(v) ? "not proven" : "not tried", text: v.why };
