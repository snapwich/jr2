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
// binding, before its first write, and refuses to converge while one is absent or is not the one that this Kit applies.

import {
  KIT_VERSION,
  LABEL_INSTANCE,
  LABEL_VERSION,
  OPERATOR_NAMESPACE,
  compareVersions,
  policyItemsToApply,
} from "./deploy.ts";
import type { KubeAdmin } from "../kube.ts";

/** The name of the policy and of its binding. */
export const OPERATOR_BOUNDARY = "jr2-operator-boundary";
/** The operator's ServiceAccount, in {@link OPERATOR_NAMESPACE}, as the packaged manifest (manifests/operator.yaml)
 * names it. */
export const OPERATOR_SERVICE_ACCOUNT = "jr2-controller-manager";

/** The kinds that the operator's ClusterRole can write, by API group (packages/operator/config/rbac/role.yaml). Each is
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

// --- the comparison with the policy of this Kit --------------------------------------------------------------------
// Each field that decides what the policy and its binding deny, in one canonical form: the API server's defaults are
// filled in, and the order of a list that the API server reads as a set is sorted. So the stored form of the objects
// that `operatorBoundaryObjects` builds (with `matchPolicy`, `namespaceSelector: {}` and `objectSelector: {}` that the
// API server adds) is equal to the built form. The other fields (metadata, status, a message, a reason, an audit
// annotation) decide no denial, and are not compared.

const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const sorted = (v: unknown): string[] => list(v).map(String).sort();
const obj = (v: unknown): Json => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
/** A list of objects in one order, by the canonical JSON of each. */
const asSet = (items: unknown[]): unknown[] =>
  items
    .map((i) => [JSON.stringify(i), i] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, i]) => i);

const selector = (v: unknown) => {
  const s = obj(v);
  return {
    matchLabels: Object.fromEntries(Object.entries(obj(s.matchLabels)).sort(([a], [b]) => (a < b ? -1 : 1))),
    matchExpressions: asSet(
      list(s.matchExpressions).map((e) => ({
        key: obj(e).key,
        operator: obj(e).operator,
        values: sorted(obj(e).values),
      })),
    ),
  };
};
const rules = (v: unknown): unknown[] =>
  asSet(
    list(v).map((r) => {
      const o = obj(r);
      return {
        apiGroups: sorted(o.apiGroups),
        apiVersions: sorted(o.apiVersions),
        operations: sorted(o.operations),
        resources: sorted(o.resources),
        resourceNames: sorted(o.resourceNames),
        scope: o.scope ?? "*",
      };
    }),
  );
/** A policy's `matchConstraints` or a binding's `matchResources`: an absent one is the empty one. */
const matchResources = (v: unknown) => {
  const m = obj(v);
  return {
    matchPolicy: m.matchPolicy ?? "Equivalent",
    namespaceSelector: selector(m.namespaceSelector),
    objectSelector: selector(m.objectSelector),
    resourceRules: rules(m.resourceRules),
    excludeResourceRules: rules(m.excludeResourceRules),
  };
};
const named = (v: unknown): unknown[] =>
  asSet(list(v).map((c) => ({ name: obj(c).name, expression: obj(c).expression })));

/** The decisive fields of a policy's spec, by their path. */
const policyFields = (spec: Json): Record<string, unknown> => ({
  "spec.failurePolicy": spec.failurePolicy ?? "Fail",
  "spec.matchConstraints": matchResources(spec.matchConstraints),
  "spec.matchConditions": named(spec.matchConditions),
  "spec.validations": list(spec.validations)
    .map((v) => String(obj(v).expression))
    .sort(),
  "spec.variables": named(spec.variables),
  "spec.paramKind": spec.paramKind ?? null,
});
/** The decisive fields of a binding's spec, by their path. */
const bindingFields = (spec: Json): Record<string, unknown> => ({
  "spec.policyName": spec.policyName ?? null,
  "spec.validationActions": sorted(spec.validationActions),
  "spec.matchResources": matchResources(spec.matchResources),
  "spec.paramRef": spec.paramRef ?? null,
});

/** The paths of the decisive fields where `have` is not `want`, in a stable order. */
function differences(fields: (spec: Json) => Record<string, unknown>, have: Json, want: Json): string[] {
  const a = fields(have);
  const b = fields(want);
  return Object.keys(b).filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
}

/** The resources of this Kit's rules that the stored rules do not match, as `<group>/<resource>`, `""` for core. */
function unmatched(have: Json, want: Json): string[] {
  const of = (spec: Json) =>
    list(obj(spec.matchConstraints).resourceRules).flatMap((r) =>
      list(obj(r).apiGroups).flatMap((g) => list(obj(r).resources).map((res) => `${String(g)}/${String(res)}`)),
    );
  const stored = new Set(of(have));
  return of(want).filter((x) => !stored.has(x));
}

/**
 * The check of `jr2 up` with `operator.manage: false`, where the cluster's admin runs the operator: the policy and its
 * binding are on the cluster, and each field that decides what they deny is the one that this Kit applies
 * ({@link operatorBoundaryObjects}, as `jr2 cluster init` of this Kit applies it). So a policy that an older Kit
 * applied, which does not match a kind that this Kit's operator writes, does not pass. A policy or a binding of a
 * newer Kit (its label `jr2.dev/version`), which `jr2 cluster init` of this Kit does not downgrade, is held only to the
 * minimum that each Kit's policy has: it holds the requests of the operator's ServiceAccount, fails closed, and its
 * binding denies. Gives the refusal's reason, or undefined when both hold. A read that the cluster refuses throws, with
 * the right that the user of the context needs. jr2 up writes neither object in this mode.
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
  const gap =
    policy === undefined
      ? `the ValidatingAdmissionPolicy ${OPERATOR_BOUNDARY} is absent`
      : binding === undefined
        ? `the ValidatingAdmissionPolicyBinding ${OPERATOR_BOUNDARY} is absent`
        : (policyGap(policy) ?? bindingGap(binding));
  if (gap === undefined) return undefined;
  // `jr2 cluster init` does not downgrade an object of a newer Kit: the fix of one names that Kit.
  const fix = [policy, binding]
    .filter((o): o is Read => o !== undefined && isNewer(o))
    .map((o) => versionOf(o)!)
    .reduce((a, b) => (compareVersions(a, b) >= 0 ? a : b), KIT_VERSION);
  return (
    `${gap}. With operator.manage: false, the cluster's admin runs the operator, and jr2 up does not converge ` +
    "while that policy and its binding do not hold the writes of the operator's ServiceAccount " +
    `${OPERATOR_SERVICE_ACCOUNT} of ${OPERATOR_NAMESPACE} to the namespaces of the jr2 Instances as jr2 v${fix} ` +
    `applies them (ADR-0001). The cluster's admin runs \`jr2 cluster init\` of jr2 v${fix} on this context: it ` +
    "applies both. Then run jr2 up again."
  );
}

const versionOf = (o: Read): string | undefined => o.metadata.labels?.[LABEL_VERSION];
const isNewer = (o: Read): boolean => {
  const v = versionOf(o);
  return v !== undefined && compareVersions(v, KIT_VERSION) > 0;
};
const ofKit = (o: Read): string => (versionOf(o) !== undefined ? `jr2 v${versionOf(o)}` : "no jr2 version");

/** The reason that the stored policy does not hold, or undefined. */
function policyGap(policy: Read): string | undefined {
  const have = obj(policy.spec);
  const what = `the ValidatingAdmissionPolicy ${OPERATOR_BOUNDARY}`;
  if (isNewer(policy)) {
    const conditions = list(have.matchConditions).map((c) => obj(c).expression);
    if (!conditions.some((e) => typeof e === "string" && e.includes(`'${OPERATOR_USERNAME}'`))) {
      return `${what} of ${ofKit(policy)} does not name the operator's ServiceAccount ${OPERATOR_USERNAME}`;
    }
    if ((have.failurePolicy ?? "Fail") !== "Fail") return `${what} of ${ofKit(policy)} does not fail closed`;
    return undefined;
  }
  const want = obj(operatorBoundaryObjects().items[0]!.spec);
  const paths = differences(policyFields, have, want);
  if (paths.length === 0) return undefined;
  const missing = paths.includes("spec.matchConstraints") ? unmatched(have, want) : [];
  return (
    `${what} (of ${ofKit(policy)}) is not the one that jr2 v${KIT_VERSION} applies: its ${paths.join(", ")} ` +
    `${paths.length === 1 ? "is" : "are"} different` +
    (missing.length ? ` (it does not match ${missing.join(", ")})` : "")
  );
}

/** The reason that the stored binding does not hold, or undefined. */
function bindingGap(binding: Read): string | undefined {
  const have = obj(binding.spec);
  const what = `the ValidatingAdmissionPolicyBinding ${OPERATOR_BOUNDARY}`;
  if (isNewer(binding)) {
    return have.policyName !== OPERATOR_BOUNDARY || !list(have.validationActions).includes("Deny")
      ? `${what} of ${ofKit(binding)} does not bind the policy ${OPERATOR_BOUNDARY} with the action Deny`
      : undefined;
  }
  const paths = differences(bindingFields, have, obj(operatorBoundaryObjects().items[1]!.spec));
  if (paths.length === 0) return undefined;
  return (
    `${what} (of ${ofKit(binding)}) is not the one that jr2 v${KIT_VERSION} applies: its ${paths.join(", ")} ` +
    `${paths.length === 1 ? "is" : "are"} different`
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
