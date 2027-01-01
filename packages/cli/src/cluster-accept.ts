// `jr2 cluster accept <requirement> <level>` (ADR-0089): the cluster's admin accepts a lower Level of a Requirement, and
// jr2 writes it into the cluster's record with the date. It is the one command that lowers a Requirement, and it asks,
// because the risk is of each Instance on the cluster. With the full Level (`kernel own`, `node-reach isolated`) it takes the
// lower Level back, and asks nothing: that lowers nothing. It proves nothing and changes no node.

import {
  CLUSTER_RECORD,
  isLowerable,
  LOWER_LEVELS,
  readClusterRecord,
  REQUIREMENTS,
  updateClusterRecord,
  type ClusterRecord,
  type LowerableRequirement,
  type LowerLevel,
} from "./converge/cluster-record.ts";
import { OPERATOR_NAMESPACE } from "./converge/deploy.ts";
import { PROVEN_LEVELS, QUERY_PROOF } from "./converge/proofs.ts";
import { LOWER_LEVEL_RISKS, REQUIREMENT_NAMES } from "./converge/requirements.ts";
import { ctxOf } from "./converge/short-pods.ts";
import type { KubeAdmin } from "./kube.ts";

/** The Level that two arguments name: a lower one, or `full` for the full Level of a Requirement that has a lower one.
 * Another one throws, with what the admin can accept. */
export function acceptedLevelOf(
  requirement: string,
  level: string,
): { requirement: LowerableRequirement; level: LowerLevel | "full" } {
  if (!isLowerable(requirement)) {
    const known = requirement === QUERY_PROOF || (REQUIREMENTS as readonly string[]).includes(requirement);
    throw new Error(
      `${known ? `the Requirement ${requirement} has the full Level only` : `${JSON.stringify(requirement)} is not a Requirement`}. ` +
        `The Requirements with a lower Level: ${Object.entries(LOWER_LEVELS)
          .map(([r, levels]) => `${r} (${levels.join(", ")})`)
          .join("; ")} (ADR-0089)`,
    );
  }
  const full = PROVEN_LEVELS[requirement][0];
  if (level === full) return { requirement, level: "full" };
  const levels: readonly string[] = LOWER_LEVELS[requirement];
  if (!levels.includes(level)) {
    throw new Error(
      `${JSON.stringify(level)} is not a Level of the Requirement ${requirement}. The lower Levels: ${levels.join(", ")}. The ` +
        `full Level ${full} takes a lower one back (ADR-0089)`,
    );
  }
  return { requirement, level: level as LowerLevel };
}

/** What a Sandbox can do on each node of the cluster with this Level. */
export const riskOf = (requirement: LowerableRequirement, level: LowerLevel): string =>
  (LOWER_LEVEL_RISKS[requirement] as Record<string, string>)[level]!;

/** The question of one lower Level: what it gives up, and for whom. */
export const acceptQuestion = (requirement: LowerableRequirement, level: LowerLevel): string =>
  `accept the Level ${level} of ${REQUIREMENT_NAMES[requirement]} for each Instance on this cluster? With it, ` +
  `${riskOf(requirement, level)} (ADR-0089)`;

/** Write one lower Level into the cluster's record, with the day of `now` in UTC. Gives the record. */
export async function acceptLevel(
  kube: Pick<KubeAdmin, "listJson" | "create" | "replace">,
  requirement: LowerableRequirement,
  level: LowerLevel,
  opts: { context?: string; now?: () => number },
): Promise<ClusterRecord> {
  const date = new Date((opts.now ?? Date.now)()).toISOString().slice(0, 10);
  return await updateClusterRecord(
    kube,
    (record) => ({ ...record, accepted: { ...record.accepted, [requirement]: { level, date } } }),
    ctxOf(opts.context),
  );
}

/** Run `jr2 cluster accept`. Returns the exit code. */
export async function clusterAccept(
  kube: Pick<KubeAdmin, "listJson" | "create" | "replace">,
  opts: {
    requirement: string;
    level: string;
    context?: string;
    confirm: (question: string) => Promise<boolean>;
    log: (line: string) => void;
    now?: () => number;
  },
): Promise<number> {
  const { requirement, level } = acceptedLevelOf(opts.requirement, opts.level);
  const was = (await readClusterRecord(kube, ctxOf(opts.context))).accepted[requirement];
  if (level === "full") {
    if (was === undefined) {
      opts.log(`cluster accept: the cluster's record accepts no lower Level of ${requirement}: nothing was changed`);
      return 0;
    }
    await updateClusterRecord(
      kube,
      (record) => {
        const { [requirement]: _, ...accepted } = record.accepted;
        return { ...record, accepted };
      },
      ctxOf(opts.context),
    );
    opts.log(
      `cluster accept: the cluster's record ${OPERATOR_NAMESPACE}/${CLUSTER_RECORD} no longer accepts the Level ` +
        `${was.level} of ${requirement}: a node needs the Proof of the Level ${opts.level}. The next jr2 up and ` +
        "jr2 cluster prove use it",
    );
    return 0;
  }
  if (was?.level === level) {
    opts.log(`cluster accept: the cluster's record accepts the Level ${level} of ${requirement} since ${was.date}`);
    return 0;
  }
  if (!(await opts.confirm(acceptQuestion(requirement, level)))) {
    opts.log("cluster accept: aborted — nothing was changed");
    return 1;
  }
  await acceptLevel(kube, requirement, level, opts);
  opts.log(
    `cluster accept: ${requirement} ${level} is in the cluster's record ${OPERATOR_NAMESPACE}/${CLUSTER_RECORD}` +
      `${was !== undefined ? `, in place of ${was.level}` : ""}. The next jr2 up and jr2 cluster prove use it`,
  );
  return 0;
}
