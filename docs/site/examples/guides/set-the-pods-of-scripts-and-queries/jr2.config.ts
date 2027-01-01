import { defineConfig } from "@jr2/orchestrator";

export default defineConfig({
  sandbox: {
    nodeClasses: { highmem: { nodeSelector: { pool: "highmem" } } },
  },
  functions: {
    readyScriptPods: {
      // One ready script pod on the nodes of the Instance.
      default: 1,
      // None on the large nodes: a Script there waits for a new pod.
      nodeClasses: { highmem: 0 },
    },
    // At most 8 Queries of the Instance run at one time, and at most 2 start in one second.
    maxQueryPods: 8,
    queryPodStartsPerSecond: 2,
  },
});
