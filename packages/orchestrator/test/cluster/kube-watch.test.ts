// The re-list count of the watches (ADR-0087): a list after the first list of a watch counts
// once; the first list and a resume from the last resourceVersion count nothing.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { KubeClient, KubeObject } from "../../src/cluster/kube-client.ts";
import { kubeRelists, watchKind } from "../../src/cluster/kube-watch.ts";

/** A client whose list always answers, and whose watches answer `streams` in order: each an
 * array of events, then the stream ends. Past the last one, a watch waits for its stop. */
function fakeClient(streams: Array<Array<{ type: string; object: KubeObject }>>) {
  let lists = 0;
  const client = {
    list: async () => {
      lists++;
      return { items: [{ metadata: { name: "a", resourceVersion: String(lists) } }], resourceVersion: String(lists) };
    },
    watch: (_kind: unknown, _ns: string, opts: { signal?: AbortSignal }) =>
      (async function* () {
        const next = streams.shift();
        if (next !== undefined) {
          yield* next;
          return;
        }
        await new Promise<void>((resolve) => opts.signal?.addEventListener("abort", () => resolve(), { once: true }));
      })(),
  } as unknown as KubeClient;
  return { client, lists: () => lists };
}

const until = async (check: () => boolean) => {
  const end = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > end) throw new Error("the condition never held");
    await new Promise((r) => setTimeout(r, 2));
  }
};

const opts = {
  namespace: "ns",
  backoffMs: 1,
  log: () => {},
  what: "test",
  changed: () => {},
  synced: () => {},
};

test("a list after the first list of a watch counts as a re-list; the first list does not", async () => {
  const before = kubeRelists();
  const { client, lists } = fakeClient([[{ type: "ERROR", object: {} }]]);
  const watch = watchKind(client, "pods" as never, opts);
  try {
    await until(() => lists() === 2);
    // The second list is the one re-list: after it, the watch waits.
    await until(() => kubeRelists() - before === 1);
    assert.equal(kubeRelists() - before, 1);
  } finally {
    watch.stop();
  }
});

test("a resume from the last resourceVersion is not a re-list", async () => {
  const before = kubeRelists();
  const resumed = { type: "MODIFIED", object: { metadata: { name: "a", resourceVersion: "9" } } };
  const { client, lists } = fakeClient([[resumed], [resumed]]);
  const watch = watchKind(client, "pods" as never, opts);
  try {
    await until(() => watch.cache.get("a")?.metadata?.resourceVersion === "9");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(lists(), 1);
    assert.equal(kubeRelists() - before, 0);
  } finally {
    watch.stop();
  }
});
