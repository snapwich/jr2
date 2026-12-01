import { test } from "node:test";
import assert from "node:assert/strict";
import { removeRepoView } from "../src/repo-view.ts";

type Pod = Record<string, unknown>;

/** A cluster with the cache agent's DaemonSet in the view form, its pods, and a rollout that ends or not. */
function mkKube(pods: Pod[], rollout: () => Promise<void>) {
  return {
    listJson: async <T>(o: { kind: string }): Promise<T[]> => {
      if (o.kind === "daemonset") {
        return [
          {
            metadata: { name: "jr2-repo-cache", labels: { app: "jr2-repo-cache" } },
            spec: {
              selector: { matchLabels: { app: "jr2-repo-cache" } },
              template: {
                metadata: { labels: { app: "jr2-repo-cache" } },
                spec: {
                  initContainers: [{ name: "view", image: "jr2-operator:7" }],
                  containers: [{ name: "agent", image: "jr2-operator:7" }],
                },
              },
            },
          },
        ] as T[];
      }
      if (o.kind === "pod") return pods as T[];
      return [];
    },
    apply: async () => {},
    waitRollout: rollout,
    logs: async () => "",
  };
}

const failed = "jr2.repo-view fail cannot unmount /host/view: device or resource busy\n";

// A removal that fails exits 1, so the kubelet starts the init container again, the pod never gets ready and the
// rollout times out. The cause of each node is then in the last end of the init container, and the warning names it
// (ADR-0085).
test("a removal of the view that fails on a node names the node and the cause, also when the rollout times out", async () => {
  const pods = [
    {
      metadata: { name: "jr2-repo-cache-a" },
      spec: { nodeName: "node-a" },
      status: {
        initContainerStatuses: [
          {
            name: "view-remove",
            state: { waiting: { reason: "CrashLoopBackOff" } },
            lastState: { terminated: { exitCode: 1, message: failed } },
          },
        ],
      },
    },
    {
      metadata: { name: "jr2-repo-cache-b" },
      spec: { nodeName: "node-b" },
      status: {
        initContainerStatuses: [
          { name: "view-remove", state: { terminated: { exitCode: 0, message: "jr2.repo-view ok view=removed\n" } } },
        ],
      },
    },
  ];
  const lines: string[] = [];
  const kube = mkKube(pods, async () => {
    throw new Error("Command failed: kubectl rollout status\nerror: timed out waiting for the condition");
  });
  await removeRepoView(kube, { namespace: "myinst", log: (l) => lines.push(l) });
  const all = lines.join("\n");
  assert.match(all, /node-a keeps the read-only view: fail cannot unmount \/host\/view: device or resource busy/);
  assert.doesNotMatch(all, /node-b keeps/);
  assert.match(all, /the read-only view was not removed from each node \(Command failed: kubectl rollout status\)/);
});

test("a removal that ends on each node prints no warning", async () => {
  const pods = [
    {
      metadata: { name: "jr2-repo-cache-a" },
      spec: { nodeName: "node-a" },
      status: {
        initContainerStatuses: [
          { name: "view-remove", state: { terminated: { exitCode: 0, message: "jr2.repo-view ok view=removed\n" } } },
        ],
      },
    },
  ];
  const lines: string[] = [];
  await removeRepoView(
    mkKube(pods, async () => {}),
    { namespace: "myinst", log: (l) => lines.push(l) },
  );
  assert.deepEqual(
    lines.filter((l) => l.startsWith("warning")),
    [],
  );
});
