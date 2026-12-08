// The resolved key→ref image map, from the READ side (ADR-0037/0038/0049). `jr2 up` builds every
// image it deploys and writes this map into the `jr2-images` ConfigMap; the Orchestrator's publish
// door reads it to check that the last converge built each `file:` context of an Assembly
// (ADR-0069). This module is the shape both sides agree on.
//
// The map is NESTED, never flat. The kit's own `harness` and the `custodian` sit beside a `sandbox`
// sub-map, so a user image can never shadow them — and `default` is the one reserved key in that
// sub-map, because ADR-0037's fallback chain is built on it.
//
// A user image's key is its build context's CONTENT DIGEST (ADR-0049). That is what lets the two
// sides agree without a path table: a Machine names its context as a `file:` URL, whose absolute
// path differs between the host at `jr2 up` and the Orchestrator Kit image, while the FOLDER is the
// same folder — the published Assembly's `node_modules` holds the very tree the converge hashed. Digest in, digest
// out, no dirname registry in between.
//
// There is NO cache and NO memo for the map itself. The whole reason it arrives as a mounted
// ConfigMap rather than Deployment env (ADR-0038) is that a Dockerfile edit must not roll the
// Orchestrator; a read-once cache would give back exactly the stale-ref behavior the mount exists
// to avoid. The cost is a plain file read per publish.

import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { byteOrder } from "./content-hash.ts";

/**
 * Every image ref one converge resolved. `harness` is the kit's own (built from a kit checkout, or
 * the published `<kitversion>` tag); `custodian` is the ref of `proxy`, the Custodian's container
 * that holds the Held secrets (ADR-0059); `sandbox` is the instance's own docker-context builds —
 * one `docker build` straight to a content tag, carrying no jr2 layers at all (ADR-0037).
 *
 * A registry REF is deliberately absent from this map and always will be: it is never built,
 * never labeled, never swept, and never inspected at converge (ADR-0037/0039 — what jr2 did not
 * stamp, jr2 does not touch). It needs no entry because it already IS its own ref.
 */
export type ImageRefs = {
  /** The Kit's Harness image, which the `harness` container of each Custodian runs (ADR-0038). */
  harness: string;
  /** The image of `proxy` (ADR-0059, ADR-0084), which each Custodian runs. Required: a map without
   * it is malformed. */
  custodian: string;
  /** The Docker daemon's Kit image, `jr2-dockerd` (ADR-0085): present when the converge that wrote the
   * map saw a registered Machine with Docker access, and absent otherwise. */
  dockerd?: string;
  /** Built Sandbox Images by their build context's CONTENT DIGEST (ADR-0049), plus the reserved
   * key `default` — the Instance's `images/default`, ADR-0037's middle leg. Empty when the
   * instance ships no context and scaffolded no default. */
  sandbox: Record<string, string>;
  /**
   * What each BUILT Sandbox Image's `USER` is, keyed by the same key — the answer to a
   * question a provision cannot ask. ADR-0037 gives an image that declares no user a fallback
   * (uid 1000, `HOME=/home/jr2` on an emptyDir), and only the host that built the image can see
   * which case it is: `docker inspect` at converge is free, the cluster has no such reach.
   *
   * `""` is DATA, not a missing value: it is docker's own answer for "declares none", and it is
   * exactly what the fallback turns on. An ABSENT key means jr2 did not build the image — a
   * registry ref by construction, never built, never inspected — so it runs as whatever its own
   * `USER` says, and one that would run as root fails the `sandbox` container's `runAsNonRoot`.
   * Optional so an older converge's map still reads: absent reads as "nothing known", which
   * applies no fallback, which is the safe direction (the image keeps its own identity).
   */
  sandboxUser?: Record<string, string>;
};

/**
 * Read the map the CLI wrote, per call. Absent or unparseable is a POINTED error naming the path
 * and `jr2 up` — never a fallback onto a published tag: in a kit checkout the Harness is built to a
 * content-addressed tag, so a literal `jr2-harness:<kitversion>` fallback would name a tag that was
 * never built, and more importantly it would be the eject hatch ADR-0027/0038 refuse (nobody gets
 * to run a hand-picked Harness against a real cluster).
 */
export async function readImageRefs(path: string): Promise<ImageRefs> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (err) {
    throw new Error(
      `no image map at ${path} (${(err as NodeJS.ErrnoException).code ?? "read failed"}) — every Sandbox ` +
        "image is resolved from the `jr2-images` ConfigMap, which `jr2 up` writes when it builds the " +
        "instance's images (ADR-0038). Converge this instance with `jr2 up`.",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `the image map at ${path} is not JSON (${err instanceof Error ? err.message : err}) — it is written by ` +
        "`jr2 up`; re-run it to rewrite the `jr2-images` ConfigMap (ADR-0038).",
    );
  }
  const bad = (why: string): never => {
    throw new Error(`the image map at ${path} is malformed: ${why} — re-run \`jr2 up\` (ADR-0038).`);
  };
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) bad("expected a JSON object");
  const map = parsed as Record<string, unknown>;
  const ref = (key: string): string => {
    const value = map[key];
    if (typeof value !== "string" || !value) bad(`no \`${key}\` ref (got ${JSON.stringify(value)})`);
    return value as string;
  };
  const harness = ref("harness");
  // Required: the ref of `proxy`, which each Custodian runs (ADR-0059).
  const custodian = ref("custodian");
  const sandboxRaw = map["sandbox"];
  if (sandboxRaw !== undefined && (typeof sandboxRaw !== "object" || sandboxRaw === null || Array.isArray(sandboxRaw)))
    bad("`sandbox` must be an object of name → ref");
  const sandbox: Record<string, string> = {};
  for (const [name, value] of Object.entries((sandboxRaw ?? {}) as Record<string, unknown>)) {
    if (typeof value !== "string" || !value) bad(`\`sandbox.${name}\` is not a ref (got ${JSON.stringify(value)})`);
    sandbox[name] = value as string;
  }
  const userRaw = map["sandboxUser"];
  if (userRaw !== undefined && (typeof userRaw !== "object" || userRaw === null || Array.isArray(userRaw)))
    bad("`sandboxUser` must be an object of name → USER");
  const sandboxUser: Record<string, string> = {};
  for (const [name, value] of Object.entries((userRaw ?? {}) as Record<string, unknown>)) {
    // `""` is admitted deliberately — it is docker's answer for "declares no USER", the fact the
    // fallback turns on. Only a non-string is malformed.
    if (typeof value !== "string") bad(`\`sandboxUser.${name}\` is not a USER (got ${JSON.stringify(value)})`);
    sandboxUser[name] = value as string;
  }
  const dockerd = map["dockerd"];
  if (dockerd !== undefined && (typeof dockerd !== "string" || !dockerd))
    bad(`\`dockerd\` is not a ref (got ${JSON.stringify(dockerd)})`);
  return {
    harness,
    custodian,
    ...(dockerd !== undefined ? { dockerd: dockerd as string } : {}),
    sandbox,
    sandboxUser,
  };
}

/** An absolute path with no `.`, `..` or empty part and no `/` at its end, and not `/` itself: a
 * folder in its normal form. */
export function isMountFolder(path: string): boolean {
  return /^(\/[^/\0]+)+$/.test(path) && !path.split("/").some((part) => part === "." || part === "..");
}

/**
 * Which of ADR-0037's two origins an image string names, told apart by SHAPE alone: a `file:` URL
 * is a docker CONTEXT the Machine's module ships (`import.meta.resolve("./image")` — the only way
 * an ES module can name a folder it owns), and anything else is a registry REF.
 *
 * Shape is the whole test on purpose: it needs no lookup, so it gives the same answer on the CLI's
 * side and here. There is no third shape any more — the `images/<name>` dirname retired with
 * dirname discovery (ADR-0049/0050), so a bare `ubuntu` is now what it looks like, a ref.
 */
export function isImageContext(image: string): boolean {
  return image.startsWith("file:");
}

/**
 * The content address of a build context: everything in that directory, with NO exclusions — and
 * nothing else (ADR-0037/0038).
 *
 * It lives HERE, not in the CLI's build module, because BOTH sides compute it: `jr2 up` keys the
 * map it publishes by this digest, and the Orchestrator's publish door computes it again, over the
 * published Assembly, to look the ref up (ADR-0069). One implementation is what makes "the host and the pod agree without a path
 * table" true rather than hopeful (ADR-0049).
 *
 * No exclusions is deliberate: that directory IS the build context and it carries no
 * `.dockerignore`, so a `dist/` or `node_modules/` beside the Dockerfile is image content and must
 * be image address. No Kit ref is an input, so a Kit edit moves the Kit images' own tags while
 * every Sandbox Image tag stands still.
 */
export async function imageContextDigest(dir: string): Promise<string> {
  const h = createHash("sha256");
  // A domain separator, and the whole of it: a Sandbox Image's build is `docker build` of the
  // user's own directory with no generated text anywhere in it, so there is nothing to salt WITH.
  // The constant only keeps this hash's domain apart from the Assembly's.
  h.update("salt:sandbox\n");
  const walk = async (root: string, d: string): Promise<void> => {
    const entries = (await readdir(d, { withFileTypes: true })).sort((a, b) => byteOrder(a.name, b.name));
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(root, p);
      // Symlinks are skipped, as they are for every other content address jr2 takes: a link's
      // content is its target's path, which is host geography, not image content.
      else if (e.isFile()) {
        h.update(`0:${relative(root, p)}\n`);
        h.update(await readFile(p));
      }
    }
  };
  await walk(dir, dir);
  return h.digest("hex").slice(0, 12);
}
