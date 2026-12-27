// What bare `jr2 status` reports about the Instance (ADR-0009, ADR-0051, ADR-0069, ADR-0089), read with
// the kube credentials of the person who runs it: kube RBAC is the gate. The Orchestrator is asked one
// thing only, the open `GET /assembly`, and a failed ask is one line; everything else comes from the
// cluster, so the report works while the Orchestrator is down.
//
//   - the report of the Requirements that the last converge gave, with its time, from the annotation of the
//     Orchestrator's Deployment (`deployedRequirements`, ADR-0089): it runs no Trial and reads no node;
//   - the operator: its version label and whether it is ready, in `jr2-system`;
//   - the Instance Custodian (ADR-0031): converged or not, and ready or not;
//   - the Repo cache (ADR-0051): each Repo that it knows, with its last fetch or git's own error, from
//     `instance-cache status` run in its pod by `kubectl exec`. The Orchestrator has no way to the
//     cache, and the cache has no Role.
//
// What the cache's program prints is hostile data: the cache runs git against remotes that a run's
// input can name. Each line is read by its shape, each text is cut and has no control character, and a
// line that is not one is left out.

import { OPERATOR_DEPLOYMENT, OPERATOR_NAMESPACE, LABEL_VERSION, deployedRequirements } from "./converge/deploy.ts";
import type { RequirementsReport } from "./converge/deploy.ts";
import { INSTANCE_CUSTODIAN } from "./converge/instance-custodian.ts";
import { ORCHESTRATOR_SERVICE, type KubeAdmin } from "./kube.ts";
import { REPO_CACHE } from "./converge/repo-cache.ts";

/** The argv of `status` in the cache's container: one JSON line for each Repo that it knows. */
export const repoCacheStatusArgv: readonly string[] = ["/manager", "instance-cache", "status"];
/** The cache's one pod (a StatefulSet of one replica) and its container. */
export const REPO_CACHE_POD = `${REPO_CACHE}-0`;
export const REPO_CACHE_CONTAINER = "cache";

/** One Repo that the cache knows (`StatusLine` of packages/operator/internal/instancecache). */
export type CacheRepo = {
  identity: string;
  url: string;
  key?: string;
  bound: boolean;
  /** The bare repository is on the cache's volume. */
  present: boolean;
  lastFetched?: string;
  lastAttempt?: string;
  lastServed?: string;
  lastError?: string;
};

/** A text of the cache's output, safe to print: one line, cut, no control character. */
function text(v: unknown, max = 512): string | undefined {
  if (typeof v !== "string") return undefined;
  return v.slice(0, max).replace(/[\u0000-\u001f\u007f-\u009f]/g, "�");
}
/** A time of the cache's output: a string that parses as a time, else absent. */
const time = (v: unknown): string | undefined => {
  const s = text(v, 64);
  return s !== undefined && Number.isFinite(Date.parse(s)) ? s : undefined;
};

/** The lines of `instance-cache status`, read by their shape. At most 4096 lines. */
export function cacheStatusLines(output: string): CacheRepo[] {
  const out: CacheRepo[] = [];
  for (const line of output.split("\n").slice(0, 4096)) {
    let v: unknown;
    try {
      v = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof v !== "object" || v === null || Array.isArray(v)) continue;
    const r = v as Record<string, unknown>;
    const identity = text(r["identity"]);
    const url = text(r["url"]);
    if (!identity || url === undefined) continue;
    const key = text(r["key"], 64);
    const lastFetched = time(r["lastFetched"]);
    const lastAttempt = time(r["lastAttempt"]);
    const lastServed = time(r["lastServed"]);
    const lastError = text(r["lastError"], 2048);
    out.push({
      identity,
      url,
      ...(key ? { key } : {}),
      bound: r["bound"] === true,
      present: r["present"] === true,
      ...(lastFetched ? { lastFetched } : {}),
      ...(lastAttempt ? { lastAttempt } : {}),
      ...(lastServed ? { lastServed } : {}),
      ...(lastError ? { lastError } : {}),
    });
  }
  return out;
}

/** A workload as the report says it: absent, or its ready count of its replicas. */
export type WorkloadState = { deployed: false } | { deployed: true; ready: number; replicas: number; version?: string };

/** The cluster's half of the report. */
export type ClusterReport = {
  /** The report of the Requirements of the last converge, or null when no converge recorded one. */
  requirements: RequirementsReport | null;
  operator: WorkloadState;
  instanceCustodian: WorkloadState;
  repoCache: { deployed: false } | { deployed: true; repos: CacheRepo[] } | { deployed: true; error: string };
};

type Workload = {
  metadata: { labels?: Record<string, string> };
  spec?: { replicas?: unknown };
  status?: { readyReplicas?: unknown };
};

const count = (v: unknown, fallback: number): number =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : fallback;

function workloadState(w: Workload | undefined): WorkloadState {
  if (w === undefined) return { deployed: false };
  const version = text(w.metadata.labels?.[LABEL_VERSION], 64);
  return {
    deployed: true,
    ready: count(w.status?.readyReplicas, 0),
    replicas: count(w.spec?.replicas, 1),
    ...(version ? { version } : {}),
  };
}

/** Read the cluster's half. A read that fails is the reason in the report, never a failed verb: a
 * report is not a failure of the asking (ADR-0009). */
export async function readClusterReport(
  kube: KubeAdmin,
  where: { namespace: string; context?: string },
): Promise<ClusterReport> {
  const ctx = where.context ? { context: where.context } : {};
  const ns = { namespace: where.namespace, ...ctx };
  const [orch, operator, custodian, cache] = await Promise.all([
    kube.getJson({ kind: "deployment", name: ORCHESTRATOR_SERVICE, ...ns }),
    kube.getJson<Workload>({ kind: "deployment", name: OPERATOR_DEPLOYMENT, namespace: OPERATOR_NAMESPACE, ...ctx }),
    kube.getJson<Workload>({ kind: "statefulset", name: INSTANCE_CUSTODIAN, ...ns }),
    kube.getJson<Workload>({ kind: "statefulset", name: REPO_CACHE, ...ns }),
  ]);
  const said = deployedRequirements(orch);
  const requirements =
    said === undefined ? null : { at: text(said.at, 64)!, lines: said.lines.map((l) => text(l, 4096)!) };
  let repoCache: ClusterReport["repoCache"] = { deployed: false };
  if (cache !== undefined) {
    try {
      const res = await kube.execIn({
        ...ns,
        pod: REPO_CACHE_POD,
        container: REPO_CACHE_CONTAINER,
        argv: repoCacheStatusArgv,
        timeoutSeconds: 30,
      });
      repoCache =
        res.code === 0
          ? { deployed: true, repos: cacheStatusLines(res.stdout) }
          : {
              deployed: true,
              error: `instance-cache status exited ${res.code}: ${text(res.stderr.trim().split("\n").pop() ?? "") ?? ""}`,
            };
    } catch (e) {
      repoCache = { deployed: true, error: text((e as Error).message) ?? "kubectl exec failed" };
    }
  }
  return {
    requirements,
    operator: workloadState(operator),
    instanceCustodian: workloadState(custodian),
    repoCache,
  };
}

const workloadLine = (what: string, w: WorkloadState, absent: string): string =>
  w.deployed
    ? `${what}: ${w.ready >= w.replicas && w.replicas > 0 ? "ready" : `not ready (${w.ready}/${w.replicas})`}` +
      `${w.version ? `, v${w.version}` : ""}\n`
    : `${what}: ${absent}\n`;

/** The cluster's half as lines: the Requirements of the last converge, the operator, the Instance Custodian, then one
 * line per Repo of the cache, and the hint for the Repos that do not fetch. */
export function renderClusterReport(r: ClusterReport): string {
  let out =
    r.requirements === null
      ? "requirements: unknown — no converge recorded them on the Orchestrator's Deployment; jr2 up does (ADR-0089)\n"
      : `requirements of the last converge, ${r.requirements.at} (jr2 up tries them again):\n` +
        r.requirements.lines.map((l) => `${l}\n`).join("");
  out += workloadLine("operator", r.operator, `not installed in ${OPERATOR_NAMESPACE} — jr2 up installs it`);
  out += workloadLine(
    "Instance Custodian",
    r.instanceCustodian,
    "none — no Agent of this Instance runs with no Workspace (ADR-0031)",
  );
  if (!r.repoCache.deployed) {
    out += "repo cache: none — no registered Machine composes a Sandbox (ADR-0051)\n";
    return out;
  }
  if ("error" in r.repoCache) {
    out += `repo cache: not read — ${r.repoCache.error}\n`;
    return out;
  }
  const repos = r.repoCache.repos;
  out += `repo cache: ${repos.length} Repo${repos.length === 1 ? "" : "s"}\n`;
  let failing = 0;
  for (const repo of repos) {
    const head = `  repo ${repo.identity} (${repo.url})${repo.bound ? "  bound" : ""}`;
    if (repo.lastError !== undefined) {
      failing++;
      out += `${head}: ${repo.present ? "stale" : "absent"} — ${repo.lastError}\n`;
    } else if (repo.lastFetched !== undefined) {
      out += `${head}: fetched ${repo.lastFetched}\n`;
    } else {
      out += `${head}: known, not yet fetched\n`;
    }
  }
  if (failing) {
    out +=
      "a Repo that does not fetch degrades that Repo alone: register the deploy key with your git host, or fix the " +
      "url or the git.credentials entry; the next fetch tries again (ADR-0047, ADR-0051).\n" +
      "stale: an attach proceeds on what the cache holds; absent: a clone of it fails at provision.\n";
  }
  return out;
}
