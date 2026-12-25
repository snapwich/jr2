import { readFile } from "node:fs/promises";
// The probe commands of the Kit images (build.ts KIT_COMMANDS, ADR-0063) against the start order of a
// Custodian (ADR-0058): the operator makes the Sandbox, and so the guest agent, only after the
// Custodian pod is Ready. So the probe of the `harness` container must pass while no guest agent has
// connected, or the pod is never Ready and its startup probe ends the container.

import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { KIT_COMMANDS } from "../src/converge/build.ts";

type Listening = { address: { port: number }; close: () => Promise<void> };
const wire = (await import(new URL("../../harness/src/server/custodian-wire.ts", import.meta.url).href)) as {
  KEYS_PORT: number;
  HEALTH_PORT: number;
  serveKeys: (publicKey: string, opts: { port?: number; host?: string }) => Promise<Listening>;
  serveHealth: (ready: () => boolean, opts: { port?: number }) => Promise<Listening>;
};

test("the harness probe passes before the guest agent connects, because the Sandbox comes after Ready (ADR-0058, ADR-0063)", async () => {
  const argv = KIT_COMMANDS.harness.probe;
  assert.deepEqual(argv.slice(0, 2), ["/usr/local/bin/jr2-probe", "http"]);
  const url = new URL(argv[2]!);
  assert.equal(url.hostname, "127.0.0.1");
  const port = Number(url.port);
  // The two listeners of the Harness that a loopback probe can reach, each in its state before
  // the guest agent connects (custodian-main.ts: `ready` is false until then).
  const raw = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const keys = await wire.serveKeys(raw.toString("base64"), { port: 0, host: "127.0.0.1" });
  const health = await wire.serveHealth(() => false, { port: 0 });
  try {
    const at = { [wire.KEYS_PORT]: keys.address.port, [wire.HEALTH_PORT]: health.address.port }[port];
    assert.ok(at !== undefined, `the probe asks port ${port}, which no listener of the Harness serves`);
    const res = await fetch(`http://127.0.0.1:${at}${url.pathname}`);
    await res.arrayBuffer();
    assert.ok(res.status >= 200 && res.status < 300, `the probe gets ${res.status} before the guest agent connects`);
  } finally {
    await keys.close();
    await health.close();
  }
});

test("no probe names a port that no program serves: the Effector's probe asks its health port 8083 on its loopback", async () => {
  // packages/custodian/cmd/effector/custodian.go serves `/healthz` on 127.0.0.1:8083 (ADR-0063); the converged
  // ConfigMap's `kit.effector.probe` is this command (packages/operator/testdata/converged.json).
  const src = await readFile(new URL("../../custodian/cmd/effector/custodian.go", import.meta.url), "utf8");
  assert.match(src, /127\.0\.0\.1:8083\s+\/healthz/);
  assert.deepEqual(
    [...KIT_COMMANDS.effector.probe],
    ["/usr/local/bin/jr2-probe", "http", "http://127.0.0.1:8083/healthz"],
  );
  for (const [name, c] of Object.entries(KIT_COMMANDS) as Array<[string, { probe: readonly string[] }]>) {
    for (const word of c.probe) {
      if (!word.startsWith("http://")) continue;
      // The shared names of the Custodian's plain-HTTP listeners: the keys of each container, and the
      // Effector's health port on its loopback.
      const allowed = name === "effector" ? ["8083"] : ["8080", "8081", "8082"];
      assert.ok(allowed.includes(new URL(word).port), `${name}: ${word}`);
    }
  }
});
