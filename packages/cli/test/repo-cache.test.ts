// The Instance's Repo cache (ADR-0051, ADR-0084): what `jr2 up` applies is the operator's
// `instancecache.Objects` for the same Shape, which `operator/testdata/repo-cache.objects.json` holds.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { probeLines, repoCacheConfigMap, repoCacheObjects, repoCacheProbeArgv } from "../src/repo-cache.ts";

test("the cache's objects for the golden Shape are operator/testdata/repo-cache.objects.json", async () => {
  // The Shape of goldenShape() in operator/internal/instancecache/objects_golden_test.go.
  const got = repoCacheObjects({
    namespace: "jr2-demo",
    image:
      "ghcr.io/snapwich/jr2-repo-cache:0.10.0@sha256:9999999999999999999999999999999999999999999999999999999999999999",
    labels: { "app.kubernetes.io/part-of": "jr2", "jr2.dev/instance": "demo" },
    storage: "20Gi",
    credentialSecrets: ["jr2-git-0123abcd", "jr2-git-ssh"],
  });
  const want = JSON.parse(
    await readFile(new URL("../../../operator/testdata/repo-cache.objects.json", import.meta.url), "utf8"),
  ) as unknown;
  assert.deepEqual(JSON.parse(JSON.stringify(got)), want);
});

test("the cache's config names each entry's Secrets and holds no value; probe's argv and lines", async () => {
  // The cache's LoadConfig reads the same file (operator/internal/instancecache), so the two cannot drift apart.
  const cm = repoCacheConfigMap({
    namespace: "ns",
    labels: {},
    credentials: [
      { match: "github.com/acme/", tokenSecret: "jr2-git-01234567" },
      { match: "*", sshSecret: "jr2-git-ssh" },
    ],
    clusterCidrs: ["10.244.0.0/16", "10.96.0.0/16"],
  }) as { data: Record<string, string> };
  const want = JSON.parse(
    await readFile(new URL("../../../operator/testdata/repo-cache.config.json", import.meta.url), "utf8"),
  ) as unknown;
  assert.deepEqual(JSON.parse(cm.data["config.json"]!), want);
  assert.deepEqual(repoCacheProbeArgv(["https://github.com/acme/app.git"]), [
    "/manager",
    "instance-cache",
    "probe",
    "https://github.com/acme/app.git",
  ]);
  assert.deepEqual(
    probeLines(
      '{"url":"https://a/b.git","identity":"a/b","ok":true}\nnoise\n{"url":"x","ok":false,"error":"no\\u001bway"}\n',
    ),
    [
      { url: "https://a/b.git", identity: "a/b", ok: true },
      { url: "x", ok: false, error: "no�way" },
    ],
  );
});
