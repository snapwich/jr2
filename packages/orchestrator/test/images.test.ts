// The read side of the image map (ADR-0037/0038/0049): the shape `jr2 up` writes and the publish
// door reads (ADR-0069). Three claims worth pinning here rather than at the port — the NESTING (a user image may
// legitimately be called "harness"), the refusal to fall back onto a published tag when the map is
// missing (ADR-0027/0038's "no eject hatch" made mechanical rather than merely stated), and the
// CONTENT DIGEST that lets the host at `jr2 up` and the Orchestrator name the same context
// without a path table.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { imageContextDigest, isImageContext, readImageRefs, type ImageRefs } from "../src/images.ts";

async function mkMap(body: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "jr2-imgmap-"));
  const path = join(dir, "images.json");
  await writeFile(path, body);
  return path;
}

const refs = (over: Partial<ImageRefs> = {}): ImageRefs => ({
  harness: "jr2-harness:h00",
  custodian: "jr2-proxy:c00",
  sandbox: {},
  ...over,
});

test("the map is nested, so a user image named `harness` cannot collide with the kit's", async () => {
  // `images/harness/Dockerfile` is a perfectly legal name for someone's Sandbox Image, and
  // `images/default` is a name ADR-0037 hands out itself — a flat map would let either shadow a
  // kit ref, which is why user images live under `sandbox`.
  const path = await mkMap(
    JSON.stringify({
      harness: "jr2-harness:h00",
      custodian: "jr2-proxy:c00",
      sandbox: { harness: "jr2-sandbox-inst-harness:u00", default: "jr2-sandbox-inst-default:d00" },
    }),
  );
  const map = await readImageRefs(path);
  assert.equal(map.harness, "jr2-harness:h00", "the kit's stock Harness is untouched");
  assert.equal(map.sandbox["default"], "jr2-sandbox-inst-default:d00", "`default` is the user's leg");
  assert.equal(map.sandbox["harness"], "jr2-sandbox-inst-harness:u00");
});

test("readImageRefs: the Docker daemon's ref is read when the map names one, and absent otherwise (ADR-0085)", async () => {
  const named = await readImageRefs(await mkMap(JSON.stringify({ ...refs(), dockerd: "jr2-dockerd:k00" })));
  assert.equal(named.dockerd, "jr2-dockerd:k00");
  assert.equal("dockerd" in (await readImageRefs(await mkMap(JSON.stringify(refs()))))!, false);
  await assert.rejects(
    async () => readImageRefs(await mkMap(JSON.stringify({ ...refs(), dockerd: "" }))),
    /`dockerd` is not a ref/,
  );
});

test("readImageRefs: an absent map names the path and `jr2 up`, and never falls back to a tag", async () => {
  await assert.rejects(
    () => readImageRefs("/nope/jr2/images.json"),
    (err: Error) => {
      assert.match(err.message, /\/nope\/jr2\/images\.json/);
      assert.match(err.message, /jr2 up/);
      // A `jr2-harness:<kitversion>` fallback would name a tag a kit checkout never built — and
      // would be exactly the escape hatch ADR-0027/0038 refuse.
      assert.doesNotMatch(err.message, /jr2-harness:/);
      return true;
    },
  );
});

test("readImageRefs: unparseable or malformed content is loud, never a partial map", async () => {
  const rejects = async (body: unknown, message: RegExp): Promise<void> => {
    const path = await mkMap(typeof body === "string" ? body : JSON.stringify(body));
    await assert.rejects(() => readImageRefs(path), message);
  };
  await rejects("not json at all", /is not JSON/);
  await rejects(["a"], /expected a JSON object/);
  await rejects({ custodian: "jr2-proxy:c00", sandbox: {} }, /no `harness` ref/);
  // Each Custodian runs `proxy`, so its ref is required.
  await rejects({ harness: "h", sandbox: {} }, /no `custodian` ref/);
  await rejects({ harness: "h", custodian: "jr2-proxy:c00", sandbox: { x: 7 } }, /`sandbox\.x` is not a ref/);
  await rejects({ harness: "h", custodian: "jr2-proxy:c00", sandboxUser: { x: 7 } }, /`sandboxUser\.x` is not a USER/);
});

test("readImageRefs: a map with no Sandbox Images reads as an empty set, not an error", async () => {
  // The scaffolded, workspace-less instance: `jr2 up` builds no Sandbox Image when `repos` is empty.
  const map = await readImageRefs(await mkMap(JSON.stringify({ harness: "h", custodian: "jr2-proxy:c00" })));
  assert.deepEqual(map, { harness: "h", custodian: "jr2-proxy:c00", sandbox: {}, sandboxUser: {} });
});

/** A build context on disk: a directory whose FULL content is the image's address. */
async function mkContext(files: Record<string, string>): Promise<{ dir: string; url: string }> {
  const dir = await mkdtemp(join(tmpdir(), "jr2-ctx-"));
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(join(dir, rel, ".."), { recursive: true });
    await writeFile(join(dir, rel), body);
  }
  return { dir, url: pathToFileURL(dir).href };
}

test("the two origins are told apart by SHAPE alone: a `file:` URL is a context, anything else a ref", () => {
  // Shape, not a lookup, so the CLI and the port give the same answer without sharing state. The
  // `images/<name>` dirname retired with dirname discovery (ADR-0049/0050), so a bare `ubuntu` is
  // now exactly what it looks like — a registry ref.
  assert.equal(isImageContext("file:///srv/instance/workflows/image"), true);
  assert.equal(isImageContext("ghcr.io/acme/tools:1"), false);
  assert.equal(isImageContext("acme/tools"), false);
  assert.equal(isImageContext("ubuntu"), false);
});

test("imageContextDigest: the whole directory, no exclusions — and the SAME digest from another path", async () => {
  // The claim ADR-0049 rides on: the host at `jr2 up` and the Orchestrator hash the same tree
  // at two different absolute paths and must agree, or the digest key finds nothing.
  const files = { Dockerfile: "FROM node:24-slim\n", "dist/b.txt": "b", "node_modules/x/i.js": "x" };
  const a = await mkContext(files);
  const b = await mkContext(files);
  assert.equal(await imageContextDigest(a.dir), await imageContextDigest(b.dir), "content addresses, not paths");

  // No exclusions: that directory IS the build context and carries no `.dockerignore`, so a
  // `dist/` or `node_modules/` beside the Dockerfile is image CONTENT and must be image address.
  // Under-hashing is the silent-stale-image bug ADR-0038 exists to delete.
  const edited = await mkContext({ ...files, "dist/b.txt": "b!" });
  assert.notEqual(await imageContextDigest(a.dir), await imageContextDigest(edited.dir));
  const deeper = await mkContext({ ...files, "node_modules/x/i.js": "y" });
  assert.notEqual(await imageContextDigest(a.dir), await imageContextDigest(deeper.dir));
});
