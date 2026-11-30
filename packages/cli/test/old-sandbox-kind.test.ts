import assert from "node:assert/strict";
import test from "node:test";
import { OLD_SANDBOX_CRD, OLD_SANDBOX_ROLES, removeOldSandboxKind } from "../src/old-sandbox-kind.ts";

/** A cluster with or without jr2's old Sandbox CRD and some objects of it, and a record of each delete. */
function cluster(opts: { crd?: boolean; left?: Array<[string, string]>; listFails?: string; deleteFails?: string }) {
  const deleted: string[] = [];
  const lines: string[] = [];
  const kube = {
    listJson: async <T>(o: { kind: string; fieldSelector?: string; allNamespaces?: boolean }): Promise<T[]> => {
      if (o.kind === "customresourcedefinition") {
        assert.equal(o.fieldSelector, `metadata.name=${OLD_SANDBOX_CRD}`);
        return (opts.crd ? [{ metadata: { name: OLD_SANDBOX_CRD } }] : []) as T[];
      }
      assert.equal(o.kind, OLD_SANDBOX_CRD, "the kind is read by its full name");
      assert.equal(o.allNamespaces, true, "an object in any namespace keeps the CRD");
      if (opts.listFails) throw new Error(opts.listFails);
      return (opts.left ?? []).map(([namespace, name]) => ({ metadata: { namespace, name } })) as T[];
    },
    deleteObject: async (o: { kind: string; name: string }) => {
      if (opts.deleteFails) throw new Error(opts.deleteFails);
      deleted.push(`${o.kind}/${o.name}`);
    },
  };
  const remove = (context?: string) =>
    removeOldSandboxKind(kube, { ...(context ? { context } : {}), log: (l) => void lines.push(l) });
  return { deleted, lines, remove };
}

test("a cluster with no old Sandbox CRD: nothing is deleted and nothing is said", async () => {
  const c = cluster({});
  await c.remove();
  assert.deepEqual(c.deleted, []);
  assert.deepEqual(c.lines, []);
});

test("the old CRD with no object left goes, with the three ClusterRoles that the operator's manifest gave it", async () => {
  const c = cluster({ crd: true });
  await c.remove("kind-x");
  assert.deepEqual(c.deleted, [
    ...OLD_SANDBOX_ROLES.map((r) => `clusterrole/${r}`),
    `customresourcedefinition/${OLD_SANDBOX_CRD}`,
  ]);
  assert.equal(c.lines.length, 1);
  assert.match(c.lines[0]!, /^removing the CRD sandboxes\.core\.jr2\.dev .*no object left/);
});

test("while an object of the old kind is left, the CRD stays, and the line names each object and the way out", async () => {
  const c = cluster({
    crd: true,
    left: [
      ["team-b", "sb-2"],
      ["team-a", "sb-1"],
    ],
  });
  await c.remove();
  assert.deepEqual(c.deleted, [], "a delete of the CRD would delete each object at once with its pod");
  assert.equal(c.lines.length, 1);
  assert.match(
    c.lines[0]!,
    /^warning: 2 Sandboxes of jr2's kind of before agent-sandbox are left \(team-a\/sb-1, team-b\/sb-2\)/,
  );
  assert.match(c.lines[0]!, /kubectl delete sandboxes\.core\.jr2\.dev -n <namespace> <name>/);
  assert.match(
    c.lines[0]!,
    /keeps the CRD sandboxes\.core\.jr2\.dev and its ClusterRoles jr2-sandbox-admin-role, jr2-sandbox-editor-role, jr2-sandbox-viewer-role:/,
  );
  assert.match(c.lines[0]!, /the next converge removes the CRD and the ClusterRoles$/);
});

test("more than ten objects left: the line names ten and counts the rest", async () => {
  const c = cluster({
    crd: true,
    left: Array.from({ length: 13 }, (_, i) => ["ns", `sb-${String(i).padStart(2, "0")}`] as [string, string]),
  });
  await c.remove();
  assert.match(c.lines[0]!, /\(ns\/sb-00, .*ns\/sb-09, and 3 more\)/);
});

test("a failed read keeps the CRD with a warning and never throws", async () => {
  const c = cluster({ crd: true, listFails: "Command failed: kubectl get\nForbidden" });
  await c.remove();
  assert.deepEqual(c.deleted, []);
  assert.match(
    c.lines[0]!,
    /^warning: jr2 cannot read the CRD .* \(Command failed: kubectl get\), so it keeps the CRD/,
  );
});

test("the resource type that went between the two reads: nothing to remove, nothing said", async () => {
  const c = cluster({ crd: true, listFails: `error: the server doesn't have a resource type "sandboxes"` });
  await c.remove();
  assert.deepEqual(c.deleted, []);
  assert.deepEqual(c.lines, []);
});

test("a failed delete is a warning, not a failed converge", async () => {
  const c = cluster({ crd: true, deleteFails: "Forbidden" });
  await c.remove();
  assert.equal(c.lines.length, 2);
  assert.match(
    c.lines[1]!,
    /^warning: jr2 could not remove the CRD sandboxes\.core\.jr2\.dev or its ClusterRoles \(Forbidden\)/,
  );
});

// The operator's manifest serves the Repo kind alone now, so a converge cannot bring the old kind back.
test("the shipped operator manifest has no Sandbox kind and no ClusterRole for it", async () => {
  const { operatorManifest } = await import("../src/deploy.ts");
  const manifest = await operatorManifest("jr2-operator:test");
  assert.ok(!manifest.includes(OLD_SANDBOX_CRD));
  for (const role of OLD_SANDBOX_ROLES) assert.ok(!manifest.includes(`name: ${role}`), role);
  assert.match(manifest, /name: repos\.core\.jr2\.dev/);
  assert.ok(!/^ {2}- pods$/m.test(manifest.split("name: jr2-manager-role")[1]!.split("\n---")[0]!), "no pod right");
});
