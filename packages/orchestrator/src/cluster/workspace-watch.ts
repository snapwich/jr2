// The watch of the Workspace objects (ADR-0063): every Workspace object of this Instance, held in
// memory, read by its shape (workspace-object.ts), and pushed to whoever subscribes to a name. The
// Orchestrator reads no pod, no Secret, no Sandbox CR and no ConfigMap of a pair: the operator
// copies each fact that the Orchestrator needs into the object's status (ADR-0001).
//
// It replaces each poll: the placing's and the provision's waits, Continuity and the Harness's
// restarts (ADR-0021). The first list after start IS the restore reconcile (ADR-0012). A dropped
// watch tells nobody anything: unknown is never loss (ADR-0021).

import { errorOf, orchestratorLine } from "../lib/log.ts";
import { WORKSPACES, type KubeClient, type KubeObject } from "./kube-client.ts";
import { watchKind } from "./kube-watch.ts";
import { LABEL_SANDBOX_RUN } from "../config/names.ts";
import { workspaceView, type WorkspaceView } from "./workspace-object.ts";

/** What a subscriber hears: the object as the cluster now states it, or `undefined` for one that the
 * cluster says is gone. */
export type WorkspaceListener = (view: WorkspaceView | undefined) => void;

export interface WorkspaceWatch {
  /** Resolves once the first list has landed. Before it, the cache knows nothing. */
  synced(): Promise<void>;
  /** True once the first list has landed. */
  readonly isSynced: boolean;
  /** The object as last seen, or `undefined` for none. Meaningful only once synced. */
  get(name: string): WorkspaceView | undefined;
  /** Hear every change to one name. Once synced, the listener is called with what the cache holds
   * (on a later tick), then on every event and every re-list that changes it. */
  subscribe(name: string, listener: WorkspaceListener): () => void;
  /** End the loop. */
  stop(): void;
}

export type WorkspaceWatchOptions = {
  namespace: string;
  /** Default: each Workspace object that this Orchestrator writes carries `jr2.dev/run`. */
  labelSelector?: string;
  /** Back-off after a failed list or watch request: doubling from this, capped at 30s. Default 500ms. */
  backoffMs?: number;
  log?: (line: string) => void;
};

/** Start the loop. It runs until `stop()`; nothing it meets ends it. */
export function watchWorkspaces(client: KubeClient, opts: WorkspaceWatchOptions): WorkspaceWatch {
  const log = opts.log ?? ((line: string) => console.warn(line));
  const listeners = new Map<string, Set<WorkspaceListener>>();
  let isSynced = false;
  let onSynced!: () => void;
  const syncedP = new Promise<void>((resolve) => (onSynced = resolve));
  /** Each view, read once for each resourceVersion of its object. */
  const views = new Map<string, { rv: string | undefined; view: WorkspaceView | undefined }>();

  const view = (name: string): WorkspaceView | undefined => {
    const obj = objects.cache.get(name);
    if (obj === undefined) {
      views.delete(name);
      return undefined;
    }
    const rv = obj.metadata?.resourceVersion;
    const known = views.get(name);
    if (known !== undefined && known.rv === rv && rv !== undefined) return known.view;
    // A view whose name is not the object's name is no view of that name.
    const read = workspaceView(obj);
    const made = read?.name === name ? read : undefined;
    views.set(name, { rv, view: made });
    return made;
  };

  const tell = (name: string) => {
    if (!isSynced) return;
    const now = view(name);
    for (const l of [...(listeners.get(name) ?? [])]) {
      try {
        l(now);
      } catch (err) {
        log(orchestratorLine("workspace-listener-threw", ["workspace", name], ["error", errorOf(err)]));
      }
    }
  };

  const objects = watchKind<KubeObject>(client, WORKSPACES, {
    namespace: opts.namespace,
    labelSelector: opts.labelSelector ?? LABEL_SANDBOX_RUN,
    backoffMs: opts.backoffMs ?? 500,
    log,
    what: "Workspace",
    changed: (name) => tell(name),
    synced: () => {
      isSynced = true;
      // `changed` follows for each name in the list; a name that is only listened for is told too.
      queueMicrotask(() => {
        for (const name of listeners.keys()) if (!objects.cache.has(name)) tell(name);
      });
      onSynced();
    },
  });

  return {
    synced: () => syncedP,
    get isSynced() {
      return isSynced;
    },
    get: (name) => (isSynced ? view(name) : undefined),
    subscribe(name, listener) {
      let set = listeners.get(name);
      if (!set) listeners.set(name, (set = new Set()));
      set.add(listener);
      if (isSynced) {
        queueMicrotask(() => {
          if (listeners.get(name)?.has(listener)) listener(view(name));
        });
      }
      return () => {
        set.delete(listener);
        if (set.size === 0 && listeners.get(name) === set) listeners.delete(name);
      };
    },
    stop: () => objects.stop(),
  };
}
