// The memory guard in a Kata guest (ADR-0061, ADR-0085): the `sandboxed` body at the kit Size (2Gi, 1 cpu), which the
// Instance's own default (1Gi) does not give. The Harness's share is its guard's limit, and the VM is sized from the
// Size and jr2's handler's `overhead_memory`, so the guard, not the guest's OOM killer, ends a process that passes it.
import { workspace } from "@jr2/orchestrator";
import { body } from "./_body.ts";

export const machine = workspace(body, {
  resources: { limits: { memory: "2Gi", cpu: "1" } },
  repos: { app: { url: "http://seed.jr2-e2e-seed.svc.cluster.local/app.git", ref: "main" } },
});
