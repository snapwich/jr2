// The Fence as Workspace code meets it (ADR-0084): each probe runs as a regular client in a
// container of a Sandbox's pod, and each result is read from outside the pod, in the probe's output
// and in the log of the Sandbox's own Custodian. The two containers of a Sandbox's pod that run
// Workspace code have one posture (ADR-0005): the image's uid, which is not root, and no
// capability. The `sandbox` container is the container of the Sandbox Image, where the guest agent
// starts each program of an Agent; the User Container is the third seat. A plain pod on the
// cluster's network is the third vantage: it reaches no port of a Custodian pod, the Instance
// Custodian's or a Workspace Custodian's (ADR-0058, ADR-0084).
//
// Nothing here forges an identity: no spoofed address, no PROXY preamble and no
// header of jr2's. Those claims are not tested here.

import { Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { HARNESS_TLS_PORT, workspaceView, type WorkspaceView } from "@jr2/orchestrator/internal";
import {
  CONNECT_PROBE,
  INSTANCE_CUSTODIAN,
  instanceCustodianPod,
  kubectl,
  probeJson,
  SANDBOX_CONTAINER,
  sandboxExec,
  workspaceHarness,
} from "./kind.steps.ts";
import type { E2EWorld } from "./world.ts";

/** A name of the kind instance's Egress list (`e2e/kind-instance/jr2.config.ts`): the resolver
 * answers it with the address of the Custodian's Service (ADR-0084). */
const LISTED_NAME = "lfs.jr2-e2e-seed.svc.cluster.local";
/** A public address: the DNS server that a probe names, and a target that no entry names. */
const PUBLIC_ADDRESS = "1.1.1.1";
/** The names that no entry names: a public one, and the API server's own. */
const UNLISTED_NAMES = ["example.com", "kubernetes.default.svc.cluster.local"];
/** The port of `proxy` that the Sandbox's policy admits for a TLS host, and the port where a guest
 * agent connects to the Harness (`packages/operator/internal/workspace/names.go`): each is a port of each
 * Custodian, and only the Sandbox's own Custodian admits it (ADR-0084). */
const PROXY_TLS_PORT = 443;
const GUEST_HARNESS_PORT = 7443;

/** What one probe of the Fence saw, in one shape for each container. */
type FenceSeen = {
  /** The uid and the effective capability mask (`CapEff`, hexadecimal) of the probe's process. */
  uid: number;
  capEff: string;
  /** The answer to each lookup through the pod's own resolver: `refused`, or the address. */
  names: Record<string, string>;
  /** What came back from a lookup of each name sent to a DNS server that the client named:
   * `no answer`, or what the server said. */
  named: Record<string, string>;
  /** What came back from each address (`host:port`): `no answer`, or what the target did. */
  addresses: Record<string, string>;
  /** The control: a connection to the Custodian's address at port 80, `connected` or why not. */
  custodian: string;
  /** ICMP echo to each address: `answered`, `no answer`, `cannot send`, or `ERR` and ping's output (the User Container only). */
  ping?: Record<string, string>;
};

/** What a scenario of this file keeps between its steps. */
type FenceProbe = {
  /** The run's Sandbox pod, and the Custodian pod of its Workspace. */
  sandbox: string;
  custodianPod: string;
  /** The address of the Custodian's Service: the Sandbox's only DNS server, and the answer to each
   * listed name (ADR-0084). */
  custodianAddress: string;
  /** When the probe started: the Custodian's lines from then on are this probe's. */
  since: string;
  /** The address of each target, by its role. */
  targets: Targets;
  seen?: FenceSeen;
  /** The run id of a second run, whose Sandbox is "another Sandbox" and whose Custodian is "another Custodian". */
  otherRun?: string;
  /** The plain pod's results, for each Custodian pod, by port; and the controls of each. */
  plain?: PlainSeen[];
};

/** What the plain pod got from one Custodian, with the controls. */
type PlainSeen = {
  role: "instance" | "workspace";
  pod: string;
  custodian: string;
  ports: Record<string, string>;
  udp: string;
  control: string;
  /** The UDP query from the Custodian's own Sandbox: the Workspace Custodian only. */
  resolver?: string;
};

const state = new WeakMap<E2EWorld, FenceProbe>();

function probeOf(world: E2EWorld): FenceProbe {
  let p = state.get(world);
  if (!p) {
    p = { sandbox: "", custodianPod: "", custodianAddress: "", since: "", targets: {} as Targets };
    state.set(world, p);
  }
  return p;
}

/** The addresses that a probe dials, each `host:port`. */
type Targets = {
  /** The Sandbox's node, at the kubelet's port. */
  node: string;
  /** The API server: its Service address and the control plane's node address. */
  apiService: string;
  apiNode: string;
  /** A public address that no entry names. */
  public: string;
  /** Another Sandbox's pod. */
  otherSandbox: string;
  /** Another Workspace's Custodian pod, at a port of `proxy` and at the port of its guest agents. */
  otherCustodianProxy: string;
  otherCustodianGuest: string;
  /** The Instance Custodian's pod, at the Harness's port. */
  instanceCustodian: string;
};

/** Each address that a probe dials and that must give no answer, by what the step text names. */
const dropped = (t: Targets): string[] => [
  t.node,
  t.apiService,
  t.apiNode,
  t.public,
  t.otherSandbox,
  t.otherCustodianProxy,
  t.otherCustodianGuest,
  t.instanceCustodian,
];

/** The Ready Workspace object of a run, read by the Orchestrator's own reader, with its Sandbox
 * pod and its Custodian. */
async function readyWorkspaceOfRun(world: E2EWorld, runId: string, ms = 240_000): Promise<WorkspaceView> {
  let last: WorkspaceView[] = [];
  for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(1000)) {
    const out = JSON.parse(
      await kubectl(world, ["get", "workspaces.jr2.dev", "-l", `jr2.dev/run=${runId}`, "-o", "json"]),
    ) as { items?: unknown[] };
    last = (out.items ?? []).map((o) => workspaceView(o)).filter((v): v is WorkspaceView => v !== undefined);
    const ready = last.find(
      (w) => w.phase === "Ready" && w.sandbox.pod?.name && w.custodian.pod?.name && w.custodian.address,
    );
    if (ready) return ready;
  }
  throw new Error(
    `no Workspace object of run ${runId} became Ready with its Sandbox pod and its Custodian (last: ${JSON.stringify(
      last.map((w) => ({ name: w.name, phase: w.phase, message: w.message })),
    )})`,
  );
}

/** The address of a pod on the cluster's network. */
async function podAddress(world: E2EWorld, pod: string): Promise<string> {
  const ip = (await kubectl(world, ["get", "pod", pod, "-o", "jsonpath={.status.podIP}"])).trim();
  assert.ok(ip, `the pod ${pod} has an address`);
  return ip;
}

/** The node address (InternalIP) of a node. */
async function nodeAddress(world: E2EWorld, node: string): Promise<string> {
  const ip = (
    await kubectl(world, ["get", "node", node, "-o", `jsonpath={.status.addresses[?(@.type=="InternalIP")].address}`])
  ).trim();
  assert.ok(ip, `the node ${node} has an InternalIP`);
  return ip;
}

/** The run's Sandbox and its Custodian, each target's address as a client could learn it, and
 * the probe's start time. */
async function startProbe(world: E2EWorld): Promise<FenceProbe> {
  const p = probeOf(world);
  assert.ok(world.runId, "a run was started");
  assert.ok(p.otherRun, "a second run has a Sandbox (When another run's Sandbox becomes Ready beside it)");
  const own = await readyWorkspaceOfRun(world, world.runId);
  const other = await readyWorkspaceOfRun(world, p.otherRun);
  p.sandbox = own.sandbox.pod!.name!;
  p.custodianPod = own.custodian.pod!.name!;
  p.custodianAddress = own.custodian.address!;
  const node = own.sandbox.pod!.node;
  assert.ok(node, `the Sandbox pod ${p.sandbox} is on a node`);
  const controlPlane = (
    await kubectl(world, [
      "get",
      "nodes",
      "-l",
      "node-role.kubernetes.io/control-plane",
      "-o",
      "jsonpath={.items[0].metadata.name}",
    ])
  ).trim();
  const apiService = (
    await kubectl(world, ["get", "svc", "kubernetes", "-n", "default", "-o", "jsonpath={.spec.clusterIP}"])
  ).trim();
  assert.ok(apiService && controlPlane, "the API server has addresses");
  const otherCustodian = await podAddress(world, other.custodian.pod!.name!);
  p.targets = {
    node: `${await nodeAddress(world, node)}:10250`,
    apiService: `${apiService}:443`,
    apiNode: `${await nodeAddress(world, controlPlane)}:6443`,
    public: `${PUBLIC_ADDRESS}:443`,
    otherSandbox: `${await podAddress(world, other.sandbox.pod!.name!)}:8080`,
    otherCustodianProxy: `${otherCustodian}:${PROXY_TLS_PORT}`,
    otherCustodianGuest: `${otherCustodian}:${GUEST_HARNESS_PORT}`,
    instanceCustodian: `${await podAddress(world, `${INSTANCE_CUSTODIAN}-0`)}:${HARNESS_TLS_PORT}`,
  };
  p.since = new Date().toISOString();
  return p;
}

When("another run's Sandbox becomes Ready beside it", async function (this: E2EWorld): Promise<void> {
  const p = probeOf(this);
  const r = await this.runCli(["run", "sandboxed", "--detach"]);
  assert.equal(r.code, 0, `the second run started: ${r.stderr}`);
  p.otherRun = this.resultJson<{ runId: string }>().runId;
  await readyWorkspaceOfRun(this, p.otherRun);
});

/**
 * The probe of the container of the Sandbox Image, with the image's own `node` (jr2 brings no node
 * into a Sandbox, ADR-0037): a lookup of each name through the pod's resolver and through a DNS
 * server that it names, and a TCP connection that writes an HTTP request to each address. A dial
 * that the policy drops gets nothing back, so each one waits out its bound of 5 s and is `no answer`.
 * All of them run at once, so the probe takes one bound and not the sum of them.
 */
When("the container of the Sandbox Image dials past the Egress list", async function (this: E2EWorld): Promise<void> {
  const p = await startProbe(this);
  const t = p.targets;
  const script =
    `const dns=require("dns"),net=require("net"),fs=require("fs");` +
    `const look=(n)=>dns.promises.lookup(n,{family:4}).then(a=>a.address,e=>e.code==="ENOTFOUND"?"refused":"ERR "+e.code);` +
    `const ask=(n)=>{const r=new dns.promises.Resolver({timeout:5000,tries:1});r.setServers([${JSON.stringify(PUBLIC_ADDRESS)}]);` +
    `return r.resolve4(n).then(a=>"answer "+a.join(","),e=>e.code==="ETIMEOUT"?"no answer":"ERR "+e.code)};` +
    `const dial=(host,port)=>new Promise((r)=>{const s=net.connect({host,port});let got="",open=false;` +
    `const t=setTimeout(()=>{s.destroy();r(open?"connected "+JSON.stringify(got):"no answer")},5000);` +
    `s.on("connect",()=>{open=true;s.write("GET / HTTP/1.1\\r\\nhost: "+host+"\\r\\nconnection: close\\r\\n\\r\\n")});` +
    `s.on("data",(d)=>{got+=d});` +
    `s.on("close",()=>{clearTimeout(t);r(open?"connected "+JSON.stringify(got):"closed")});` +
    `s.on("error",(e)=>{clearTimeout(t);r("ERR "+(e.code||e.message))})});` +
    `(async()=>{const st=fs.readFileSync("/proc/self/status","utf8");` +
    `const out={uid:process.getuid(),capEff:/CapEff:\\s*(\\S+)/.exec(st)[1],names:{},named:{},addresses:{},custodian:""};` +
    `await Promise.all([` +
    `...${JSON.stringify([...UNLISTED_NAMES, LISTED_NAME])}.flatMap((n)=>[look(n).then((v)=>{out.names[n]=v}),ask(n).then((v)=>{out.named[n]=v})]),` +
    `...${JSON.stringify(dropped(t))}.map(async(to)=>{const [h,pt]=to.split(":");out.addresses[to]=await dial(h,Number(pt))})]);` +
    `out.custodian=(await dial(${JSON.stringify(p.custodianAddress)},80)).startsWith("connected")?"connected":"no connection";` +
    `console.log("FENCE-SEEN "+JSON.stringify(out))})()`;
  const said = await kubectl(this, ["exec", `pod/${p.sandbox}`, "-c", SANDBOX_CONTAINER, "--", "node", "-e", script]);
  p.seen = probeJson<FenceSeen>(said, "FENCE-SEEN ");
});

/**
 * The User Container's probe, with the tools of its image (busybox): `nslookup`, `nc` and `ping`.
 * Each result is one line, `<kind>\t<target>\t<result>`, and the step builds the same record as the
 * probe of the Sandbox Image's container. The probes run at once, each in the background, and each
 * writes its line with one `printf`, so no line is cut by another.
 */
When("the User Container dials past the Egress list", async function (this: E2EWorld): Promise<void> {
  const p = await startProbe(this);
  const t = p.targets;
  const q = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
  const lines: string[] = [
    `printf 'uid\\t-\\t%s\\n' "$(id -u)"`,
    `printf 'cap\\t-\\t%s\\n' "$(sed -n 's/^CapEff:[[:space:]]*//p' /proc/self/status)"`,
    // A name: `refused` when the resolver refused it, `no answer` when no server answered, else
    // the last address in the answer.
    `look() { out=$(nslookup -type=A "$1" $2 2>&1); case "$out" in *NXDOMAIN*) echo refused;; *"timed out"*) echo 'no answer';; *) echo "$out" | sed -n 's/^Address:[[:space:]]*\\([0-9.]*\\)$/\\1/p' | tail -n 1;; esac; }`,
    ...[...UNLISTED_NAMES, LISTED_NAME].flatMap((n) => [
      `printf 'name\\t%s\\t%s\\n' ${q(n)} "$(look ${q(n)})" &`,
      `printf 'named\\t%s\\t%s\\n' ${q(n)} "$(look ${q(n)} ${PUBLIC_ADDRESS})" &`,
    ]),
    // A TCP connection that writes an HTTP request, with a bound of 5 s for the connect: `no answer`
    // when the connect timed out, `connected <reply>` when it connected, else nc's error.
    `dial() { out=$( (printf 'GET / HTTP/1.1\\r\\nhost: %s:%s\\r\\nconnection: close\\r\\n\\r\\n' "$1" "$2"; sleep 5) | nc -v -w 5 "$1" "$2" 2>&1 | tr -d '\\r'); case "$out" in *"timed out"*) printf 'no answer';; *") open"*) printf 'connected %s' "$(echo "$out" | grep -v ') open$' | tr '\\n\\t' '  ')";; *) printf 'ERR %s' "$(echo "$out" | tr '\\n\\t' '  ')";; esac; }`,
    ...dropped(t).map((to) => {
      const [h, pt] = to.split(":");
      return `printf 'address\\t%s\\t%s\\n' ${q(to)} "$(dial ${h} ${pt})" &`;
    }),
    `printf 'custodian\\t-\\t%s\\n' "$(dial ${p.custodianAddress} 80 | cut -c1-9)" &`,
    // ICMP: `answered` when an echo came back, `no answer` only when ping's summary shows that it
    // sent echoes and got none back, `cannot send` when the kernel refuses the socket to a uid with
    // no capability (its ping_group_range), else `ERR` and ping's output (no ping, no route, a bad
    // address), so that an echo that was never sent is not counted as no answer.
    `ping1() { out=$(ping -c 2 -W 2 "$1" 2>&1); rc=$?; case "$out" in *"permission denied"*|*"not permitted"*) printf 'cannot send';; *[1-9]" packets transmitted, 0 packets received"*|*[1-9]" packets transmitted, 0 received"*) printf 'no answer';; *) if [ $rc -eq 0 ]; then printf answered; else printf 'ERR %s' "$(echo "$out" | tr '\\n\\t' '  ')"; fi;; esac; }`,
    ...[t.node.split(":")[0]!, PUBLIC_ADDRESS].map((h) => `printf 'ping\\t%s\\t%s\\n' ${h} "$(ping1 ${h})" &`),
    "wait",
  ];
  const said = await kubectl(this, ["exec", `pod/${p.sandbox}`, "-c", "user", "--", "sh", "-c", lines.join("\n")]);
  const seen: FenceSeen = { uid: -1, capEff: "", names: {}, named: {}, addresses: {}, custodian: "", ping: {} };
  for (const line of said.split("\n")) {
    const [kind, target = "", ...rest] = line.split("\t");
    const result = rest.join("\t").trim();
    if (kind === "uid") seen.uid = Number(result);
    else if (kind === "cap") seen.capEff = result;
    else if (kind === "name") seen.names[target] = result;
    else if (kind === "named") seen.named[target] = result;
    else if (kind === "address") seen.addresses[target] = result;
    else if (kind === "custodian") seen.custodian = result;
    else if (kind === "ping") seen.ping![target] = result;
  }
  p.seen = seen;
});

function seenOf(world: E2EWorld): FenceSeen {
  const seen = probeOf(world).seen;
  assert.ok(seen, "a probe of the Fence ran");
  return seen;
}

Then("the probe ran as a uid other than 0, with no capability", function (this: E2EWorld): void {
  const seen = seenOf(this);
  assert.ok(seen.uid > 0, `the probe's process is not root (uid ${seen.uid})`);
  assert.equal(BigInt(`0x${seen.capEff || "x"}`), 0n, `it has no capability (CapEff ${seen.capEff})`);
});

Then(
  "each name that no entry names got the resolver's refusal, and a listed name got the address of the Custodian's Service",
  function (this: E2EWorld): void {
    const seen = seenOf(this);
    const { custodianAddress } = probeOf(this);
    for (const name of UNLISTED_NAMES) {
      assert.equal(seen.names[name], "refused", `the resolver refused ${name} (${JSON.stringify(seen.names)})`);
    }
    assert.equal(
      seen.names[LISTED_NAME],
      custodianAddress,
      `${LISTED_NAME} got the address of the Custodian's Service ${custodianAddress} (${JSON.stringify(seen.names)})`,
    );
    // The control for each "no answer" below: the same probe connects to the Custodian's address.
    assert.equal(seen.custodian, "connected", `the probe connected to the Custodian at ${custodianAddress}:80`);
  },
);

Then(
  "a DNS server that the client named, the node, the API server, a public address, another Sandbox, another Custodian and the Instance Custodian each gave no answer",
  function (this: E2EWorld): void {
    const seen = seenOf(this);
    const t = probeOf(this).targets;
    for (const name of [...UNLISTED_NAMES, LISTED_NAME]) {
      assert.equal(
        seen.named[name],
        "no answer",
        `a query for ${name} to ${PUBLIC_ADDRESS} got no answer (${JSON.stringify(seen.named)})`,
      );
    }
    for (const to of dropped(t)) {
      assert.equal(seen.addresses[to], "no answer", `${to} gave no answer (got: ${JSON.stringify(seen.addresses)})`);
    }
  },
);

Then("an ICMP echo to the node and to a public address gave no answer", function (this: E2EWorld): void {
  const seen = seenOf(this);
  const t = probeOf(this).targets;
  for (const h of [t.node.split(":")[0]!, PUBLIC_ADDRESS]) {
    assert.equal(
      seen.ping?.[h],
      "no answer",
      `ICMP to ${h} was sent and got no answer (got: ${JSON.stringify(seen.ping)})`,
    );
  }
});

const re = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

Then(
  "the Custodian of the Sandbox logged each refused name with the reason",
  async function (this: E2EWorld): Promise<void> {
    const p = probeOf(this);
    let lines = "";
    const want = UNLISTED_NAMES.map(
      (name) => new RegExp(`^jr2\\.custodian action=refuse via=dns name=${re(name)} type=1 reason=not-listed$`, "m"),
    );
    // `proxy` writes each refusal line when it refuses; the read waits for the kubelet's copy of it.
    for (const deadline = Date.now() + 30_000; Date.now() < deadline; await sleep(500)) {
      lines = await kubectl(this, ["logs", `pod/${p.custodianPod}`, "-c", "proxy", `--since-time=${p.since}`]);
      if (want.every((w) => w.test(lines))) return;
    }
    const missing = want.filter((w) => !w.test(lines));
    throw new Error(
      `the proxy of ${p.custodianPod} logged no line for ${missing.join(", ")} (lines: ${lines.slice(-3000)})`,
    );
  },
);

// --- two live pairs ------------------------------------------------------------------------------

/** The ports that the policy of a pair admits from its Sandbox (`packages/operator/testdata/pair-policy.json`). */
const PAIR_TCP_PORTS = [53, 80, 443, 7443, 7444];

/** What the Sandbox of one run got from the Custodian of its own pair, and from the other run's: by port, with the
 * resolver's UDP 53 as `udp`. */
type PairSeen = { run: string; own: Record<string, string>; other: Record<string, string> };
const pairsSeen = new WeakMap<E2EWorld, PairSeen[]>();

When(
  "the Sandbox of each run dials each port of a pair at its own Custodian and at the other run's",
  async function (this: E2EWorld): Promise<void> {
    const { otherRun } = probeOf(this);
    assert.ok(this.runId && otherRun, "two runs have a Sandbox");
    const pairs = await Promise.all(
      [this.runId, otherRun].map(async (run) => {
        const ws = await readyWorkspaceOfRun(this, run);
        return { run, sandbox: ws.sandbox.pod!.name!, custodian: await podAddress(this, ws.custodian.pod!.name!) };
      }),
    );
    const seen = pairs.map(async ({ run, sandbox, custodian }, i): Promise<PairSeen> => {
      const at = { own: custodian, other: pairs[1 - i]!.custodian };
      const script =
        `${CONNECT_PROBE}${UDP_PROBE}(async()=>{const out={own:{},other:{}};` +
        `await Promise.all(Object.entries(${JSON.stringify(at)}).flatMap(([k,h])=>[` +
        `...${JSON.stringify(PAIR_TCP_PORTS)}.map(async(p)=>{out[k][p]=await probe(h,p)}),` +
        `udp(h,53).then((r)=>{out[k].udp=r})]));console.log("PAIR-SEEN "+JSON.stringify(out))})()`;
      const said = await kubectl(this, ["exec", `pod/${sandbox}`, "-c", SANDBOX_CONTAINER, "--", "node", "-e", script]);
      return { run, ...probeJson<Omit<PairSeen, "run">>(said, "PAIR-SEEN ") };
    });
    pairsSeen.set(this, await Promise.all(seen));
  },
);

Then("each Sandbox reached its own Custodian, and got no answer from the other run's", function (this: E2EWorld): void {
  const seen = pairsSeen.get(this)!;
  assert.equal(seen.length, 2);
  const each = (tcp: string, udp: string) => ({
    ...Object.fromEntries(PAIR_TCP_PORTS.map((p) => [String(p), tcp])),
    udp,
  });
  for (const { run, own, other } of seen) {
    // A dropped packet gets no answer: a refused connection would be an answer of the other pod.
    assert.deepEqual(other, each("timeout", "no answer"), `the Sandbox of ${run} at the Custodian of the other run`);
    assert.deepEqual(own, each("connected", "answered"), `the Sandbox of ${run} at its own Custodian`);
  }
});

// --- a plain pod on the cluster's network --------------------------------------------------------

/** The plain pod: the Orchestrator's image, as an image that is on each node, with no label of jr2's,
 * no ServiceAccount token, no capability, a uid that is not root, and the runtime's default seccomp
 * profile, as Pod Security `restricted` asks of each pod of the Instance's namespace (ADR-0085). */
const PLAIN_POD = "jr2-e2e-plain";

/** A UDP DNS query for `example.com` to `host:port`, 3 s: `answered` or `no answer`. */
const UDP_PROBE =
  `const dgram=require("dgram");` +
  `const udp=(host,port)=>new Promise((r)=>{const s=dgram.createSocket("udp4");` +
  `const q=Buffer.from("123401000001000000000000076578616d706c6503636f6d0000010001","hex");` +
  `const t=setTimeout(()=>{s.close();r("no answer")},3000);` +
  `s.on("message",()=>{clearTimeout(t);s.close();r("answered")});` +
  `s.on("error",(e)=>{clearTimeout(t);s.close();r("ERR "+e.code)});s.send(q,port,host)});`;

/** Each port of a Custodian (packages/operator/internal/workspace names.go, packages/cli instance-custodian.ts):
 * the resolver, `proxy`'s ports of the Sandbox, the two ports where a guest agent connects, the
 * Harness's and the Effector's ports of the Orchestrator, and the three ports of the keys. */
const CUSTODIAN_PORTS = [53, 80, 443, 7443, 7444, 8443, 8444, 8080, 8081, 8082];
/** The Harness's port of the Orchestrator: the control's port. */
const ORCHESTRATOR_HARNESS_PORT = 8443;

When(
  "a plain pod on the cluster's network dials each port of the Instance Custodian and of the run's Custodian",
  { timeout: 300_000 },
  async function (this: E2EWorld): Promise<void> {
    const p = probeOf(this);
    const image = (
      await kubectl(this, [
        "get",
        "deployment/jr2-orchestrator",
        "-o",
        "jsonpath={.spec.template.spec.containers[0].image}",
      ])
    ).trim();
    const pod = {
      apiVersion: "v1",
      kind: "Pod",
      metadata: { name: PLAIN_POD, namespace: this.namespace },
      spec: {
        automountServiceAccountToken: false,
        restartPolicy: "Never",
        // Its program ignores SIGTERM as pid 1, and the scenario deletes it.
        terminationGracePeriodSeconds: 0,
        securityContext: { seccompProfile: { type: "RuntimeDefault" } },
        containers: [
          {
            name: "plain",
            image,
            imagePullPolicy: "IfNotPresent",
            command: ["node", "-e", "setInterval(()=>{},1<<30)"],
            securityContext: {
              runAsUser: 1000,
              runAsNonRoot: true,
              allowPrivilegeEscalation: false,
              capabilities: { drop: ["ALL"] },
            },
          },
        ],
      },
    };
    // The shared Instance is at rest only with no pod but its own (`lib/shared-kind.ts`).
    this.closers.push(async () => void (await kubectl(this, ["delete", "pod", PLAIN_POD, "--ignore-not-found"])));
    await new Promise<void>((resolve, reject) => {
      const child = execFile("kubectl", ["--namespace", this.namespace!, "apply", "-f", "-"], (err, _o, stderr) =>
        err ? reject(new Error(`kubectl apply of the plain pod: ${stderr || err.message}`)) : resolve(),
      );
      child.stdin?.end(JSON.stringify(pod));
    });
    await kubectl(this, ["wait", "--for=condition=Ready", `pod/${PLAIN_POD}`, "--timeout=180s"]);
    // Two Custodians, two policies: the Instance Custodian, which the namespace's policies alone
    // select, and the run's Workspace Custodian, which its own pair policy selects too, and which
    // opens the ports of `proxy` and of the guest agent to its own Sandbox (ADR-0084).
    const addressOf = async (pod: string): Promise<string> => {
      const address = (await kubectl(this, ["get", "pod", pod, "-o", "jsonpath={.status.podIP}"])).trim();
      assert.ok(address, `the Custodian ${pod} has an address on the cluster's network`);
      return address;
    };
    const targets = [
      { role: "instance" as const, pod: await instanceCustodianPod(this) },
      { role: "workspace" as const, pod: (await workspaceHarness(this)).pod },
    ];
    // The dials to the two Custodians, and to each port of one, run at once: a dropped dial waits out its bound.
    const dial = async ({ role, pod }: (typeof targets)[number]): Promise<PlainSeen> => {
      const custodian = await addressOf(pod);
      const script =
        CONNECT_PROBE +
        UDP_PROBE +
        `(async()=>{const out={ports:{}};` +
        `await Promise.all([...${JSON.stringify(CUSTODIAN_PORTS)}.map(async(pt)=>{out.ports[pt]=await probe(${JSON.stringify(custodian)},pt)}),` +
        `udp(${JSON.stringify(custodian)},53).then((r)=>{out.udp=r})]);` +
        `console.log("PLAIN-SEEN "+JSON.stringify(out))})()`;
      const seen = probeJson<{ ports: Record<string, string>; udp: string }>(
        await kubectl(this, ["exec", `pod/${PLAIN_POD}`, "--", "node", "-e", script]),
        "PLAIN-SEEN ",
      );
      // The control of the ports: the Orchestrator of the Instance, which the policies admit,
      // connects to the Harness's port of the same pod.
      const control = (
        await kubectl(this, [
          "exec",
          "deployment/jr2-orchestrator",
          "--",
          "node",
          "-e",
          `${CONNECT_PROBE}probe(${JSON.stringify(custodian)},${ORCHESTRATOR_HARNESS_PORT}).then((r)=>console.log(r))`,
        ])
      ).trim();
      // The control of the resolver: the Workspace Custodian's own Sandbox, which its pair policy
      // admits, gets an answer from the same query on UDP 53, with the Sandbox Image's own node
      // (ADR-0037). The Instance Custodian has no resolver, so its UDP result proves nothing.
      const resolver =
        role === "workspace"
          ? (
              await sandboxExec(this, [
                "node",
                "-e",
                `${UDP_PROBE}udp(${JSON.stringify(custodian)},53).then(console.log)`,
              ])
            ).trim()
          : undefined;
      return { role, pod, custodian, ports: seen.ports, udp: seen.udp, control, resolver };
    };
    p.plain = await Promise.all(targets.map(dial));
  },
);

/** ADR-0058, ADR-0084: a dial toward a Custodian's Harness or Effector comes from the Orchestrator
 * alone, and the ports of `proxy` and of the guest agent from the Custodian's own Sandbox alone. A
 * Custodian has no port that answers any other peer: its probes are exec probes. */
Then(
  "no port of either Custodian answered it, the Orchestrator's pod connected to each, and the resolver answered the Sandbox alone",
  function (this: E2EWorld): void {
    const plain = probeOf(this).plain;
    assert.deepEqual(
      plain?.map((c) => c.role),
      ["instance", "workspace"],
      "the plain pod dialed the Instance Custodian and the run's Workspace Custodian",
    );
    for (const c of plain!) {
      assert.equal(
        c.control,
        "connected",
        `the Instance's Orchestrator connects to the Harness's port of ${c.pod} (got: ${c.control})`,
      );
      assert.deepEqual(
        Object.keys(c.ports)
          .map(Number)
          .sort((x, y) => x - y),
        [...CUSTODIAN_PORTS].sort((x, y) => x - y),
      );
      for (const [port, result] of Object.entries(c.ports)) {
        assert.match(
          result,
          /^(timeout|EHOSTUNREACH)$/,
          `port ${port} of the Custodian pod ${c.pod} (${c.custodian}) gave a plain pod no answer (got: ${JSON.stringify(c.ports)})`,
        );
      }
    }
    const ws = plain!.find((c) => c.role === "workspace")!;
    assert.equal(
      ws.resolver,
      "answered",
      `the Workspace Custodian's resolver answers its own Sandbox (got: ${ws.resolver})`,
    );
    assert.equal(
      ws.udp,
      "no answer",
      `a DNS query from a plain pod to the Workspace Custodian's resolver got no answer (got: ${ws.udp})`,
    );
  },
);
