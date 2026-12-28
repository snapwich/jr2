import assert from "node:assert/strict";
import { test } from "node:test";

import { resolveSize, type SandboxConfig } from "@jr2/orchestrator/internal";
import {
  allSandboxNodes,
  anyNodeHolds,
  buildNodes,
  excludedBecause,
  lacksHandler,
  largestSizes,
  nodeSetsOf,
  placementAt,
  placementOf,
  podOverhead,
  sandboxNodes,
  tolerates,
  type NodeObject,
} from "../src/converge/nodes.ts";

const node = (name: string, over: Partial<NodeObject> = {}): NodeObject => ({
  metadata: { name, ...(over.metadata ?? {}) },
  ...(over.spec ? { spec: over.spec } : {}),
  status: { nodeInfo: { architecture: "arm64" } },
});
const cp = node("cp", { spec: { taints: [{ key: "node-role.kubernetes.io/control-plane", effect: "NoSchedule" }] } });
const gpu = node("gpu", {
  metadata: { name: "gpu", labels: { "nvidia.com/gpu.present": "true" } },
  spec: { taints: [{ key: "gpu", value: "true", effect: "NoSchedule" }] },
});
const worker = node("worker");
const cordoned = node("old", { spec: { unschedulable: true } });
/** One registered Workspace, as the walk gives it. */
const ws = (workflow: string, nodeClass?: string, memory = "2Gi") => ({
  workflow,
  size: resolveSize({ limits: { memory } }, undefined),
  carried: nodeClass !== undefined ? { nodeClass } : {},
});
const names = (nodes: readonly NodeObject[]) => nodes.map((n) => n.metadata.name);
const soft = node("soft", { spec: { taints: [{ key: "spot", effect: "PreferNoSchedule" }] } });

test("a Sandbox node is where an ordinary pod lands: not cordoned, no untolerated taint — no jr2 label (ADR-0052)", () => {
  const { nodes, excluded } = sandboxNodes([cp, gpu, worker, cordoned, soft], undefined);
  assert.deepEqual(
    nodes.map((n) => n.metadata.name),
    ["worker", "soft"],
    "a PreferNoSchedule taint is a preference, not an exclusion",
  );
  assert.deepEqual(excluded, [
    {
      name: "cp",
      reason: "taint node-role.kubernetes.io/control-plane:NoSchedule is not tolerated by sandbox.tolerations",
    },
    { name: "gpu", reason: "taint gpu=true:NoSchedule is not tolerated by sandbox.tolerations" },
    { name: "old", reason: "cordoned (spec.unschedulable)" },
  ]);
});

test("`sandbox.tolerations` admits a tainted node and `sandbox.nodeSelector` narrows to a labeled one", () => {
  const placement = {
    nodeSelector: { "nvidia.com/gpu.present": "true" },
    tolerations: [{ key: "gpu", operator: "Equal" as const, value: "true", effect: "NoSchedule" as const }],
  };
  const { nodes, excluded } = sandboxNodes([cp, gpu, worker], placement);
  assert.deepEqual(
    nodes.map((n) => n.metadata.name),
    ["gpu"],
  );
  assert.deepEqual(excluded, [
    { name: "cp", reason: "lacks the label nvidia.com/gpu.present that sandbox.nodeSelector requires" },
    { name: "worker", reason: "lacks the label nvidia.com/gpu.present that sandbox.nodeSelector requires" },
  ]);
  assert.equal(
    excludedBecause(
      node("wrong", { metadata: { name: "wrong", labels: { "nvidia.com/gpu.present": "false" } } }),
      placement,
    ),
    "label nvidia.com/gpu.present=false is not the nvidia.com/gpu.present=true that sandbox.nodeSelector requires",
  );
});

test("tolerates follows the scheduler's matching rules", () => {
  const taint = { key: "gpu", value: "true", effect: "NoSchedule" };
  assert.ok(tolerates({ operator: "Exists" }, taint), "empty key + Exists matches everything");
  assert.ok(tolerates({ key: "gpu", operator: "Exists" }, taint), "Exists ignores the value");
  assert.ok(tolerates({ key: "gpu", value: "true" }, taint), "Equal is the default operator");
  assert.ok(tolerates({ key: "gpu", value: "true", effect: "NoSchedule" }, taint));
  assert.ok(!tolerates({ key: "gpu", value: "false" }, taint));
  assert.ok(!tolerates({ key: "gpu", value: "true", effect: "NoExecute" }, taint), "an effect named must match");
  assert.ok(!tolerates({ key: "other", operator: "Exists" }, taint));
  assert.ok(!tolerates({}, taint), "an empty toleration with the default Equal matches nothing");
});

test("the build set is the union of ordinary-pod nodes and Sandbox nodes (ADR-0045 as rewritten)", () => {
  const tolerateGpu = { tolerations: [{ key: "gpu", operator: "Exists" as const }] };
  const sets = (nodes: NodeObject[], sandbox: SandboxConfig | undefined) => nodeSetsOf(nodes, sandbox, [ws("a")]);
  assert.deepEqual(
    buildNodes([cp, gpu, worker, cordoned], sets([cp, gpu, worker, cordoned], undefined)).map((n) => n.metadata.name),
    ["worker"],
    "a tainted pool no Sandbox reaches is not built for",
  );
  assert.deepEqual(
    buildNodes([cp, gpu, worker, cordoned], sets([cp, gpu, worker, cordoned], tolerateGpu)).map((n) => n.metadata.name),
    ["gpu", "worker"],
    "admitting the pool for Sandboxes adds it to the build set",
  );
  assert.deepEqual(
    buildNodes(
      [cp, gpu, worker],
      sets([cp, gpu, worker], { nodeSelector: { "nvidia.com/gpu.present": "true" }, ...tolerateGpu }),
    ).map((n) => n.metadata.name),
    ["gpu", "worker"],
    "a selector narrows the Sandbox nodes, never the Orchestrator's own",
  );
});

test("anyNodeHolds: a node whose allocatable covers the whole Size holds it; no allocatable is unknown (ADR-0060)", () => {
  const size = resolveSize({ limits: { memory: "3Gi", cpu: "2" } }, undefined);
  const sized = (name: string, allocatable?: Record<string, string>): NodeObject => ({
    metadata: { name },
    ...(allocatable ? { status: { allocatable } } : {}),
  });
  assert.equal(
    anyNodeHolds([sized("a", { memory: "2Gi", cpu: "8" }), sized("b", { memory: "8Gi", cpu: "2" })], size),
    true,
  );
  assert.equal(
    anyNodeHolds([sized("a", { memory: "2Gi", cpu: "8" }), sized("b", { memory: "8Gi", cpu: "1500m" })], size),
    false,
  );
  assert.equal(anyNodeHolds([sized("a")], size), undefined, "unknown, never a no");
  assert.equal(anyNodeHolds([], size), undefined);
});

test("anyNodeHolds: a node must also hold the overhead of the RuntimeClass on top of the Size (ADR-0085, ADR-0064)", () => {
  const size = resolveSize({ limits: { memory: "3Gi", cpu: "2" } }, undefined);
  const node: NodeObject = { metadata: { name: "a" }, status: { allocatable: { memory: "3Gi", cpu: "2" } } };
  assert.equal(anyNodeHolds([node], size), true, "with no overhead, the Size alone");
  assert.equal(anyNodeHolds([node], size, { memoryBytes: 512 * 2 ** 20, cpuMillis: 250 }), false);
  const roomy: NodeObject = { metadata: { name: "b" }, status: { allocatable: { memory: "4Gi", cpu: "3" } } };
  assert.equal(anyNodeHolds([roomy], size, { memoryBytes: 512 * 2 ** 20, cpuMillis: 250 }), true);
});

// --- Node classes (ADR-0052) ---------------------------------------------------------------------

const big = node("big", { metadata: { name: "big", labels: { pool: "highmem" } } });
const small = node("small", { metadata: { name: "small", labels: { pool: "agents" } } });
const classed: SandboxConfig = {
  nodeSelector: { pool: "agents" },
  tolerations: [{ key: "agents", operator: "Exists" }],
  nodeClasses: { highmem: { nodeSelector: { pool: "highmem" } }, "any-node": {}, unused: { nodeSelector: { x: "y" } } },
};

test("a Node class replaces the Instance's own selection, whole; an unmapped one is never the default set (ADR-0052)", () => {
  assert.deepEqual(placementOf(classed), {
    nodeSelector: { pool: "agents" },
    tolerations: [{ key: "agents", operator: "Exists" }],
  });
  assert.deepEqual(placementOf(classed, "highmem"), { nodeSelector: { pool: "highmem" } }, "no toleration comes along");
  assert.deepEqual(placementOf(classed, "any-node"), {}, "an empty class is where an ordinary pod lands");
  assert.throws(() => placementOf(classed, "toString"), /the Node class "toString" is not in sandbox\.nodeClasses/);
  assert.equal(placementAt("any-node"), 'sandbox.nodeClasses["any-node"]');
});

test("an Instance has a node set for each selection that a Workspace uses, and none for a class that is only mapped (ADR-0052)", () => {
  const nodes = [small, big, worker];
  const both = nodeSetsOf(nodes, classed, [ws("a", "highmem"), ws("b"), ws("c", "highmem")]);
  assert.deepEqual(
    both.map((s) => [s.nodeClass, names(s.nodes), s.members.map((m) => m.workflow)]),
    [
      [undefined, ["small"], ["b"]],
      ["highmem", ["big"], ["a", "c"]],
    ],
  );
  assert.deepEqual(
    nodeSetsOf(nodes, classed, [ws("a", "highmem")]).map((s) => s.nodeClass),
    ["highmem"],
    "each Workspace names a class, so the Instance's own selection is no set",
  );
  assert.deepEqual(nodeSetsOf(nodes, classed, []), [], "no Workspace, no set");
  // The union, and for each other node the reason of each set, with the config key that excludes it.
  const all = allSandboxNodes(nodes, both);
  assert.deepEqual(names(all.nodes), ["small", "big"]);
  assert.deepEqual(all.excluded, [
    {
      name: "worker",
      reason:
        "lacks the label pool that sandbox.nodeSelector requires; " +
        "lacks the label pool that sandbox.nodeClasses.highmem.nodeSelector requires",
    },
  ]);
  assert.deepEqual(names(buildNodes(nodes, both)), ["small", "big", "worker"]);
});

test("each node is judged by the largest Size that can land on it, not by the Instance's largest (ADR-0085)", () => {
  const sets = nodeSetsOf([small, big], { ...classed, nodeClasses: { ...classed.nodeClasses, either: {} } }, [
    ws("a", "highmem", "64Gi"),
    ws("b", undefined, "2Gi"),
    ws("c", "either", "4Gi"),
  ]);
  assert.deepEqual(Object.fromEntries(largestSizes(sets)), { small: 4 * 2 ** 30, big: 64 * 2 ** 30 });
});

test("lacksHandler: a node whose status lists its handlers and not this one; a status with no list says nothing", () => {
  const n = (...names: string[]) =>
    ({ metadata: { name: "a" }, status: { runtimeHandlers: names.map((name) => ({ name })) } }) as NodeObject;
  assert.equal(lacksHandler(n("", "runc", "acme"), "acme"), false);
  assert.equal(lacksHandler(n("", "runc"), "acme"), true);
  assert.equal(lacksHandler(n(), "acme"), false);
  assert.equal(lacksHandler({ metadata: { name: "a" }, status: {} }, "acme"), false);
});

test("podOverhead: what the RuntimeClass says, and zero for one that says nothing (ADR-0060)", () => {
  assert.deepEqual(podOverhead({ metadata: { name: "x" }, overhead: { podFixed: { memory: "640Mi", cpu: "250m" } } }), {
    memoryBytes: 640 * 2 ** 20,
    cpuMillis: 250,
  });
  assert.deepEqual(podOverhead({ metadata: { name: "acme-vm" } }), { memoryBytes: 0, cpuMillis: 0 });
  assert.deepEqual(podOverhead(undefined), { memoryBytes: 0, cpuMillis: 0 });
});

test("a Workspace needs no default ACL when it has no Repo Slot, with a User Container too (ADR-0005, ADR-0089)", () => {
  const of = (workflow: string, carried: { noSlot?: true; userContainer?: true }) => ({ ...ws(workflow), carried });
  const [set] = nodeSetsOf([worker], undefined, [
    of("bare", { noSlot: true }),
    of("slot", {}),
    of("user", { noSlot: true, userContainer: true }),
  ]);
  assert.deepEqual(
    set!.members.map((m) => [m.workflow, m.noAcl === true]),
    [
      ["bare", true],
      ["slot", false],
      ["user", true],
    ],
  );
});
