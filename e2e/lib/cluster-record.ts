// What the @kind and @model tiers need of the cluster's record (ADR-0089), `jr2-system/jr2-cluster`. The recipe that
// makes the cluster accepts each lower Level that the cluster needs, as the owner of that cluster (justfile,
// `e2e-kind-up` and `e2e-kind-nokvm-up`; `e2e-kind-gvisor-up` accepts none). No step accepts one: a step that did would
// lower a cluster that a person did not lower. So the step that converges reads the record first, and names the recipe
// when something is missing: a converge refused for a Level says less about the cause.

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

/** The kind cluster whose node has no KVM (`just e2e-kind-nokvm-up`). */
const NO_KVM = "jr2-nokvm";
/** The kind cluster with a runtime that jr2 did not install (`just e2e-kind-gvisor-up`). Its record names that one
 * RuntimeClass and accepts no lower Level. */
const FOREIGN = "jr2-gvisor";
export const FOREIGN_CLASS = "gvisor";

/** The annotation of jr2's RuntimeClass that `jr2 cluster init --vmm qemu` writes (ADR-0085). */
const VMM_ANNOTATION = "jr2.dev/kata-vmm";

/** The `data` of the cluster's record, or undefined when the cluster has none. */
export type RecordData = Record<string, string> | undefined;

/** The Level that the record accepts for a Requirement, with its date, or undefined when it accepts none. */
export function acceptedOf(data: RecordData, requirement: string): { level: string; date: string } | undefined {
  const [level, date] = (data?.[`accepted.${requirement}`] ?? "").split(" ");
  return level && date ? { level, date } : undefined;
}

/** Why the tier cannot converge on the cluster of this kube context, with the recipe to run, or undefined when it can.
 * `qemu`: jr2's Kata has QEMU on a node, whose guest reaches the node, so the record must accept that. With Cloud
 * Hypervisor alone it must not: the Trial of "node reach" passes there, and an accepted Level would hide a failure. */
export function missingInRecord(context: string, data: RecordData, qemu = false): string | undefined {
  const cluster = context.replace(/^kind-/, "");
  if (cluster === FOREIGN) {
    const accepts = Object.keys(data ?? {}).filter((k) => k.startsWith("accepted."));
    if (data?.runtimeClasses === FOREIGN_CLASS && accepts.length === 0) return undefined;
    return (
      `the record jr2-system/jr2-cluster of the cluster ${cluster} is not the tier's: it must name the RuntimeClass ` +
      `${FOREIGN_CLASS} alone and accept no lower Level (ADR-0089). Run \`just e2e-kind-gvisor-down\` and ` +
      "`just e2e-kind-gvisor-up`, and then this scenario again"
    );
  }
  const noKvm = cluster === NO_KVM;
  const lacks: string[] = [];
  if (data === undefined) lacks.push("there is none");
  else {
    if (!noKvm && !(data.runtimeClasses ?? "").split("\n").includes("kata-jr2")) {
      lacks.push("it does not name the RuntimeClass kata-jr2");
    }
    if (noKvm && acceptedOf(data, "kernel")?.level !== "node")
      lacks.push("it does not accept the Level node of kernel");
    const reach = acceptedOf(data, "node-reach")?.level;
    if ((noKvm || qemu) && reach !== "open") lacks.push("it does not accept the Level open of node-reach");
    if (!noKvm && !qemu && reach !== undefined) {
      lacks.push(`it accepts the Level ${reach} of node-reach, and jr2's Kata needs none on this cluster`);
    }
  }
  if (lacks.length === 0) return undefined;
  const recipe = noKvm
    ? "just e2e-kind-nokvm-up"
    : cluster === "jr2"
      ? "just e2e-kind-up"
      : `just cluster=${cluster} e2e-kind-up`;
  return (
    `the record jr2-system/jr2-cluster of the cluster ${cluster} is not the tier's: ${lacks.join(", and ")} ` +
    `(ADR-0089). Run \`${recipe}\`, which writes it, and then this scenario again`
  );
}

/** The record of the cluster that the current kube context names. A read that fails throws: it is never "no record". */
export async function readRecordData(): Promise<RecordData> {
  const args = ["get", "configmap", "jr2-cluster", "-n", "jr2-system", "--ignore-not-found", "-o", "json"];
  const { stdout } = await exec("kubectl", args);
  return stdout.trim() === "" ? undefined : ((JSON.parse(stdout) as { data?: Record<string, string> }).data ?? {});
}

/** Whether the Kata that jr2 installed runs QEMU on a node of the cluster: `--vmm qemu` forced it, or the node is not
 * amd64 (ADR-0085). A read that fails throws. */
export async function kataOnQemu(): Promise<boolean> {
  const read = async (...args: string[]) => (await exec("kubectl", ["get", ...args])).stdout.trim();
  const rc = await read("runtimeclass", "kata-jr2", "--ignore-not-found", "-o", "json");
  if (rc === "") return false;
  const { metadata } = JSON.parse(rc) as { metadata: { annotations?: Record<string, string> } };
  if (metadata.annotations?.[VMM_ANNOTATION] === "qemu") return true;
  const { items } = JSON.parse(await read("nodes", "-l", "katacontainers.io/kata-runtime=true", "-o", "json")) as {
    items: Array<{ status?: { nodeInfo?: { architecture?: string } } }>;
  };
  // A node with no architecture is the stand-in of a scenario (`kind-requirements.steps.ts`): jr2 installed no Kata there.
  const architectures = items.map((n) => n.status?.nodeInfo?.architecture ?? "").filter((a) => a !== "");
  return architectures.some((a) => a !== "amd64");
}

/** Fail, with the recipe's name, when the cluster's record is not the one that the tier needs. */
export async function requireTierRecord(): Promise<void> {
  const context = (await exec("kubectl", ["config", "current-context"])).stdout.trim();
  const missing = missingInRecord(context, await readRecordData(), await kataOnQemu());
  if (missing !== undefined) throw new Error(missing);
}
