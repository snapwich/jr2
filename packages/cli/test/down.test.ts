// `jr2 down [--all]` (ADR-0019): remove the instance from the cluster. Always confirms; `--all`
// takes the per-cluster operator too. Foreign namespaces are refused, exactly like `up`. It also
// sweeps images off the host daemon and, on kind, off every node (ADR-0039) — content addressing
// means abandoned images pile up invisibly, so the sweep is default. Its scoping is what these
// tests pin, and the scoping is REACHABILITY: the namespace delete took this instance's roots, so
// its images are garbage by construction, while every other instance's roots still protect
// everything they share.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { down } from "../src/commands/down.ts";
import { KATA_DIRECT_VOLUME_FOLDERS } from "../src/kata-install.ts";
import type { BuildPort, ObservedImage } from "../src/build.ts";
import type { KubeAdmin, KubeObject } from "../src/kube.ts";
import type { Io } from "../src/output.ts";
import { linkKit } from "./_kit.ts";

/** The cluster's live roots, as the sweep reads them (ADR-0039) — this is what `down` is left
 * looking at AFTER the namespace delete, so a scenario writes the OTHER instances, not its own. */
type Roots = {
  namespaces?: string[];
  /** namespace → the `images.json` its `jr2-images` ConfigMap holds. */
  maps?: Record<string, unknown>;
  sandboxes?: Array<{ metadata: { name: string; namespace?: string }; spec?: { image?: string } }>;
  pods?: Array<{ metadata: { name: string; namespace?: string }; spec?: { containers?: Array<{ image?: string }> } }>;
};

function mkKube(
  objects: Record<string, Partial<KubeObject>>,
  opts: { context?: string; roots?: Roots } = {},
): KubeAdmin & { deleted: string[]; applied: string[] } {
  const store = new Map(Object.entries(objects));
  const roots = opts.roots ?? {};
  let crdGone = false;
  const fake = {
    deleted: [] as string[],
    applied: [] as string[],
    context: async () => opts.context ?? "kind-test",
    getJson: async <T = KubeObject>(o: { kind: string; name: string; namespace?: string }) =>
      store.get(`${o.namespace ?? ""}/${o.kind.toLowerCase()}/${o.name}`) as T | undefined,
    // The applies of `down`: the removal forms of the cache agent's DaemonSet (the read-only view, ADR-0085) and of
    // the fence node's DaemonSet (`--all`), and kata-deploy's cleanup Job (`--all`, ADR-0085), which ends at once.
    apply: async (o: { manifest: string }) => {
      const doc = JSON.parse(o.manifest) as {
        kind: string;
        metadata: { name: string };
        items?: Array<{ metadata: { name: string } }>;
      };
      const named =
        doc.kind === "List"
          ? `List ${doc.items!.map((i) => i.metadata.name).join(",")}`
          : `${doc.kind}/${doc.metadata.name}`;
      assert.ok(
        ["DaemonSet/jr2-fence-node", "DaemonSet/jr2-repo-cache", "List kata-deploy-cleanup-dispatcher"].includes(named),
        `down applies nothing else (${named})`,
      );
      if (named.startsWith("List kata-deploy-cleanup")) {
        store.set("kube-system/job/kata-deploy-cleanup-dispatcher", {
          metadata: { name: "kata-deploy-cleanup-dispatcher" },
          status: { conditions: [{ type: "Complete", status: "True" }] },
        } as Partial<KubeObject>);
      }
      fake.applied.push(o.manifest);
    },
    label: async () => assert.fail("down labels nothing"),
    deleteObject: async (o: { kind: string; name: string; namespace?: string }) => {
      fake.deleted.push(`${o.namespace ?? ""}/${o.kind}/${o.name}`);
      // The delete of agent-sandbox's CRD takes the resource type with it, and the sweep runs after (see the `--all`
      // test).
      if (o.kind === "customresourcedefinition" && o.name === "sandboxes.agents.x-k8s.io") crdGone = true;
    },
    deleteManifest: async (o: { manifest: string }) => {
      if (o.manifest.includes("name: kube-multus-ds")) return void fake.deleted.push("(multus manifest)");
      if (o.manifest.includes('"jr2.dev/kata"')) {
        return void fake.deleted.push(
          o.manifest.includes("kata-deploy-install-dispatcher") ? "(kata install)" : "(kata cleanup)",
        );
      }
      fake.deleted.push("(operator manifest)");
    },
    waitRollout: async () => {},
    listJson: async <T>(o: { kind: string; fieldSelector?: string; namespace?: string }): Promise<T[]> => {
      // One object by name (the DaemonSets that `--all` removes), and the NetworkAttachmentDefinitions.
      if (o.kind === "daemonset" && o.fieldSelector?.startsWith("metadata.name=")) {
        const one = store.get(`${o.namespace ?? ""}/${o.kind.toLowerCase()}/${o.fieldSelector.slice(14)}`);
        return (one ? [one] : []) as T[];
      }
      if (o.kind === "customresourcedefinition" && o.fieldSelector?.startsWith("metadata.name=")) {
        const one = store.get(`/customresourcedefinition/${o.fieldSelector.slice(14)}`);
        return (one ? [one] : []) as T[];
      }
      if (o.kind === "network-attachment-definitions.k8s.cni.cncf.io") {
        return [...store.entries()]
          .filter(([k]) => k.includes("/network-attachment-definitions.k8s.cni.cncf.io/"))
          .map(([, v]) => v) as T[];
      }
      if (o.kind.startsWith("sandboxes") && crdGone) {
        throw new Error(
          'Command failed: kubectl get sandboxes.agents.x-k8s.io\nerror: the server doesn\'t have a resource type "sandboxes"',
        );
      }
      if (o.kind === "namespace") return (roots.namespaces ?? []).map((name) => ({ metadata: { name } })) as T[];
      if (o.kind === "configmap") {
        return Object.entries(roots.maps ?? {}).map(([namespace, map]) => ({
          metadata: { name: "jr2-images", namespace },
          data: { "images.json": JSON.stringify(map) },
        })) as T[];
      }
      if (o.kind === "sandboxes.agents.x-k8s.io") {
        return (roots.sandboxes ?? []).map((sb: { metadata: unknown; spec?: { image?: string } }) => ({
          metadata: sb.metadata,
          spec: { podTemplate: { spec: { containers: [{ name: "harness", image: sb.spec?.image }] } } },
        })) as T[];
      }
      if (o.kind.startsWith("sandboxes")) return (roots.sandboxes ?? []) as T[];
      if (o.kind === "pod") return (roots.pods ?? []) as T[];
      return [];
    },
    logs: async () => assert.fail("down reads no logs") as never,
    awaitPodEnd: async () => assert.fail("down runs no check pod") as never,
    serverVersion: async () => assert.fail("down reads no version") as never,
    dryRunCreate: async () => assert.fail("down dry-runs nothing") as never,
    dryRunPatchStatus: async () => assert.fail("down dry-runs no status write") as never,
    create: async () => assert.fail("down creates nothing") as never,
    replace: async () => assert.fail("down replaces nothing") as never,
    // A claim's delete is conditional (ADR-0084); this one always finds the claim it read.
    deleteIf: async (o: { apiPath: string }) => {
      fake.deleted.push(`jr2-system/lease/${o.apiPath.split("/").at(-1)}`);
      return "deleted" as const;
    },
  };
  return fake;
}

/** One image as a store reports it: jr2-built and worth reclaiming unless the test says otherwise. */
function image(over: Partial<ObservedImage> & { id: string }): ObservedImage {
  return { tags: [], bytes: 0, labeled: true, ...over };
}

/** A build port whose only live verbs are the sweep's — everything else fails, because `down` must
 * never build, push, or load. The fake answers the two LISTINGS and records the removals; the
 * decision between them is the REAL policy in build.ts. The seam sits below the matcher on purpose:
 * a fake that answered "what would you remove" is how a prune that matched nothing shipped green. */
function mkSweep(
  images: { host?: ObservedImage[]; node?: ObservedImage[] } = {},
  fails = false,
): BuildPort & { removed: string[]; listed: string[] } {
  // Both stores really shrink. The node half is verified by RE-LISTING (ADR-0039's bytes are only
  // true if a removal removed), so a fake that answered the same listing twice would report every
  // removal as failed — and one that returned without removing would be the very lie the re-list
  // exists to catch.
  const host = [...(images.host ?? [])];
  const node = [...(images.node ?? [])];
  const port = {
    removed: [] as string[],
    listed: [] as string[],
    bundle: async () => assert.fail("down bundles nothing"),
    build: async () => assert.fail("down builds nothing"),
    imageUser: async () => assert.fail("down inspects nothing") as never,
    imageEnv: async () => assert.fail("down inspects nothing") as never,
    imageFiles: async () => assert.fail("down inspects nothing") as never,
    imageUserContext: async () => assert.fail("down inspects nothing") as never,
    buildablePlatforms: async () => assert.fail("down builds nothing, so it asks no platform") as never,
    push: async () => assert.fail("down pushes nothing"),
    kindLoad: async () => assert.fail("down loads nothing"),
    hostImages: async () => {
      port.listed.push("host");
      if (fails) throw new Error("Cannot connect to the Docker daemon");
      return [...host];
    },
    removeHostImage: async (ref: string) => {
      port.removed.push(`host ${ref}`);
      const at = host.findIndex((i) => i.tags.includes(ref) || i.id === ref);
      if (at >= 0) host.splice(at, 1);
    },
    nodeImages: async (cluster: string) => {
      port.listed.push(`node ${cluster}`);
      return [{ node: `${cluster}-control-plane`, images: [...node] }];
    },
    removeNodeImage: async (_cluster: string, nodeName: string, id: string) => {
      port.removed.push(`node ${nodeName} ${id}`);
      const at = node.findIndex((i) => i.id === id);
      if (at >= 0) node.splice(at, 1);
    },
  };
  return port;
}

async function mkWorld(kube: KubeAdmin, confirm: boolean, build?: BuildPort) {
  const root = await mkdtemp(join(tmpdir(), "jr2-down-"));
  await writeFile(join(root, "jr2.config.ts"), `export default { name: "myinst" };\n`);
  await linkKit(root);
  // An authored Sandbox Image — no longer load-bearing for the sweep (nothing derives a name any
  // more, ADR-0039), kept because a real instance folder has one and `down` must ignore it.
  await mkdir(join(root, "images", "default"), { recursive: true });
  await writeFile(join(root, "images", "default", "Dockerfile"), "FROM node:24-slim\n");
  const err: string[] = [];
  const confirms: string[] = [];
  const io: Io = {
    stdout: () => {},
    stderr: (s) => err.push(s),
    env: {},
    cwd: root,
    kubeAdmin: kube,
    build: build ?? mkSweep(),
    confirm: async (q) => {
      confirms.push(q);
      return confirm;
    },
  };
  return { io, err, confirms };
}

const ownNs = { "/namespace/myinst": { metadata: { name: "myinst", labels: { "jr2.dev/instance": "myinst" } } } };

test("down always confirms; declining leaves the cluster untouched", async () => {
  const kube = mkKube(ownNs);
  const w = await mkWorld(kube, false);
  assert.equal(await down([], w.io), 1);
  assert.equal(w.confirms.length, 1);
  assert.deepEqual(kube.deleted, []);
});

test("down deletes the instance's namespace; --all takes the operator too, BEFORE the sweep", async () => {
  const kube = mkKube(ownNs);
  const w = await mkWorld(kube, true);
  assert.equal(await down([], w.io), 0);
  assert.deepEqual(kube.deleted, ["/Namespace/myinst"]);

  // Order is the mechanism, not a detail: while the operator Deployment stands, its pod is a live
  // root and the operator image would survive its own uninstall.
  const kube2 = mkKube(ownNs);
  const sweep = mkSweep();
  const w2 = await mkWorld(kube2, true, sweep);
  assert.equal(await down(["--all"], w2.io), 0);
  assert.deepEqual(kube2.deleted, [
    "/Namespace/myinst",
    "/validatingadmissionpolicybinding/jr2-fence-guard-pods",
    "/validatingadmissionpolicybinding/jr2-fence-guard-attachments",
    "/validatingadmissionpolicy/jr2-fence-guard-pods",
    "/validatingadmissionpolicy/jr2-fence-guard-attachments",
    "/validatingadmissionpolicybinding/jr2-sandbox-privileged",
    "/validatingadmissionpolicy/jr2-sandbox-privileged",
    "/validatingadmissionpolicybinding/jr2-sandbox-created-once",
    "/validatingadmissionpolicybinding/jr2-repo-gate",
    "/validatingadmissionpolicy/jr2-sandbox-created-once",
    "/validatingadmissionpolicy/jr2-repo-gate",
    "(operator manifest)",
  ]);
  assert.deepEqual(sweep.listed, ["host", "node test"], "the stores are read only once both roots are gone");
});

test("--all removes what jr2 installed for the Fence: the rule table and the bridge on each node, the fence node's DaemonSet, the admission policies and jr2's Multus; the plugin files stay; a plain down removes none (ADR-0084)", async () => {
  const installed = {
    ...ownNs,
    "jr2-system/daemonset/jr2-fence-node": {
      metadata: { name: "jr2-fence-node" },
      spec: { template: { spec: { containers: [{ name: "idle", image: "jr2-operator:7" }] } } },
    } as Partial<KubeObject>,
    "kube-system/daemonset/kube-multus-ds": {
      metadata: { name: "kube-multus-ds", annotations: { "jr2.dev/multus": "v4.3.2-thick-2" } },
    },
  };
  const plain = mkKube(installed);
  assert.equal(await down([], (await mkWorld(plain, true)).io), 0);
  assert.deepEqual(plain.deleted, ["/Namespace/myinst"]);
  assert.deepEqual(plain.applied, []);

  const all = mkKube(installed);
  const w = await mkWorld(all, true);
  assert.equal(await down(["--all"], w.io), 0);
  assert.match(
    w.confirms[0]!,
    /delete namespace "myinst" AND the per-cluster operator, the Fence's rule table and its bridge jr2fence0 on each node, the DaemonSet jr2-fence-node that loads the table, the Fence's admission policies jr2-fence-guard-pods and jr2-fence-guard-attachments with their bindings, and a Multus that jr2 installed with its CustomResourceDefinition, which deletes each NetworkAttachmentDefinition of the cluster; when the cluster has a NetworkAttachmentDefinition of another owner, jr2 keeps its Multus and says so; and the Kata Containers that jr2 installed, by kata-deploy's cleanup, which restarts containerd on each such node and leaves an empty imports = \[\] line in its config\.toml, the empty folders \/opt\/kata and \/etc\/crio, \/run\/lock with the empty file kata-deploy\.lock, the empty folder \/run\/kata that Kata's runtime made, \/run\/kata-containers\/shared\/direct-volumes with one folder of about 4 KiB for each block-plain emptyDir of each pod that ran on kata-jr2 \(two to five for each Sandbox and one for the trial pod of each converge\), which Kata's runtime keeps until the node restarts, and the loaded modules vhost, vhost_net and vhost_vsock, and vsock_diag, which jr2's read of each node loads; and the admission policy of Docker access jr2-sandbox-privileged with its binding; and the admission policies jr2-sandbox-created-once and jr2-repo-gate with their bindings, and the agent-sandbox that jr2 installed, with its CRD; while the cluster has a Sandbox of another owner, the CRD and the controller stay, with a warning; and jr2's Sandbox CRD of before agent-sandbox, sandboxes\.core\.jr2\.dev, with its three ClusterRoles, when no object of it is left \(else they stay, with a warning\)\)\?$/,
  );
  // The table goes first: the removal form of the DaemonSet, with the image that it runs.
  assert.equal(all.applied.length, 1);
  const removal = JSON.parse(all.applied[0]!) as Record<string, any>;
  assert.deepEqual(
    removal.spec.template.spec.initContainers.map((c: { name: string; image: string }) => [c.name, c.image]),
    [["rules", "jr2-operator:7"]],
  );
  assert.match(removal.spec.template.spec.initContainers[0].command[2], /delete table inet jr2_fence/);
  assert.match(removal.spec.template.spec.initContainers[0].command[2], /ip link delete jr2fence0/);
  assert.deepEqual(all.deleted, [
    "/Namespace/myinst",
    "jr2-system/daemonset/jr2-fence-node",
    "/validatingadmissionpolicybinding/jr2-fence-guard-pods",
    "/validatingadmissionpolicybinding/jr2-fence-guard-attachments",
    "/validatingadmissionpolicy/jr2-fence-guard-pods",
    "/validatingadmissionpolicy/jr2-fence-guard-attachments",
    "(multus manifest)",
    "/validatingadmissionpolicybinding/jr2-sandbox-privileged",
    "/validatingadmissionpolicy/jr2-sandbox-privileged",
    "/validatingadmissionpolicybinding/jr2-sandbox-created-once",
    "/validatingadmissionpolicybinding/jr2-repo-gate",
    "/validatingadmissionpolicy/jr2-sandbox-created-once",
    "/validatingadmissionpolicy/jr2-repo-gate",
    "(operator manifest)",
  ]);
  const err = w.err.join("");
  assert.match(
    err,
    /removing the rule table "inet jr2_fence" and the bridge jr2fence0 from each node\n.*uninstalling the DaemonSet jr2-system\/jr2-fence-node; the CNI plugins bridge, static, tuning stay in \/opt\/cni\/bin on each node\n/s,
  );
  assert.match(
    err,
    /uninstalling Multus \(kube-system\), which jr2 installed, and its CustomResourceDefinition network-attachment-definitions\.k8s\.cni\.cncf\.io; the files multus-shim and passthru in \/opt\/cni\/bin, the folders \/etc\/cni\/multus and \/var\/lib\/cni\/multus, and in \/run the folder multus with its socket and the folder k8s\.cni\.cncf\.io stay on each node, those in \/run until the node restarts\n/,
  );

  // A NetworkAttachmentDefinition of another owner: jr2's Multus and its definition stay, with a warning.
  const shared = mkKube({
    ...installed,
    "team/network-attachment-definitions.k8s.cni.cncf.io/macvlan": { metadata: { name: "macvlan", namespace: "team" } },
  });
  const sw = await mkWorld(shared, true);
  assert.equal(await down(["--all"], sw.io), 0);
  assert.ok(!shared.deleted.includes("(multus manifest)"));
  assert.match(
    sw.err.join(""),
    /warning: the cluster has NetworkAttachmentDefinitions that are not jr2's \(team\/macvlan\), so jr2 keeps the Multus/,
  );

  // A Multus that jr2 did not install stays.
  const foreign = mkKube({
    ...ownNs,
    "kube-system/daemonset/kube-multus-ds": { metadata: { name: "kube-multus-ds" } },
  });
  assert.equal(await down(["--all"], (await mkWorld(foreign, true)).io), 0);
  assert.deepEqual(foreign.deleted, [
    "/Namespace/myinst",
    "/validatingadmissionpolicybinding/jr2-fence-guard-pods",
    "/validatingadmissionpolicybinding/jr2-fence-guard-attachments",
    "/validatingadmissionpolicy/jr2-fence-guard-pods",
    "/validatingadmissionpolicy/jr2-fence-guard-attachments",
    "/validatingadmissionpolicybinding/jr2-sandbox-privileged",
    "/validatingadmissionpolicy/jr2-sandbox-privileged",
    "/validatingadmissionpolicybinding/jr2-sandbox-created-once",
    "/validatingadmissionpolicybinding/jr2-repo-gate",
    "/validatingadmissionpolicy/jr2-sandbox-created-once",
    "/validatingadmissionpolicy/jr2-repo-gate",
    "(operator manifest)",
  ]);
});

test("--all removes jr2's agent-sandbox and keeps its CRD while the cluster has a Sandbox of another owner; another owner's agent-sandbox stays (ADR-0019)", async () => {
  const crd = (annotations?: Record<string, string>) => ({
    "/customresourcedefinition/sandboxes.agents.x-k8s.io": {
      metadata: { name: "sandboxes.agents.x-k8s.io", ...(annotations ? { annotations } : {}) },
    } as Partial<KubeObject>,
  });
  const jr2s = crd({ "jr2.dev/agent-sandbox": "v1.0.12" });
  const removed = [
    "/namespace/agent-sandbox-system",
    "/clusterrolebinding/agent-sandbox-controller",
    "/clusterrole/agent-sandbox-controller",
  ];

  // No Sandbox of another owner: each part goes, the CRD last.
  const alone = mkKube({ ...ownNs, ...jr2s });
  const w = await mkWorld(alone, true);
  assert.equal(await down(["--all"], w.io), 0);
  const after = alone.deleted.slice(alone.deleted.indexOf("/validatingadmissionpolicy/jr2-repo-gate") + 1);
  assert.deepEqual(after, [...removed, "/customresourcedefinition/sandboxes.agents.x-k8s.io", "(operator manifest)"]);

  // A Sandbox in a namespace that is not an Instance's: the CRD and the controller stay, named with the Sandbox.
  const shared = mkKube(
    { ...ownNs, ...jr2s },
    { roots: { sandboxes: [{ metadata: { name: "theirs", namespace: "team" } }] } },
  );
  const sw = await mkWorld(shared, true);
  assert.equal(await down(["--all"], sw.io), 0);
  assert.ok(
    removed.every((r) => !shared.deleted.includes(r)),
    "its controller stays: those Sandboxes end on time",
  );
  assert.ok(!shared.deleted.includes("/customresourcedefinition/sandboxes.agents.x-k8s.io"));
  assert.ok(shared.deleted.includes("/validatingadmissionpolicy/jr2-repo-gate"), "jr2's policies go in each case");
  assert.match(
    sw.err.join(""),
    /warning: the cluster has Sandboxes of another owner \(team\/theirs\), so jr2 keeps the agent-sandbox that it installed: the CRD sandboxes\.agents\.x-k8s\.io.*and its controller/,
  );

  // Another owner's agent-sandbox: only jr2's policies go.
  const foreign = mkKube({ ...ownNs, ...crd() });
  assert.equal(await down(["--all"], (await mkWorld(foreign, true)).io), 0);
  assert.ok(foreign.deleted.includes("/validatingadmissionpolicy/jr2-repo-gate"));
  assert.ok(!foreign.deleted.some((d) => d.includes("agent-sandbox") || d.includes("sandboxes.agents")));
});

test("--all removes jr2's Sandbox CRD of before agent-sandbox and its three ClusterRoles after the operator when no object of it is left, and keeps them while one is left (ADR-0019)", async () => {
  const old = {
    "/customresourcedefinition/sandboxes.core.jr2.dev": {
      metadata: { name: "sandboxes.core.jr2.dev" },
    } as Partial<KubeObject>,
  };
  const roles = ["jr2-sandbox-admin-role", "jr2-sandbox-editor-role", "jr2-sandbox-viewer-role"];
  const withOld = (left: Array<{ metadata: { name: string; namespace: string } }>) => {
    const kube = mkKube({ ...ownNs, ...old });
    const listJson = kube.listJson.bind(kube);
    kube.listJson = async <T>(o: { kind: string; allNamespaces?: boolean }): Promise<T[]> => {
      if (o.kind === "sandboxes.core.jr2.dev") {
        assert.equal(o.allNamespaces, true, "the objects of each namespace count");
        return left as T[];
      }
      return listJson(o);
    };
    return kube;
  };

  // No object of the kind: the three ClusterRoles and the CRD go, after the operator's manifest.
  const empty = withOld([]);
  const w = await mkWorld(empty, true);
  assert.equal(await down(["--all"], w.io), 0);
  const after = empty.deleted.slice(empty.deleted.indexOf("(operator manifest)") + 1);
  assert.deepEqual(after, [
    ...roles.map((r) => `/clusterrole/${r}`),
    "/customresourcedefinition/sandboxes.core.jr2.dev",
  ]);
  assert.match(
    w.confirms[0]!,
    /jr2's Sandbox CRD of before agent-sandbox, sandboxes\.core\.jr2\.dev, with its three ClusterRoles/,
  );

  // One object is left: nothing of the kind is deleted, and the warning names the object.
  const kept = withOld([{ metadata: { name: "sb-old", namespace: "team" } }]);
  const kw = await mkWorld(kept, true);
  assert.equal(await down(["--all"], kw.io), 0);
  assert.ok(kept.deleted.includes("(operator manifest)"));
  assert.ok(
    !kept.deleted.some((d) => d.includes("sandboxes.core.jr2.dev") || roles.some((r) => d.endsWith(`/${r}`))),
    `nothing of the old kind goes while an object is left (${kept.deleted.join(", ")})`,
  );
  assert.match(
    kw.err.join("\n"),
    /warning: 1 Sandbox of jr2's kind of before agent-sandbox is left \(team\/sb-old\), so jr2 keeps the CRD sandboxes\.core\.jr2\.dev and its ClusterRoles/,
  );
});

test("down gives back the Instance's VLAN range of the Fence, after its namespace is gone, and no other (ADR-0084)", async () => {
  const kube = mkKube(ownNs);
  const listJson = kube.listJson.bind(kube);
  const claim = (range: number, holder: string) => ({
    metadata: {
      name: `jr2-fence-range-${range}`,
      uid: `u${range}`,
      resourceVersion: "5",
      labels: { "jr2.dev/fence-holder": holder },
    },
    spec: { holderIdentity: holder },
  });
  const selectors: string[] = [];
  kube.listJson = async <T>(o: { kind: string; selector?: string; namespace?: string }): Promise<T[]> => {
    if (o.kind !== "lease") return listJson(o);
    assert.equal(o.namespace, "jr2-system");
    selectors.push(o.selector ?? "");
    // The label selects; the holder in the spec decides.
    return [claim(3, "myinst"), claim(9, "intruder")] as T[];
  };
  const w = await mkWorld(kube, true);
  assert.equal(await down([], w.io), 0);
  assert.deepEqual(selectors, ["jr2.dev/fence-holder=myinst"]);
  assert.deepEqual(kube.deleted, ["/Namespace/myinst", "jr2-system/lease/jr2-fence-range-3"]);
  assert.match(w.err.join("\n"), /gave back VLAN range 3 of the Fence/);
});

test("--all refuses while another Instance that is still there holds a VLAN range, and names it (ADR-0084)", async () => {
  const claims = [
    { metadata: { name: "jr2-fence-range-0" }, spec: { holderIdentity: "myinst" } },
    { metadata: { name: "jr2-fence-range-1" }, spec: { holderIdentity: "team-b" } },
    { metadata: { name: "jr2-fence-range-2" }, spec: { holderIdentity: "gone" } },
  ];
  const live = (alive: string[]) => {
    const kube = mkKube(ownNs);
    const listJson = kube.listJson.bind(kube);
    kube.listJson = async <T>(o: { kind: string; selector?: string; fieldSelector?: string }): Promise<T[]> => {
      if (o.kind === "lease") return (o.selector === "jr2.dev/fence-range" ? claims : []) as T[];
      if (o.kind === "namespace" && o.fieldSelector !== undefined) {
        const name = o.fieldSelector.replace("metadata.name=", "");
        return (alive.includes(name) ? [{ metadata: { name } }] : []) as T[];
      }
      return listJson(o);
    };
    return kube;
  };
  const held = live(["myinst", "team-b"]);
  const w = await mkWorld(held, true);
  assert.equal(await down(["--all"], w.io), 1);
  assert.deepEqual(held.deleted, [], "nothing is deleted");
  assert.match(w.err.join("\n"), /refusing --all: the Instances in namespace "team-b" still hold a VLAN range/);
  // A plain `jr2 down` is not refused, and with no other holder there (a claim whose namespace is
  // NotFound does not count) `--all` goes on.
  assert.equal(await down([], (await mkWorld(live(["myinst", "team-b"]), true)).io), 0);
  const alone = live(["myinst"]);
  assert.equal(await down(["--all"], (await mkWorld(alone, true)).io), 0);
  assert.ok(alone.deleted.includes("(operator manifest)"));
});

test("--all takes jr2's agent-sandbox CRD, and the sweep still collects", async () => {
  // The case ADR-0039 cites for collecting kit images at all — the last instance leaves, so the
  // whole kit generation is unreachable — is also the one that deletes the `sandboxes.agents.x-k8s.io`
  // CRD that jr2 installed moments before the roots read. `kubectl get sandboxes…` then exits 1, and reading that as
  // a failed root made `jr2 down --all` sweep NOTHING while narrating a warning and exiting 0.
  const sweep = mkSweep({
    host: [image({ id: "sha256:h", tags: ["jr2-harness:0f1e2d3c4b5a"], bytes: 238_000_000 })],
    node: [image({ id: "sha256:n", tags: ["docker.io/library/jr2-operator:99cc"], bytes: 77_000_000 })],
  });
  const kube = mkKube({
    ...ownNs,
    "/customresourcedefinition/sandboxes.agents.x-k8s.io": {
      metadata: { name: "sandboxes.agents.x-k8s.io", annotations: { "jr2.dev/agent-sandbox": "v1.0.12" } },
    },
  });
  const w = await mkWorld(kube, true, sweep);

  assert.equal(await down(["--all"], w.io), 0);
  assert.ok(kube.deleted.includes("/customresourcedefinition/sandboxes.agents.x-k8s.io"));
  assert.deepEqual(sweep.removed, ["host jr2-harness:0f1e2d3c4b5a", "node test-control-plane sha256:n"]);
  assert.match(w.err.join("\n"), /swept 2 image\(s\) \(315\.0 MB\)/);
  assert.ok(!/sweep failed/.test(w.err.join("\n")), "no CRD means no Sandbox CRs, not an unreadable root");
});

test("down sweeps what this instance's deleted roots stopped naming — and nothing another instance's still do", async () => {
  // What the two stores hold after a few converges on a shared cluster: this instance's images,
  // another instance's, the kit's — shared by both — and a registry-pushed copy of this instance's
  // own. The node's wear containerd's `docker.io/library/` namespace, because that is what `kind
  // load` normalizes an unqualified tag into.
  const node = [
    image({ id: "sha256:0", tags: ["docker.io/library/jr2-instance-myinst:aa11bb22cc33"], bytes: 400_000_000 }),
    image({ id: "sha256:1", tags: ["docker.io/library/jr2-instance-myinst:dd44ee55ff66"], bytes: 400_000_000 }),
    image({ id: "sha256:2", tags: ["docker.io/library/jr2-sandbox-myinst-default:99aa88bb77cc"], bytes: 200_000_000 }),
    image({ id: "sha256:3", tags: ["docker.io/library/jr2-instance-other:112233445566"], bytes: 1 }),
    image({ id: "sha256:4", tags: ["docker.io/library/jr2-sandbox-other-default:665544332211"], bytes: 1 }),
    image({ id: "sha256:5", tags: ["docker.io/library/jr2-harness:0f1e2d3c4b5a"], bytes: 1 }),
    image({ id: "sha256:6", tags: ["docker.io/library/jr2-operator:5a4b3c2d1e0f"], bytes: 1 }),
    // A registry copy is CACHE and sweeps like everything else (ADR-0039) — the registry's own
    // retention stays the registry's business, but this node's copy is nobody's root.
    image({ id: "sha256:7", tags: ["reg.example.com/jr2-instance-myinst:aa11bb22cc33"], bytes: 1 }),
    // Not jr2's to take: no `jr2.dev/kind` stamp, so it is invisible on both sides.
    image({ id: "sha256:8", tags: ["docker.io/library/jr2-workspace-ancient:0000"], bytes: 1, labeled: false }),
  ];
  const sweep = mkSweep({ node, host: [image({ id: "sha256:h", tags: ["jr2-instance-myinst:aa11bb22cc33"] })] });
  // The surviving instance: its map names its own images AND the kit refs both instances share.
  const kube = mkKube(ownNs, {
    roots: {
      namespaces: ["other"],
      maps: {
        other: {
          harness: "jr2-harness:0f1e2d3c4b5a",
          operator: "jr2-operator:5a4b3c2d1e0f",
          sandbox: { default: "jr2-sandbox-other-default:665544332211" },
        },
      },
      pods: [
        {
          metadata: { name: "orch", namespace: "other" },
          spec: { containers: [{ image: "jr2-instance-other:112233445566" }] },
        },
      ],
    },
  });
  const w = await mkWorld(kube, true, sweep);
  assert.equal(await down([], w.io), 0);

  assert.deepEqual(sweep.removed, [
    "host jr2-instance-myinst:aa11bb22cc33",
    "node test-control-plane sha256:0",
    "node test-control-plane sha256:1",
    "node test-control-plane sha256:2",
    "node test-control-plane sha256:7",
  ]);
  const line = w.err.join("\n");
  // FOUR images, not five removals: the host's `jr2-instance-myinst:aa11bb22cc33` and the node's
  // `docker.io/library/…` copy of it are one image the user is told about once. The bytes stay
  // summed — two stores, two copies, two lots of the same disk.
  assert.match(line, /swept 4 image\(s\) \(1\.0 GB\)/, "bytes, because disk is the quantity the user feels");
  // Kit refs live because the surviving instance's map names them — not because kit images are
  // exempt (ADR-0039 dissolves that rule); another instance's own are protected the same way.
  assert.ok(!/jr2-harness|jr2-operator/.test(line));
  assert.ok(!/other/.test(line));
  assert.ok(!/jr2-workspace-ancient/.test(line), "an unlabeled image is invisible — not swept, not reported");

  // After the namespace delete (which waits), which is what made this instance's images garbage.
  assert.deepEqual(kube.deleted, ["/Namespace/myinst"]);
});

test("down reports what a mixed image id kept in place, and still exits 0", async () => {
  // Two instances whose image trees are byte-identical share one image id on the node; `crictl
  // rmi` cannot untag, so the id is left whole and SAID — silence would read as "swept everything".
  const sweep = mkSweep({
    node: [
      image({
        id: "sha256:dd",
        tags: [
          "docker.io/library/jr2-sandbox-myinst-default:c0ccbf36fb77",
          "docker.io/library/jr2-sandbox-twin-default:c0ccbf36fb77",
        ],
      }),
    ],
  });
  const kube = mkKube(ownNs, {
    roots: {
      namespaces: ["twin"],
      maps: { twin: { sandbox: { default: "jr2-sandbox-twin-default:c0ccbf36fb77" } } },
    },
  });
  const w = await mkWorld(kube, true, sweep);
  assert.equal(await down([], w.io), 0);
  assert.deepEqual(sweep.removed, []);
  const line = w.err.join("\n");
  assert.match(line, /kept 1 tag\(s\).*jr2-sandbox-myinst-default:c0ccbf36fb77/);
  assert.ok(!/swept 1/.test(line));
});

test("a non-kind context still sweeps the host, and a failed sweep still exits 0", async () => {
  // Only the NODE half is kind-conditional: elsewhere the nodes pull from a registry, whose
  // retention is the registry's business — but the host daemon that BUILT the images is right here.
  const remote = mkSweep({ host: [image({ id: "sha256:h", tags: ["jr2-instance-myinst:aa11"], bytes: 10 })] });
  const w = await mkWorld(mkKube(ownNs, { context: "gke-prod" }), true, remote);
  assert.equal(await down([], w.io), 0);
  assert.deepEqual(remote.listed, ["host"], "images on a real cluster's nodes are not `jr2 down`'s to remove");
  assert.deepEqual(remote.removed, ["host jr2-instance-myinst:aa11"]);

  // The instance IS removed, which is what `down` promised — a sweep failure may not undo that.
  const broken = mkSweep({}, true);
  const w2 = await mkWorld(mkKube(ownNs), true, broken);
  assert.equal(await down([], w2.io), 0);
  assert.match(w2.err.join("\n"), /image sweep failed.*the instance is still removed/s);
});

test("down refuses a foreign namespace and errors when the instance isn't deployed here", async () => {
  const kube = mkKube({
    "/namespace/myinst": { metadata: { name: "myinst", labels: { "jr2.dev/instance": "other" } } },
  });
  const w = await mkWorld(kube, true);
  assert.equal(await down([], w.io), 1);
  assert.match(w.err.join("\n"), /another instance/);
  assert.deepEqual(kube.deleted, []);

  const kubeEmpty = mkKube({});
  const w2 = await mkWorld(kubeEmpty, true);
  assert.equal(await down([], w2.io), 1);
  assert.match(w2.err.join("\n"), /not deployed here/);
});

test("a Sandbox CR another instance parked keeps its image alive across this instance's removal", async () => {
  // A Sandbox whose pod is not made yet (it waits for a node) runs nothing: `IfNotPresent` cannot
  // re-pull a local tag, so the image of the CR's template is a root in its own right (ADR-0039).
  const parked = "docker.io/library/jr2-sandbox-other-default:c0ffee123456";
  const sweep = mkSweep({ node: [image({ id: "sha256:p", tags: [parked], bytes: 5 })] });
  const kube = mkKube(ownNs, {
    roots: {
      namespaces: ["other"],
      sandboxes: [
        {
          metadata: { name: "ws-1", namespace: "other" },
          spec: { image: "jr2-sandbox-other-default:c0ffee123456" },
        },
      ],
    },
  });
  const w = await mkWorld(kube, true, sweep);
  assert.equal(await down([], w.io), 0);
  assert.deepEqual(sweep.removed, []);
});

test("each down removes the read-only view of the Repo cache from each node, before the namespace goes (ADR-0085)", async () => {
  const kube = mkKube({
    ...ownNs,
    "myinst/daemonset/jr2-repo-cache": {
      metadata: { name: "jr2-repo-cache", labels: { app: "jr2-repo-cache" } },
      spec: {
        selector: { matchLabels: { app: "jr2-repo-cache" } },
        template: {
          metadata: { labels: { app: "jr2-repo-cache" } },
          spec: {
            nodeSelector: { pool: "sandbox" },
            tolerations: [{ key: "pool", operator: "Exists", effect: "NoSchedule" }],
            initContainers: [{ name: "view", image: "jr2-operator:7" }],
            containers: [{ name: "agent", image: "jr2-operator:7" }],
          },
        },
      },
    } as Partial<KubeObject>,
  });
  const w = await mkWorld(kube, true);
  assert.equal(await down([], w.io), 0);
  assert.equal(kube.applied.length, 1);
  const removal = JSON.parse(kube.applied[0]!) as Record<string, any>;
  assert.equal(removal.metadata.namespace, "myinst");
  const pod = removal.spec.template.spec;
  // Also on a node that left the Sandbox nodes by a label, where an earlier start made a view; on the tainted nodes
  // that the cache agent reaches, and no other.
  assert.equal(pod.nodeSelector, undefined, "no label keeps the removal off a node that has a view");
  assert.deepEqual(pod.tolerations, [{ key: "pool", operator: "Exists", effect: "NoSchedule" }]);
  assert.deepEqual(pod.initContainers[0].command, [
    "/manager",
    "repo-view",
    "--source",
    "/host/repos",
    "--view",
    "/host/view",
    "--remove",
  ]);
  assert.equal(pod.initContainers[0].volumeMounts[0].mountPropagation, "Bidirectional");
  assert.deepEqual(pod.volumes, [
    { name: "instance", hostPath: { path: "/var/lib/jr2/myinst", type: "DirectoryOrCreate" } },
  ]);
  assert.equal(pod.containers[0].securityContext.privileged, undefined, "the idle container has no privilege");
  assert.deepEqual(kube.deleted, ["/Namespace/myinst"]);
  assert.match(
    w.err.join(""),
    /repo cache: removing the read-only view \/var\/lib\/jr2\/myinst\/view from each node\n/,
  );
});

test("--all removes the Kata that jr2 installed by kata-deploy's cleanup, and keeps a Kata of another owner (ADR-0085)", async () => {
  const { kataManifest } = await import("../src/kata-install.ts");
  const version = (await kataManifest()).version;
  const kube = mkKube({
    ...ownNs,
    "/runtimeclass/kata-jr2": { metadata: { name: "kata-jr2", annotations: { "jr2.dev/kata": version } } },
  });
  const w = await mkWorld(kube, true);
  assert.equal(await down(["--all"], w.io), 0);
  assert.equal(kube.applied.length, 1);
  assert.ok(kube.applied[0]!.includes("kata-deploy-cleanup-dispatcher"));
  assert.deepEqual(kube.deleted.slice(0, 4), [
    "/Namespace/myinst",
    "kube-system/job/kata-deploy-cleanup-dispatcher",
    "(kata cleanup)",
    "(kata install)",
  ]);
  assert.match(w.err.join(""), /kata: removed\. Each node keeps an empty imports = \[\] line/);
  // The question and the line after the removal name the same folders that Kata's runtime keeps (ADR-0085).
  const kept = `/run/kata-containers/shared/direct-volumes with ${KATA_DIRECT_VOLUME_FOLDERS}`;
  assert.ok(w.confirms.join("").includes(kept));
  assert.ok(w.err.join("").includes(kept));

  const other = mkKube({ ...ownNs, "/runtimeclass/kata-jr2": { metadata: { name: "kata-jr2" } } });
  assert.equal(await down(["--all"], (await mkWorld(other, true)).io), 0);
  assert.deepEqual(other.applied, []);
  assert.ok(!other.deleted.some((d) => d.includes("kata")));
});

test("--all goes on with its other removals when a step of the Kata removal fails, and says what failed (ADR-0085)", async () => {
  const { kataManifest } = await import("../src/kata-install.ts");
  const version = (await kataManifest()).version;
  const kube = mkKube({
    ...ownNs,
    "/runtimeclass/kata-jr2": { metadata: { name: "kata-jr2", annotations: { "jr2.dev/kata": version } } },
  });
  // The API refuses kata-deploy's cleanup.
  const apply = kube.apply.bind(kube);
  kube.apply = async (o) => {
    if (o.manifest.includes("kata-deploy-cleanup-dispatcher")) {
      throw new Error('Error from server (Forbidden): jobs.batch "kata-deploy-cleanup-dispatcher" is forbidden');
    }
    return apply(o);
  };
  const w = await mkWorld(kube, true);
  assert.equal(await down(["--all"], w.io), 0);
  const err = w.err.join("");
  assert.match(
    err,
    /warning: kata-deploy's cleanup did not run to its end \(Error from server \(Forbidden\): jobs\.batch "kata-deploy-cleanup-dispatcher" is forbidden\)\. jr2 keeps the objects of its Kata install/,
  );
  assert.doesNotMatch(err, /kata: removed/);
  // The objects of the install stay, and each other removal of --all runs.
  assert.ok(!kube.deleted.some((d) => d.startsWith("(kata")));
  assert.ok(kube.deleted.includes("/validatingadmissionpolicy/jr2-fence-guard-pods"));
  assert.ok(kube.deleted.includes("/validatingadmissionpolicy/jr2-sandbox-privileged"));
  assert.ok(kube.deleted.includes("(operator manifest)"));
  assert.match(err, /\nremoved\n/);
});
