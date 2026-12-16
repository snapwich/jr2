import { defineConfig } from "@jr2/orchestrator";

export default defineConfig({
  traces: {
    // The OTLP/HTTP receiver of Tempo, in the namespace monitoring. jr2 posts to <endpoint>/v1/traces.
    // Write a literal: the Orchestrator reads this file in its pod, where .env is not.
    endpoint: "http://tempo.monitoring:4318",
  },
});
