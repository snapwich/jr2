// One boot of an Orchestrator's RunHost on a store on disk, for the busy-mark tests (ADR-0007,
// B-4). The process ENDS where a run ends a real one: inside a transition (`approve`'s action) or
// inside the restore (the `reconcile` of the run). `node _busy-mark-boot.ts <db> <mode>`:
//   start          start a run of `ends`, then send it the event whose transition ends the process
//   restore        restore, print the outcome as one JSON line, close and exit 0
//   restore-send   restore, then send the event whose transition ends the process
//   restore-end    end the process inside the restore of the run
// `node --test` loads this file as it loads each file of `test/`; with no arguments it does nothing.
import { jr2Setup } from "../../src/authoring/setup.ts";
import { RunHost } from "../../src/runs/run-host.ts";
import { SqliteSnapshotStore } from "../../src/runs/snapshot-store.ts";
import { approveDef } from "../_fixtures.ts";

const [db, mode] = process.argv.slice(2) as [string, string];
if (!db || !mode) process.exit(0);
const ENDED = 70;

const machine = jr2Setup({ types: {} as { context: Record<string, never> }, events: [approveDef] }).createMachine({
  id: "ends",
  context: {},
  initial: "review",
  states: {
    review: {
      invoke: { src: "gate", input: { gate: "go", accepts: ["approve"] } },
      on: {
        approve: {
          target: "approved",
          // The transition that ends the process: as an out-of-memory kill or a loop would.
          actions: () => process.exit(ENDED),
        },
      },
    },
    approved: {},
  },
});

const store = new SqliteSnapshotStore(db);
await store.init();
const host = new RunHost({
  store,
  ...(mode === "restore-end" ? { reconcile: () => process.exit(ENDED) } : {}),
});
host.register({ name: "ends", machine, provide: () => ({}) });

const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

if (mode === "start") {
  const { runId } = await host.start("ends", {});
  await settle();
  console.log(JSON.stringify({ runId }));
  host.sendToGate(runId, "go", { type: "approve" });
} else {
  const restored = await host.restore();
  console.log(JSON.stringify(restored));
  if (mode === "restore-send") {
    const runId = restored.reattached[0];
    if (runId) host.sendToGate(runId, "go", { type: "approve" });
  }
  await settle();
  await host.close();
  await store.close();
  process.exit(0);
}
