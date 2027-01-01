// jr2's admission policy beside the lifecycle controller (ADR-0019, ADR-0021). `jr2 up` applies it with agent-sandbox,
// at each converge of an Instance whose Machines have a Workspace, with a binding of the same name that binds it to the
// namespaces with the label `jr2.dev/instance`:
//
//   jr2-sandbox-created-once  refuses the CREATE of a pod whose controller owner is a Sandbox of agents.x-k8s.io and
//                             whose labels carry `jr2.dev/pod-created: "true"`. The operator puts that label on the
//                             Sandbox's pod template with the first pod's UID, and agent-sandbox gives each later pod
//                             the template's labels, so a second pod of a Sandbox, which would start with an empty
//                             /work, is refused (ADR-0021).

import { LABEL_POD_CREATED } from "@jr2/orchestrator/internal";
import { KIT_VERSION, LABEL_INSTANCE, LABEL_VERSION, policyItemsToApply } from "./deploy.ts";
import type { KubeAdmin } from "../kube.ts";

/** The policy (and its binding) that refuses a second pod for a Sandbox. */
export const CREATED_ONCE = "jr2-sandbox-created-once";
export const SANDBOX_POLICY_NAMES = [CREATED_ONCE] as const;

type Json = Record<string, unknown>;
type Ctx = { context?: string };

/** The pods' controller owner, as both policies read it: a Sandbox of agent-sandbox. */
const SANDBOX_OWNER = (groups: readonly string[]): string =>
  "r, r.?controller.orValue(false) && r.kind == 'Sandbox' && " +
  `(${groups.map((g) => `r.apiVersion.startsWith('${g}/')`).join(" || ")})`;

/** The CEL of jr2-sandbox-created-once (ADR-0021). */
export const CREATED_ONCE_CEL = {
  owner: `object.metadata.?ownerReferences.orValue([]).filter(${SANDBOX_OWNER(["agents.x-k8s.io"])})`,
  created:
    `object.metadata.?labels.orValue({}).exists(k, k == '${LABEL_POD_CREATED}') && ` +
    `object.metadata.labels['${LABEL_POD_CREATED}'] == 'true'`,
} as const;

const labels = (): Record<string, string> => ({
  "app.kubernetes.io/managed-by": "jr2",
  [LABEL_VERSION]: KIT_VERSION,
});

const variables = (vars: Record<string, string>): Json[] =>
  Object.entries(vars).map(([name, expression]) => ({ name, expression }));

/** A binding to the namespaces of the Instances. */
const binding = (name: string): Json => ({
  apiVersion: "admissionregistration.k8s.io/v1",
  kind: "ValidatingAdmissionPolicyBinding",
  metadata: { name, labels: labels() },
  spec: {
    policyName: name,
    validationActions: ["Deny"],
    matchResources: { namespaceSelector: { matchExpressions: [{ key: LABEL_INSTANCE, operator: "Exists" }] } },
  },
});

/** The policy and its binding, as one List. */
export function sandboxPolicyObjects(): Json & { items: Json[] } {
  const createdOnce = {
    apiVersion: "admissionregistration.k8s.io/v1",
    kind: "ValidatingAdmissionPolicy",
    metadata: { name: CREATED_ONCE, labels: labels() },
    spec: {
      failurePolicy: "Fail",
      matchConstraints: {
        resourceRules: [{ apiGroups: [""], apiVersions: ["v1"], operations: ["CREATE"], resources: ["pods"] }],
      },
      variables: variables(CREATED_ONCE_CEL),
      validations: [
        {
          expression: "variables.owner.size() == 0 || !variables.created",
          reason: "Forbidden",
          messageExpression:
            "'jr2: Sandbox ' + variables.owner[0].name + ' already had its one pod, and a second pod would start " +
            "with an empty /work, so it is Lost (ADR-0021)'",
        },
      ],
    },
  };
  return {
    apiVersion: "v1",
    kind: "List",
    items: [createdOnce, binding(CREATED_ONCE)],
  };
}

type Labeled = { metadata: { name: string; labels?: Record<string, string> } };

/** The policies and the bindings of these names that the cluster has. A read that fails throws. */
async function readPolicies(
  kube: Pick<KubeAdmin, "listJson">,
  ctx: Ctx,
): Promise<{ policies: Labeled[]; bindings: Labeled[] }> {
  const ours = (items: Labeled[]) =>
    items.filter((o) => (SANDBOX_POLICY_NAMES as readonly string[]).includes(o.metadata.name));
  return {
    policies: ours(await kube.listJson<Labeled>({ kind: "validatingadmissionpolicy", ...ctx })),
    bindings: ours(await kube.listJson<Labeled>({ kind: "validatingadmissionpolicybinding", ...ctx })),
  };
}

/** `present` when the cluster has the policy and its binding (of any Kit), `install` when not. */
export async function planSandboxPolicies(
  kube: Pick<KubeAdmin, "listJson">,
  ctx: Ctx = {},
): Promise<"install" | "present"> {
  const { policies, bindings } = await readPolicies(kube, ctx);
  return policies.length === SANDBOX_POLICY_NAMES.length && bindings.length === SANDBOX_POLICY_NAMES.length
    ? "present"
    : "install";
}

/** What the policy refuses, as the first-contact list says it. */
export function describeSandboxPolicies(): string {
  return (
    `the ValidatingAdmissionPolicy ${CREATED_ONCE}, with a ValidatingAdmissionPolicyBinding of the same name for the ` +
    "namespaces of jr2's Instances: cluster-wide objects. It refuses a second pod for an agent-sandbox Sandbox, which " +
    "would start with an empty /work."
  );
}

/**
 * Apply the policies and their bindings, at each converge of an Instance with a Workspace: each object that the
 * cluster does not have with a newer Kit's version. An apply that changes nothing changes nothing, a newer Kit changes
 * them with no question, and an absent object is applied also when a sibling is a newer Kit's. A policy that the
 * cluster refuses stops the converge.
 */
export async function applySandboxPolicies(
  kube: Pick<KubeAdmin, "listJson" | "apply">,
  opts: { context?: string; log: (line: string) => void },
): Promise<void> {
  const ctx = opts.context !== undefined ? { context: opts.context } : {};
  const have = await readPolicies(kube, ctx);
  const list = sandboxPolicyObjects();
  const items = policyItemsToApply(list.items, have);
  if (items.length === 0) return;
  if (have.policies.length < SANDBOX_POLICY_NAMES.length || have.bindings.length < SANDBOX_POLICY_NAMES.length) {
    opts.log(
      `agent-sandbox: applying the admission policies ${SANDBOX_POLICY_NAMES.join(" and ")}, each with its binding`,
    );
  }
  try {
    await kube.apply({ manifest: JSON.stringify({ ...list, items }), ...ctx });
  } catch (err) {
    throw new Error(
      `agent-sandbox: jr2 cannot apply its admission policies ${SANDBOX_POLICY_NAMES.join(" and ")} with their ` +
        `bindings (${firstLine(err)}). They refuse a second pod for a Sandbox (ADR-0021). ` +
        "Give the user of this context the right to create and update " +
        "ValidatingAdmissionPolicies and ValidatingAdmissionPolicyBindings (cluster-wide), or ask the owner of the " +
        "cluster to run `jr2 up` once; then run `jr2 up` again.",
    );
  }
}

/** Delete the bindings and the policies (`jr2 cluster remove`), also beside an agent-sandbox of another owner. A delete
 * that fails warns. */
export async function removeSandboxPolicies(
  kube: Pick<KubeAdmin, "deleteObject">,
  opts: { context?: string; log: (line: string) => void },
): Promise<void> {
  const ctx = opts.context !== undefined ? { context: opts.context } : {};
  opts.log(`uninstalling the admission policies ${SANDBOX_POLICY_NAMES.join(" and ")} and their bindings`);
  for (const kind of ["validatingadmissionpolicybinding", "validatingadmissionpolicy"]) {
    for (const name of SANDBOX_POLICY_NAMES) {
      try {
        await kube.deleteObject({ kind, name, ...ctx });
      } catch (err) {
        opts.log(`warning: jr2 could not delete the ${kind} ${name} (${firstLine(err)}); delete it with kubectl`);
      }
    }
  }
}

const firstLine = (err: unknown): string => (err instanceof Error ? err.message : String(err)).split("\n")[0]!.trim();
