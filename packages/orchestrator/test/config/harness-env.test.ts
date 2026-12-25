// The env of a container from the user (ADR-0059, ADR-0076): each key of an `envFrom` source is an
// entry of its own, so an edit of the source after `jr2 up` cannot add a name that no one checked to
// a container. The order of precedence is Kubernetes' own.

import { test } from "node:test";
import assert from "node:assert/strict";
import { containerEnvOf, envFromSkipped, MAX_USER_ENV } from "../../src/config/harness-env.ts";

const keys = new Map<string, readonly string[]>([
  ["secret/team-env", ["REGION", "ZONE", "LOG_LEVEL"]],
  ["configmap/gw", ["URL", "ZONE"]],
  ["configmap/odd", ["tls.crt", "GOOD"]],
]);

test("each key of an envFrom source is an entry of its own: a secretKeyRef or a configMapKeyRef, with its prefix", () => {
  const env = containerEnvOf(
    "harness",
    { envFrom: [{ secretRef: { name: "team-env" } }, { prefix: "GW_", configMapRef: { name: "gw" } }] },
    "jr2-harness-env",
    keys,
  );
  assert.deepEqual(env, [
    { name: "REGION", valueFrom: { secretKeyRef: { name: "team-env", key: "REGION" } } },
    { name: "ZONE", valueFrom: { secretKeyRef: { name: "team-env", key: "ZONE" } } },
    { name: "LOG_LEVEL", valueFrom: { secretKeyRef: { name: "team-env", key: "LOG_LEVEL" } } },
    { name: "GW_URL", valueFrom: { configMapKeyRef: { name: "gw", key: "URL" } } },
    { name: "GW_ZONE", valueFrom: { configMapKeyRef: { name: "gw", key: "ZONE" } } },
  ]);
});

test("an env entry wins over an envFrom key of the same name, and of two sources with one key the later wins, as in Kubernetes", () => {
  const env = containerEnvOf(
    "sandbox",
    {
      env: [
        { name: "LOG_LEVEL", value: "debug" },
        { name: "REGION", valueFrom: { configMapKeyRef: { name: "team", key: "region" } } },
      ],
      envFrom: [{ secretRef: { name: "team-env" } }, { configMapRef: { name: "gw" } }],
    },
    "jr2-sandbox-env",
    keys,
  );
  assert.deepEqual(env, [
    { name: "LOG_LEVEL", valueFrom: { secretKeyRef: { name: "jr2-sandbox-env", key: "LOG_LEVEL" } } },
    { name: "REGION", valueFrom: { configMapKeyRef: { name: "team", key: "region" } } },
    { name: "URL", valueFrom: { configMapKeyRef: { name: "gw", key: "URL" } } },
    { name: "ZONE", valueFrom: { configMapKeyRef: { name: "gw", key: "ZONE" } } },
  ]);
  // Each name once: the operator refuses a name set two times.
  assert.equal(new Set(env.map((e) => e.name)).size, env.length);
});

test("a key that is not a variable name with its prefix reaches no container, and jr2 up can name it", () => {
  const ref = { configMapRef: { name: "odd" } };
  assert.deepEqual(
    containerEnvOf("harness", { envFrom: [ref] }, "jr2-harness-env", keys).map((e) => e.name),
    ["GOOD"],
  );
  assert.deepEqual(envFromSkipped(ref, keys), ["tls.crt"]);
});

test("a source whose keys jr2 up did not read, and more entries than the bound, are refused", () => {
  assert.throws(
    () => containerEnvOf("harness", { envFrom: [{ configMapRef: { name: "absent" } }] }, "jr2-harness-env", keys),
    /configmap\/absent were not read/,
  );
  const many = new Map([["secret/big", Array.from({ length: MAX_USER_ENV + 1 }, (_, i) => `K${i}`)]]);
  assert.throws(
    () => containerEnvOf("sandbox", { envFrom: [{ secretRef: { name: "big" } }] }, "jr2-sandbox-env", many),
    new RegExp(
      `sandbox\\.env and the keys that sandbox\\.envFrom loads are ${MAX_USER_ENV + 1} variables, above ${MAX_USER_ENV}`,
    ),
  );
});
