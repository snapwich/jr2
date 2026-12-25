// The seam that dials a Harness in a Custodian (ADR-0058): each name that a registration records is
// a placement with its derived key, or the seam throws. A host with Harness keys never gives the
// plain path, which has no credential.

import { test } from "node:test";
import assert from "node:assert/strict";
import { pinnedHarnesses } from "../../src/server/instance.ts";
import { INSTANCE_HARNESS_SERVICE } from "../../src/config/names.ts";
import { placementKey } from "../../src/cluster/placement-key.ts";

const SIGNING = Buffer.alloc(32, 3);

test("the seam gives the placement's derived key, and `instance` for the Instance Harness's Service name", async () => {
  const asked: string[] = [];
  const seam = pinnedHarnesses(SIGNING, async (placement) => (asked.push(placement), `key-of:${placement}`));

  const ws = seam("ws-1");
  assert.equal(ws.own, placementKey(SIGNING, "ws-1"));
  assert.equal(await (ws.harnessKey as () => Promise<string>)(), "key-of:ws-1");

  const instance = seam(INSTANCE_HARNESS_SERVICE);
  assert.equal(instance.own, placementKey(SIGNING, "instance"));
  assert.equal(await (instance.harnessKey as () => Promise<string>)(), "key-of:instance");
  assert.deepEqual(asked, ["ws-1", "instance"]);
});

test("a name that is no placement throws and names it: never the plain path", () => {
  const seam = pinnedHarnesses(SIGNING, async () => "k");
  for (const name of ["", "Not_A_Placement", "-ws", "a".repeat(254)]) {
    assert.throws(
      () => seam(name),
      (err: Error) => err.message.includes(JSON.stringify(name)) && /no mutual TLS/.test(err.message),
      `${JSON.stringify(name).slice(0, 20)} is refused`,
    );
  }
});
