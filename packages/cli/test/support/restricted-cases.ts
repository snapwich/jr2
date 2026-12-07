// The cases of the rule of `jr2-sandbox-privileged` (ADR-0085): each pod, and what `restrictedViolations` refuses in
// it. The CEL of the policy (RESTRICTED_CEL) holds the same checks; a reader can run these pods through it, and through
// Pod Security `restricted` itself, with a CEL evaluator of the API server's library.

import type { PodLike } from "../../src/pod-security.ts";

type Sc = NonNullable<PodLike["spec"]["containers"][number]["securityContext"]>;

/** A container's security context that meets `restricted`. */
export const RESTRICTED_SC: Sc = {
  runAsNonRoot: true,
  allowPrivilegeEscalation: false,
  capabilities: { drop: ["ALL"] },
  seccompProfile: { type: "RuntimeDefault" },
};

/** A Sandbox's pod with the Docker daemon, as the operator composes it (operator/internal/workspace compose.go). */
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

/** Each case: a pod, and the lines of `restrictedViolations` for it. */
export const RESTRICTED_CASES: Array<{ name: string; pod: PodLike; violations: string[] }> = [
  { name: "the daemon's pod on kata-jr2", pod: daemonPod("kata-jr2"), violations: [] },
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
];
