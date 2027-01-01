// The one Instance that the @kind scenarios of a worker share (ADR-0010). A converge into a fresh
// namespace is most of the time of a scenario, so a worker converges one time, and each later
// scenario takes that Instance over. What makes that safe is here:
//
//   - The unit of isolation inside the Instance is the RUN: a step finds its Sandboxes, its Commands
//     and its logs by the run's id.
//   - After a scenario that passed, the Instance goes back to rest (`rest`): each live run is
//     cancelled, each Workspace goes with its pods (also one that jr2 keeps for inspection after its
//     run failed, ADR-0025), each query pod and each script pod that a Workspace took goes too, and the namespace holds the objects that it held
//     after the converge, no more and no fewer.
//   - An Instance that does not get back to rest, or whose scenario failed, is thrown away, and the
//     next scenario converges a new one. So a fault of one scenario costs one converge, and never the
//     result of another scenario.
//
// A scenario that changes the Instance in a way that the next one cannot use, or that needs another
// converge than the shared one, has the tag `@own-instance` and converges its own. One that writes a
// Secret again through the product, and leaves the Instance whole, says so (`E2EWorld.keepSecrets`).

import { setTimeout as sleep } from "node:timers/promises";
import type { JR2Client } from "@jr2/cli";
import { SANDBOX_KIND } from "./sandbox-cr.ts";

export type Kubectl = (args: string[]) => Promise<string>;

/** How long an Instance has to get back to rest. A Custodian's drain is a few seconds; one that
 * takes this long is a fault that the next scenario must not wait for. */
const REST_MS = 60_000;

/** The kinds whose objects a scenario can leave behind. Not pods: a pod that came back has another
 * name, so pods are waited for, and not compared. */
const KEPT_KINDS =
  "secrets,configmaps,services,networkpolicies,resourcequotas,deployments.apps,statefulsets.apps,persistentvolumeclaims";
/** What a run brings, and what goes with it. */
const RUN_KINDS = `workspaces.jr2.dev,commands.jr2.dev,${SANDBOX_KIND}`;
/** The asks for a script pod and for a query pod (ADR-0090). A run brings one too, but for the ready script pods of the
 * Instance's pool, which stay. */
const FUNCTIONS = "functions.jr2.dev";

/** The objects of the namespace that a converge made. A Secret and a ConfigMap come with their
 * resource version, because their content is the Instance's configuration: one that a scenario
 * wrote again is a change. The version of any other object moves with its status. */
export async function objectsOf(kubectl: Kubectl): Promise<string[]> {
  const columns = "KIND:.kind,NAME:.metadata.name,VERSION:.metadata.resourceVersion";
  const rows = await kubectl(["get", KEPT_KINDS, "--no-headers", "-o", `custom-columns=${columns}`]);
  return rows
    .split("\n")
    .filter(Boolean)
    .map((row) => {
      const [kind = "", name = "", version = ""] = row.trim().split(/\s+/);
      return kind === "Secret" || kind === "ConfigMap" ? `${kind}/${name}@${version}` : `${kind}/${name}`;
    });
}

/** Bring the Instance back to rest. The answer is why it did not get there, or `undefined`. */
export async function rest(kubectl: Kubectl, client: JR2Client, made: readonly string[]): Promise<string | undefined> {
  const deadline = Date.now() + REST_MS;
  for (const run of await client.allRuns({ status: "live" })) {
    // A run that ended between the list and the event refuses it. The loop below judges the outcome.
    await client.send(run.runId, { type: "CANCEL" }).catch(() => {});
  }
  for (;;) {
    const live = await client.allRuns({ status: "live" });
    const left = (await kubectl(["get", RUN_KINDS, "-o", "name"])).split("\n").filter(Boolean);
    const functions = JSON.parse(await kubectl(["get", FUNCTIONS, "-o", "json"])) as { items: FunctionObject[] };
    const pool = functions.items.filter(isReadyPod).map((f) => f.metadata.name);
    left.push(...functions.items.filter((f) => !isReadyPod(f)).map((f) => `${FUNCTIONS}/${f.metadata.name}`));
    const pods = JSON.parse(await kubectl(["get", "pods", "-o", "json"])) as { items: Pod[] };
    const busy = pods.items.filter((p) => !atRest(p, pool)).map((p) => p.metadata.name);
    const now = await objectsOf(kubectl);
    const changed = [
      ...now.filter((o) => !made.includes(o)).map((o) => `${o} is new`),
      ...made.filter((o) => !now.includes(o)).map((o) => `${o} is gone`),
    ];
    if (live.length === 0 && left.length === 0 && busy.length === 0 && changed.length === 0) return undefined;
    const why = [
      ...live.map((r) => `run ${r.runId} is live`),
      ...left.map((o) => `${o} is there`),
      ...busy.map((p) => `pod ${p} is not at rest`),
      ...changed,
    ].join("; ");
    if (Date.now() > deadline) return why;
    if (live.length === 0 && left.length > 0) {
      await kubectl(["delete", "workspaces.jr2.dev", "--all", "--wait=false"]);
    }
    await sleep(250);
  }
}

type Pod = {
  metadata: { name: string; deletionTimestamp?: string; ownerReferences?: Array<{ kind?: string; name: string }> };
  status?: { conditions?: Array<{ type: string; status: string }> };
};

/** The Deployment and the StatefulSets of an Instance, whose pods stay. */
const INSTANCE_OWNERS = ["jr2-orchestrator", "jr2-repo-cache", "jr2-instance-custodian"];

type FunctionObject = {
  metadata: { name: string; deletionTimestamp?: string };
  spec?: { take?: unknown; query?: unknown };
};

/** Is this the object of a ready script pod: no Query, and no Workspace took it (ADR-0001)? */
const isReadyPod = (f: FunctionObject): boolean =>
  f.metadata.deletionTimestamp === undefined && f.spec?.take === undefined && f.spec?.query === undefined;

/** A pod of the Instance itself, Ready and staying: `pool` has the Function objects of its ready script pods. A pod of a
 * pair, a Command's pod, another pod of a function, or one that a step made is none of these. */
function atRest(pod: Pod, pool: readonly string[]): boolean {
  const { kind, name: owner = "" } = pod.metadata.ownerReferences?.[0] ?? {};
  const instance = INSTANCE_OWNERS.some((o) => owner === o || owner.startsWith(`${o}-`));
  if (!instance && !(kind === "Function" && pool.includes(owner))) return false;
  if (pod.metadata.deletionTimestamp !== undefined) return false;
  return pod.status?.conditions?.some((c) => c.type === "Ready" && c.status === "True") ?? false;
}
