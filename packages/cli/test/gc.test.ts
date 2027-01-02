// `jr2 gc [--dry-run] [--repo-ttl <ttl>]` (ADR-0001, ADR-0021, ADR-0039, ADR-0051, ADR-0069): the same
// image reachability sweep `up` and `down` run, off-cycle, after the object sweep only this verb runs:
// Workspace objects past their shutdown time, Command objects of no held Workspace, Function objects that no run can use, converged
// ConfigMaps of Assemblies that nothing holds, and the Repo cache's own gc. An escape hatch for "disk
// is full now" — so it must work from anywhere (no instance folder), it never confirms (by construction
// it takes only what jr2 made and only what nothing names or holds), and a roots read it could not
// complete is a FAILED run rather than a smaller keep set.

import { test } from "node:test";
import assert from "node:assert/strict";
import { main } from "../src/cli.ts";
import { gc } from "../src/commands/gc.ts";
import type { BuildPort, ObservedImage } from "../src/converge/build.ts";
import type { KubeAdmin, KubePort } from "../src/kube.ts";
import type { Io } from "../src/output.ts";
import type { WorkspaceKube } from "../src/workspaces.ts";

/** One converged ConfigMap: its Assembly, when it was made, and what its Workspaces bind and run. */
type ConvergedListing = { assembly: string; created?: string; urls?: string[]; images?: string[]; raw?: string };

/** One Instance namespace's objects, as the object sweep reads them. */
type InstanceListing = {
  /** Workspace objects, as the API server gives them. */
  workspaces?: unknown[];
  /** The API server's clock at the Workspace list. */
  serverNow?: number;
  workspacesFail?: boolean;
  commands?: unknown[];
  functions?: unknown[];
  converged?: ConvergedListing[];
  /** What `GET /assembly` holds (the current one first); `down`: the Orchestrator does not answer. */
  held?: string[] | "down";
  /** The objects that changed since their list: a delete with a precondition removes none of them. */
  changed?: string[];
  /** The cache's `status` lines; absent: no cache in this namespace. */
  cache?: string[];
};

type Listing = {
  namespaces?: string[];
  maps?: Record<string, unknown>;
  pods?: Array<{ metadata: { name: string; namespace?: string }; spec?: { containers?: Array<{ image?: string }> } }>;
  instances?: Record<string, InstanceListing>;
  fails?: boolean;
  /** A cluster the operator never reached — recreate the kind cluster, then "disk is full now". */
  noSandboxCrd?: boolean;
};

type Fake = KubeAdmin & {
  deleted: string[];
  execs: Array<{ namespace: string; argv: readonly string[] }>;
  workspaceKube: WorkspaceKube & { deleted: Array<{ name: string; uid?: string; resourceVersion?: string }> };
  port: KubePort;
  fetch: typeof fetch;
};

function mkKube(listing: Listing = {}, context = "kind-jr2"): Fake {
  const inst = (ns: string | undefined): InstanceListing => listing.instances?.[ns ?? ""] ?? {};
  const convergedMaps = (ns: string) =>
    (inst(ns).converged ?? []).map((c) => ({
      metadata: {
        name: `jr2-converged-${c.assembly}`,
        namespace: ns,
        labels: { "jr2.dev/converged": c.assembly },
        creationTimestamp: c.created ?? "2026-01-01T00:00:00Z",
      },
      data: {
        "converged.json":
          c.raw ??
          JSON.stringify({
            assembly: c.assembly,
            kit: { harness: { image: "jr2-harness:k", probe: [] } },
            workspaces: {
              w1: {
                image: c.images?.[0] ?? "jr2-sandbox:s",
                proxy: { repos: (c.urls ?? []).map((url, i) => ({ slot: `s${i}`, url })) },
              },
            },
          }),
      },
    }));
  const workspaceKube = {
    deleted: [] as Array<{ name: string; uid?: string; resourceVersion?: string }>,
    context: async () => context,
    list: async ({ namespace }: { namespace: string }) => {
      if (inst(namespace).workspacesFail) throw new Error("workspaces.jr2.dev is forbidden");
      const i = inst(namespace);
      return { items: i.workspaces ?? [], ...(i.serverNow !== undefined ? { serverNow: i.serverNow } : {}) };
    },
    delete: async (o: { name: string; uid?: string; resourceVersion?: string }) => {
      workspaceKube.deleted.push({ name: o.name, uid: o.uid, resourceVersion: o.resourceVersion });
    },
    exec: async () => assert.fail("gc opens no shell") as never,
    relay: () => assert.fail("gc forwards nothing") as never,
  };
  const kube: Fake = {
    deleted: [] as string[],
    execs: [],
    workspaceKube,
    port: {
      currentContext: async () => context,
      readSecret: async () => assert.fail("gc reads no Secret: GET /assembly is open") as never,
      selfSubject: async () => undefined,
      portForward: async ({ namespace }) => ({ url: `http://${namespace}.orchestrator.test`, close: () => {} }),
    },
    fetch: (async (url: string) => {
      const ns = new URL(url).hostname.split(".")[0]!;
      const held = inst(ns).held;
      if (held === "down") throw new Error("connect ECONNREFUSED");
      assert.equal(new URL(url).pathname, "/assembly");
      const [current, ...rest] = held ?? [];
      return new Response(
        JSON.stringify({
          kitVersion: "0.9.1",
          current: current ? { hash: current, kitVersion: "0.9.1", workflows: [] } : null,
          held: [...(current ? [current] : []), ...rest].map((hash) => ({ hash, kitVersion: "0.9.1", runs: [] })),
        }),
      );
    }) as typeof fetch,
    context: async () => context,
    getJson: async <T>(o: { kind: string; name: string; namespace?: string }): Promise<T | undefined> => {
      assert.equal(o.kind, "statefulset", "gc reads one object by name: the Repo cache's StatefulSet");
      return inst(o.namespace).cache ? ({ metadata: { name: o.name } } as T) : undefined;
    },
    apply: async () => assert.fail("gc applies nothing"),
    label: async () => assert.fail("gc labels nothing"),
    // The one kind gc deletes by name: a converged ConfigMap (ADR-0001). Images are not objects.
    deleteObject: async (o: { kind: string; name: string; namespace?: string }) => {
      assert.equal(o.kind, "configmap");
      assert.match(o.name, /^jr2-converged-/, "gc deletes converged ConfigMaps and no other ConfigMap");
      kube.deleted.push(`${o.namespace}/${o.name}`);
    },
    applyFiles: async () => assert.fail("gc applies no file"),
    apiResources: async () => undefined,
    fieldManagers: async () => [],
    deleteManifest: async () => assert.fail("gc deletes no manifests"),
    waitRollout: async () => assert.fail("gc waits for nothing"),
    logs: async () => assert.fail("gc reads no logs") as never,
    awaitPodEnd: async () => assert.fail("gc runs no check pod") as never,
    execIn: async (o: { namespace: string; pod: string; container: string; argv: readonly string[] }) => {
      assert.deepEqual([o.pod, o.container], ["jr2-repo-cache-0", "cache"], "gc execs into the Repo cache alone");
      kube.execs.push({ namespace: o.namespace, argv: o.argv });
      const lines = inst(o.namespace).cache ?? [];
      if (o.argv[2] === "status") return { code: 0, stdout: lines.join("\n"), stderr: "" };
      // The cache's gc: each line whose identity is not held, as the cache would remove it.
      const hold = o.argv.flatMap((a, i) => (o.argv[i - 1] === "--hold" ? [a] : []));
      const removed = lines.filter((l) => !hold.includes((JSON.parse(l) as { identity: string }).identity));
      return { code: 0, stdout: removed.join("\n"), stderr: "" };
    },
    serverVersion: async () => assert.fail("gc reads no version") as never,
    dryRunCreate: async () => assert.fail("gc dry-runs nothing") as never,
    create: async () => assert.fail("unused") as never,
    createObject: async () => assert.fail("unused") as never,
    replace: async () => assert.fail("unused") as never,
    // The delete with a precondition: a Command object (ADR-0068) and a Function object (ADR-0090).
    patchMeta: async () => assert.fail("unused") as never,
    deleteIf: async (o: { apiPath: string; uid: string; resourceVersion: string }) => {
      assert.match(o.apiPath, /^\/apis\/jr2\.dev\/v1alpha1\/namespaces\/[^/]+\/(commands|functions)\/[^/]+$/);
      const [, , , , , ns, plural, name] = o.apiPath.split("/");
      if (inst(ns).changed?.includes(name!)) return "changed" as const;
      kube.deleted.push(`${ns}/${plural!.slice(0, -1)}/${name} ${o.uid} ${o.resourceVersion}`);
      return "deleted" as const;
    },
    listJson: async <T>(o: {
      kind: string;
      namespace?: string;
      selector?: string;
      fieldSelector?: string;
    }): Promise<T[]> => {
      if (listing.fails) throw new Error("Unable to connect to the server");
      if (o.kind.startsWith("sandboxes") && listing.noSandboxCrd) {
        throw new Error('error: the server doesn\'t have a resource type "sandboxes"');
      }
      if (o.kind === "namespace") {
        assert.equal(o.selector, "jr2.dev/instance,!jr2.dev/trial", "a Trial's namespace is no Instance (ADR-0089)");
        return (listing.namespaces ?? []).map((name) => ({ metadata: { name } })) as T[];
      }
      if (o.kind === "configmap" && o.selector === "jr2.dev/converged") {
        const nss = o.namespace !== undefined ? [o.namespace] : (listing.namespaces ?? []);
        // A deleted ConfigMap is gone from each later list, as on the API server.
        return nss
          .flatMap((ns) => convergedMaps(ns))
          .filter((m) => !kube.deleted.includes(`${m.metadata.namespace}/${m.metadata.name}`)) as T[];
      }
      if (o.kind === "configmap") {
        return Object.entries(listing.maps ?? {}).map(([namespace, map]) => ({
          metadata: { name: "jr2-images", namespace },
          data: { "images.json": JSON.stringify(map) },
        })) as T[];
      }
      if (o.kind === "pod") return (listing.pods ?? []) as T[];
      if (o.kind === "commands.jr2.dev") return (inst(o.namespace).commands ?? []) as T[];
      if (o.kind === "functions.jr2.dev") return (inst(o.namespace).functions ?? []) as T[];
      return [];
    },
  };
  return kube;
}

function image(over: Partial<ObservedImage> & { id: string }): ObservedImage {
  return { tags: [], bytes: 0, labeled: true, ...over };
}

/** Both stores really shrink — the node half's report is only true if the re-list agrees. */
function mkBuild(images: { host?: ObservedImage[]; node?: ObservedImage[] } = {}): BuildPort & { removed: string[] } {
  const host = [...(images.host ?? [])];
  const node = [...(images.node ?? [])];
  const port = {
    removed: [] as string[],
    bundle: async () => assert.fail("gc bundles nothing"),
    build: async () => assert.fail("gc builds nothing"),
    imageUser: async () => assert.fail("gc inspects nothing") as never,
    imageEnv: async () => assert.fail("gc inspects nothing") as never,
    buildablePlatforms: async () => assert.fail("gc builds nothing, so it asks no platform") as never,
    push: async () => assert.fail("gc pushes nothing"),
    kindLoad: async () => assert.fail("gc loads nothing"),
    hostImages: async () => [...host],
    removeHostImage: async (ref: string) => {
      port.removed.push(`host ${ref}`);
      const at = host.findIndex((i) => i.tags.includes(ref) || i.id === ref);
      if (at >= 0) host.splice(at, 1);
    },
    nodeImages: async (cluster: string) => [{ node: `${cluster}-control-plane`, images: [...node] }],
    removeNodeImage: async (_c: string, nodeName: string, id: string) => {
      port.removed.push(`node ${nodeName} ${id}`);
      const at = node.findIndex((i) => i.id === id);
      if (at >= 0) node.splice(at, 1);
    },
  };
  return port;
}

/** cwd "/" on purpose: "disk is full now" has to work from outside any instance folder, and
 * `resolveRoot` throws without a `jr2.config.ts`. A kube context is the only address gc needs. */
function mkIo(kube: Fake, build: BuildPort): { io: Io; err: () => string } {
  const err: string[] = [];
  return {
    io: {
      stdout: () => {},
      stderr: (s) => err.push(s),
      env: {},
      cwd: "/",
      kubeAdmin: kube,
      workspaces: kube.workspaceKube,
      kube: kube.port,
      fetch: kube.fetch,
      build,
    },
    err: () => err.join(""),
  };
}

test("gc sweeps from anywhere — no instance folder, no confirmation", async () => {
  const build = mkBuild({
    host: [image({ id: "sha256:a", tags: ["jr2-instance-gone:0ld"], bytes: 4_445_841 })],
    node: [image({ id: "sha256:b", tags: ["docker.io/library/jr2-instance-gone:0ld"], bytes: 4_685_144 })],
  });
  const { io, err } = mkIo(mkKube(), build);
  io.confirm = async () => assert.fail("gc never asks: it takes only what jr2 built and nothing names");

  assert.equal(await gc([], io), 0);
  assert.deepEqual(build.removed, ["host jr2-instance-gone:0ld", "node jr2-control-plane sha256:b"]);
  // ONE image, however each store spells it (`jr2-instance-gone:0ld` on the host,
  // `docker.io/library/…` in containerd) — and both copies' bytes, because both were on the disk.
  assert.match(err(), /swept 1 image\(s\) \(9\.1 MB\)/, "one image, two stores, two copies of the disk");
});

test("--dry-run prints the plan and removes nothing", async () => {
  const build = mkBuild({ host: [image({ id: "sha256:a", tags: ["jr2-instance-gone:0ld"], bytes: 2_100_000_000 })] });
  const { io, err } = mkIo(mkKube(), build);

  assert.equal(await gc(["--dry-run"], io), 0);
  assert.deepEqual(build.removed, []);
  assert.match(err(), /would sweep 1 image\(s\) \(2\.1 GB\)/);
  assert.match(err(), /jr2-instance-gone:0ld/, "the plan names what it would take");
});

test("a kit ref lives while any instance's map names it, and collects when the last one leaves", async () => {
  // "Kit images are never pruned" was a rule by fiat; ADR-0039 dissolves it into reachability.
  const kit = () => [image({ id: "sha256:k", tags: ["jr2-harness:0f1e2d3c4b5a"], bytes: 238_000_000 })];

  const named = mkBuild({ host: kit() });
  const stillHere = mkKube({
    namespaces: ["other"],
    maps: { other: { harness: "jr2-harness:0f1e2d3c4b5a", operator: "jr2-operator:5a4b", sandbox: {} } },
  });
  assert.equal(await gc([], mkIo(stillHere, named).io), 0);
  assert.deepEqual(named.removed, []);

  const orphaned = mkBuild({ host: kit() });
  const empty = mkIo(mkKube(), orphaned);
  assert.equal(await gc([], empty.io), 0);
  assert.deepEqual(orphaned.removed, ["host jr2-harness:0f1e2d3c4b5a"]);
  assert.match(empty.err(), /swept 1 image\(s\) \(238\.0 MB\)/);
});

test("an image jr2 did not build is invisible, whatever it is called", async () => {
  // Images from before ADR-0039 carry no stamp, and sweeping them means guessing by name again —
  // the exact primitive the ADR deletes. So they are not even reported as kept.
  const build = mkBuild({
    host: [
      image({ id: "sha256:a", tags: ["jr2-workspace-myinst-default:ancient"], bytes: 999, labeled: false }),
      image({ id: "sha256:b", tags: ["jr2-harness:local"], bytes: 999, labeled: false }),
    ],
  });
  const { io, err } = mkIo(mkKube(), build);
  assert.equal(await gc([], io), 0);
  assert.deepEqual(build.removed, []);
  assert.match(err(), /swept nothing/);
});

test("a non-kind context sweeps the host and leaves the cluster's nodes alone", async () => {
  const build = mkBuild({
    host: [image({ id: "sha256:a", tags: ["reg.example.com/jr2-instance-gone:0ld"], bytes: 10 })],
    node: [image({ id: "sha256:b", tags: ["jr2-instance-gone:0ld"], bytes: 10 })],
  });
  const { io } = mkIo(mkKube({}, "gke-prod"), build);
  assert.equal(await gc([], io), 0);
  assert.deepEqual(build.removed, ["host reg.example.com/jr2-instance-gone:0ld"], "a registry copy is cache too");
});

test("a cluster with no Sandbox CRD is not a failed read — it is a cluster with no Sandboxes", async () => {
  // "disk is full now" after `kind delete cluster && kind create cluster`: no agent-sandbox has
  // ever been installed here, so `kubectl get sandboxes.agents.x-k8s.io` exits 1 — and treating that as an unreadable
  // root made the escape hatch exit 1 and sweep nothing on the one cluster with nothing to protect.
  const build = mkBuild({ host: [image({ id: "sha256:a", tags: ["jr2-harness:0f1e"], bytes: 238_000_000 })] });
  const { io, err } = mkIo(mkKube({ noSandboxCrd: true }), build);

  assert.equal(await gc([], io), 0);
  assert.deepEqual(build.removed, ["host jr2-harness:0f1e"]);
  assert.match(err(), /swept 1 image\(s\)/);
});

test("a roots read that failed takes nothing and exits 1", async () => {
  const build = mkBuild({ host: [image({ id: "sha256:a", tags: ["jr2-instance-gone:0ld"], bytes: 10 })] });
  const { io, err } = mkIo(mkKube({ fails: true }), build);

  assert.equal(await gc([], io), 1);
  assert.deepEqual(build.removed, [], "a keep set missing a root would delete images the cluster needs");
  assert.match(err(), /error: the roots could not be read/);
});

// --- the object sweep (ADR-0001, ADR-0021, ADR-0051, ADR-0069) --------------------------------------

const NOW = Date.parse("2026-11-06T12:00:00Z");

/** A Workspace object as the Orchestrator and the operator write it (workspace_types.go). */
function wsObject(
  name: string,
  opts: { hold?: string; shutdownTime: string; assembly?: string; repos?: Array<{ slot: string; url: string }> },
) {
  return {
    metadata: {
      name,
      uid: `uid-${name}`,
      resourceVersion: `rv-${name}`,
      creationTimestamp: "2026-11-06T11:00:00Z",
      annotations: opts.hold ? { "jr2.dev/hold": opts.hold } : {},
    },
    spec: {
      assembly: opts.assembly ?? "aaaaaaaaaaaa",
      workspace: "w1",
      run: "0b6c2f1e-1111-4222-8333-444455556666",
      path: name,
      shutdownTime: opts.shutdownTime,
      ...(opts.repos ? { repos: opts.repos } : {}),
    },
    status: { phase: "Ready" },
  };
}

function command(name: string, workspace: string) {
  return {
    metadata: { name, uid: `uid-${name}`, resourceVersion: `rv-${name}` },
    spec: { workspace, slot: "s", value: "v".repeat(20) },
    status: { phase: "Succeeded" },
  };
}

/** A Function object with this spec (function_types.go). */
function fn(name: string, spec: Record<string, unknown>) {
  return { metadata: { name, uid: `uid-${name}`, resourceVersion: `rv-${name}` }, spec };
}
const taken = (name: string, workspace: string, uid = `uid-${workspace}`) =>
  fn(name, {
    kind: "script",
    selection: { assembly: "111111111111" },
    take: { workspace: { name: workspace, uid }, unit: { kind: "unpinned" } },
  });
const readyPod = (name: string, assembly: string) => fn(name, { kind: "script", selection: { assembly } });
const queryPod = (name: string, assembly: string) =>
  fn(name, { kind: "query", query: { assembly, deadlineSeconds: 660 } });

const LATER = "2026-11-06T12:29:00Z";
const EARLIER = "2026-11-06T11:59:00Z";
const cacheLine = (identity: string, lastServed = "2026-01-01T00:00:00Z") =>
  JSON.stringify({ url: `https://${identity}.git`, identity, key: "k", scheme: "https", lastServed, present: true });

function world(instances: Record<string, InstanceListing>, over: Partial<Listing> = {}) {
  const kube = mkKube({ namespaces: Object.keys(instances), instances, ...over });
  const { io, err } = mkIo(kube, mkBuild());
  return { kube, io, err };
}

test("a Workspace object past its shutdown time on the API server's clock goes; a held or a released one before it stays", async () => {
  const w = world({
    a: {
      serverNow: NOW,
      workspaces: [
        wsObject("ws-held", { hold: "held", shutdownTime: LATER }),
        // Released but not lapsed: the evidence ADR-0021 keeps until its time; `workspace rm` takes it sooner.
        wsObject("ws-released", { hold: "released", shutdownTime: LATER }),
        wsObject("ws-lapsed", { hold: "held", shutdownTime: EARLIER }),
      ],
    },
    // No clock in the answer: no shutdown time is judged, so nothing goes.
    b: { workspaces: [wsObject("ws-b", { hold: "held", shutdownTime: EARLIER })] },
  });
  assert.equal(await gc([], w.io), 0);
  assert.deepEqual(w.kube.workspaceKube.deleted, [
    { name: "ws-lapsed", uid: "uid-ws-lapsed", resourceVersion: "rv-ws-lapsed" },
  ]);
  assert.match(w.err(), /a: removed 1 Workspace object\(s\) past their shutdown time/);
  assert.match(w.err(), /the API server's clock was not read, so no shutdown time is judged/);
});

test("a Command object goes when its Workspace object is gone, released or past its time; one of a held Workspace stays", async () => {
  const w = world({
    a: {
      serverNow: NOW,
      workspaces: [
        wsObject("ws-held", { hold: "held", shutdownTime: LATER }),
        wsObject("ws-released", { hold: "released", shutdownTime: LATER }),
        wsObject("ws-lapsed", { hold: "held", shutdownTime: EARLIER }),
      ],
      commands: [
        command("c-held", "ws-held"),
        command("c-released", "ws-released"),
        command("c-lapsed", "ws-lapsed"),
        command("c-orphan", "ws-gone"),
      ],
    },
  });
  assert.equal(await gc([], w.io), 0);
  assert.deepEqual(w.kube.deleted, [
    "a/command/c-released uid-c-released rv-c-released",
    "a/command/c-lapsed uid-c-lapsed rv-c-lapsed",
    "a/command/c-orphan uid-c-orphan rv-c-orphan",
  ]);
});

test("a Function object that a Workspace took goes when that Workspace object is gone, released, past its time or another one with its name (ADR-0090)", async () => {
  const w = world({
    a: {
      serverNow: NOW,
      held: ["111111111111"],
      workspaces: [
        wsObject("ws-held", { hold: "held", shutdownTime: LATER }),
        wsObject("ws-released", { hold: "released", shutdownTime: LATER }),
        wsObject("ws-lapsed", { hold: "held", shutdownTime: EARLIER }),
        // Not a Workspace that jr2 reads as a row: it can only keep more.
        { metadata: { name: "ws-odd", uid: "uid-ws-odd" } },
      ],
      functions: [
        taken("f-held", "ws-held"),
        taken("f-odd", "ws-odd"),
        taken("f-released", "ws-released"),
        taken("f-lapsed", "ws-lapsed"),
        taken("f-orphan", "ws-gone"),
        taken("f-earlier", "ws-held", "uid-of-an-earlier-one"),
      ],
    },
  });
  assert.equal(await gc([], w.io), 0);
  assert.deepEqual(w.kube.deleted, [
    "a/function/f-released uid-f-released rv-f-released",
    "a/function/f-lapsed uid-f-lapsed rv-f-lapsed",
    "a/function/f-orphan uid-f-orphan rv-f-orphan",
    "a/function/f-earlier uid-f-earlier rv-f-earlier",
  ]);
  assert.match(w.err(), /4 Function object\(s\) whose Workspace or Assembly no run holds, each with its pod/);
});

test("a ready script pod and a query pod go when nothing holds their Assembly; one that a run took since the list stays; while the Orchestrator does not answer, each ready script pod goes and each query pod stays (ADR-0001, ADR-0090)", async () => {
  const functions = [
    readyPod("f-ready", "111111111111"),
    queryPod("f-query", "222222222222"),
    readyPod("f-ready-old", "444444444444"),
    queryPod("f-query-old", "444444444444"),
    readyPod("f-took", "444444444444"),
    // An object with no Assembly that reads is hostile data: nothing judges it.
    fn("f-odd", { kind: "query", query: { assembly: 7 } }),
  ];
  const w = world({ a: { held: ["111111111111", "222222222222"], functions, changed: ["f-took"] } });
  assert.equal(await gc([], w.io), 0);
  assert.deepEqual(w.kube.deleted, [
    "a/function/f-ready-old uid-f-ready-old rv-f-ready-old",
    "a/function/f-query-old uid-f-query-old rv-f-query-old",
  ]);

  const dry = world({ a: { held: ["111111111111", "222222222222"], functions } });
  assert.equal(await gc(["--dry-run"], dry.io), 0);
  assert.deepEqual(dry.kube.deleted, []);
  assert.match(dry.err(), /  function f-query-old/);

  const down = world({ a: { held: "down", functions, changed: ["f-took"] } });
  assert.equal(await gc([], down.io), 0);
  assert.deepEqual(down.kube.deleted, [
    "a/function/f-ready uid-f-ready rv-f-ready",
    "a/function/f-ready-old uid-f-ready-old rv-f-ready-old",
  ]);
  assert.match(down.err(), /functions: every query pod is kept — the Orchestrator was not/);
});

test("a run that starts during the sweep: the Command and the Function objects are listed before the Workspace objects, so none of its objects is judged by an older list", async () => {
  const instance: InstanceListing = { serverNow: NOW, workspaces: [], commands: [], functions: [] };
  const w = world({ a: instance });
  const list = w.kube.workspaceKube.list;
  w.kube.workspaceKube.list = async (o) => {
    const found = await list(o);
    // The run places its Workspace, and asks for its pods, right after this list.
    instance.commands = [command("c-new", "ws-new")];
    instance.functions = [taken("f-new", "ws-new")];
    return found;
  };
  assert.equal(await gc([], w.io), 0);
  assert.deepEqual(w.kube.deleted, []);
});

test("a converged ConfigMap goes when nothing holds its Assembly; the current, a held, a kept Workspace's and a young one stay", async () => {
  const w = world({
    a: {
      serverNow: NOW,
      held: ["111111111111", "222222222222"],
      workspaces: [wsObject("ws-held", { hold: "held", shutdownTime: LATER, assembly: "333333333333" })],
      converged: [
        { assembly: "111111111111" },
        { assembly: "222222222222" },
        { assembly: "333333333333" },
        { assembly: "444444444444" },
        // Made a minute ago: a `jr2 up` that has not yet published it.
        { assembly: "555555555555", created: new Date(Date.now() - 60_000).toISOString() },
      ],
    },
  });
  assert.equal(await gc([], w.io), 0);
  assert.deepEqual(w.kube.deleted, ["a/jr2-converged-444444444444"]);
  assert.match(w.err(), /a: removed 1 converged ConfigMap\(s\) of Assemblies that nothing holds/);
});

test("an Orchestrator that does not answer keeps every converged ConfigMap of its Instance, and says why", async () => {
  const w = world({ a: { held: "down", converged: [{ assembly: "444444444444" }] } });
  assert.equal(await gc([], w.io), 0);
  assert.deepEqual(w.kube.deleted, []);
  assert.match(w.err(), /converged: every ConfigMap is kept — the Orchestrator was not reached: connect ECONNREFUSED/);
});

test("the Repo cache's gc holds each Repo that a kept Assembly binds and each per-run url of a kept Workspace; --repo-ttl is its TTL", async () => {
  const w = world({
    a: {
      serverNow: NOW,
      held: ["111111111111"],
      workspaces: [
        wsObject("ws-held", {
          hold: "held",
          shutdownTime: LATER,
          assembly: "111111111111",
          repos: [{ slot: "feature", url: "git@github.com:acme/per-run.git" }],
        }),
      ],
      converged: [
        { assembly: "111111111111", urls: ["https://github.com/acme/app.git"] },
        // Not held: what it binds is not held either.
        { assembly: "444444444444", urls: ["https://github.com/acme/old.git"] },
      ],
      cache: [cacheLine("github.com/acme/app"), cacheLine("github.com/acme/per-run"), cacheLine("github.com/acme/old")],
    },
  });
  assert.equal(await gc(["--repo-ttl", "1h"], w.io), 0);
  assert.deepEqual(w.kube.execs, [
    {
      namespace: "a",
      argv: [
        "/manager",
        "instance-cache",
        "gc",
        "--ttl=3600s",
        "--hold",
        "github.com/acme/app",
        "--hold",
        "github.com/acme/per-run",
      ],
    },
  ]);
  assert.match(w.err(), /1 cached Repo\(s\) that nothing holds and no Custodian asked for within 1h/);

  // A TTL that does not parse is refused before anything is read — it must never read as zero.
  await assert.rejects(() => gc(["--repo-ttl", "7"], w.io), /--repo-ttl "7" is not a TTL/);
});

test("--dry-run removes nothing and names its plan; the cache is asked its status, not its gc", async () => {
  const w = world({
    a: {
      serverNow: NOW,
      held: ["111111111111"],
      workspaces: [wsObject("ws-lapsed", { hold: "released", shutdownTime: EARLIER })],
      commands: [command("c-1", "ws-lapsed")],
      converged: [
        { assembly: "111111111111", urls: ["https://github.com/acme/app.git"] },
        { assembly: "444444444444" },
      ],
      cache: [
        cacheLine("github.com/acme/app"),
        cacheLine("github.com/acme/old"),
        cacheLine("github.com/acme/warm", new Date().toISOString()),
      ],
    },
  });
  assert.equal(await gc(["--dry-run"], w.io), 0);
  assert.deepEqual(w.kube.workspaceKube.deleted, []);
  assert.deepEqual(w.kube.deleted, []);
  assert.deepEqual(
    w.kube.execs.map((e) => e.argv),
    [["/manager", "instance-cache", "status"]],
  );
  for (const planned of [
    "workspace ws-lapsed",
    "command c-1",
    "configmap jr2-converged-444444444444",
    "repo github.com/acme/old",
  ]) {
    assert.match(w.err(), new RegExp(`  ${planned}`));
  }
  assert.doesNotMatch(w.err(), /repo github\.com\/acme\/(app|warm)/);
});

test("a converged ConfigMap that does not parse leaves the cache unswept and fails the image roots: what it holds is not known", async () => {
  const w = world({
    a: {
      held: ["111111111111"],
      converged: [{ assembly: "111111111111", raw: "{not json" }],
      cache: [cacheLine("x.test/a")],
    },
  });
  assert.equal(await gc([], w.io), 1);
  assert.deepEqual(w.kube.execs, []);
  assert.match(w.err(), /repo cache: not swept — jr2-converged-111111111111 does not parse/);
  assert.match(w.err(), /error: the roots could not be read \(the ConfigMap jr2-converged-111111111111 .* is not JSON/);
});

test("a namespace whose Workspace objects cannot be read is not swept and gc exits 1; the images are still swept", async () => {
  const build = mkBuild({ host: [image({ id: "sha256:a", tags: ["jr2-instance-gone:0ld"], bytes: 10 })] });
  const kube = mkKube({
    namespaces: ["a"],
    instances: { a: { workspacesFail: true, converged: [{ assembly: "444444444444" }] } },
  });
  const { io, err } = mkIo(kube, build);
  assert.equal(await gc([], io), 1);
  assert.deepEqual(kube.deleted, [], "nothing of that Instance is judged");
  assert.deepEqual(build.removed, ["host jr2-instance-gone:0ld"]);
  assert.match(err(), /error: a: not swept \(workspaces\.jr2\.dev is forbidden\)/);
});

test("an image that a converged ConfigMap names is a live root: a held Assembly's future pairs need it", async () => {
  const build = mkBuild({ host: [image({ id: "sha256:s", tags: ["jr2-sandbox:held"], bytes: 10 })] });
  const kube = mkKube({
    namespaces: ["a"],
    instances: {
      a: { held: ["111111111111"], converged: [{ assembly: "111111111111", images: ["jr2-sandbox:held"] }] },
    },
  });
  assert.equal(await gc([], mkIo(kube, build).io), 0);
  assert.deepEqual(build.removed, []);
});

test("--dry-run names the images that the real run after it sweeps: its roots leave out the converged ConfigMaps it would remove", async () => {
  // The converged ConfigMap of an Assembly that nothing holds names the image `jr2-sandbox:old`; the real run removes
  // the ConfigMap first, and its image sweep then takes that image. The dry run removes nothing, so it must read the
  // roots as they are after the removal it names, or it reports fewer images than the real run takes.
  const instances = (): Record<string, InstanceListing> => ({
    a: {
      serverNow: NOW,
      held: ["111111111111"],
      converged: [
        { assembly: "111111111111", images: ["jr2-sandbox:held"] },
        { assembly: "444444444444", images: ["jr2-sandbox:old"] },
      ],
    },
  });
  const images = () => ({
    host: [
      image({ id: "sha256:h", tags: ["jr2-sandbox:held"], bytes: 10 }),
      image({ id: "sha256:o", tags: ["jr2-sandbox:old"], bytes: 1_800_000_000 }),
    ],
  });

  const dryKube = mkKube({ namespaces: ["a"], instances: instances() });
  const dryBuild = mkBuild(images());
  const dry = mkIo(dryKube, dryBuild);
  assert.equal(await gc(["--dry-run"], dry.io), 0);
  assert.deepEqual(dryKube.deleted, [], "a dry run removes nothing");
  assert.deepEqual(dryBuild.removed, []);
  assert.match(dry.err(), /would remove 1 converged ConfigMap\(s\)/);
  assert.match(dry.err(), /would sweep 1 image\(s\) \(1\.8 GB\)\n.*  jr2-sandbox:old/);

  const realKube = mkKube({ namespaces: ["a"], instances: instances() });
  const realBuild = mkBuild(images());
  const real = mkIo(realKube, realBuild);
  assert.equal(await gc([], real.io), 0);
  assert.deepEqual(realKube.deleted, ["a/jr2-converged-444444444444"]);
  assert.deepEqual(realBuild.removed, ["host jr2-sandbox:old"], "the image that the dry run named, and no other");
  assert.match(real.err(), /swept 1 image\(s\) \(1\.8 GB\)/);
});

test("`jr2 gc` is a dispatched verb", async () => {
  const build = mkBuild();
  const { io } = mkIo(mkKube(), build);
  assert.equal(await main(["gc", "--dry-run"], io), 0);
});
