// The rest of a shared Instance (shared-kind.ts), with a kubectl that this file answers: the pods of a function that stay
// and those that a run must take with it (ADR-0090).

import assert from "node:assert/strict";
import { test } from "node:test";
import type { JR2Client } from "@jr2/cli";
import { rest } from "./shared-kind.ts";

type Item = { metadata: Record<string, unknown>; spec?: unknown; status?: unknown };
const ready = { conditions: [{ type: "Ready", status: "True" }] };
const podOf = (kind: string, owner: string): Item => ({
  metadata: { name: `${owner}-pod`, ownerReferences: [{ kind, name: owner }] },
  status: ready,
});
const pool: Item = { metadata: { name: "f-ready" }, spec: { kind: "script", selection: {} } };

/** A namespace whose Function objects and pods change at each read, the last ones for each later read. */
const kubectl = (reads: Array<{ functions: Item[]; pods: Item[] }>) => {
  let at = 0;
  return async (args: string[]): Promise<string> => {
    const now = reads[Math.min(at, reads.length - 1)]!;
    if (args[1] === "functions.jr2.dev") return JSON.stringify({ items: now.functions });
    if (args[1] === "pods") {
      at += 1;
      return JSON.stringify({ items: now.pods });
    }
    return "";
  };
};
const client = { allRuns: async () => [] } as unknown as JR2Client;

test("a ready script pod of the pool is at rest; a taken one and a query pod are waited for", async () => {
  const orchestrator = podOf("ReplicaSet", "jr2-orchestrator-abc");
  const rested = { functions: [pool], pods: [orchestrator, podOf("Function", "f-ready")] };
  const query: Item = { metadata: { name: "f-query" }, spec: { kind: "query", query: {} } };
  const taken: Item = { metadata: { name: "f-taken" }, spec: { kind: "script", selection: {}, take: {} } };
  let reads = 0;
  const busy = [
    { functions: [pool, query], pods: rested.pods },
    { functions: [pool, taken], pods: rested.pods },
    // The object is gone and its pod still stops.
    { functions: [pool], pods: [...rested.pods, podOf("Function", "f-taken")] },
    rested,
  ];
  const run = kubectl(busy);
  const counted = async (args: string[]) => {
    if (args[1] === "pods") reads += 1;
    return run(args);
  };
  assert.equal(await rest(counted, client, []), undefined);
  assert.equal(reads, 4, "each of the three states before is not at rest");
});
