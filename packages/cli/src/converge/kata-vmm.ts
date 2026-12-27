// The virtual machine monitor (VMM) of jr2's Kata (ADR-0085). It follows from the architecture of the node: Cloud
// Hypervisor on amd64, because a guest does not reach the vsock listeners of its node there, and QEMU on each other
// architecture, where no released Kata has Cloud Hypervisor. `jr2 cluster init --vmm qemu` gives each node QEMU.
//
// The handler and the RuntimeClass have one name for the two, `kata-jr2`, so a Sandbox and the cluster's record know no
// VMM. What the install has is on jr2's own RuntimeClass alone, in the annotation `jr2.dev/kata-vmm` beside
// `jr2.dev/kata`: `qemu` after `--vmm qemu`, and no annotation when the architecture decides. A later `jr2 cluster init`
// with no `--vmm` keeps it.

import type { NodeObject, RuntimeClassObject } from "./nodes.ts";

export const VMMS = ["cloud-hypervisor", "qemu"] as const;
export type Vmm = (typeof VMMS)[number];

/** The annotation of jr2's RuntimeClass that names the VMM that `--vmm` forced. */
export const KATA_VMM_ANNOTATION = "jr2.dev/kata-vmm";
/** The architecture where jr2's Kata has Cloud Hypervisor. */
const CLOUD_HYPERVISOR_ARCH = "amd64";

const NAMES: Record<Vmm, string> = { "cloud-hypervisor": "Cloud Hypervisor", qemu: "QEMU" };
export const vmmName = (vmm: Vmm): string => NAMES[vmm];

export const isVmm = (value: unknown): value is Vmm => VMMS.some((v) => v === value);

const archOf = (n: NodeObject): string | undefined => n.status?.nodeInfo?.architecture;

/** The VMM of jr2's Kata on a node. `forced` is the one that the install gives each node. */
export const vmmOf = (n: NodeObject, forced: "qemu" | undefined): Vmm =>
  forced ?? (archOf(n) === CLOUD_HYPERVISOR_ARCH ? "cloud-hypervisor" : "qemu");

/** The VMM that jr2's install gives each node, read from jr2's RuntimeClass. Undefined: the architecture decides. A value
 * that this CLI does not know throws: jr2 then cannot tell what the nodes have. */
export function forcedVmm(rc: RuntimeClassObject | undefined): "qemu" | undefined {
  const value = rc?.metadata.annotations?.[KATA_VMM_ANNOTATION];
  if (value === undefined || value === "qemu") return value;
  throw new Error(
    `kata: the RuntimeClass ${rc!.metadata.name} has the annotation ${KATA_VMM_ANNOTATION}=${JSON.stringify(value)}, ` +
      "which this version of jr2 does not know. Run `jr2 cluster init` with --vmm, which writes it again (ADR-0085).",
  );
}

/** The VMM that a run of `jr2 cluster init` gives each node: the flag, or with no flag what the install has.
 * `--vmm cloud-hypervisor` is the choice by architecture on nodes that all have it, and a refusal when one does not. */
export function chosenVmm(
  flag: Vmm | undefined,
  installed: RuntimeClassObject | undefined,
  nodes: readonly NodeObject[],
): "qemu" | undefined {
  if (flag === undefined) return forcedVmm(installed);
  if (flag === "qemu") return "qemu";
  const without = nodes.filter((n) => archOf(n) !== CLOUD_HYPERVISOR_ARCH);
  if (without.length === 0) return undefined;
  throw new Error(
    `cluster init: --vmm cloud-hypervisor: ${without.map((n) => `${n.metadata.name} (${archOf(n) ?? "no architecture"})`).join(", ")} ` +
      `cannot have it: no released Kata Containers has Cloud Hypervisor on an architecture other than ` +
      `${CLOUD_HYPERVISOR_ARCH}. With no --vmm, jr2's Kata has Cloud Hypervisor on each ${CLOUD_HYPERVISOR_ARCH} node and ` +
      "QEMU on each other node; an install with --vmm qemu keeps QEMU until jr2 cluster remove (ADR-0085). Nothing was " +
      "applied.",
  );
}

/** The version of an install: the version of the manifest, and the VMM that the install forced, because an install of
 * another VMM is another install. */
export const installVersion = (version: string, forced: "qemu" | undefined): string =>
  forced === undefined ? version : `${version}-${forced}`;

/** The nodes of each VMM, as a person reads them: `Cloud Hypervisor on a, b; QEMU on c`. */
export const vmmLine = (nodes: readonly string[], vmms: Readonly<Record<string, Vmm>>): string =>
  VMMS.map((vmm) => ({ vmm, on: nodes.filter((n) => vmms[n] === vmm) }))
    .filter((g) => g.on.length > 0)
    .map((g) => `${vmmName(g.vmm)} on ${g.on.join(", ")}`)
    .join("; ");
