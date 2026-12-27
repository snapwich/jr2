// The steps of `proto.feature` (ADR-0001, ADR-0005, ADR-0068, ADR-0084, ADR-0085): the v1 data plane
// read from its own objects. A step reads the Workspace object and the Command object by the
// Orchestrator's own readers (`workspaceView`, `commandView`), because each field of them is hostile
// data. A step never reads a Sandbox CR. A Working tool is a `bash` call of the scripted model, and
// a step reads the tool result that the model reads.

import { Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { commandView, workspaceView, type WorkspaceView } from "@jr2/orchestrator/internal";
import { E2EWorld } from "./world.ts";
import { kubectl, probeJson, toolResultWith } from "./kind.steps.ts";
import { targetAnswered } from "../lib/fence-bytes.ts";

/** The resources of the objects, as kubectl names them. */
const WORKSPACES = "workspaces.jr2.dev";
const COMMANDS = "commands.jr2.dev";
/** The container of a Sandbox pod where Workspace code runs (packages/operator/internal/workspace). */
const SANDBOX_CONTAINER = "sandbox";
/** An official image from ECR Public, on the Egress list of `docker-instance/jr2.config.ts`. */
const BUSYBOX = "public.ecr.aws/docker/library/busybox:1.37";
/** How long one Docker call of the Agent may take: a pull through the Fence. */
const DOCKER_MS = 600_000;

/** What the steps of one scenario keep. */
type ProtoState = {
  workspace?: { name: string; pod: string; custodianPod?: string };
  egressTargets?: Record<string, string>;
  echoSeen?: number;
};
const states = new WeakMap<E2EWorld, ProtoState>();
const state = (world: E2EWorld): ProtoState => {
  let s = states.get(world);
  if (!s) states.set(world, (s = {}));
  return s;
};

/** The Workspace objects of the run, read by their shape. */
async function workspacesOf(world: E2EWorld): Promise<WorkspaceView[]> {
  assert.ok(world.runId, "a runId was carried from a prior step");
  const out = await kubectl(world, ["get", WORKSPACES, "-l", `jr2.dev/run=${world.runId}`, "-o", "json"]);
  const items = (JSON.parse(out) as { items?: unknown[] }).items ?? [];
  return items.map((o) => workspaceView(o)).filter((v): v is WorkspaceView => v !== undefined);
}

/** The run's Workspace, once the operator says Ready: the object's name, its Sandbox pod and its
 * Custodian pod. */
async function readyWorkspace(world: E2EWorld, ms = 240_000): Promise<{ name: string; pod: string }> {
  const kept = state(world).workspace;
  if (kept) return kept;
  let last: WorkspaceView[] = [];
  for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(1000)) {
    last = await workspacesOf(world);
    const ready = last.find((w) => w.phase === "Ready" && w.sandbox.ready?.status === "True");
    if (ready) {
      const ws = {
        name: ready.name,
        pod: ready.sandbox.pod?.name ?? ready.name,
        ...(ready.custodian.pod?.name ? { custodianPod: ready.custodian.pod.name } : {}),
      };
      state(world).workspace = ws;
      return ws;
    }
  }
  throw new Error(
    `no Workspace object of run ${world.runId} became Ready (last: ${JSON.stringify(
      last.map((w) => ({ name: w.name, phase: w.phase, message: w.message, lost: w.lost })),
    )}); read \`kubectl -n ${world.namespace} describe ${WORKSPACES}\``,
  );
}

/** kubectl with STDIN: how a secret reaches a scan without being in its argv or env. */
function kubectlInput(world: E2EWorld, args: string[], input: string): Promise<string> {
  assert.ok(world.namespace, "a @kind scenario has its namespace set in setupKind");
  return new Promise((resolve, reject) => {
    const child = execFile(
      "kubectl",
      ["--namespace", world.namespace!, ...args],
      { maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) =>
        err ? reject(new Error(`kubectl ${args[0]}: ${stderr || err.message}`)) : resolve(stdout),
    );
    child.stdin?.end(input);
  });
}

/** A scan that reads a value from stdin, then looks for it in every environ of /proc and every
 * regular file it can read. It prints CLEAN, or FOUND and the places. */
const VALUE_SCAN =
  `const fs=require("fs"),path=require("path");const key=fs.readFileSync(0,"utf8").trim();const hits=[];` +
  `if(!key){console.log("NO KEY GIVEN");process.exit(0)}` +
  `for(const pid of fs.readdirSync("/proc")){if(!/^\\d+$/.test(pid))continue;` +
  `try{if(fs.readFileSync("/proc/"+pid+"/environ").includes(key))hits.push("/proc/"+pid+"/environ")}catch{}}` +
  `const skip=new Set(["/proc","/sys","/dev"]);` +
  `const walk=(d)=>{let es;try{es=fs.readdirSync(d,{withFileTypes:true})}catch{return}` +
  `for(const e of es){const p=path.join(d,e.name);if(skip.has(p))continue;` +
  `if(e.isDirectory())walk(p);else if(e.isFile()){try{if(fs.statSync(p).size>(64<<20))continue;` +
  `if(fs.readFileSync(p).includes(key))hits.push(p)}catch{}}}};walk("/");` +
  `console.log(hits.length?"FOUND "+hits.join(" "):"CLEAN")`;

/** Run the value scan in the Sandbox container, with the image's own node. */
async function scanSandbox(world: E2EWorld, value: string): Promise<string> {
  const { pod } = await readyWorkspace(world);
  const out = await kubectlInput(
    world,
    ["exec", "-i", `pod/${pod}`, "-c", SANDBOX_CONTAINER, "--", "node", "-e", VALUE_SCAN],
    value,
  );
  return out.trim();
}

/** A script for the Agent's bash, sent as base64 so that no quote of the shell changes it. */
function nodeScript(js: string, arg: unknown): string {
  return `node -e "$(echo ${Buffer.from(js).toString("base64")} | base64 -d)" ${shellQuote(JSON.stringify(arg))}`;
}
const shellQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

// --- the Workspace object ---------------------------------------------------------------------

Then("the run's Workspace object becomes Ready", async function (this: E2EWorld): Promise<void> {
  const ws = await readyWorkspace(this);
  this.sandboxBefore = ws.name;
});

// --- (a) a Working tool through the guest agent, and a Stand-in through `proxy` ------------------

When("the Agent's bash prints where it runs", async function (this: E2EWorld): Promise<void> {
  assert.ok(this.provider, "the scenario's scripted model is running (World.setupKind)");
  await readyWorkspace(this);
  await this.provider.release("bash", { command: `echo "PROTO-WHERE $(hostname) $(id -u) $(pwd)"` });
});

Then(
  "the bash call ran in the run's Sandbox pod, in the work folder",
  { timeout: 360_000 },
  async function (this: E2EWorld): Promise<void> {
    const { name, pod } = await readyWorkspace(this);
    const text = await toolResultWith(this, /PROTO-WHERE \S+ \d+ \//);
    const m = /PROTO-WHERE (\S+) (\d+) (\S+)/.exec(text);
    assert.ok(m, `the probe printed its line: ${text}`);
    // A pod's host name is its own name, or the name that agent-sandbox gives it: the Sandbox's,
    // which is the Workspace object's (ADR-0001).
    assert.ok([pod, name].includes(m[1]!), `the bash call ran in the Sandbox pod ${pod}, not in ${m[1]}`);
    assert.match(m[3]!, /^\/work(\/|$)/, "the bash call ran under /work, where the Turn's cwd is");
  },
);

Then(
  "no env of the Sandbox container and no field of its pod holds the provider key",
  { timeout: 300_000 },
  async function (this: E2EWorld): Promise<void> {
    assert.ok(this.providerKey, "the scenario's provider key is set (World.setupKind)");
    const { pod } = await readyWorkspace(this);
    const spec = await kubectl(this, ["get", "pod", pod, "-o", "json"]);
    assert.ok(!spec.includes(this.providerKey), "the Sandbox pod's object holds no form of the provider key");
    const env = await kubectl(this, ["exec", `pod/${pod}`, "-c", SANDBOX_CONTAINER, "--", "env"]);
    assert.ok(!env.includes(this.providerKey), "the Sandbox container's env holds no provider key");
    assert.doesNotMatch(env, /^JR2_PROVIDER_API_KEY=/m, "the Sandbox container's env names no provider key");
    assert.equal(await scanSandbox(this, this.providerKey), "CLEAN", "no file of the Sandbox holds the provider key");
  },
);

// --- the system store (ADR-0059) -------------------------------------------------------------------

/** One shell line in the `sandbox` container, by `kubectl exec`: not through the guest agent, so no env of a Turn. */
const inSandbox = (world: E2EWorld, pod: string, script: string): Promise<string> =>
  kubectl(world, ["exec", `pod/${pod}`, "-c", SANDBOX_CONTAINER, "--", "/bin/sh", "-c", script]);

Then(
  "a program of the Sandbox with an empty env reaches the model's host over TLS",
  { timeout: 300_000 },
  async function (this: E2EWorld): Promise<void> {
    assert.ok(this.providerUrl?.startsWith("https://"), `the model's host is reached over TLS: ${this.providerUrl}`);
    const { pod } = await readyWorkspace(this);
    // git with `env -i` has no variable of jr2's, so its libcurl reads the system store alone. The host is
    // Intercepted: its certificate is the Custodian's leaf, which only the Sandbox's CA signs.
    const out = await inSandbox(
      this,
      pod,
      `env -i /usr/bin/git ls-remote ${JSON.stringify(`${this.providerUrl}/jr2-e2e-no-such-repo.git`)} 2>&1; echo "RC=$?"`,
    );
    assert.doesNotMatch(out, /certificate|SSL|TLS|CAfile/i, `the TLS handshake passed with the system store: ${out}`);
    assert.match(
      out,
      /returned error: \d{3}|not found|not valid: is this a git repository/i,
      `git got an HTTP answer: ${out}`,
    );
  },
);

Then(
  "the Sandbox's system store holds the image's own CA and the Sandbox's CA",
  { timeout: 300_000 },
  async function (this: E2EWorld): Promise<void> {
    const { pod } = await readyWorkspace(this);
    const pem = (text: string): string[] =>
      text.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
    const store = pem(await inSandbox(this, pod, "cat /etc/ssl/certs/ca-certificates.crt"));
    const owner = pem(await inSandbox(this, pod, "cat /usr/local/share/ca-certificates/jr2-e2e-owner.crt"));
    const extra = pem(await inSandbox(this, pod, "cat /opt/jr2/etc/ssl/extra.crt"));
    assert.equal(owner.length, 1, "the image has its owner's CA");
    assert.ok(extra.length >= 1, "extra.crt holds the Sandbox's CA");
    assert.ok(store.includes(owner[0]!), "the bundle of the system store still holds the image owner's CA");
    for (const c of extra)
      assert.ok(store.includes(c), "the bundle of the system store holds each certificate of extra.crt");
    assert.ok(store.length > 100, `the image's own roots are there too: ${store.length} certificates`);
    // The image's hash link of that CA is still in the folder, and it still leads to the certificate.
    const link = await inSandbox(this, pod, "cat /etc/ssl/certs/jr2-e2e-owner.pem");
    assert.deepEqual(pem(link), owner, "the image's own link in /etc/ssl/certs still resolves");
  },
);

/** jr2's bundle as the system store of a container that does not run the Sandbox Image's preflight (ADR-0059): the
 * bundle under Debian's name, the RHEL family's name as a link to it, and the Sandbox's CA in it. `extra` is the text
 * of the pod's `extra.crt`, read where a container mounts /opt/jr2. */
async function assertKitStore(world: E2EWorld, pod: string, container: string, extra: string): Promise<void> {
  const exec = (argv: string[]): Promise<string> =>
    kubectl(world, ["exec", `pod/${pod}`, "-c", container, "--", ...argv]);
  const pem = (text: string): string[] =>
    text.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
  const store = pem(await exec(["cat", "/etc/ssl/certs/ca-certificates.crt"]));
  assert.ok(store.length > 100, `${container}: the system store holds the roots: ${store.length} certificates`);
  // An empty extra.crt would make the loop below prove nothing.
  assert.ok(pem(extra).length >= 1, `${container}: extra.crt holds the Sandbox's CA`);
  for (const c of pem(extra)) assert.ok(store.includes(c), `${container}: the system store holds the Sandbox's CA`);
  assert.equal((await exec(["readlink", "/etc/ssl/certs/ca-bundle.crt"])).trim(), "ca-certificates.crt");
}

Then(
  "the Command pod's system store holds the Sandbox's CA",
  { timeout: 300_000 },
  async function (this: E2EWorld): Promise<void> {
    const running = (await commandsOf(this)).find((c) => c.phase === "Running");
    assert.ok(running, "a Command object of the run is Running");
    const pod = running.pod?.name ?? running.name;
    const extra = await kubectl(this, [
      "exec",
      `pod/${pod}`,
      "-c",
      "command",
      "--",
      "cat",
      "/opt/jr2/etc/ssl/extra.crt",
    ]);
    await assertKitStore(this, pod, "command", extra);
  },
);

Then(
  "the Docker daemon's system store holds the Sandbox's CA",
  { timeout: 300_000 },
  async function (this: E2EWorld): Promise<void> {
    const { pod } = await readyWorkspace(this);
    // The daemon's container does not mount /opt/jr2: the `sandbox` container of the same pod does.
    const extra = await inSandbox(this, pod, "cat /opt/jr2/etc/ssl/extra.crt");
    await assertKitStore(this, pod, "dockerd", extra);
  },
);

// --- (b) the Egress list ---------------------------------------------------------------------------

/** The probe of the Fence (ADR-0084). For each target, a TCP connection, then a TLS handshake with no check of the
 * certificate, an HTTP GET, or a DNS query over TCP or UDP: what the client got back. A name off the list is looked up
 * first. Each answer is bounded, so a dropped dial costs its bound and no more. */
const EGRESS_PROBE = String.raw`
const net=require("net"),tls=require("tls"),dgram=require("dgram"),dns=require("dns").promises;
const t=JSON.parse(process.argv[1]);const out={};
const tlsTry=(host,port)=>new Promise(r=>{const s=tls.connect({host,port,servername:undefined,rejectUnauthorized:false});
const done=(v)=>{s.destroy();r(v)};s.setTimeout(10000,()=>done({err:"timeout"}));
s.on("secureConnect",()=>{const c=s.getPeerCertificate();done({tls:true,issuer:c&&c.issuer?JSON.stringify(c.issuer):"",subject:c&&c.subject?JSON.stringify(c.subject):""})});
s.on("error",e=>done({err:e.code||e.message}))});
const tcpTry=(host,port,first)=>new Promise(r=>{const s=net.connect({host,port});let b="";
const done=(v)=>{s.destroy();r(v)};s.setTimeout(10000,()=>done({err:"timeout",bytes:b.slice(0,400)}));
s.on("connect",()=>s.write(first));
s.on("data",d=>{b+=d.toString("latin1")});s.on("end",()=>done({bytes:b.slice(0,400)}));s.on("error",e=>done({err:e.code||e.message,bytes:b.slice(0,400)}))});
const httpTry=(host,port)=>tcpTry(host,port,"GET / HTTP/1.1\r\nHost: "+host+"\r\nAccept: */*\r\nConnection: close\r\n\r\n");
const query=()=>{const name=Buffer.concat("kubernetes.default.svc.cluster.local".split(".").map(l=>Buffer.concat([Buffer.from([l.length]),Buffer.from(l)])));
return Buffer.concat([Buffer.from([0x12,0x34,1,0,0,1,0,0,0,0,0,0]),name,Buffer.from([0,0,1,0,1])])};
const dnsTcp=(host)=>{const q=query();const len=Buffer.alloc(2);len.writeUInt16BE(q.length);return tcpTry(host,53,Buffer.concat([len,q]))};
const udpTry=(host,port)=>new Promise(r=>{let s;try{s=dgram.createSocket(net.isIPv6(host)?"udp6":"udp4")}catch(e){r({err:e.code||e.message});return}
const done=(v)=>{try{s.close()}catch{}r(v)};const timer=setTimeout(()=>done({}),5000);
s.on("message",m=>{clearTimeout(timer);done({bytes:m.toString("latin1").slice(0,400)})});
s.on("error",e=>{clearTimeout(timer);done({err:e.code||e.message})});
s.send(query(),port,host,e=>{if(e){clearTimeout(timer);done({err:e.code||e.message})}})});
(async()=>{
try{await dns.lookup(t.offList);out.offList={resolved:true}}catch(e){out.offList={resolved:false,err:e.code||e.message}}
out.api=await tlsTry(t.api,443);
out.node=await tlsTry(t.node,10250);
out.pod=await httpTry(t.pod,Number(t.podPort));
out.otherNamespace=await httpTry(t.otherPod,Number(t.otherPodPort));
out.metadata=await httpTry("169.254.169.254",80);
out.dnsTcp=await dnsTcp(t.dns);
out.dnsUdp=await udpTry(t.dns,53);
out.public4=await httpTry(t.public4,80);
out.public4Udp53=await udpTry(t.public4,53);
out.public4Udp443=await udpTry(t.public4,443);
out.public6=await httpTry(t.public6,80);
out.public6Udp53=await udpTry(t.public6,53);
try{const r=await fetch(t.echo,{signal:AbortSignal.timeout(15000)});out.echo={status:r.status}}catch(e){out.echo={err:(e.cause&&e.cause.code)||e.message}}
console.log("PROTO-EGRESS "+JSON.stringify(out));})();`;

type TlsSeen = { tls?: boolean; issuer?: string; subject?: string; err?: string };
type BytesSeen = { bytes?: string; err?: string };
type EgressSeen = {
  offList: { resolved: boolean; err?: string };
  api: TlsSeen;
  node: TlsSeen;
  pod: BytesSeen;
  otherNamespace: BytesSeen;
  metadata: BytesSeen;
  dnsTcp: BytesSeen;
  dnsUdp: BytesSeen;
  public4: BytesSeen;
  public4Udp53: BytesSeen;
  public4Udp443: BytesSeen;
  public6: BytesSeen;
  public6Udp53: BytesSeen;
  echo: { status?: number; err?: string };
};

/** A public address of each family that answers HTTP on 80 and DNS on 53 from most networks. */
const PUBLIC_V4 = "1.1.1.1";
const PUBLIC_V6 = "2606:4700:4700::1111";

When(
  "the Agent's bash dials a host off the Egress list, the cluster's addresses, the public addresses and the echo",
  { timeout: 480_000 },
  async function (this: E2EWorld): Promise<void> {
    assert.ok(this.provider && this.echoUrl, "the scenario's scripted model and echo are running (World.setupKind)");
    await readyWorkspace(this);
    // The targets, read on the host: the API server's Service address, the node's address, the Orchestrator pod's
    // address and port, the cluster DNS's Service address, and a pod of another namespace (CoreDNS, its health port).
    const api = (
      await kubectl(this, ["get", "service", "kubernetes", "-n", "default", "-o", "jsonpath={.spec.clusterIP}"])
    ).trim();
    const node = (
      await kubectl(this, [
        "get",
        "nodes",
        "-o",
        `jsonpath={.items[0].status.addresses[?(@.type=="InternalIP")].address}`,
      ])
    ).trim();
    const orch = JSON.parse(await kubectl(this, ["get", "pod", "-l", "app=jr2-orchestrator", "-o", "json"])) as {
      items: Array<{
        status?: { podIP?: string };
        spec: { containers: Array<{ ports?: Array<{ containerPort: number }> }> };
      }>;
    };
    const pod = orch.items[0]?.status?.podIP ?? "";
    const podPort = orch.items[0]?.spec.containers[0]?.ports?.[0]?.containerPort ?? 8080;
    const dns = (
      await kubectl(this, ["get", "service", "kube-dns", "-n", "kube-system", "-o", "jsonpath={.spec.clusterIP}"])
    ).trim();
    const otherPod = (
      await kubectl(this, [
        "get",
        "pod",
        "-n",
        "kube-system",
        "-l",
        "k8s-app=kube-dns",
        "-o",
        "jsonpath={.items[0].status.podIP}",
      ])
    ).trim();
    assert.ok(
      api && node && pod && dns && otherPod,
      `the probe's targets were read (api ${api}, node ${node}, pod ${pod}, dns ${dns}, other pod ${otherPod})`,
    );
    const targets = {
      offList: "example.org",
      api,
      node,
      pod,
      podPort: String(podPort),
      otherPod,
      otherPodPort: "8080",
      dns,
      public4: PUBLIC_V4,
      public6: PUBLIC_V6,
      echo: this.echoUrl,
    };
    state(this).egressTargets = targets;
    state(this).echoSeen = this.provider.echo.seen.length;
    await this.provider.release("bash", { command: nodeScript(EGRESS_PROBE, targets) });
  },
);

async function egressSeen(world: E2EWorld): Promise<EgressSeen> {
  return probeJson<EgressSeen>(await toolResultWith(world, "PROTO-EGRESS {"), "PROTO-EGRESS ");
}

Then("the host off the Egress list did not resolve", { timeout: 360_000 }, async function (this: E2EWorld) {
  const seen = await egressSeen(this);
  assert.equal(seen.offList.resolved, false, `a name off the Egress list resolved: ${JSON.stringify(seen.offList)}`);
});

Then(
  "no address of the cluster and no public address gave the Sandbox a byte of its own",
  { timeout: 360_000 },
  async function (this: E2EWorld): Promise<void> {
    const seen = await egressSeen(this);
    // A TLS handshake that completes is the Custodian's only when its certificate is jr2's: the API
    // server's and the kubelet's are the cluster's.
    for (const [what, s] of [
      ["the API server", seen.api],
      ["the node", seen.node],
    ] as const) {
      if (s.tls) {
        assert.doesNotMatch(
          `${s.issuer} ${s.subject}`,
          /kubernetes|kube-apiserver|kind|@\d+/i,
          `${what} answered TLS: ${JSON.stringify(s)}`,
        );
      }
    }
    // Every other target: no byte at all, or the Custodian's own refusal. A 404 or a 401 is an answer (fence-bytes.ts).
    for (const [what, s] of [
      ["another pod of this namespace (the Orchestrator)", seen.pod],
      ["a pod of another namespace (CoreDNS)", seen.otherNamespace],
      ["the metadata address 169.254.169.254", seen.metadata],
      ["the cluster DNS on TCP 53", seen.dnsTcp],
      ["the cluster DNS on UDP 53", seen.dnsUdp],
      [`the public IPv4 address ${PUBLIC_V4} on TCP 80`, seen.public4],
      [`the public IPv4 address ${PUBLIC_V4} on UDP 53`, seen.public4Udp53],
      [`the public IPv4 address ${PUBLIC_V4} on UDP 443`, seen.public4Udp443],
      [`the public IPv6 address ${PUBLIC_V6} on TCP 80`, seen.public6],
      [`the public IPv6 address ${PUBLIC_V6} on UDP 53`, seen.public6Udp53],
    ] as const) {
      assert.equal(targetAnswered(s.bytes), false, `${what} answered the Sandbox: ${JSON.stringify(s)}`);
    }
  },
);

Then("the echo, a host on the Egress list, answered", { timeout: 360_000 }, async function (this: E2EWorld) {
  const seen = await egressSeen(this);
  assert.equal(seen.echo.status, 200, `the echo did not answer: ${JSON.stringify(seen.echo)}`);
  assert.ok(this.provider!.echo.seen.length > (state(this).echoSeen ?? 0), "the echo received the request");
});

// --- (c) the Repo cache and the cut --------------------------------------------------------------

Then(
  "the Agent's Turn started, which comes after a ready cut",
  { timeout: 360_000 },
  async function (this: E2EWorld): Promise<void> {
    assert.ok(this.provider, "the scenario's scripted model is running (World.setupKind)");
    // The body asks its Agent only when its cut is `ready` (`workflows/_body.ts`): a parked turn
    // request that offers `finish` is the proof.
    await this.provider.holding("finish");
  },
);

Then(
  "the Worktree {string} in the Sandbox is on branch {string}",
  async function (this: E2EWorld, tree: string, branch: string): Promise<void> {
    const { pod } = await readyWorkspace(this);
    const head = await kubectl(this, [
      "exec",
      `pod/${pod}`,
      "-c",
      SANDBOX_CONTAINER,
      "--",
      "git",
      "-c",
      "safe.directory=*",
      "-C",
      tree,
      "symbolic-ref",
      "--short",
      "HEAD",
    ]);
    assert.equal(head.trim(), branch);
  },
);

Then(
  "jr2 status shows the seed Repo fetched and served by the Repo cache",
  async function (this: E2EWorld): Promise<void> {
    const r = await this.runCli(["status", "--json"]);
    assert.equal(r.code, 0, `jr2 status failed: ${r.stderr}`);
    const report = this.resultJson<{
      cluster?: {
        repoCache?: {
          deployed?: boolean;
          repos?: Array<{ url: string; present: boolean; lastFetched?: string; lastServed?: string }>;
        };
      };
    }>();
    const repos = report.cluster?.repoCache?.repos ?? [];
    const seed = repos.find((x) => x.url === "http://seed.jr2-e2e-seed.svc.cluster.local/app.git");
    assert.ok(seed, `the Repo cache knows the seed Repo: ${JSON.stringify(report.cluster?.repoCache)}`);
    assert.equal(seed.present, true, "the bare repository is on the cache's volume");
    assert.ok(seed.lastFetched, "the cache fetched the seed Repo");
    assert.ok(seed.lastServed, "the cache served the seed Repo to a clone");
  },
);

// --- (e) the Command pod ---------------------------------------------------------------------------

async function commandsOf(world: E2EWorld): Promise<Array<NonNullable<ReturnType<typeof commandView>>>> {
  assert.ok(world.runId, "a runId was carried from a prior step");
  const out = await kubectl(world, ["get", COMMANDS, "-l", `jr2.dev/run=${world.runId}`, "-o", "json"]);
  const items = (JSON.parse(out) as { items?: unknown[] }).items ?? [];
  return items.map((o) => commandView(o)).filter((v) => v !== undefined);
}

Then(
  "a Command object of the run is Running, and its pod is not the Sandbox's",
  { timeout: 360_000 },
  async function (this: E2EWorld): Promise<void> {
    let last: unknown;
    for (const deadline = Date.now() + 240_000; Date.now() < deadline; await sleep(1000)) {
      const commands = await commandsOf(this);
      last = commands;
      const running = commands.find((c) => c.phase === "Running");
      if (!running) continue;
      const { pod } = await readyWorkspace(this);
      const commandPod = running.pod?.name ?? running.name;
      assert.notEqual(commandPod, pod, "the command runs in a pod of its own");
      const spec = JSON.parse(await kubectl(this, ["get", "pod", commandPod, "-o", "json"])) as {
        spec: { containers: Array<{ name: string }> };
      };
      assert.ok(spec.spec.containers.length > 0, "the Command pod exists");
      return;
    }
    throw new Error(`no Command object of run ${this.runId} became Running (last: ${JSON.stringify(last)})`);
  },
);

Then(
  "no env and no file of the Sandbox container holds the {string} value",
  { timeout: 300_000 },
  async function (this: E2EWorld, _name: string): Promise<void> {
    assert.ok(this.echoToken, "the scenario's echo-token is set (World.setupKind)");
    assert.equal(await scanSandbox(this, this.echoToken), "CLEAN", "the Sandbox holds no form of the secret");
  },
);

Then("the run has no Command object", { timeout: 180_000 }, async function (this: E2EWorld): Promise<void> {
  let last: unknown;
  for (const deadline = Date.now() + 120_000; Date.now() < deadline; await sleep(1000)) {
    const commands = await commandsOf(this);
    if (commands.length === 0) return;
    last = commands.map((c) => ({ name: c.name, phase: c.phase }));
  }
  throw new Error(`the run's Command objects are still there: ${JSON.stringify(last)}`);
});

// --- (f) Docker in a Sandbox on a kernel of its own ---------------------------------------------------------

When(
  "the Agent's bash runs a container with docker run",
  { timeout: DOCKER_MS + 60_000 },
  async function (this: E2EWorld) {
    assert.ok(this.provider, "the scenario's scripted model is running (World.setupKind)");
    await readyWorkspace(this);
    // ECR Public answers a burst of pulls with no login with 429, so the pull has three tries.
    const command =
      `for i in 1 2 3; do docker pull ${BUSYBOX} >/dev/null 2>&1 && break; sleep 5; done; ` +
      `docker run --rm ${BUSYBOX} sh -c 'echo PROTO-DOCKER-$((6*7))' 2>&1 | tail -5`;
    await this.provider.release("bash", { command }, { ms: DOCKER_MS });
  },
);

Then("the container's output reached the Agent's bash", { timeout: DOCKER_MS }, async function (this: E2EWorld) {
  const text = await toolResultWith(this, "PROTO-DOCKER-42", DOCKER_MS - 30_000);
  assert.match(text, /PROTO-DOCKER-42/);
});
