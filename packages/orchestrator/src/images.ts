// The resolved key→ref image map, from the READ side (ADR-0037/0038/0049). `jr2 up` builds every
// image it deploys and writes this map into the `jr2-images` ConfigMap; the Sandbox port consults it
// when it creates a pod. This module is the shape both sides agree on — deliberately its own file,
// not folded into sandbox-kube.ts, because the CLI needs the type without dragging in the
// kubectl port.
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
// Orchestrator and put every live run through snapshot restore; a read-once cache would give back
// exactly the stale-ref behavior the mount exists to avoid. The cost is a plain file read per
// provision.

import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { byteOrder } from "./content-hash.ts";

/**
 * Every image ref one converge resolved. `harness` is the kit's own (built from a kit checkout, or
 * the published `<kitversion>` tag); `custodian` is the pinned Envoy the kit deploys and never
 * builds (ADR-0038, ADR-0059); `sandbox` is the instance's own docker-context
 * builds — one `docker build` straight to a content tag, carrying no jr2 layers at all, because the
 * Harness arrives at POD time on the `/opt/jr2` volume (ADR-0037).
 *
 * A registry REF is deliberately absent from this map and always will be: it is never built,
 * never labeled, never swept, and never inspected at converge (ADR-0037/0039 — what jr2 did not
 * stamp, jr2 does not touch). It needs no entry because it already IS its own ref.
 */
export type ImageRefs = {
  /** The stock Harness image — also the last leg of the Sandbox Image fallback chain. */
  harness: string;
  /** The Custodian's image (ADR-0059) — upstream Envoy, pinned by digest, re-homed onto a
   * `kitRegistry` when one is set. Every Harness pod runs one (it carries the Menu, ADR-0013), so
   * this is required: a map without it fails the provision rather than shipping a mute pod. */
  custodian: string;
  /** The Docker daemon's Kit image, `jr2-dockerd` (ADR-0085): present when the converge that wrote the
   * map saw a registered Machine with Docker access, and absent otherwise. A provision of a Workspace
   * with Docker access fails on a map without it. */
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
   * `USER` says, and one that would run as root fails the Harness container's `runAsNonRoot`.
   * Optional so an older converge's map still reads: absent reads as "nothing known", which
   * applies no fallback, which is the safe direction (the image keeps its own identity).
   */
  sandboxUser?: Record<string, string>;
  /**
   * The image user's context folder of each BUILT Sandbox Image, keyed by the same key
   * (ADR-0062): `<home>/.pi/agent` when the image has it as a real folder, `""` when it has none.
   * The Sandbox pod mounts that folder of the image again, read-only, at the same path, so the
   * Agents read it and none writes it. A provision cannot look in an image, and a mount of a path
   * the image lacks stops the container, so only the converge's record decides. An absent key (a
   * registry ref, or an older converge's map) mounts nothing.
   */
  sandboxUserContext?: Record<string, string>;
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
  // Required, not optional: an Agent whose pod has no Custodian parks forever on a Menu it cannot
  // read (ADR-0013). Failing the provision is the only honest outcome.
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
  const contextRaw = map["sandboxUserContext"];
  if (contextRaw !== undefined && (typeof contextRaw !== "object" || contextRaw === null || Array.isArray(contextRaw)))
    bad("`sandboxUserContext` must be an object of name → folder");
  const sandboxUserContext: Record<string, string> = {};
  for (const [name, value] of Object.entries((contextRaw ?? {}) as Record<string, unknown>)) {
    // `""` is "the image has none". A folder is an absolute path that is its own normal form: it is
    // a mount's `mountPath`, and its `subPath` in the image.
    if (typeof value !== "string" || (value !== "" && !isMountFolder(value)))
      bad(`\`sandboxUserContext.${name}\` is not an absolute folder (got ${JSON.stringify(value)})`);
    sandboxUserContext[name] = value as string;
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
    sandboxUserContext,
  };
}

/** An absolute path with no `.`, `..` or empty part and no `/` at its end, and not `/` itself: a
 * folder that a Sandbox pod mounts as the image user's context (ADR-0062). `jr2 up` records only
 * such a folder, so the record that it writes is one that {@link readImageRefs} reads. */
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
 * map it publishes by this digest, and the Orchestrator computes it again at provision, over the
 * published Assembly, to
 * look the ref up. One implementation is what makes "the host and the pod agree without a path
 * table" true rather than hopeful (ADR-0049).
 *
 * No exclusions is deliberate: that directory IS the build context and it carries no
 * `.dockerignore`, so a `dist/` or `node_modules/` beside the Dockerfile is image content and must
 * be image address. The resolved harness ref is likewise NOT an input — the Harness arrives on a
 * pod volume, so a kit edit moves the harness image's own tag and re-images future pods while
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

/**
 * The map key one image string resolves to: a CONTEXT is keyed by its content digest, a REF is its
 * own key and is never looked up. Absent is the reserved `default` key — ADR-0037's middle leg.
 *
 * A context whose folder is unreadable fails HERE, before a Secret or a CR exists, naming the path:
 * in a deployed Orchestrator that means the module shipped a context the current Assembly does not
 * hold, which is a packaging bug and not a cluster one.
 */
async function imageKey(image: string): Promise<string> {
  if (!isImageContext(image)) return image;
  const dir = fileURLToPath(image);
  try {
    return await imageContextDigest(dir);
  } catch (err) {
    throw new Error(
      `the Sandbox Image context ${image} cannot be read (${(err as NodeJS.ErrnoException).code ?? "read failed"}) — ` +
        "a `file:` image names a docker context the Machine's own module ships (ADR-0037), so it must travel " +
        `with the module: check that ${dir} exists in the current Assembly.`,
    );
  }
}

/**
 * One resolved Sandbox Image (ADR-0037): the ref the pod runs, plus the two seat facts only the
 * host that BUILT it could see. One call rather than three, because all three answers must come
 * off the same leg of the resolution chain — split, they could disagree.
 */
export type ResolvedImage = {
  /** The ref the primary container runs. */
  ref: string;
  /**
   * The image declares no `USER`, so ADR-0037's fallback seat applies: uid 1000 with
   * `HOME=/home/jr2` on an emptyDir.
   *
   * Only a recorded `""` — docker's own answer for "declares none" — sets this. Everything else is
   * false, and each for its own reason: a registry ref was never inspected (its own `USER` stands,
   * and a root one fails `runAsNonRoot` at provision, named from the pod's own status rather than
   * silently patched); the stock Harness declares `USER 1000` itself; and an unrecorded key is a
   * map an older converge wrote, where "nothing known" must leave the image's identity alone.
   */
  fallbackSeat: boolean;
  /**
   * The recorded `USER` the kubelet will REFUSE, when it will.
   *
   * Every jr2-owned seat carries `runAsNonRoot: true` and names no `runAsUser` (the image's own
   * `USER` decides — ADR-0005), and the kubelet resolves that pairing before it ever starts the
   * container. Two recorded values lose there: a non-numeric name (`USER dev`), which the kubelet
   * cannot prove is non-root because it does not read the image's `/etc/passwd`, and uid 0
   * (`USER root`, `USER 0`), which plainly is root.
   *
   * Both surface as CreateContainerConfigError on the init step that runs the image — the
   * preflight — and that container never starts, so `kubectl logs -c preflight` prints nothing. The
   * record is the one place that can see it coming: `docker inspect` at converge already put the
   * string in the map, so the provision can fail BEFORE it applies anything. Only a BUILT image is
   * knowable here; a registry ref was never inspected, so it answers undefined, and the provision
   * learns of it only when the pod exists: from the kubelet's waiting reason, which the Pod watch
   * reads (ADR-0063, sandbox-kube.ts).
   */
  refusedUser?: string;
  /** The image user's context folder that the pod mounts again from the image, read-only
   * (ADR-0062): only a BUILT image whose record names one. */
  userContext?: string;
};

/** The recorded user context folder of `key`, when there is one (ADR-0062). */
function userContextOf(refs: ImageRefs, key: string): Pick<ResolvedImage, "userContext"> {
  const dir = refs.sandboxUserContext?.[key];
  return dir ? { userContext: dir } : {};
}

/** The recorded `USER`, judged. `uid:gid` is split because docker records the whole `USER` line;
 * only the uid half decides. */
function judgeUser(recorded: string | undefined): Pick<ResolvedImage, "fallbackSeat" | "refusedUser"> {
  // `""` is the fallback's trigger, not a failure (ADR-0037 supplies uid 1000); absent is unknown.
  if (recorded === undefined) return { fallbackSeat: false };
  if (recorded === "") return { fallbackSeat: true };
  const uid = recorded.split(":")[0]!;
  if (!/^\d+$/.test(uid) || Number(uid) === 0) return { fallbackSeat: false, refusedUser: recorded };
  return { fallbackSeat: false };
}

/**
 * The run a provision resolves images for, when it holds an Assembly that is not the current one
 * (ADR-0069). The image map holds the current walk's contexts only, so a held run whose context the
 * current Assembly dropped cannot provision, and `jr2 up` cannot fix it: the error must say which
 * case it is.
 */
export type HeldImageScope = { runId: string; assembly: string; current: string | undefined };

/**
 * Look one built key up in the map this converge wrote — for the Sandbox Image and the User
 * Container alike, because ADR-0005 gives the User Container "the same resolution" deliberately.
 *
 * An unknown key throws: a converge-time check is impossible for a ref and unnecessary for a
 * context (the walk built every one it found), so this fires when the Orchestrator's own
 * `node_modules` holds a context the LAST converge did not build — a stale deployment. The error
 * says exactly that, because "re-run `jr2 up`" is the fix. It also fires for a run under a held
 * Assembly (ADR-0069) whose context the current walk no longer carries, which `jr2 up` cannot fix.
 * With `held`, the error names that case alone: the run, the held Assembly and the current one.
 */
function builtRef(refs: ImageRefs, key: string, image: string, what: string, held?: HeldImageScope): string {
  const ref = refs.sandbox[key];
  if (ref === undefined) {
    if (held) {
      throw new Error(
        `no ${what} for ${image} (context digest ${key}) — run ${held.runId} is under the held Assembly ` +
          `${held.assembly}, whose context ${key} the current Assembly ${held.current ?? "(none)"} does not ` +
          "carry. The image map holds the current Assembly's contexts only, so `jr2 up` does not fix this: " +
          "publish an Assembly that names the context again, or cancel the run (ADR-0069).",
      );
    }
    throw new Error(
      `no ${what} for ${image} (context digest ${key}) — this instance's last converge built ` +
        `${Object.keys(refs.sandbox).length} image(s), none of them this one. Re-run \`jr2 up\`: it walks the ` +
        "registered Machines and builds every `file:` context they carry (ADR-0037/0049). A run under a held " +
        "Assembly (ADR-0069) whose context the current Assembly no longer carries is the one case it does not " +
        "fix: the map holds the current walk's contexts only.",
    );
  }
  return ref;
}

/**
 * ADR-0037's resolution chain: the wrapper's `image` (a context or a ref) → the Instance's
 * `images/default` → the stock Harness. The last leg comes out of the MAP rather than a
 * `jr2-harness:${KIT_VERSION}` literal, because in a kit checkout the Harness is built to a
 * content-addressed tag (ADR-0038) and a literal would name a tag nothing ever built.
 *
 * A REF passes through VERBATIM. It is deployed-never-built: jr2 never built it, so jr2 has no ref to
 * look up and nothing to say about its tag discipline — the cluster pulls it, and nothing was
 * inspected, so no seat fact is known.
 */
export async function resolveSandboxImage(
  refs: ImageRefs,
  image?: string,
  held?: HeldImageScope,
): Promise<ResolvedImage> {
  if (image === undefined) {
    const ref = refs.sandbox["default"];
    if (ref === undefined) return { ref: refs.harness, fallbackSeat: false };
    return { ref, ...judgeUser(refs.sandboxUser?.["default"]), ...userContextOf(refs, "default") };
  }
  if (!isImageContext(image)) return { ref: image, fallbackSeat: false };
  const key = await imageKey(image);
  return {
    ref: builtRef(refs, key, image, "Sandbox Image", held),
    ...judgeUser(refs.sandboxUser?.[key]),
    ...userContextOf(refs, key),
  };
}

/**
 * The User Container's image (ADR-0005). Same two origins, same resolution — and NO fallback
 * chain: absence means the pod has no third container, so there is nothing for a default to be.
 * The seat's identity is "what jr2 does not own", and a jr2-chosen default would be an opinion in
 * the one place ADR-0005 promises none. Its `USER` is not judged here: the seat does not run as root
 * (ADR-0005), and `jr2 up` refuses a built image that would (`userContainerRefusal` of the CLI), and
 * the provision a ref, from the kubelet's words (workspace-kube.ts).
 */
export async function resolveUserImage(refs: ImageRefs, image: string, held?: HeldImageScope): Promise<string> {
  if (!isImageContext(image)) return image;
  return builtRef(refs, await imageKey(image), image, "User Container image", held);
}
