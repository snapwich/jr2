// The Command pods, in-process and socket-free (ADR-0010): a `CommandPods` that keeps each Command
// object it was asked to write, in the object's own shape, and lets a test write its status as the
// operator would (ADR-0068). Each object goes through `commandObject` and `commandView`, so a test
// reads what the port writes and what the Orchestrator reads back.

import type { CommandAsk, CommandPods } from "../src/cluster/command-kube.ts";
import {
  commandName,
  commandObject,
  commandValue,
  commandView,
  type CommandView,
} from "../src/cluster/command-object.ts";
import type { KubeObject } from "../src/cluster/kube-client.ts";

export class FakeCommandPods implements CommandPods {
  /** Each object as written, by name: the body that the create sent. */
  readonly objects = new Map<string, KubeObject & { spec: Record<string, unknown>; status?: unknown }>();
  /** Every create, in order: the ask, the name and the value. */
  readonly created: Array<CommandAsk & { name: string; value: string }> = [];
  /** Every delete, by name, in order. */
  readonly deleted: string[] = [];
  /** When set, a create is refused with this error. */
  refuseCreate?: Error;
  /** The watch's first list has landed. */
  synced = true;

  async create(ask: CommandAsk): Promise<{ name: string; value: string }> {
    if (this.refuseCreate) throw this.refuseCreate;
    const name = commandName();
    const value = commandValue();
    const body = commandObject({ name, namespace: "jr2-test", value, ...ask });
    body.metadata = { ...body.metadata, uid: `uid-${name}`, creationTimestamp: new Date().toISOString() };
    this.objects.set(name, body);
    this.created.push({ ...ask, name, value });
    return { name, value };
  }

  view(name: string): CommandView | undefined {
    const obj = this.objects.get(name);
    return obj === undefined ? undefined : commandView(obj);
  }

  ofEffect(effect: string): CommandView | undefined {
    let newest: CommandView | undefined;
    for (const name of this.objects.keys()) {
      const v = this.view(name);
      if (v?.effect === effect && (newest === undefined || (v.created ?? 0) >= (newest.created ?? 0))) newest = v;
    }
    return newest;
  }

  async release(effect: string): Promise<string[]> {
    const names = [...this.objects.keys()].filter((n) => this.view(n)?.effect === effect);
    for (const n of names) {
      this.objects.delete(n);
      this.deleted.push(n);
    }
    return names;
  }

  async sweep(live: (run: string) => boolean): Promise<string[]> {
    const names = [...this.objects.keys()].filter((n) => {
      const run = this.view(n)?.run;
      return run === undefined || !live(run);
    });
    for (const n of names) {
      this.objects.delete(n);
      this.deleted.push(n);
    }
    return names;
  }

  stop(): void {}

  /** Write the status of the newest object, as the operator would. */
  setStatus(status: unknown, name = this.created.at(-1)?.name): void {
    const obj = name === undefined ? undefined : this.objects.get(name);
    if (obj === undefined) throw new Error(`no Command object ${name}`);
    obj.status = status;
    obj.metadata = { ...obj.metadata, resourceVersion: String(Date.now()) };
  }

  /** The objects that are there now, by name. */
  live(): string[] {
    return [...this.objects.keys()];
  }
}
