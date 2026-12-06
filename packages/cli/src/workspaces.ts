// The `jr2 workspace` verbs' cluster side (ADR-0009, ADR-0012, ADR-0021): the Instance's Workspace
// objects (`workspaces.jr2.dev`) over the kube API, never the Orchestrator, so the verbs work when it
// is down. Kube RBAC is the gate; no Caller scope opens them. `WorkspaceKube` is the seam (tests
// inject a fake through `io.workspaces`), and `kubectlWorkspaces` is the real one, which runs the
// `kubectl` that a person runs.
//
// A Workspace object is hostile data: the Orchestrator writes its spec and the operator its status,
// and the Orchestrator runs the Assembly's code. So each object is read by its shape
// (`workspaceView` of the Orchestrator, the one reader of the kind), each text that a row prints has
// no control character, and no field of an object chooses a pod or a container: the verbs exec into
// the pod whose name is the object's own name (the operator names the Sandbox CR, and so its pod, by
// it, ADR-0001), and into the containers that ADR-0005 names.
//
// A Workspace's handle is `<run-prefix>/<workspace path>`: a prefix of its run's id (`spec.run`) and
// its exact path (`spec.path`). A label selector matches only a whole value, so the CLI lists the
// objects and compares on the client. The object's name is a handle too, and `<name>.jr2` is the
// object's name for an ssh `Host *.jr2` (`workspace forward --stdio`).
//
// Whether a run holds a Workspace is the hold mark that the Lease writes on the object (ADR-0021):
// `held` from its first write, `released` when it stops for the body's final state, a fault, a cancel
// or a parent that leaves the Workspace's state. A park and a process shutdown write nothing, so the
// object of a run that an Orchestrator crash left stays `held`. An object whose `shutdownTime` has
// passed is one that no Lease renews (ADR-0001); that is read on the API server's clock, never the
// local one. The phase is the one that the operator wrote, `Lost` with its reason.

import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { HOLD_HELD, HOLD_RELEASED, statusText, workspaceView } from "@jr2/orchestrator/internal";
import { REACH_BUDGET_MS } from "./kube.ts";

const exec = promisify(execFile);

/** The kind, fully qualified, so the read cannot collide with another `workspaces` resource. */
export const WORKSPACE_RESOURCE = "workspaces.jr2.dev";
/** The kind's API path, for a delete with a precondition (`kubectl delete --raw`). */
export const WORKSPACE_API = "/apis/jr2.dev/v1alpha1";

/** The guest agent in a Sandbox (ADR-0037): the init container copies it from the guest image. */
export const GUEST_AGENT = "/opt/jr2/bin/jr2-guest";
/** The Sandbox's container in which the guest agent runs (ADR-0005, ADR-0084). */
export const SANDBOX_CONTAINER = "sandbox";
/** The optional User Container (ADR-0005), where jr2 starts nothing of its own. */
export const USER_CONTAINER = "user";

/** The cluster side of the verbs. Every method takes the deployment's namespace and context. */
export type WorkspaceKube = {
  /** The current kubectl context, or undefined. */
  context(): Promise<string | undefined>;
  /** The Instance's Workspace objects, as the API server gave them (each one hostile data), and the
   * API server's clock when it answered (its `Date` header), or undefined when the answer did not say. */
  list(opts: { namespace: string; context?: string }): Promise<{ items: unknown[]; serverNow?: number }>;
  /** Delete one Workspace object. Its pair goes with it (the operator owns both pods). With `uid` and
   * `resourceVersion`, the API server deletes it only when it is still that object at that version,
   * else this throws `WorkspaceChangedError`. */
  delete(opts: {
    namespace: string;
    name: string;
    uid?: string;
    resourceVersion?: string;
    context?: string;
  }): Promise<void>;
  /** Run `argv` in one container of the pod, with this terminal: `kubectl exec -i [-t]`. Resolves
   * with its exit code. */
  exec(opts: {
    namespace: string;
    pod: string;
    container: string;
    argv: readonly string[];
    tty: boolean;
    context?: string;
  }): Promise<number>;
  /** One connection to `port` in the pod: one `kubectl exec -i` into the `sandbox` container of the
   * guest agent's relay (`relayEntry`), whose stdin and stdout are the two directions of that
   * connection (ADR-0009). The caller closes it. */
  relay(opts: { namespace: string; pod: string; port: number; context?: string }): RelayConnection;
};

/** One connection of `jr2 workspace forward`: what goes into `input` reaches the port in the pod,
 * and what the port sends comes out of `output`. The end of `input` closes the connection's write
 * half. */
export type RelayConnection = {
  input: NodeJS.WritableStream;
  output: NodeJS.ReadableStream;
  /** Resolves when the connection ends: the exit code of the exec, and what kubectl or the relay
   * said on stderr (its last 4 KiB). */
  ended: Promise<{ code: number; said: string }>;
  /** End the connection now: kill its `kubectl exec`. */
  close(): void;
};

/** The pod's half of a forward: the guest agent's own program in `/opt/jr2` (ADR-0037), as a relay,
 * which joins its stdin and stdout to one TCP connection to the port on the pod's loopback
 * (ADR-0009). */
export function relayEntry(port: number): string[] {
  return [GUEST_AGENT, "relay", `127.0.0.1:${port}`];
}

/** The pod's half of `workspace shell`: the guest agent's own program, which sets the env as it does
 * for an Agent's program and then becomes the shell, in the Workspace's cwd (ADR-0009). With a
 * command, it becomes that command. */
export function shellEntry(command: readonly string[]): string[] {
  return command.length ? [GUEST_AGENT, "shell", "--", ...command] : [GUEST_AGENT, "shell"];
}

/** The object changed after it was read (a run placed it again), so it is not deleted. */
export class WorkspaceChangedError extends Error {
  constructor(name: string) {
    super(`Workspace object ${name} changed after it was read`);
    this.name = "WorkspaceChangedError";
  }
}

/** A Workspace object as one row. Each text is safe to print. */
export type WorkspaceRow = {
  /** `<run id's first 8>/<path>` — the handle that `ls` prints. */
  handle: string;
  /** The object's name: a handle too, and the name of its Sandbox pod. */
  name: string;
  uid?: string;
  /** The object's version when it was read: `rm` deletes only that version. */
  resourceVersion?: string;
  runId: string;
  /** The Workspace's path in the run's Machine (ADR-0012). */
  path: string;
  /** The Assembly that the run holds (ADR-0069): 12 hex digits, else absent. */
  assembly?: string;
  /** `Pending`, `Ready`, `Lost`, `Refused` as the operator wrote it, `Terminating` while the object is
   * deleted, `Pending` when the operator wrote none yet. */
  phase: string;
  /** The reason of a `Lost` (`PodDeleted`, ...) or the message of a `Refused`. */
  reason?: string;
  created?: string;
  /** The Lease's end (ADR-0021), as the object states it. */
  shutdownTime?: string;
  /** Whether a run holds it: `held`, `released`, `idle` (no Lease renews it), or `unknown` (no mark). */
  hold: "held" | "released" | "idle" | "unknown";
  /** Its shutdown time has passed on the API server's clock: no Lease renews it, whatever its mark. */
  lapsed: boolean;
  /** The status says that the Sandbox pod has a container `user` (ADR-0005). */
  user: boolean;
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** A DNS label of at most 63: the only object name that a row takes, so a name is never an argv
 * element that kubectl reads as an option. */
const DNS_LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const ASSEMBLY = /^[0-9a-f]{12}$/;
/** One line, no control character, cut: what a table cell prints. */
const cell = (v: unknown, max: number): string | undefined => statusText(v, max)?.replace(/[\n\t]/g, " ");

/** One object as its row, or undefined for one that is not a Workspace object of a usable name.
 * `serverNow` is the API server's clock; without it no shutdown time is read. */
export function rowOf(obj: unknown, serverNow: number | undefined): WorkspaceRow | undefined {
  const view = workspaceView(obj);
  if (view === undefined || !DNS_LABEL.test(view.name)) return undefined;
  const raw = obj as Record<string, unknown>;
  const meta = isRecord(raw["metadata"]) ? raw["metadata"] : {};
  const spec = isRecord(raw["spec"]) ? raw["spec"] : {};
  const runId = cell(view.spec.run, 63) ?? "";
  const path = cell(view.spec.path, 1024) ?? "";
  const shutdownTime = cell(spec["shutdownTime"], 64);
  const shutdown = Date.parse(shutdownTime ?? "");
  const lapsed = serverNow !== undefined && Number.isFinite(shutdown) && serverNow >= shutdown;
  const hold: WorkspaceRow["hold"] =
    view.hold === HOLD_RELEASED ? "released" : lapsed ? "idle" : view.hold === HOLD_HELD ? "held" : "unknown";
  const phase = view.deleting ? "Terminating" : (view.phase ?? "Pending");
  const reason =
    view.phase === "Lost"
      ? cell(view.lost?.reason ?? "Lost", 253)
      : view.phase === "Refused"
        ? cell(view.message, 512)
        : undefined;
  const created = cell(meta["creationTimestamp"], 64);
  const resourceVersion = cell(meta["resourceVersion"], 64);
  const user = (view.sandbox.pod?.containers ?? []).some((c) => !c.init && c.name === USER_CONTAINER);
  return {
    handle: `${runId.slice(0, 8)}/${path || view.name}`,
    name: view.name,
    ...(view.uid ? { uid: view.uid } : {}),
    ...(resourceVersion ? { resourceVersion } : {}),
    runId,
    path,
    ...(view.spec.assembly && ASSEMBLY.test(view.spec.assembly) ? { assembly: view.spec.assembly } : {}),
    phase,
    ...(reason ? { reason } : {}),
    ...(created ? { created } : {}),
    ...(shutdownTime ? { shutdownTime } : {}),
    hold,
    lapsed,
    user,
  };
}

/** Every object of a list that reads as a row. */
export function rowsOf(items: readonly unknown[], serverNow: number | undefined): WorkspaceRow[] {
  return items.flatMap((item) => rowOf(item, serverNow) ?? []);
}

/** The rows a handle names: the object's name (or `<name>.jr2`), else `<run-prefix>/<path>`. */
export function matchHandle(rows: readonly WorkspaceRow[], handle: string): WorkspaceRow[] {
  const bare = handle.endsWith(".jr2") ? handle.slice(0, -".jr2".length) : handle;
  const byName = rows.filter((r) => r.name === bare);
  if (byName.length) return byName;
  const slash = bare.indexOf("/");
  if (slash <= 0) return [];
  const prefix = bare.slice(0, slash);
  const path = bare.slice(slash + 1);
  // An object with no path prints `<run-prefix>/<name>` (`rowOf`), so that handle names it too.
  return rows.filter((r) => r.runId.startsWith(prefix) && (r.path ? r.path === path : r.name === path));
}

/** May `rm` remove it? Only a Workspace that no run holds: `released`, or `idle`. */
export function removable(row: WorkspaceRow): boolean {
  return row.hold === "released" || row.hold === "idle";
}

/** `30s`, `5m`, `3h`, `2d` — an age as `kubectl get` prints one. */
export function age(created: string | undefined, now: number): string {
  const t = Date.parse(created ?? "");
  if (!Number.isFinite(t)) return "-";
  const s = Math.max(0, Math.floor((now - t) / 1000));
  if (s < 120) return `${s}s`;
  if (s < 7200) return `${Math.floor(s / 60)}m`;
  if (s < 172_800) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86_400)}d`;
}

const ctxArgs = (context?: string): string[] => (context ? ["--context", context] : []);
/** The `Date` header in kubectl's `-v=8` trace: the API server's clock when it answered. */
const DATE_HEADER = /Date: ([A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT)/;

/** The API server's clock in a `kubectl -v=8` trace, or undefined. */
export function serverClock(trace: string): number | undefined {
  const date = DATE_HEADER.exec(trace)?.[1];
  const at = date ? Date.parse(date) : Number.NaN;
  return Number.isFinite(at) ? at : undefined;
}

export const kubectlWorkspaces: WorkspaceKube = {
  async context() {
    try {
      const { stdout } = await exec("kubectl", ["config", "current-context"]);
      return stdout.trim() || undefined;
    } catch {
      return undefined;
    }
  },

  async list({ namespace, context }) {
    // `-v=8` traces the answer's headers on stderr: the one place kubectl shows the server's clock.
    const { stdout, stderr } = await exec(
      "kubectl",
      [
        ...ctxArgs(context),
        "--namespace",
        namespace,
        "get",
        WORKSPACE_RESOURCE,
        "-o",
        "json",
        "-v=8",
        `--request-timeout=${REACH_BUDGET_MS}ms`,
      ],
      { timeout: REACH_BUDGET_MS, maxBuffer: 64 * 1024 * 1024 },
    );
    const parsed = JSON.parse(stdout) as { items?: unknown };
    const items = Array.isArray(parsed.items) ? (parsed.items as unknown[]) : [];
    const serverNow = serverClock(stderr);
    return { items, ...(serverNow !== undefined ? { serverNow } : {}) };
  },

  async delete({ namespace, name, uid, resourceVersion, context }) {
    if (resourceVersion === undefined && uid === undefined) {
      await exec(
        "kubectl",
        [...ctxArgs(context), "--namespace", namespace, "delete", WORKSPACE_RESOURCE, name, "--wait=false"],
        { timeout: REACH_BUDGET_MS },
      );
      return;
    }
    // `kubectl delete` has no precondition flag: the raw DELETE carries DeleteOptions on stdin, and
    // the API server answers 409 Conflict when the object is no longer the one at the version read.
    const body = JSON.stringify({
      kind: "DeleteOptions",
      apiVersion: "v1",
      preconditions: { ...(uid ? { uid } : {}), ...(resourceVersion ? { resourceVersion } : {}) },
    });
    const uri = `${WORKSPACE_API}/namespaces/${encodeURIComponent(namespace)}/workspaces/${encodeURIComponent(name)}`;
    await new Promise<void>((resolve, reject) => {
      const child = execFile(
        "kubectl",
        [...ctxArgs(context), "delete", "--raw", uri, "-f", "-"],
        { timeout: REACH_BUDGET_MS },
        (err, _stdout, stderr) => {
          if (!err) return resolve();
          if (/\(Conflict\)|does not match|\(NotFound\)/.test(stderr)) reject(new WorkspaceChangedError(name));
          else reject(new Error(`kubectl delete failed: ${stderr.trim() || err.message}`));
        },
      );
      child.stdin?.end(body);
    });
  },

  exec({ namespace, pod, container, argv, tty, context }) {
    return new Promise((resolve, reject) => {
      const child = spawn(
        "kubectl",
        [
          ...ctxArgs(context),
          "--namespace",
          namespace,
          "exec",
          tty ? "-it" : "-i",
          "-c",
          container,
          pod,
          "--",
          ...argv,
        ],
        { stdio: "inherit" },
      );
      child.on("error", (e) => reject(new Error(`kubectl exec failed: ${e.message}`)));
      child.on("close", (code) => resolve(code ?? 1));
    });
  },

  // Not `kubectl port-forward`: it enters the pod's network namespace on the node, and a Sandbox
  // on a kernel of its own has that namespace in its guest (ADR-0085). An exec reaches the
  // container in each Isolation case.
  relay({ namespace, pod, port, context }) {
    const child = spawn(
      "kubectl",
      [
        ...ctxArgs(context),
        "--namespace",
        namespace,
        "exec",
        "-i",
        "-c",
        SANDBOX_CONTAINER,
        pod,
        "--",
        ...relayEntry(port),
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    let said = "";
    child.stderr.on("data", (d: Buffer) => (said = (said + d.toString()).slice(-4096)));
    // A write after the exec ended is the connection's end, which `ended` reports.
    child.stdin.on("error", () => undefined);
    const ended = new Promise<{ code: number; said: string }>((resolve) => {
      child.on("error", (e) => resolve({ code: 1, said: `kubectl exec failed: ${e.message}` }));
      child.on("close", (code) => resolve({ code: code ?? 1, said: said.trim() }));
    });
    return {
      input: child.stdin,
      output: child.stdout,
      ended,
      close: () => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
      },
    };
  },
};
