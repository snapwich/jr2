// The Instance Custodian (ADR-0031, ADR-0058, ADR-0059): the objects that `jr2 up` applies for a Menu-only Agent's
// Harness, and the keys that it gives.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createPrivateKey, sign, verify, createPublicKey } from "node:crypto";
import {
  instanceCustodianObjects,
  instanceProxyFile,
  liveOffNodes,
  newCustodianKey,
  offNodesOf,
  rawPublicKeyOf,
  type InstanceCustodianInput,
} from "../src/converge/instance-custodian.ts";
import { KIT_COMMANDS } from "../src/converge/build.ts";

const input = (): InstanceCustodianInput => ({
  name: "demo",
  namespace: "jr2-demo",
  images: { harness: "h@sha256:1", proxy: "p@sha256:2", effector: "e@sha256:3" },
  probes: {
    harness: KIT_COMMANDS.harness.probe,
    proxy: KIT_COMMANDS.proxy.probe,
    effector: KIT_COMMANDS.effector.probe,
  },
  orchestratorKey: Buffer.alloc(32, 7).toString("base64"),
  orchestratorAddress: "jr2-orchestrator.jr2-demo.svc:9443",
  keys: { harness: newCustodianKey(), effector: newCustodianKey() },
  proxy: {
    held: [
      {
        name: "ANTHROPIC_API_KEY",
        secret: "jr2-held-secrets-instance",
        key: "ANTHROPIC_API_KEY",
        hosts: ["api.anthropic.com"],
      },
    ],
    targets: [{ id: "model-anthropic", url: "https://api.anthropic.com", secrets: ["ANTHROPIC_API_KEY"] }],
    harnessHeld: ["ANTHROPIC_API_KEY"],
  },
  harnessJson: "{}",
  harnessEnv: [],
  clusterCidrs: ["10.244.0.0/16", "10.96.0.0/16"],
  trust: false,
  priorityClass: "jr2-control",
  offNodes: [],
  digest: "d1",
});

type Item = { kind: string; metadata: { name: string }; spec?: any; data?: Record<string, string> };

test("the Instance Custodian: three containers, each with only its own mounts; each key a file of a subPath; the pod a custodian (ADR-0058)", () => {
  const items = (JSON.parse(instanceCustodianObjects(input())) as { items: Item[] }).items;
  assert.deepEqual(
    items.map((i) => `${i.kind}/${i.metadata.name}`),
    [
      "Secret/jr2-instance-custodian-harness",
      "Secret/jr2-effector-instance",
      "ConfigMap/jr2-instance-custodian",
      "Service/jr2-instance-custodian",
      "StatefulSet/jr2-instance-custodian",
    ],
  );
  const sts = items.find((i) => i.kind === "StatefulSet")!;
  const pod = sts.spec.template;
  assert.equal(
    pod.metadata.labels["jr2.dev/role"],
    "custodian",
    "the namespace's policies admit the Orchestrator alone",
  );
  const [harness, proxy, effector] = pod.spec.containers as Array<any>;
  assert.deepEqual([harness.name, proxy.name, effector.name], ["harness", "proxy", "effector"]);
  const env = (c: any) => Object.fromEntries(c.env.map((e: any) => [e.name, e.value]));
  assert.equal(env(harness).JR2_PLACEMENT, "instance");
  assert.equal(env(harness).JR2_KEY_DIR, "/var/run/jr2/keys");
  assert.equal(env(harness).JR2_HELD_SECRETS, "ANTHROPIC_API_KEY");
  assert.equal(env(harness).JR2_PROXY_LOOPBACK, "http://127.0.0.1:9080");
  assert.equal(env(effector).JR2_PLACEMENT, "instance");
  // The Harness writes its conversations where JR2_CONVERSATIONS_DIR says (custodian-main.ts), and the root is
  // read-only: the env names the folder of the volume that survives a restart (ADR-0031).
  const conversations = harness.volumeMounts.find((m: any) => m.name === "conversations");
  assert.ok(conversations, "the harness mounts the conversations volume");
  assert.equal(env(harness).JR2_CONVERSATIONS_DIR, conversations.mountPath);
  assert.equal(harness.securityContext.readOnlyRootFilesystem, true);
  // A Secret volume's file is a link, which the Harness opens with O_NOFOLLOW: the key is one file of a subPath.
  assert.deepEqual(
    harness.volumeMounts.find((m: any) => m.name === "harness-key"),
    { name: "harness-key", mountPath: "/var/run/jr2/keys/harness.key", subPath: "harness.key", readOnly: true },
  );
  assert.ok(effector.volumeMounts.some((m: any) => m.subPath === "effector.key"));
  // No Secret in the Harness but its own key; the Held secret's Secret in proxy alone.
  const secretVolumes = new Set(
    (pod.spec.volumes as Array<any>).filter((v) => v.secret || v.projected).map((v) => v.name),
  );
  assert.deepEqual(
    harness.volumeMounts.filter((m: any) => secretVolumes.has(m.name)).map((m: any) => m.name),
    ["harness-key"],
  );
  assert.deepEqual(
    proxy.volumeMounts.filter((m: any) => secretVolumes.has(m.name)).map((m: any) => m.mountPath),
    ["/var/run/jr2/secrets"],
  );
  // proxy holds the one key that is bound, as a file named for the Held secret, and no other key of the Secret
  // (ADR-0059).
  const held = (pod.spec.volumes as Array<any>).find((v) => v.name === "held-secrets");
  assert.deepEqual(held.projected.sources, [
    { secret: { name: "jr2-held-secrets-instance", items: [{ key: "ANTHROPIC_API_KEY", path: "ANTHROPIC_API_KEY" }] } },
  ]);
  assert.ok(
    (pod.spec.volumes as Array<any>).every((v) => v.secret === undefined || Array.isArray(v.secret.items)),
    "no Secret volume mounts a whole Secret",
  );
  const proxyFile = JSON.parse(items.find((i) => i.kind === "ConfigMap")!.data!["proxy.json"]!);
  assert.deepEqual(proxyFile, instanceProxyFile(input()));
  assert.equal(proxyFile.role, "instance");
  assert.equal(proxyFile.secrets[0]!.file, "/var/run/jr2/secrets/ANTHROPIC_API_KEY", "the file is the item's path");
  assert.deepEqual(proxyFile.egress, [], "the Instance Custodian has no Sandbox, so no Egress list");
  const cm = JSON.stringify(items.find((i) => i.kind === "ConfigMap"));
  assert.ok(!cm.includes("PRIVATE KEY"), "no key in the ConfigMap");
});

test("the Instance Custodian's pod opts out of a voluntary disruption, as a Sandbox's Custodian does (ADR-0060)", () => {
  const items = (JSON.parse(instanceCustodianObjects(input())) as { items: Item[] }).items;
  const annotations = items.find((i) => i.kind === "StatefulSet")!.spec.template.metadata.annotations;
  assert.equal(annotations["cluster-autoscaler.kubernetes.io/safe-to-evict"], "false");
  assert.equal(annotations["karpenter.sh/do-not-disrupt"], "true");
});

test("the Instance Custodian asks for 350m and 1280Mi; `proxy` and `effector` have a memory limit of 1Gi above their request, and no container has a cpu limit (ADR-0060)", () => {
  const items = (JSON.parse(instanceCustodianObjects(input())) as { items: Item[] }).items;
  const pod = (items.find((i) => i.kind === "StatefulSet") as any).spec.template;
  const resources = Object.fromEntries((pod.spec.containers as Array<any>).map((c) => [c.name, c.resources]));
  assert.deepEqual(resources, {
    harness: { requests: { cpu: "250m", memory: "1Gi" }, limits: { memory: "1Gi" } },
    proxy: { requests: { cpu: "50m", memory: "128Mi" }, limits: { memory: "1Gi" } },
    effector: { requests: { cpu: "50m", memory: "128Mi" }, limits: { memory: "1Gi" } },
  });
});

test("each emptyDir of the Instance Custodian's pod has a sizeLimit, so no volume can fill the node's disk (ADR-0060)", () => {
  const items = (JSON.parse(instanceCustodianObjects(input())) as { items: Item[] }).items;
  const pod = (items.find((i) => i.kind === "StatefulSet") as any).spec.template;
  const dirs = (pod.spec.volumes as Array<any>).filter((v) => v.emptyDir !== undefined);
  assert.ok(dirs.length >= 3);
  for (const v of dirs) assert.ok(v.emptyDir.sizeLimit, `${v.name} has a sizeLimit`);
});

test("the public key that the Orchestrator pins is the key that the Harness proves", () => {
  const pem = newCustodianKey();
  const raw = Buffer.from(rawPublicKeyOf(pem), "base64");
  assert.equal(raw.length, 32);
  const sig = sign(null, Buffer.from("x"), createPrivateKey(pem));
  const pub = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: raw.toString("base64url") }, format: "jwk" });
  assert.ok(verify(null, Buffer.from("x"), pub, sig));
});

test("the Instance Custodian's proxy file carries a Held secret's stated scheme, so its swap changes that scheme alone (ADR-0059)", () => {
  const base = input();
  const held = [
    { ...base.proxy.held[0]!, scheme: "Splunk" },
    { ...base.proxy.held[0]!, name: "OTHER", key: "OTHER" },
  ];
  const file = instanceProxyFile({ ...base, proxy: { ...base.proxy, held } });
  assert.equal(file.secrets[0]?.scheme, "Splunk");
  assert.equal("scheme" in file.secrets[1]!, false, "absent: the token schemes and the bare Stand-in");
});

test("the list of nodes that the pod stays off loses a node only where the Fence holds now or the node left the cluster, and only when the list must change (ADR-0084)", async () => {
  const nodes = ["a", "b", "x", "y", "z"];
  for (const [live, off, holds, want, why] of [
    [["x"], [], ["a"], ["x"], "x is cordoned"],
    [["x"], [], ["a", "x"], ["x"], "x holds again: a shorter list would restart the pod"],
    [["gone"], [], ["a"], ["gone"], "the node left the cluster: a shorter list would restart the pod"],
    [["y", "x"], ["x"], ["a"], ["y", "x"], "the live order stays"],
    [["x"], ["y"], ["a", "x"], ["y"], "a new node: the pod restarts, and x goes, which holds now"],
    [["x"], ["z"], ["y"], ["x", "z"], "a new node, and x had no Trial now"],
    [["x", "gone"], ["z"], ["y"], ["x", "z"], "a new node, and one that left the cluster"],
    [["x", "z"], ["z", "y"], ["a"], ["x", "z", "y"], "a new node, and one that fails again"],
    [["x"], [], ["x"], [], "the one node that holds now is in the live list"],
    [["a", "b"], [], ["b"], ["a"], "the one node that holds now is in the live list, and a is cordoned"],
    [["x"], [], [], ["x"], "no node runs an ordinary pod now"],
    [[], ["x"], ["a"], ["x"], "no live list"],
    [[], [], ["a"], [], "none"],
  ] as const) {
    assert.deepEqual(offNodesOf({ live, off, holds, nodes }), want, why);
  }
  // The read gives what the template states, and a read that fails is no absent list.
  const { items } = JSON.parse(instanceCustodianObjects({ ...input(), offNodes: ["b", "a"] })) as { items: Item[] };
  const asked: unknown[] = [];
  const kube = (found: unknown[]) => ({ listJson: async <T>(o: unknown) => (asked.push(o), found as T[]) });
  const at = { namespace: "myinst" };
  assert.deepEqual(await liveOffNodes(kube(items.filter((i) => i.kind === "StatefulSet")), at), ["b", "a"]);
  assert.deepEqual(asked, [
    { kind: "statefulset", fieldSelector: "metadata.name=jr2-instance-custodian", namespace: "myinst" },
  ]);
  assert.deepEqual(await liveOffNodes(kube([]), at), []);
  // Another writer changed the template: only the names that a required term keeps the pod off count.
  const named = (...values: string[]) => ({ key: "metadata.name", operator: "NotIn", values });
  const required = (...nodeSelectorTerms: object[]) => ({
    nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms } },
  });
  const expression = { key: "pool", operator: "NotIn", values: ["x"] };
  for (const [affinity, want] of [
    [{ podAntiAffinity: { requiredDuringSchedulingIgnoredDuringExecution: [{ topologyKey: "zone" }] } }, []],
    [
      {
        nodeAffinity: {
          preferredDuringSchedulingIgnoredDuringExecution: [{ weight: 1, preference: { matchFields: [named("a")] } }],
        },
      },
      [],
    ],
    [required({ matchExpressions: [expression] }), []],
    [required({ matchFields: [{ ...named("a"), operator: "In" }, named("b")] }), ["b"]],
    [required({ matchFields: [named("a", "b")] }, { matchFields: [named("a")] }), ["a", "b"]],
    [{ nodeAffinity: {} }, []],
    [undefined, []],
  ] as const) {
    const changed = { spec: { template: { spec: { affinity } } } };
    assert.deepEqual(await liveOffNodes(kube([changed]), at), want, JSON.stringify(affinity));
  }
  await assert.rejects(liveOffNodes({ listJson: () => Promise.reject(new Error("no answer")) }, at), /no answer/);
});

test("the pod stays off the nodes where the Fence does not hold: one name in each expression of one term (ADR-0084)", () => {
  const podOf = (offNodes: string[]) =>
    (JSON.parse(instanceCustodianObjects({ ...input(), offNodes })) as { items: Item[] }).items.find(
      (i) => i.kind === "StatefulSet",
    )!.spec.template.spec;
  assert.equal(podOf([]).affinity, undefined);
  assert.deepEqual(podOf(["a", "b"]).affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution, {
    nodeSelectorTerms: [
      {
        matchFields: [
          { key: "metadata.name", operator: "NotIn", values: ["a"] },
          { key: "metadata.name", operator: "NotIn", values: ["b"] },
        ],
      },
    ],
  });
});
