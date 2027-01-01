// The pods of functions on Kubernetes (ADR-0001, ADR-0063, ADR-0090): the Orchestrator asks for each script pod and each query
// pod with one Function object, reads only that object, and deletes it. The operator makes the pod one time.
//
//   queryPod   write one object for one run of a Query.
//   scriptPod  the pod of a Script. The Scripts with no `pin` of a Workspace share one. A pinned Script gets a pod that this
//              call took for it and nothing else (ADR-0001). A take is one merge patch of a ready object, and the API server
//              refuses a second one, so no pod serves two units.
//   ready      wait on the watch until the pod can be dialed: it is live, and for a script pod the operator accepted the take,
//              and for a query pod its node has the Proof.
//   release    delete one object. A delete that the API server does not take is sent again until it does.
//   keepReady  the pool: ready objects for each selection, up to a size.
//
// The watch reads each Function object of the namespace, which is the Instance's own (ADR-0019). Nothing here polls.

import { errorOf, orchestratorLine } from "../lib/log.ts";
import {
  FunctionPodEnded,
  MAX_PINNED_SCRIPT_PODS,
  type FunctionPod,
  type FunctionPodCount,
  type FunctionPods,
  type FunctionSelection,
  type FunctionWait,
  type FunctionWorkspace,
  type ReadyPods,
} from "../effects/function-pods.ts";
import { functionKey } from "./function-key.ts";
import {
  canDial,
  functionEnd,
  functionName,
  functionObject,
  functionValue,
  functionView,
  functionWait,
  takePatch,
  type FunctionAsk,
  type FunctionTake,
  type FunctionView,
} from "./function-object.ts";
import { FUNCTIONS, isAlreadyExists, KubeError, type KubeClient, type KubeObject } from "./kube-client.ts";
import { watchKind, type KindWatch } from "./kube-watch.ts";

export type KubeFunctionsOptions = {
  namespace: string;
  client: KubeClient;
  /** The Orchestrator's signing key: the key of each pod is derived from it (ADR-0058). */
  signingKey: Buffer;
  /** The first back-off of a write that the API server did not answer, and of a refill of the pool. Default 500 ms. */
  backoffMs?: number;
  /** The longest back-off of a write, and how often a delete that was given up is sent again. Default 30 s. */
  maxBackoffMs?: number;
  /** After how long an object that the watch did not show is asked for by its name. Default 30 s. */
  unseenMs?: number;
  log?: (line: string) => void;
};

/** The most objects of one list that a sweep deletes. */
const MAX_DELETES = 4096;
/** The longest wait before the pool asks again for a selection whose ready pods end. */
const MAX_REFILL_MS = 5 * 60_000;

const sameSelection = (a: FunctionSelection | undefined, b: FunctionSelection): boolean =>
  a !== undefined && a.assembly === b.assembly && a.nodeClass === b.nodeClass;
const sameTake = (a: FunctionTake | undefined, b: FunctionTake): boolean =>
  a !== undefined &&
  a.workspace.name === b.workspace.name &&
  a.workspace.uid === b.workspace.uid &&
  a.unit.kind === b.unit.kind &&
  (a.unit.kind === "pinned" ? a.unit.effect : "") === (b.unit.kind === "pinned" ? b.unit.effect : "");
const hasLevels = (view: FunctionView, needs: FunctionWorkspace["levels"]): boolean =>
  Object.entries(needs).every(([word, enough]) => {
    const level = view.levels[word];
    return level !== undefined && enough.includes(level);
  });
/** What the node of a query pod must prove: "A query pod is closed" (ADR-0089). */
const QUERY_LEVELS: FunctionWorkspace["levels"] = { query: ["full"] };
/** The API server judged the write, so the same write gets the same answer. */
const isJudged = (err: unknown): boolean =>
  err instanceof KubeError && err.status >= 400 && err.status < 500 && err.status !== 401 && err.status !== 429;

export function kubeFunctions(opts: KubeFunctionsOptions): FunctionPods {
  const ns = opts.namespace;
  const kube = opts.client;
  const log = opts.log ?? ((line: string) => console.warn(line));
  const backoffMs = opts.backoffMs ?? 500;
  const maxBackoffMs = opts.maxBackoffMs ?? 30_000;
  let stopped = false;

  // --- What the Orchestrator knows of each object ---------------------------------------------------------
  /** The objects that this process wrote and that the watch did not show yet. */
  const made = new Map<string, KubeObject>();
  /** The objects that this process gave up: no caller gets one again. */
  const released = new Set<string>();
  /** The released objects whose delete failed so often that `release` gave it up. Each is sent again until the object is gone. */
  const owed = new Set<string>();
  /** The objects that this process took, until the watch shows the take. */
  const took = new Map<string, KubeObject>();
  /** The ready objects that a take is about to write. */
  const reserved = new Set<string>();
  const listeners = new Map<string, Set<() => void>>();

  let onSynced!: () => void;
  const synced = new Promise<void>((resolve) => (onSynced = resolve));
  let watch: KindWatch<KubeObject> | undefined;
  const objects = (): KindWatch<KubeObject> =>
    (watch ??= watchKind<KubeObject>(kube, FUNCTIONS, {
      namespace: ns,
      backoffMs,
      log,
      what: "Function",
      changed: (name) => {
        made.delete(name);
        if (!objects().cache.has(name)) {
          for (const known of [released, owed, reserved, took]) known.delete(name);
        }
        tell(name);
        refill();
        admitPinned();
      },
      synced: () => {
        onSynced();
        // The list can be older than what this process wrote, so `made` stays. A name that is not listed is told too.
        queueMicrotask(() => {
          for (const name of [...listeners.keys()]) tell(name);
          refill();
          admitPinned();
        });
      },
    }));
  const tell = (name: string): void => {
    for (const listener of [...(listeners.get(name) ?? [])]) listener();
  };
  const listen = (name: string, listener: () => void): (() => void) => {
    let set = listeners.get(name);
    if (set === undefined) listeners.set(name, (set = new Set()));
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0 && listeners.get(name) === set) listeners.delete(name);
    };
  };
  const view = (name: string): FunctionView | undefined => {
    const obj = objects().cache.get(name) ?? made.get(name);
    const read = obj === undefined ? undefined : functionView(obj);
    if (read?.name !== name) return undefined;
    if (!read.taken && took.has(name)) return functionView(took.get(name));
    took.delete(name);
    return read;
  };
  const views = (): FunctionView[] =>
    [...new Set([...objects().cache.keys(), ...made.keys()])].flatMap((name) => view(name) ?? []);
  /** The views that a caller can still use. */
  const usable = (): FunctionView[] => views().filter((v) => !released.has(v.name) && functionEnd(v) === undefined);

  const untilSynced = async (signal: AbortSignal): Promise<void> => {
    objects();
    await settledOr(signal, synced);
  };

  // --- The writes --------------------------------------------------------------------------------------------

  /** Write one new object. A write with no answer is sent again under the same name, so it makes one object. */
  const create = async (ask: FunctionAsk, wait: FunctionWait): Promise<string> => {
    objects();
    const name = functionName(ask.kind);
    const body = functionObject(
      { name, namespace: ns, orchestratorKey: functionKey(opts.signingKey, name).publicKey, value: functionValue() },
      ask,
    );
    for (let backoff = backoffMs; ; backoff = Math.min(backoff * 2, maxBackoffMs)) {
      wait.signal.throwIfAborted();
      try {
        const written = await kube.create<KubeObject>(FUNCTIONS, ns, body);
        if (!objects().cache.has(name)) made.set(name, written);
        // The caller went while the write was on its way: the object is nobody's.
        if (wait.signal.aborted) await release(name);
        wait.signal.throwIfAborted();
        return name;
      } catch (err) {
        if (wait.signal.aborted) {
          void release(name);
          throw err;
        }
        // The name has 128 random bits, so an object that has it is the one of an earlier try.
        if (isAlreadyExists(err)) {
          if (!objects().cache.has(name)) made.set(name, body);
          return name;
        }
        if (isJudged(err)) throw err;
        wait.waits(`the API server did not take its Function object: ${errorOf(err)}`);
        await pause(backoff, wait.signal);
      }
    }
  };

  const remove = async (name: string): Promise<void> => {
    await kube.delete(FUNCTIONS, ns, name);
    made.delete(name);
    owed.delete(name);
    tell(name);
    admitPinned();
  };
  const release = async (name: string): Promise<void> => {
    released.add(name);
    for (let backoff = backoffMs; ; backoff = Math.min(backoff * 2, maxBackoffMs)) {
      try {
        return await remove(name);
      } catch (err) {
        log(orchestratorLine("function-delete-failed", ["function", name], ["error", errorOf(err)]));
        // The next process sweeps what this one leaves.
        if (stopped) return;
        // The caller waits no longer. The run can be live and the pod too, and the object of a pinned Script counts in the
        // bound of its Workspace until it is gone, so the delete is sent again without the caller.
        if (isJudged(err) || backoff >= maxBackoffMs) return deleteLater(name);
        await new Promise((resolve) => setTimeout(resolve, backoff));
      }
    }
  };
  let owing: ReturnType<typeof setTimeout> | undefined;
  const deleteLater = (name: string): void => {
    owed.add(name);
    if (owing !== undefined || stopped) return;
    owing = setTimeout(() => void deleteAgain(), maxBackoffMs);
    owing.unref();
  };
  /** Delete them one after the other, up to the first one that fails: it is the last one of the next pass, so an API server
   * that does not answer gets one request, and an object that it refuses to delete does not hold up the others. */
  const deleteAgain = async (): Promise<void> => {
    for (const name of [...owed]) {
      if (stopped) return;
      if (!owed.has(name)) continue;
      try {
        await remove(name);
      } catch {
        // `release` said why in the log, and a line for each pass says nothing more. The name goes to the end of the set.
        owed.delete(name);
        owed.add(name);
        break;
      }
    }
    owing = undefined;
    const [next] = owed;
    if (next !== undefined) deleteLater(next);
  };

  /** Write the take into one ready object. False: another unit has the object, or the write is not known. */
  const take = async (name: string, unit: FunctionTake, owner: { run: string; effect: string }): Promise<boolean> => {
    reserved.add(name);
    try {
      const after = await kube.patch<KubeObject>(FUNCTIONS, ns, name, takePatch(unit, owner));
      if (!sameTake(functionView(after)?.take, unit)) return false;
      took.set(name, after);
      return true;
    } catch (err) {
      if (isJudged(err)) return false;
      const now = await kube.get<KubeObject>(FUNCTIONS, ns, name).catch(() => undefined);
      if (now !== undefined && sameTake(functionView(now)?.take, unit)) {
        took.set(name, now);
        return true;
      }
      // The write can still land, so nobody gets this object any more.
      void release(name);
      return false;
    } finally {
      // The watch shows the take of another process a moment later. Until then the object must not look ready.
      const seen = (): boolean => view(name)?.taken !== false;
      if (seen()) reserved.delete(name);
      else {
        const stop = listen(name, () => {
          if (!seen()) return;
          stop();
          reserved.delete(name);
        });
      }
    }
  };

  const isReady = (v: FunctionView): boolean =>
    v.kind === "script" && v.selection !== undefined && !v.taken && !reserved.has(v.name);

  /** A pod for one unit of a Workspace: a ready one, or a new one. */
  const podOf = async (
    workspace: FunctionWorkspace,
    unit: FunctionTake,
    owner: { run: string; effect: string },
    wait: FunctionWait,
    fresh = false,
  ): Promise<{ name: string; from: "ready" | "new" }> => {
    for (const v of fresh ? [] : usable()) {
      if (!isReady(v) || !canDial(v) || !sameSelection(v.selection, workspace.selection)) continue;
      if (!hasLevels(v, workspace.levels)) continue;
      const got = await take(v.name, unit, owner);
      refill();
      if (wait.signal.aborted) {
        if (got) void release(v.name);
        wait.signal.throwIfAborted();
      }
      if (got) return { name: v.name, from: "ready" };
    }
    return { name: await create({ kind: "script", take: unit, owner }, wait), from: "new" };
  };

  /** The pod of the Scripts with no `pin` that a call is getting now, by the UID of the Workspace object. */
  const getting = new Map<string, Promise<{ name: string; from: "ready" | "new" }>>();

  // --- The bound on the pods of pinned Scripts ---------------------------------------------------------------

  type PinnedWaiter = { uid: string; admit: () => void; tell: (reason: string) => void };
  const pinnedQueue: PinnedWaiter[] = [];
  /** By the UID of the Workspace object: the asks that have a place and whose object no view shows yet. */
  const pinnedAsks = new Map<string, number>();
  const pinnedOf = (uid: string): number =>
    // A released object counts until it is gone: its pod can still be live.
    views().filter(
      (v) => v.take?.unit.kind === "pinned" && v.take.workspace.uid === uid && functionEnd(v) === undefined,
    ).length + (pinnedAsks.get(uid) ?? 0);
  /** Admit from the front of the queue what the bound permits now, and tell the rest why it waits. */
  const admitPinned = (): void => {
    for (const waiter of [...pinnedQueue]) {
      const held = pinnedOf(waiter.uid);
      if (held >= MAX_PINNED_SCRIPT_PODS) {
        waiter.tell(
          `${held} pinned Scripts of its Workspace have a script pod, and the bound is ${MAX_PINNED_SCRIPT_PODS}`,
        );
        continue;
      }
      pinnedQueue.splice(pinnedQueue.indexOf(waiter), 1);
      pinnedAsks.set(waiter.uid, (pinnedAsks.get(waiter.uid) ?? 0) + 1);
      waiter.admit();
    }
  };
  /** Wait for a place of the Workspace. It gives the function that ends the ask: call it when the object is known. */
  const pinnedPlace = async (uid: string, wait: FunctionWait): Promise<() => void> => {
    let told: string | undefined;
    let waiter!: PinnedWaiter;
    const admitted = new Promise<void>((resolve) => {
      waiter = {
        uid,
        admit: resolve,
        tell: (reason) => {
          if (reason !== told) wait.waits((told = reason));
        },
      };
    });
    const free = (): void => {
      const left = (pinnedAsks.get(uid) ?? 1) - 1;
      if (left > 0) pinnedAsks.set(uid, left);
      else pinnedAsks.delete(uid);
      admitPinned();
    };
    pinnedQueue.push(waiter);
    admitPinned();
    try {
      await settledOr(wait.signal, admitted);
    } catch (err) {
      const at = pinnedQueue.indexOf(waiter);
      if (at >= 0) pinnedQueue.splice(at, 1);
      else free();
      throw err;
    }
    return free;
  };

  // --- The pool ---------------------------------------------------------------------------------------------

  let wanted: readonly ReadyPods[] = [];
  let pool = false;
  /** By selection: how many creates are on their way, and the back-off after a ready pod that ended or a failed create. */
  const filling = new Map<string, { creates: number; backoff: number; timer?: ReturnType<typeof setTimeout> }>();
  const keyOf = (s: FunctionSelection): string => `${s.assembly}/${s.nodeClass ?? ""}`;
  const never = new AbortController().signal;

  const later = (at: { backoff: number; timer?: ReturnType<typeof setTimeout> }): void => {
    if (at.timer !== undefined) return;
    at.timer = setTimeout(() => {
      delete at.timer;
      refill();
    }, at.backoff);
    at.timer.unref();
    at.backoff = Math.min(at.backoff * 2, MAX_REFILL_MS);
  };

  /** Make the ready objects those that the pool wants. It runs on each change of an object. */
  const refill = (): void => {
    if (!pool || stopped || !objects().listed) return;
    const ready = views().filter((v) => isReady(v) && !released.has(v.name));
    const keep = new Set<string>();
    for (const want of wanted) {
      const key = keyOf(want);
      let at = filling.get(key);
      if (at === undefined) filling.set(key, (at = { creates: 0, backoff: backoffMs }));
      const mine = ready.filter((v) => sameSelection(v.selection, want));
      const live = mine.filter((v) => functionEnd(v) === undefined);
      if (live.length < mine.length) later(at);
      if (live.some(canDial)) at.backoff = backoffMs;
      // Those that can be dialed first: a pod that waits is the one to delete.
      for (const v of live.sort((a, b) => Number(canDial(b)) - Number(canDial(a))).slice(0, want.size))
        keep.add(v.name);
      if (at.timer !== undefined) continue;
      for (let n = live.length + at.creates; n < want.size; n++) {
        at.creates++;
        const { size: _, ...selection } = want;
        create({ kind: "script", selection }, { signal: never, waits: () => {} })
          .catch((err: unknown) => {
            log(orchestratorLine("ready-script-pod-failed", ["error", errorOf(err)]));
            later(at);
          })
          .finally(() => {
            at.creates--;
            refill();
          });
      }
    }
    for (const v of ready) if (!keep.has(v.name)) void release(v.name);
  };

  // --- The port ---------------------------------------------------------------------------------------------

  return {
    queryPod: ({ run, effect, assembly, deadlineSeconds }, wait) =>
      create({ kind: "query", assembly, deadlineSeconds, owner: { run, effect } }, wait),

    async scriptPod({ run, effect, workspace, pin, fresh }, wait) {
      await untilSynced(wait.signal);
      const { name, uid } = workspace;
      const owner = { run, effect };
      if (pin) {
        const free = await pinnedPlace(uid, wait);
        try {
          return await podOf(
            workspace,
            { workspace: { name, uid }, unit: { kind: "pinned", effect } },
            owner,
            wait,
            fresh,
          );
        } finally {
          free();
        }
      }
      const unit: FunctionTake = { workspace: { name, uid }, unit: { kind: "unpinned" } };
      for (;;) {
        wait.signal.throwIfAborted();
        const held = usable().find((v) => sameTake(v.take, unit));
        if (held !== undefined) return { name: held.name, from: "held" };
        const other = getting.get(uid);
        if (other === undefined) {
          const mine = podOf(workspace, unit, owner, wait, fresh);
          getting.set(uid, mine);
          try {
            return await mine;
          } finally {
            getting.delete(uid);
          }
        }
        // Another Script of the Workspace gets the pod. If its state exits first, this one asks.
        const got = await settledOr(
          wait.signal,
          other.catch(() => undefined),
        );
        if (got !== undefined) return { name: got.name, from: "held" };
      }
    },

    async ready(name, wait) {
      await untilSynced(wait.signal);
      let seen = objects().cache.has(name);
      let told: string | undefined;
      let unseen: ReturnType<typeof setTimeout> | undefined;
      try {
        return await new Promise<FunctionPod>((resolve, reject) => {
          const done = (fn: () => void): void => {
            stop();
            wait.signal.removeEventListener("abort", onAbort);
            fn();
          };
          const onAbort = (): void => done(() => reject(wait.signal.reason));
          const judge = (): void => {
            const v = view(name);
            seen ||= objects().cache.has(name);
            if (released.has(name)) return done(() => reject(new FunctionPodEnded("the Function object was deleted")));
            if (v === undefined) {
              if (!seen && made.has(name)) return;
              return done(() => reject(new FunctionPodEnded("the Function object is gone")));
            }
            const end = functionEnd(v);
            if (end !== undefined) return done(() => reject(new FunctionPodEnded(end.reason, end.refused)));
            if (canDial(v) && (v.kind === "query" ? hasLevels(v, QUERY_LEVELS) : v.accepted)) {
              const own = functionKey(opts.signingKey, name);
              if (v.value === undefined || v.orchestratorKey !== own.publicKey) {
                const reason =
                  "the Function object does not hold the Orchestrator's key for its name, or holds no value";
                return done(() => reject(new FunctionPodEnded(reason)));
              }
              return done(() => resolve({ name, ip: v.ip!, value: v.value!, own }));
            }
            const why = functionWait(v);
            if (why !== told) wait.waits((told = why));
          };
          const stop = listen(name, judge);
          wait.signal.addEventListener("abort", onAbort, { once: true });
          if (wait.signal.aborted) return onAbort();
          // An object that went between two lists of the watch is never shown: one question by name finds that.
          unseen = setTimeout(() => {
            if (seen) return;
            kube
              .get<KubeObject>(FUNCTIONS, ns, name)
              .then((obj) => {
                if (obj !== undefined || objects().cache.has(name)) return;
                made.delete(name);
                tell(name);
              })
              .catch(() => {});
          }, opts.unseenMs ?? 30_000);
          judge();
        });
      } finally {
        clearTimeout(unseen);
      }
    },

    onEnd(name, ended) {
      let heard = false;
      const hear = (): void => {
        const v = view(name);
        const reason = v === undefined ? "the Function object is gone" : functionEnd(v)?.reason;
        if (heard || reason === undefined || !objects().listed) return;
        heard = true;
        stop();
        ended(reason);
      };
      const stop = listen(name, hear);
      queueMicrotask(hear);
      return () => {
        heard = true;
        stop();
      };
    },

    release,

    async releaseEffect(effect, signal) {
      await untilSynced(signal);
      await Promise.all(
        views()
          .filter((v) => v.effect === effect && !released.has(v.name))
          .map((v) => release(v.name)),
      );
    },

    async releaseWorkspace(uid) {
      // With no watch, this process asked for no script pod, and the garbage collector deletes those of an earlier one.
      if (watch === undefined) return;
      await synced;
      await Promise.all(
        views()
          .filter((v) => v.take?.workspace.uid === uid)
          .map((v) => release(v.name)),
      );
    },

    keepReady(next) {
      wanted = next.filter((w) => w.size > 0);
      pool = true;
      for (const [key, at] of filling) {
        if (wanted.some((w) => keyOf(w) === key) || at.creates > 0) continue;
        clearTimeout(at.timer);
        filling.delete(key);
      }
      objects();
      refill();
    },

    async sweep(live) {
      const { items } = await kube.list<KubeObject>(FUNCTIONS, ns, {});
      const dead = items
        .slice(0, MAX_DELETES)
        .flatMap((item) => functionView(item) ?? [])
        // A ready object is of no run. The pool deletes those that it does not want, and with no pool nothing wants one.
        // One whose delete was given up goes in each case.
        .filter(
          (v) =>
            owed.has(v.name) ||
            (v.selection !== undefined && !v.taken ? !pool : v.run === undefined || !live(v.run, v.effect)),
        );
      await Promise.all(dead.map((o) => release(o.name)));
      return dead.map((o) => o.name);
    },

    counts() {
      // A scrape of the metrics starts no watch: an Instance that ran no function has none.
      if (watch === undefined) return [];
      const count = new Map<string, FunctionPodCount>();
      for (const v of usable()) {
        if (v.kind === undefined) continue;
        const state = v.kind === "script" && !v.taken ? "ready" : "serving";
        if (state === "ready" && !canDial(v)) continue;
        const key = `${v.kind}/${state}`;
        count.set(key, { kind: v.kind, state, count: (count.get(key)?.count ?? 0) + 1 });
      }
      return [...count.values()];
    },

    stop() {
      stopped = true;
      for (const at of filling.values()) clearTimeout(at.timer);
      clearTimeout(owing);
      watch?.stop();
    },
  };
}

/** What `promise` gives, or the abort of `signal`, whichever comes first. */
function settledOr<T>(signal: AbortSignal, promise: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/** Wait `ms`, or reject when `signal` aborts. */
async function pause(ms: number, signal: AbortSignal): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await settledOr(signal, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms))));
  } finally {
    clearTimeout(timer);
  }
}
