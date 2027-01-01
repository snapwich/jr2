// The admission policy of Docker access (ADR-0085, ADR-0019). Pod Security permits a privileged container only at
// the level `privileged`, and it cannot judge one container; so on the namespace of an Instance with Docker access
// `jr2 up` sets `privileged`, and this policy holds the rest of `restricted` there (pod-security.ts):
//
//   jr2-sandbox-privileged   a pod (its CREATE, each UPDATE, and each UPDATE of its ephemeral containers) in a
//                            namespace with the label `jr2.dev/instance` must meet Pod Security `restricted`, but for
//                            one container: the daemon's container `dockerd` of a Sandbox's pod (the label
//                            `jr2.dev/role: sandbox`) that names a RuntimeClass, and whose required node affinity asks
//                            for the Proof of a kernel of its own on that RuntimeClass.
//
// The policy is one fixed text with no parameter. It does not read the cluster's record: only a Trial writes a Proof, for a
// RuntimeClass that the record names, and a Proof goes when its RuntimeClass leaves the record (trials.ts).
//
// The daemon's container is privileged in the guest of the Sandbox's VM, where the guest's kernel holds the node; on
// the node's kernel the same container is root on the node. The operator never composes such a pod for a node with no
// Proof of a kernel of its own (ADR-0089); this policy holds if a defect of jr2 ever does. `jr2 up` applies it at each
// converge of an Instance whose Machines have a Workspace with Docker access, but with `operator.manage: false`, where
// `jr2 cluster init` applies it and `jr2 up` only reads it. The Trial of `privilege` asks the cluster
// with server-side dry runs, which make nothing, in a namespace that the command made; `jr2 up` asks the same in the
// Instance's namespace, for its own converge alone.

import { setTimeout as sleep } from "node:timers/promises";
import { DOCKERD_CONTAINER, SANDBOX_PRIVILEGED_POLICY } from "@jr2/orchestrator/internal";
import { daemonProbePod } from "./daemon-pod.ts";
import { KIT_VERSION, LABEL_INSTANCE, LABEL_VERSION, policyItemsToApply } from "./deploy.ts";
import { deniedByPolicy, dryRun, type DryRun } from "./dry-run.ts";
import type { KubeAdmin } from "../kube.ts";
import { RESTRICTED_CEL } from "./pod-security.ts";
import { proofLabel, PROVEN_LEVELS } from "./proofs.ts";
import { readPolicyAsApplied } from "./policy-read.ts";
import type { Fault } from "./requirements.ts";
import { ctxOf, firstLine, type Ctx, type Json, type PollOpts } from "./short-pods.ts";

/** How long a new policy may take to be in force: the API server reads it from a watch. */
const SETTLE_MS = 30_000;
const POLL_MS = 1_000;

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
          `of a jr2 Instance only the container ${DOCKERD_CONTAINER} of a Sandbox pod may be privileged, and only when ` +
          `the pod names a RuntimeClass and each term of its required node affinity asks for the Proof of a kernel of ` +
          `its own on that RuntimeClass (the label ${proofLabel("kernel", "<RuntimeClass>")} with the value ` +
          `${PROVEN_LEVELS.kernel[0]}), which jr2 cluster prove writes on a node (ADR-0085, ADR-0089)'`,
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
      "container of a Sandbox's pod that is held to the nodes with the Proof of a kernel of its own on its " +
      "RuntimeClass, because a privileged container elsewhere would be privileged on the node",
    "  - a later converge of a newer Kit changes them with no question, and `jr2 cluster remove` removes them",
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
        `(${firstLine(err)}). It keeps a privileged container of a Sandbox on a kernel of its own, and no Sandbox with ` +
        "Docker access may exist without it (ADR-0085). Give the user of this context the right " +
        "to create and update ValidatingAdmissionPolicies and ValidatingAdmissionPolicyBindings (cluster-wide), or " +
        "ask the owner of the cluster to run `jr2 up` once; then run `jr2 up` again.",
    );
  }
}

/**
 * The check of `jr2 up` with `operator.manage: false`, for a converge with Docker access: the policy and its binding are on
 * the cluster as this Kit applies them ({@link readPolicyAsApplied}). `jr2 up` applies neither in this mode. Gives the
 * refusal's reason, or undefined when both hold. A read that the cluster refuses throws.
 */
export async function readDockerGuard(kube: Pick<KubeAdmin, "listJson">, opts: Ctx): Promise<string | undefined> {
  const found = await readPolicyAsApplied(kube, {
    ...opts,
    list: dockerGuardObjects(),
    holds: "the admission policy of Docker access, and its binding, before it converges (ADR-0085)",
  });
  return found === undefined
    ? undefined
    : `${found.gap}. A Machine of this Instance has a workspace() with Docker access, and with operator.manage: false ` +
        "jr2 up only reads that policy, which keeps a privileged container of a Sandbox on a kernel of its own " +
        `(ADR-0085). The cluster's admin runs \`jr2 cluster init\` of jr2 v${found.kit} on this context: it applies ` +
        "both. Then run jr2 up again.";
}

/** What the cluster answered for one RuntimeClass, when it is not what the policy gives. */
export type PrivilegeFault = Fault & {
  /** `refused`: the cluster does not admit the daemon's pod on the RuntimeClass, by jr2's policy to the end or by another
   * cause. `open`: it admits a pod that jr2's policy must deny. `other`: something else denied that pod, so nothing
   * shows the policy in force. */
  kind: "refused" | "open" | "other";
};

/** One of the two pods that `jr2-sandbox-privileged` must deny, for one RuntimeClass. */
const DENIED_PODS: ReadonlyArray<{ what: (c: string) => string; pod: (ns: string, c: string) => Json }> = [
  {
    what: () => "with no RuntimeClass",
    pod: (namespace, provenOn) => daemonProbePod(namespace, { provenOn }),
  },
  {
    what: (c) => `on the RuntimeClass ${c}, with no node affinity to the Proof of a kernel of its own`,
    pod: (namespace, runtimeClassName) => daemonProbePod(namespace, { runtimeClassName }),
  },
];

/**
 * Ask three questions for each of `runtimeClasses` (the named ones of the cluster's record) with server-side dry runs that
 * make nothing (ADR-0085, ADR-0089). A Sandbox's pod with the daemon's privileged container, on the RuntimeClass and with
 * the node affinity to the Proof of a kernel of its own, must be admitted. The same pod with no RuntimeClass, and the same
 * pod with no affinity, must each be denied, and by `jr2-sandbox-privileged`. Each other answer is a fault.
 *
 * A new policy can take a moment to be in force, and so can one that takes the place of an older Kit's. So a pod that the
 * policy must deny and that is admitted, and a pod that must be admitted and that jr2's own policy denies, are asked again
 * for up to `settleMs`. A RuntimeClass passes only when one round gave the three answers: an answer from before the policy
 * was in force says nothing of it. Gives the fault of each RuntimeClass, or undefined where it passed.
 */
export async function askPrivilege(
  kube: Pick<KubeAdmin, "dryRunCreate">,
  opts: { namespace: string; runtimeClasses: readonly string[]; context?: string; settleMs?: number } & PollOpts,
): Promise<Map<string, PrivilegeFault | undefined>> {
  const now = opts.now ?? Date.now;
  const { namespace } = opts;
  const said = (why: string) => firstLine(why).slice(0, 400);
  /** One round for one RuntimeClass. `again`: the policy can still be on its way. */
  const ask = async (c: string): Promise<{ fault?: PrivilegeFault; again?: boolean }> => {
    const denied: DryRun[] = [];
    for (const { pod } of DENIED_PODS) denied.push(await dryRun(kube, pod(namespace, c), opts));
    const full = await dryRun(kube, daemonProbePod(namespace, { runtimeClassName: c, provenOn: c }), opts);
    const open = denied.findIndex((d) => d.admitted);
    if (open >= 0) {
      const why =
        `the cluster admits a privileged container of a Sandbox pod ${DENIED_PODS[open]!.what(c)}, so jr2's admission ` +
        `policy ${SANDBOX_PRIVILEGED_POLICY} is not in force`;
      return { fault: { kind: "open", cause: "broken", why }, again: true };
    }
    if (!full.admitted) {
      const ours = deniedByPolicy(full.why, SANDBOX_PRIVILEGED_POLICY);
      const why = `the cluster refuses a privileged container on the RuntimeClass ${c}: ${said(full.why)}`;
      return { fault: { kind: "refused", cause: "broken", why }, again: ours };
    }
    for (const [i, d] of denied.entries()) {
      if (d.admitted || deniedByPolicy(d.why, SANDBOX_PRIVILEGED_POLICY)) continue;
      const why =
        `the cluster refuses a privileged container of a Sandbox pod ${DENIED_PODS[i]!.what(c)}, and not by jr2's ` +
        `admission policy ${SANDBOX_PRIVILEGED_POLICY}: ${said(d.why)}`;
      return { fault: { kind: "other", cause: "unread", why } };
    }
    return {};
  };
  const out = new Map<string, PrivilegeFault | undefined>();
  const end = now() + (opts.settleMs ?? SETTLE_MS);
  for (let open = [...opts.runtimeClasses]; ; await sleep(opts.pollMs ?? POLL_MS)) {
    const left: string[] = [];
    for (const c of open) {
      const { fault, again } = await ask(c);
      out.set(c, fault);
      if (again === true) left.push(c);
    }
    open = left;
    if (open.length === 0 || now() >= end) return out;
  }
}

/**
 * Check the policy in the Instance's namespace, whose Pod Security level is `privileged` ({@link askPrivilege}). The answers
 * are a fact of this namespace, so they gate the converge and give no Proof: the cluster must admit the daemon's container
 * on one RuntimeClass at least, and nothing may show that jr2's policy is not in force. Gives the RuntimeClasses that it
 * admitted.
 */
export async function checkDockerGuard(
  kube: Pick<KubeAdmin, "dryRunCreate">,
  opts: Parameters<typeof askPrivilege>[1],
): Promise<string[]> {
  const answers = [...(await askPrivilege(kube, opts))];
  const { namespace } = opts;
  const unguarded = answers.find(([, f]) => f?.kind === "open") ?? answers.find(([, f]) => f?.kind === "other");
  if (unguarded !== undefined) {
    throw new Error(
      `docker: jr2 cannot see its admission policy ${SANDBOX_PRIVILEGED_POLICY} in force in the namespace ${namespace} ` +
        `(a server-side dry run, which makes nothing): ${unguarded[1]!.why} (ADR-0085). Look at \`kubectl get ` +
        `validatingadmissionpolicy,validatingadmissionpolicybinding ${SANDBOX_PRIVILEGED_POLICY}\`, and fix what the ` +
        "message names. Then run `jr2 up` again.",
    );
  }
  const admitted = answers.flatMap(([name, fault]) => (fault === undefined ? [name] : []));
  if (admitted.length > 0) return admitted;
  throw new Error(
    `docker: the namespace ${namespace} refuses the pod of a Sandbox with Docker access, whose daemon's ` +
      `container is privileged (a server-side dry run, which makes nothing): ${answers.map(([, f]) => f!.why).join("; ")} ` +
      "(ADR-0085). jr2 up set the Pod Security level `privileged` on the namespace, the one level that permits a " +
      "privileged container: something else refuses it, such as an admission policy of the cluster's owner or the API " +
      "server's own Pod Security configuration. Ask the owner of the cluster; then run `jr2 up` again.",
  );
}

/** The failure of `privilege` on a cluster that does not have the policy. Without it no command makes a namespace that
 * admits a privileged container, so no Trial needs one there. */
export const guardMissing = (): Fault => ({
  cause: "broken",
  why:
    `the cluster does not have jr2's admission policy ${SANDBOX_PRIVILEGED_POLICY}, so the policy is not in force, and jr2 ` +
    "ran no privileged container. jr2 cluster init applies it, and so does a jr2 up of an Instance with Docker access",
});

/**
 * The Trial of `privilege` (ADR-0089) for each of `runtimeClasses`, in a namespace that the command made in the form of an
 * Instance's: undefined where it passed. The cluster has the policy. Only after a pass may a Trial run a privileged
 * container on that RuntimeClass.
 */
export async function trialPrivilege(
  kube: Pick<KubeAdmin, "dryRunCreate">,
  opts: Parameters<typeof askPrivilege>[1],
): Promise<Map<string, Fault | undefined>> {
  const answers = await askPrivilege(kube, opts);
  const fix = ". jr2 cluster init applies it, and so does a jr2 up of an Instance with Docker access";
  return new Map(
    [...answers].map(([name, f]) => [
      name,
      f === undefined ? undefined : { cause: f.cause, why: f.kind === "open" ? f.why + fix : f.why },
    ]),
  );
}

/** Delete the binding and the policy (`jr2 cluster remove`), and say so, as each other removal of `jr2 cluster remove`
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
