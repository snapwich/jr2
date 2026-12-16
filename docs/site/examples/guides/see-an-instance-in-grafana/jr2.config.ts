import { defineConfig } from "@jr2/orchestrator";

export default defineConfig({
  metrics: {
    // jr2 up writes the ServiceMonitors that a Prometheus Operator reads. The Orchestrator serves its
    // metrics on port 9464 with or without this key.
    serviceMonitor: true,
  },
});
