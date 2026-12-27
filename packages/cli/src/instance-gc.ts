// The object half of `jr2 gc` (ADR-0001, ADR-0021, ADR-0051, ADR-0069): in each namespace that a jr2
// Instance owns, what no live thing holds. Cluster-wide like the image sweep (sweep.ts), so "disk is
// full now" reaches every Instance from anywhere. Four sweeps, in this order, each with the rule that
// makes it garbage:
//
//   1. a Workspace object whose `shutdownTime` has passed on the API server's clock: no Lease renews it
//      (ADR-0021). Its pair goes with it. An object that is `released` but whose time has not passed is
//      kept: it is the evidence that ADR-0021 keeps until its shutdown time, and `jr2 workspace rm` is
//      the person's way to take it sooner.
//   2. a Command object whose Workspace object is gone, `released` or past its time (ADR-0068): the run
//      that asked for it is out of that Workspace, so nothing reads its outcome.
//   3. a converged ConfigMap `jr2-converged-<assembly>` of an Assembly that nothing holds (ADR-0001,
//      ADR-0069): not the current one, not one that a live run holds (the Orchestrator's open
//      `GET /assembly`), and not one that a kept Workspace object names. When the Orchestrator does not
//      answer, every converged ConfigMap of that namespace is kept, and the line says why: a held
//      Assembly is a fact only the Orchestrator knows. One made within the last hour is kept too:
//      `jr2 up` makes it before it publishes its Assembly.
//   4. the Instance's Repo cache (ADR-0051): `instance-cache gc`, by `kubectl exec` with the rights of the
//      person who runs it, holding each Repo that a kept converged ConfigMap binds and each per-run url
//      of a kept Workspace object. The cache removes a held one never, and an unheld one only when no
//      Custodian asked for it within the TTL. A converged ConfigMap that does not parse holds what no
//      one can tell, so that cache is not swept.
//
// Each Workspace and Command object is hostile data: it is read by its shape, and it can only keep more
// (a Workspace object's Assembly and urls join the hold set); it never makes another object garbage.

import { commandView, repoIdentity } from "@jr2/orchestrator/internal";
import { CONVERGED_KEY, CONVERGED_PREFIX, LABEL_CONVERGED } from "./converge/converged.ts";
import { INSTANCE_NAMESPACE_SELECTOR } from "./converge/deploy.ts";
import { cacheStatusLines, REPO_CACHE_CONTAINER, REPO_CACHE_POD, type CacheRepo } from "./instance-report.ts";
import {
  isMissingResourceType,
  ORCHESTRATOR_PORT,
  ORCHESTRATOR_SERVICE,
  type KubeAdmin,
  type KubePort,
} from "./kube.ts";
import { activity, type Io } from "./output.ts";
import { REPO_CACHE } from "./converge/repo-cache.ts";
import { rowsOf, WorkspaceChangedError, type WorkspaceKube, type WorkspaceRow } from "./workspaces.ts";

/** The Command kind, fully qualified, and its API path for a delete with a precondition. */
export const COMMAND_RESOURCE = "commands.jr2.dev";
const COMMAND_API = "/apis/jr2.dev/v1alpha1";

/** The eviction TTL of the cache that `jr2 gc` applies when none is given. */
export const DEFAULT_REPO_TTL = "7d";

const UNIT_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000 };

/** `<n>d|h|m` → milliseconds; `0` is "now" (evict every Repo that nothing holds). Anything else is
 * refused by name, so a typo cannot read as a zero TTL. */
export function parseRepoTtl(text: string): number {
  if (text === "0") return 0;
  const m = /^(\d+)([dhm])$/.exec(text);
  if (!m) throw new Error(`--repo-ttl ${JSON.stringify(text)} is not a TTL — use <n>d, <n>h, or <n>m (or 0 for now)`);
  return Number(m[1]) * UNIT_MS[m[2]!]!;
}

/** The argv of `gc` in the cache's container: each held identity, and the TTL as a Go duration. */
export function repoCacheGcArgv(hold: readonly string[], ttlMs: number): string[] {
  return [
    "/manager",
    "instance-cache",
    "gc",
    `--ttl=${Math.floor(ttlMs / 1000)}s`,
    ...hold.flatMap((identity) => ["--hold", identity]),
  ];
}

/** What one namespace's sweep took (or, dry, would take). */
export type InstanceSweep = {
  namespace: string;
  workspaces: string[];
  commands: string[];
  converged: string[];
  /** The Repos that the cache removed, or, dry, would remove. */
  repos: CacheRepo[];
  /** Why a part was not swept: each a line that the narration prints. */
  kept: string[];
};

type Raw = Record<string, unknown>;
const isRecord = (v: unknown): v is Raw => typeof v === "object" && v !== null && !Array.isArray(v);
const metaOf = (o: unknown): Raw => (isRecord(o) && isRecord(o["metadata"]) ? o["metadata"] : {});
const str = (v: unknown, max = 253): string | undefined =>
  typeof v === "string" && v.length > 0 && v.length <= max ? v : undefined;
const ASSEMBLY = /^[0-9a-f]{12}$/;
/** A converged ConfigMap younger than this is kept: `jr2 up` makes it before it publishes the
 * Assembly, so the Orchestrator may not name it yet (ADR-0069). */
export const CONVERGED_GRACE_MS = 3_600_000;

/** The Assemblies that the Orchestrator of one namespace holds: its current one and each that a live
 * run holds (ADR-0069). Undefined, with the reason, when it does not answer. */
async function heldAssemblies(
  port: KubePort,
  fetchImpl: typeof fetch,
  where: { namespace: string; context?: string },
): Promise<{ held: Set<string> } | { error: string }> {
  let fwd: { url: string; close: () => void } | undefined;
  try {
    fwd = await port.portForward({ ...where, service: ORCHESTRATOR_SERVICE, port: ORCHESTRATOR_PORT });
    const res = await fetchImpl(`${fwd.url.replace(/\/+$/, "")}/assembly`);
    if (!res.ok) return { error: `GET /assembly answered HTTP ${res.status}` };
    const view = (await res.json()) as { current?: { hash?: unknown } | null; held?: unknown };
    const held = new Set<string>();
    const current = view.current?.hash;
    if (typeof current === "string") held.add(current);
    if (!Array.isArray(view.held)) return { error: "GET /assembly did not list the held Assemblies" };
    for (const h of view.held) if (isRecord(h) && typeof h["hash"] === "string") held.add(h["hash"]);
    return { held };
  } catch (e) {
    return { error: `the Orchestrator was not reached: ${e instanceof Error ? e.message : String(e)}` };
  } finally {
    fwd?.close();
  }
}

/** The urls that a converged ConfigMap binds (each Workspace's `proxy.repos`): jr2 up wrote them.
 * Undefined when the ConfigMap does not parse. */
export function convergedUrls(data: unknown): string[] | undefined {
  const text = isRecord(data) ? data[CONVERGED_KEY] : undefined;
  if (typeof text !== "string") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !isRecord(parsed["workspaces"])) return undefined;
  const urls: string[] = [];
  for (const ws of Object.values(parsed["workspaces"])) {
    const repos = isRecord(ws) && isRecord(ws["proxy"]) ? ws["proxy"]["repos"] : undefined;
    if (!Array.isArray(repos)) continue;
    for (const r of repos) if (isRecord(r) && typeof r["url"] === "string") urls.push(r["url"]);
  }
  return urls;
}

/** A url's identity as the cache derives it, or undefined for one that does not resolve. */
function identityOf(url: string): string | undefined {
  try {
    return repoIdentity(url).identity;
  } catch {
    return undefined;
  }
}

/** One namespace's sweep. Throws on a read that fails (but a missing resource type, which is a
 * cluster that holds none of that kind): the caller reports it and goes on to the next namespace. */
export async function sweepInstance(opts: {
  namespace: string;
  kube: KubeAdmin;
  workspaces: WorkspaceKube;
  port: KubePort;
  fetch: typeof fetch;
  ctx: { context?: string };
  ttlMs: number;
  dryRun?: boolean;
}): Promise<InstanceSweep> {
  const { namespace, kube, ctx, dryRun } = opts;
  const where = { namespace, ...ctx };
  const out: InstanceSweep = { namespace, workspaces: [], commands: [], converged: [], repos: [], kept: [] };

  // 1. Workspace objects that no Lease renews.
  let rows: WorkspaceRow[] = [];
  let items: unknown[] = [];
  let serverNow: number | undefined;
  try {
    const listed = await opts.workspaces.list(where);
    items = listed.items;
    serverNow = listed.serverNow;
    rows = rowsOf(items, listed.serverNow);
    if (listed.serverNow === undefined && rows.length > 0) {
      out.kept.push("workspaces: the API server's clock was not read, so no shutdown time is judged");
    }
  } catch (err) {
    if (!isMissingResourceType(err)) throw err;
  }
  const gone = new Set<string>();
  for (const row of rows) {
    if (!row.lapsed) continue;
    if (!dryRun) {
      try {
        await opts.workspaces.delete({
          ...where,
          name: row.name,
          ...(row.uid ? { uid: row.uid } : {}),
          ...(row.resourceVersion ? { resourceVersion: row.resourceVersion } : {}),
        });
      } catch (err) {
        if (err instanceof WorkspaceChangedError) continue; // a run placed it again: it is not garbage.
        throw err;
      }
    }
    gone.add(row.name);
    out.workspaces.push(row.name);
  }
  const live = new Map(rows.filter((r) => !gone.has(r.name)).map((r) => [r.name, r] as const));

  // 2. Command objects whose Workspace no run holds.
  let commands: unknown[] = [];
  try {
    commands = await kube.listJson<unknown>({ kind: COMMAND_RESOURCE, namespace, ...ctx });
  } catch (err) {
    if (!isMissingResourceType(err)) throw err;
  }
  for (const obj of commands) {
    const view = commandView(obj);
    if (view === undefined) continue;
    const ws = view.spec.workspace === undefined ? undefined : live.get(view.spec.workspace);
    if (ws !== undefined && ws.hold !== "released") continue;
    const meta = metaOf(obj);
    const uid = str(meta["uid"]);
    const resourceVersion = str(meta["resourceVersion"], 64);
    if (uid === undefined || resourceVersion === undefined) continue; // no precondition, no delete.
    if (!dryRun) {
      const done = await kube.deleteIf({
        apiPath: `${COMMAND_API}/namespaces/${encodeURIComponent(namespace)}/commands/${encodeURIComponent(view.name)}`,
        uid,
        resourceVersion,
        ...ctx,
      });
      if (done === "changed") continue;
    }
    out.commands.push(view.name);
  }

  // 3. Converged ConfigMaps of Assemblies that nothing holds.
  const maps = (
    await kube.listJson<{
      metadata: { name: string; labels?: Record<string, string>; creationTimestamp?: string };
      data?: unknown;
    }>({
      kind: "configmap",
      selector: LABEL_CONVERGED,
      namespace,
      ...ctx,
    })
  ).filter((m) => m.metadata.name.startsWith(CONVERGED_PREFIX));
  const asked = maps.length > 0 ? await heldAssemblies(opts.port, opts.fetch, where) : { held: new Set<string>() };
  const held = "held" in asked ? new Set(asked.held) : undefined;
  if (held === undefined && "error" in asked) {
    out.kept.push(`converged: every ConfigMap is kept — ${asked.error}`);
  }
  for (const row of live.values()) if (row.assembly) held?.add(row.assembly);
  const kept: typeof maps = [];
  for (const m of maps) {
    const assembly = m.metadata.name.slice(CONVERGED_PREFIX.length);
    // A young one may be the Assembly that a `jr2 up` makes now and has not yet published: kept.
    const made = Date.parse(m.metadata.creationTimestamp ?? "");
    const young = !Number.isFinite(made) || (serverNow ?? Date.now()) - made < CONVERGED_GRACE_MS;
    if (held === undefined || young || !ASSEMBLY.test(assembly) || held.has(assembly)) {
      kept.push(m);
      continue;
    }
    if (!dryRun) await kube.deleteObject({ kind: "configmap", name: m.metadata.name, namespace, ...ctx });
    out.converged.push(m.metadata.name);
  }

  // 4. The Repo cache, holding each Repo that a kept Assembly binds or a kept Workspace names.
  const cache = await kube.getJson({ kind: "statefulset", name: REPO_CACHE, namespace, ...ctx });
  if (cache === undefined) return out;
  const hold = new Set<string>();
  for (const m of kept) {
    const urls = convergedUrls(m.data);
    if (urls === undefined) {
      out.kept.push(`repo cache: not swept — ${m.metadata.name} does not parse, so what it binds is not known`);
      return out;
    }
    for (const url of urls) {
      const id = identityOf(url);
      if (id) hold.add(id);
    }
  }
  for (const obj of items) {
    const spec = isRecord(obj) && isRecord(obj["spec"]) ? obj["spec"] : {};
    const name = str(metaOf(obj)["name"], 63);
    if (name === undefined || gone.has(name) || !Array.isArray(spec["repos"])) continue;
    for (const r of spec["repos"].slice(0, 32)) {
      const id = isRecord(r) && typeof r["url"] === "string" ? identityOf(r["url"].slice(0, 2048)) : undefined;
      if (id) hold.add(id);
    }
  }
  const holdList = [...hold].sort();
  if (dryRun) {
    const res = await kube.execIn({
      ...where,
      pod: REPO_CACHE_POD,
      container: REPO_CACHE_CONTAINER,
      argv: ["/manager", "instance-cache", "status"],
      timeoutSeconds: 60,
    });
    if (res.code !== 0) throw new Error(`instance-cache status in ${namespace} exited ${res.code}`);
    const now = Date.now();
    out.repos = cacheStatusLines(res.stdout).filter((r) => {
      if (hold.has(r.identity)) return false;
      const last = Date.parse(r.lastServed ?? r.lastAttempt ?? "");
      return !Number.isFinite(last) || now - last >= opts.ttlMs;
    });
    return out;
  }
  const res = await kube.execIn({
    ...where,
    pod: REPO_CACHE_POD,
    container: REPO_CACHE_CONTAINER,
    argv: repoCacheGcArgv(holdList, opts.ttlMs),
    timeoutSeconds: 300,
  });
  out.repos = cacheStatusLines(res.stdout);
  if (res.code !== 0) {
    out.kept.push(
      `repo cache: instance-cache gc exited ${res.code}: ${res.stderr.trim().split("\n").pop()?.slice(0, 512) ?? ""}`,
    );
  }
  return out;
}

/** Every Instance namespace's sweep, narrated. `ok` is false when a namespace's sweep failed. `converged` is each
 * converged ConfigMap that the sweep removed, or, dry, would remove, as `<namespace>/<name>`: the image sweep reads
 * the roots without them, so that a dry run names the images that the real run takes. */
export async function sweepInstances(opts: {
  io: Io;
  kube: KubeAdmin;
  workspaces: WorkspaceKube;
  port: KubePort;
  fetch: typeof fetch;
  ctx: { context?: string };
  ttl: string;
  dryRun?: boolean;
}): Promise<{ ok: boolean; converged: string[] }> {
  const { io, kube, ctx, dryRun } = opts;
  const converged: string[] = [];
  const ttlMs = parseRepoTtl(opts.ttl);
  const namespaces = (await kube.listJson({ kind: "namespace", selector: INSTANCE_NAMESPACE_SELECTOR, ...ctx })).map(
    (n) => n.metadata.name,
  );
  const verb = dryRun ? "would remove" : "removed";
  let ok = true;
  for (const namespace of namespaces) {
    let s: InstanceSweep;
    try {
      s = await sweepInstance({ ...opts, namespace, ttlMs });
    } catch (err) {
      ok = false;
      activity(io, `error: ${namespace}: not swept (${err instanceof Error ? err.message : err})`);
      continue;
    }
    for (const n of s.converged) converged.push(`${namespace}/${n}`);
    const parts = [
      [s.workspaces.length, "Workspace object(s) past their shutdown time"],
      [s.commands.length, "Command object(s) whose Workspace no run holds"],
      [s.converged.length, "converged ConfigMap(s) of Assemblies that nothing holds"],
      [s.repos.length, `cached Repo(s) that nothing holds and no Custodian asked for within ${opts.ttl}`],
    ] as const;
    const said = parts.filter(([n]) => n > 0).map(([n, what]) => `${n} ${what}`);
    activity(io, `${namespace}: ${said.length ? `${verb} ${said.join("; ")}` : `${verb} nothing`}`);
    if (dryRun) {
      for (const n of s.workspaces) activity(io, `  workspace ${n}`);
      for (const n of s.commands) activity(io, `  command ${n}`);
      for (const n of s.converged) activity(io, `  configmap ${n}`);
      for (const r of s.repos) activity(io, `  repo ${r.identity} (${r.url})`);
    }
    for (const line of s.kept) activity(io, `  ${line}`);
  }
  return { ok, converged };
}
