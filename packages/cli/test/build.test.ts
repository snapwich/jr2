// The image build seam (ADR-0019/0038). Every tag `jr2 up` deploys is a content address, so these
// tests pin the properties that make one usable as a cache key at all: the same sources hash the
// same every time, different sources do not, and the inputs each hash covers are the ones the ADRs
// name — including the one that is now deliberately ABSENT, a Sandbox Image's dependence on the
// resolved harness ref (ADR-0037: the runtime arrives on a pod volume, so it addresses nothing).

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, readlink, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { KIT_VERSION, readImageRefs } from "@jr2/orchestrator/internal";
import {
  assertEmulation,
  buildSandboxImage,
  bundleInstance,
  choosePlatforms,
  crictlLabels,
  detectKitCheckout,
  formatBytes,
  hostSweepPlan,
  failureReason,
  isMissingHostImage,
  kitImageBuild,
  kitImageLabels,
  kitImageRefs,
  lockfileInstall,
  manifestListUser,
  mergeSweeps,
  nodeSweepPlan,
  platformSuffix,
  publishedKitRefs,
  sandboxImageTag,
  sweepHost,
  sweepNodes,
  KIT_IMAGE_HOME,
  KIT_IMAGES,
  EFFECTOR_MODULE,
  SUPPORTED_PLATFORMS,
  type BuildPort,
  type BuildRequest,
  type ObservedImage,
  type RunCommand,
  firstTarEntry,
  foldersTo,
  gitConfigWarnings,
  imageHome,
  manifestListEnv,
  userContextFolders,
  userContextPath,
} from "../src/build.ts";
import { imageContextDigest } from "@jr2/orchestrator/internal";

/** Every verb, inert. Each test overrides the two or three it is about; the rest answering with
 * nothing is what keeps a build test from depending on the sweep and vice versa. */
function nullPort(): BuildPort {
  return {
    bundle: async () => {},
    build: async () => {},
    imageUser: async () => "",
    imageEnv: async () => [],
    imageFiles: async () => ({ present: [], passwd: "" }),
    imageUserContext: async () => ({ none: "the image has no /home/u/.pi/agent" }),
    push: async () => {},
    kindLoad: async () => {},
    hostImages: async () => [],
    removeHostImage: async () => {},
    nodeImages: async () => [],
    removeNodeImage: async () => {},
    buildablePlatforms: async () => [...SUPPORTED_PLATFORMS],
  };
}

/** The everyday platform set (ADR-0045): a cluster whose schedulable nodes are all one arch, which
 * is what every test here builds for unless it is about the multi-arch branch itself. */
const AMD64: readonly string[] = ["linux/amd64"];

/** One image as a store reports it. Defaults are the interesting case: jr2 built it, and it holds
 * bytes worth reclaiming. */
function image(over: Partial<ObservedImage> & { id: string }): ObservedImage {
  return { tags: [], bytes: 0, labeled: true, ...over };
}

/** Write `files` (relative path → content) under a fresh temp dir and return it. */
async function mkTree(files: Record<string, string>, prefix = "jr2-tree-"): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(join(root, dirname(rel)), { recursive: true });
    await writeFile(join(root, rel), content);
  }
  return root;
}

/** A kit checkout as `detectKitCheckout`/`kitImageRefs` see one: both markers plus the sources
 * each kit image is hashed over. `harnessSrc` and `protocolSrc` vary so a kit edit can be
 * simulated. */
function kitFiles(harnessSrc: string, protocolSrc = "export const v = 1;\n"): Record<string, string> {
  return {
    "deploy/harness/Dockerfile": "FROM node:24-slim\n",
    "operator/Dockerfile": "FROM golang:1.23\n",
    "operator/main.go": "package main\n",
    "operator/go.mod": "module github.com/snapwich/jr2/operator\n",
    "operator/go.sum": "",
    // jr2's own Go programs (the effector module): the Effector, the guest agent, `proxy`, the
    // probe and the install.
    "effector/go.mod": "module github.com/snapwich/jr2/effector\n",
    "effector/cmd/effector/main.go": "package main\n",
    "effector/cmd/jr2-guest/main.go": "package main\n",
    "effector/cmd/jr2-proxy/main.go": "package main\n",
    "effector/cmd/jr2-probe/main.go": "package main\n",
    "effector/cmd/jr2-install/main.go": "package main\n",
    "effector/internal/wire/wire.go": "package wire\n",
    "packages/harness/package.json": `{"name":"@jr2/harness"}`,
    "packages/harness/src/main.ts": harnessSrc,
    // The Orchestrator Kit image (ADR-0069): its package, the kit packages it depends on, and its
    // Dockerfile's directory.
    "deploy/orchestrator/Dockerfile": "FROM node:24-slim\n",
    "deploy/orchestrator/closure.json": `{"zod":"4.4.3"}`,
    "packages/orchestrator/package.json": `{"name":"@jr2/orchestrator"}`,
    "packages/orchestrator/src/index.ts": "export {};\n",
    "packages/agent-protocol/package.json": `{"name":"@jr2/agent-protocol"}`,
    "packages/agent-protocol/src/index.ts": protocolSrc,
    // The Docker daemon's Kit image (ADR-0085).
    "deploy/dockerd/Dockerfile": "FROM docker:29.9.3-dind\n",
    "deploy/dockerd/jr2-dockerd": "#!/bin/sh\n",
    // The other folders of the set (ADR-0038).
    "deploy/proxy/Dockerfile": "FROM scratch\n",
    "deploy/effector/Dockerfile": "FROM alpine:3.21\n",
    "deploy/guest/Dockerfile": "FROM scratch\n",
    "deploy/guest/gitconfig": "[user]\n",
    "deploy/sandbox/Dockerfile": "FROM node:24-slim\n",
    "deploy/repo-cache/Dockerfile": "FROM alpine:3.21\n",
  };
}

/** The whole set of ADR-0038, by name. */
const ALL_KIT_IMAGES = [
  "dockerd",
  "effector",
  "guest",
  "harness",
  "operator",
  "orchestrator",
  "proxy",
  "repo-cache",
  "sandbox",
] as const;

/** The images that build from the Go module `effector/`. */
const GO_IMAGES = ["dockerd", "effector", "guest", "harness", "proxy"];

/** Which refs an edit moved, by name, sorted. */
function moved(before: Record<string, string>, after: Record<string, string>): string[] {
  return Object.keys(before)
    .filter((k) => before[k] !== after[k])
    .sort();
}

test("an edit moves exactly the Kit refs of the images that are built from it (ADR-0038)", async () => {
  // Each row: a file, and the images whose bytes it can change. An image that the edit cannot reach
  // keeps its tag, so a converge spends no build and no delivery on it.
  const base = kitFiles("export const x = 1;\n");
  const before = await kitImageRefs(await mkTree(base), { platforms: AMD64 });
  const rows: Array<[string, string[]]> = [
    // Each image that builds from the Go module `effector/` hashes the whole module (ADR-0038:
    // over-hash deliberately), so an edit anywhere in it, a new folder too, moves each of them.
    ["effector/cmd/jr2-probe/main.go", GO_IMAGES],
    ["effector/internal/wire/wire.go", GO_IMAGES],
    ["effector/cmd/jr2-proxy/main.go", GO_IMAGES],
    ["effector/cmd/effector/main.go", GO_IMAGES],
    ["effector/cmd/jr2-guest/main.go", GO_IMAGES],
    ["effector/cmd/jr2-install/main.go", GO_IMAGES],
    ["effector/cmd/a-new-program/main.go", GO_IMAGES],
    // `effector/bin` is the linter and the local build, which the kit root's .dockerignore drops.
    ["effector/bin/golangci-lint", []],
    ["deploy/guest/gitconfig", ["guest"]],
    ["deploy/sandbox/Dockerfile", ["sandbox"]],
    // The cache is the operator's binary (`/manager instance-cache`, ADR-0051).
    ["operator/main.go", ["operator", "repo-cache"]],
    ["deploy/repo-cache/Dockerfile", ["repo-cache"]],
    ["packages/harness/src/main.ts", ["harness"]],
  ];
  for (const [path, images] of rows) {
    const after = await kitImageRefs(await mkTree({ ...base, [path]: `${base[path] ?? ""}// edit\n` }), {
      platforms: AMD64,
    });
    assert.deepEqual(moved(before, after), images, `an edit to ${path}`);
  }
});

test("each COPY of each Kit Dockerfile is a path that its image's address covers (ADR-0038)", async () => {
  const root = new URL("../../../", import.meta.url).pathname;
  for (const [name, image] of Object.entries(KIT_IMAGES)) {
    const text = await readFile(join(root, image.dockerfile), "utf8");
    // A COPY or ADD from the context: not one `--from` a stage or an image. Its last word is the target.
    for (const m of text.replace(/\\\n/g, " ").matchAll(/^\s*(?:COPY|ADD)\s+(.+)$/gim)) {
      const words = m[1]!.trim().split(/\s+/);
      if (words.some((w) => w.startsWith("--from="))) continue;
      const paths = words.filter((w) => !w.startsWith("--")).slice(0, -1);
      for (const p of paths) {
        const path = join(image.context, p).replace(/\/+$/, "");
        const sources = image.goModule ? [...image.sources, EFFECTOR_MODULE] : image.sources;
        const covered = sources.some((src) => path === src || path.startsWith(`${src}/`));
        assert.ok(
          covered,
          `${name}: ${image.dockerfile} copies ${path}, which ${JSON.stringify(sources)} do not cover`,
        );
      }
    }
  }
});

test("the stock Sandbox Image's context is its own folder alone, as a built Sandbox Image's is (ADR-0037)", async () => {
  const kit = await mkTree(kitFiles("export const x = 1;\n"));
  const refs = await kitImageRefs(kit, { platforms: AMD64 });
  const build = kitImageBuild(kit, "sandbox", refs.sandbox, AMD64);
  assert.equal(build.context, join(kit, "deploy", "sandbox"));
  assert.equal(build.dockerfile, join(kit, "deploy", "sandbox", "Dockerfile"));
  // The cache builds from `operator/`, so the operator's .dockerignore governs its context.
  assert.equal(kitImageBuild(kit, "repo-cache", refs["repo-cache"], AMD64).context, join(kit, "operator"));
});

test("an edit to the Docker daemon's folder moves only its ref, and no other image's (ADR-0085)", async () => {
  const base = kitFiles("export const x = 1;\n");
  const before = await kitImageRefs(await mkTree(base), { platforms: AMD64 });
  const after = await kitImageRefs(await mkTree({ ...base, "deploy/dockerd/jr2-dockerd": "#!/bin/sh\nexit 0\n" }), {
    platforms: AMD64,
  });
  assert.match(before.dockerd, /^jr2-dockerd:[0-9a-f]+-amd64$/);
  assert.notEqual(after.dockerd, before.dockerd);
  assert.deepEqual(moved(before, after), ["dockerd"]);
});

test("installed from npm, the Kit images resolve to the published <kitversion> tags at the canonical home", () => {
  // These were `jr2.config.ts`'s `images` defaults; the block is gone (ADR-0038), so they live here
  // as the not-a-kit-checkout branch — and as the last leg of ADR-0037's Sandbox Image chain. The
  // home is BAKED (ADR-0044): a bare `jr2-harness:0.0.0` resolves to `docker.io/library/`, where
  // nothing is, so the zero-plumbing `npm i -g @jr2/cli && jr2 init && jr2 up` needs a real host here.
  const published = publishedKitRefs();
  assert.deepEqual(Object.keys(published).sort(), [...ALL_KIT_IMAGES]);
  for (const [name, ref] of Object.entries(published)) {
    assert.equal(ref, `${KIT_IMAGE_HOME}/jr2-${name}:${KIT_VERSION}`);
  }
  assert.equal(KIT_IMAGE_HOME, "ghcr.io/snapwich");
});

test("kitRegistry re-homes the published refs — the same tags, a self-hosted mirror (ADR-0044)", () => {
  // REPLACES the home rather than nesting under it: a mirror holds the same tags under its
  // own name, seeded deliberately by `jr2 kit push`, never by a converge.
  const mirrored = publishedKitRefs("zot.example.test");
  assert.deepEqual(Object.keys(mirrored).sort(), [...ALL_KIT_IMAGES]);
  for (const [name, ref] of Object.entries(mirrored)) {
    assert.equal(ref, `zot.example.test/jr2-${name}:${KIT_VERSION}`);
  }
  // The version is the CLI's own either way: re-homing says where the tags live, not which ones.
  assert.ok(Object.values(publishedKitRefs("localhost:5000/jr2")).every((r) => r.endsWith(`:${KIT_VERSION}`)));
});

test("a kit checkout needs BOTH markers — either alone is somebody else's tree", async () => {
  // A false positive means `jr2 up` tries to docker-build a kit that is not there; a false negative
  // means it deploys published images over the sources you just edited. Both markers, or neither.
  const full = await mkTree(kitFiles("export const x = 1;\n"));
  assert.equal(await detectKitCheckout(full), full);
  // Found by walking UP, which is how the CLI's own module dir resolves it in a real checkout.
  assert.equal(await detectKitCheckout(join(full, "packages", "harness", "src")), full);

  const dockerfileOnly = await mkTree({ "deploy/harness/Dockerfile": "FROM node:24-slim\n" });
  assert.equal(await detectKitCheckout(dockerfileOnly), undefined);

  const packageOnly = await mkTree({ "packages/harness/package.json": `{"name":"@jr2/harness"}` });
  assert.equal(await detectKitCheckout(packageOnly), undefined);

  const wrongName = await mkTree({
    "deploy/harness/Dockerfile": "FROM node:24-slim\n",
    "packages/harness/package.json": `{"name":"@someone/harness"}`,
  });
  assert.equal(await detectKitCheckout(wrongName), undefined);
});

test("a CLI installed under node_modules is never a checkout, even inside one", async () => {
  // An instance that lives in a kit checkout (docs/intro) but installs @jr2/* from npm: walking up
  // from the installed CLI reaches the checkout root, and building from it would deploy a Harness
  // at HEAD beside an Orchestrator at the pinned version. The installed copy's version is the kit.
  const full = await mkTree(kitFiles("export const x = 1;\n"));
  const installed = join(full, "docs", "instance", "node_modules", "@jr2", "cli", "dist");
  assert.equal(await detectKitCheckout(installed), undefined);
  // pnpm's layout nests the real copy deeper, still under node_modules.
  const pnpm = join(full, "node_modules", ".pnpm", "@jr2+cli@0.2.1", "node_modules", "@jr2", "cli", "src");
  assert.equal(await detectKitCheckout(pnpm), undefined);
});

test("each kit image addresses its own sources and platform set; the registry prefixes a built ref", async () => {
  const kit = await mkTree(kitFiles("export const x = 1;\n"));
  const refs = await kitImageRefs(kit, { platforms: AMD64 });
  assert.deepEqual(Object.keys(refs).sort(), [...ALL_KIT_IMAGES], "every Kit image has a ref");
  for (const [name, ref] of Object.entries(refs)) {
    // `<hash>-<arch>` (ADR-0045): the bytes are a function of (inputs × platform), so the address
    // says which — a tag that named only the inputs delivered an amd64 image to an arm64 cluster.
    assert.match(ref, new RegExp(`^jr2-${name}:[0-9a-f]{12}-amd64$`), `${name} is content-addressed`);
  }
  assert.deepEqual(await kitImageRefs(kit, { platforms: AMD64 }), refs, "same sources, same addresses");

  const both = await kitImageRefs(kit, { platforms: ["linux/arm64", "linux/amd64"] });
  assert.match(both.harness, /^jr2-harness:[0-9a-f]{12}-amd64-arm64$/, "a multi-platform build says so, sorted");
  assert.notEqual(both.harness, refs.harness, "…and never collides with the single-platform address");

  const pushed = await kitImageRefs(kit, { platforms: AMD64, registry: "reg.example.com/jr2" });
  assert.equal(pushed.harness, `reg.example.com/jr2/${refs.harness}`);

  // The build is the committed Dockerfile against its own context — the harness and the
  // Orchestrator build from the kit ROOT (the packages ship as source), the operator from `operator/`.
  assert.deepEqual(kitImageBuild(kit, "harness", refs.harness, AMD64), {
    tag: refs.harness,
    // Explicit on every build (ADR-0045): the daemon default and DOCKER_DEFAULT_PLATFORM steer
    // nothing, which is what deletes the manual step whose forgetting was the failure.
    platforms: AMD64,
    context: kit,
    dockerfile: join(kit, "deploy", "harness", "Dockerfile"),
    // Stamped on the command line, because the committed Dockerfile stays plain (ADR-0039).
    labels: { "jr2.dev/kind": "kit" },
  });
  assert.equal(kitImageBuild(kit, "operator", refs.operator, AMD64).context, join(kit, "operator"));
  assert.deepEqual(kitImageBuild(kit, "orchestrator", refs.orchestrator, AMD64), {
    tag: refs.orchestrator,
    platforms: AMD64,
    context: kit,
    dockerfile: join(kit, "deploy", "orchestrator", "Dockerfile"),
    labels: { "jr2.dev/kind": "kit" },
  });
});

test("an agent-protocol edit moves the Orchestrator ref and no other Kit ref (ADR-0069)", async () => {
  // The Orchestrator image packs `@jr2/agent-protocol` beside `@jr2/orchestrator`, so an edit there
  // changes the image's bytes. A hash that skipped it would ship the old wire at an unchanged tag.
  const before = await kitImageRefs(await mkTree(kitFiles("export const x = 1;\n")), { platforms: AMD64 });
  const after = await kitImageRefs(await mkTree(kitFiles("export const x = 1;\n", "export const v = 2;\n")), {
    platforms: AMD64,
  });
  assert.notEqual(after.orchestrator, before.orchestrator, "the Orchestrator ref moves with agent-protocol");
  assert.equal(after.harness, before.harness, "…and the Harness's does not");
  assert.equal(after.operator, before.operator, "…nor the operator's");
});

test("an edit to the Orchestrator's own package, its Dockerfile or its closure pin moves only its ref", async () => {
  // Each of the three sources is image content. A hash that skipped one would let `jr2 up` report
  // convergence onto the old Orchestrator (ADR-0038's silent stale image).
  const base = kitFiles("export const x = 1;\n");
  const before = await kitImageRefs(await mkTree(base), { platforms: AMD64 });
  for (const [path, text] of [
    ["packages/orchestrator/src/index.ts", "export const y = 1;\n"],
    ["deploy/orchestrator/Dockerfile", "FROM node:24-slim\nEXPOSE 4000\n"],
    ["deploy/orchestrator/closure.json", `{"zod":"4.4.4"}`],
  ] as const) {
    const after = await kitImageRefs(await mkTree({ ...base, [path]: text }), { platforms: AMD64 });
    assert.notEqual(after.orchestrator, before.orchestrator, `an edit to ${path} moves the Orchestrator ref`);
    assert.equal(after.harness, before.harness, `…an edit to ${path} does not move the Harness's`);
    assert.equal(after.operator, before.operator, `…nor the operator's`);
  }
});

test("kit hashes exclude only what each context's OWN .dockerignore drops", async () => {
  // An exclusion is sound only when the entry is context-invisible; excluding anything the build
  // can see under-hashes (a silent stale image, ADR-0038). packages/* build from the KIT ROOT,
  // whose .dockerignore drops **/node_modules and **/dist — so a packages/harness/bin/ IS context
  // content and must move the ref (the old shared exclude set skipped it). The operator builds
  // from operator/, whose .dockerignore allowlists go sources only — bin/testbin/cover.out are
  // invisible there, so they must NOT move the ref (and the ~400 MB of downloaded tooling under
  // operator/bin stays off the converge walk).
  const src = "export const x = 1;\n";
  const base = await kitImageRefs(await mkTree(kitFiles(src)), { platforms: AMD64 });

  const withBin = await kitImageRefs(await mkTree({ ...kitFiles(src), "packages/harness/bin/tool": "#!/bin/sh\n" }), {
    platforms: AMD64,
  });
  assert.notEqual(withBin.harness, base.harness, "packages/harness/bin is context-visible, so it is hashed");

  const withNm = await kitImageRefs(await mkTree({ ...kitFiles(src), "packages/harness/node_modules/x.js": "1;" }), {
    platforms: AMD64,
  });
  assert.equal(withNm.harness, base.harness, "**/node_modules is dockerignored, so it stays excluded");

  const withTooling = await kitImageRefs(
    await mkTree({ ...kitFiles(src), "operator/bin/etcd": "ELF…", "operator/cover.out": "mode: set\n" }),
    { platforms: AMD64 },
  );
  assert.equal(withTooling.operator, base.operator, "operator's non-go tooling and coverage stay excluded");

  // The docs bundle docs:build writes into @jr2/orchestrator (ADR-0072) is dockerignored at any
  // depth under the Orchestrator image's sources, so a local docs:build must not move its ref.
  const withDocs = await kitImageRefs(
    await mkTree({ ...kitFiles(src), "packages/orchestrator/docs/index.md": "# Home\n" }),
    { platforms: AMD64 },
  );
  assert.equal(withDocs.orchestrator, base.orchestrator, "packages/orchestrator/docs is dockerignored, so excluded");
  const ignore = await readFile(new URL("../../../.dockerignore", import.meta.url), "utf8");
  for (const source of ["packages/orchestrator", "packages/agent-protocol", "deploy/orchestrator"]) {
    assert.match(ignore, new RegExp(`^${source}/\\*\\*/docs$`, "m"), `${source}/**/docs is in .dockerignore`);
  }
});

test("a packages/harness edit moves the harness ref and NO Sandbox Image ref", async () => {
  // The inversion ADR-0037 decided: the wrap made every Sandbox Image `COPY --from=<harness>`, so a
  // kit source edit re-tagged, rebuilt, and re-delivered every user image on the cluster. The
  // runtime rides the pod's /opt/jr2 volume now, so the harness ref moves alone and future pods pick
  // it up — the only way an image the user merely BROUGHT could ever follow a kit update at all.
  const before = await kitImageRefs(await mkTree(kitFiles("export const x = 1;\n")), { platforms: AMD64 });
  const after = await kitImageRefs(await mkTree(kitFiles("export const x = 2;\n")), { platforms: AMD64 });
  assert.notEqual(after.harness, before.harness, "the harness ref moves with its sources");
  assert.equal(after.operator, before.operator, "…and only its own — the operator is untouched");
  assert.equal(after.orchestrator, before.orchestrator, "…and the Orchestrator is untouched");

  const image = await mkTree({ Dockerfile: "FROM node:24-slim\nRUN apt-get install -y cargo\n" }, "jr2-image-");
  assert.equal(
    await imageContextDigest(image),
    await imageContextDigest(image),
    "the same directory is the same address, and the harness ref is not even a parameter to ask about",
  );

  const edited = await mkTree({ Dockerfile: "FROM node:24-slim\nRUN apt-get install -y rustc\n" }, "jr2-image-");
  assert.notEqual(await imageContextDigest(edited), await imageContextDigest(image), "a Dockerfile edit moves it");
});

// --- the platform set (ADR-0045) ---------------------------------------------------------------

test("the tag names the platform set, sorted, in the address itself", () => {
  // In the TAG, not the salt: the triggering failure — an amd64 image delivered to an arm64 cluster
  // — was invisible precisely because the tag did not say. Sorted, so one set has one spelling.
  assert.equal(platformSuffix(["linux/arm64"]), "-arm64");
  assert.equal(platformSuffix(["linux/arm64", "linux/amd64"]), "-amd64-arm64");
  assert.equal(platformSuffix(["linux/amd64", "linux/arm64"]), platformSuffix(["linux/arm64", "linux/amd64"]));
  // The supported set is what the kit RELEASES for — `scripts/kit-push.sh` builds the same list, and
  // kit-push.test.ts fails the gate if the two drift.
  assert.deepEqual([...SUPPORTED_PLATFORMS], ["linux/amd64", "linux/arm64"]);
});

test("the cluster's nodes choose the platform set; an unpublished arch is reported and skipped", () => {
  // A singleton is not an assumption — it is the cluster stating what it can run.
  assert.deepEqual(choosePlatforms({ nodeArches: ["arm64", "arm64", "arm64"] }), {
    platforms: ["linux/arm64"],
    skipped: [],
    source: "nodes",
  });
  // Mixed: build for both rather than guess which node the pod lands on.
  assert.deepEqual(choosePlatforms({ nodeArches: ["arm64", "amd64"] }), {
    platforms: ["linux/amd64", "linux/arm64"],
    skipped: [],
    source: "nodes",
  });
  // An arch the kit publishes no Kit image for is dead weight: nothing could sit beside the instance
  // image in that pod, so it is reported and never built for.
  assert.deepEqual(choosePlatforms({ nodeArches: ["amd64", "s390x"] }), {
    platforms: ["linux/amd64"],
    skipped: ["s390x"],
    source: "nodes",
  });
});

test("no supported platform at all is a loud error naming what was found and the way out", () => {
  // The empty intersection, and the read that found no node at all (an autoscaled-to-zero pool):
  // both are the same fact — nothing to build for — and both point at the one key that overrides it.
  assert.throws(() => choosePlatforms({ nodeArches: ["s390x", "ppc64le"] }), /ppc64le, s390x[\s\S]*`platforms`/);
  assert.throws(() => choosePlatforms({ nodeArches: [] }), /no architecture at all[\s\S]*`platforms`/);
});

test("`platforms` is absolute — derivation is skipped, and an unpublished entry is the same error", () => {
  // The escape hatch for what derivation cannot see: a pool with no nodes yet, or a polluted set
  // whose second arch would cost a needless qemu cross-build.
  assert.deepEqual(choosePlatforms({ nodeArches: ["amd64", "arm64"], configured: ["linux/arm64"] }), {
    platforms: ["linux/arm64"],
    skipped: [],
    source: "config",
  });
  // NOT additive or subtractive, and never quietly trimmed: a key the user typed is a claim, so an
  // unsupported entry fails by name rather than building something other than what was asked for.
  assert.throws(
    () => choosePlatforms({ nodeArches: ["amd64"], configured: ["linux/amd64", "linux/s390x"] }),
    /`platforms` names linux\/s390x/,
  );
  assert.throws(() => choosePlatforms({ nodeArches: ["amd64"], configured: [] }), /an empty list/);
});

test("a foreign platform with no emulation fails BEFORE any build, naming the fix", async () => {
  // Without qemu binfmt, a foreign `RUN` dies minutes in with `exec format error` — the very
  // symptom this ADR exists to delete. So the question is asked first, and the answer is a command.
  const amd64Only: BuildPort = { ...nullPort(), buildablePlatforms: async () => ["linux/amd64", "linux/386"] };
  await assert.rejects(
    () => assertEmulation(amd64Only, ["linux/arm64"]),
    /cannot build for linux\/arm64[\s\S]*tonistiigi\/binfmt --install arm64/,
  );
  await assert.doesNotReject(() => assertEmulation(amd64Only, ["linux/amd64"]));

  // A port that cannot answer has no opinion: this check may only ever turn a late cryptic failure
  // into an early named one, never invent a failure of its own.
  const noDocker: BuildPort = {
    ...nullPort(),
    buildablePlatforms: async () => {
      throw new Error("Cannot connect to the Docker daemon");
    },
  };
  await assert.doesNotReject(() => assertEmulation(noDocker, ["linux/arm64"]));
});

test("imageUser follows the artifact: a manifest list answers per platform, and must answer once", () => {
  // A multi-platform build never lands in the daemon (buildx pushes it), so the seat is read off the
  // registry with `buildx imagetools inspect`, whose `{{json .Image}}` is keyed by platform.
  const list = JSON.stringify({
    "linux/amd64": { config: { User: "app" } },
    "linux/arm64": { config: { User: "app" } },
  });
  assert.equal(manifestListUser("reg/x:1-amd64-arm64", list), "app");
  // A single-platform index answers with the bare config; no USER is the empty string, which is
  // DATA (ADR-0037's uid-1000 fallback turns on it) rather than a missing value.
  assert.equal(manifestListUser("reg/x:1-amd64", JSON.stringify({ config: {} })), "");
  // One image, one seat: the map a provision reads carries a single `sandboxUser` per image, so a
  // per-platform disagreement is a fact the record cannot hold — it says so instead of picking one.
  const split = JSON.stringify({
    "linux/amd64": { config: { User: "app" } },
    "linux/arm64": { config: { User: "root" } },
  });
  assert.throws(() => manifestListUser("reg/x:1-amd64-arm64", split), /different USER per platform/);
});

// --- ownership + the sweep (ADR-0039) ----------------------------------------------------------

test("a Sandbox Image is ONE build to its content tag: no intermediate name, no generated Dockerfile", async () => {
  // The wrap needed a mutable tag between the user's build and its own, which serialized concurrent
  // converges of one checkout (one converge's untag failed the other's `FROM`) — a problem space
  // that existed only because the wrap did. With the runtime arriving at pod time there is exactly
  // one build, its context is the user's own directory, and nothing jr2 generated is fed to docker.
  const requests: BuildRequest[] = [];
  const removed: string[] = [];
  const port: BuildPort = {
    ...nullPort(),
    build: async (req) => void requests.push(req),
    removeHostImage: async (ref) => void removed.push(ref),
  };

  const tag = sandboxImageTag("inst", "default", "99aa", { platforms: AMD64 });
  await buildSandboxImage(port, { dir: "/tmp/images/default", tag, instance: "inst", platforms: AMD64 });

  assert.equal(requests.length, 1, `one docker build (got: ${requests.map((r) => r.tag).join(", ")})`);
  assert.equal(requests[0]!.dockerfile, undefined, "…found where docker looks by default, in its own context");
  // Stamped on the command line — ownership is read off the image, never parsed out of its name
  // (ADR-0039), and the user's Dockerfile keeps zero jr2 knowledge.
  assert.deepEqual(requests[0], {
    tag: "jr2-sandbox-inst-default:99aa-amd64",
    platforms: AMD64,
    context: "/tmp/images/default",
    labels: { "jr2.dev/kind": "sandbox", "jr2.dev/instance": "inst" },
  });
  assert.deepEqual(removed, [], "nothing to untag: there is no intermediate to leave behind");
});

test("the sweep matches containerd's names, and a registry copy is a different ref", () => {
  // ONE normalization, on both sides: `kind load` imports into containerd, which rewrites a local
  // tag to `docker.io/library/<name>:<tag>`, while every root — the `jr2-images` map, a Sandbox's
  // spec.image, a pod's container image — spells it the short way. Stripping exactly that namespace
  // and nothing else is also what keeps the two COPIES apart: a keep set naming the local ref must
  // not protect the registry's copy of the same content, which under ADR-0039 is cache like any
  // other and sweeps when nothing names it.
  const images = [
    image({ id: "sha256:aaa", tags: ["docker.io/library/jr2-instance-myinst:aa11"], bytes: 412_000_000 }),
    image({ id: "sha256:bbb", tags: ["reg.example.com/jr2-instance-myinst:aa11"], bytes: 412_000_000 }),
    image({ id: "sha256:ccc", tags: ["docker.io/library/jr2-harness:0f1e"], bytes: 238_000_000 }),
  ];
  const keep = ["jr2-instance-myinst:aa11", "jr2-harness:0f1e"];

  assert.deepEqual(nodeSweepPlan(images, keep), {
    remove: [{ id: "sha256:bbb", tags: ["reg.example.com/jr2-instance-myinst:aa11"], bytes: 412_000_000 }],
    kept: [],
  });

  // …and the registry's copy IS kept once a root names it by its own, host-qualified ref.
  assert.deepEqual(nodeSweepPlan(images, [...keep, "reg.example.com/jr2-instance-myinst:aa11"]).remove, []);
});

test("a node image id is removed whole, once — and a mixed id is kept whole and said", () => {
  // `crictl rmi <tag>` resolves the tag to its image id and removes the WHOLE image, every tag with
  // it (CRI has no untag verb). So removal is a per-ID decision: an id goes only when every tag on
  // it is unreachable. Not paranoia — two instances whose `images/x` trees and harness ref are
  // byte-identical hash to the same content under different tags, and the other one is running.
  const shared = [
    image({
      id: "sha256:ddd",
      tags: ["docker.io/library/jr2-sandbox-myinst-default:99aa", "docker.io/library/jr2-sandbox-other-default:99aa"],
      bytes: 500,
    }),
  ];
  assert.deepEqual(nodeSweepPlan(shared, ["jr2-sandbox-other-default:99aa"]), {
    remove: [],
    kept: ["docker.io/library/jr2-sandbox-myinst-default:99aa"],
  });

  // The failure observed live: three unreachable tags on one id (hash-moving edits that produced
  // byte-identical images). One id, one removal, all three tags reported — a second `rmi` for a
  // sibling tag is what died `no such image` and aborted the old loop.
  const triple = [
    image({
      id: "sha256:eee",
      tags: [
        "docker.io/library/jr2-sandbox-myinst-default:c0cc",
        "docker.io/library/jr2-sandbox-myinst-default:b1aa",
        "docker.io/library/jr2-instance-myinst:77ff",
      ],
      bytes: 900,
    }),
  ];
  assert.deepEqual(nodeSweepPlan(triple, ["jr2-instance-myinst:88ee"]), {
    remove: [{ id: "sha256:eee", tags: triple[0]!.tags, bytes: 900 }],
    kept: [],
  });
});

test("an unlabeled image is invisible — not removed, not kept, not reported", () => {
  // Images built before ADR-0039 carry no stamp, and neither does anything jr2 never built. Sweeping
  // them means guessing by name again, which is the whole primitive being deleted — so they are not
  // "kept" either: the sweep has nothing to say about an image that is not its business.
  const images = [
    image({ id: "sha256:aaa", tags: ["docker.io/library/jr2-instance-old:beef"], bytes: 100, labeled: false }),
    image({ id: "sha256:bbb", tags: ["docker.io/library/postgres:16"], bytes: 200, labeled: false }),
    image({ id: "sha256:ccc", tags: ["docker.io/library/jr2-instance-new:c0de"], bytes: 300 }),
  ];
  assert.deepEqual(nodeSweepPlan(images, []), {
    remove: [{ id: "sha256:ccc", tags: ["docker.io/library/jr2-instance-new:c0de"], bytes: 300 }],
    kept: [],
  });
  // The ref removed is the store's OWN spelling — normalization decides reachability, never what
  // is handed back to `docker rmi`, which knows only the tags it holds.
  assert.deepEqual(hostSweepPlan(images, []).remove, [
    { ref: "docker.io/library/jr2-instance-new:c0de", id: "sha256:ccc", bytes: 300 },
  ]);
});

test("reachability beats any naming: a kit ref goes when nothing names it, a stranger stays when something does", () => {
  // "Kit images are never pruned" was a rule by fiat; it dissolves into reachability. A kit ref is
  // kept because some instance's map or pod names it — and when the last instance leaves the
  // cluster, it collects like everything else. The converse matters just as much: a ref no name
  // grammar would recognize is untouchable while a live root names it.
  const images = [
    image({ id: "sha256:kit", tags: ["docker.io/library/jr2-harness:0f1e"], bytes: 238_000_000 }),
    image({ id: "sha256:odd", tags: ["docker.io/library/whatever-i-named-it:v3"], bytes: 10 }),
  ];
  assert.deepEqual(nodeSweepPlan(images, ["whatever-i-named-it:v3"]), {
    remove: [{ id: "sha256:kit", tags: ["docker.io/library/jr2-harness:0f1e"], bytes: 238_000_000 }],
    kept: [],
  });
});

test("the host sweeps per TAG, and credits an id's bytes exactly once — on the tag that frees them", () => {
  // `docker rmi <tag>` untags: the id lives on under its other tags, and the disk comes back only
  // with the last one. So the host plan is per ref (no mixed-id case at all), while the byte
  // accounting is per id — summing per tag would report an image twice for having two names.
  const twoTags = image({ id: "sha256:aaa", tags: ["jr2-instance-x:aa", "jr2-instance-x:bb"], bytes: 1_000 });

  // One tag reachable: the other still goes, but nothing is reclaimed by dropping a name.
  const partial = hostSweepPlan([twoTags], ["jr2-instance-x:aa"]);
  assert.deepEqual(partial, { remove: [{ ref: "jr2-instance-x:bb", id: "sha256:aaa", bytes: 0 }], bytes: 0 });

  // Both unreachable: two removals, one credit.
  const whole = hostSweepPlan([twoTags], []);
  assert.deepEqual(
    whole.remove.map((r) => r.ref),
    ["jr2-instance-x:aa", "jr2-instance-x:bb"],
  );
  assert.equal(whole.bytes, 1_000, "the id's size is credited once, not once per tag");
});

test("a labeled image with no tags left is garbage by construction, and goes by id", () => {
  // Rebuilding a moved tag leaves its predecessor `<none>:<none>` on the host, and `kind load`
  // leaves the same tagless id on a node. No keep set can ever name one — and a ref-only sweep
  // leaks exactly them, which after a Dockerfile-iteration session is most of the disk.
  const orphan = image({ id: "sha256:dead", tags: [], bytes: 2_000 });
  assert.deepEqual(hostSweepPlan([orphan], ["jr2-instance-x:aa"]), {
    remove: [{ ref: "sha256:dead", id: "sha256:dead", bytes: 2_000 }],
    bytes: 2_000,
  });
  assert.deepEqual(nodeSweepPlan([orphan], ["jr2-instance-x:aa"]).remove, [
    { id: "sha256:dead", tags: [], bytes: 2_000 },
  ]);
});

test("a failed removal is reported and the loop goes on; already-gone is success", () => {
  // Neither `docker rmi` nor `crictl rmi` is idempotent — both exit 1 on a missing image — so
  // delete-if-present has to be read out of the error, and one image's failure must never abandon
  // everything queued behind it (ADR-0039).
  const images = [
    image({ id: "sha256:aaa", tags: ["jr2-a:1"], bytes: 10 }),
    image({ id: "sha256:bbb", tags: ["jr2-b:1"], bytes: 20 }),
    image({ id: "sha256:ccc", tags: ["jr2-c:1"], bytes: 40 }),
  ];
  const port: BuildPort = {
    ...nullPort(),
    hostImages: async () => images,
    removeHostImage: async (ref) => {
      if (ref === "jr2-a:1") throw new Error("Error response from daemon: No such image: jr2-a:1");
      if (ref === "jr2-b:1") throw new Error("Error response from daemon: conflict: image is in use\nby a container");
    },
  };

  return sweepHost(port, { keep: [] }).then((result) => {
    assert.deepEqual(result.removed, ["jr2-a:1", "jr2-c:1"], "absent IS the goal state, however it got there");
    assert.deepEqual(result.failed, ["jr2-b:1 (Error response from daemon: conflict: image is in use)"]);
    assert.equal(result.bytes, 40, "an image something else already took gave US no bytes back");
  });
});

test("a failed removal names docker's own reason, not the command line that failed", async () => {
  // `execFile` puts `Command failed: docker rmi <ref>` on the first line of its message, and
  // docker's reason on the lines after it and in `stderr`. A report of the first line alone said
  // what was run and never why, so a user could not find the container that holds the image.
  const said =
    'Error response from daemon: conflict: unable to remove repository reference "jr2-b:1" (must force) - ' +
    "container 4ee7baf551a3 is using its referenced image c72efeac2d5a";
  const port: BuildPort = {
    ...nullPort(),
    hostImages: async () => [image({ id: "sha256:bbb", tags: ["jr2-b:1"], bytes: 20 })],
    removeHostImage: async (ref) => {
      throw Object.assign(new Error(`Command failed: docker rmi ${ref}\n${said}\n`), { code: 1, stderr: `${said}\n` });
    },
  };
  assert.deepEqual((await sweepHost(port, { keep: [] })).failed, [`jr2-b:1 (${said})`]);
  // With no stderr, the first line after the command line.
  assert.equal(failureReason(new Error(`Command failed: docker rmi x\n${said}`)), said);
  assert.equal(failureReason(new Error("Cannot connect to the Docker daemon")), "Cannot connect to the Docker daemon");
});

/**
 * A node store that really removes — the listing shrinks. A fake whose `removeNodeImage` only
 * returned is how the node half came to reclaim nothing while reporting gigabytes: on a kind node
 * `crictl rmi <id>` exits 0 having dropped only the names CRI knows, leaving the image alive under
 * the `import-<date>@<digest>` ref `kind load` also created. Nothing socket-free can see that, but
 * a store that can DISAGREE with its own exit code can — see `keeps` below.
 */
function nodeStore(
  perNode: Record<string, ObservedImage[]>,
  opts: { keeps?: string[] } = {},
): BuildPort & { calls: string[] } {
  const store = new Map(Object.entries(perNode).map(([node, images]) => [node, [...images]]));
  const port = {
    ...nullPort(),
    calls: [] as string[],
    nodeImages: async () => [...store].map(([node, images]) => ({ node, images })),
    removeNodeImage: async (_cluster: string, node: string, id: string) => {
      port.calls.push(`${node} ${id}`);
      // Exits 0 either way; `keeps` is the store that shrugged and kept the image anyway.
      if (opts.keeps?.includes(id)) return;
      store.set(
        node,
        (store.get(node) ?? []).filter((i) => i.id !== id),
      );
    },
  };
  return port;
}

test("the node sweep reaches every node, one rmi per id, and sums what it took", async () => {
  const nodes = () => ({
    "jr2-control-plane": [
      image({ id: "sha256:aaa", tags: ["docker.io/library/jr2-instance-x:aa"], bytes: 1_000 }),
      image({ id: "sha256:bbb", tags: ["docker.io/library/jr2-harness:0f1e"], bytes: 2_000 }),
    ],
    "jr2-worker": [image({ id: "sha256:aaa", tags: ["docker.io/library/jr2-instance-x:aa"], bytes: 1_000 })],
  });
  const port = nodeStore(nodes());

  const result = await sweepNodes(port, { cluster: "jr2", keep: ["jr2-harness:0f1e"] });
  assert.deepEqual(port.calls, ["jr2-control-plane sha256:aaa", "jr2-worker sha256:aaa"], "each node holds its copy");
  assert.deepEqual(result.removed, ["docker.io/library/jr2-instance-x:aa", "docker.io/library/jr2-instance-x:aa"]);
  assert.equal(result.bytes, 2_000, "two nodes, two copies, two lots of disk");
  assert.deepEqual(result.failed, []);

  // A dry run answers the same plan and touches nothing (`jr2 gc --dry-run`, ADR-0039).
  const untouched = nodeStore(nodes());
  const dry = await sweepNodes(untouched, { cluster: "jr2", keep: ["jr2-harness:0f1e"], dryRun: true });
  assert.deepEqual(untouched.calls, []);
  assert.deepEqual(dry.removed, result.removed);
});

test("a node removal is confirmed by re-listing — an exit code is not a reclaimed byte", async () => {
  // The failure this exists for: `crictl rmi <id>` exits 0 on a kind node having dropped only the
  // names CRI knows, while the image lives on under the `import-<date>@<digest>` ref `kind load`
  // also wrote — so the store says success, the disk says nothing was freed, and the next `jr2 gc`
  // re-plans the very same id. Trusting the exit code makes the one number ADR-0039 prints a lie.
  const port = nodeStore(
    {
      "jr2-control-plane": [
        image({ id: "sha256:stays", tags: ["docker.io/library/jr2-instance-x:aa"], bytes: 400_000_000 }),
        image({ id: "sha256:goes", tags: ["docker.io/library/jr2-instance-x:bb"], bytes: 1_000 }),
      ],
    },
    { keeps: ["sha256:stays"] },
  );

  const result = await sweepNodes(port, { cluster: "jr2", keep: [] });
  assert.deepEqual(result.removed, ["docker.io/library/jr2-instance-x:bb"], "only what the node no longer holds");
  assert.equal(result.bytes, 1_000, "the 400 MB the store kept are not the user's to celebrate");
  assert.deepEqual(result.failed, ["docker.io/library/jr2-instance-x:aa (the node still holds it after the removal)"]);
});

test("a re-list that cannot answer leaves the removals unverified, and unverified is not reclaimed", async () => {
  let listings = 0;
  const port: BuildPort = {
    ...nullPort(),
    nodeImages: async () => {
      if (++listings > 1) throw new Error("Cannot connect to the Docker daemon\nis it running?");
      return [{ node: "jr2-control-plane", images: [image({ id: "sha256:a", tags: ["jr2-x:1"], bytes: 10 })] }];
    },
  };
  const result = await sweepNodes(port, { cluster: "jr2", keep: [] });
  assert.deepEqual(result.removed, []);
  assert.equal(result.bytes, 0);
  assert.deepEqual(result.failed, ["jr2-x:1 (could not verify the removal: Cannot connect to the Docker daemon)"]);
});

test("one image swept on both stores is one image, however each store spells it", async () => {
  // The host says `jr2-harness:33a4`, containerd says `docker.io/library/jr2-harness:33a4`. Merging
  // raw strings reports one image twice; the bytes stay summed, because the two copies are two
  // lots of the user's disk (the same rule as two nodes holding one ref).
  const merged = mergeSweeps(
    { removed: ["jr2-harness:33a4"], kept: [], failed: [], bytes: 217_000_000 },
    { removed: ["docker.io/library/jr2-harness:33a4"], kept: [], failed: [], bytes: 224_000_000 },
  );
  assert.deepEqual(merged.removed, ["jr2-harness:33a4"], "one image, once, in the spelling a root would use");
  assert.equal(merged.bytes, 441_000_000);
});

test("a node whose images will not say who built them stops the sweep instead of narrating success", async () => {
  // A broken label read makes every image read as unlabeled, and unlabeled is invisible — so the
  // whole node sweep becomes a no-op that prints "swept nothing". One id nobody answers for is
  // still fine: that one is gone or racing, and the rest of the node is swept normally.
  const ok = await crictlLabels("jr2-control-plane", ["sha256:a", "sha256:b"], async (batch) => {
    if (batch.length > 1) throw new Error("crictl: no such image sha256:b");
    if (batch[0] === "sha256:b") throw new Error("crictl: no such image sha256:b");
    return JSON.stringify({
      status: { id: "sha256:a" },
      info: { imageSpec: { config: { Labels: kitImageLabels() } } },
    });
  });
  assert.deepEqual([...ok.keys()], ["sha256:a"]);

  await assert.rejects(
    () =>
      crictlLabels("jr2-control-plane", ["sha256:a"], async () => {
        throw new Error('OCI runtime exec failed: exec: "crictl": executable file not found in $PATH');
      }),
    /no image on node "jr2-control-plane" would say who built it.*crictl.*not found/s,
  );
});

test("bytes are the narration, because disk is the quantity the user feels", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(940), "940 B");
  assert.equal(formatBytes(4_445_841), "4.4 MB");
  assert.equal(formatBytes(2_100_000_000), "2.1 GB");
});

// --- the bundle's install (ADR-0043) -----------------------------------------------------------

/** The exec seam, recording. No package manager is ever spawned here: the claims are which argv a
 * lockfile selects and where it runs, and both are decidable from the Instance's own bytes. */
function recordingRun(): { calls: Array<{ command: string; args: string[]; cwd: string }>; run: RunCommand } {
  const calls: Array<{ command: string; args: string[]; cwd: string }> = [];
  return { calls, run: async (command, args, cwd) => void calls.push({ command, args, cwd }) };
}

/** {@link recordingRun} that also writes `outDir`, the way a matching `pnpm deploy` does. */
function deployingRun(): { calls: Array<{ command: string; args: string[]; cwd: string }>; run: RunCommand } {
  const { calls, run } = recordingRun();
  return {
    calls,
    run: async (command, args, cwd) => {
      await run(command, args, cwd);
      await mkdir(args.at(-1)!, { recursive: true });
    },
  };
}

/** A scratch `outDir` that does NOT exist yet — the shape the Assembly's staging hands the port. */
async function bundleOut(): Promise<string> {
  return join(await mkdtemp(join(tmpdir(), "jr2-bundle-")), "bundle");
}

test("each lockfile selects the package manager that speaks it, frozen and production-only", async () => {
  // ADR-0043's dispatch, whole. Lockfiles are proprietary formats, so "supporting a PM" is nothing
  // but invoking the binary that wrote the lockfile — the binary whose presence the lockfile itself
  // guarantees. pnpm carries `node-linker=hoisted` so the bundle is flat real files whatever wrote
  // it; bun's two spellings are one row, since `bun.lockb` is the format `bun.lock` replaced.
  const table: Array<[string, string[]]> = [
    ["package-lock.json", ["npm", "ci", "--omit=dev"]],
    ["pnpm-lock.yaml", ["pnpm", "install", "--prod", "--frozen-lockfile", "--config.node-linker=hoisted"]],
    ["bun.lock", ["bun", "install", "--production", "--frozen-lockfile"]],
    ["bun.lockb", ["bun", "install", "--production", "--frozen-lockfile"]],
  ];
  for (const [lockfile, argv] of table) {
    const instance = await mkTree({ "package.json": `{"name":"inst"}`, [lockfile]: "lock\n" }, "jr2-instance-");
    const out = await bundleOut();
    const { calls, run } = recordingRun();
    await bundleInstance(instance, out, run);
    assert.deepEqual(
      calls,
      [{ command: argv[0]!, args: argv.slice(1), cwd: out }],
      `${lockfile} installs with ${argv[0]}, in the staged bundle`,
    );
  }
});

test("a standalone instance is staged from its committed bytes, never from its node_modules", async () => {
  // The lockfile — not the user's `node_modules/` — is the input, and that is forced (ADR-0043):
  // the GitOps/CI path runs from a clean checkout where no `node_modules` exists, and a copied tree
  // bakes in accidents rather than declarations. ADR-0019's derivability rule, applied to deps.
  // `.jr2/` is CLI-local state and `.git/` is history: neither is image content.
  //
  // `.env*` and `.npmrc` are the sharper case, and the reason this asserts the WHOLE listing: they
  // are where a user is told to keep credentials (`jr2 init` gitignores `.env` in those words), and
  // `jr2 up` reads `.env` host-side into the Secrets it writes for the pods that spend each value
  // (never the Orchestrator's, ADR-0068). Copied, an API key would sit in
  // an image layer and in the content address naming it — so rotating the key alone would re-tag
  // the image and roll the Orchestrator.
  const instance = await mkTree(
    {
      "package.json": `{"name":"inst"}`,
      "package-lock.json": "lock\n",
      "workflows/feature.ts": "export const machine = 1;\n",
      "node_modules/left-pad/index.js": "module.exports = 1;\n",
      ".jr2/state.json": `{"token":"…"}`,
      ".git/HEAD": "ref: refs/heads/main\n",
      ".env": "ANTHROPIC_API_KEY=sk-secret\n",
      ".env.local": "JR2_GIT_TOKEN=ghp-secret\n",
      ".npmrc": `//registry.npmjs.org/:_authToken=npm-secret\n`,
    },
    "jr2-instance-",
  );
  const out = await bundleOut();
  await bundleInstance(instance, out, recordingRun().run);

  assert.deepEqual((await readdir(out)).sort(), ["package-lock.json", "package.json", "workflows"]);
  assert.equal(await readFile(join(out, "workflows", "feature.ts"), "utf8"), "export const machine = 1;\n");
});

test("a relative symlink in a standalone instance stays relative in the bundle", async () => {
  // Without `verbatimSymlinks`, `cp` writes an absolute link back to the source folder, and the
  // seal refuses it as a link out of the Assembly (ADR-0069).
  const instance = await mkTree(
    { "package.json": `{"name":"inst"}`, "package-lock.json": "lock\n", "shared/a.ts": "export {};\n" },
    "jr2-instance-",
  );
  await mkdir(join(instance, "workflows"), { recursive: true });
  await symlink("../shared", join(instance, "workflows", "lib"));
  const out = await bundleOut();
  await bundleInstance(instance, out, recordingRun().run);
  assert.equal(await readlink(join(out, "workflows", "lib")), "../shared");
});

test("the instance's own shape decides the bundle, not the CLI's provenance", async () => {
  // Keyed on the INSTANCE's own lockfile, then on a `pnpm-workspace.yaml` above it — never on
  // `detectKitCheckout()`: a checkout CLI can legitimately drive a standalone instance (a
  // developer's /tmp folder), and `pnpm deploy` would fail there — its job, materializing workspace
  // symlinks, only exists in a workspace. This test process runs out of the kit checkout, which is
  // what makes the case real rather than hypothetical.
  assert.ok(await detectKitCheckout(), "the CLI under test IS a kit checkout");
  const standalone = await mkTree({ "package.json": `{"name":"inst"}`, "pnpm-lock.yaml": "lock\n" }, "jr2-instance-");
  const { calls, run } = recordingRun();
  await bundleInstance(standalone, await bundleOut(), run);
  assert.equal(calls[0]?.args[0], "install", "the standalone instance still installs from its lockfile");

  // The mirror case: a workspace member takes `pnpm deploy --legacy` unchanged, and needs no
  // lockfile of its own — the workspace root holds it (templates/*, in this checkout).
  const root = await mkTree(
    {
      "pnpm-workspace.yaml": "packages:\n  - templates/*\n",
      "pnpm-lock.yaml": "lock\n",
      "templates/default/package.json": `{"name":"default"}`,
      "examples/nested/package.json": `{"name":"intro"}`,
      "examples/nested/package-lock.json": "lock\n",
    },
    "jr2-workspace-",
  );
  const member = join(root, "templates", "default");
  const out = await bundleOut();
  const member_ = deployingRun();
  await bundleInstance(member, out, member_.run);
  assert.deepEqual(member_.calls, [
    {
      command: "pnpm",
      args: ["--filter", "default", "--prod", "deploy", "--legacy", "--config.node-linker=hoisted", out],
      cwd: member,
    },
  ]);

  // A standalone instance committed INSIDE the workspace — under its `pnpm-workspace.yaml`, and
  // deliberately not one of its packages. Its own lockfile says
  // it is self-contained, and that is asked FIRST: the workspace file above it is a fact about an
  // ancestor. Keyed the other way round, it went to `pnpm deploy`, which pnpm answers for a
  // non-member with "No projects matched the filters" and exit 0 — no bundle, and an ENOENT from
  // the seal was the first anyone heard of it.
  const nested = join(root, "examples", "nested");
  const nestedOut = await bundleOut();
  const nested_ = recordingRun();
  await bundleInstance(nested, nestedOut, nested_.run);
  assert.deepEqual(nested_.calls, [{ command: "npm", args: ["ci", "--omit=dev"], cwd: nestedOut }]);
  assert.deepEqual((await readdir(nestedOut)).sort(), ["package-lock.json", "package.json"]);
});

test("a workspace non-member with no lockfile is a named refusal, not pnpm's silent exit 0", async () => {
  // pnpm exits 0 for a `--filter` that names no member — "No projects matched the filters" — having
  // deployed nothing. The deploy branch checks the bundle exists and names BOTH ways out, because
  // the instance has exactly two: join the workspace, or carry a lockfile and be standalone.
  const root = await mkTree(
    { "pnpm-workspace.yaml": "packages:\n  - templates/*\n", "examples/nested/package.json": `{"name":"intro"}` },
    "jr2-workspace-",
  );
  const nested = join(root, "examples", "nested");
  const out = await bundleOut();
  const { calls, run } = recordingRun();
  await assert.rejects(
    bundleInstance(nested, out, run),
    (err: Error) =>
      err.message.includes(`pnpm deploy wrote no bundle for ${nested}`) &&
      err.message.includes(`workspace at ${root}`) &&
      /add it to the workspace's `packages:`, or install and commit a lockfile/.test(err.message),
  );
  assert.equal(calls[0]?.args[3], "deploy", "the deploy ran — the refusal is about what it left behind");
});

test("no lockfile, two package managers, and yarn are each a named refusal", async () => {
  // The lockfile is part of the instance contract (ADR-0043), so every miss says what to do. Two
  // managers means two dependency graphs, and a precedence rule would silently deploy the one the
  // user stopped maintaining. Yarn is deliberately out for v1: one filename hides two incompatible
  // generations, and berry defaults to PnP — no `node_modules` at all, which the image's resolution
  // model cannot host.
  const none = await mkTree({ "package.json": `{"name":"inst"}` }, "jr2-instance-");
  await assert.rejects(
    lockfileInstall(none),
    /no lockfile.*npm \(package-lock\.json\), pnpm \(pnpm-lock\.yaml\), bun \(bun\.lock or bun\.lockb\)/s,
  );

  const two = await mkTree(
    { "package.json": `{"name":"inst"}`, "package-lock.json": "lock\n", "pnpm-lock.yaml": "lock\n" },
    "jr2-instance-",
  );
  await assert.rejects(
    lockfileInstall(two),
    /more than one package manager \(npm: package-lock\.json; pnpm: pnpm-lock\.yaml\)/,
  );

  const yarn = await mkTree({ "package.json": `{"name":"inst"}`, "yarn.lock": "lock\n" }, "jr2-instance-");
  await assert.rejects(lockfileInstall(yarn), /yarn is not supported — use npm, pnpm, or bun/);

  // Both bun spellings is a migration, not an ambiguity: one manager, one command.
  const bun = await mkTree(
    { "package.json": `{"name":"inst"}`, "bun.lock": "lock\n", "bun.lockb": "bin\n" },
    "jr2-instance-",
  );
  assert.deepEqual(await lockfileInstall(bun), {
    command: "bun",
    args: ["install", "--production", "--frozen-lockfile"],
  });

  // And the refusal comes BEFORE the copy: an instance with no lockfile fails on the cheap half.
  const out = await bundleOut();
  await assert.rejects(bundleInstance(none, out, recordingRun().run));
  await assert.rejects(stat(out), "nothing was staged");
});

test("a missing host image is recognized in each verb's own words, and nothing else is (ADR-0039)", () => {
  const ref = "jr2-sandbox-x-default:0123456789ab-amd64";
  for (const said of [
    `Error: No such image: ${ref}`, // docker image inspect
    `Error response from daemon: No such image: ${ref}`,
    `Unable to find image '${ref}' locally\nError response from daemon: pull access denied`, // docker create
    `ERROR: image: "${ref}" not present locally`, // kind load docker-image
    `An image does not exist locally with the tag: ${ref}`, // docker push
  ]) {
    assert.ok(isMissingHostImage(new Error(`Command failed\n${said}`)), said);
  }
  for (const said of [
    "Cannot connect to the Docker daemon at unix:///var/run/docker.sock",
    'ERROR: no nodes found for cluster "jr2"',
    "denied: requested access to the resource is denied",
  ]) {
    assert.ok(!isMissingHostImage(new Error(said)), said);
  }
});

test("imageHome: the image's HOME when its ENV sets one, else the USER's passwd entry, by name or by uid", () => {
  const passwd = "root:x:0:0:root:/root:/bin/sh\nnode:x:1000:1000::/home/node:/bin/bash\nweb:x:33:33::www:/bin/sh\n";
  assert.equal(imageHome("node", [], passwd), "/home/node");
  assert.equal(imageHome("1000", ["PATH=/bin"], passwd), "/home/node");
  assert.equal(imageHome("1000:2000", [], passwd), "/home/node");
  assert.equal(imageHome("node", ["HOME=/srv/app/"], passwd), "/srv/app");
  assert.equal(imageHome("4242", [], passwd), undefined, "a uid with no entry has no home");
  assert.equal(imageHome("web", [], passwd), undefined, "a home that is no absolute path");
  assert.equal(imageHome("node", [], ""), undefined);
});

test("userContextPath: a home with an empty, . or .. part gives none, so the record is one the Orchestrator reads (ADR-0062)", async () => {
  const passwd = "node:x:1000:1000::/home/node:/bin/bash\n";
  assert.deepEqual(userContextPath("node", [], passwd), { dir: "/home/node/.pi/agent" });
  assert.deepEqual(userContextPath("node", ["HOME=/srv/app/"], passwd), { dir: "/srv/app/.pi/agent" });
  assert.deepEqual(userContextPath("node", ["HOME=/"], passwd), { dir: "/.pi/agent" });
  for (const home of ["/home//u", "/home/./u", "/home/u/..", "/home/x/../u", "//home/u"]) {
    const fact = userContextPath("node", [`HOME=${home}`], passwd);
    assert.ok("none" in fact, home);
    assert.match(fact.none, /empty, \. or \.\. part/, home);
  }
  assert.deepEqual(userContextPath("", [], passwd), { none: "no USER, so the home is jr2's emptyDir" });
  // Each folder that the CLI records, the Orchestrator reads: the map that `jr2 up` writes parses.
  const dir = (userContextPath("node", ["HOME=/home/node"], passwd) as { dir: string }).dir;
  const file = join(await mkdtemp(join(tmpdir(), "images-")), "images.json");
  const map = { harness: "h", custodian: "c", sandbox: { s: "s" }, sandboxUserContext: { s: dir } };
  await writeFile(file, JSON.stringify(map));
  const refs = await readImageRefs(file);
  assert.equal(refs.sandboxUserContext?.["s"], dir);
});

test("userContextFolders: a link anywhere on the path, ~/.pi among them, gives none and names it (ADR-0062)", async () => {
  const image = (types: Record<string, "dir" | "link" | "file">) => async (p: string) => types[p];
  const dirs = { "/home": "dir", "/home/node": "dir", "/home/node/.pi": "dir", "/home/node/.pi/agent": "dir" } as const;
  assert.deepEqual(await userContextFolders("/home/node/.pi/agent", image(dirs)), { dir: "/home/node/.pi/agent" });
  assert.deepEqual(await userContextFolders("/home/node/.pi/agent", image({ ...dirs, "/home/node/.pi": "link" })), {
    none: "/home/node/.pi is a link, and the mount needs a real folder",
  });
  assert.deepEqual(await userContextFolders("/home/node/.pi/agent", image({ ...dirs, "/home/node": "link" })), {
    none: "/home/node is a link, and the mount needs a real folder",
  });
  assert.deepEqual(
    await userContextFolders("/home/node/.pi/agent", image({ ...dirs, "/home/node/.pi/agent": "link" })),
    {
      none: "/home/node/.pi/agent is a link, and the mount needs a real folder",
    },
  );
  assert.deepEqual(await userContextFolders("/home/node/.pi/agent", image({ ...dirs, "/home/node/.pi": "file" })), {
    none: "/home/node/.pi is not a folder",
  });
  const { "/home/node/.pi/agent": _agent, ...noAgent } = dirs;
  assert.deepEqual(await userContextFolders("/home/node/.pi/agent", image(noAgent)), {
    none: "the image has no /home/node/.pi/agent",
  });
});

test("foldersTo: each folder from / to the image user's context folder", () => {
  assert.deepEqual(foldersTo("/home/node/.pi/agent"), [
    "/home",
    "/home/node",
    "/home/node/.pi",
    "/home/node/.pi/agent",
  ]);
});

test("firstTarEntry: the type of the first entry of docker cp's tar, past a pax header; nothing before a whole header", () => {
  const header = (name: string, flag: string, size = 0): Buffer => {
    const b = Buffer.alloc(512);
    b.write(name, 0, "latin1");
    b.write(size.toString(8).padStart(11, "0"), 124, "latin1");
    b.write(flag, 156, "latin1");
    return b;
  };
  assert.equal(firstTarEntry(header("agent/", "5")), "dir");
  assert.equal(firstTarEntry(header(".pi", "2")), "link");
  assert.equal(firstTarEntry(header("x", "1")), "link");
  assert.equal(firstTarEntry(header("passwd", "0", 3)), "file");
  const pax = Buffer.concat([header("PaxHeaders/agent", "x", 600), Buffer.alloc(1024), header("agent/", "5")]);
  assert.equal(firstTarEntry(pax), "dir");
  assert.equal(firstTarEntry(pax.subarray(0, 1200)), undefined);
  assert.equal(firstTarEntry(Buffer.alloc(100)), undefined);
});

test("gitConfigWarnings: an image's GIT_CONFIG_COUNT is said, with what an Agent's git then gets (ADR-0080)", () => {
  assert.deepEqual(gitConfigWarnings("default", ["PATH=/usr/bin", "GIT_CONFIG_PARAMETERS='user.name'='x'"]), []);
  const [counted] = gitConfigWarnings("default", ["GIT_CONFIG_COUNT=1"]);
  assert.match(
    counted!,
    /^sandbox image "default" sets GIT_CONFIG_COUNT=1 in its ENV: an Agent's git gets the image's entries 0 to 0 and then jr2's safe\.bareRepository=explicit as entry 1/,
  );
  const [notCount] = gitConfigWarnings("default", ["GIT_CONFIG_COUNT=lots"]);
  assert.match(
    notCount!,
    /GIT_CONFIG_COUNT=lots in its ENV, which is not a count: the Harness replaces it, so an Agent's git gets none of the image's/,
  );
});

test("gitConfigWarnings: an image's GIT_CONFIG_PARAMETERS that names safe.bareRepository is said, because git reads it after jr2's entry (ADR-0080)", () => {
  const [warning] = gitConfigWarnings("default", ["GIT_CONFIG_PARAMETERS='Safe.BareRepository'='all'"]);
  assert.match(
    warning!,
    /^sandbox image "default" sets safe\.bareRepository in GIT_CONFIG_PARAMETERS in its ENV: git reads it after jr2's entry/,
  );
  assert.equal(
    gitConfigWarnings("default", ["GIT_CONFIG_COUNT=1", "GIT_CONFIG_PARAMETERS='safe.bareRepository'='all'"]).length,
    2,
  );
});

test("manifestListEnv: the ENV lines of each platform of a manifest list, each once", () => {
  assert.deepEqual(manifestListEnv(JSON.stringify({ config: { Env: ["A=1"] } })), ["A=1"]);
  assert.deepEqual(
    manifestListEnv(
      JSON.stringify({
        "linux/amd64": { config: { Env: ["A=1", "GIT_CONFIG_COUNT=1"] } },
        "linux/arm64": { config: { Env: ["A=1"] } },
      }),
    ),
    ["A=1", "GIT_CONFIG_COUNT=1"],
  );
  assert.deepEqual(manifestListEnv(JSON.stringify({ config: { Env: null } })), []);
});
