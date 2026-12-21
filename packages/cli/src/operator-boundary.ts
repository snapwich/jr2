// The admission policy that bounds the operator's writes (ADR-0001). The operator's ClusterRole lets it write pods,
// Services, ConfigMaps, NetworkPolicies, agent-sandbox's Sandboxes and jr2's own kinds in every namespace, because
// RBAC cannot name the namespaces of the Instances, which come and go. This policy holds those writes to the
// namespaces of the Instances:
//
//   jr2-operator-boundary   a CREATE, UPDATE or DELETE by the operator's ServiceAccount of a namespaced object of a kind
//                           that its ClusterRole can write (or of a subresource of one) is refused, unless its
//                           namespace has the label `jr2.dev/instance` with a value that is not empty.
//
// A cluster-scoped request is not matched. The operator's leader election (Leases and Events in its own namespace,
// which its Role there grants) is not matched either, so a policy that fails to load (`failurePolicy: Fail` refuses
// each matched write) cannot stop the election. agent-sandbox's controller, which makes the pod of each Sandbox, is
// not bounded here: a Sandbox of another owner can be on the cluster. `jr2 up` applies the policy with the operator,
// and `jr2 down --all` removes it with the operator. `jr2 cluster init` applies it too, because with
// `operator.manage: false` the cluster's admin runs the operator, and `jr2 up` then only reads the policy and its
// binding, and refuses to converge while one is absent or does not hold the operator's ServiceAccount.

import { KIT_VERSION, LABEL_INSTANCE, LABEL_VERSION, OPERATOR_NAMESPACE, policyItemsToApply } from "./deploy.ts";
import type { KubeAdmin } from "./kube.ts";

/** The name of the policy and of its binding. */
export const OPERATOR_BOUNDARY = "jr2-operator-boundary";
/** The operator's ServiceAccount, in {@link OPERATOR_NAMESPACE}, as the packaged manifest (manifests/operator.yaml)
 * names it. */
export const OPERATOR_SERVICE_ACCOUNT = "jr2-controller-manager";

/** The kinds that the operator's ClusterRole can write, by API group (operator/config/rbac/role.yaml). Each is
 * namespaced. */
const WRITTEN: ReadonlyArray<[group: string, resources: readonly string[]]> = [
  ["", ["pods", "services", "configmaps"]],
  ["networking.k8s.io", ["networkpolicies"]],
  ["agents.x-k8s.io", ["sandboxes"]],
  ["jr2.dev", ["workspaces", "commands"]],
];

type Json = Record<string, unknown>;
type Ctx = { context?: string };

const labels = (): Record<string, string> => ({ "app.kubernetes.io/managed-by": "jr2", [LABEL_VERSION]: KIT_VERSION });

/** The policy and its binding, as one List. */
export function operatorBoundaryObjects(): Json & { items: Json[] } {
  const policy = {
    apiVersion: "admissionregistration.k8s.io/v1",
    kind: "ValidatingAdmissionPolicy",
    metadata: { name: OPERATOR_BOUNDARY, labels: labels() },
    spec: {
      failurePolicy: "Fail",
      matchConstraints: {
        // Each namespaced object of a kind that the operator writes, and each subresource of it (status, finalizers).
        resourceRules: WRITTEN.map(([group, resources]) => ({
          apiGroups: [group],
          apiVersions: ["*"],
          operations: ["CREATE", "UPDATE", "DELETE"],
          resources: resources.flatMap((r) => [r, `${r}/*`]),
          scope: "Namespaced",
        })),
      },
      // Only the operator's own requests.
      matchConditions: [
        {
          name: "operator",
          expression:
            `request.userInfo.username == 'system:serviceaccount:${OPERATOR_NAMESPACE}:` +
            `${OPERATOR_SERVICE_ACCOUNT}'`,
        },
      ],
      validations: [
        {
          // The label with a value: a label with an empty value names no Instance.
          expression: `namespaceObject.metadata.?labels[?'${LABEL_INSTANCE}'].orValue('') != ''`,
          reason: "Forbidden",
          messageExpression:
            `'jr2: the operator writes only in the namespace of a jr2 Instance (the label ${LABEL_INSTANCE} with a ` +
            "value), and ' + request.namespace + ' has no such label (ADR-0001)'",
        },
      ],
    },
  };
  const binding = {
    apiVersion: "admissionregistration.k8s.io/v1",
    kind: "ValidatingAdmissionPolicyBinding",
    metadata: { name: OPERATOR_BOUNDARY, labels: labels() },
    spec: { policyName: OPERATOR_BOUNDARY, validationActions: ["Deny"] },
  };
  return { apiVersion: "v1", kind: "List", items: [policy, binding] };
}

type Labeled = { metadata: { name: string; labels?: Record<string, string> } };

/**
 * Apply the policy and its binding, with the operator: each of the two that the cluster does not have with a newer
 * Kit's version. A policy that the cluster refuses stops the converge before the operator is applied.
 */
export async function applyOperatorBoundary(
  kube: Pick<KubeAdmin, "listJson" | "apply">,
  opts: Ctx & { log: (line: string) => void },
): Promise<void> {
  const ctx = opts.context !== undefined ? { context: opts.context } : {};
  const ours = (items: Labeled[]) => items.filter((o) => o.metadata.name === OPERATOR_BOUNDARY);
  const have = {
    policies: ours(await kube.listJson<Labeled>({ kind: "validatingadmissionpolicy", ...ctx })),
    bindings: ours(await kube.listJson<Labeled>({ kind: "validatingadmissionpolicybinding", ...ctx })),
  };
  const list = operatorBoundaryObjects();
  const items = policyItemsToApply(list.items, have);
  if (items.length === 0) return;
  if (have.policies.length === 0 || have.bindings.length === 0) {
    opts.log(`operator: applying the admission policy ${OPERATOR_BOUNDARY} with its binding`);
  }
  try {
    await kube.apply({ manifest: JSON.stringify({ ...list, items }), ...ctx });
  } catch (err) {
    throw new Error(
      `operator: jr2 cannot apply its admission policy ${OPERATOR_BOUNDARY} with its binding (${firstLine(err)}). ` +
        "It holds the operator's writes to the namespaces of the jr2 Instances, and jr2 does not run the operator " +
        "without it (ADR-0001). Give the user of this context the right to create and update " +
        "ValidatingAdmissionPolicies and ValidatingAdmissionPolicyBindings (cluster-wide), or ask the owner of the " +
        "cluster to run `jr2 up` once; then run `jr2 up` again.",
    );
  }
}

/** The username of the operator's ServiceAccount, as the API server gives it to an admission policy. */
const OPERATOR_USERNAME = `system:serviceaccount:${OPERATOR_NAMESPACE}:${OPERATOR_SERVICE_ACCOUNT}`;

type Read = Labeled & { spec?: Json };

/**
 * The check of `jr2 up` with `operator.manage: false`, where the cluster's admin runs the operator: the policy and its
 * binding are on the cluster, the policy holds the requests of the operator's ServiceAccount, and the binding denies.
 * Gives the refusal's reason, or undefined when both hold. A read that the cluster refuses throws, with the right
 * that the user of the context needs. jr2 up writes neither object in this mode.
 */
export async function readOperatorBoundary(kube: Pick<KubeAdmin, "listJson">, opts: Ctx): Promise<string | undefined> {
  const ctx = opts.context !== undefined ? { context: opts.context } : {};
  const read = async (kind: string): Promise<Read | undefined> => {
    try {
      return (await kube.listJson<Read>({ kind, ...ctx })).find((o) => o.metadata.name === OPERATOR_BOUNDARY);
    } catch (err) {
      throw new Error(
        `jr2 cannot read the ${kind} ${OPERATOR_BOUNDARY} (${firstLine(err)}). With operator.manage: false, jr2 up ` +
          `reads the admission policy that holds the operator's writes, and its binding, before it converges ` +
          "(ADR-0001). The cluster's admin gives the user of this context `list` on validatingadmissionpolicies and " +
          "validatingadmissionpolicybindings (cluster-wide).",
      );
    }
  };
  const policy = await read("validatingadmissionpolicy");
  const binding = await read("validatingadmissionpolicybinding");
  const conditions = (policy?.spec?.matchConditions ?? []) as Array<{ expression?: unknown }>;
  const actions = (binding?.spec?.validationActions ?? []) as unknown[];
  const gap =
    policy === undefined
      ? `the ValidatingAdmissionPolicy ${OPERATOR_BOUNDARY} is absent`
      : !conditions.some((c) => typeof c.expression === "string" && c.expression.includes(`'${OPERATOR_USERNAME}'`))
        ? `the ValidatingAdmissionPolicy ${OPERATOR_BOUNDARY} does not name the operator's ServiceAccount ` +
          OPERATOR_USERNAME
        : binding === undefined
          ? `the ValidatingAdmissionPolicyBinding ${OPERATOR_BOUNDARY} is absent`
          : binding.spec?.policyName !== OPERATOR_BOUNDARY || !actions.includes("Deny")
            ? `the ValidatingAdmissionPolicyBinding ${OPERATOR_BOUNDARY} does not bind the policy ` +
              `${OPERATOR_BOUNDARY} with the action Deny`
            : undefined;
  if (gap === undefined) return undefined;
  return (
    `${gap}. With operator.manage: false, the cluster's admin runs the operator, and jr2 up does not converge ` +
    "while that policy and its binding do not hold the writes of the operator's ServiceAccount " +
    `${OPERATOR_SERVICE_ACCOUNT} of ${OPERATOR_NAMESPACE} to the namespaces of the jr2 Instances (ADR-0001). Run ` +
    "`jr2 cluster init` on this context: it applies both. Then run jr2 up again."
  );
}

/** Delete the binding and the policy (`jr2 down --all`), and say so. A delete that fails warns. */
export async function removeOperatorBoundary(
  kube: Pick<KubeAdmin, "deleteObject">,
  opts: Ctx & { log: (line: string) => void },
): Promise<void> {
  const ctx = opts.context !== undefined ? { context: opts.context } : {};
  opts.log(`uninstalling the admission policy of the operator ${OPERATOR_BOUNDARY} and its binding`);
  for (const kind of ["validatingadmissionpolicybinding", "validatingadmissionpolicy"]) {
    try {
      await kube.deleteObject({ kind, name: OPERATOR_BOUNDARY, ...ctx });
    } catch (err) {
      opts.log(
        `warning: jr2 could not delete the ${kind} ${OPERATOR_BOUNDARY} (${firstLine(err)}); delete it with kubectl`,
      );
    }
  }
}

const firstLine = (err: unknown): string => (err instanceof Error ? err.message : String(err)).split("\n")[0]!.trim();
