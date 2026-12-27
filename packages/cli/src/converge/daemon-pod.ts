// The pod of a Trial in the place of a Sandbox with Docker access (ADR-0085, ADR-0089): its one container has the name and
// the security context of the Docker daemon's, privileged and root. The admission policy `jr2-sandbox-privileged` admits
// such a container only in a Sandbox's pod that names a RuntimeClass and is held by its node affinity to the nodes with the
// Proof of a kernel of its own on it. So the Trials run it in a namespace that the command made with the
// label of an Instance, where that policy judges it as it judges a live one. The kubelet judges the affinity also of a pod
// with a `nodeName`, so the node must have that Proof before the pod (trials.ts).

import { DOCKERD_CONTAINER } from "@jr2/orchestrator/internal";
import { KIT_POD_SIZES, LABEL_ROLE, LABEL_TRIAL } from "./deploy.ts";
import { ROLE_SANDBOX } from "./pod-security.ts";
import { proofLabel, PROVEN_LEVELS } from "./proofs.ts";
import { onRuntimeClass, POD_WAIT_MS, type Json } from "./short-pods.ts";

const POD_SECURITY = { runAsNonRoot: true, fsGroup: 2000, seccompProfile: { type: "RuntimeDefault" } };
const DAEMON_SECURITY = {
  privileged: true,
  runAsUser: 0,
  runAsNonRoot: false,
  seccompProfile: { type: "Unconfined" },
};

/** The node affinity that the policy asks of the daemon's pod: the nodes with the Proof of a kernel of its own on
 * `runtimeClass`, as the operator composes it (packages/operator/internal/workspace/proofs.go). */
const onKernelProof = (runtimeClass: string): Json => ({
  affinity: {
    nodeAffinity: {
      requiredDuringSchedulingIgnoredDuringExecution: {
        nodeSelectorTerms: [
          {
            matchExpressions: [
              { key: proofLabel("kernel", runtimeClass), operator: "In", values: [...PROVEN_LEVELS.kernel] },
            ],
          },
        ],
      },
    },
  },
});

/** The pod of a dry run, in `namespace`: a Sandbox's pod (its label `jr2.dev/role`) with the Docker daemon's container
 * as the operator composes it (privileged, root, seccomp `Unconfined`) and the security context of the pod that the
 * operator gives a Sandbox, on the RuntimeClass `runtimeClassName` or on none, and held to the nodes with the Proof of a
 * kernel of its own on `provenOn` or to none. It has no controller owner, so jr2-sandbox-created-once, which judges only a
 * pod of an agent-sandbox Sandbox, does not judge it, and jr2-repo-gate judges only a write through pods/status. */
export function daemonProbePod(namespace: string, opts: { runtimeClassName?: string; provenOn?: string }): Json {
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: { name: "jr2-docker-check", namespace, labels: { [LABEL_ROLE]: ROLE_SANDBOX } },
    spec: {
      automountServiceAccountToken: false,
      ...(opts.runtimeClassName ? { runtimeClassName: opts.runtimeClassName } : {}),
      ...(opts.provenOn ? onKernelProof(opts.provenOn) : {}),
      securityContext: POD_SECURITY,
      containers: [
        {
          name: DOCKERD_CONTAINER,
          image: "registry.k8s.io/pause:3.10",
          resources: { requests: { cpu: "1m", memory: "1Mi" }, limits: { cpu: "1m", memory: "1Mi" } },
          securityContext: DAEMON_SECURITY,
        },
      ],
    },
  };
}

/** The pod of a Trial that runs `command` of the operator image as the daemon's container, on one node, with an emptyDir at
 * `dataDir` as Docker's data has one. */
export function daemonTrialPod(opts: {
  app: string;
  name: string;
  namespace: string;
  node: string;
  image: string;
  runtimeClass: string;
  command: readonly string[];
  dataDir?: string;
}): Json {
  const size = KIT_POD_SIZES.guestTrial;
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: opts.name,
      namespace: opts.namespace,
      labels: {
        app: opts.app,
        [LABEL_ROLE]: ROLE_SANDBOX,
        [LABEL_TRIAL]: opts.app,
        "app.kubernetes.io/managed-by": "jr2",
      },
      annotations: { "jr2.dev/node": opts.node },
    },
    spec: {
      nodeName: opts.node,
      ...onRuntimeClass(opts.runtimeClass),
      ...onKernelProof(opts.runtimeClass),
      restartPolicy: "Never",
      activeDeadlineSeconds: POD_WAIT_MS / 1000,
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      tolerations: [{ operator: "Exists" }],
      securityContext: POD_SECURITY,
      containers: [
        {
          name: DOCKERD_CONTAINER,
          image: opts.image,
          imagePullPolicy: "IfNotPresent",
          command: [...opts.command],
          terminationMessagePolicy: "FallbackToLogsOnError",
          resources: { requests: { ...size.requests }, limits: { ...size.limits } },
          securityContext: DAEMON_SECURITY,
          ...(opts.dataDir !== undefined ? { volumeMounts: [{ name: "data", mountPath: opts.dataDir }] } : {}),
        },
      ],
      ...(opts.dataDir !== undefined ? { volumes: [{ name: "data", emptyDir: {} }] } : {}),
    },
  };
}
