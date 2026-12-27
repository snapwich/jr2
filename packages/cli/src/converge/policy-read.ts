// A read of one of jr2's admission policies with its binding, in place of an apply: with `operator.manage: false`, the
// cluster's admin applies them (`jr2 cluster init`), and `jr2 up` refuses while they are not on the cluster as this Kit
// applies them (ADR-0001, ADR-0085, ADR-0019). operator-boundary.ts and docker-guard.ts hold the policies.

import { KIT_VERSION, LABEL_VERSION, compareVersions } from "./deploy.ts";
import type { KubeAdmin } from "../kube.ts";

type Json = Record<string, unknown>;
type Read = { metadata: { name: string; labels?: Record<string, string> }; spec?: Json };

// --- the comparison with the policy of this Kit --------------------------------------------------------------------
// Each field that decides what the policy and its binding deny, in one canonical form: the API server's defaults are
// filled in, and the order of a list that the API server reads as a set is sorted. So the stored form of the objects
// that a Kit builds (with `matchPolicy`, `namespaceSelector: {}` and `objectSelector: {}` that the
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
 * Read a policy and its binding, and compare them with the ones of `list`, which this Kit applies: each field that decides
 * what they deny must be the same. A policy or a binding of a newer Kit (its label `jr2.dev/version`), which
 * `jr2 cluster init` of this Kit does not downgrade, is held only to the minimum that each Kit's policy has: it fails
 * closed, `newerFault` finds nothing in it, and its binding denies. Undefined when both hold; else what does not, and the
 * version of the Kit whose `jr2 cluster init` applies them. A read that the cluster refuses throws, with the right that the
 * user needs; `holds` says there what jr2 reads and when.
 */
export async function readPolicyAsApplied(
  kube: Pick<KubeAdmin, "listJson">,
  opts: {
    context?: string;
    list: { items: Json[] };
    holds: string;
    newerFault?: (spec: Json) => string | undefined;
  },
): Promise<{ gap: string; kit: string } | undefined> {
  const [wantPolicy, wantBinding] = opts.list.items as [Read, Read];
  const { name } = wantPolicy.metadata;
  const read = async (kind: string): Promise<Read | undefined> => {
    try {
      return (
        await kube.listJson<Read>({ kind, ...(opts.context !== undefined ? { context: opts.context } : {}) })
      ).find((o) => o.metadata.name === name);
    } catch (err) {
      const why = (err instanceof Error ? err.message : String(err)).split("\n")[0]!.trim();
      throw new Error(
        `jr2 cannot read the ${kind} ${name} (${why}). With operator.manage: false, jr2 up reads ${opts.holds}. The ` +
          "cluster's admin gives the user of this context `list` on validatingadmissionpolicies and " +
          "validatingadmissionpolicybindings (cluster-wide).",
      );
    }
  };
  const policy = await read("validatingadmissionpolicy");
  const binding = await read("validatingadmissionpolicybinding");
  const gap =
    policy === undefined
      ? `the ValidatingAdmissionPolicy ${name} is absent`
      : binding === undefined
        ? `the ValidatingAdmissionPolicyBinding ${name} is absent`
        : (policyGap(policy, wantPolicy, opts.newerFault) ?? bindingGap(binding, wantBinding));
  if (gap === undefined) return undefined;
  // `jr2 cluster init` does not downgrade an object of a newer Kit: the fix of one names that Kit.
  const kit = [policy, binding]
    .filter((o): o is Read => o !== undefined && isNewer(o))
    .map((o) => versionOf(o)!)
    .reduce((a, b) => (compareVersions(a, b) >= 0 ? a : b), KIT_VERSION);
  return { gap, kit };
}

const versionOf = (o: Read): string | undefined => o.metadata.labels?.[LABEL_VERSION];
const isNewer = (o: Read): boolean => {
  const v = versionOf(o);
  return v !== undefined && compareVersions(v, KIT_VERSION) > 0;
};
const ofKit = (o: Read): string => (versionOf(o) !== undefined ? `jr2 v${versionOf(o)}` : "no jr2 version");

/** The reason that the stored policy does not hold, or undefined. */
function policyGap(
  policy: Read,
  want: Read,
  newerFault: (spec: Json) => string | undefined = () => undefined,
): string | undefined {
  const have = obj(policy.spec);
  const what = `the ValidatingAdmissionPolicy ${policy.metadata.name}`;
  if (isNewer(policy)) {
    const fault = newerFault(have) ?? ((have.failurePolicy ?? "Fail") !== "Fail" ? "does not fail closed" : undefined);
    return fault === undefined ? undefined : `${what} of ${ofKit(policy)} ${fault}`;
  }
  const paths = differences(policyFields, have, obj(want.spec));
  if (paths.length === 0) return undefined;
  const missing = paths.includes("spec.matchConstraints") ? unmatched(have, obj(want.spec)) : [];
  return (
    `${what} (of ${ofKit(policy)}) is not the one that jr2 v${KIT_VERSION} applies: its ${paths.join(", ")} ` +
    `${paths.length === 1 ? "is" : "are"} different` +
    (missing.length ? ` (it does not match ${missing.join(", ")})` : "")
  );
}

/** The reason that the stored binding does not hold, or undefined. */
function bindingGap(binding: Read, want: Read): string | undefined {
  const have = obj(binding.spec);
  const { name } = binding.metadata;
  const what = `the ValidatingAdmissionPolicyBinding ${name}`;
  if (isNewer(binding)) {
    return have.policyName !== name || !list(have.validationActions).includes("Deny")
      ? `${what} of ${ofKit(binding)} does not bind the policy ${name} with the action Deny`
      : undefined;
  }
  const paths = differences(bindingFields, have, obj(want.spec));
  if (paths.length === 0) return undefined;
  return (
    `${what} (of ${ofKit(binding)}) is not the one that jr2 v${KIT_VERSION} applies: its ${paths.join(", ")} ` +
    `${paths.length === 1 ? "is" : "are"} different`
  );
}
