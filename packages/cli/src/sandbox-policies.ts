// jr2's admission policies beside the lifecycle controller (ADR-0019, ADR-0021, ADR-0051). `jr2 up` applies them with
// agent-sandbox, at each converge of an Instance whose Machines have a Workspace, each with a binding of the same name
// that binds it to the namespaces with the label `jr2.dev/instance`:
//
//   jr2-sandbox-created-once  refuses the CREATE of a pod whose controller owner is a Sandbox of agents.x-k8s.io and
//                             whose labels carry `jr2.dev/pod-created: "true"`. The Orchestrator puts that label on the
//                             Sandbox's pod template with the first pod's UID, and agent-sandbox gives each later pod
//                             the template's labels, so a second pod of a Sandbox, which would start with an empty
//                             /work, is refused (ADR-0021).
//   jr2-repo-gate             limits the cache agent's right on pods/status (ADR-0051): a write of its ServiceAccount
//                             through pods/status is refused unless the pod is a Sandbox pod and the write changes
//                             nothing of the pod but the condition `jr2.dev/repos`. The right covers the status and the
//                             metadata of each pod of the namespace, and the cache agent runs git on data from remotes.
//
// `jr2 up` proves jr2-repo-gate before the cache agent's Role gets the right in a converge (`checkRepoGate`): a
// server-side dry run, made as a ServiceAccount of jr2's that has the same right and no pod that runs, of a write that
// the policy must refuse, on a pod of the proof that a scheduling gate keeps from each node. The API server checks the
// right before it runs a policy, so a dry run with no right proves nothing.

import { LABEL_POD_CREATED, REPO_CACHE, REPO_GATE_CONDITION } from "@jr2/orchestrator/internal";
import { KIT_VERSION, LABEL_INSTANCE, LABEL_VERSION, policyItemsToApply } from "./deploy.ts";
import type { KubeAdmin } from "./kube.ts";

/** The policy (and its binding) that refuses a second pod for a Sandbox. */
export const CREATED_ONCE = "jr2-sandbox-created-once";
/** The policy (and its binding) that limits the cache agent's right on pods/status. */
export const REPO_GATE = "jr2-repo-gate";
export const SANDBOX_POLICY_NAMES = [CREATED_ONCE, REPO_GATE] as const;
/** The ServiceAccount of the proof, and the name of its pod: the same right on pods/status as the cache agent, and no
 * pod that runs. The policy judges it as it judges the cache agent. */
export const REPO_GATE_CHECK = "jr2-repo-gate-check";
/** The label that the proof's write would set on a pod that is not a Sandbox pod. */
const CHECK_LABEL = "jr2.dev/repo-gate-check";
/** How long a new policy may take to be in force: the API server reads it from a watch. */
const SETTLE_MS = 30_000;
const POLL_MS = 1_000;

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

/** The ServiceAccounts that jr2-repo-gate judges, by their name in any namespace: the cache agent's and the proof's. */
export const REPO_GATE_USERS = `^system:serviceaccount:[^:]+:(${REPO_CACHE}|${REPO_GATE_CHECK})$`;

/** The CEL of jr2-repo-gate (ADR-0051). Each clause compares the new pod with the pod as it was, with
 * `metadata.managedFields` left out (the API server writes the writer's entry there before admission), and with the
 * condition `jr2.dev/repos` left out of `status.conditions`. The other conditions keep their order. */
export const REPO_GATE_CEL = {
  sandbox: `oldObject.metadata.?ownerReferences.orValue([]).exists(${SANDBOX_OWNER(["agents.x-k8s.io"])})`,
  // Each top-level field but metadata and status, in each direction.
  pod:
    "[dyn(object), dyn(oldObject)].all(o, o.all(k, k == 'metadata' || k == 'status' || " +
    "(k in dyn(object) && k in dyn(oldObject) && dyn(object)[k] == dyn(oldObject)[k])))",
  metadata:
    "[dyn(object.metadata), dyn(oldObject.metadata)].all(m, m.all(k, k == 'managedFields' || " +
    "(k in dyn(object.metadata) && k in dyn(oldObject.metadata) && dyn(object.metadata)[k] == dyn(oldObject.metadata)[k])))",
  status:
    "[dyn(object.status), dyn(oldObject.status)].all(s, s.all(k, k == 'conditions' || " +
    "(k in dyn(object.status) && k in dyn(oldObject.status) && dyn(object.status)[k] == dyn(oldObject.status)[k])))",
  conditions:
    `object.status.?conditions.orValue([]).filter(c, c.type != '${REPO_GATE_CONDITION}') == ` +
    `oldObject.status.?conditions.orValue([]).filter(c, c.type != '${REPO_GATE_CONDITION}')`,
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

/** The two policies and their bindings, as one List. */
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
  const repoGate = {
    apiVersion: "admissionregistration.k8s.io/v1",
    kind: "ValidatingAdmissionPolicy",
    metadata: { name: REPO_GATE, labels: labels() },
    spec: {
      failurePolicy: "Fail",
      matchConstraints: {
        resourceRules: [{ apiGroups: [""], apiVersions: ["v1"], operations: ["UPDATE"], resources: ["pods/status"] }],
      },
      matchConditions: [
        { name: "the-cache-agent", expression: `request.userInfo.username.matches('${REPO_GATE_USERS}')` },
      ],
      variables: variables(REPO_GATE_CEL),
      validations: [
        {
          expression: "variables.sandbox",
          reason: "Forbidden",
          messageExpression:
            "'jr2: the cache agent may write the status of a Sandbox pod only, and the pod ' + object.metadata.name + " +
            "' is not one (ADR-0051)'",
        },
        {
          expression: "variables.pod && variables.metadata && variables.status && variables.conditions",
          reason: "Forbidden",
          messageExpression:
            "'jr2: the cache agent may change only the condition " +
            `${REPO_GATE_CONDITION} of the pod ' + object.metadata.name + ', and this write changes more (ADR-0051)'`,
        },
      ],
    },
  };
  return {
    apiVersion: "v1",
    kind: "List",
    items: [createdOnce, binding(CREATED_ONCE), repoGate, binding(REPO_GATE)],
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

/** `present` when the cluster has both policies and both bindings (of any Kit), `install` when not. */
export async function planSandboxPolicies(
  kube: Pick<KubeAdmin, "listJson">,
  ctx: Ctx = {},
): Promise<"install" | "present"> {
  const { policies, bindings } = await readPolicies(kube, ctx);
  return policies.length === SANDBOX_POLICY_NAMES.length && bindings.length === SANDBOX_POLICY_NAMES.length
    ? "present"
    : "install";
}

/** What the policies refuse, as the first-contact list says it. */
export function describeSandboxPolicies(): string {
  return (
    `the ValidatingAdmissionPolicies ${CREATED_ONCE} and ${REPO_GATE}, each with a ValidatingAdmissionPolicyBinding ` +
    "of the same name for the namespaces of jr2's Instances: cluster-wide objects. The first refuses a second pod for " +
    `an agent-sandbox Sandbox, which would start with an empty /work. The second refuses each write of the cache ` +
    `agent through pods/status that changes more than the condition ${REPO_GATE_CONDITION} of a Sandbox pod.`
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
        `bindings (${firstLine(err)}). They refuse a second pod for a Sandbox (ADR-0021) and limit the cache agent's ` +
        "right on pods/status (ADR-0051). Give the user of this context the right to create and update " +
        "ValidatingAdmissionPolicies and ValidatingAdmissionPolicyBindings (cluster-wide), or ask the owner of the " +
        "cluster to run `jr2 up` once; then run `jr2 up` again.",
    );
  }
}

/** The ServiceAccount of the proof, with a Role of `get` and `patch` on pods/status and its binding, and the pod
 * that the proof writes to, in the Instance's namespace. `kubectl patch` reads the pod before it writes, so the Role
 * has `get` too. The pod is not a Sandbox pod, and its scheduling gate keeps it from each node, so it never runs and
 * the proof needs no Sandbox node (ADR-0052) and no other pod of the Instance. */
export function repoGateCheckObjects(namespace: string): Json {
  const meta = { name: REPO_GATE_CHECK, namespace, labels: labels() };
  return {
    apiVersion: "v1",
    kind: "List",
    items: [
      { apiVersion: "v1", kind: "ServiceAccount", metadata: meta, automountServiceAccountToken: false },
      {
        apiVersion: "rbac.authorization.k8s.io/v1",
        kind: "Role",
        metadata: meta,
        rules: [{ apiGroups: [""], resources: ["pods/status"], verbs: ["get", "patch"] }],
      },
      {
        apiVersion: "rbac.authorization.k8s.io/v1",
        kind: "RoleBinding",
        metadata: meta,
        roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "Role", name: REPO_GATE_CHECK },
        subjects: [{ kind: "ServiceAccount", name: REPO_GATE_CHECK, namespace }],
      },
      {
        apiVersion: "v1",
        kind: "Pod",
        metadata: meta,
        spec: {
          serviceAccountName: REPO_GATE_CHECK,
          automountServiceAccountToken: false,
          schedulingGates: [{ name: CHECK_LABEL }],
          // What each Pod Security level admits: the pod never runs, but admission judges its spec.
          securityContext: { runAsNonRoot: true, runAsUser: 65532, seccompProfile: { type: "RuntimeDefault" } },
          containers: [
            {
              name: "check",
              image: "registry.k8s.io/pause:3.10",
              resources: { requests: { cpu: "1m", memory: "1Mi" }, limits: { cpu: "1m", memory: "1Mi" } },
              securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
            },
          ],
        },
      },
    ],
  };
}

/** The user of the proof's dry run. */
export const repoGateCheckUser = (namespace: string): string => `system:serviceaccount:${namespace}:${REPO_GATE_CHECK}`;

/**
 * Prove that jr2-repo-gate is in force in the Instance's namespace, before the cache agent's Role gets its right on
 * pods/status in this converge (ADR-0019, ADR-0051): the ServiceAccount of the proof, with the same right and no pod
 * that runs, makes a server-side dry run, which makes nothing, of a write through pods/status that sets a label on the
 * proof's own pod, which is not a Sandbox pod and never runs. jr2-repo-gate must deny it and be named. A new policy can
 * take a moment to be in force, so an admitted dry run is tried again for up to `settleMs`. The proof's objects go
 * after it, in each case. Then an admitted dry run, or a denial by something else, removes the cache agent's Role, so
 * that no pod of this Instance keeps the right with no limit, and refuses the converge.
 */
export async function checkRepoGate(
  kube: Pick<KubeAdmin, "apply" | "deleteManifest" | "deleteObject" | "dryRunPatchStatus">,
  opts: { namespace: string; context?: string; settleMs?: number; pollMs?: number; now?: () => number },
): Promise<void> {
  const ctx = opts.context !== undefined ? { context: opts.context } : {};
  const now = opts.now ?? Date.now;
  const objects = JSON.stringify(repoGateCheckObjects(opts.namespace));
  await kube.apply({ manifest: objects, ...ctx });
  let said: string;
  try {
    const started = now();
    for (;;) {
      try {
        await kube.dryRunPatchStatus({
          namespace: opts.namespace,
          name: REPO_GATE_CHECK,
          patch: JSON.stringify({ metadata: { labels: { [CHECK_LABEL]: "true" } } }),
          as: repoGateCheckUser(opts.namespace),
          ...ctx,
        });
        said = "admitted";
      } catch (err) {
        said = err instanceof Error ? err.message : String(err);
      }
      if (said.includes(`ValidatingAdmissionPolicy '${REPO_GATE}'`) && said.includes("denied request")) return;
      // A new Role or binding can also take a moment: RBAC reads them from a watch.
      const settling = said === "admitted" || said.includes("forbidden: User");
      if (settling && now() - started < (opts.settleMs ?? SETTLE_MS)) {
        await new Promise((r) => setTimeout(r, opts.pollMs ?? POLL_MS));
        continue;
      }
      break;
    }
  } finally {
    await kube.deleteManifest({ manifest: objects, ...ctx }).catch(() => {});
  }
  await kube.deleteObject({ kind: "role", name: REPO_CACHE, namespace: opts.namespace, ...ctx });
  const what = `a write through pods/status, as ${repoGateCheckUser(opts.namespace)}, that sets a label on the pod ${REPO_GATE_CHECK}`;
  throw new Error(
    said === "admitted"
      ? `agent-sandbox: the cluster admits ${what} (a server-side dry run, which makes nothing), so jr2's admission ` +
          `policy ${REPO_GATE} is not in force, and the cache agent's right on pods/status would have no limit ` +
          `(ADR-0051). jr2 removed the cache agent's Role ${REPO_CACHE}. Look at \`kubectl get ` +
          `validatingadmissionpolicy,validatingadmissionpolicybinding ${REPO_GATE}\`: the converge applied both. ` +
          "Then run `jr2 up` again."
      : `agent-sandbox: jr2 cannot see its admission policy ${REPO_GATE} in force: the server-side dry run of ${what} ` +
          `was refused, but not by that policy (${firstLine(said).slice(0, 400)}) (ADR-0051). jr2 removed the cache ` +
          `agent's Role ${REPO_CACHE}. The user of this context needs the right to impersonate ServiceAccounts of ` +
          "the Instance's namespace. Fix what the message names, then run `jr2 up` again.",
  );
}

/** Delete the bindings and the policies (`jr2 down --all`), also beside an agent-sandbox of another owner. A delete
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
