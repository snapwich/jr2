// The Command pods on Kubernetes (ADR-0001, ADR-0068): the Orchestrator asks for one Command pod
// with one Command object, reads only that object's status, and deletes the object when it has
// read the command's outcome. The operator makes the pod one time, owned by the object, and the
// object is owned by its Workspace object, so a release of the Workspace takes it too.
//
//   create   write one Command object: its Workspace object, the Effect's slot, a new random value,
//            and the labels of the run and the Effect.
//   view     the newest Command object of an Effect, as the watch last saw it.
//   release  delete each Command object of an Effect (found by its label, from a fresh list, so a
//            restart loses none). The operator then deletes the pod.
//   sweep    delete each Command object whose run is not live: a delete that a crash lost.
//
// The objects are the Orchestrator's to delete, and nothing else of the cluster is: the list and
// the watch select by the Effect's label, which only this Orchestrator writes.

import { errorOf, orchestratorLine } from "../lib/log.ts";
import { COMMANDS, type KubeClient, type KubeObject } from "./kube-client.ts";
import { watchKind, type KindWatch } from "./kube-watch.ts";
import { LABEL_SANDBOX_RUN } from "../config/names.ts";
import {
  commandName,
  commandObject,
  commandValue,
  commandView,
  LABEL_COMMAND_EFFECT,
  type CommandView,
} from "./command-object.ts";

/** One ask for a Command pod. */
export type CommandAsk = {
  /** The name of the Command's Workspace object. */
  workspace: string;
  /** The Effect's slot in the Assembly. */
  slot: string;
  run: string;
  effect: string;
};

/** The port of the Command pods, as a credentialed `command` Effect drives it (ADR-0068). */
export interface CommandPods {
  /** Write one Command object; answers its name and its random value. */
  create(ask: CommandAsk): Promise<{ name: string; value: string }>;
  /** True once the watch's first list has landed. Before it, `view` knows nothing. */
  readonly synced: boolean;
  /** The Command object of this name, as last seen, or undefined. */
  view(name: string): CommandView | undefined;
  /** The newest Command object of an Effect, as last seen, or undefined. */
  ofEffect(effect: string): CommandView | undefined;
  /** Delete each Command object of an Effect; answers their names. */
  release(effect: string): Promise<string[]>;
  /** Delete each Command object whose run `live` does not hold; answers their names. */
  sweep(live: (run: string) => boolean): Promise<string[]>;
  /** Stop the watch. */
  stop(): void;
}

export type KubeCommandsOptions = {
  namespace: string;
  client: KubeClient;
  log?: (line: string) => void;
};

/** The most objects of one list that a release or a sweep deletes. */
const MAX_DELETES = 4096;

export function kubeCommands(opts: KubeCommandsOptions): CommandPods {
  const ns = opts.namespace;
  const kube = opts.client;
  const log = opts.log ?? ((line: string) => console.warn(line));
  let watch: KindWatch<KubeObject> | undefined;
  let synced = false;
  const objects = (): KindWatch<KubeObject> =>
    (watch ??= watchKind<KubeObject>(kube, COMMANDS, {
      namespace: ns,
      labelSelector: LABEL_COMMAND_EFFECT,
      backoffMs: 500,
      log,
      what: "Command",
      changed: () => undefined,
      synced: () => {
        synced = true;
      },
    }));

  const viewOf = (name: string): CommandView | undefined => {
    const obj = objects().cache.get(name);
    const view = obj === undefined ? undefined : commandView(obj);
    return view?.name === name ? view : undefined;
  };

  const namesOf = async (selector: string): Promise<Array<{ name: string; run?: string }>> => {
    const { items } = await kube.list<KubeObject>(COMMANDS, ns, { labelSelector: selector });
    const out: Array<{ name: string; run?: string }> = [];
    for (const item of items.slice(0, MAX_DELETES)) {
      const v = commandView(item);
      if (v !== undefined) out.push({ name: v.name, ...(v.run ? { run: v.run } : {}) });
    }
    return out;
  };

  const remove = async (names: string[]): Promise<string[]> => {
    const done: string[] = [];
    for (const name of names) {
      try {
        await kube.delete(COMMANDS, ns, name);
        done.push(name);
      } catch (err) {
        log(orchestratorLine("command-delete-failed", ["command", name], ["error", errorOf(err)]));
      }
    }
    return done;
  };

  return {
    async create(ask) {
      objects();
      const name = commandName();
      const value = commandValue();
      await kube.create(COMMANDS, ns, commandObject({ name, namespace: ns, value, ...ask }));
      return { name, value };
    },
    get synced() {
      objects();
      return synced;
    },
    view: (name) => viewOf(name),
    ofEffect(effect) {
      let newest: CommandView | undefined;
      for (const name of objects().cache.keys()) {
        const v = viewOf(name);
        if (v?.effect !== effect) continue;
        if (newest === undefined || (v.created ?? 0) >= (newest.created ?? 0)) newest = v;
      }
      return newest;
    },
    async release(effect) {
      // The label value is checked before it is put in a selector: no selector can be written into it.
      if (!/^[A-Za-z0-9]([A-Za-z0-9._-]{0,61}[A-Za-z0-9])?$/.test(effect)) return [];
      return remove((await namesOf(`${LABEL_COMMAND_EFFECT}=${effect}`)).map((o) => o.name));
    },
    async sweep(live) {
      const all = await namesOf(`${LABEL_COMMAND_EFFECT},${LABEL_SANDBOX_RUN}`);
      return remove(all.filter((o) => o.run === undefined || !live(o.run)).map((o) => o.name));
    },
    stop: () => watch?.stop(),
  };
}
