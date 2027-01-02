// The Instance manifests (ADR-0019): what the folder may hold, the wait for what a tool makes from it, and the delete of
// an object whose file is gone. The order among the other layers is in `up.test.ts`. What kubectl and the API server do
// with the files (a conflict, the served kinds) is theirs.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JR2Config } from "@jr2/orchestrator/internal";
import {
  applyFault,
  applyManifests,
  awaitReferences,
  canMakeReference,
  MANIFESTS_MANAGER,
  manifestConditions,
  manifestsInAssembly,
  pruneManifests,
  readManifests,
  referencesOf,
  sshKeyRefusal,
  type AppliedManifest,
} from "../src/converge/instance-manifests.ts";

/** An Instance folder with these files, by path. */
async function folder(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "jr2-manifests-"));
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), text);
  }
  return root;
}
const object = (o: object): string => JSON.stringify(o);
const sa = (metadata: object, more: object = {}) =>
  object({ apiVersion: "v1", kind: "ServiceAccount", metadata, ...more });

/** The refusals of one file, `manifests/a.yaml`. */
async function refusalsOf(text: string): Promise<string[]> {
  const read = await readManifests(await folder({ "manifests/a.yaml": text }), {}, "myinst");
  return "refusals" in read ? read.refusals : [];
}

test("readManifests reads each YAML and JSON file directly in the folder, with the items of a List, and skips an empty file", async () => {
  const root = await folder({
    "manifests/b.yml": "# a comment alone\n",
    "manifests/a.yaml": `${sa({ name: "one" })}\n---\n---\n${sa({ name: "two", namespace: "myinst" })}\n`,
    "manifests/c.json": object({ apiVersion: "v1", kind: "List", items: [JSON.parse(sa({ name: "three" }))] }),
    "manifests/notes.txt": "no",
    "manifests/prod/d.yaml": sa({ name: "four" }),
  });
  const read = await readManifests(root, {}, "myinst");
  assert.ok(!("refusals" in read));
  assert.deepEqual(
    read.objects.map((o) => `${o.file} ${o.name}`),
    ["manifests/a.yaml one", "manifests/a.yaml two", "manifests/c.json three"],
  );
  assert.deepEqual(read.files, [join(root, "manifests/a.yaml"), join(root, "manifests/c.json")]);
});

test("an Instance with no folder has no manifests, and a folder that the config names must exist", async () => {
  const root = await folder({ "prod/a.yaml": sa({ name: "one" }) });
  assert.deepEqual(await readManifests(root, {}, "myinst"), { files: [], objects: [] });
  assert.deepEqual(await readManifests(root, { manifests: false }, "myinst"), { files: [], objects: [] });
  const named = await readManifests(root, { manifests: "prod" }, "myinst");
  assert.ok(!("refusals" in named) && named.objects.length === 1);
  // An empty folder deletes each object, so a path with a typing error must not read as one.
  const wrong = await readManifests(root, { manifests: "prd" }, "myinst");
  assert.ok("refusals" in wrong);
  assert.match(wrong.refusals[0]!, /manifests is "prd", which is not a folder/);
});

test("a Secret, an object of jr2's own, a different namespace, a second copy and a text that is no object are refused", async () => {
  const cases: Array<[string, RegExp]> = [
    [object({ apiVersion: "v1", kind: "Secret", metadata: { name: "x" } }), /has its value in this file/],
    [
      object({
        apiVersion: "v1",
        kind: "List",
        items: [{ apiVersion: "v1", kind: "Secret", metadata: { name: "x" } }],
      }),
      /has its value in this file/,
    ],
    [object({ apiVersion: "jr2.dev/v1alpha1", kind: "Workspace", metadata: { name: "x" } }), /a kind of jr2's own/],
    [sa({ name: "jr2-orchestrator" }), /a name that starts with "jr2-"/],
    [sa({ name: "x", labels: { "jr2.dev/role": "custodian" } }), /the label or the annotation "jr2\.dev\/role"/],
    [
      object({
        apiVersion: "apps/v1",
        kind: "Deployment",
        metadata: { name: "x" },
        spec: { template: { metadata: { labels: { "jr2.dev/role": "custodian" } } } },
      }),
      /the label or the annotation "jr2\.dev\/role"/,
    ],
    [sa({ name: "x", namespace: "other" }), /states the namespace "other", and the Instance's is "myinst"/],
    [`${sa({ name: "x" })}\n---\n${sa({ name: "x" })}`, /is in manifests\/a\.yaml too/],
    [sa({ generateName: "x-" }), /is no Kubernetes object/],
    ["kind: [", /does not parse/],
  ];
  for (const [text, why] of cases) {
    const refusals = await refusalsOf(text);
    assert.equal(refusals.length, 1, text);
    assert.match(refusals[0]!, why);
    assert.match(refusals[0]!, /^manifests\/a\.yaml/);
  }
});

test("a SealedSecret with the name of a jr2 Secret, and a NetworkPolicy that selects jr2's pods, are permitted", async () => {
  const sealed = { apiVersion: "bitnami.com/v1alpha1", kind: "SealedSecret", metadata: { name: "jr2-git-ssh" } };
  const policy = {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: { name: "x" },
    spec: { podSelector: { matchLabels: { "jr2.dev/role": "sandbox" } } },
  };
  assert.deepEqual(await refusalsOf(`${object(sealed)}\n---\n${object(policy)}`), []);
});

test("the Assembly leaves out the default folder and the one that the config names in the Instance", () => {
  assert.deepEqual(manifestsInAssembly("/i", {}), ["manifests"]);
  assert.deepEqual(manifestsInAssembly("/i", { manifests: "deploy/prod/" }), ["manifests", "deploy/prod"]);
  assert.deepEqual(manifestsInAssembly("/i", { manifests: "../shared" }), ["manifests"]);
  assert.deepEqual(manifestsInAssembly("/i", { manifests: "..data" }), ["manifests", "..data"]);
});

test("referencesOf has each Secret and ConfigMap that the config names, one time, with its key, and no optional one", () => {
  const ref = { secretKeyRef: { name: "github", key: "token" } };
  const config: JR2Config = {
    secrets: [
      { name: "A", valueFrom: ref },
      { name: "B", valueFrom: ref },
      { name: "C", value: "x" },
    ],
    harness: { envFrom: [{ configMapRef: { name: "shared" } }] },
    sandbox: {
      env: [
        { name: "D", valueFrom: { configMapKeyRef: { name: "flags", key: "d" } } },
        { name: "E", valueFrom: { secretKeyRef: { name: "maybe", key: "e", optional: true } } },
      ],
    },
  };
  assert.deepEqual(referencesOf(config, [{ match: "*", sshKey: { secretRef: { name: "deploy" } } }]), [
    { kind: "configmap", name: "shared" },
    { kind: "configmap", name: "flags", key: "d" },
    { kind: "secret", name: "github", key: "token" },
    { kind: "secret", name: "deploy" },
  ]);
});

test("a custom resource and an object that runs a pod can make a Secret, and no other kind of Kubernetes' own API can", () => {
  const can = (apiVersion: string, kind: string) => canMakeReference({ apiVersion, kind });
  assert.ok(can("external-secrets.io/v1", "ExternalSecret"));
  assert.ok(can("bitnami.com/v1alpha1", "SealedSecret"));
  assert.ok(can("secrets-store.csi.x-k8s.io/v1", "SecretProviderClass"));
  assert.ok(can("batch/v1", "Job"));
  for (const [apiVersion, kind] of [
    ["v1", "ServiceAccount"],
    ["rbac.authorization.k8s.io/v1", "Role"],
    ["networking.k8s.io/v1", "Ingress"],
    ["gateway.networking.k8s.io/v1", "HTTPRoute"],
    ["policy/v1", "PodDisruptionBudget"],
  ] as const) {
    assert.ok(!can(apiVersion, kind), kind);
  }
});

test("the wait ends when a tool wrote the Secret and its key, and it says what stays absent", async () => {
  const refs = [{ kind: "secret" as const, name: "github", key: "token" }];
  const log: string[] = [];
  let reads = 0;
  // The Secret is there at once, and the key that the config added comes later.
  const late = {
    getJson: async () => (++reads < 3 ? { data: { old: "" } } : { data: { old: "", token: "" } }) as never,
  };
  const opts = { namespace: "myinst", log: (l: string) => void log.push(l), pollMs: 1 };
  assert.deepEqual(await awaitReferences(late, refs, { ...opts, waitMs: 5000 }), []);
  assert.deepEqual(log, [`manifests: waiting up to 5s for Secret "github" (key "token")`]);

  const never = { getJson: async () => undefined };
  assert.deepEqual(await awaitReferences(never, refs, { ...opts, waitMs: 20 }), refs);
  assert.match(log.at(-1)!, /absent: Secret "github" \(key "token"\)/);

  log.length = 0;
  assert.deepEqual(await awaitReferences({ getJson: async () => ({ data: { token: "" } }) as never }, refs, opts), []);
  assert.deepEqual(log, [], "nothing to wait for, and nothing to say");
});

const ESO = "external-secrets.io/v1";
const ES: AppliedManifest = { apiVersion: ESO, kind: "ExternalSecret", resource: "externalsecrets", name: "github" };

test("the conditions are in the tool's words, and an absent ssh key is not made while an object is not ready", async () => {
  const asked: string[] = [];
  const kube = {
    getJson: async (o: { kind: string }) => {
      asked.push(o.kind);
      const failed = { type: "Ready", status: "False", reason: "SecretSyncedError", message: "Vault is sealed" };
      return { status: { conditions: [failed, { type: "Other", status: "True" }] } } as never;
    },
  };
  const conditions = await manifestConditions(kube, [ES], { namespace: "myinst" });
  assert.deepEqual(asked, ["externalsecrets.external-secrets.io"], "with its group");
  assert.deepEqual(
    conditions.map((c) => c.text),
    [`ExternalSecret "github": Ready is False (SecretSyncedError: Vault is sealed)`],
  );
  const absent = [{ kind: "secret" as const, name: "deploy" }];
  assert.match(sshKeyRefusal(absent, ["deploy"], conditions)!, /the ssh key Secret "deploy" does not exist/);
  assert.equal(sshKeyRefusal(absent, ["deploy"], []), undefined, "no object failed: ADR-0047's question follows");
  assert.equal(sshKeyRefusal(absent, ["other"], conditions), undefined, "it is no ssh key");
});

/** Prune `ES`, which owns the Secret `github`, with this config and these held facts. */
async function prune(
  config: JR2Config,
  held: string[] | undefined,
  fails?: string,
  recorded = ES,
  managers: string[] = [],
) {
  const deleted: string[] = [];
  const log: string[] = [];
  let record: unknown = "unchanged";
  await pruneManifests(
    {
      listJson: async (o: { kind: string; fieldSelector?: string }) =>
        (o.kind === "secret" && o.fieldSelector === "metadata.name=github"
          ? [{ metadata: { name: "github", ownerReferences: [{ ...ES, apiVersion: "external-secrets.io/v1beta1" }] } }]
          : []) as never,
      fieldManagers: async () => managers,
      deleteObject: async (o) => {
        if (o.name === "jr2-manifests") record = undefined;
        else if (fails) throw new Error(fails);
        else deleted.push(`${o.kind}/${o.name}`);
      },
      apply: async (o) => {
        record = JSON.parse(JSON.parse(o.manifest).data["applied.json"]);
      },
    },
    {
      applied: [],
      record: [recorded],
      config,
      held,
      name: "myinst",
      namespace: "myinst",
      log: (l) => void log.push(l),
    },
  );
  return { deleted, log: log.join("\n"), record };
}

test("an object whose file is gone stays while the config or a held Assembly names its Secret, and when that is not known", async () => {
  const gone = await prune({}, []);
  assert.deepEqual(gone.deleted, ["externalsecrets.external-secrets.io/github"]);
  assert.equal(gone.record, undefined);

  const named = await prune(
    { secrets: [{ name: "A", valueFrom: { secretKeyRef: { name: "github", key: "k" } } }] },
    [],
  );
  assert.match(named.log, /kept ExternalSecret "github".*jr2\.config\.ts names Secret "github"/);

  for (const facts of [
    { workspaces: { a: { proxy: { held: [{ name: "X", secret: "github", key: "k" }] } } } },
    { gitCredentials: [{ match: "*", secrets: ["github"] }], workspaces: {} },
    { sandboxEnv: { env: [{ name: "X", valueFrom: { secretKeyRef: { name: "github", key: "k" } } }] } },
  ]) {
    const held = await prune({}, [JSON.stringify(facts)]);
    assert.deepEqual(held.deleted, [], JSON.stringify(facts));
    assert.match(held.log, /an Assembly that a run holds names Secret "github"/);
    assert.deepEqual(held.record, [ES]);
  }

  for (const unknown of [undefined, ["{"]]) {
    const kept = await prune({}, unknown);
    assert.deepEqual(kept.deleted, []);
    assert.match(kept.log, /could not read what the live runs need/);
  }
});

test("a delete that fails is a warning and stays in the record; a kind that is gone took its objects with it", async () => {
  const failed = await prune({}, [], "externalsecrets is forbidden");
  assert.match(failed.log, /warning: manifests: ExternalSecret "github".* was not deleted/);
  assert.deepEqual(failed.record, [ES]);
  const noKind = await prune({}, [], `error: the server doesn't have a resource type "externalsecrets"`);
  assert.equal(noKind.record, undefined);
});

test("an object whose apply did not complete is deleted unless only a different tool has it", async () => {
  const pending = { ...ES, pending: true as const };
  const other = await prune({}, [], undefined, pending, ["argocd-controller"]);
  assert.deepEqual(other.deleted, []);
  assert.equal(other.record, undefined, "and jr2 forgets it");
  // The API server states no manager for an object that has only a name.
  for (const managers of [[], ["argocd-controller", MANIFESTS_MANAGER]]) {
    assert.equal((await prune({}, [], undefined, pending, managers)).deleted.length, 1);
  }
  assert.equal((await prune({}, [], undefined, ES, ["a-controller"])).deleted.length, 1, "this one jr2 did apply");
});

test("the record has a new object as pending until the apply completes, and keeps an earlier one", async () => {
  const old: AppliedManifest = { apiVersion: "v1", kind: "ConfigMap", resource: "configmaps", name: "old" };
  const records: AppliedManifest[][] = [];
  const kube = (fails: boolean) => ({
    apply: async (o: { manifest: string }) =>
      void records.push(JSON.parse(JSON.parse(o.manifest).data["applied.json"]) as AppliedManifest[]),
    applyFiles: async () => {
      if (fails) throw new Error("conflict");
    },
    deleteObject: async () => assert.fail("an apply deletes nothing"),
  });
  const opts = { files: ["/i/a.yaml"], applied: [ES], record: [old], name: "myinst", namespace: "myinst" };
  await assert.rejects(() => applyManifests(kube(true), opts), /were not applied: conflict/);
  assert.deepEqual(records.splice(0), [[{ ...ES, pending: true }, old]]);
  await applyManifests(kube(false), { ...opts, record: [{ ...ES, pending: true }, old] });
  assert.deepEqual(records.splice(0), [
    [{ ...ES, pending: true }, old],
    [ES, old],
  ]);
  await applyManifests(kube(false), { ...opts, record: [ES, old] });
  assert.deepEqual(records, [[ES, old]], "one write when nothing is new");
});

test("a conflict names the other manager and gives no advice to take the field by force", () => {
  const kubectl =
    `error: Apply failed with 1 conflict: conflict with "argocd-controller" using v1: .data.a\n` +
    "Please review the fields above--they currently have other managers. Here\nare the ways you can resolve this warning:\n" +
    "* If you intend to manage all of these fields, please re-run the apply\n  command with the `--force-conflicts` flag.\n" +
    "See https://kubernetes.io/docs/reference/using-api/server-side-apply/#conflicts";
  const fault = applyFault(kubectl);
  assert.match(fault, /conflict with "argocd-controller"/);
  assert.match(fault, /let only one of them have the object/);
  assert.doesNotMatch(fault, /force-conflicts/);
  assert.doesNotMatch(applyFault("error: no such host"), /different manager/);
});
