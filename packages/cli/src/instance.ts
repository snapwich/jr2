// Instance addressing (ADR-0009/0019). Two concerns the HTTP client doesn't have: WHICH instance
// folder we are in, and WHERE its deployed orchestrator is.
//
//   - `resolveRoot` walks up from cwd to the dir holding `jr2.config.ts` — the root marker (mirrors
//     flue's `flue.config.ts`) — and refuses unless that Instance and this CLI resolve the same
//     `@jr2/orchestrator` (ADR-0056: an Instance has one Kit version). Every Instance verb but
//     `version` and `agents-md` goes through it; `--url` verbs skip the walk and so skip the check.
//   - `resolveTarget` finds the orchestrator. `--url` / `JR2_URL` (+ `JR2_TOKEN`) short-circuits
//     everything — the ingress-exposed/remote-caller escape hatch, no folder walk. Otherwise the
//     DEPLOYMENT is addressed by the current kube context + the instance's namespace (`-n` >
//     `config.name` > folder name): the Instance token is read from the in-cluster `jr2-instance`
//     Secret and the `jr2-orchestrator` Service is port-forwarded for the life of the command —
//     kube RBAC is the real gate, and no local state file can go stale (ADR-0019).
//   - On the kube path the CLI says whom it acts for (ADR-0078): the user name a kube
//     `SelfSubjectReview` gives for the context, sent as `jr2-on-behalf-of`. The Instance token is
//     the Caller `token/instance`; the name says which person held it. With `--url` it says none.
//   - Every resolution prints its target on stderr, so ambient-context drift stays visible.

import { basename } from "node:path";
import { loadConfig, ON_BEHALF_OF_MAX } from "@jr2/orchestrator/internal";
import { INSTANCE_SECRET, kubectlKube, ORCHESTRATOR_PORT, ORCHESTRATOR_SERVICE } from "./kube.ts";
import { assertKitVersion } from "./kit-version.ts";
import { activity, type Io } from "./output.ts";
import { findRoot } from "./root.ts";

export { findRoot } from "./root.ts";

/** `findRoot` for the callers that cannot proceed without one — and the Kit version check, which
 * every Instance verb but `version` and `agents-md` therefore makes before it reads a byte of the
 * Instance. */
export function resolveRoot(cwd: string): string {
  const root = findRoot(cwd);
  if (!root) throw new Error("not inside a jr2 instance — no jr2.config.ts found walking up from cwd");
  assertKitVersion(root);
  return root;
}

/** Where to talk, as whom, and how to hang up (the port-forward lives only as long as the verb).
 * `onBehalfOf` is the party the CLI says it acts for (ADR-0078): on the kube path, the kube user. */
export type Target = { url: string; token?: string; onBehalfOf?: string; close?: () => void };

export type TargetOptions = {
  /** Explicit orchestrator address (`--url`); with `JR2_URL` the escape hatch past the kube path. */
  url?: string;
  /** Kube namespace override (`-n`). Default: `config.name`, then the instance folder's name. */
  namespace?: string;
  /** Kube context override (`--context`). Default: the current kubectl context. */
  context?: string;
};

/** Pull the target-addressing flags (the command table's shared `-n`, `--context`, `--url`) out of
 * a strict:false parseArgs `values` bag. */
export function targetOptions(values: Record<string, unknown>): TargetOptions {
  return {
    url: values.url as string | undefined,
    namespace: values.namespace as string | undefined,
    context: values.context as string | undefined,
  };
}

/** Resolve the orchestrator a run-verb talks to (see the module doc for the full story). */
export async function resolveTarget(io: Io, opts: TargetOptions): Promise<Target> {
  const explicit = opts.url ?? io.env.JR2_URL;
  if (explicit) {
    activity(io, `→ ${explicit}`);
    return { url: explicit, token: io.env.JR2_TOKEN };
  }

  const root = resolveRoot(io.cwd);
  const config = await loadConfig(root);
  const namespace = opts.namespace ?? config?.name ?? basename(root);
  const kube = io.kube ?? kubectlKube;
  const context = opts.context ?? (await kube.currentContext());
  if (!context) {
    throw new Error("no kube context — `kind create cluster` (or point kubectl at one), then `jr2 up`");
  }
  activity(io, `→ context ${context} / namespace ${namespace}`);

  const ctx = opts.context ? { context: opts.context } : {};
  // Two faults, two fixes (ADR-0019). The Secret read is the first thing that crosses the network,
  // so it is where a dead ADDRESS is caught; an empty answer from a cluster that DID reply is the
  // identity being absent, which is the one `jr2 up` fixes. Telling a user to check a context that
  // is correct because their VPN is down costs a debugging session.
  let secret: string | undefined;
  try {
    secret =
      io.env.JR2_TOKEN ??
      (await kube.readSecret({ namespace, name: INSTANCE_SECRET, key: "JR2_INSTANCE_TOKEN", ...ctx }));
  } catch (e) {
    throw new Error(`cannot reach the cluster — context ${context}: ${(e as Error).message}`);
  }
  const token = secret;
  if (!token) {
    throw new Error(
      `not deployed here — right context? (context ${context}, namespace ${namespace}; \`jr2 up\` deploys)`,
    );
  }
  // The kube user, read beside the forward so it costs no time of its own. A name past the
  // header's bound is cut, never sent whole to a refusal. A name that is not printable ASCII is not
  // sent: a header value cannot carry it, and the claim is not worth a failed verb.
  const [fwd, user] = await Promise.all([
    kube.portForward({ namespace, service: ORCHESTRATOR_SERVICE, port: ORCHESTRATOR_PORT, ...ctx }),
    kube.selfSubject(ctx),
  ]);
  const onBehalfOf = user && /^[\x20-\x7e]+$/.test(user) ? user.slice(0, ON_BEHALF_OF_MAX).trim() : undefined;
  return { url: fwd.url, token, ...(onBehalfOf ? { onBehalfOf } : {}), close: fwd.close };
}
