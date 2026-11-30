// The admission policy of Docker access (ADR-0085, ADR-0019): a privileged container of a Sandbox
// runs only on jr2's RuntimeClass. The Docker daemon of a Sandbox with Docker access is privileged in
// the guest of the Sandbox's VM, where the guest's kernel holds the node; on the node's kernel the
// same container is root on the node. The Orchestrator never composes such a pod in the node's-kernel
// case; this policy holds if a defect of jr2 ever does.
//
//   jr2-sandbox-privileged   a pod (CREATE) in a namespace with the label `jr2.dev/instance`, with the
//                            label of a Sandbox's pod, and with a privileged container (an init
//                            container too), must name the RuntimeClass `kata-jr2`.
//
// It judges a Sandbox's pods and not each pod of the namespace: the init container of the cache
// agent that makes the Repo cache's read-only view is privileged in the same namespace, and runs on
// the node's kernel. `jr2 up` applies it at each converge of an Instance whose Machines have a
// Workspace with Docker access, and checks it with two server-side dry runs, which make nothing.

import { DOCKERD_CONTAINER, LABEL_SANDBOX_NAME, SANDBOX_PRIVILEGED_POLICY } from "@jr2/orchestrator/internal";
import { KIT_VERSION, LABEL_INSTANCE, LABEL_VERSION, policyItemsToApply } from "./deploy.ts";
import { KATA_RUNTIME_CLASS } from "./kata-install.ts";
import type { KubeAdmin } from "./kube.ts";

/** The label of each Sandbox's pod: the Orchestrator writes it in the Sandbox's pod template, and agent-sandbox gives
 * it to the pod that it makes (ADR-0001). The Pod watch selects by it too. */
export const SANDBOX_POD_LABEL = LABEL_SANDBOX_NAME;
/** How long a new policy may take to be in force: the API server reads it from a watch. */
const SETTLE_MS = 30_000;
const POLL_MS = 1_000;

type Json = Record<string, unknown>;
type Ctx = { context?: string };

/** The CEL of the policy. `privileged`: a container or an init container of the pod is privileged. */
export const PRIVILEGED_GUARD = {
  privileged:
    "object.spec.containers.exists(c, c.?securityContext.?privileged.orValue(false)) || " +
    "object.spec.?initContainers.orValue([]).exists(c, c.?securityContext.?privileged.orValue(false))",
  kata: `object.spec.?runtimeClassName.orValue('') == '${KATA_RUNTIME_CLASS}'`,
} as const;

const labels = (): Record<string, string> => ({ "app.kubernetes.io/managed-by": "jr2", [LABEL_VERSION]: KIT_VERSION });

/** The policy and its binding, as one List. */
export function dockerGuardObjects(): Json & { items: Json[] } {
  const policy = {
    apiVersion: "admissionregistration.k8s.io/v1",
    kind: "ValidatingAdmissionPolicy",
    metadata: { name: SANDBOX_PRIVILEGED_POLICY, labels: labels() },
    spec: {
      failurePolicy: "Fail",
      matchConstraints: {
        // Only the namespace of an Instance: the label that `jr2 up` sets on it.
        namespaceSelector: { matchExpressions: [{ key: LABEL_INSTANCE, operator: "Exists" }] },
        resourceRules: [{ apiGroups: [""], apiVersions: ["v1"], operations: ["CREATE"], resources: ["pods"] }],
      },
      // Only a Sandbox's pod: the cache agent's privileged init container is in the same namespace.
      matchConditions: [
        { name: "sandbox-pod", expression: `'${SANDBOX_POD_LABEL}' in object.metadata.?labels.orValue({})` },
      ],
      variables: Object.entries(PRIVILEGED_GUARD).map(([name, expression]) => ({ name, expression })),
      validations: [
        {
          expression: "!variables.privileged || variables.kata",
          reason: "Forbidden",
          messageExpression:
            "'the pod ' + object.metadata.name + ' is a Sandbox pod with a privileged container, and it does not " +
            `name the RuntimeClass ${KATA_RUNTIME_CLASS}: a privileged container of a Sandbox runs only on a kernel of ` +
            "its own, where it is privileged in the guest of the VM of the Sandbox and not on the node (ADR-0085)'",
        },
      ],
    },
  };
  const binding = {
    apiVersion: "admissionregistration.k8s.io/v1",
    kind: "ValidatingAdmissionPolicyBinding",
    metadata: { name: SANDBOX_PRIVILEGED_POLICY, labels: labels() },
    spec: { policyName: SANDBOX_PRIVILEGED_POLICY, validationActions: ["Deny"] },
  };
  return { apiVersion: "v1", kind: "List", items: [policy, binding] };
}

/**
 * Why `jr2-sandbox-privileged` refuses a CREATE of this pod spec, or `undefined` when it admits it:
 * the CEL above, clause by clause, for the unit tests and for a reader. The namespace selector and
 * the match condition are given: the pod is a Sandbox's, in an Instance's namespace.
 */
export function dockerGuardRefusal(spec: {
  runtimeClassName?: string;
  containers: Array<{ securityContext?: { privileged?: boolean } }>;
  initContainers?: Array<{ securityContext?: { privileged?: boolean } }>;
}): string | undefined {
  const privileged = [...spec.containers, ...(spec.initContainers ?? [])].some((c) => c.securityContext?.privileged);
  if (!privileged || spec.runtimeClassName === KATA_RUNTIME_CLASS) return undefined;
  return `a Sandbox pod with a privileged container must name the RuntimeClass ${KATA_RUNTIME_CLASS}`;
}

type Labeled = { metadata: { name: string; labels?: Record<string, string> } };

/** The policy and the binding of the guard that the cluster has. A read that fails throws. */
async function readGuard(
  kube: Pick<KubeAdmin, "listJson">,
  ctx: Ctx,
): Promise<{ policies: Labeled[]; bindings: Labeled[] }> {
  const ours = (items: Labeled[]) => items.filter((o) => o.metadata.name === SANDBOX_PRIVILEGED_POLICY);
  return {
    policies: ours(await kube.listJson<Labeled>({ kind: "validatingadmissionpolicy", ...ctx })),
    bindings: ours(await kube.listJson<Labeled>({ kind: "validatingadmissionpolicybinding", ...ctx })),
  };
}

/** `present` when the cluster has the policy and its binding (of any Kit), `install` when not. */
export async function planDockerGuard(
  kube: Pick<KubeAdmin, "listJson">,
  ctx: Ctx = {},
): Promise<"install" | "present"> {
  const { policies, bindings } = await readGuard(kube, ctx);
  return policies.length === 1 && bindings.length === 1 ? "present" : "install";
}

/** The lines of the first-contact question for the policy, when the cluster does not have it. */
export function describeDockerGuard(): string[] {
  return [
    "Docker access (ADR-0085): jr2 applies these cluster-wide objects:",
    `  - the ValidatingAdmissionPolicy ${SANDBOX_PRIVILEGED_POLICY} and its binding: in the namespace of each jr2 ` +
      `Instance, they refuse a Sandbox's pod with a privileged container that does not name the RuntimeClass ` +
      `${KATA_RUNTIME_CLASS}, because such a container would be privileged on the node`,
    "  - a later converge of a newer Kit changes them with no question, and `jr2 down --all` removes them",
  ];
}

/**
 * Apply the policy and its binding, at each converge of an Instance with Docker access: each of the two that the
 * cluster does not have with a newer Kit's version, so an absent one is applied also when the other is a newer
 * Kit's. A policy that the cluster refuses stops the converge.
 */
export async function applyDockerGuard(
  kube: Pick<KubeAdmin, "listJson" | "apply">,
  opts: { context?: string; log: (line: string) => void },
): Promise<void> {
  const ctx = opts.context !== undefined ? { context: opts.context } : {};
  const have = await readGuard(kube, ctx);
  const list = dockerGuardObjects();
  const items = policyItemsToApply(list.items, have);
  if (items.length === 0) return;
  if (have.policies.length === 0 || have.bindings.length === 0) {
    opts.log(`docker: applying the admission policy ${SANDBOX_PRIVILEGED_POLICY} with its binding`);
  }
  try {
    await kube.apply({ manifest: JSON.stringify({ ...list, items }), ...ctx });
  } catch (err) {
    throw new Error(
      `docker: jr2 cannot apply its admission policy ${SANDBOX_PRIVILEGED_POLICY} with its binding ` +
        `(${firstLine(err)}). It keeps a privileged container of a Sandbox on the RuntimeClass ${KATA_RUNTIME_CLASS}, ` +
        "and no Sandbox with Docker access may exist without it (ADR-0085). Give the user of this context the right " +
        "to create and update ValidatingAdmissionPolicies and ValidatingAdmissionPolicyBindings (cluster-wide), or " +
        "ask the owner of the cluster to run `jr2 up` once; then run `jr2 up` again.",
    );
  }
}

/** The pod of a dry run: a Sandbox-like pod with one privileged container, in `namespace`. It has no controller
 * owner, so jr2-sandbox-created-once, which judges only a pod of an agent-sandbox Sandbox, does not judge it, and
 * jr2-repo-gate judges only a write through pods/status: the second dry run is refused by this policy or by none. */
export function dockerProbePod(namespace: string, opts: { runtimeClassName?: string; sandbox: boolean }): Json {
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: "jr2-docker-check",
      namespace,
      ...(opts.sandbox ? { labels: { [SANDBOX_POD_LABEL]: "jr2-docker-check" } } : {}),
    },
    spec: {
      automountServiceAccountToken: false,
      ...(opts.runtimeClassName ? { runtimeClassName: opts.runtimeClassName } : {}),
      containers: [
        {
          name: DOCKERD_CONTAINER,
          image: "registry.k8s.io/pause:3.10",
          resources: { requests: { cpu: "1m", memory: "1Mi" }, limits: { cpu: "1m", memory: "1Mi" } },
          securityContext: { privileged: true },
        },
      ],
    },
  };
}

/**
 * Check, with two server-side dry runs in the Instance's namespace that make nothing (ADR-0085):
 * first, a pod with a privileged container on jr2's RuntimeClass must be admitted, or the namespace
 * does not permit what a Sandbox with Docker access needs (Pod Security, or a policy of the cluster's
 * owner); then a Sandbox pod with a privileged container and no RuntimeClass must be denied by
 * `jr2-sandbox-privileged`, and the denial must name it. A new policy can take a moment to be in
 * force, so an admitted second dry run is tried again for up to `settleMs`.
 */
export async function checkDockerGuard(
  kube: Pick<KubeAdmin, "dryRunCreate">,
  opts: { namespace: string; context?: string; settleMs?: number; pollMs?: number; now?: () => number },
): Promise<void> {
  const ctx = opts.context !== undefined ? { context: opts.context } : {};
  const now = opts.now ?? Date.now;
  const said = async (object: Json): Promise<string> => {
    try {
      await kube.dryRunCreate({ manifest: JSON.stringify(object), ...ctx });
      return "admitted";
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  };
  const first = await said(dockerProbePod(opts.namespace, { runtimeClassName: KATA_RUNTIME_CLASS, sandbox: false }));
  if (first !== "admitted") {
    throw new Error(
      `docker: the namespace ${opts.namespace} refuses a pod with a privileged container on the RuntimeClass ` +
        `${KATA_RUNTIME_CLASS} (a server-side dry run, which makes nothing: ${firstLine(first).slice(0, 400)}), and the ` +
        "Docker daemon of a Sandbox with Docker access is such a container (ADR-0085). Pod Security permits it only " +
        `at the level \`privileged\`: \`kubectl label namespace ${opts.namespace} ` +
        "pod-security.kubernetes.io/enforce=privileged --overwrite`, or ask the owner of the cluster; then run " +
        "`jr2 up` again.",
    );
  }
  const started = now();
  for (;;) {
    const second = await said(dockerProbePod(opts.namespace, { sandbox: true }));
    if (
      second.includes(`ValidatingAdmissionPolicy '${SANDBOX_PRIVILEGED_POLICY}'`) &&
      second.includes("denied request")
    )
      return;
    if (second === "admitted" && now() - started < (opts.settleMs ?? SETTLE_MS)) {
      await new Promise((r) => setTimeout(r, opts.pollMs ?? POLL_MS));
      continue;
    }
    throw new Error(
      second === "admitted"
        ? `docker: the cluster admits a Sandbox pod with a privileged container and no RuntimeClass in the namespace ` +
            `${opts.namespace} (a server-side dry run, which makes nothing), so jr2's admission policy ` +
            `${SANDBOX_PRIVILEGED_POLICY} is not in force (ADR-0085). Look at \`kubectl get ` +
            `validatingadmissionpolicy,validatingadmissionpolicybinding ${SANDBOX_PRIVILEGED_POLICY}\`: the converge ` +
            "applied both. Then run `jr2 up` again."
        : `docker: jr2 cannot see its admission policy ${SANDBOX_PRIVILEGED_POLICY} in force: the server-side dry run ` +
            `of a Sandbox pod with a privileged container and no RuntimeClass was refused, but not by that policy ` +
            `(${firstLine(second).slice(0, 400)}) (ADR-0085). Fix what the message names, then run \`jr2 up\` again.`,
    );
  }
}

/** Delete the binding and the policy (`jr2 down --all`), and say so, as each other removal of `jr2 down --all`
 * does. A delete that fails warns. */
export async function removeDockerGuard(
  kube: Pick<KubeAdmin, "deleteObject">,
  opts: { context?: string; log: (line: string) => void },
): Promise<void> {
  const ctx = opts.context !== undefined ? { context: opts.context } : {};
  opts.log(`uninstalling the admission policy of Docker access ${SANDBOX_PRIVILEGED_POLICY} and its binding`);
  for (const kind of ["validatingadmissionpolicybinding", "validatingadmissionpolicy"]) {
    try {
      await kube.deleteObject({ kind, name: SANDBOX_PRIVILEGED_POLICY, ...ctx });
    } catch (err) {
      opts.log(
        `warning: jr2 could not delete the ${kind} ${SANDBOX_PRIVILEGED_POLICY} (${firstLine(err)}); delete it with kubectl`,
      );
    }
  }
}

const firstLine = (err: unknown): string => (err instanceof Error ? err.message : String(err)).split("\n")[0]!.trim();
