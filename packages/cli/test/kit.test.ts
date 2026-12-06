// `jr2 kit push <registry>` (ADR-0044): the installed self-hoster's mirror. No registry is ever
// touched here — the whole command is decidable from the argv it hands docker, so the seam records
// invocations and decides which refs "resolve". Three claims: a present tag is skipped (published
// version tags never move, so present implies current), an absent one is copied with
// `imagetools create` (a manifest-list copy — NOT pull/push, which would flatten multi-arch), and a
// source the home does not have fails loudly enough to name both ends.

import { test } from "node:test";
import assert from "node:assert/strict";
import { custodianRef, KIT_VERSION } from "@jr2/orchestrator/internal";
import { main } from "../src/cli.ts";
import { kit, type RunDocker } from "../src/commands/kit.ts";
import { KIT_IMAGES, publishedKitRefs, type KitImageName } from "../src/build.ts";
import { agentSandboxMirrorRef } from "../src/agent-sandbox-install.ts";
import { kataMirrorRefs } from "../src/kata-install.ts";
import type { Io } from "../src/output.ts";

/** cwd "/" and an empty env on purpose: the command is instance-less (ADR-0044), so it must run
 * from outside any instance folder, with no kube context and no `jr2.config.ts` above it. */
function mkIo(): { io: Io; out: () => string; err: () => string } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { stdout: (s) => out.push(s), stderr: (s) => err.push(s), env: {}, cwd: "/" },
    out: () => out.join(""),
    err: () => err.join(""),
  };
}

/** The docker seam: `present` is what the registries hold, so an `imagetools inspect` of anything
 * else rejects the way the real CLI does on an unresolvable ref. */
function mkDocker(present: string[] = []): { calls: string[][]; docker: RunDocker } {
  const holds = new Set(present);
  const calls: string[][] = [];
  const docker: RunDocker = async (args) => {
    calls.push(args);
    if (args[2] === "inspect" && !holds.has(args[3]!)) throw new Error(`${args[3]}: not found`);
    if (args[2] === "create") holds.add(args[4]!);
  };
  return { calls, docker };
}

// Both ends are the deployment's own vocabulary: bare, `publishedKitRefs` is the canonical home;
// with a registry, it is what `kitRegistry: reg.example.com` makes a converge pull (ADR-0044). The
// literals below are the claim that the mirror writes exactly those addresses.
const sources = publishedKitRefs();
/** The Kit images in the order the mirror copies them: the order of `KIT_IMAGES` (ADR-0038). */
const KIT = Object.keys(KIT_IMAGES) as KitImageName[];
const targets = publishedKitRefs("reg.example.com");
// And the Custodian's (ADR-0059): upstream Envoy, pinned by digest, re-homed the same way.
const envoy = { source: custodianRef(), target: custodianRef("reg.example.com") };
const envoyTag = envoy.target.replace(/@sha256:[0-9a-f]+$/, "");
// And the images of the kata-deploy manifest (ADR-0085): each pinned by digest, re-homed by the last part of its name.
const kata = await kataMirrorRefs("reg.example.com");
const kataSources = kata.map((k) => k.source);
const kataTargets = kata.map((k) => k.target);
// And agent-sandbox's controller (ADR-0001): pinned by digest, re-homed by the last part of its name.
const as = await agentSandboxMirrorRef("reg.example.com");
const asTag = as.target.replace(/@sha256:[0-9a-f]+$/, "");

test("the mirror's ends are the home and the kitRegistry re-homing of it", () => {
  assert.deepEqual(targets, {
    orchestrator: `reg.example.com/jr2-orchestrator:${KIT_VERSION}`,
    operator: `reg.example.com/jr2-operator:${KIT_VERSION}`,
    harness: `reg.example.com/jr2-harness:${KIT_VERSION}`,
    proxy: `reg.example.com/jr2-proxy:${KIT_VERSION}`,
    effector: `reg.example.com/jr2-effector:${KIT_VERSION}`,
    guest: `reg.example.com/jr2-guest:${KIT_VERSION}`,
    sandbox: `reg.example.com/jr2-sandbox:${KIT_VERSION}`,
    "repo-cache": `reg.example.com/jr2-repo-cache:${KIT_VERSION}`,
    dockerd: `reg.example.com/jr2-dockerd:${KIT_VERSION}`,
  });
  assert.match(envoy.source, /^docker\.io\/envoyproxy\/envoy:distroless-v[\d.]+@sha256:[0-9a-f]{64}$/);
  assert.equal(envoy.target, envoy.source.replace("docker.io/envoyproxy/", "reg.example.com/"));
  assert.ok(
    Object.values(sources).every((ref) => ref.startsWith("ghcr.io/snapwich/")),
    "the source is the canonical home, never a bare name a node would resolve to docker.io",
  );
  assert.ok(kata.length >= 3);
  for (const k of kata) {
    assert.match(k.source, /^(quay|ghcr)\.io\/kata-containers\/[^/]+:[^@]+@sha256:[0-9a-f]{64}$/);
    assert.equal(k.target, k.source.replace(/^.*\/(?=[^/]+$)/, "reg.example.com/"));
  }
  assert.match(as.source, /^registry\.k8s\.io\/agent-sandbox\/agent-sandbox-controller:v[\d.]+@sha256:[0-9a-f]{64}$/);
  assert.equal(as.target, as.source.replace("registry.k8s.io/agent-sandbox/", "reg.example.com/"));
});

test("an absent tag is copied registry-to-registry, never pulled and pushed", async () => {
  // `imagetools create` copies the full manifest list (every platform, exact digests) with no bytes
  // on this host. `docker pull` + `docker push` would flatten the image to the host's platform and
  // ship an amd64-only Harness to an arm64 cluster — so the argv IS the decision, not a detail.
  const { calls, docker } = mkDocker([...Object.values(sources), envoy.source, ...kataSources, as.source]);
  const { io, out, err } = mkIo();

  assert.equal(await kit(["push", "reg.example.com"], io, docker), 0);
  assert.deepEqual(
    calls.filter((c) => c[2] === "create"),
    [
      ...KIT.map((name) => ["buildx", "imagetools", "create", "-t", targets[name], sources[name]]),
      // Pushed by its tag from the digest-pinned source: the copy lands at that same digest.
      ["buildx", "imagetools", "create", "-t", envoyTag, envoy.source],
      ...kata.map((k) => [
        "buildx",
        "imagetools",
        "create",
        "-t",
        k.target.replace(/@sha256:[0-9a-f]+$/, ""),
        k.source,
      ]),
      ["buildx", "imagetools", "create", "-t", asTag, as.source],
    ],
    "every Kit image, the Custodian's, kata-deploy's and agent-sandbox's, each from its home → target",
  );
  assert.ok(
    !calls.some((c) => c[0] === "pull" || c[0] === "push"),
    "a daemon-side pull/push would flatten the manifest list",
  );
  assert.match(err(), new RegExp(`mirrored ${KIT.length + 2 + kata.length} image\\(s\\), 0 already present`));

  // The one machine-readable line names what a `kitRegistry` should now be set to.
  assert.deepEqual(JSON.parse(out()), {
    registry: "reg.example.com",
    version: KIT_VERSION,
    images: {
      ...targets,
      custodian: envoy.target,
      ...Object.fromEntries(kata.map((k) => [k.name, k.target])),
      [as.name]: as.target,
    },
  });
});

test("a tag already in the target is skipped — a published version tag never moves", async () => {
  // Present implies current (ADR-0044), so the skip costs one inspect and no transfer. The target is
  // asked FIRST, which is what makes the repeat run cheap.
  const { calls, docker } = mkDocker([
    ...Object.values(sources),
    ...Object.values(targets),
    envoy.target,
    ...kataTargets,
    as.target,
  ]);
  const { io, err } = mkIo();

  assert.equal(await kit(["push", "reg.example.com"], io, docker), 0);
  assert.deepEqual(
    calls,
    [
      ...KIT.map((name) => ["buildx", "imagetools", "inspect", targets[name]]),
      ["buildx", "imagetools", "inspect", envoy.target],
      ...kataTargets.map((t) => ["buildx", "imagetools", "inspect", t]),
      ["buildx", "imagetools", "inspect", as.target],
    ],
    "the target is inspected, and nothing else happens",
  );
  assert.match(err(), /harness: already present/);
  assert.match(err(), new RegExp(`mirrored 0 image\\(s\\), ${KIT.length + 2 + kata.length} already present`));
});

test("a partly-filled registry copies only what is missing", async () => {
  const { calls, docker } = mkDocker([
    ...Object.values(sources),
    envoy.source,
    targets.harness,
    ...kataSources,
    ...kataTargets,
    as.target,
  ]);
  const { io, err } = mkIo();

  assert.equal(await kit(["push", "reg.example.com"], io, docker), 0);
  assert.deepEqual(
    calls.filter((c) => c[2] === "create").map((c) => c[4]),
    [...KIT.filter((name) => name !== "harness").map((name) => targets[name]), envoyTag],
  );
  assert.match(err(), new RegExp(`mirrored ${KIT.length} image\\(s\\), ${2 + kata.length} already present`));
});

test("a source the home does not hold fails by name, pointing at the checkout-side seeder", async () => {
  // The common dev case: nothing is published at a dev version, and nothing ever will be. So the
  // failure must not read as a broken mirror — it names both registries and sends the reader to
  // `just kit-push`, the arm of ADR-0044 that actually builds images from a kit checkout.
  const { calls, docker } = mkDocker([]);
  const { io } = mkIo();

  await assert.rejects(
    () => kit(["push", "reg.example.com"], io, docker),
    (thrown: Error) => {
      // The first image of the mirror's order.
      const source = sources[KIT[0]!].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      assert.match(thrown.message, new RegExp(source), "names the source");
      assert.match(thrown.message, new RegExp(`reg\\.example\\.com/${KIT_IMAGES[KIT[0]!].repo}`), "names the target");
      assert.match(thrown.message, /just kit-push/, "names the checkout-side seeder");
      return true;
    },
  );
  assert.ok(!calls.some((c) => c[2] === "create"), "nothing is copied once the source is known to be missing");
});

test("a trailing slash on the registry is not a second slash in the ref", async () => {
  const { calls, docker } = mkDocker([...Object.values(sources), envoy.source, ...kataSources, as.source]);
  assert.equal(await kit(["push", "reg.example.com/"], mkIo().io, docker), 0);
  assert.equal(calls.find((c) => c[2] === "create")?.[4], targets[KIT[0]!]);
});

test("`kit` is a verb of the binary, and reaches no cluster to be one", async () => {
  // Dispatch only — the subcommand-less form returns before docker exists, so this asserts the wire
  // without spawning anything. That it works from cwd "/" with an empty env is the instance-less
  // claim: no `jr2.config.ts` resolve, no kube context, no namespace.
  const { io, err } = mkIo();
  assert.equal(await main(["kit"], io), 2);
  assert.match(err(), /usage: jr2 kit push <registry>/);
});

test("usage errors exit 2 and spend nothing", async () => {
  for (const args of [[], ["push"], ["pull", "reg.example.com"]]) {
    const { calls, docker } = mkDocker();
    const { io, err } = mkIo();
    assert.equal(await kit(args, io, docker), 2, `\`jr2 kit ${args.join(" ")}\` is a usage error`);
    assert.deepEqual(calls, [], "docker is never spawned for a malformed command line");
    assert.match(err(), /usage: jr2 kit push <registry>/);
  }
});
