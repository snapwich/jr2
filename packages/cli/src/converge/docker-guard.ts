// The admission policy of Docker access (ADR-0085, ADR-0019). Pod Security permits a privileged container only at
// the level `privileged`, and it cannot judge one container; so on the namespace of an Instance with Docker access
// `jr2 up` sets `privileged`, and this policy holds the rest of `restricted` there (pod-security.ts):
//
//   jr2-sandbox-privileged   a pod (its CREATE, each UPDATE, and each UPDATE of its ephemeral containers) in a
//                            namespace with the label `jr2.dev/instance` must meet Pod Security `restricted`, but for
//                            one container: the daemon's container `dockerd` of a Sandbox's pod (the label
//                            `jr2.dev/role: sandbox`) that names the RuntimeClass `kata-jr2`.
//
// The daemon's container is privileged in the guest of the Sandbox's VM, where the guest's kernel holds the node; on
// the node's kernel the same container is root on the node. The operator never composes such a pod outside the VM
// case; this policy holds if a defect of jr2 ever does. `jr2 up` applies it at each converge of an Instance whose
// Machines have a Workspace with Docker access, and checks it with two server-side dry runs, which make nothing.

import { DOCKERD_CONTAINER, SANDBOX_PRIVILEGED_POLICY } from "@jr2/orchestrator/internal";
import { KIT_VERSION, LABEL_INSTANCE, LABEL_ROLE, LABEL_VERSION, policyItemsToApply } from "./deploy.ts";
import { KATA_RUNTIME_CLASS } from "./kata-install.ts";
import type { KubeAdmin } from "../kube.ts";
import { RESTRICTED_CEL, ROLE_SANDBOX } from "./pod-security.ts";

/** How long a new policy may take to be in force: the API server reads it from a watch. */
const SETTLE_MS = 30_000;
const POLL_MS = 1_000;

type Json = Record<string, unknown>;
type Ctx = { context?: string };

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
        // Only the namespace of an Instance: the label that `jr2 up` sets on it. Each pod there, at its create and at
        // each UPDATE, and each ephemeral container that an UPDATE of pods/ephemeralcontainers adds (`object` is then
        // the whole pod). Today an UPDATE of a pod changes no field that the checks read (pod-security.ts); the policy
        // judges it too, so that the rule holds if a later Kubernetes makes such a field mutable. A pod that met the
        // policy at its create meets it at each UPDATE.
        namespaceSelector: { matchExpressions: [{ key: LABEL_INSTANCE, operator: "Exists" }] },
        resourceRules: [
          { apiGroups: [""], apiVersions: ["v1"], operations: ["CREATE", "UPDATE"], resources: ["pods"] },
          { apiGroups: [""], apiVersions: ["v1"], operations: ["UPDATE"], resources: ["pods/ephemeralcontainers"] },
        ],
      },
      variables: RESTRICTED_CEL.variables,
      validations: RESTRICTED_CEL.validations.map(({ name, expression }) => ({
        expression,
        reason: "Forbidden",
        // One CEL string literal around the pod's name: a quote inside it would end the literal.
        messageExpression:
          `'the pod ' + object.metadata.name + ' does not meet Pod Security restricted (${name}): in the namespace ` +
          `of a jr2 Instance only the container ${DOCKERD_CONTAINER} of a Sandbox pod on the RuntimeClass ` +
          `${KATA_RUNTIME_CLASS} may be privileged, where it is privileged in the guest of the Sandbox VM and not ` +
          `on the node (ADR-0085)'`,
      })),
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
      "Instance, they refuse each pod that does not meet Pod Security `restricted`, but for the Docker daemon's " +
      `container of a Sandbox's pod on the RuntimeClass ${KATA_RUNTIME_CLASS}, because a privileged container ` +
      "elsewhere would be privileged on the node",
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

/** The pod of a dry run, in `namespace`: a Sandbox's pod (its label `jr2.dev/role`) with the Docker daemon's container
 * as the operator composes it (privileged, root, seccomp `Unconfined`) and the security context of the pod that the
 * operator gives a Sandbox, on the RuntimeClass `runtimeClassName` or on none. It has no controller owner, so
 * jr2-sandbox-created-once, which judges only a pod of an agent-sandbox Sandbox, does not judge it, and jr2-repo-gate
 * judges only a write through pods/status. So on jr2's RuntimeClass Pod Security alone can refuse it, and with no
 * RuntimeClass this policy or none. */
export function dockerProbePod(namespace: string, opts: { runtimeClassName?: string }): Json {
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: { name: "jr2-docker-check", namespace, labels: { [LABEL_ROLE]: ROLE_SANDBOX } },
    spec: {
      automountServiceAccountToken: false,
      ...(opts.runtimeClassName ? { runtimeClassName: opts.runtimeClassName } : {}),
      securityContext: { runAsNonRoot: true, fsGroup: 2000, seccompProfile: { type: "RuntimeDefault" } },
      containers: [
        {
          name: DOCKERD_CONTAINER,
          image: "registry.k8s.io/pause:3.10",
          resources: { requests: { cpu: "1m", memory: "1Mi" }, limits: { cpu: "1m", memory: "1Mi" } },
          securityContext: {
            privileged: true,
            runAsUser: 0,
            runAsNonRoot: false,
            seccompProfile: { type: "Unconfined" },
          },
        },
      ],
    },
  };
}

/**
 * Check, with two server-side dry runs in the Instance's namespace that make nothing (ADR-0085):
 * first, a Sandbox's pod with the daemon's privileged container on jr2's RuntimeClass must be admitted,
 * or the namespace does not permit what a Sandbox with Docker access needs (Pod Security, or a policy
 * of the cluster's owner); then the same pod with no RuntimeClass must be denied by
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
  const first = await said(dockerProbePod(opts.namespace, { runtimeClassName: KATA_RUNTIME_CLASS }));
  if (first !== "admitted") {
    throw new Error(
      `docker: the namespace ${opts.namespace} refuses the pod of a Sandbox with Docker access, whose daemon's ` +
        `container is privileged, on the RuntimeClass ${KATA_RUNTIME_CLASS} (a server-side dry run, which makes ` +
        `nothing: ${firstLine(first).slice(0, 400)}) (ADR-0085). jr2 up set the Pod Security level \`privileged\` on ` +
        "the namespace, the one level that permits a privileged container: something else refuses it, such as an " +
        "admission policy of the cluster's owner or the API server's own Pod Security configuration. Ask the owner " +
        "of the cluster; then run `jr2 up` again.",
    );
  }
  const started = now();
  for (;;) {
    const second = await said(dockerProbePod(opts.namespace, {}));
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
