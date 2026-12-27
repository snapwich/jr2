// The cases of the rule of `jr2-sandbox-privileged` (ADR-0085): each pod, and what
// `restrictedViolations` refuses in it. The CEL of the policy (RESTRICTED_CEL) holds the
// same checks: a test of docker-guard.test.ts writes the policy's CEL and these cases to
// packages/cli/testdata/restricted-cel.cases.json, and a Go test of the operator
// (internal/workspace/restrictedcel_test.go) runs each case through that CEL with the API server's CEL library.

import { readFileSync } from "node:fs";
import type { PodLike } from "../../src/converge/pod-security.ts";

type Sc = NonNullable<PodLike["spec"]["containers"][number]["securityContext"]>;

/** A container's security context that meets `restricted`. */
export const RESTRICTED_SC: Sc = {
  runAsNonRoot: true,
  allowPrivilegeEscalation: false,
  capabilities: { drop: ["ALL"] },
  seccompProfile: { type: "RuntimeDefault" },
};

type Expression = { key: string; operator: string; values?: string[] };
/** The expression of a node affinity that asks for the Proof of a kernel of its own on `runtimeClass`. */
const onProof = (runtimeClass: string, over: Partial<Expression> = {}): Expression => ({
  key: `kernel.proof.jr2.dev.node-restriction.kubernetes.io/${runtimeClass}`,
  operator: "In",
  values: ["own"],
  ...over,
});
/** A required node affinity with one term for each list of expressions. */
const affinity = (...terms: Expression[][]): PodLike["spec"]["affinity"] => ({
  nodeAffinity: {
    requiredDuringSchedulingIgnoredDuringExecution: {
      nodeSelectorTerms: terms.map((matchExpressions) => ({ matchExpressions })),
    },
  },
});

/** A Sandbox's pod with the Docker daemon, in the form that the operator composes: on a RuntimeClass, and held to the nodes
 * with the Proof of a kernel of its own there. */
export function daemonPod(runtimeClassName?: string, role = "sandbox"): PodLike {
  return {
    metadata: { name: "p", labels: { "jr2.dev/role": role, "jr2.dev/pair": "p" } },
    spec: {
      ...(runtimeClassName ? { runtimeClassName, affinity: affinity([onProof(runtimeClassName)]) } : {}),
      securityContext: { runAsNonRoot: true, fsGroup: 2000, seccompProfile: { type: "RuntimeDefault" } } as never,
      volumes: [{ name: "work", emptyDir: {} }],
      initContainers: [{ name: "jr2-install", securityContext: { ...RESTRICTED_SC } }],
      containers: [
        { name: "sandbox", securityContext: { ...RESTRICTED_SC } },
        {
          name: "dockerd",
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

/** The daemon's pod on kata-jr2, with `change` made to it. */
function onKata(change: (pod: PodLike) => void): PodLike {
  const pod = daemonPod("kata-jr2");
  change(pod);
  return pod;
}
const dockerd = (pod: PodLike) => pod.spec.containers.find((c) => c.name === "dockerd")!;

/** What `restrictedViolations` says of the daemon's container when the pod is not the exempt one. */
export const DAEMON_REFUSED = [
  "container dockerd: privileged",
  "container dockerd: allowPrivilegeEscalation",
  "container dockerd: capabilities",
  "container dockerd: runAsNonRoot",
  "container dockerd: runAsUser",
  "container dockerd: seccompProfile",
];
/** The pod that the operator composes for a Sandbox with Docker access: a test of the operator writes the file
 * (packages/operator/internal/workspace/restrictedcel_test.go) and fails when it composes another one. */
const COMPOSED = JSON.parse(
  readFileSync(new URL("../../testdata/sandbox-docker.pod.json", import.meta.url), "utf8"),
) as PodLike;
/** The composed pod with another node affinity. */
const composedWith = (over: PodLike["spec"]["affinity"]): PodLike => ({
  ...COMPOSED,
  spec: { ...COMPOSED.spec, affinity: over },
});

export type RestrictedCase = {
  name: string;
  pod: PodLike;
  violations: string[];
};

/** Each case: a pod, and the lines of `restrictedViolations` for it. */
export const RESTRICTED_CASES: RestrictedCase[] = [
  { name: "the daemon's pod on kata-jr2", pod: daemonPod("kata-jr2"), violations: [] },
  // The two conditions of the exempt daemon: a RuntimeClass, and the affinity to its Proof of the kernel.
  { name: "the pod that the operator composes for a Sandbox with Docker access", pod: COMPOSED, violations: [] },
  {
    name: "the daemon's pod on another RuntimeClass, with the affinity to the Proof of that one",
    pod: daemonPod("other.example"),
    violations: [],
  },
  {
    name: "the composed pod on another RuntimeClass than the one of its Proof",
    pod: { ...COMPOSED, spec: { ...COMPOSED.spec, runtimeClassName: "other" } },
    violations: DAEMON_REFUSED,
  },
  { name: "the daemon's pod with no RuntimeClass", pod: daemonPod(), violations: DAEMON_REFUSED },
  {
    name: "the daemon's pod with no RuntimeClass and the affinity to the Proof of one",
    pod: { ...daemonPod(), spec: { ...daemonPod().spec, affinity: affinity([onProof("kata-jr2")]) } },
    violations: DAEMON_REFUSED,
  },
  {
    name: "the daemon's pod with an empty RuntimeClass, and the affinity to a Proof with no name",
    pod: { ...daemonPod(), spec: { ...daemonPod().spec, runtimeClassName: "", affinity: affinity([onProof("")]) } },
    violations: DAEMON_REFUSED,
  },
  { name: "a pod of another role on kata-jr2", pod: daemonPod("kata-jr2", "custodian"), violations: DAEMON_REFUSED },
  { name: "the composed pod with no affinity", pod: composedWith(undefined), violations: DAEMON_REFUSED },
  { name: "a required node affinity with no term", pod: composedWith(affinity()), violations: DAEMON_REFUSED },
  { name: "a term with no expression", pod: composedWith(affinity([])), violations: DAEMON_REFUSED },
  {
    name: "a second term with no Proof",
    pod: composedWith(affinity([onProof("kata-jr2")], [{ key: "pool", operator: "In", values: ["a"] }])),
    violations: DAEMON_REFUSED,
  },
  {
    name: "two terms, each with the Proof",
    pod: composedWith(affinity([onProof("kata-jr2")], [{ key: "pool", operator: "Exists" }, onProof("kata-jr2")])),
    violations: [],
  },
  {
    name: "the Proof of another RuntimeClass",
    pod: composedWith(affinity([onProof("other")])),
    violations: DAEMON_REFUSED,
  },
  {
    name: "a second term with the Proof of another RuntimeClass",
    pod: composedWith(affinity([onProof("kata-jr2")], [onProof("other")])),
    violations: DAEMON_REFUSED,
  },
  {
    name: "a term with a field and no expression",
    pod: composedWith({
      nodeAffinity: {
        requiredDuringSchedulingIgnoredDuringExecution: {
          nodeSelectorTerms: [{ matchFields: [{ key: "metadata.name", operator: "In", values: ["a"] }] }],
        },
      },
    } as never),
    violations: DAEMON_REFUSED,
  },
  {
    name: "the Proof with the value of a lower Level",
    pod: composedWith(affinity([onProof("kata-jr2", { values: ["node"] })])),
    violations: DAEMON_REFUSED,
  },
  {
    name: "the Proof with the operator NotIn",
    pod: composedWith(affinity([onProof("kata-jr2", { operator: "NotIn" })])),
    violations: DAEMON_REFUSED,
  },
  {
    name: "the Proof with the operator Exists",
    pod: composedWith(affinity([onProof("kata-jr2", { operator: "Exists", values: undefined })])),
    violations: DAEMON_REFUSED,
  },
  {
    name: "the Proof with a second value",
    pod: composedWith(affinity([onProof("kata-jr2", { values: ["own", "node"] })])),
    violations: DAEMON_REFUSED,
  },
  {
    name: "a preferred node affinity to the Proof",
    pod: composedWith({
      nodeAffinity: {
        preferredDuringSchedulingIgnoredDuringExecution: [
          { weight: 100, preference: { matchExpressions: [onProof("kata-jr2")] } },
        ],
      },
    } as never),
    violations: DAEMON_REFUSED,
  },
  // What acts on the node, outside the VM, is judged for the daemon's container too.
  {
    name: "a hostPort of dockerd",
    pod: onKata((p) => (dockerd(p).ports = [{ hostPort: 2375 }])),
    violations: ["container dockerd: hostPorts and hosts of probes"],
  },
  {
    name: "the host of a probe of dockerd",
    pod: onKata((p) => (dockerd(p).livenessProbe = { httpGet: { host: "10.0.0.1" } })),
    violations: ["container dockerd: hostPorts and hosts of probes"],
  },
  {
    name: "the host of a lifecycle hook of dockerd",
    pod: onKata((p) => (dockerd(p).lifecycle = { preStop: { tcpSocket: { host: "10.0.0.1" } } })),
    violations: ["container dockerd: hostPorts and hosts of probes"],
  },
  {
    name: "seLinuxOptions of dockerd",
    pod: onKata((p) => (dockerd(p).securityContext!.seLinuxOptions = { type: "spc_t" })),
    violations: ["container dockerd: seLinuxOptions and hostProcess"],
  },
  {
    name: "an seLinuxOptions type that restricted admits, on dockerd",
    pod: onKata((p) => (dockerd(p).securityContext!.seLinuxOptions = { type: "container_t" })),
    violations: [],
  },
  {
    name: "windowsOptions.hostProcess of dockerd",
    pod: onKata((p) => (dockerd(p).securityContext!.windowsOptions = { hostProcess: true })),
    violations: ["container dockerd: seLinuxOptions and hostProcess"],
  },
  // An ephemeral container is judged as each other container, and is never the exempt daemon.
  {
    name: "a privileged ephemeral container",
    pod: onKata((p) => (p.spec.ephemeralContainers = [{ name: "debug", securityContext: { privileged: true } }])),
    violations: [
      "container debug: privileged",
      "container debug: allowPrivilegeEscalation",
      "container debug: capabilities",
    ],
  },
  {
    name: "an ephemeral container that meets restricted",
    pod: onKata((p) => (p.spec.ephemeralContainers = [{ name: "debug", securityContext: { ...RESTRICTED_SC } }])),
    violations: [],
  },
  {
    name: "an ephemeral container named dockerd on kata-jr2",
    pod: onKata((p) => {
      p.spec.containers = p.spec.containers.filter((c) => c.name !== "dockerd");
      p.spec.ephemeralContainers = [
        { name: "dockerd", securityContext: { ...RESTRICTED_SC, privileged: true, runAsUser: 0 } },
      ];
    }),
    violations: ["container dockerd: privileged", "container dockerd: runAsUser"],
  },
  {
    // runAsNonRoot and the seccomp profile come from the pod's securityContext.
    name: "an ephemeral container with no securityContext",
    pod: onKata((p) => (p.spec.ephemeralContainers = [{ name: "debug" }])),
    violations: ["container debug: allowPrivilegeEscalation", "container debug: capabilities"],
  },
  {
    name: "a privileged init container of the daemon's pod",
    pod: onKata((p) => (p.spec.initContainers![0]!.securityContext!.privileged = true)),
    violations: ["container jr2-install: privileged"],
  },
  {
    name: "a capability SYS_ADMIN",
    pod: onKata((p) => (p.spec.containers[0]!.securityContext!.capabilities = { drop: ["ALL"], add: ["SYS_ADMIN"] })),
    violations: ["container sandbox: capabilities"],
  },
  {
    name: "procMount Unmasked",
    pod: onKata((p) => (p.spec.containers[0]!.securityContext!.procMount = "Unmasked")),
    violations: ["container sandbox: securityContext"],
  },
  {
    name: "runAsNonRoot false on a container",
    pod: onKata((p) => (p.spec.containers[0]!.securityContext!.runAsNonRoot = false)),
    violations: ["container sandbox: runAsNonRoot"],
  },
  {
    name: "seccomp Unconfined on a container",
    pod: onKata((p) => (p.spec.containers[0]!.securityContext!.seccompProfile = { type: "Unconfined" })),
    violations: ["container sandbox: seccompProfile"],
  },
  {
    name: "the host of a startup probe of dockerd",
    pod: onKata((p) => (dockerd(p).startupProbe = { tcpSocket: { host: "10.0.0.1" } })),
    violations: ["container dockerd: hostPorts and hosts of probes"],
  },
  {
    name: "an seLinuxOptions user on dockerd",
    pod: onKata((p) => (dockerd(p).securityContext!.seLinuxOptions = { user: "system_u" })),
    violations: ["container dockerd: seLinuxOptions and hostProcess"],
  },
  {
    name: "an ephemeral container with seLinuxOptions",
    pod: onKata(
      (p) =>
        (p.spec.ephemeralContainers = [
          { name: "debug", securityContext: { ...RESTRICTED_SC, seLinuxOptions: { user: "root" } } },
        ]),
    ),
    violations: ["container debug: seLinuxOptions and hostProcess"],
  },
];
