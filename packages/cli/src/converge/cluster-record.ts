// The cluster's record (ADR-0089): the ConfigMap `jr2-system/jr2-cluster`. It names each RuntimeClass that a Sandbox
// may use, and each lower Level of a Requirement that the cluster's admin accepted, with the date. A command of jr2's
// writes it, or the admin applies it as data.
//
// The operator reads the record and refuses what it does not know, so it owns the format
// (`packages/operator/internal/workspace/clusterrecord.go`). `packages/operator/testdata/cluster-record.cases.json`
// holds the cases of the format, and a test of each package reads that file.
//
// The keys of its `data`, each a flat text, so that the admin can read one and apply one as data:
//   version              `1`
//   runtimeClasses       one name for each line, the preferred one first; `no_runtime_class` is a pod that names none
//   accepted.kernel      `node <YYYY-MM-DD>`
//   accepted.node-reach  `no-listeners <YYYY-MM-DD>` or `open <YYYY-MM-DD>`

import { setTimeout as sleep } from "node:timers/promises";
import { OPERATOR_NAMESPACE } from "./deploy.ts";
import { readConfigMap, type KubeAdmin } from "../kube.ts";

/** The name of the ConfigMap, in `jr2-system`. */
export const CLUSTER_RECORD = "jr2-cluster";
/** The value of its key `version`. */
export const CLUSTER_RECORD_VERSION = "1";
/** The entry of a record, and the RuntimeClass of a Proof, for a pod that names no RuntimeClass. It is a legal name of
 * a label, and no legal name of a RuntimeClass. */
export const NO_RUNTIME_CLASS = "no_runtime_class";

/** The Requirements that a node proves (ADR-0089), in the order of the report. The operator's bound is proven for the
 * cluster, not for a node. */
export const REQUIREMENTS = ["fence", "kernel", "node-reach", "limits", "privilege"] as const;
export type Requirement = (typeof REQUIREMENTS)[number];

/** The Levels that the cluster's admin can accept, by Requirement. Each other Requirement has the full Level only. */
export const LOWER_LEVELS = {
  kernel: ["node"],
  "node-reach": ["no-listeners", "open"],
} as const satisfies Partial<Record<Requirement, readonly string[]>>;
export type LowerableRequirement = keyof typeof LOWER_LEVELS;
export type LowerLevel<R extends LowerableRequirement = LowerableRequirement> = (typeof LOWER_LEVELS)[R][number];

/** One lower Level that the admin accepted, with the day of it (`YYYY-MM-DD`). */
export type Accepted<R extends LowerableRequirement = LowerableRequirement> = { level: LowerLevel<R>; date: string };

export type ClusterRecord = {
  /** The names that the record has, {@link NO_RUNTIME_CLASS} among them, the preferred one first. Empty: the record
   * names none, and {@link runtimeClassesOf} gives what that means. */
  runtimeClasses: string[];
  accepted: { [R in LowerableRequirement]?: Accepted<R> };
};

/** The record of a cluster that has none: no RuntimeClass named, and no lower Level accepted. */
export const noClusterRecord = (): ClusterRecord => ({ runtimeClasses: [], accepted: {} });

/** The RuntimeClasses that a Sandbox may use. A record that names none has the cluster's default runtime alone. */
export const runtimeClassesOf = (record: ClusterRecord): string[] =>
  record.runtimeClasses.length === 0 ? [NO_RUNTIME_CLASS] : [...record.runtimeClasses];

const SUBDOMAIN = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;

/** Why `name` is no RuntimeClass of a record or of a Proof, or undefined when it is one. The name of a Proof's label
 * has at most 63 characters. */
export function runtimeClassFault(name: string): string | undefined {
  if (name === NO_RUNTIME_CLASS) return undefined;
  if (name === "") return "a line has no name";
  if (!SUBDOMAIN.test(name)) return `${JSON.stringify(name)} is not the name of a RuntimeClass`;
  if (name.length > 63) {
    return `${JSON.stringify(name)} has more than 63 characters, so no label of a Proof can name it`;
  }
  return undefined;
}

/** Whether `text` is a day that a calendar has, as `YYYY-MM-DD`. (`Date.parse` takes 30 February for 2 March.) */
export function isDay(text: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const at = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === text;
}

/** Whether the admin can accept a lower Level of the Requirement `name`. */
export const isLowerable = (name: string): name is LowerableRequirement => Object.hasOwn(LOWER_LEVELS, name);

function acceptedOf(requirement: LowerableRequirement, value: string): Accepted {
  const at = value.indexOf(" ");
  const [level, date] = at < 0 ? [value, ""] : [value.slice(0, at), value.slice(at + 1)];
  const levels: readonly string[] = LOWER_LEVELS[requirement];
  if (!levels.includes(level)) {
    throw new Error(
      `${JSON.stringify(value)} does not start with a lower Level of this Requirement (${levels.join(", ")})`,
    );
  }
  if (!isDay(date)) throw new Error(`${JSON.stringify(value)} does not end with the date YYYY-MM-DD`);
  return { level: level as LowerLevel, date };
}

function classesOf(value: string): string[] {
  const names = value.replace(/\n$/, "").split("\n");
  for (const [i, name] of names.entries()) {
    const fault = runtimeClassFault(name);
    if (fault !== undefined) throw new Error(fault);
    if (names.indexOf(name) !== i) throw new Error(`${name} is named two times`);
  }
  return names;
}

/** Read the content of the record. A key, a version or a value that jr2 does not know throws, and the text names the
 * key: a record that jr2 cannot read is never taken for one that it knows. */
export function parseClusterRecord(configMap: {
  data?: Record<string, string>;
  binaryData?: Record<string, string>;
}): ClusterRecord {
  for (const key of Object.keys(configMap.binaryData ?? {})) throw new Error(`${JSON.stringify(key)} is a binary key`);
  const data = new Map(Object.entries(configMap.data ?? {}));
  const version = data.get("version");
  if (version !== CLUSTER_RECORD_VERSION) {
    throw new Error(
      `version is ${JSON.stringify(version ?? "")}; this jr2 reads version ${JSON.stringify(CLUSTER_RECORD_VERSION)}`,
    );
  }
  data.delete("version");
  const record = noClusterRecord();
  for (const [key, value] of data) {
    const requirement = key.startsWith("accepted.") ? key.slice("accepted.".length) : "";
    try {
      if (key === "runtimeClasses") record.runtimeClasses = classesOf(value);
      else if (isLowerable(requirement)) {
        Object.assign(record.accepted, { [requirement]: acceptedOf(requirement, value) });
      } else throw new Error("a key that this jr2 does not know");
    } catch (err) {
      throw new Error(`${key}: ${(err as Error).message}`, { cause: err });
    }
  }
  return record;
}

/** The `data` of the record. What {@link parseClusterRecord} refuses throws, so jr2 never writes such a record. */
export function clusterRecordData(record: ClusterRecord): Record<string, string> {
  const data: Record<string, string> = { version: CLUSTER_RECORD_VERSION };
  if (record.runtimeClasses.length > 0) data.runtimeClasses = record.runtimeClasses.join("\n");
  for (const [requirement, a] of Object.entries(record.accepted)) {
    if (a !== undefined) data[`accepted.${requirement}`] = `${a.level} ${a.date}`;
  }
  parseClusterRecord({ data });
  return data;
}

type Ctx = { context?: string };
type RecordObject = {
  metadata?: { resourceVersion?: string; labels?: Record<string, string>; annotations?: Record<string, string> };
  data?: Record<string, string>;
  binaryData?: Record<string, string>;
};

/** The name of the record's object, as a text says it. */
export const RECORD_OBJECT = `${OPERATOR_NAMESPACE}/${CLUSTER_RECORD}`;
const WHERE = `the ConfigMap ${RECORD_OBJECT}`;

async function readObject(kube: Pick<KubeAdmin, "listJson">, ctx: Ctx): Promise<RecordObject | undefined> {
  const got = await readConfigMap(kube, { namespace: OPERATOR_NAMESPACE, name: CLUSTER_RECORD, ...ctx });
  if (got === "missing") return undefined;
  if ("forbidden" in got) {
    throw new Error(
      `jr2 cannot read the cluster's record, ${WHERE} (${got.forbidden}). The cluster's admin grants the user of this ` +
        `command \`list\` on ConfigMaps in ${OPERATOR_NAMESPACE} (a Role and a RoleBinding), then run the command ` +
        "again (ADR-0089).",
    );
  }
  return got as RecordObject;
}

function recordOf(object: RecordObject | undefined): ClusterRecord {
  if (object === undefined) return noClusterRecord();
  try {
    return parseClusterRecord(object);
  } catch (err) {
    throw new Error(
      `the cluster's record, ${WHERE}, is not valid: ${(err as Error).message}. The cluster's admin corrects it, or ` +
        "deletes it and accepts the lower Levels again (ADR-0089).",
      { cause: err },
    );
  }
}

/** Read the cluster's record. Only an absent ConfigMap is a cluster with no record: a read that fails, or a record that
 * is not valid, throws. */
export async function readClusterRecord(kube: Pick<KubeAdmin, "listJson">, ctx: Ctx): Promise<ClusterRecord> {
  return recordOf(await readObject(kube, ctx));
}

/** How many times a write is tried when another command changes the object between the read and the write. */
export const WRITE_ROUNDS = 8;
/** Wait a random time before try number `round`, so that two writers do not stay in step. */
export const writeBackoff = async (round: number): Promise<void> => {
  if (round > 0) await sleep(Math.random() * 200 * round);
};

/**
 * Change the cluster's record: `change` gives the new record from the one that is there. The write names the
 * `resourceVersion` that it read (a create when the record is absent), so the change of another command between the read
 * and the write is never lost: `change` runs again on that one. It makes `jr2-system` when the cluster has none. A
 * change that changes nothing writes nothing. Gives the record as it is now.
 */
export async function updateClusterRecord(
  kube: Pick<KubeAdmin, "listJson" | "create" | "replace">,
  change: (record: ClusterRecord) => ClusterRecord,
  ctx: Ctx,
): Promise<ClusterRecord> {
  for (let round = 0; round < WRITE_ROUNDS; round++) {
    await writeBackoff(round);
    const object = await readObject(kube, ctx);
    const was = recordOf(object);
    const next = change(structuredClone(was));
    const data = clusterRecordData(next);
    if (JSON.stringify(data) === JSON.stringify(clusterRecordData(was))) return next;
    const { resourceVersion, labels, annotations } = object?.metadata ?? {};
    if (object !== undefined && resourceVersion === undefined) {
      throw new Error(`${WHERE} has no resourceVersion, so jr2 cannot write it with no loss (ADR-0089)`);
    }
    const manifest = JSON.stringify({
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: {
        name: CLUSTER_RECORD,
        namespace: OPERATOR_NAMESPACE,
        labels: { "app.kubernetes.io/managed-by": "jr2", ...labels },
        ...(annotations !== undefined ? { annotations } : {}),
        ...(resourceVersion !== undefined ? { resourceVersion } : {}),
      },
      data,
    });
    if (object === undefined) {
      const namespace = { apiVersion: "v1", kind: "Namespace", metadata: { name: OPERATOR_NAMESPACE } };
      await kube.create({ manifest: JSON.stringify(namespace), ...ctx });
      if ((await kube.create({ manifest, ...ctx })) === "created") return next;
    } else if ((await kube.replace({ manifest, ...ctx })) === "replaced") return next;
  }
  throw new Error(
    `the cluster's record, ${WHERE}, changed ${WRITE_ROUNDS} times between jr2's read of it and its write, so jr2 did ` +
      "not write it. Run this command again when the other one has ended (ADR-0089).",
  );
}
