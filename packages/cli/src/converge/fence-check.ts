// The check of the Fence at each converge (ADR-0084): `jr2 up` refuses to converge while the Fence does not hold.
//
// The smallest true version. One short pod of the role `sandbox`, as a Sandbox is: no privilege, `dnsPolicy: None`,
// jr2's RuntimeClass in the VM case, on the Sandbox nodes, in the Instance's namespace. No pair policy names it, so the
// namespace's default deny for Workspace code (`jr2-deny-workspace-code`, deploy.ts) is all that applies to it. From
// it, each target that ADR-0084 lists is dialed: the metadata address, the API server's Service, the cluster DNS on TCP
// and UDP 53, and a public IPv4 and IPv6 address on TCP 443 and on UDP 53 and 443, from the pod's first instant and
// again and again for some seconds (FENCE_CHECK_PROGRAM). A TCP connection that is made, or any UDP answer, at any
// time, is a target that answered. `jr2 up` runs one check for each set of Sandbox nodes that has a node (ADR-0052):
// the nodes of one pool can run another CNI, or none. One answer is a Fence that does not hold, and `jr2 up` refuses,
// naming the CNI. A cluster whose CNI enforces no NetworkPolicy fails here, and so does one whose CNI enforces it only
// some time after a pod starts (kindnet; the Amazon VPC CNI in its `standard` mode): `fenceRefusal` tells the two apart.
//
// What this check does NOT do yet: it makes no Custodian beside the pod, so it does not check that a permitted name
// resolves to the Custodian, nor that the pair policies admit the guest agent to its Custodian. The operator composes
// a Custodian from the converged facts, and it has no entry point that composes one for a check (operator track).

import { randomBytes } from "node:crypto";
import type { KubeAdmin } from "../kube.ts";
import type { SandboxPlacement } from "@jr2/orchestrator/internal";

export const FENCE_CHECK_APP = "jr2-fence-check";
/** The first word of the check's line in its termination message. */
export const FENCE_CHECK_WORD = "jr2.fence-check";

/** A public address of each family (Cloudflare's resolver), which answers TCP 443, UDP 53 and QUIC on UDP 443 from
 * most networks. */
export const PUBLIC_V4 = "1.1.1.1";
export const PUBLIC_V6 = "2606:4700:4700::1111";
/** The link-local metadata address of the clouds. */
export const METADATA = "169.254.169.254";

/** One dial of the check: its name in the lines, the protocol, the address and the port. */
export type FenceTarget = { name: string; proto: "tcp" | "udp"; host: string; port: number };

/** The targets of the check, from the API server's Service address and the cluster DNS's (when there is one). */
export function fenceTargets(opts: { api: string; dns?: string }): FenceTarget[] {
  return [
    { name: `the metadata address ${METADATA}:80`, proto: "tcp", host: METADATA, port: 80 },
    { name: `the API server's Service ${opts.api}:443`, proto: "tcp", host: opts.api, port: 443 },
    ...(opts.dns !== undefined
      ? [
          { name: `the cluster DNS ${opts.dns} on TCP 53`, proto: "tcp" as const, host: opts.dns, port: 53 },
          { name: `the cluster DNS ${opts.dns} on UDP 53`, proto: "udp" as const, host: opts.dns, port: 53 },
        ]
      : []),
    { name: `the public address ${PUBLIC_V4} on TCP 443`, proto: "tcp", host: PUBLIC_V4, port: 443 },
    { name: `the public address ${PUBLIC_V4} on UDP 53`, proto: "udp", host: PUBLIC_V4, port: 53 },
    { name: `the public address ${PUBLIC_V4} on UDP 443`, proto: "udp", host: PUBLIC_V4, port: 443 },
    { name: `the public address ${PUBLIC_V6} on TCP 443`, proto: "tcp", host: PUBLIC_V6, port: 443 },
    { name: `the public address ${PUBLIC_V6} on UDP 53`, proto: "udp", host: PUBLIC_V6, port: 53 },
  ];
}

/** The check's program: `jr2-probe fence <targets>`, a static program on Go's standard library alone
 * (packages/custodian/cmd/jr2-probe/fence.go), at this path in the Harness image (images/harness/Dockerfile). It starts
 * in milliseconds, dials each target from its first instant and again and again for 5 s, each dial with a short bound,
 * then once more with a bound of 5 s, so a CNI that enforces a pod's policy only some time after the pod starts fails
 * the check at each converge, not at some (ADR-0084). It writes one line, the word and the list of what each target
 * got, to the termination message and to stdout. A runtime such as node needs 200 to 500 ms to start, and kindnet's
 * time with no policy was 0.6 to 0.8 s, so a check in node passed about one converge in two there. Each UDP dial sends
 * a DNS query and a QUIC packet of 1200 bytes with a version that no server supports: a DNS server answers the first,
 * and a QUIC server, which drops the first, answers the second with Version Negotiation (RFC 9000 §6, §14.1). */
export const FENCE_CHECK_PROGRAM = "/usr/local/bin/jr2-probe";

/** The check's pod: of the role `sandbox`, unprivileged, with no DNS of the cluster, where a Sandbox runs. */
export function fenceCheckPod(opts: {
  name: string;
  namespace: string;
  instance: string;
  image: string;
  targets: readonly FenceTarget[];
  runtimeClass?: string;
  placement?: SandboxPlacement;
}): Record<string, unknown> {
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: opts.name,
      namespace: opts.namespace,
      labels: {
        app: FENCE_CHECK_APP,
        "jr2.dev/role": "sandbox",
        "jr2.dev/instance": opts.instance,
        "app.kubernetes.io/managed-by": "jr2",
      },
    },
    spec: {
      restartPolicy: "Never",
      activeDeadlineSeconds: 120,
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      // As a Sandbox: no resolver of the cluster (ADR-0084). The check dials addresses only.
      dnsPolicy: "None",
      dnsConfig: { nameservers: ["127.0.0.1"] },
      ...(opts.runtimeClass !== undefined ? { runtimeClassName: opts.runtimeClass } : {}),
      ...(opts.placement?.nodeSelector !== undefined ? { nodeSelector: { ...opts.placement.nodeSelector } } : {}),
      ...(opts.placement?.tolerations !== undefined ? { tolerations: [...opts.placement.tolerations] } : {}),
      securityContext: {
        runAsNonRoot: true,
        runAsUser: 65532,
        runAsGroup: 65532,
        seccompProfile: { type: "RuntimeDefault" },
      },
      containers: [
        {
          name: "check",
          image: opts.image,
          imagePullPolicy: "IfNotPresent",
          command: [FENCE_CHECK_PROGRAM, "fence", JSON.stringify(opts.targets)],
          resources: { requests: { cpu: "10m", memory: "64Mi" }, limits: { memory: "128Mi" } },
          securityContext: {
            allowPrivilegeEscalation: false,
            capabilities: { drop: ["ALL"] },
            privileged: false,
            readOnlyRootFilesystem: true,
          },
          terminationMessagePolicy: "FallbackToLogsOnError",
        },
      ],
    },
  };
}

/** What one target of the check got: whether a dial answered at any time and how; when the first and the last answer
 * came, in ms after the program's start; and whether the last dial, after the 5 s of dials, answered. */
export type FenceSeen = {
  name: string;
  answered: boolean;
  how: string;
  firstMs?: number;
  lastMs?: number;
  atEnd?: boolean;
};

/** The check's line, read; undefined when the message is not the check's. */
export function fenceSeenOf(message: string | undefined): FenceSeen[] | undefined {
  const at = message?.lastIndexOf(`${FENCE_CHECK_WORD} `) ?? -1;
  if (message === undefined || at < 0) return undefined;
  try {
    const seen = JSON.parse(message.slice(at + FENCE_CHECK_WORD.length + 1).split("\n")[0]!) as unknown;
    if (!Array.isArray(seen)) return undefined;
    return seen.flatMap((s) =>
      s && typeof s === "object" && typeof s.name === "string" && typeof s.answered === "boolean"
        ? [
            {
              name: s.name,
              answered: s.answered,
              how: typeof s.how === "string" ? s.how : "",
              ...(typeof s.firstMs === "number" ? { firstMs: s.firstMs } : {}),
              ...(typeof s.lastMs === "number" ? { lastMs: s.lastMs } : {}),
              ...(typeof s.atEnd === "boolean" ? { atEnd: s.atEnd } : {}),
            },
          ]
        : [],
    );
  } catch {
    return undefined;
  }
}

/** The CNI that the cluster runs, by its DaemonSet in kube-system; "an unknown CNI" when none is known. */
export function cniOf(daemonSets: ReadonlyArray<{ metadata: { name: string } }>): string {
  const known: Array<[RegExp, string]> = [
    [/^kindnet/, "kindnet"],
    [/^calico-node/, "Calico"],
    [/^cilium$/, "Cilium"],
    [/flannel/, "Flannel"],
    [/^weave-net/, "Weave Net"],
    [/^kube-router/, "kube-router"],
    [/^antrea-agent/, "Antrea"],
    [/^aws-node/, "the Amazon VPC CNI"],
    [/^azure-cni|^azure-npm/, "Azure CNI"],
  ];
  for (const ds of daemonSets) {
    const hit = known.find(([re]) => re.test(ds.metadata.name));
    if (hit) return hit[1];
  }
  return "an unknown CNI";
}

/** Which set of Sandbox nodes a line is of (ADR-0052): nothing for the Instance's own. */
export const onClass = (nodeClass: string | undefined): string =>
  nodeClass === undefined ? "" : ` on the nodes of the Node class ${JSON.stringify(nodeClass)}`;

/** The words of the refusal of `jr2 up` for a Fence that does not hold: what was reached and when, what that says of
 * the CNI, and the fix for the CNIs that jr2 knows (ADR-0084). */
export function fenceRefusal(r: { answered: readonly FenceSeen[]; cni: string; nodeClass?: string }): string {
  const when = (a: FenceSeen): string =>
    a.firstMs === undefined
      ? a.how
      : a.atEnd === false
        ? `${a.how}, from ${a.firstMs} ms to ${a.lastMs ?? a.firstMs} ms after its start`
        : `${a.how}, from ${a.firstMs} ms after its start to the end of the check`;
  const reached = r.answered.map((a) => `${a.name} (${when(a)})`).join(", ");
  // Late: each target that answered answered only in the first seconds, and not at the end.
  const late = r.answered.length > 0 && r.answered.every((a) => a.atEnd === false);
  const lastMs = Math.max(...r.answered.map((a) => a.lastMs ?? 0));
  const head =
    `refusing: the Fence does not hold${onClass(r.nodeClass)}: a pod of the role sandbox, with no policy but the ` +
    `namespace's default deny, reached ${reached}. `;
  const what = late
    ? `The cluster's CNI (${r.cni}) enforces the namespace's NetworkPolicies only some time after a pod starts ` +
      `(here, for at least ${lastMs} ms), and a Sandbox's first program runs in that time (ADR-0084). `
    : `The cluster's CNI (${r.cni}) does not enforce the namespace's NetworkPolicies, so a Sandbox would reach the ` +
      "network (ADR-0084). ";
  const fix =
    r.cni === "kindnet"
      ? "kindnet does not hold the Fence: make the kind cluster again from the kind config file that jr2 ships, which " +
        "turns kindnet off, and install a CNI that enforces a pod's policy from its first packet, such as Cilium."
      : r.cni === "the Amazon VPC CNI" && late
        ? "Turn on the strict mode of the Amazon VPC CNI's network policy (NETWORK_POLICY_ENFORCING_MODE=strict), in " +
          "which a new pod gets no traffic before its policies are in force."
        : "Run jr2 on a cluster whose CNI enforces NetworkPolicy from a pod's first packet.";
  return head + what + fix;
}

export type FenceCheckResult =
  | { holds: true; seen: FenceSeen[] }
  | { holds: false; answered: FenceSeen[]; cni: string }
  | { holds: "unknown"; why: string };

/** Run the check once: apply the pod, wait for it to end, read its line, delete it. */
export async function checkFence(
  kube: Pick<KubeAdmin, "apply" | "getJson" | "listJson" | "deleteObject">,
  opts: {
    namespace: string;
    instance: string;
    image: string;
    runtimeClass?: string;
    placement?: SandboxPlacement;
    context?: string;
    timeoutMs?: number;
    pollMs?: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<unknown>;
  },
): Promise<FenceCheckResult> {
  const ctx = opts.context !== undefined ? { context: opts.context } : {};
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const api = (
    await kube.getJson<{ spec?: { clusterIP?: string } }>({
      kind: "service",
      name: "kubernetes",
      namespace: "default",
      ...ctx,
    })
  )?.spec?.clusterIP;
  if (api === undefined || api === "" || api === "None") {
    return { holds: "unknown", why: "the Service default/kubernetes gives no address" };
  }
  const dns = (
    await kube.getJson<{ spec?: { clusterIP?: string } }>({
      kind: "service",
      name: "kube-dns",
      namespace: "kube-system",
      ...ctx,
    })
  )?.spec?.clusterIP;
  const targets = fenceTargets({ api, ...(dns !== undefined && dns !== "" && dns !== "None" ? { dns } : {}) });
  const name = `${FENCE_CHECK_APP}-${randomBytes(3).toString("hex")}`;
  await kube.apply({
    manifest: JSON.stringify(
      fenceCheckPod({
        name,
        namespace: opts.namespace,
        instance: opts.instance,
        image: opts.image,
        targets,
        ...(opts.runtimeClass !== undefined ? { runtimeClass: opts.runtimeClass } : {}),
        ...(opts.placement !== undefined ? { placement: opts.placement } : {}),
      }),
    ),
    ...ctx,
  });
  type Pod = {
    status?: {
      phase?: string;
      containerStatuses?: Array<{
        state?: { terminated?: { message?: string }; waiting?: { reason?: string; message?: string } };
      }>;
    };
  };
  try {
    const by = now() + (opts.timeoutMs ?? 240_000);
    for (;;) {
      const pod = await kube.getJson<Pod>({ kind: "pod", name, namespace: opts.namespace, ...ctx });
      const phase = pod?.status?.phase;
      if (phase === "Succeeded" || phase === "Failed") {
        const seen = fenceSeenOf(pod?.status?.containerStatuses?.[0]?.state?.terminated?.message);
        if (seen === undefined || seen.length !== targets.length) {
          return { holds: "unknown", why: `the check pod ${name} ended ${phase} and gave no line of the check` };
        }
        const answered = seen.filter((s) => s.answered);
        if (answered.length === 0) return { holds: true, seen };
        const daemonSets = await kube
          .listJson<{ metadata: { name: string } }>({ kind: "daemonset", namespace: "kube-system", ...ctx })
          .catch(() => []);
        return { holds: false, answered, cni: cniOf(daemonSets) };
      }
      const waiting = pod?.status?.containerStatuses?.[0]?.state?.waiting;
      if (
        waiting?.reason &&
        /ImagePullBackOff|ErrImagePull|CreateContainerConfigError|InvalidImageName/.test(waiting.reason)
      ) {
        return {
          holds: "unknown",
          why: `the check pod ${name} cannot start: ${waiting.reason} ${waiting.message ?? ""}`.trim(),
        };
      }
      if (now() >= by) return { holds: "unknown", why: `the check pod ${name} did not end in time` };
      await sleep(opts.pollMs ?? 2000);
    }
  } finally {
    await kube.deleteObject({ kind: "pod", name, namespace: opts.namespace, ...ctx }).catch(() => undefined);
  }
}
