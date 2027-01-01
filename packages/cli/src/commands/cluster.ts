// `jr2 cluster …` (ADR-0089, ADR-0085, ADR-0019): what a cluster needs for jr2, apart from any Instance. `init` prepares
// a cluster (`cluster-init.ts`), `prove` runs the Trials and writes the Proofs (`cluster-prove.ts`), `accept` accepts a
// lower Level of a Requirement (`cluster-accept.ts`), and `remove` removes each part of jr2 that belongs to the cluster
// (`cluster-remove-all.ts`), Kata alone from some nodes, or a RuntimeClass from the cluster's record (`cluster-remove.ts`).

import { pnpmDockerBuild } from "../converge/build.ts";
import { clusterAccept, acceptedLevelOf } from "../cluster-accept.ts";
import { runtimeClassFault } from "../converge/cluster-record.ts";
import { trialImageSource } from "../cluster-images.ts";
import { clusterInit } from "../cluster-init.ts";
import { clusterProve } from "../cluster-prove.ts";
import { awaitKataPodsGone, clusterForget, kataPodsRefusal, newerKata, removeKata } from "../cluster-remove.ts";
import { clusterRemove } from "../cluster-remove-all.ts";
import { KATA_STAYS } from "../converge/kata-install.ts";
import { isVmm, type Vmm, VMMS } from "../converge/kata-vmm.ts";
import type { NodeObject } from "../converge/nodes.ts";
import { sweepImages } from "../converge/sweep.ts";
import { kubectlAdmin } from "../kube.ts";
import { activity, confirmOrBail, type Io } from "../output.ts";
import { commandNamed, parseCommand, renderCommand } from "../command-table.ts";

const SUBCOMMANDS = ["cluster init", "cluster prove", "cluster accept", "cluster remove"] as const;
type ClusterCommand = (typeof SUBCOMMANDS)[number];

export async function cluster(args: string[], io: Io): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === "init") return await init(rest, io);
  if (sub === "prove") return await prove(rest, io);
  if (sub === "accept") return await accept(rest, io);
  if (sub === "remove") return await remove(rest, io);
  activity(io, sub === undefined ? "jr2 cluster: no subcommand" : `unknown cluster subcommand: ${sub}`);
  for (const name of SUBCOMMANDS) activity(io, renderCommand(commandNamed(name)));
  return 2;
}

async function target(io: Io, values: { context?: unknown }) {
  const kube = io.kubeAdmin ?? kubectlAdmin;
  const context = (values.context as string | undefined) ?? (await kube.context());
  if (!context) throw new Error("no kube context — no cluster to set up");
  return { kube, context, ctx: values.context ? { context: values.context as string } : {} };
}

function usage(io: Io, name: ClusterCommand, why: string): number {
  activity(io, `jr2 ${name}: ${why}`);
  activity(io, renderCommand(commandNamed(name)));
  return 2;
}

const registryOf = (value: unknown): { kitRegistry?: string } =>
  typeof value === "string" ? { kitRegistry: value.replace(/\/+$/, "") } : {};

/** The label selector of `-l`. An empty one selects each node for `kubectl`, and a flag with no value is one that a
 * script lost: each is a refusal, never a run on the whole cluster. */
function selectorOf(value: unknown): { selector?: string } {
  if (value === undefined) return {};
  if (typeof value !== "string" || value.trim() === "")
    throw new Error("-l needs a label selector, such as -l pool=sandboxes");
  return { selector: value };
}

/** The names of `--runtime-class`, in their order. `no_runtime_class` is one: the record's entry for the cluster's default
 * runtime. A name that the cluster's record could not hold is refused here, before the cluster is read, and so is a flag
 * with no value, one that a script lost. */
function runtimeClassesOf(given: ReadonlyArray<string | boolean> | undefined): { runtimeClasses?: string[] } {
  if (given === undefined) return {};
  const names = given.map((name) => {
    if (typeof name !== "string" || name === "") throw new Error("--runtime-class needs the name of a RuntimeClass");
    const fault = runtimeClassFault(name);
    if (fault !== undefined) throw new Error(`--runtime-class: ${fault} (ADR-0089)`);
    return name;
  });
  const twice = names.find((n, i) => names.indexOf(n) !== i);
  if (twice !== undefined) throw new Error(`--runtime-class names ${twice} two times: name it one time`);
  return { runtimeClasses: names };
}

/** The VMM of `--vmm`. */
function vmmFlagOf(value: unknown, runtimeClasses: readonly string[] | undefined): { vmm?: Vmm } {
  if (value === undefined) return {};
  if (!isVmm(value)) throw new Error(`--vmm needs ${VMMS.join(" or ")} (got ${JSON.stringify(value)})`);
  if (runtimeClasses !== undefined) {
    throw new Error(
      "--vmm chooses the VMM of the Kata that jr2 installs, and with --runtime-class jr2 installs none: give one of the " +
        "two (ADR-0085)",
    );
  }
  return { vmm: value };
}

/** Where the images of the command's pods come from. A checkout against a context that is not kind is refused here,
 * before any change. */
const images = async (io: Io, context: string, kitRegistry: { kitRegistry?: string }) =>
  await trialImageSource({
    build: io.build ?? pnpmDockerBuild,
    ...(io.kitDir ? { kitDir: io.kitDir } : {}),
    context,
    ...kitRegistry,
    log: (line) => activity(io, line),
  });

async function init(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parseCommand("cluster init", args);
  if (positionals.length > 0) return usage(io, "cluster init", `takes no argument (got ${positionals.join(" ")})`);
  const selector = selectorOf(values.selector);
  const runtimeClasses = runtimeClassesOf(values["runtime-class"]);
  const vmm = vmmFlagOf(values.vmm, runtimeClasses.runtimeClasses);
  const { kube, context, ctx } = await target(io, values);
  activity(io, `jr2 cluster init — context ${context}`);
  const kitRegistry = registryOf(values["kit-registry"]);
  // `--yes` answers the question of the plan alone. A lower Level needs a person, or `jr2 cluster accept`.
  const person = values.yes !== true && (io.confirm !== undefined || process.stdin.isTTY);
  return await clusterInit(kube, {
    ...ctx,
    ...selector,
    ...runtimeClasses,
    ...vmm,
    ...kitRegistry,
    images: await images(io, context, kitRegistry),
    confirm: async (question) => values.yes === true || (await confirmOrBail(io, `${question} (context ${context})`)),
    ...(person ? { accept: async (question) => await confirmOrBail(io, `${question} (context ${context})`) } : {}),
    log: (line) => activity(io, line),
  });
}

async function prove(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parseCommand("cluster prove", args);
  if (positionals.length > 0) return usage(io, "cluster prove", `takes no argument (got ${positionals.join(" ")})`);
  const selector = selectorOf(values.selector);
  const { kube, context, ctx } = await target(io, values);
  activity(io, `jr2 cluster prove — context ${context}`);
  const kitRegistry = registryOf(values["kit-registry"]);
  return await clusterProve(kube, {
    ...ctx,
    ...selector,
    images: await images(io, context, kitRegistry),
    log: (line) => activity(io, line),
  });
}

async function accept(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parseCommand("cluster accept", args);
  const [requirement, level, ...more] = positionals;
  if (requirement === undefined || level === undefined || more.length > 0) {
    return usage(io, "cluster accept", "takes a Requirement and a Level of it");
  }
  // The names are judged before the cluster is read, so a wrong one is the same refusal with no cluster.
  acceptedLevelOf(requirement, level);
  const { kube, context, ctx } = await target(io, values);
  activity(io, `jr2 cluster accept — context ${context}`);
  return await clusterAccept(kube, {
    ...ctx,
    requirement,
    level,
    confirm: async (question) => {
      if (values.yes === true) {
        activity(io, question);
        return true;
      }
      return await confirmOrBail(io, `${question} (context ${context})`);
    },
    log: (line) => activity(io, line),
  });
}

async function remove(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parseCommand("cluster remove", args);
  if (positionals.length > 0) return usage(io, "cluster remove", `takes no argument (got ${positionals.join(" ")})`);
  const { selector } = selectorOf(values.selector);
  const { runtimeClasses } = runtimeClassesOf(values["runtime-class"]);
  const keepKata = values["keep-kata"] === true;
  if (keepKata && (selector !== undefined || runtimeClasses !== undefined)) {
    throw new Error(
      "--keep-kata is of the removal of the whole cluster: -l removes Kata alone, and --runtime-class removes no runtime, " +
        "so give neither with it (ADR-0019)",
    );
  }
  if (runtimeClasses !== undefined) return await forget(io, values, runtimeClasses);
  if (selector !== undefined) return await removeFrom(io, values, selector);
  const { kube, context, ctx } = await target(io, values);
  return await clusterRemove(kube, {
    contextName: context,
    ...ctx,
    ...registryOf(values["kit-registry"]),
    keepKata,
    confirm: async (question) => values.yes === true || (await confirmOrBail(io, question)),
    sweep: async () => void (await sweepImages({ io, build: io.build ?? pnpmDockerBuild, kube, context, ctx })),
    log: (line) => activity(io, line),
  });
}

/** `jr2 cluster remove -l`: jr2's Kata, from the nodes of the selector, and nothing else of the cluster. An Instance can be
 * there, so the pods that use Kata on those nodes are the whole guard. */
async function removeFrom(
  io: Io,
  values: { context?: unknown; yes?: unknown; "kit-registry"?: unknown },
  selector: string,
): Promise<number> {
  const { kube, context, ctx } = await target(io, values);
  const refused = async (why: string): Promise<number> => {
    activity(io, `refusing: ${why}. Nothing was changed.`);
    return 1;
  };
  const newer = await newerKata(kube, ctx);
  if (newer !== undefined) return await refused(newer);
  const nodes = (await kube.listJson<NodeObject>({ kind: "node", selector, ...ctx })).map((n) => n.metadata.name);
  const using = await awaitKataPodsGone(kube, { nodes, ...ctx });
  if (using.length > 0) return await refused(kataPodsRefusal(using));
  const ok =
    values.yes === true ||
    (await confirmOrBail(
      io,
      `remove the Kata Containers that jr2 cluster init installed on context ${context} from the nodes that ${selector} ` +
        `selects (${nodes.join(", ") || "none"}), by kata-deploy's cleanup? It takes jr2's Proofs of it off each such node, ` +
        `and restarts containerd there. ${KATA_STAYS} (ADR-0085)`,
    ));
  if (!ok) {
    activity(io, "cluster remove: aborted — nothing was changed");
    return 1;
  }
  const code = await removeKata(kube, {
    ...registryOf(values["kit-registry"]),
    selector,
    ...ctx,
    log: (line) => activity(io, line),
  });
  if (code === 0) activity(io, "cluster remove: done");
  return code;
}

/** `jr2 cluster remove --runtime-class`: the record is of the whole cluster, so the name goes for each node or for none. */
async function forget(
  io: Io,
  values: { context?: unknown; yes?: unknown; selector?: unknown; "kit-registry"?: unknown },
  runtimeClasses: readonly string[],
): Promise<number> {
  if (values.selector !== undefined || values["kit-registry"] !== undefined) {
    throw new Error(
      "--runtime-class takes the name out of the cluster's record, which is of each node, and removes no runtime, so it " +
        "takes no -l and no --kit-registry (ADR-0089)",
    );
  }
  const { kube, context, ctx } = await target(io, values);
  const ok =
    values.yes === true ||
    (await confirmOrBail(
      io,
      `take the RuntimeClass ${runtimeClasses.join(", ")} out of the cluster's record on context ${context}, and jr2's ` +
        "Proofs of it off each node? No new Sandbox uses it then, and each live one continues until it ends. jr2 removes " +
        "no runtime and no RuntimeClass (ADR-0089)",
    ));
  if (!ok) {
    activity(io, "cluster remove: aborted — nothing was changed");
    return 1;
  }
  return await clusterForget(kube, { ...ctx, runtimeClasses, log: (line) => activity(io, line) });
}
