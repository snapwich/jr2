// agent-sandbox, the lifecycle controller (ADR-0001, ADR-0019): the shipped manifest, the read before the question,
// and what the question lists. `jr2 up`'s use of it is up.test.ts's; `jr2 cluster remove`'s is cluster-remove-all.test.ts's.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AGENT_SANDBOX_ANNOTATION,
  agentSandboxImageRef,
  agentSandboxManifest,
  agentSandboxObjects,
  compareReleases,
  describeAgentSandbox,
  foreignCrdRefusal,
  planAgentSandbox,
  uninstallAgentSandbox,
} from "../src/converge/agent-sandbox-install.ts";
import type { KubeObject } from "../src/kube.ts";

const m = await agentSandboxManifest();

test("the shipped manifest is the core release only, each object marked as jr2's, the controller pinned by digest and scoped to its own pods", () => {
  assert.match(m.version, /^v\d+\.\d+\.\d+$/);
  assert.deepEqual(m.objects.map((o) => o.kind).sort(), [
    "ClusterRole",
    "ClusterRoleBinding",
    "CustomResourceDefinition",
    "Deployment",
    "Namespace",
    "Service",
    "ServiceAccount",
  ]);
  for (const o of m.objects) {
    const md = o.metadata as { annotations?: Record<string, string> };
    assert.equal(md.annotations?.[AGENT_SANDBOX_ANNOTATION], m.version);
  }
  const crd = m.objects.find((o) => o.kind === "CustomResourceDefinition") as { metadata: { name: string } };
  assert.equal(crd.metadata.name, "sandboxes.agents.x-k8s.io", "no extension: no templates, claims or warm pools");
  const deployment = m.objects.find((o) => o.kind === "Deployment") as Record<string, any>;
  const [controller] = deployment.spec.template.spec.containers;
  assert.equal(controller.image, agentSandboxImageRef(m));
  assert.match(controller.image, /:v\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/);
  assert.ok(controller.args.includes("--cache-label-selectors=true"));
});

test("kitRegistry re-homes the controller by the last part of its name, at the same tag and digest (ADR-0044)", () => {
  const ref = agentSandboxImageRef(m, "reg.example.com/");
  assert.equal(ref, `reg.example.com/agent-sandbox-controller:${m.image.tag}@${m.image.digest}`);
  const text = agentSandboxObjects(m, { kitRegistry: "reg.example.com" });
  assert.ok(text.includes(`"image":"${ref}"`));
  assert.ok(!text.includes("registry.k8s.io/agent-sandbox/agent-sandbox-controller"));
});

test("releases compare by their three numbers", () => {
  assert.ok(compareReleases("v1.0.12", "v1.0.13") < 0);
  assert.ok(compareReleases("v1.1.0", "v1.0.99") > 0);
  assert.equal(compareReleases("v1.0.12", "1.0.12"), 0);
});

/** A cluster that has what `objects` holds, keyed `<namespace>/<kind>/<name>`, and no policy. */
function cluster(objects: Record<string, Partial<KubeObject>>) {
  return {
    listJson: async <T>(o: { kind: string; fieldSelector?: string; namespace?: string }): Promise<T[]> => {
      const name = /^metadata\.name=(.+)$/.exec(o.fieldSelector ?? "")?.[1];
      const one = name !== undefined ? objects[`${o.namespace ?? ""}/${o.kind}/${name}`] : undefined;
      return (one ? [one] : []) as T[];
    },
  };
}

const crdOf = (annotations: Record<string, string> | undefined, fields: string[], version = "v1beta1") => ({
  "/customresourcedefinition/sandboxes.agents.x-k8s.io": {
    metadata: { name: "sandboxes.agents.x-k8s.io", ...(annotations ? { annotations } : {}) },
    spec: {
      versions: [
        {
          name: version,
          served: true,
          schema: {
            openAPIV3Schema: { properties: { spec: { properties: Object.fromEntries(fields.map((f) => [f, {}])) } } },
          },
        },
      ],
    },
  } as Partial<KubeObject>,
});
const fields = ["podTemplate", "service", "shutdownPolicy", "shutdownTime", "failedPodPolicy", "operatingMode"];
const controller = {
  "agent-sandbox-system/deployment/agent-sandbox-controller": { metadata: { name: "agent-sandbox-controller" } },
};

test("the CRD says who owns agent-sandbox, and jr2's annotation says its version", async () => {
  const plan = async (objects: Record<string, Partial<KubeObject>>) =>
    (await planAgentSandbox(cluster(objects), { manifest: m })).install;
  assert.equal(await plan({}), "install");
  assert.equal(await plan({ ...crdOf({ [AGENT_SANDBOX_ANNOTATION]: m.version }, fields), ...controller }), "current");
  assert.equal(await plan({ ...crdOf({ [AGENT_SANDBOX_ANNOTATION]: "v1.0.1" }, fields), ...controller }), "upgrade");
  assert.equal(await plan({ ...crdOf({ [AGENT_SANDBOX_ANNOTATION]: "v9.0.0" }, fields), ...controller }), "newer");
  // jr2's CRD whose controller an earlier apply left out: installed again.
  assert.equal(await plan(crdOf({ [AGENT_SANDBOX_ANNOTATION]: m.version }, fields)), "install");
  assert.equal(await plan(crdOf(undefined, fields)), "foreign");
});

test("another owner's CRD that does not serve what jr2 writes is refused with the version that jr2 needs", async () => {
  await assert.rejects(
    planAgentSandbox(cluster(crdOf(undefined, ["podTemplate"])), { manifest: m }),
    /another owner .* its v1beta1 spec has no field service, shutdownPolicy, shutdownTime, failedPodPolicy, operatingMode.*agent-sandbox v\d+\.\d+\.\d+ or newer.*Nothing was applied/s,
  );
  // The operator writes `failedPodPolicy: Retain` and `operatingMode: Running` on each Sandbox, so a CRD without them
  // is refused, also when it has each other field.
  const four = ["podTemplate", "service", "shutdownPolicy", "shutdownTime"];
  await assert.rejects(
    planAgentSandbox(cluster(crdOf(undefined, four)), { manifest: m }),
    /its v1beta1 spec has no field failedPodPolicy, operatingMode/,
  );
  const old = crdOf(undefined, fields, "v1alpha1")["/customresourcedefinition/sandboxes.agents.x-k8s.io"]!;
  assert.match(foreignCrdRefusal(old as never, "v1.0.12")!, /it does not serve agents\.x-k8s\.io\/v1beta1/);
});

test("the question lists what it installs, and a converge that finds each part asks nothing", () => {
  const first = describeAgentSandbox({ install: "install", pinned: m.version, policies: "install" })!;
  assert.match(first.join("\n"), /the namespace agent-sandbox-system/);
  assert.match(first.join("\n"), /The controller can make pods in each namespace of the cluster/);
  assert.match(first.join("\n"), /the ValidatingAdmissionPolicy jr2-sandbox-created-once/);
  assert.match(
    first.join("\n"),
    /keeps the CRD sandboxes\.agents\.x-k8s\.io and the controller while the cluster has a Sandbox of another owner/,
  );
  assert.match(first[0]!, /this converge installs the lifecycle controller of each Sandbox/);
  const beside = describeAgentSandbox({ install: "foreign", pinned: m.version, policies: "install" })!;
  assert.doesNotMatch(beside.join("\n"), /agent-sandbox-system/);
  assert.match(beside.join("\n"), /never changes the cluster's agent-sandbox/);
  // Beside another owner's agent-sandbox, or with jr2's current and a policy missing, the header says what the
  // converge installs: the policies, not agent-sandbox.
  assert.match(
    beside[0]!,
    /installs jr2's admission policies beside the cluster's agent-sandbox, which is another owner's/,
  );
  // jr2's own agent-sandbox, current: the header does not read as another owner's.
  const policyOnly = describeAgentSandbox({ install: "current", pinned: m.version, policies: "install" })!;
  assert.match(policyOnly[0]!, /installs jr2's admission policies beside the agent-sandbox that jr2 installed/);
  assert.doesNotMatch(policyOnly[0]!, /another owner/);
  assert.doesNotMatch(policyOnly.join("\n"), /the namespace agent-sandbox-system/);
  assert.equal(describeAgentSandbox({ install: "current", pinned: m.version, policies: "present" }), undefined);
  assert.equal(describeAgentSandbox({ install: "upgrade", pinned: m.version, policies: "present" }), undefined);
});

test("a read of the CRD that fails is never read as no agent-sandbox: the plan throws, and the removal warns and keeps it", async () => {
  const failing = {
    listJson: async (): Promise<never> => {
      throw new Error("error: context was not found for specified context: kind-x");
    },
    deleteObject: async (o: { kind: string; name: string }): Promise<void> => void deleted.push(`${o.kind}/${o.name}`),
  };
  const deleted: string[] = [];
  await assert.rejects(planAgentSandbox(failing, { manifest: m }), /context was not found/);
  const said: string[] = [];
  await uninstallAgentSandbox(failing, { log: (l) => said.push(l) });
  assert.match(said.join("\n"), /warning: jr2 cannot read the CRD sandboxes\.agents\.x-k8s\.io/);
  assert.ok(!deleted.some((d) => d.includes("agent-sandbox-controller") || d.startsWith("customresourcedefinition")));
});
