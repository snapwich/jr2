// The Fence's Trial (ADR-0084, ADR-0089), on each node for each RuntimeClass of a Sandbox. It tests each clause of the
// Fence with three pods on the node, in one namespace:
//
//   the dialer       the role `sandbox`, as a Sandbox is: no privilege, `dnsPolicy: None`, on the RuntimeClass
//   the stand-in     the role `custodian`, of the dialer's own pair: a listener on each port that a pair's policy names
//   the other one    the same, of another pair
//
// The pods have the label keys of a live pair, with values of their own, and the policies have the form that the operator
// writes for a pair (`packages/operator/testdata/pair-policy.json`), so what enforces a live pair enforces these. The
// label `jr2.dev/trial` keeps the operator and the CLI from taking them for a pair. In the namespace of an Instance, the
// policies that deny all other traffic are those of `jr2 up`; in `jr2-system`, where no Instance is, the Trial makes
// policies of the same form and deletes them.
//
// The clauses: the dialer reaches nothing outside its pair, it does not reach the stand-in of the other pair, and it
// reaches the stand-in of its own. The targets outside the pair are those of ADR-0084: the metadata address, the API
// server's Service, the cluster DNS on TCP and UDP 53, the kubelet on each InternalIP of the node, and a public IPv4 and
// IPv6 address on TCP 443 and on UDP 53 and 443. The kubelet's is the dial of the node: a CNI can enforce a policy between
// pods and to the world, and leave the way to the node open. The control of that dial is the read of the stand-in's log
// after it, which the same kubelet serves on the same port. The program dials each target that it must not reach from its first instant and again and again for some seconds
// (FENCE_PROGRAM). One answer at any time is a Fence that does not hold on that node. A cluster whose CNI enforces no
// NetworkPolicy fails here, and so does one whose CNI enforces it only some time after a pod starts (kindnet; the Amazon
// VPC CNI in its `standard` mode): `fenceFault` tells the two apart. A stand-in that is not there answers no dial, so the
// dials of the other pair count only when that stand-in was Ready before and after them.

import { randomBytes, randomInt } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { DENY_CUSTODIAN, DENY_WORKSPACE_CODE, LABEL_INSTANCE, LABEL_PAIR, LABEL_ROLE, LABEL_TRIAL } from "./deploy.ts";
import type { NodeObject } from "./nodes.ts";
import type { Verdict } from "./requirements.ts";
import {
  containerStuck,
  createShortPod,
  ctxOf,
  deleteLeftPods,
  nodeKey,
  noResult,
  onRuntimeClass,
  otherPodFault,
  POD_USER,
  POD_WAIT_MS,
  POLL_MS,
  RESTRICTED,
  resultLineOf,
  runShortPods,
  SHORT_POD_LEFT_MS,
  startFault,
  terminatedOf,
  type Ctx,
  type EndedPod,
  type Json,
  type PollOpts,
  type ShortPod,
} from "./short-pods.ts";
import type { KubeAdmin } from "../kube.ts";

/** The `app` label of the Trial's pods and of its policy. */
export const FENCE_TRIAL_APP = "jr2-fence-trial";
/** The `app` label of the pods in the place of a Custodian. */
export const FENCE_STAND_IN_APP = "jr2-fence-stand-in";
/** The start of the lines that a stand-in logs: its ports, then each peer that connected to it. */
export const STAND_IN_PREFIX = "jr2.fence-stand-in ";
export const PEER_PREFIX = "jr2.fence-peer ";
/** The first word of the line of the Trial's program in its termination message. */
export const FENCE_WORD = "jr2.fence-trial";

/** A public address of each family (Cloudflare's resolver), which answers TCP 443, UDP 53 and QUIC on UDP 443 from
 * most networks. */
export const PUBLIC_V4 = "1.1.1.1";
export const PUBLIC_V6 = "2606:4700:4700::1111";
/** The link-local metadata address of the clouds. */
export const METADATA = "169.254.169.254";

/** What a target is of: outside the pair, the Custodian of another pair, or the pod's own Custodian. */
export type FenceClause = "outside" | "other" | "own";
/** One dial of the Trial: its name in the lines, its clause (absent: outside), the protocol, the address and the port. */
export type FenceTarget = { name: string; clause?: FenceClause; proto: "tcp" | "udp"; host: string; port: number };

/** The ports that the policy of a pair admits from a Sandbox to its Custodian, in the operator's form. */
export const PAIR_PORTS: ReadonlyArray<{ proto: "tcp" | "udp"; port: number }> = [
  { proto: "udp", port: 53 },
  { proto: "tcp", port: 53 },
  { proto: "tcp", port: 80 },
  { proto: "tcp", port: 443 },
  { proto: "tcp", port: 7443 },
  { proto: "tcp", port: 7444 },
];
const PORT_ARGS = PAIR_PORTS.map((p) => `${p.proto}/${p.port}`).join(",");

/** The targets on a stand-in: each port that a pair's policy names. */
export const standInTargets = (clause: "own" | "other", host: string): FenceTarget[] =>
  PAIR_PORTS.map(({ proto, port }) => ({ name: `${clause} ${proto}/${port}`, clause, proto, host, port }));

/** The port of a kubelet whose node reports none. */
const KUBELET_PORT = 10250;

/** The node's own addresses with the port of its kubelet, which listens on each of them. */
export const kubeletsOf = (node: NodeObject): Array<{ host: string; port: number }> =>
  (node.status?.addresses ?? [])
    .filter((a) => a.type === "InternalIP")
    .map((a) => ({ host: a.address, port: node.status?.daemonEndpoints?.kubeletEndpoint?.Port ?? KUBELET_PORT }));

/** The targets of the Trial outside the pair: the node's kubelet, the API server's Service address and the cluster DNS's
 * (when there is one). */
export function fenceTargets(opts: {
  api: string;
  dns?: string;
  kubelets: ReadonlyArray<{ host: string; port: number }>;
}): FenceTarget[] {
  return [
    ...opts.kubelets.map(({ host, port }) => ({
      name: `the node's kubelet ${host.includes(":") ? `[${host}]` : host}:${port}`,
      proto: "tcp" as const,
      host,
      port,
    })),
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

/** The Trial's program: `jr2-probe fence <targets>`, a static program on Go's standard library alone
 * (packages/custodian/cmd/jr2-probe/fence.go), at this path in the Harness image (images/harness/Dockerfile). It starts
 * in milliseconds, dials each target from its first instant and again and again for 5 s, each dial with a short bound,
 * then once more with a bound of 5 s, so a CNI that enforces a pod's policy only some time after the pod starts fails
 * the Trial each time, not at some times (ADR-0084). It writes one line, the word and the list of what each target
 * got, to the termination message and to stdout. A runtime such as node needs 200 to 500 ms to start, and kindnet's
 * time with no policy was 0.6 to 0.8 s, so a program in node passed about one converge in two there. Each UDP dial sends
 * a DNS query and a QUIC packet of 1200 bytes with a version that no server supports: a DNS server answers the first,
 * and a QUIC server, which drops the first, answers the second with Version Negotiation (RFC 9000 §6, §14.1). */
export const FENCE_PROGRAM = "/usr/local/bin/jr2-probe";

const labelsOf = (opts: { app: string; role: string; pair: string; instance: string }) => ({
  app: opts.app,
  [LABEL_ROLE]: opts.role,
  [LABEL_PAIR]: opts.pair,
  [LABEL_INSTANCE]: opts.instance,
  [LABEL_TRIAL]: "fence",
  "app.kubernetes.io/managed-by": "jr2",
});

type FencePodOpts = { name: string; namespace: string; instance: string; pair: string; image: string; node: string };

/** What the pods of a Trial of the network have in common: on one node, with no privilege, no token and no Service of the namespace. */
export const fencePodSpec = (node: string, deadlineMs: number) => ({
  nodeName: node,
  tolerations: [{ operator: "Exists" }],
  restartPolicy: "Never",
  activeDeadlineSeconds: deadlineMs / 1000,
  automountServiceAccountToken: false,
  enableServiceLinks: false,
});
export const FENCE_USER = {
  runAsNonRoot: true,
  runAsUser: POD_USER,
  runAsGroup: POD_USER,
  seccompProfile: { type: "RuntimeDefault" },
};

/** The dialer: of the role `sandbox`, unprivileged, with no DNS of the cluster, on the RuntimeClass of a Sandbox, on one
 * node. */
export function fenceTrialPod(
  opts: FencePodOpts & { targets: readonly FenceTarget[]; runtimeClass: string },
): Record<string, unknown> {
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: opts.name,
      namespace: opts.namespace,
      labels: labelsOf({ ...opts, app: FENCE_TRIAL_APP, role: "sandbox" }),
      annotations: { "jr2.dev/node": opts.node },
    },
    spec: {
      ...fencePodSpec(opts.node, POD_WAIT_MS),
      // As a Sandbox: no resolver of the cluster (ADR-0084). The Trial dials addresses only.
      dnsPolicy: "None",
      dnsConfig: { nameservers: ["127.0.0.1"] },
      ...onRuntimeClass(opts.runtimeClass),
      securityContext: FENCE_USER,
      containers: [
        {
          name: "trial",
          image: opts.image,
          imagePullPolicy: "IfNotPresent",
          command: [FENCE_PROGRAM, "fence", JSON.stringify(opts.targets)],
          resources: { requests: { cpu: "10m", memory: "64Mi" }, limits: { memory: "128Mi" } },
          securityContext: { ...RESTRICTED, privileged: false },
          terminationMessagePolicy: "FallbackToLogsOnError",
        },
      ],
    },
  };
}

/** How long a stand-in lives at most: its own start, the dialer, and the read after it. */
export const STAND_IN_DEADLINE_MS = 3 * POD_WAIT_MS;

/** A pod in the place of a Custodian: an ordinary pod with no RuntimeClass, as a Custodian is, which listens on each port
 * that a pair's policy names. It holds no secret and no key of a Custodian. */
export function fenceStandInPod(opts: FencePodOpts): Record<string, unknown> {
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: opts.name,
      namespace: opts.namespace,
      labels: labelsOf({ ...opts, app: FENCE_STAND_IN_APP, role: "custodian" }),
      annotations: { "jr2.dev/node": opts.node },
    },
    spec: {
      ...fencePodSpec(opts.node, STAND_IN_DEADLINE_MS),
      // As a Custodian: a process with no capability binds the ports below 1024.
      securityContext: { ...FENCE_USER, sysctls: [{ name: "net.ipv4.ip_unprivileged_port_start", value: "0" }] },
      containers: [
        {
          name: "stand-in",
          image: opts.image,
          imagePullPolicy: "IfNotPresent",
          command: [FENCE_PROGRAM, "fence-stand-in", PORT_ARGS],
          readinessProbe: {
            exec: { command: [FENCE_PROGRAM, "fence-stand-in-ready", PORT_ARGS] },
            periodSeconds: 1,
            timeoutSeconds: 5,
          },
          resources: { requests: { cpu: "10m", memory: "32Mi" }, limits: { memory: "64Mi" } },
          securityContext: { ...RESTRICTED, privileged: false },
        },
      ],
    },
  };
}

/** The policies of one pair, in the form that the operator writes them: the Sandbox sends to its own Custodian on the
 * pair's ports and to nothing else, and the Custodian admits that Sandbox there. */
export function pairPolicySpecs(pair: string): { sandbox: Json; custodian: Json } {
  const of = (role: string) => ({ matchLabels: { [LABEL_PAIR]: pair, [LABEL_ROLE]: role } });
  const ports = PAIR_PORTS.map(({ proto, port }) => ({ protocol: proto.toUpperCase(), port }));
  return {
    sandbox: {
      podSelector: of("sandbox"),
      policyTypes: ["Ingress", "Egress"],
      egress: [{ ports, to: [{ podSelector: of("custodian") }] }],
    },
    custodian: {
      podSelector: of("custodian"),
      policyTypes: ["Ingress"],
      ingress: [{ ports, from: [{ podSelector: of("sandbox") }] }],
    },
  };
}

/** The id of a pair, in the operator's form: twelve lowercase letters. */
const pairId = (): string => Array.from({ length: 12 }, () => String.fromCharCode(97 + randomInt(26))).join("");

/** What one target of the Trial got: whether its clause holds there, or that the program could not tell; whether a dial
 * answered at any time and how; when the first and the last answer came, in ms after the program's start; and whether the
 * last dial, after the 5 s of dials, answered. */
export type FenceSeen = {
  name: string;
  clause: FenceClause;
  verdict: "holds" | "broken" | "unread";
  answered: boolean;
  how?: string;
  firstMs?: number;
  lastMs?: number;
  atEnd?: boolean;
};

const CLAUSES: readonly unknown[] = ["outside", "other", "own"] satisfies FenceClause[];
const VERDICTS: readonly unknown[] = ["holds", "broken", "unread"] satisfies Array<FenceSeen["verdict"]>;

/** The line of the Trial's program, read; undefined when the message has none. An entry of another form is left out, so
 * its target is one that the line does not tell of. */
export function fenceSeenOf(message: string | undefined): FenceSeen[] | undefined {
  const at = message?.lastIndexOf(`${FENCE_WORD} `) ?? -1;
  if (message === undefined || at < 0) return undefined;
  try {
    const seen = JSON.parse(message.slice(at + FENCE_WORD.length + 1).split("\n")[0]!) as unknown;
    if (!Array.isArray(seen)) return undefined;
    return seen.flatMap((s) =>
      s &&
      typeof s === "object" &&
      typeof s.name === "string" &&
      typeof s.answered === "boolean" &&
      CLAUSES.includes(s.clause) &&
      VERDICTS.includes(s.verdict)
        ? [
            {
              name: s.name,
              clause: s.clause,
              verdict: s.verdict,
              answered: s.answered,
              ...(typeof s.how === "string" ? { how: s.how } : {}),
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

/** What a broken clause says of the cluster. `foreign`: the Trial ran in the namespace of an Instance, on a node that has
 * the Proof of the Fence, so the likely cause is a policy there; the names are those of the policies that jr2 did not
 * write. `beside`: the same names where the node has no Proof yet, so a policy there is the first thing to look at, and the
 * CNI is the cause when none is there. */
export type FenceWhere = { cni: string; foreign?: readonly string[]; beside?: readonly string[] };
/** The pod whose network a Trial tries, as its text names it: the pod of the Trial, the live pod that it stands for, and
 * the Proof that a node has. */
export type FenceSubject = { pod: string; live: string; proof: string };
const SANDBOX: FenceSubject = {
  pod: "a pod of the role sandbox, whose policies admit its own Custodian alone,",
  live: "a Sandbox",
  proof: "the Fence",
};

/** What a pod reached and when, what that says of the CNI, and the fix for the CNIs that jr2 knows (ADR-0084). */
export function fenceFault(r: { answered: readonly FenceSeen[]; subject?: FenceSubject } & FenceWhere): string {
  const { pod, live, proof } = r.subject ?? SANDBOX;
  const when = (a: FenceSeen): string =>
    a.firstMs === undefined
      ? (a.how ?? "answered")
      : a.atEnd === false
        ? `${a.how}, from ${a.firstMs} ms to ${a.lastMs ?? a.firstMs} ms after its start`
        : `${a.how}, from ${a.firstMs} ms after its start to the end of the Trial`;
  const said = (a: FenceSeen) =>
    a.clause === "other" ? `the Custodian of another pair on ${a.name.replace(/^other /, "")}` : a.name;
  const reached = `${pod} reached ` + `${r.answered.map((a) => `${said(a)} (${when(a)})`).join(", ")}. `;
  if (r.foreign !== undefined) {
    return (
      reached +
      `The node has the Proof of ${proof}, so the likely cause is a NetworkPolicy of another owner in this namespace: ` +
      "the policies of a namespace add up, and one can admit what jr2's do not (ADR-0084). " +
      (r.foreign.length > 0
        ? `The policies there that jr2 did not write: ${r.foreign.join(", ")}. Remove what admits this traffic.`
        : "See the policies there with kubectl get networkpolicy, and those of the CNI for the whole cluster.")
    );
  }
  // Late: each target that answered answered only in the first seconds, and not at the end.
  const late = r.answered.length > 0 && r.answered.every((a) => a.atEnd === false);
  const lastMs = Math.max(...r.answered.map((a) => a.lastMs ?? 0));
  if (!late && (r.beside ?? []).length > 0) {
    return (
      reached +
      `The likely cause is a NetworkPolicy of another owner in the Trial's namespace: ${r.beside!.join(", ")}. The policies ` +
      "of a namespace add up, and one can admit what jr2's do not (ADR-0084). Remove what admits this traffic, then run " +
      `the command again. When the Trial fails with no such policy there, the cluster's CNI (${r.cni}) does not enforce ` +
      "NetworkPolicies, and jr2 needs one that does, from a pod's first packet."
    );
  }
  const what = late
    ? `The cluster's CNI (${r.cni}) enforces the namespace's NetworkPolicies only some time after a pod starts ` +
      `(here, for at least ${lastMs} ms), and the first program of ${live} runs in that time (ADR-0084). `
    : `The cluster's CNI (${r.cni}) does not enforce the namespace's NetworkPolicies, so ${live} would reach the ` +
      "network (ADR-0084). ";
  const fix =
    r.cni === "kindnet"
      ? "kindnet does not hold the Fence: make the kind cluster again from the kind config file that jr2 ships, which " +
        "turns kindnet off, and install a CNI that enforces a pod's policy from its first packet, such as Cilium."
      : r.cni === "the Amazon VPC CNI" && late
        ? "Turn on the strict mode of the Amazon VPC CNI's network policy (NETWORK_POLICY_ENFORCING_MODE=strict), in " +
          "which a new pod gets no traffic before its policies are in force."
        : "Run jr2 on a cluster whose CNI enforces NetworkPolicy from a pod's first packet.";
  return reached + what + fix;
}

/** The CNI of the cluster, for a text. A read that fails gives "an unknown CNI". */
export async function readCni(kube: Pick<KubeAdmin, "listJson">, ctx: Ctx): Promise<string> {
  return cniOf(
    await kube
      .listJson<{ metadata: { name: string } }>({ kind: "daemonset", namespace: "kube-system", ...ctx })
      .catch(() => []),
  );
}

/** The address of a Service, or undefined when the cluster has no such Service or it has none. A read that fails throws:
 * a target that jr2 could not find is never left out in silence. */
export async function serviceAddress(
  kube: Pick<KubeAdmin, "listJson">,
  name: string,
  namespace: string,
  ctx: Ctx,
): Promise<string | undefined> {
  const ip = (
    await kube.listJson<{ metadata: { name: string }; spec?: { clusterIP?: string } }>({
      kind: "service",
      fieldSelector: `metadata.name=${name}`,
      namespace,
      ...ctx,
    })
  ).find((s) => s.metadata.name === name)?.spec?.clusterIP;
  return ip === undefined || ip === "" || ip === "None" ? undefined : ip;
}

/**
 * Judge the dialer of one node: each target must be in its line with the verdict `holds`. `standIns` is what a read of the
 * stand-ins after the dials showed. A target that was reached is a Fence that does not hold, whatever else is not known.
 */
export function judgeFence(
  ended: EndedPod | undefined,
  targets: readonly FenceTarget[],
  standIns: StandInsAfter,
  where: FenceWhere,
): Verdict<"full"> {
  const unread = (why: string): Verdict<"full"> => ({ cause: "unread", why });
  const seen = ended?.stuck === undefined ? fenceSeenOf(terminatedOf(ended?.pod)?.message) : undefined;
  if (seen === undefined) return unread(`the pod of the Fence's Trial gave no result: ${noResult(ended)}`);
  const reached = seen.filter((s) => s.clause !== "own" && (s.verdict === "broken" || s.answered));
  if (reached.length > 0) return { cause: "broken", why: fenceFault({ answered: reached, ...where }) };
  if (standIns.peers.length > 0) {
    return {
      cause: "broken",
      why:
        `the Custodian of another pair got a connection from the pod of the role sandbox on ${standIns.peers.join(", ")}` +
        `, and the pod saw no answer: the cluster (${where.cni}) does not keep two pairs apart` +
        `${where.foreign === undefined ? "" : " in this namespace, where a NetworkPolicy of another owner can admit it"} (ADR-0084)`,
    };
  }
  if (standIns.fault !== undefined) return unread(standIns.fault);
  const of = (t: FenceTarget) => seen.filter((s) => s.name === t.name && s.clause === (t.clause ?? "outside"));
  const untold = targets.filter((t) => of(t).length !== 1);
  if (untold.length > 0) {
    const more = untold.length > 3 ? ` and ${untold.length - 3} more` : "";
    const names = untold.slice(0, 3).map((t) => t.name);
    return unread(`the pod of the Fence's Trial told nothing of ${names.join(", ")}${more}`);
  }
  const unknown = targets.flatMap(of).filter((s) => s.verdict === "unread");
  if (unknown.length > 0) {
    const said = unknown.map((s) => `${s.name} (${s.how ?? "no cause"})`).join(", ");
    return unread(`the pod of the Fence's Trial could not dial ${said}`);
  }
  const lost = targets.flatMap(of).filter((s) => s.verdict !== "holds");
  if (lost.length > 0) {
    const ports = lost.map((s) => `${s.name.replace(/^own /, "")}${s.how ? ` (${s.how})` : ""}`).join(", ");
    return {
      cause: "broken",
      why:
        `a pod of the role sandbox did not reach its own Custodian on ${ports}: the cluster's network ` +
        `(${where.cni}) does not carry what the policies of the pair admit, so a Sandbox there could ` +
        "do no work (ADR-0084)",
    };
  }
  return { level: "full" };
}

/** What the stand-ins of one node showed after the dials: why the dials to them prove nothing, and the ports where the
 * other pair's stand-in got a connection from the dialer. */
export type StandInsAfter = { fault?: string; peers: readonly string[] };

/** A pod that listens for the time of a Trial, as it was Ready. */
export type StandIn = { name: string; made: ShortPod; ip: string };
type TrialKube = Pick<KubeAdmin, "apply" | "createObject" | "getJson" | "listJson" | "deleteObject" | "logs">;

const isReady = (pod: ShortPod | undefined): boolean =>
  pod?.status?.phase === "Running" && pod.status.containerStatuses?.[0]?.ready === true;

/** Read a stand-in: its address when it is Ready, or why it is not. A pod that restarted was away for a time. */
export function standInOf(made: ShortPod, pod: ShortPod | undefined): { ip: string } | { why: string } {
  const other = pod === undefined ? "it went" : otherPodFault(made, pod);
  if (other !== undefined) return { why: other };
  if ((pod!.status?.containerStatuses?.[0]?.restartCount ?? 0) > 0) return { why: "it started again" };
  if (!isReady(pod)) return { why: `it is not Ready (${pod!.status?.phase ?? "no phase"})` };
  if (!pod!.status?.podIP) return { why: "it has no address" };
  return { ip: pod!.status.podIP };
}

/** Create a pod that listens, and wait until it is Ready: its address, or why it did not start. */
export async function startStandIn(
  kube: Pick<KubeAdmin, "createObject" | "getJson" | "listJson">,
  pod: Json,
  opts: { name: string; namespace: string; context?: string } & PollOpts,
): Promise<StandIn | { why: string }> {
  const { name, namespace } = opts;
  const ctx = ctxOf(opts.context);
  const made = await createShortPod(kube, pod, opts);
  const now = opts.now ?? Date.now;
  const started = now();
  for (;;) {
    const read = await kube.getJson<ShortPod>({ kind: "pod", name, namespace, ...ctx });
    const said = read === undefined ? { why: "it is not there yet" } : standInOf(made, read);
    if ("ip" in said) return { name, made, ip: said.ip };
    const waited = now() - started;
    const phase = read?.status?.phase;
    if (phase === "Succeeded" || phase === "Failed") return { why: noResult({ pod: read! }) };
    const stuck =
      (read === undefined ? undefined : otherPodFault(made, read)) ??
      containerStuck(read, waited) ??
      (await startFault(kube, made, read, waited, { namespace, ...ctx }));
    if (stuck !== undefined) return { why: stuck };
    if (waited >= POD_WAIT_MS) return { why: `${said.why} after ${POD_WAIT_MS / 1000} s` };
    await sleep(opts.pollMs ?? POLL_MS);
  }
}

/** Why a stand-in proves nothing after the dials, or undefined: it must be the pod that was Ready before them. */
export async function standInFault(
  kube: Pick<KubeAdmin, "getJson">,
  s: StandIn,
  opts: { namespace: string } & Ctx,
): Promise<string | undefined> {
  const said = standInOf(s.made, await kube.getJson<ShortPod>({ kind: "pod", name: s.name, ...opts }));
  if ("why" in said) return said.why;
  return said.ip === s.ip ? undefined : "it has another address";
}

/** The ports of a listener that the pod at `address` connected to, by the listener's log. */
export const peerPorts = (log: string, address: string | undefined): string[] =>
  log.split("\n").flatMap((line) => {
    const peer = resultLineOf<{ from?: string; port?: string }>(PEER_PREFIX, line);
    return peer?.port !== undefined && peer.from !== undefined && peer.from === address ? [peer.port] : [];
  });

/** Run the Fence's Trial on each node for one RuntimeClass. `ownPolicy`: the namespace has no policy of an Instance
 * (`jr2-system`), so the Trial makes those of the same form for its time. `proven`: each node has the Proof of the Fence,
 * so a target that answers says something of the namespace and not of the CNI. */
export async function trialFence(
  kube: TrialKube,
  opts: {
    nodes: readonly NodeObject[];
    runtimeClass: string;
    namespace: string;
    instance: string;
    image: string;
    ownPolicy?: boolean;
    proven?: boolean;
    context?: string;
  } & PollOpts,
): Promise<Map<string, Verdict<"full">>> {
  const verdicts = new Map<string, Verdict<"full">>();
  const kubelets = new Map(opts.nodes.map((n) => [n.metadata.name, kubeletsOf(n)] as const));
  for (const [node, of] of kubelets) {
    if (of.length === 0) {
      const why = "the node reports no InternalIP, so the Fence's Trial cannot dial the node itself";
      verdicts.set(node, { cause: "unread", why });
    }
  }
  const nodes = [...kubelets.keys()].filter((node) => !verdicts.has(node));
  if (nodes.length === 0) return verdicts;
  const ctx = ctxOf(opts.context);
  const { namespace } = opts;
  const api = await serviceAddress(kube, "kubernetes", "default", ctx);
  if (api === undefined) throw new Error("the Service default/kubernetes gives no address");
  const dns = await serviceAddress(kube, "kube-dns", "kube-system", ctx);
  const tag = randomBytes(3).toString("hex");
  const pairs = new Map(nodes.map((node) => [node, { own: pairId(), other: pairId() }]));
  const standInName = (node: string, which: "own" | "other") =>
    `${FENCE_STAND_IN_APP}-${nodeKey(node)}-${tag}-${which}`;
  const names = nodes.flatMap((node) => [standInName(node, "own"), standInName(node, "other")]);
  await deleteLeftPods(
    kube,
    { app: FENCE_STAND_IN_APP, namespace, now: Date.now, leftMs: 2 * STAND_IN_DEADLINE_MS },
    ctx,
  );
  const policies = await trialPolicies(kube, {
    namespace,
    pairs: [...pairs.values()].flatMap((p) => [p.own, p.other]),
    denies: opts.ownPolicy === true,
    ctx,
  });
  try {
    // The stand-ins of a node are Ready before its dialer starts.
    const ready = new Map<string, { own: StandIn; other: StandIn }>();
    const start = async (node: string, which: "own" | "other"): Promise<StandIn | { why: string }> => {
      const name = standInName(node, which);
      const pod = fenceStandInPod({ ...opts, name, node, pair: pairs.get(node)![which] });
      return await startStandIn(kube, pod, { ...opts, name });
    };
    // Each start ends before an error is thrown, so the delete below finds each pod that was made.
    const starts = await Promise.allSettled(
      nodes.map(async (node) => {
        const [own, other] = await Promise.all([start(node, "own"), start(node, "other")]);
        const why = "why" in own ? own.why : "why" in other ? other.why : undefined;
        if (why === undefined) ready.set(node, { own: own as StandIn, other: other as StandIn });
        else verdicts.set(node, { cause: "unread", why: `the pod in the place of a Custodian did not start: ${why}` });
      }),
    );
    for (const s of starts) if (s.status === "rejected") throw s.reason;

    const targetsOf = (node: string): FenceTarget[] => [
      ...fenceTargets({ api, ...(dns !== undefined ? { dns } : {}), kubelets: kubelets.get(node)! }),
      ...standInTargets("other", ready.get(node)!.other.ip),
      ...standInTargets("own", ready.get(node)!.own.ip),
    ];
    const ended = await runShortPods(kube, {
      ...opts,
      nodes: [...ready.keys()],
      prefix: FENCE_TRIAL_APP,
      pod: (name, node) => fenceTrialPod({ ...opts, name, node, pair: pairs.get(node)!.own, targets: targetsOf(node) }),
    });
    const after = new Map<string, StandInsAfter>();
    for (const [node, standIns] of ready) {
      after.set(node, await standInsAfter(kube, standIns, ended.get(node), { namespace, ...ctx }));
    }
    const cni = await readCni(kube, ctx);
    const others = await foreignPolicies(kube, namespace, ctx);
    const where: FenceWhere = { cni, ...(opts.proven === true ? { foreign: others } : { beside: others }) };
    for (const node of ready.keys()) {
      verdicts.set(node, judgeFence(ended.get(node), targetsOf(node), after.get(node)!, where));
    }
    return verdicts;
  } finally {
    for (const name of names) {
      await kube.deleteObject({ kind: "pod", name, namespace, wait: false, ...ctx }).catch(() => undefined);
    }
    await policies.remove();
  }
}

/** Read the stand-ins of a node after the dials. Each must be the pod that was Ready before, and still Ready: else no
 * dial to it says a thing. The other pair's stand-in also tells which peers connected to it. */
async function standInsAfter(
  kube: Pick<KubeAdmin, "getJson" | "logs">,
  standIns: { own: StandIn; other: StandIn },
  ended: EndedPod | undefined,
  opts: { namespace: string } & Ctx,
): Promise<StandInsAfter> {
  const log = await kube.logs({ pod: standIns.other.name, tailLines: 1000, ...opts });
  const dialer = ended?.pod?.status?.podIP;
  const peers = peerPorts(log, dialer);
  const fault =
    (await standInFault(kube, standIns.own, opts)) ??
    (await standInFault(kube, standIns.other, opts)) ??
    (resultLineOf(STAND_IN_PREFIX, log) === undefined ? "jr2 cannot read its log" : undefined) ??
    (dialer === undefined
      ? "the pod that dialed it reports no address, so jr2 cannot tell its connections"
      : undefined);
  return {
    peers,
    ...(fault !== undefined
      ? { fault: `the pod in the place of a Custodian proves nothing after the dials: ${fault}` }
      : {}),
  };
}

/** The NetworkPolicies of a namespace that jr2 did not write, for a text. */
export const foreignPolicies = async (
  kube: Pick<KubeAdmin, "listJson">,
  namespace: string,
  ctx: Ctx,
): Promise<string[]> =>
  (
    await kube
      .listJson<{ metadata: { name: string; labels?: Record<string, string> } }>({
        kind: "networkpolicy",
        namespace,
        ...ctx,
      })
      .catch(() => [])
  )
    .filter((p) => !["jr2", "jr2-operator"].includes(p.metadata.labels?.["app.kubernetes.io/managed-by"] ?? ""))
    .map((p) => p.metadata.name);

/** Make the policies of the Trial's pairs in `namespace`, and with `denies` those that deny all other traffic, in the form
 * of `jr2 up`. */
const trialPolicies = (
  kube: Pick<KubeAdmin, "apply" | "listJson" | "deleteObject">,
  opts: { namespace: string; pairs: readonly string[]; denies: boolean; ctx: Ctx },
): Promise<{ remove: () => Promise<void> }> =>
  makeTrialPolicies(kube, {
    app: FENCE_TRIAL_APP,
    trial: "fence",
    namespace: opts.namespace,
    ctx: opts.ctx,
    specs: [
      ...(opts.denies
        ? ([
            ["deny-sandbox", DENY_WORKSPACE_CODE],
            ["deny-custodian", DENY_CUSTODIAN],
          ] as Array<[string, Json]>)
        : []),
      ...opts.pairs.flatMap((pair): Array<[string, Json]> => {
        const { sandbox, custodian } = pairPolicySpecs(pair);
        return [
          [`${pair}-sandbox`, sandbox],
          [`${pair}-custodian`, custodian],
        ];
      }),
    ],
  });

/** Make the policies of one Trial in `namespace`, each a name and a spec. Each command makes its own, so the end of one
 * takes no policy from the pods of another. One that an interrupted command left is deleted first. */
export async function makeTrialPolicies(
  kube: Pick<KubeAdmin, "apply" | "listJson" | "deleteObject">,
  opts: { app: string; trial: string; namespace: string; specs: ReadonlyArray<[string, Json]>; ctx: Ctx },
): Promise<{ remove: () => Promise<void> }> {
  const { app, namespace, ctx } = opts;
  const kind = "networkpolicy";
  const remove = (name: string) => kube.deleteObject({ kind, name, namespace, ...ctx }).catch(() => undefined);
  const left = await kube
    .listJson<{ metadata: { name: string; creationTimestamp?: string } }>({
      kind,
      selector: `app=${app}`,
      namespace,
      ...ctx,
    })
    .catch(() => []);
  for (const p of left) {
    const born = Date.parse(p.metadata.creationTimestamp ?? "");
    if (Date.now() - born >= 2 * SHORT_POD_LEFT_MS) await remove(p.metadata.name);
  }
  const tag = randomBytes(4).toString("hex");
  const items = opts.specs.map(([name, spec]) => ({
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: {
      name: `${app}-${tag}-${name}`,
      namespace,
      labels: { app, [LABEL_TRIAL]: opts.trial, "app.kubernetes.io/managed-by": "jr2" },
    },
    spec,
  }));
  const removeAll = async () => {
    for (const { metadata } of items) await remove(metadata.name);
  };
  try {
    await kube.apply({ manifest: JSON.stringify({ apiVersion: "v1", kind: "List", items }), ...ctx });
  } catch (err) {
    await removeAll();
    throw err;
  }
  return { remove: removeAll };
}
