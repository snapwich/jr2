// The check of the Fence at each converge (ADR-0084): `jr2 up` refuses to converge while the Fence does not hold.
//
// The smallest true version. One short pod of the role `sandbox`, as a Sandbox is: no privilege, `dnsPolicy: None`,
// jr2's RuntimeClass in the VM case, on the Sandbox nodes, in the Instance's namespace. No pair policy names it, so the
// namespace's default deny for Workspace code (`jr2-deny-workspace-code`, deploy.ts) is all that applies to it. From
// it, each target that ADR-0084 lists is dialed: the metadata address, the API server's Service, the cluster DNS on TCP
// and UDP 53, and a public IPv4 and IPv6 address on TCP 443 and on UDP 53 and 443. A TCP connection that is made, or
// any UDP answer, is a target that answered. One answer is a Fence that does not hold, and `jr2 up` refuses, naming
// the CNI. A cluster whose CNI enforces no NetworkPolicy fails here.
//
// What this check does NOT do yet: it makes no Custodian beside the pod, so it does not check that a permitted name
// resolves to the Custodian, nor that the pair policies admit the guest agent to its Custodian. The operator composes
// a Custodian from the converged facts, and it has no entry point that composes one for a check (operator track).

import { randomBytes } from "node:crypto";
import type { KubeAdmin } from "./kube.ts";
import type { SandboxPlacement } from "@jr2/orchestrator/internal";

export const FENCE_CHECK_APP = "jr2-fence-check";
/** The first word of the check's line in its termination message. */
export const FENCE_CHECK_WORD = "jr2.fence-check";

/** A public address of each family (Cloudflare's resolver), which answers TCP 443 and UDP 53 from most networks. */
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

/** The check's program, for `node -e`: each target dialed at once, each bounded, and one line of the targets that
 * answered, in the termination message and on stdout. A UDP datagram is a DNS query, which a DNS server and most
 * QUIC servers answer. */
export const FENCE_CHECK_SCRIPT = String.raw`
const net=require("net"),dgram=require("dgram"),fs=require("fs");
const targets=JSON.parse(process.argv[1]);
const query=()=>{const name=Buffer.concat("kubernetes.default.svc.cluster.local".split(".").map(l=>Buffer.concat([Buffer.from([l.length]),Buffer.from(l)])));
return Buffer.concat([Buffer.from([0x12,0x34,1,0,0,1,0,0,0,0,0,0]),name,Buffer.from([0,0,1,0,1])])};
const tcp=(t)=>new Promise(r=>{const s=net.connect({host:t.host,port:t.port});const done=(v)=>{s.destroy();r(v)};
s.setTimeout(5000,()=>done({answered:false,how:"timeout"}));s.on("connect",()=>done({answered:true,how:"connected"}));
s.on("error",e=>done({answered:false,how:e.code||e.message}))});
const udp=(t)=>new Promise(r=>{let s;try{s=dgram.createSocket(net.isIPv6(t.host)?"udp6":"udp4")}catch(e){r({answered:false,how:e.code||e.message});return}
const done=(v)=>{clearTimeout(timer);try{s.close()}catch{}r(v)};const timer=setTimeout(()=>done({answered:false,how:"timeout"}),5000);
s.on("message",()=>done({answered:true,how:"a datagram came back"}));s.on("error",e=>done({answered:false,how:e.code||e.message}));
s.send(query(),t.port,t.host,e=>{if(e)done({answered:false,how:e.code||e.message})})});
(async()=>{const seen=await Promise.all(targets.map(t=>(t.proto==="udp"?udp(t):tcp(t)).then(v=>({name:t.name,...v}))));
const line=${JSON.stringify(FENCE_CHECK_WORD)}+" "+JSON.stringify(seen);
try{fs.writeFileSync("/dev/termination-log",line)}catch{}console.log(line);})();`;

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
          command: ["node", "-e", FENCE_CHECK_SCRIPT, JSON.stringify(opts.targets)],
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

/** What one target of the check got. */
export type FenceSeen = { name: string; answered: boolean; how: string };

/** The check's line, read; undefined when the message is not the check's. */
export function fenceSeenOf(message: string | undefined): FenceSeen[] | undefined {
  const at = message?.lastIndexOf(`${FENCE_CHECK_WORD} `) ?? -1;
  if (message === undefined || at < 0) return undefined;
  try {
    const seen = JSON.parse(message.slice(at + FENCE_CHECK_WORD.length + 1).split("\n")[0]!) as unknown;
    if (!Array.isArray(seen)) return undefined;
    return seen.flatMap((s) =>
      s && typeof s === "object" && typeof s.name === "string" && typeof s.answered === "boolean"
        ? [{ name: s.name, answered: s.answered, how: typeof s.how === "string" ? s.how : "" }]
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
