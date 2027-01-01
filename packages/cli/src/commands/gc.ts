// `jr2 gc [--dry-run] [--repo-ttl <ttl>] [--context <ctx>]` (ADR-0001, ADR-0039, ADR-0051, ADR-0069): what
// no live thing holds, swept off-cycle. An escape hatch for "disk is full now", not a step in any
// workflow — `jr2 up` and `jr2 down` already sweep images at the two moments the root set moves. First,
// in each Instance's namespace (instance-gc.ts): the Workspace objects past their shutdown time, the
// Command objects whose Workspace no run holds, the Function objects that no run can use, the converged ConfigMaps of Assemblies that nothing
// holds, and the Repo cache's own `gc`, which keeps each Repo that a held Assembly binds and each one
// that a Custodian asked for within `--repo-ttl` (default 7d). Then the image sweep, whose roots are
// now smaller by what went; in a dry run, by what would go, so that a dry run names the images that the real run takes.
//
// It never confirms. By construction it removes only what jr2 made (the `jr2.dev/kind` stamp is the
// ownership gate of an image) and only what no live root names or holds, so there is nothing for a
// human to weigh: the question "is this needed?" is answered by the cluster, not by the operator of the
// CLI.
//
// It takes no `-n`. The keep set is cluster-wide by definition — a ref another instance's image map
// or pod names is not garbage — so a namespace flag would narrow nothing and mean nothing. And it
// resolves no instance folder: "disk is full now" has to work from anywhere, and a kube context is
// the only address this command needs.

import { pnpmDockerBuild } from "../converge/build.ts";
import { DEFAULT_REPO_TTL, parseRepoTtl, sweepInstances } from "../instance-gc.ts";
import { kubectlAdmin, kubectlKube } from "../kube.ts";
import { activity, type Io } from "../output.ts";
import { sweepImages } from "../converge/sweep.ts";
import { parseCommand } from "../command-table.ts";
import { kubectlWorkspaces } from "../workspaces.ts";

export async function gc(args: string[], io: Io): Promise<number> {
  const { values } = parseCommand("gc", args);
  const ttl = (values["repo-ttl"] as string | undefined) ?? DEFAULT_REPO_TTL;
  // Refused before anything is read: a TTL that does not parse must not become "sweep now".
  parseRepoTtl(ttl);

  const kube = io.kubeAdmin ?? kubectlAdmin;
  const context = (values.context as string | undefined) ?? (await kube.context());
  if (!context) {
    throw new Error("no kube context — `jr2 gc` decides what is garbage by asking a cluster what it still needs");
  }
  const ctx = values.context ? { context: values.context as string } : {};
  const dryRun = values["dry-run"] === true;

  activity(io, `jr2 gc — on ${context}, what no live thing holds${dryRun ? " (dry run: nothing is removed)" : ""}`);
  let objectsOk: boolean;
  // The converged ConfigMaps that the object sweep removed, or in a dry run would remove: the image sweep reads the
  // roots without them, so that a dry run names the images that the real run after it takes.
  let removed: string[] = [];
  try {
    ({ ok: objectsOk, converged: removed } = await sweepInstances({
      io,
      kube,
      workspaces: io.workspaces ?? kubectlWorkspaces,
      port: io.kube ?? kubectlKube,
      fetch: (io.fetch ?? globalThis.fetch) as typeof fetch,
      ctx,
      ttl,
      dryRun,
    }));
  } catch (err) {
    // The Instances could not be listed: nothing of theirs was judged.
    activity(io, `error: the Instances could not be read (${err instanceof Error ? err.message : err})`);
    objectsOk = false;
  }
  try {
    await sweepImages({ io, build: io.build ?? pnpmDockerBuild, kube, context, ctx, removed, dryRun });
  } catch (err) {
    // Fail closed and say so: a keep set assembled from a partial roots read is not a smaller one,
    // it is a wrong one, and acting on it would delete another instance's images. Unlike `up` and
    // `down` — where the sweep is a courtesy on top of a job that already succeeded — the sweep IS
    // this command, so a sweep that took nothing is a failed run.
    activity(io, `error: the roots could not be read (${err instanceof Error ? err.message : err})`);
    activity(io, "  nothing was swept — a keep set missing one root would delete images the cluster still needs");
    return 1;
  }
  return objectsOk ? 0 : 1;
}
