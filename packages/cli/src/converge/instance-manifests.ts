// The Instance manifests (ADR-0019): the user's own objects of the Instance's namespace, which `jr2 up` applies from
// the folder `manifests/` of the Instance. In the order of a converge:
//
//   1. `readManifests` reads the folder and gives each refusal that needs no cluster. `jr2 check` runs it too, through
//      `checkInstance` (ADR-0050).
//   2. `manifestResources` asks the cluster for each kind, before the first write: it must exist and be namespaced.
//   3. `applyManifests` writes the record of what jr2 applied, then applies the files, server-side and with no force.
//   4. `awaitReferences` waits for the Secrets and the ConfigMaps that the config names, which a tool can still be making.
//   5. `pruneManifests` deletes each recorded object whose file is gone, after the publish of the Assembly.
//
// jr2 knows no tool that reads these objects. It reads `metadata.ownerReferences` and `status.conditions`, which are
// Kubernetes' own.

import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { gitCredentialSecrets, type GitCredential, type JR2Config } from "@jr2/orchestrator/internal";
import { parseAllDocuments } from "yaml";
import { isMissingResourceType, type KubeAdmin, type KubeObject } from "../kube.ts";
import { LABEL_INSTANCE } from "./deploy.ts";

/** The folder of the Instance manifests when the config names none. */
export const MANIFESTS_DIR = "manifests";
/** The ConfigMap that records what `jr2 up` applied from the Instance manifests. */
export const MANIFESTS_RECORD = "jr2-manifests";
const RECORD_KEY = "applied.json";
/** The field manager of the Instance manifests: jr2's own objects have the manager `jr2`, and take fields by force. */
export const MANIFESTS_MANAGER = "jr2-manifests";
/** How long `jr2 up` waits for the Secrets and the ConfigMaps that the config names, in seconds. */
export const REFERENCE_WAIT_SECONDS = 60;
const POLL_MS = 1000;

/** The kinds that jr2 writes in the namespace of an Instance: an object of one of them with a name of the kit's
 * (`jr2-…`) is jr2's. A different kind can have such a name: a `SealedSecret` has the name of the Secret that it makes. */
const KINDS_OF_JR2 = new Set([
  "ConfigMap",
  "Deployment",
  "NetworkPolicy",
  "PersistentVolumeClaim",
  "Pod",
  "Role",
  "RoleBinding",
  "Service",
  "ServiceAccount",
  "ServiceMonitor",
  "StatefulSet",
]);

/** One object of a file of the folder. `file` is relative to the Instance folder. */
export type InstanceManifest = { file: string; apiVersion: string; kind: string; name: string };

/** What the folder holds. `folder` is absent when the Instance has none. `files` are absolute paths, each with one
 * object or more. */
export type InstanceManifests = { folder?: string; files: string[]; objects: InstanceManifest[] };

/** An object that jr2 applied: `resource` is the plural name that the API serves its kind under. `pending`: the record
 * was written before the apply, and no apply of it has completed, so the object can be a different tool's. */
export type AppliedManifest = { apiVersion: string; kind: string; resource: string; name: string; pending?: true };

type Ctx = { context?: string };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
/** The API group of an `apiVersion`; `""` for the core group. */
const groupOf = (apiVersion: string): string => (apiVersion.includes("/") ? apiVersion.split("/")[0]! : "");
/** One object in any version of its group: a file that moves from `v1beta1` to `v1` still has the same object. */
const identityOf = (o: { apiVersion: string; kind: string; name: string }): string =>
  `${groupOf(o.apiVersion)}/${o.kind}/${o.name}`;
/** The resource as kubectl takes it, with its group, so that no other group's resource of that name answers. */
const resourceArg = (o: AppliedManifest): string => {
  const group = groupOf(o.apiVersion);
  return group === "" ? o.resource : `${o.resource}.${group}`;
};
const nameOf = (o: { kind: string; name: string }): string => `${o.kind} "${o.name}"`;

/** The folder that the config gives, relative to the Instance; undefined for `manifests: false`. */
export function manifestsFolder(config: Pick<JR2Config, "manifests">): string | undefined {
  return config.manifests === false ? undefined : (config.manifests ?? MANIFESTS_DIR);
}

/** What the Assembly leaves out (ADR-0069): the default folder, and the one that the config gives when it is in the
 * Instance. Relative paths. */
export function manifestsInAssembly(root: string, config: Pick<JR2Config, "manifests">): string[] {
  const folder = manifestsFolder(config);
  const inside = folder === undefined ? undefined : relative(root, resolve(root, folder));
  const named = inside !== undefined && inside !== "" && inside.split(sep)[0] !== ".." ? [inside] : [];
  return [...new Set([MANIFESTS_DIR, ...named])];
}

/**
 * Read the folder, and refuse what needs no cluster to see. Each refusal names the file and the object; all of them come
 * at once. A file with no object, such as one of comments alone, is nothing.
 */
export async function readManifests(
  root: string,
  config: Pick<JR2Config, "manifests">,
  namespace: string,
): Promise<InstanceManifests | { refusals: string[] }> {
  const folder = manifestsFolder(config);
  if (folder === undefined) return { files: [], objects: [] };
  const dir = resolve(root, folder);
  const found = await stat(dir).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return undefined;
    throw err;
  });
  if (found === undefined && config.manifests === undefined) return { files: [], objects: [] };
  if (!found?.isDirectory()) {
    return {
      refusals: [
        `manifests is "${folder}", which is not a folder of the Instance (${dir}). Name a folder that exists, or write ` +
          "manifests: false for none: jr2 up deletes each object whose file is gone",
      ],
    };
  }
  const names = (await readdir(dir)).filter((n) => /\.(ya?ml|json)$/.test(n)).sort();
  const files: string[] = [];
  const objects: InstanceManifest[] = [];
  const refusals: string[] = [];
  const seen = new Map<string, string>();
  for (const n of names) {
    const path = join(dir, n);
    const file = join(folder, n);
    let docs: unknown[];
    try {
      docs = documentsOf(await readFile(path, "utf8"));
    } catch (err) {
      refusals.push(`${file} does not parse: ${messageOf(err).split("\n")[0]}`);
      continue;
    }
    if (docs.length === 0) continue;
    files.push(path);
    for (const doc of docs) {
      const o = objectOf(doc);
      if (o === undefined) {
        refusals.push(
          `${file} has a document that is no Kubernetes object: it needs apiVersion, kind and metadata.name`,
        );
        continue;
      }
      const why = refusalOf(o, doc as Record<string, unknown>, namespace);
      if (why !== undefined) refusals.push(`${file}: ${nameOf(o)} ${why}`);
      const twin = seen.get(identityOf(o));
      if (twin !== undefined) refusals.push(`${file}: ${nameOf(o)} is in ${twin} too, and an object has one place`);
      seen.set(identityOf(o), file);
      objects.push({ file, ...o });
    }
  }
  return refusals.length > 0 ? { refusals } : { folder, files, objects };
}

/** Each document of a YAML or JSON text, with the items of a List in its place. An empty document is none. */
function documentsOf(text: string): unknown[] {
  const docs = parseAllDocuments(text);
  const out: unknown[] = [];
  for (const doc of Array.isArray(docs) ? docs : []) {
    if (doc.errors.length > 0) throw doc.errors[0];
    const value: unknown = doc.toJS();
    if (value === null || value === undefined) continue;
    const isList = isRecord(value) && typeof value.kind === "string" && value.kind.endsWith("List");
    if (isList && Array.isArray(value.items)) out.push(...value.items);
    else out.push(value);
  }
  return out;
}

function objectOf(doc: unknown): Omit<InstanceManifest, "file"> | undefined {
  if (!isRecord(doc) || !isRecord(doc.metadata)) return undefined;
  const { apiVersion, kind } = doc;
  const { name } = doc.metadata;
  if (typeof apiVersion !== "string" || typeof kind !== "string" || typeof name !== "string") return undefined;
  return apiVersion && kind && name ? { apiVersion, kind, name } : undefined;
}

/** Why jr2 does not apply this object, as the end of a sentence that names it. */
function refusalOf(
  o: Omit<InstanceManifest, "file">,
  doc: Record<string, unknown>,
  namespace: string,
): string | undefined {
  const group = groupOf(o.apiVersion);
  if (group === "" && o.kind === "Secret") {
    return (
      "has its value in this file, and so in git. Put the value in .env and name it in secrets, or write the object of a " +
      "tool that makes the Secret, such as an ExternalSecret or a SealedSecret"
    );
  }
  if (isOfJr2(group)) return "is of a kind of jr2's own, which only jr2 writes";
  if (KINDS_OF_JR2.has(o.kind) && o.name.startsWith("jr2-")) {
    return `has a name that starts with "jr2-", which is jr2's for a ${o.kind}`;
  }
  const key = keyOfJr2(doc);
  if (key !== undefined) return `has the label or the annotation "${key}", which is jr2's`;
  const stated = (doc.metadata as Record<string, unknown>).namespace;
  if (stated !== undefined && stated !== namespace) {
    return (
      `states the namespace "${String(stated)}", and the Instance's is "${namespace}". Leave metadata.namespace out: ` +
      "jr2 up sets it"
    );
  }
  return undefined;
}

const isOfJr2 = (domain: string): boolean => domain === "jr2.dev" || domain.endsWith(".jr2.dev");

/** The first label or annotation of jr2's in any `metadata` of the object, a pod template's too: jr2 finds its pods by
 * their labels. A selector is not `metadata`, so a NetworkPolicy can select jr2's pods. */
function keyOfJr2(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    for (const v of value) {
      const key = keyOfJr2(v);
      if (key !== undefined) return key;
    }
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  for (const [field, v] of Object.entries(value)) {
    if (field === "metadata" && isRecord(v)) {
      for (const part of [v.labels, v.annotations]) {
        if (!isRecord(part)) continue;
        const key = Object.keys(part).find((k) => k.includes("/") && isOfJr2(k.split("/")[0]!));
        if (key !== undefined) return key;
      }
    }
    const key = keyOfJr2(v);
    if (key !== undefined) return key;
  }
  return undefined;
}

/**
 * Ask the cluster for the resource of each object, before the first write. The API of the object's own version answers,
 * so a version that the cluster no longer serves is a refusal too. Throws when the cluster does not answer.
 */
export async function manifestResources(
  kube: Pick<KubeAdmin, "apiResources">,
  objects: readonly InstanceManifest[],
  ctx: Ctx,
): Promise<{ applied: AppliedManifest[] } | { refusals: string[] }> {
  const served = new Map<string, Awaited<ReturnType<KubeAdmin["apiResources"]>>>();
  for (const groupVersion of new Set(objects.map((o) => o.apiVersion))) {
    served.set(groupVersion, await kube.apiResources({ groupVersion, ...ctx }));
  }
  const applied: AppliedManifest[] = [];
  const refusals: string[] = [];
  for (const { file, ...o } of objects) {
    const resource = served.get(o.apiVersion)?.find((r) => r.kind === o.kind);
    if (resource === undefined) {
      refusals.push(
        `${file}: ${nameOf(o)}: the cluster has no kind ${o.kind} of ${o.apiVersion}. Install what serves it, or give ` +
          "this cluster a different folder, or none, with manifests in jr2.config.ts",
      );
    } else if (!resource.namespaced) {
      refusals.push(
        `${file}: ${nameOf(o)} is an object of the whole cluster, which jr2 down would leave there. Apply it with kubectl`,
      );
    } else {
      applied.push({ ...o, resource: resource.name });
    }
  }
  return refusals.length > 0 ? { refusals } : { applied };
}

/** What an earlier `jr2 up` applied here. Throws when the record cannot be read: one that reads as absent would be
 * written again with less in it, and the objects that it had would stay for good. */
export async function readManifestRecord(
  kube: Pick<KubeAdmin, "listJson">,
  where: { namespace: string } & Ctx,
): Promise<AppliedManifest[]> {
  const [record] = await kube.listJson<{ data?: Record<string, string> }>({
    kind: "configmap",
    fieldSelector: `metadata.name=${MANIFESTS_RECORD}`,
    ...where,
  });
  const text = record?.data?.[RECORD_KEY];
  if (text === undefined) return [];
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed)) throw new Error(`the ConfigMap ${MANIFESTS_RECORD} holds no list in ${RECORD_KEY}`);
  return parsed as AppliedManifest[];
}

async function writeManifestRecord(
  kube: Pick<KubeAdmin, "apply" | "deleteObject">,
  objects: readonly AppliedManifest[],
  where: { name: string; namespace: string } & Ctx,
): Promise<void> {
  const { name, namespace, ...ctx } = where;
  if (objects.length === 0) {
    await kube.deleteObject({ kind: "configmap", name: MANIFESTS_RECORD, namespace, ...ctx });
    return;
  }
  const metadata = {
    name: MANIFESTS_RECORD,
    namespace,
    labels: { "app.kubernetes.io/part-of": "jr2", [LABEL_INSTANCE]: name },
  };
  const data = { [RECORD_KEY]: JSON.stringify(objects) };
  await kube.apply({ manifest: JSON.stringify({ apiVersion: "v1", kind: "ConfigMap", metadata, data }), ...ctx });
}

/** Each object of `next`, and each of `before` that is not one of them. */
function withEarlier(next: readonly AppliedManifest[], before: readonly AppliedManifest[]): AppliedManifest[] {
  const now = new Set(next.map(identityOf));
  return [...next, ...before.filter((o) => !now.has(identityOf(o)))];
}

/**
 * Apply the files. The record comes first, with what an earlier converge applied still in it, so a converge that stops
 * at any place loses no object. A new object is `pending` there until the apply completes. A conflict stops the converge: the other manager states a different value, and jr2 takes
 * no field from it.
 */
export async function applyManifests(
  kube: Pick<KubeAdmin, "apply" | "applyFiles" | "deleteObject">,
  opts: {
    files: readonly string[];
    applied: readonly AppliedManifest[];
    record: readonly AppliedManifest[];
    name: string;
    namespace: string;
  } & Ctx,
): Promise<void> {
  const { files, applied, record, ...where } = opts;
  if (files.length === 0) return;
  const known = new Set(record.filter((o) => !o.pending).map(identityOf));
  const before = applied.map((o): AppliedManifest => (known.has(identityOf(o)) ? o : { ...o, pending: true }));
  await writeManifestRecord(kube, withEarlier(before, record), where);
  try {
    await kube.applyFiles({
      files,
      namespace: where.namespace,
      fieldManager: MANIFESTS_MANAGER,
      ...(where.context ? { context: where.context } : {}),
    });
  } catch (err) {
    throw new Error(applyFault(messageOf(err)));
  }
  if (before.some((o) => o.pending)) await writeManifestRecord(kube, withEarlier(applied, record), where);
}

/** kubectl's words with no advice to take the fields by force, and jr2's in its place. */
export function applyFault(message: string): string {
  const said = message
    .replace(/\n?Please review the fields above--they[\s\S]*?server-side-apply\/#conflicts\n?/g, "\n")
    .trim();
  return (
    `the Instance manifests were not applied: ${said}` +
    (/conflicts? with "/.test(said)
      ? "\nA different manager states other values for these fields, and jr2 up takes none from it. Make the file and that " +
        "manager agree, or let only one of them have the object (ADR-0019)"
      : "")
  );
}

// --- the Secrets and the ConfigMaps that the config names --------------------------------------------------------

/** A Secret or a ConfigMap that the config names, and the key that it needs there, when the config names one. */
export type Reference = { kind: "secret" | "configmap"; name: string; key?: string };

const refText = (r: Reference): string =>
  `${r.kind === "secret" ? "Secret" : "ConfigMap"} "${r.name}"${r.key === undefined ? "" : ` (key "${r.key}")`}`;

/** The `valueFrom` of one env entry, as a reference; one that is `optional` is none, because its pod starts without. */
function envReference(valueFrom: unknown): Reference[] {
  if (!isRecord(valueFrom)) return [];
  return (
    [
      ["secret", valueFrom.secretKeyRef],
      ["configmap", valueFrom.configMapKeyRef],
    ] as const
  ).flatMap(([kind, ref]) =>
    isRecord(ref) && typeof ref.name === "string" && ref.optional !== true
      ? [{ kind, name: ref.name, ...(typeof ref.key === "string" ? { key: ref.key } : {}) }]
      : [],
  );
}

/**
 * Each object that the config names and jr2 does not write. `credentials` are the entries of `git.credentials` whose
 * Secrets count: a Secret of an entry that no Repo uses is never read.
 */
export function referencesOf(config: JR2Config, credentials: readonly GitCredential[]): Reference[] {
  const refs: Reference[] = [
    ...[config.harness, config.sandbox].flatMap((tier) => [
      ...(tier?.envFrom ?? []).flatMap((r): Reference[] => [
        ...(r.secretRef ? [{ kind: "secret" as const, name: r.secretRef.name }] : []),
        ...(r.configMapRef ? [{ kind: "configmap" as const, name: r.configMapRef.name }] : []),
      ]),
      ...(tier?.env ?? []).flatMap((e) => envReference(e.valueFrom)),
    ]),
    ...(config.secrets ?? []).flatMap((e) => envReference(e.valueFrom)),
    ...credentials.flatMap((c) => gitCredentialSecrets(c).map((name): Reference => ({ kind: "secret", name }))),
  ];
  const byText = new Map(refs.map((r) => [refText(r), r]));
  return [...byText.values()];
}

/** The Secrets and the ConfigMaps of the user that one converged ConfigMap names, as `<kind>/<name>` (converged.ts). */
function convergedNames(converged: unknown, into: Set<string>): void {
  if (Array.isArray(converged)) {
    for (const v of converged) convergedNames(v, into);
    return;
  }
  if (!isRecord(converged)) return;
  if (typeof converged.secret === "string") into.add(`secret/${converged.secret}`);
  // An entry of `gitCredentials` lists the Secrets of its `secretRef`s. Each other `secrets` has names of the config's list.
  for (const entry of Array.isArray(converged.gitCredentials) ? converged.gitCredentials : []) {
    for (const name of isRecord(entry) && Array.isArray(entry.secrets) ? entry.secrets : []) into.add(`secret/${name}`);
  }
  for (const r of envReference(converged)) into.add(`${r.kind}/${r.name}`);
  for (const v of Object.values(converged)) convergedNames(v, into);
}

/**
 * Whether something can make a Secret or a ConfigMap from this object, so that a wait for one has a use: a custom
 * resource, which a tool reads, or an object that runs a pod. The other kinds of Kubernetes' own API make none, and an
 * Instance with only an Ingress goes to the question of its ssh key at once.
 */
export function canMakeReference(o: Pick<AppliedManifest, "apiVersion" | "kind">): boolean {
  const group = groupOf(o.apiVersion);
  if (group === "") return o.kind === "Pod" || o.kind === "ReplicationController";
  if (group === "apps" || group === "batch") return true;
  return group.includes(".") && !group.endsWith(".k8s.io");
}

/** What is absent of `refs` now. */
async function absentOf(
  kube: Pick<KubeAdmin, "getJson">,
  refs: readonly Reference[],
  where: { namespace: string } & Ctx,
): Promise<Reference[]> {
  const found = await Promise.all(
    refs.map(({ kind, name }) =>
      kube.getJson<{ data?: Record<string, string>; binaryData?: Record<string, string> }>({ kind, name, ...where }),
    ),
  );
  return refs.filter((r, i) => {
    const o = found[i];
    return o === undefined || (r.key !== undefined && !(r.key in { ...o.data, ...o.binaryData }));
  });
}

/**
 * Wait until each reference is there with its key, at most {@link REFERENCE_WAIT_SECONDS}. Returns what is still absent.
 * It says what it waits for, once, and nothing when it waits for nothing.
 */
export async function awaitReferences(
  kube: Pick<KubeAdmin, "getJson">,
  refs: readonly Reference[],
  opts: { namespace: string; log: (line: string) => void; waitMs?: number; pollMs?: number } & Ctx,
): Promise<Reference[]> {
  const { namespace, log, waitMs = REFERENCE_WAIT_SECONDS * 1000, pollMs = POLL_MS, ...ctx } = opts;
  const where = { namespace, ...ctx };
  let absent = await absentOf(kube, refs, where);
  if (absent.length === 0) return [];
  log(`manifests: waiting up to ${Math.round(waitMs / 1000)}s for ${absent.map(refText).join(", ")}`);
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    await sleep(pollMs);
    absent = await absentOf(kube, absent, where);
    if (absent.length === 0) return [];
  }
  log(`manifests: after ${Math.round(waitMs / 1000)}s, absent: ${absent.map(refText).join(", ")}`);
  return absent;
}

type Condition = { type?: unknown; status?: unknown; reason?: unknown; message?: unknown };

/** One condition of an applied object that is not `True`. `ready`: its type is the one that says whether the object did
 * its work, `Ready`, or `Synced` as Sealed Secrets names it. */
export type ManifestCondition = { object: AppliedManifest; ready: boolean; status: string; text: string };

/** Each condition of the applied objects that is not `True`, in the words of the tool that wrote it. An object that
 * cannot be read says nothing. */
export async function manifestConditions(
  kube: Pick<KubeAdmin, "getJson">,
  applied: readonly AppliedManifest[],
  where: { namespace: string } & Ctx,
): Promise<ManifestCondition[]> {
  const found = await Promise.all(
    applied.map((o) =>
      kube.getJson<{ status?: { conditions?: unknown } }>({ kind: resourceArg(o), name: o.name, ...where }),
    ),
  );
  return applied.flatMap((object, i) => {
    const conditions = found[i]?.status?.conditions;
    return (Array.isArray(conditions) ? (conditions as Condition[]) : [])
      .filter((c) => isRecord(c) && c.status !== "True")
      .map((c) => {
        const why = [c.reason, c.message].filter((s) => typeof s === "string" && s !== "").join(": ");
        return {
          object,
          ready: c.type === "Ready" || c.type === "Synced",
          status: String(c.status),
          text: `${nameOf(object)}: ${String(c.type)} is ${String(c.status)}${why ? ` (${why})` : ""}`,
        };
      });
  });
}

/**
 * Why `jr2 up` stops in place of the question where an absent ssh key comes from (ADR-0047), or undefined. A tool that has
 * an object of the Instance and did not do its work can still write that Secret, so `jr2 up` makes no key under its name.
 */
export function sshKeyRefusal(
  absent: readonly Reference[],
  sshKeys: readonly string[],
  conditions: readonly ManifestCondition[],
): string | undefined {
  const key = absent.find((r) => r.kind === "secret" && sshKeys.includes(r.name));
  if (key === undefined || !conditions.some((c) => c.ready)) return undefined;
  return (
    `the ssh key Secret "${key.name}" does not exist, and an Instance manifest that can make it is not ready (above). ` +
    "Correct that object and run jr2 up again: jr2 up makes no key under a name that a tool can write (ADR-0019, ADR-0047)"
  );
}

// --- the objects whose file is gone ------------------------------------------------------------------------------

/**
 * Delete each recorded object whose file is gone, and write the record of what is left. An object stays while the config
 * or a held Assembly names a Secret or a ConfigMap that it is, or that it owns: a tool's Secret goes with the object that
 * made it. `held` are the converged ConfigMaps' contents of the held Assemblies, and undefined when what is held is not
 * known: then each object stays. A `pending` object that only other managers have is theirs: a conflict stopped jr2's apply.
 * The API server states no manager for an object with no field, such as a ServiceAccount with a name alone, so that is no
 * sign of a different tool. A delete that fails is a warning, and the object stays in the record, because the
 * converge is complete here and the next one tries again.
 */
export async function pruneManifests(
  kube: Pick<KubeAdmin, "apply" | "listJson" | "deleteObject" | "fieldManagers">,
  opts: {
    applied: readonly AppliedManifest[];
    record: readonly AppliedManifest[];
    config: JR2Config;
    held: readonly string[] | undefined;
    name: string;
    namespace: string;
    log: (line: string) => void;
  } & Ctx,
): Promise<void> {
  const { applied, record, config, held, log, ...where } = opts;
  const { name: _instance, ...at } = where;
  const now = new Set(applied.map(identityOf));
  const gone = record.filter((o) => !now.has(identityOf(o)));
  if (gone.length === 0) return;
  const left: AppliedManifest[] = [];
  const keep = (o: AppliedManifest, why: string) => {
    left.push(o);
    log(`manifests: kept ${nameOf(o)}, whose file is gone: ${why}. A later jr2 up deletes it`);
  };
  const named = new Map<string, string>();
  const unread: string[] = [];
  for (const text of held ?? []) {
    const names = new Set<string>();
    try {
      convergedNames(JSON.parse(text), names);
    } catch {
      unread.push(text);
    }
    for (const n of names) named.set(n, "an Assembly that a run holds");
  }
  for (const r of referencesOf(config, config.git?.credentials ?? []))
    named.set(`${r.kind}/${r.name}`, "jr2.config.ts");
  const needed = held === undefined || unread.length > 0 ? undefined : await ownersOf(kube, named, at);
  for (const o of gone) {
    if (needed === undefined) {
      keep(o, "jr2 could not read what the live runs need");
      continue;
    }
    const use = needed.get(identityOf(o));
    if (use !== undefined) {
      keep(o, `${use.by} names ${use.what}, which goes with it`);
      continue;
    }
    try {
      const target = { kind: resourceArg(o), name: o.name, ...at };
      const managers = o.pending ? await kube.fieldManagers(target) : [];
      if (managers.length > 0 && !managers.includes(MANIFESTS_MANAGER)) continue;
      await kube.deleteObject(target);
      log(`manifests: deleted ${nameOf(o)}: its file is gone`);
    } catch (err) {
      if (isMissingResourceType(err)) continue; // The cluster has no such kind any more, so no such object.
      left.push(o);
      log(`warning: manifests: ${nameOf(o)}, whose file is gone, was not deleted (${messageOf(err).split("\n")[0]})`);
    }
  }
  await writeManifestRecord(kube, withEarlier(applied, left), where);
}

/** What each object is needed for, by its identity: the named Secrets and ConfigMaps themselves, and each owner of one.
 * A read that fails throws: an owner that was not seen would be deleted. */
async function ownersOf(
  kube: Pick<KubeAdmin, "listJson">,
  named: ReadonlyMap<string, string>,
  at: { namespace: string } & Ctx,
): Promise<Map<string, { by: string; what: string }>> {
  const out = new Map<string, { by: string; what: string }>();
  for (const [ref, by] of named) {
    const [kind, name] = ref.split("/") as ["secret" | "configmap", string];
    const what = refText({ kind, name });
    out.set(identityOf({ apiVersion: "v1", kind: kind === "secret" ? "Secret" : "ConfigMap", name }), { by, what });
    const [found] = await kube.listJson<KubeObject & { metadata: { ownerReferences?: unknown } }>({
      kind,
      fieldSelector: `metadata.name=${name}`,
      ...at,
    });
    const owners = found?.metadata.ownerReferences;
    for (const owner of Array.isArray(owners) ? (owners as Array<Record<string, unknown>>) : []) {
      const { apiVersion, kind: ownerKind, name: ownerName } = owner;
      if (typeof apiVersion !== "string" || typeof ownerKind !== "string" || typeof ownerName !== "string") continue;
      out.set(identityOf({ apiVersion, kind: ownerKind, name: ownerName }), { by, what });
    }
  }
  return out;
}
