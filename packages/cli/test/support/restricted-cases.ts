// The cases of the rule of `jr2-sandbox-privileged` (ADR-0085): each pod, and what `restrictedViolations` refuses in
// it. The CEL of the policy (RESTRICTED_CEL) holds the same checks: a test of docker-guard.test.ts writes the policy's CEL
// and these cases to packages/cli/testdata/restricted-cel.cases.json, and a Go test of the operator
// (internal/workspace/restrictedcel_test.go) runs each case through that CEL with the API server's CEL library.

import type { PodLike } from "../../src/converge/pod-security.ts";

type Sc = NonNullable<PodLike["spec"]["containers"][number]["securityContext"]>;

/** A container's security context that meets `restricted`. */
export const RESTRICTED_SC: Sc = {
  runAsNonRoot: true,
  allowPrivilegeEscalation: false,
  capabilities: { drop: ["ALL"] },
  seccompProfile: { type: "RuntimeDefault" },
};

/** A Sandbox's pod with the Docker daemon, as the operator composes it
 * (packages/operator/internal/workspace compose.go). */
export function daemonPod(runtimeClassName?: string, role = "sandbox"): PodLike {
  return {
    metadata: { name: "p", labels: { "jr2.dev/role": role, "jr2.dev/pair": "p" } },
    spec: {
      ...(runtimeClassName ? { runtimeClassName } : {}),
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

/** Each case: a pod, and the lines of `restrictedViolations` for it. */
export const RESTRICTED_CASES: Array<{ name: string; pod: PodLike; violations: string[] }> = [
  { name: "the daemon's pod on kata-jr2", pod: daemonPod("kata-jr2"), violations: [] },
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
