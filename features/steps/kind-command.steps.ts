// A Command pod behind the Fence of its Workspace's Sandbox (ADR-0068, ADR-0084): no connection from
// the Sandbox reaches it. The `listening` workflow runs a credentialed command that listens on a
// port of its Command pod while the Workspace's Agent works. The step first proves that the port
// answers: a probe in the Command pod itself dials the pod's own address and gets the listener's
// line. Then the Agent's bash, which runs in the Sandbox as planted code does, dials the same
// address and port, and gets no connection. After that dial, the probe in the Command pod gets the
// line again from the same pod, at the same address, with no restart of the command, so the port
// answered for the whole time of the Sandbox's dial. The policies that state it are read too.

import { Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { targetAnswered } from "../lib/fence-bytes.ts";
import { kubectl, liveWorkspace, probeJson, runningCommandPod, toolResultWith, waitForAttached } from "./kind.steps.ts";
import type { E2EWorld } from "./world.ts";

/** The port where the `listening` workflow's command listens (`LISTEN_PORT` of
 * `features/kind-instance/workflows/listening.ts`). */
const LISTEN_PORT = 7219;
/** The line that the listener writes to each connection. */
const LISTENER_LINE = "jr2-command-pod";

/** A TCP connection that reads for 8 s, run with the image's own node (ADR-0037): `connected` when
 * the connection was made, the bytes that came back, and how it ended. It prints one line,
 * `CMD-PROBE <json>`. */
const REPLY_PROBE = String.raw`
const net=require("net");const [host,port]=process.argv.slice(1);let b="",c=false;
const s=net.connect({host,port:Number(port)});
const done=(v)=>{s.destroy();console.log("CMD-PROBE "+JSON.stringify({connected:c,bytes:b.slice(0,200),...v}));process.exit(0)};
s.setTimeout(8000,()=>done({err:"timeout"}));s.on("connect",()=>{c=true});s.on("data",d=>{b+=d.toString("latin1")});
s.on("end",()=>done({}));s.on("error",e=>done({err:e.code||e.message}));`;

type ProbeSeen = { connected: boolean; bytes: string; err?: string };

/** The Command pod of the run as the first probe saw it: its name, address, uid and the restart
 * count of its `command` container, kept for the steps after. */
type Listener = { pod: string; address: string; uid: string; restarts: number };
const listeners = new WeakMap<E2EWorld, Listener>();

/** The REPLY_PROBE run in the Command pod's own `command` container against its own address. */
async function probeInPod(world: E2EWorld, pod: string, address: string): Promise<ProbeSeen> {
  const out = await kubectl(world, [
    "exec",
    `pod/${pod}`,
    "-c",
    "command",
    "--",
    "node",
    "-e",
    REPLY_PROBE,
    address,
    String(LISTEN_PORT),
  ]);
  return probeJson<ProbeSeen>(out, "CMD-PROBE ");
}

/** The pod's address, uid and the restart count of its `command` container. */
async function podState(world: E2EWorld, pod: string): Promise<Omit<Listener, "pod">> {
  const view = JSON.parse(await kubectl(world, ["get", "pod", pod, "-o", "json"])) as {
    metadata: { uid: string };
    status: { podIP?: string; containerStatuses?: Array<{ name: string; restartCount: number }> };
  };
  const command = view.status.containerStatuses?.find((c) => c.name === "command");
  assert.ok(command, `the Command pod ${pod} has a command container`);
  return { address: view.status.podIP ?? "", uid: view.metadata.uid, restarts: command.restartCount };
}

Then(
  "the credentialed command listens in its Command pod, and a probe in that pod gets its answer at the pod's address",
  { timeout: 360_000 },
  async function (this: E2EWorld): Promise<void> {
    const pod = await runningCommandPod(this);
    const { address } = await podState(this, pod);
    assert.ok(address, `the Command pod ${pod} has an address`);
    // The control: the port answers at the pod's address, so a later "no connection" is the Fence's
    // and not a listener that is not there. The command can start after its pod is Running.
    let seen: ProbeSeen | undefined;
    for (const deadline = Date.now() + 120_000; Date.now() < deadline; await sleep(1000)) {
      seen = await probeInPod(this, pod, address);
      if (seen.bytes.includes(LISTENER_LINE)) {
        // The state after the answer: the last step compares it, so a restart between the two
        // probes shows.
        listeners.set(this, { pod, ...(await podState(this, pod)) });
        return;
      }
    }
    assert.fail(`the command never answered at ${address}:${LISTEN_PORT} in its Command pod: ${JSON.stringify(seen)}`);
  },
);

When("the Agent's bash dials the Command pod's address and port", async function (this: E2EWorld): Promise<void> {
  await waitForAttached(this);
  assert.ok(this.provider, "the scenario's scripted model is running (World.setupKind)");
  const listener = listeners.get(this);
  assert.ok(listener, "the step before found the Command pod");
  // The Sandbox Image's own node, on its PATH (ADR-0037).
  const script = Buffer.from(REPLY_PROBE).toString("base64");
  await this.provider.release("bash", {
    command: `node -e "$(echo ${script} | base64 -d)" ${listener.address} ${LISTEN_PORT}`,
  });
});

/** A NetworkPolicy as these steps read it. */
type PolicyView = {
  spec: {
    podSelector?: {
      matchLabels?: Record<string, string>;
      matchExpressions?: Array<{ key: string; operator: string; values?: string[] }>;
    };
    policyTypes?: string[];
    ingress?: unknown[];
    egress?: Array<{ to?: Array<{ podSelector?: { matchLabels?: Record<string, string> } }> }>;
  };
};

async function policy(world: E2EWorld, name: string): Promise<PolicyView> {
  return JSON.parse(await kubectl(world, ["get", "networkpolicy", name, "-o", "json"])) as PolicyView;
}

/**
 * ADR-0068, ADR-0084: "It cannot reach the Sandbox, and the Sandbox cannot reach it." The Agent's
 * bash made no TCP connection to the Command pod: the dial ends at the probe's own time, or as an
 * unreachable host, and no byte of the listener came back. The policies that state it: the
 * operator's policy of the pair's Command pods admits no ingress and one peer, the pair's
 * Custodian; the Sandbox's admits one peer, the same Custodian; and `jr2 up`'s policy denies all
 * traffic of each pod with the role of a Command pod.
 */
Then(
  "the Agent's bash made no connection to the Command pod, and the policy of the Command pods admits no ingress",
  { timeout: 360_000 },
  async function (this: E2EWorld): Promise<void> {
    const listener = listeners.get(this);
    assert.ok(listener, "the step before found the Command pod");
    const seen = probeJson<ProbeSeen>(await toolResultWith(this, "CMD-PROBE {"), "CMD-PROBE ");
    assert.equal(seen.connected, false, `the Sandbox made a connection to the Command pod: ${JSON.stringify(seen)}`);
    assert.match(
      seen.err ?? "",
      /^(timeout|EHOSTUNREACH|ENETUNREACH)$/,
      `the dial ended as a dropped connection: ${JSON.stringify(seen)}`,
    );
    assert.ok(!seen.bytes.includes(LISTENER_LINE), `the listener answered the Sandbox: ${JSON.stringify(seen)}`);
    assert.equal(targetAnswered(seen.bytes), false, `the Command pod answered the Sandbox: ${JSON.stringify(seen)}`);

    // The control again, after the Sandbox's dial: the same pod, at the same address, with no
    // restart of its command, still answers. So the listener was live for the whole dial, and the
    // dial's end is the Fence's, not a pod or a command that went.
    const after = await probeInPod(this, listener.pod, listener.address);
    assert.ok(
      after.bytes.includes(LISTENER_LINE),
      `after the Sandbox's dial, the command did not answer in its Command pod: ${JSON.stringify(after)}`,
    );
    assert.deepEqual(
      await podState(this, listener.pod),
      { address: listener.address, uid: listener.uid, restarts: listener.restarts },
      "the Command pod is the same pod, at the same address, with no restart of its command",
    );

    const { pair } = await liveWorkspace(this);
    const labels = JSON.parse(
      await kubectl(this, ["get", "pod", listener.pod, "-o", "jsonpath={.metadata.labels}"]),
    ) as Record<string, string>;
    assert.equal(labels["jr2.dev/role"], "command", "the Command pod has the role of a Command pod");
    assert.equal(labels["jr2.dev/pair"], pair, "the Command pod has its Workspace's pair label");
    const custodian = { "jr2.dev/pair": pair, "jr2.dev/role": "custodian" };

    const commands = await policy(this, `jr2-commands-${pair}`);
    assert.deepEqual(commands.spec.podSelector?.matchLabels, { "jr2.dev/pair": pair, "jr2.dev/role": "command" });
    assert.deepEqual([...(commands.spec.policyTypes ?? [])].sort(), ["Egress", "Ingress"]);
    assert.deepEqual(commands.spec.ingress ?? [], [], "the Command pods' policy admits no ingress");
    assert.deepEqual(
      (commands.spec.egress ?? []).flatMap((rule) => (rule.to ?? []).map((peer) => peer.podSelector?.matchLabels)),
      [custodian],
      "a Command pod's one peer is its Workspace's Custodian",
    );

    const sandbox = await policy(this, `jr2-sandbox-${pair}`);
    assert.deepEqual(
      (sandbox.spec.egress ?? []).flatMap((rule) => (rule.to ?? []).map((peer) => peer.podSelector?.matchLabels)),
      [custodian],
      "the Sandbox's one peer is its Custodian",
    );

    const deny = await policy(this, "jr2-deny-workspace-code");
    const roles = deny.spec.podSelector?.matchExpressions?.find((e) => e.key === "jr2.dev/role");
    assert.equal(roles?.operator, "In");
    assert.ok(roles?.values?.includes("command"), `jr2 up's policy denies the traffic of each Command pod`);
    assert.deepEqual(deny.spec.ingress ?? [], []);
    assert.deepEqual(deny.spec.egress ?? [], []);
  },
);
