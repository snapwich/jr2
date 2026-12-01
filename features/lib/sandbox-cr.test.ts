// The tiers' reading of a Sandbox CR (sandbox-cr.ts).

import { test } from "node:test";
import assert from "node:assert/strict";
import { attachmentOf, repoKeysOf, sandboxPhase, type SandboxCR } from "./sandbox-cr.ts";

const cr = (annotations: Record<string, string>, ready: boolean): SandboxCR => ({
  metadata: { name: "ws", annotations },
  spec: {
    podTemplate: {
      metadata: { annotations: { "v1.multus-cni.io/default-network": "ns/jr2-fence-3" } },
      spec: { volumes: [{ name: "repo-app-1", hostPath: { path: "/x" } }, { name: "work" }] },
    },
  },
  status: { conditions: [{ type: "Ready", status: ready ? "True" : "False" }] },
});

test("Ready needs agent-sandbox's Ready and the recorded UID; the verdict is Lost", () => {
  assert.equal(sandboxPhase(cr({ "jr2.dev/pod-uid": "u" }, true)), "Ready");
  assert.equal(sandboxPhase(cr({}, true)), "Pending", "nothing attaches to a pod that is not recorded");
  assert.equal(sandboxPhase(cr({ "jr2.dev/pod-uid": "u" }, false)), "Pending");
  assert.equal(sandboxPhase(cr({ "jr2.dev/pod-uid": "u", "jr2.dev/lost": "{}" }, true)), "Lost");
});

test("the attachment and the Repo keys come from the template", () => {
  assert.equal(attachmentOf(cr({}, true)), "jr2-fence-3");
  assert.deepEqual(repoKeysOf(cr({}, true)), ["app-1"]);
});
