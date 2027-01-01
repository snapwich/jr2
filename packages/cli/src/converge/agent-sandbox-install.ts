// agent-sandbox, the lifecycle controller of each Sandbox (ADR-0001, ADR-0019), which `jr2 up` installs on any cluster
// with kubectl alone, after it asks, at each converge of an Instance whose Machines have a Workspace:
//
//   the manifest  the core manifest of the pinned release, rendered by `just agent-sandbox-manifest`
//                 (packages/cli/manifests-src/agent-sandbox/) into `manifests/agent-sandbox/agent-sandbox.json`: the
//                 namespace agent-sandbox-system with the controller's ServiceAccount, Deployment and metrics Service,
//                 a ClusterRole and its binding, and the CRD sandboxes.agents.x-k8s.io. None of agent-sandbox's
//                 extensions. Each object has the annotation `jr2.dev/agent-sandbox` with the release's version, the
//                 controller runs with `--cache-label-selectors=true`, and its image is pinned by digest, which
//                 `kitRegistry` re-homes (ADR-0044).
//   another owner a CRD sandboxes.agents.x-k8s.io with no such annotation. jr2 uses it as it is and never changes it,
//                 when the CRD serves agents.x-k8s.io/v1beta1 with each field of the spec that jr2 writes; else it
//                 refuses. jr2 cannot read the version of another owner's controller, and says so at each converge.
//
// With it, in each case, jr2's admission policy (`sandbox-policies.ts`).
//
// `jr2 cluster remove` removes the agent-sandbox that jr2 installed. It keeps the CRD and the controller while a Sandbox of
// another owner exists: a delete of the CRD deletes each Sandbox of each owner at once, with its pod, and a Sandbox
// with no controller is never ended.
//
// In two steps: `planAgentSandbox` reads and changes nothing (before the first-time question), and
// `installAgentSandbox` applies (after every check of the converge passed).

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { INSTANCE_NAMESPACE_SELECTOR } from "./deploy.ts";
import { isMissingResourceType, type KubeAdmin, type KubeObject } from "../kube.ts";
import { describeSandboxPolicies, planSandboxPolicies, removeSandboxPolicies } from "./sandbox-policies.ts";

/** The folder of the shipped manifest. */
const FILES = fileURLToPath(new URL("../../manifests/agent-sandbox/", import.meta.url));
/** The annotation of each object that jr2 installed: the release's version. */
export const AGENT_SANDBOX_ANNOTATION = "jr2.dev/agent-sandbox";
export const AGENT_SANDBOX_NAMESPACE = "agent-sandbox-system";
export const AGENT_SANDBOX_CONTROLLER = "agent-sandbox-controller";
/** The CRD of agent-sandbox's Sandbox, and the full name of its kind for kubectl: jr2's Sandbox kind of before
 * agent-sandbox, which a cluster can still have, has the same short name. */
export const AGENT_SANDBOX_CRD = "sandboxes.agents.x-k8s.io";
/** The version of the API that jr2 writes. */
export const AGENT_SANDBOX_API = "v1beta1";
/** The fields of a Sandbox's spec that jr2 writes (ADR-0001, `SandboxCR` in
 * packages/operator/internal/workspace/compose.go). An install of another owner must have each: the API server drops a
 * field that the CRD's schema does not have. */
export const AGENT_SANDBOX_FIELDS = [
  "podTemplate",
  "service",
  "shutdownPolicy",
  "shutdownTime",
  "failedPodPolicy",
  "operatingMode",
] as const;
/** How long the controller's rollout may take: its image can be pulled first. */
const ROLLOUT_S = 300;

type Json = Record<string, unknown>;

/** The shipped manifest. */
export type AgentSandboxManifest = {
  version: string;
  annotation: string;
  image: { repo: string; tag: string; digest: string };
  objects: Json[];
};

/** The shipped manifest. Its objects must carry jr2's annotation with its version. */
export async function agentSandboxManifest(files = FILES): Promise<AgentSandboxManifest> {
  const m = JSON.parse(await readFile(`${files}agent-sandbox.json`, "utf8")) as AgentSandboxManifest;
  if (!m.version || m.annotation !== AGENT_SANDBOX_ANNOTATION || !Array.isArray(m.objects) || !m.image?.digest) {
    throw new Error("agent-sandbox: the shipped manifest has no version, annotation, image or objects");
  }
  return m;
}

/** The controller's image, at its home or re-homed onto a `kitRegistry` mirror by the last part of its name, at the
 * same tag and digest (ADR-0044). */
export function agentSandboxImageRef(m: AgentSandboxManifest, kitRegistry?: string): string {
  const home = kitRegistry ? `${kitRegistry.replace(/\/+$/, "")}/${m.image.repo.split("/").pop()}` : m.image.repo;
  return `${home}:${m.image.tag}@${m.image.digest}`;
}

/** The objects of the install, as one List, with the image re-homed. */
export function agentSandboxObjects(m: AgentSandboxManifest, opts: { kitRegistry?: string } = {}): string {
  let text = JSON.stringify({ apiVersion: "v1", kind: "List", items: m.objects });
  if (opts.kitRegistry) text = text.split(agentSandboxImageRef(m)).join(agentSandboxImageRef(m, opts.kitRegistry));
  return text;
}

/** The controller's image, at its home and re-homed onto `target`, for `jr2 kit push`. */
export async function agentSandboxMirrorRef(target: string): Promise<{ name: string; source: string; target: string }> {
  const m = await agentSandboxManifest();
  return { name: AGENT_SANDBOX_CONTROLLER, source: agentSandboxImageRef(m), target: agentSandboxImageRef(m, target) };
}

/** `v1.0.12` < `v1.0.13`; a version that is not three numbers compares as 0.0.0. */
export function compareReleases(a: string, b: string): number {
  const parts = (v: string) => (/^v?(\d+)\.(\d+)\.(\d+)$/.exec(v)?.slice(1) ?? ["0", "0", "0"]).map(Number);
  const [pa, pb] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i]! - pb[i]!;
  return 0;
}

// ---- the read before the question --------------------------------------------------------------------

/** What `jr2 up` will do, read before it asks. */
export type AgentSandboxPlan = {
  /** `install`: no agent-sandbox, or jr2's that an earlier apply left without its controller. `upgrade`: jr2's, of an
   * older version (the converge applies the pinned one with no question). `current`: jr2's, of the pinned version.
   * `newer`: jr2's, of a newer version, which this Kit never downgrades. `foreign`: another owner's, which jr2 uses. */
  install: "install" | "upgrade" | "current" | "newer" | "foreign";
  /** The version of jr2's install that the cluster has. */
  deployed?: string;
  /** The version that this Kit pins. */
  pinned: string;
  /** `install`: jr2's policy or its binding is missing. `present`: both are there. */
  policies: "install" | "present";
};

/** The plan asks: it installs something on the cluster that the cluster does not have. An upgrade does not ask. */
export const agentSandboxAsks = (plan: AgentSandboxPlan): boolean =>
  plan.install === "install" || plan.policies === "install";

type CrdObject = KubeObject & {
  spec?: {
    versions?: Array<{
      name?: string;
      served?: boolean;
      schema?: { openAPIV3Schema?: { properties?: { spec?: { properties?: Record<string, unknown> } } } };
    }>;
  };
};

/** Why `jr2 up` cannot use another owner's CRD, or undefined when it can: it must serve v1beta1 with each field of the
 * spec that jr2 writes. */
export function foreignCrdRefusal(crd: CrdObject, pinned: string): string | undefined {
  const served = (crd.spec?.versions ?? []).find((v) => v.name === AGENT_SANDBOX_API && v.served === true);
  const fields = Object.keys(served?.schema?.openAPIV3Schema?.properties?.spec?.properties ?? {});
  const missing = AGENT_SANDBOX_FIELDS.filter((f) => !fields.includes(f));
  if (served !== undefined && missing.length === 0) return undefined;
  const why =
    served === undefined
      ? `it does not serve agents.x-k8s.io/${AGENT_SANDBOX_API}`
      : `its ${AGENT_SANDBOX_API} spec has no field ${missing.join(", ")}`;
  return (
    `agent-sandbox: the cluster has the CRD ${AGENT_SANDBOX_CRD} of another owner (it has no annotation ` +
    `${AGENT_SANDBOX_ANNOTATION}), and ${why}, which jr2 writes on each Sandbox (ADR-0001, ADR-0019). jr2 needs ` +
    `agent-sandbox ${pinned} or newer. Ask the owner of the cluster to upgrade it, or remove it so that jr2 installs ` +
    `${pinned}; then run \`jr2 up\` again. Nothing was applied.`
  );
}

/** The CRD of agent-sandbox's Sandbox, or undefined when the cluster has none. A read that fails throws: a read
 * that cannot look is not an absent CRD. */
async function readCrd(kube: Pick<KubeAdmin, "listJson">, ctx: { context?: string }): Promise<CrdObject | undefined> {
  const [crd] = await kube.listJson<CrdObject>({
    kind: "customresourcedefinition",
    fieldSelector: `metadata.name=${AGENT_SANDBOX_CRD}`,
    ...ctx,
  });
  return crd;
}

/**
 * What the cluster has of agent-sandbox, read from the API only. The CRD says who owns it: no CRD is `install`; one
 * with jr2's annotation is jr2's, at the annotation's version (`install` again when its controller's Deployment is
 * gone); one with no such annotation is another owner's, which jr2 uses when it serves what jr2 writes, and else
 * refuses (it throws, with the reason). Each read that it decides on throws when it fails.
 */
export async function planAgentSandbox(
  kube: Pick<KubeAdmin, "listJson">,
  opts: { manifest: AgentSandboxManifest; context?: string },
): Promise<AgentSandboxPlan> {
  const ctx = opts.context !== undefined ? { context: opts.context } : {};
  const pinned = opts.manifest.version;
  const policies = await planSandboxPolicies(kube, ctx);
  const crd = await readCrd(kube, ctx);
  if (crd === undefined) return { install: "install", pinned, policies };
  const deployed = crd.metadata.annotations?.[AGENT_SANDBOX_ANNOTATION];
  if (deployed === undefined) {
    const refusal = foreignCrdRefusal(crd, pinned);
    if (refusal !== undefined) throw new Error(refusal);
    return { install: "foreign", pinned, policies };
  }
  const [controller] = await kube.listJson({
    kind: "deployment",
    fieldSelector: `metadata.name=${AGENT_SANDBOX_CONTROLLER}`,
    namespace: AGENT_SANDBOX_NAMESPACE,
    ...ctx,
  });
  const order = compareReleases(deployed, pinned);
  const install = controller === undefined ? "install" : order < 0 ? "upgrade" : order > 0 ? "newer" : "current";
  return { install, deployed, pinned, policies };
}

/** What the plan installs, as the first-time question says it: one line for each part, which `jr2 up` writes before
 * it asks. Undefined when it installs nothing. */
export function describeAgentSandbox(plan: AgentSandboxPlan): string[] | undefined {
  if (!agentSandboxAsks(plan)) return undefined;
  const said = [
    plan.install === "install"
      ? "agent-sandbox: this converge installs the lifecycle controller of each Sandbox (ADR-0001):"
      : plan.install === "foreign"
        ? "agent-sandbox: this converge installs jr2's admission policies beside the cluster's agent-sandbox, which is " +
          "another owner's (ADR-0021, ADR-0051):"
        : "agent-sandbox: this converge installs jr2's admission policies beside the agent-sandbox that jr2 installed " +
          "(ADR-0021, ADR-0051):",
  ];
  if (plan.install === "install") {
    said.push(
      `  - agent-sandbox ${plan.pinned}, from the core manifest that the CLI ships: the namespace ` +
        `${AGENT_SANDBOX_NAMESPACE} with the controller's ServiceAccount, Deployment and metrics Service, the ` +
        `ClusterRole and ClusterRoleBinding ${AGENT_SANDBOX_CONTROLLER}, and the cluster-wide CRD ` +
        `${AGENT_SANDBOX_CRD}. The controller can make pods in each namespace of the cluster.`,
    );
  }
  if (plan.policies === "install") said.push(`  - ${describeSandboxPolicies()}`);
  said.push(
    plan.install === "foreign"
      ? "  It never changes the cluster's agent-sandbox, which jr2 did not install. jr2 cluster remove removes the " +
          "policies with their bindings."
      : "  A later jr2 up of a newer Kit changes them to its version, and does not ask. jr2 cluster remove removes them; " +
          `it keeps the CRD ${AGENT_SANDBOX_CRD} and the controller while the cluster has a Sandbox of another owner.`,
  );
  return said;
}

/** What the first-time question asks of the plan, in its words: the install of agent-sandbox only when the plan
 * installs it, and of the policies only when the cluster does not have them, as the list above says. */
export function agentSandboxQuestion(plan: AgentSandboxPlan): string {
  if (plan.install !== "install") return "install jr2's admission policies of agent-sandbox in the list above";
  return plan.policies === "install"
    ? "install agent-sandbox and its admission policies in the list above"
    : "install agent-sandbox in the list above";
}

/**
 * Apply jr2's agent-sandbox when the plan installs or upgrades it, and wait for its controller. One line in each other
 * case: a newer install of jr2's is left as it is, and another owner's is used as it is, with the limit that jr2
 * cannot see its controller's version.
 */
export async function installAgentSandbox(
  kube: Pick<KubeAdmin, "apply" | "waitRollout">,
  plan: AgentSandboxPlan,
  opts: { manifest: AgentSandboxManifest; kitRegistry?: string; context?: string; log: (line: string) => void },
): Promise<void> {
  const ctx = opts.context !== undefined ? { context: opts.context } : {};
  if (plan.install === "foreign") {
    opts.log(
      "agent-sandbox: the cluster's agent-sandbox is another owner's, and jr2 uses it as it is. jr2 cannot read the " +
        `version of its controller: jr2 needs ${plan.pinned} or newer (ADR-0019)`,
    );
    return;
  }
  if (plan.install === "newer") {
    opts.log(`agent-sandbox: leaving ${plan.deployed} (newer than this kit's ${plan.pinned} — never downgraded)`);
    return;
  }
  if (plan.install === "install" || plan.install === "upgrade") {
    opts.log(
      `agent-sandbox: applying ${plan.pinned} (${agentSandboxImageRef(opts.manifest, opts.kitRegistry)})` +
        (plan.install === "upgrade" ? ` over ${plan.deployed}` : ""),
    );
    // Server-side: the CRD is larger than the annotation of a client-side apply can hold.
    await kube.apply({
      manifest: agentSandboxObjects(opts.manifest, opts.kitRegistry ? { kitRegistry: opts.kitRegistry } : {}),
      serverSide: true,
      ...ctx,
    });
  }
  await kube.waitRollout({
    kind: "deployment",
    name: AGENT_SANDBOX_CONTROLLER,
    namespace: AGENT_SANDBOX_NAMESPACE,
    timeoutSeconds: ROLLOUT_S,
    ...ctx,
  });
  if (plan.install === "current") opts.log(`agent-sandbox: ${plan.pinned} in place`);
}

// ---- jr2 cluster remove ----------------------------------------------------------------------------

/** The agent-sandbox of the cluster, by its CRD: `version` is the release that jr2 installed, and absent on one of another
 * owner. Undefined when the cluster has none. A read that fails throws. */
export async function deployedAgentSandbox(
  kube: Pick<KubeAdmin, "listJson">,
  ctx: { context?: string },
): Promise<{ version?: string } | undefined> {
  const crd = await readCrd(kube, ctx);
  if (crd === undefined) return undefined;
  const version = crd.metadata.annotations?.[AGENT_SANDBOX_ANNOTATION];
  return version !== undefined ? { version } : {};
}

type SandboxItem = { metadata: { name: string; namespace?: string } };

/** The objects of the shipped manifest, as `kubectl delete` names them, for a person who removes them by hand. */
const BY_HAND =
  `kubectl delete namespace ${AGENT_SANDBOX_NAMESPACE}; kubectl delete clusterrolebinding ${AGENT_SANDBOX_CONTROLLER}; ` +
  `kubectl delete clusterrole ${AGENT_SANDBOX_CONTROLLER}; kubectl delete crd ${AGENT_SANDBOX_CRD}`;

/**
 * Remove jr2's admission policies of agent-sandbox, in each case, and the agent-sandbox that jr2 installed: the
 * namespace agent-sandbox-system (with the controller's leader-election Lease), the ClusterRole and its binding, and
 * the CRD, only while no Sandbox exists in a namespace without the label `jr2.dev/instance`. A delete of the CRD
 * deletes each Sandbox of each owner at once, with its pod, and a Sandbox with no controller is never ended at its
 * shutdown time, so with such a Sandbox, or a list that fails, each part stays and a warning names what and why. An
 * agent-sandbox of another owner stays.
 */
export async function uninstallAgentSandbox(
  kube: Pick<KubeAdmin, "listJson" | "deleteObject">,
  opts: { context?: string; log: (line: string) => void },
): Promise<void> {
  const ctx = opts.context !== undefined ? { context: opts.context } : {};
  await removeSandboxPolicies(kube, { ...ctx, log: opts.log });
  let crd: KubeObject | undefined;
  try {
    crd = await readCrd(kube, ctx);
  } catch (err) {
    opts.log(
      `warning: jr2 cannot read the CRD ${AGENT_SANDBOX_CRD} (${firstLine(err)}), so it did not remove an ` +
        `agent-sandbox that it installed. To remove it, when no Sandbox of another owner uses it: ${BY_HAND}`,
    );
    return;
  }
  if (crd === undefined || crd.metadata.annotations?.[AGENT_SANDBOX_ANNOTATION] === undefined) return;
  // The Sandboxes of another owner, first: while one exists, the CRD and the controller stay. A delete
  // of the CRD deletes each Sandbox of each owner at once, with its pod; a Sandbox with no controller
  // runs on with nobody to end it at its shutdown time.
  let others: SandboxItem[];
  try {
    const instances = new Set(
      (await kube.listJson<KubeObject>({ kind: "namespace", selector: INSTANCE_NAMESPACE_SELECTOR, ...ctx })).map(
        (ns) => ns.metadata.name,
      ),
    );
    others = (await kube.listJson<SandboxItem>({ kind: AGENT_SANDBOX_CRD, allNamespaces: true, ...ctx })).filter(
      (s) => !instances.has(s.metadata.namespace ?? ""),
    );
  } catch (err) {
    if (!isMissingResourceType(err)) {
      opts.log(
        `warning: jr2 cannot list the Sandboxes of the cluster (${firstLine(err)}), so it keeps the agent-sandbox ` +
          `that it installed (the CRD ${AGENT_SANDBOX_CRD}, the namespace ${AGENT_SANDBOX_NAMESPACE}, the ClusterRole ` +
          `and ClusterRoleBinding ${AGENT_SANDBOX_CONTROLLER}): the CRD's removal deletes each Sandbox of each owner, ` +
          `with its pod, and a Sandbox with no controller is never ended. When nothing uses it: ${BY_HAND}`,
      );
      return;
    }
    others = [];
  }
  if (others.length > 0) {
    const names = others.map((o) => `${o.metadata.namespace ?? ""}/${o.metadata.name}`);
    opts.log(
      `warning: the cluster has Sandboxes of another owner (${names.slice(0, 10).join(", ")}` +
        `${names.length > 10 ? `, and ${names.length - 10} more` : ""}), so jr2 keeps the agent-sandbox that it ` +
        `installed: the CRD ${AGENT_SANDBOX_CRD}, whose removal deletes each Sandbox of each owner at once with its ` +
        `pod, and its controller (the namespace ${AGENT_SANDBOX_NAMESPACE}, the ClusterRole and ClusterRoleBinding ` +
        `${AGENT_SANDBOX_CONTROLLER}), without which those Sandboxes are never ended. When nothing uses it: ${BY_HAND}`,
    );
    return;
  }
  opts.log(
    `uninstalling agent-sandbox (${AGENT_SANDBOX_NAMESPACE}, the ClusterRole and ClusterRoleBinding ` +
      `${AGENT_SANDBOX_CONTROLLER}, the CRD ${AGENT_SANDBOX_CRD}), which jr2 installed`,
  );
  await kube.deleteObject({ kind: "namespace", name: AGENT_SANDBOX_NAMESPACE, ...ctx });
  await kube.deleteObject({ kind: "clusterrolebinding", name: AGENT_SANDBOX_CONTROLLER, ...ctx });
  await kube.deleteObject({ kind: "clusterrole", name: AGENT_SANDBOX_CONTROLLER, ...ctx });
  await kube.deleteObject({ kind: "customresourcedefinition", name: AGENT_SANDBOX_CRD, ...ctx });
}

const firstLine = (err: unknown): string => (err instanceof Error ? err.message : String(err)).split("\n")[0]!.trim();
