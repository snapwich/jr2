// Pod Security on an Instance's namespace (ADR-0085, ADR-0005): `jr2 up` sets the level `restricted` on the namespace
// of an Instance that has no Workspace with Docker access, and each pod of jr2's there meets it. Pod Security permits a
// privileged container only at the level `privileged`, and it cannot judge one container; so for an Instance with
// Docker access, `jr2 up` sets `privileged`, and jr2's ValidatingAdmissionPolicy `jr2-sandbox-privileged`
// (docker-guard.ts) refuses each pod there that does not meet `restricted`, but for one container: the daemon's
// container of a Sandbox's pod that names a RuntimeClass, and whose required node affinity asks for the Proof of a kernel
// of its own on that RuntimeClass (ADR-0089). A policy cannot read a node, so the affinity holds the pod to the nodes that
// have the Proof. The Proof is the authority: the policy is one fixed text, with no parameter and no name of a RuntimeClass.
//
// This module holds both forms of that judgment: the CEL of the policy, and `restrictedViolations`, the same checks in
// TypeScript, for the unit tests that hold each pod of jr2's to `restricted` and for a reader. The checks are the ones
// of the Pod Security Standards at the level `restricted` (k8s.io/pod-security-admission, policy/check_*.go), for each
// container of a pod: its containers, its init containers and its ephemeral containers. An ephemeral container comes
// by an UPDATE of the subresource pods/ephemeralcontainers, so the policy judges that write too; it is never the exempt
// daemon. No other write after the create changes a container's security context: an UPDATE of a pod changes only its
// images, its tolerations, some timeouts, its labels and its annotations other than AppArmor's, which are immutable
// (Pod Security re-judges only a change of image, and no check of `restricted` reads an image). The policy judges each
// UPDATE of a pod all the same, so that the rule holds if a later Kubernetes makes a field that a check reads mutable.

import { DOCKERD_CONTAINER } from "@jr2/orchestrator/internal";
import { LABEL_ROLE } from "./deploy.ts";
import { proofLabel, PROVEN_LEVELS } from "./proofs.ts";

/** The label of Pod Security's enforced level on a namespace. */
export const POD_SECURITY_ENFORCE = "pod-security.kubernetes.io/enforce";

/** The level of an Instance's namespace: `restricted`, or `privileged` for an Instance with Docker access. */
export const podSecurityLevel = (dockerAccess: boolean): "restricted" | "privileged" =>
  dockerAccess ? "privileged" : "restricted";

/** The value of the label `jr2.dev/role` on a Sandbox's pod (packages/operator/internal/workspace names.go). */
export const ROLE_SANDBOX = "sandbox";

/** The volume types that `restricted` admits. */
const VOLUME_TYPES = [
  "configMap",
  "csi",
  "downwardAPI",
  "emptyDir",
  "ephemeral",
  "persistentVolumeClaim",
  "projected",
  "secret",
] as const;
/** The sysctls that `baseline` admits (Kubernetes 1.32 and later). */
const SAFE_SYSCTLS = [
  "kernel.shm_rmid_forced",
  "net.ipv4.ip_local_port_range",
  "net.ipv4.tcp_syncookies",
  "net.ipv4.ping_group_range",
  "net.ipv4.ip_unprivileged_port_start",
  "net.ipv4.ip_local_reserved_ports",
  "net.ipv4.tcp_keepalive_time",
  "net.ipv4.tcp_fin_timeout",
  "net.ipv4.tcp_keepalive_intvl",
  "net.ipv4.tcp_keepalive_probes",
  "net.ipv4.tcp_rmem",
  "net.ipv4.tcp_wmem",
] as const;
/** The SELinux types that `baseline` admits. */
const SELINUX_TYPES = ["", "container_t", "container_init_t", "container_kvm_t", "container_engine_t"] as const;
const SECCOMP_TYPES = ["RuntimeDefault", "Localhost"] as const;
const APPARMOR_ANNOTATION = "container.apparmor.security.beta.kubernetes.io/";

/** The key of the Proof of a kernel of its own, before the name of the RuntimeClass, and its one value. */
const KERNEL_PROOF = proofLabel("kernel", "");
const [KERNEL_OWN] = PROVEN_LEVELS.kernel;

const list = (values: readonly string[]): string => `[${values.map((v) => `'${v}'`).join(", ")}]`;

/**
 * The CEL of `restricted`, as the variables and the validations of a ValidatingAdmissionPolicy on pods. The variable
 * `daemonPod` is a Sandbox's pod that names a RuntimeClass and that is held to nodes with the Proof of a kernel of its own
 * on that RuntimeClass; its container `dockerd` alone is exempt from the checks of a container. Each validation names the
 * check that it holds.
 */
export const RESTRICTED_CEL = (() => {
  const sc = "object.spec.?securityContext";
  // A container's field, or the pod's where the container states none.
  const variables: Array<{ name: string; expression: string }> = [
    { name: "runtimeClass", expression: "object.spec.?runtimeClassName.orValue('')" },
    {
      name: "nodeTerms",
      expression:
        "object.spec.?affinity.?nodeAffinity.?requiredDuringSchedulingIgnoredDuringExecution" +
        ".?nodeSelectorTerms.orValue([])",
    },
    {
      // A node matches the affinity when it matches one term, so each term must ask for the Proof. `all` over no term is
      // true, and a pod with no term can land on each node.
      name: "onProof",
      expression:
        "variables.nodeTerms.size() > 0 && variables.nodeTerms.all(t, t.?matchExpressions.orValue([]).exists(e, " +
        `e.key == '${KERNEL_PROOF}' + variables.runtimeClass && e.operator == 'In' && ` +
        `e.?values.orValue([]) == ['${KERNEL_OWN}']))`,
    },
    {
      name: "daemonPod",
      expression:
        `object.metadata.?labels.orValue({})[?'${LABEL_ROLE}'].orValue('') == '${ROLE_SANDBOX}' && ` +
        "variables.runtimeClass != '' && variables.onProof",
    },
    {
      name: "containers",
      expression:
        "object.spec.containers.filter(c, !(variables.daemonPod && c.name == " +
        `'${DOCKERD_CONTAINER}')) + object.spec.?initContainers.orValue([])`,
    },
    // A list of EphemeralContainer is another type than one of Container, so the checks read it as a second list.
    { name: "ephemeralContainers", expression: "object.spec.?ephemeralContainers.orValue([])" },
    { name: "podNonRoot", expression: `${sc}.?runAsNonRoot.orValue(false)` },
    { name: "podSeccomp", expression: `${sc}.?seccompProfile.?type.orValue('')` },
  ];
  const seLinux = (o: string) =>
    `(!has(${o}.seLinuxOptions) || (${o}.seLinuxOptions.?type.orValue('') in ${list(SELINUX_TYPES)} && ` +
    `${o}.seLinuxOptions.?user.orValue('') == '' && ${o}.seLinuxOptions.?role.orValue('') == ''))`;
  const hostIn = (probe: string) =>
    `c.?${probe}.?httpGet.?host.orValue('') == '' && c.?${probe}.?tcpSocket.?host.orValue('') == ''`;
  // A check of each judged container: the containers (but the exempt daemon), and the ephemeral containers.
  const each = (check: string) =>
    `variables.containers.all(c, ${check}) && variables.ephemeralContainers.all(c, ${check})`;
  // A check of every container, the exempt daemon too: what acts on the node, outside the VM.
  const every = (check: string) =>
    ["object.spec.containers", "object.spec.?initContainers.orValue([])", "variables.ephemeralContainers"]
      .map((l) => `${l}.all(c, ${check})`)
      .join(" && ");
  const validations: Array<{ name: string; expression: string }> = [
    {
      name: "host namespaces",
      expression:
        "!object.spec.?hostNetwork.orValue(false) && !object.spec.?hostPID.orValue(false) && " +
        "!object.spec.?hostIPC.orValue(false)",
    },
    {
      name: "volume types",
      expression: `object.spec.?volumes.orValue([]).all(v, ${VOLUME_TYPES.map((t) => `has(v.${t})`).join(" || ")})`,
    },
    {
      name: "sysctls",
      expression: `${sc}.?sysctls.orValue([]).all(s, s.name in ${list(SAFE_SYSCTLS)})`,
    },
    {
      name: "pod securityContext",
      expression:
        `${sc}.?runAsUser.orValue(1) != 0 && variables.podSeccomp != 'Unconfined' && ` +
        `${sc}.?appArmorProfile.?type.orValue('') != 'Unconfined' && ` +
        `!${sc}.?windowsOptions.?hostProcess.orValue(false) && ` +
        `(!has(object.spec.securityContext) || ${seLinux("object.spec.securityContext")})`,
    },
    {
      name: "AppArmor annotations",
      expression:
        `object.metadata.?annotations.orValue({}).all(k, !k.startsWith('${APPARMOR_ANNOTATION}') || ` +
        "object.metadata.annotations[k] == 'runtime/default' || object.metadata.annotations[k].startsWith('localhost/'))",
    },
    { name: "privileged", expression: each("!c.?securityContext.?privileged.orValue(false)") },
    {
      name: "allowPrivilegeEscalation",
      expression: each("c.?securityContext.?allowPrivilegeEscalation.orValue(true) == false"),
    },
    {
      name: "capabilities",
      expression: each(
        "c.?securityContext.?capabilities.?drop.orValue([]).exists(x, x == 'ALL') && " +
          "c.?securityContext.?capabilities.?add.orValue([]).all(x, x == 'NET_BIND_SERVICE')",
      ),
    },
    {
      name: "runAsNonRoot",
      expression: each("c.?securityContext.?runAsNonRoot.orValue(variables.podNonRoot)"),
    },
    { name: "runAsUser", expression: each("c.?securityContext.?runAsUser.orValue(1) != 0") },
    {
      name: "seccompProfile",
      expression: each(
        `c.?securityContext.?seccompProfile.?type.orValue(variables.podSeccomp) in ${list(SECCOMP_TYPES)}`,
      ),
    },
    {
      name: "container securityContext",
      expression: each(
        "c.?securityContext.?procMount.orValue('Default') == 'Default' && " +
          "c.?securityContext.?appArmorProfile.?type.orValue('') != 'Unconfined'",
      ),
    },
    // The daemon's container is privileged in the guest of the VM, and the VM holds it there. A port of the node, a
    // probe or a hook that the kubelet sends to a host, an SELinux label and a Windows host process act on the node,
    // outside the VM: so these are judged for every container, dockerd too.
    {
      name: "seLinuxOptions and hostProcess",
      expression: every(
        "!c.?securityContext.?windowsOptions.?hostProcess.orValue(false) && " +
          `(!has(c.securityContext) || ${seLinux("c.securityContext")})`,
      ),
    },
    {
      name: "hostPorts and hosts of probes",
      expression: every(
        "c.?ports.orValue([]).all(p, p.?hostPort.orValue(0) == 0) && " +
          `${hostIn("livenessProbe")} && ${hostIn("readinessProbe")} && ${hostIn("startupProbe")} && ` +
          "c.?lifecycle.?postStart.?httpGet.?host.orValue('') == '' && " +
          "c.?lifecycle.?preStop.?httpGet.?host.orValue('') == '' && " +
          "c.?lifecycle.?postStart.?tcpSocket.?host.orValue('') == '' && " +
          "c.?lifecycle.?preStop.?tcpSocket.?host.orValue('') == ''",
      ),
    },
  ];
  return { variables, validations };
})();

// ---- the same checks in TypeScript ----------------------------------------------------------------------------------

type SecurityContext = {
  privileged?: boolean;
  allowPrivilegeEscalation?: boolean;
  capabilities?: { add?: string[]; drop?: string[] };
  runAsNonRoot?: boolean;
  runAsUser?: number;
  seccompProfile?: { type?: string };
  appArmorProfile?: { type?: string };
  procMount?: string;
  windowsOptions?: { hostProcess?: boolean };
  seLinuxOptions?: { type?: string; user?: string; role?: string };
  sysctls?: Array<{ name: string }>;
};
type Handler = { httpGet?: { host?: string }; tcpSocket?: { host?: string } };
type Container = {
  name: string;
  securityContext?: SecurityContext;
  ports?: Array<{ hostPort?: number }>;
  livenessProbe?: Handler;
  readinessProbe?: Handler;
  startupProbe?: Handler;
  lifecycle?: { postStart?: Handler; preStop?: Handler };
};
type NodeTerm = { matchExpressions?: Array<{ key: string; operator: string; values?: string[] }> };
/** A pod, or a pod template: what `restricted` reads of it. */
export type PodLike = {
  metadata?: { name?: string; labels?: Record<string, string>; annotations?: Record<string, string> };
  spec: {
    runtimeClassName?: string;
    affinity?: {
      nodeAffinity?: { requiredDuringSchedulingIgnoredDuringExecution?: { nodeSelectorTerms?: NodeTerm[] } };
    };
    hostNetwork?: boolean;
    hostPID?: boolean;
    hostIPC?: boolean;
    securityContext?: SecurityContext;
    volumes?: Array<Record<string, unknown>>;
    containers: Container[];
    initContainers?: Container[];
    ephemeralContainers?: Container[];
  };
};

/**
 * What `jr2-sandbox-privileged` refuses in this pod, one line for each check that fails: the CEL of
 * {@link RESTRICTED_CEL}, check by check. Empty: the pod meets `restricted`, but for the container `dockerd` of a Sandbox's
 * pod that names a RuntimeClass and is held to the nodes with the Proof of a kernel of its own there. An ephemeral
 * container is judged as each other container, and is never the exempt one.
 */
export function restrictedViolations(pod: PodLike): string[] {
  const { spec } = pod;
  const psc = spec.securityContext ?? {};
  const runtimeClass = spec.runtimeClassName ?? "";
  const terms = spec.affinity?.nodeAffinity?.requiredDuringSchedulingIgnoredDuringExecution?.nodeSelectorTerms ?? [];
  const onProof = (t: NodeTerm) =>
    (t.matchExpressions ?? []).some(
      ({ key, operator, values }) =>
        key === KERNEL_PROOF + runtimeClass && operator === "In" && values?.length === 1 && values[0] === KERNEL_OWN,
    );
  const daemonPod =
    pod.metadata?.labels?.[LABEL_ROLE] === ROLE_SANDBOX &&
    runtimeClass !== "" &&
    terms.length > 0 &&
    terms.every(onProof);
  const containers = [
    ...spec.containers.filter((c) => !(daemonPod && c.name === DOCKERD_CONTAINER)),
    ...(spec.initContainers ?? []),
    ...(spec.ephemeralContainers ?? []),
  ];
  // What acts on the node is judged for every container, the exempt daemon too.
  const every = [...spec.containers, ...(spec.initContainers ?? []), ...(spec.ephemeralContainers ?? [])];
  const seLinuxOk = (o?: SecurityContext["seLinuxOptions"]) =>
    o === undefined || ((SELINUX_TYPES as readonly string[]).includes(o.type ?? "") && !o.user && !o.role);
  const out: string[] = [];
  if (spec.hostNetwork || spec.hostPID || spec.hostIPC) out.push("host namespaces");
  for (const v of spec.volumes ?? []) {
    if (!VOLUME_TYPES.some((t) => t in v)) out.push(`volume ${String(v.name)}: its type`);
  }
  for (const s of psc.sysctls ?? []) {
    if (!(SAFE_SYSCTLS as readonly string[]).includes(s.name)) out.push(`sysctl ${s.name}`);
  }
  if (
    psc.runAsUser === 0 ||
    psc.seccompProfile?.type === "Unconfined" ||
    psc.appArmorProfile?.type === "Unconfined" ||
    psc.windowsOptions?.hostProcess === true ||
    !seLinuxOk(psc.seLinuxOptions)
  ) {
    out.push("pod securityContext");
  }
  for (const [k, v] of Object.entries(pod.metadata?.annotations ?? {})) {
    if (k.startsWith(APPARMOR_ANNOTATION) && v !== "runtime/default" && !v.startsWith("localhost/")) {
      out.push(`annotation ${k}`);
    }
  }
  const hosts = (h?: Handler) => !!(h?.httpGet?.host || h?.tcpSocket?.host);
  for (const c of containers) {
    const sc = c.securityContext ?? {};
    const at = (check: string) => out.push(`container ${c.name}: ${check}`);
    if (sc.privileged) at("privileged");
    if (sc.allowPrivilegeEscalation !== false) at("allowPrivilegeEscalation");
    if (
      !(sc.capabilities?.drop ?? []).includes("ALL") ||
      (sc.capabilities?.add ?? []).some((x) => x !== "NET_BIND_SERVICE")
    )
      at("capabilities");
    if (!(sc.runAsNonRoot ?? psc.runAsNonRoot ?? false)) at("runAsNonRoot");
    if (sc.runAsUser === 0) at("runAsUser");
    if (!(SECCOMP_TYPES as readonly string[]).includes(sc.seccompProfile?.type ?? psc.seccompProfile?.type ?? ""))
      at("seccompProfile");
    if ((sc.procMount ?? "Default") !== "Default" || sc.appArmorProfile?.type === "Unconfined") at("securityContext");
  }
  for (const c of every) {
    const sc = c.securityContext ?? {};
    const at = (check: string) => out.push(`container ${c.name}: ${check}`);
    if (sc.windowsOptions?.hostProcess === true || !seLinuxOk(sc.seLinuxOptions)) at("seLinuxOptions and hostProcess");
    if (
      (c.ports ?? []).some((p) => (p.hostPort ?? 0) !== 0) ||
      [c.livenessProbe, c.readinessProbe, c.startupProbe, c.lifecycle?.postStart, c.lifecycle?.preStop].some(hosts)
    )
      at("hostPorts and hosts of probes");
  }
  return out;
}
