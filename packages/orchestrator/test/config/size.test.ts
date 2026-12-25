// A Workspace's Size (ADR-0060): the refusal where it is read, the resolution chain, and the split
// inside the pod — the arithmetic the provision and `jr2 up` share.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  assertSize,
  assertUserSeat,
  cpuMillis,
  formatCpu,
  formatMemory,
  layerSize,
  memoryBytes,
  resolveSize,
  splitSize,
} from "../../src/config/size.ts";

test("quantities: binary and decimal memory, whole and milli cpu, rounded up as Kubernetes rounds", () => {
  assert.equal(memoryBytes("2Gi"), 2 * 2 ** 30);
  assert.equal(memoryBytes("512Mi"), 512 * 2 ** 20);
  assert.equal(memoryBytes("1G"), 1e9);
  assert.equal(memoryBytes(1024), 1024);
  assert.equal(cpuMillis("2"), 2000);
  assert.equal(cpuMillis(0.5), 500);
  assert.equal(cpuMillis("1500m"), 1500);
  assert.equal(cpuMillis("0.0005"), 1, "below 1m rounds up to 1m");
  assert.equal(formatMemory(1984 * 2 ** 20), "1984Mi");
  assert.equal(formatMemory(2 * 2 ** 30), "2Gi");
  assert.equal(formatCpu(950), "950m");
  assert.equal(formatCpu(2000), "2");
});

test("a Size is limits.memory and limits.cpu ONLY — requests and every other key are refused by field", () => {
  assertSize("workspace(): resources", { limits: { memory: "3Gi", cpu: "2" } });
  assertSize("workspace(): resources", { limits: { memory: "3Gi" } });
  assertSize("workspace(): resources", { limits: {} });
  assert.throws(
    () => assertSize("workspace(): resources", { limits: { memory: "3Gi" }, requests: { memory: "1Gi" } }),
    /workspace\(\): resources\.requests is not accepted — jr2 reserves the whole Size/,
  );
  assert.throws(
    () => assertSize("workspace(): resources", { limits: { memory: "3Gi", "ephemeral-storage": "10Gi" } }),
    /resources\.limits\.ephemeral-storage is not accepted/,
  );
  assert.throws(() => assertSize("workspace(): resources", { claims: [] }), /resources\.claims is not accepted/);
  assert.throws(() => assertSize("workspace(): resources", { limits: { memory: "lots" } }), /limits\.memory: "lots"/);
  assert.throws(() => assertSize("workspace(): resources", { limits: { cpu: 0 } }), /limits\.cpu: 0 is not a positive/);
  assert.throws(() => assertSize("workspace(): resources", "2Gi"), /expected an object/);
  assert.throws(() => assertSize("workspace(): resources", {}), /resources\.limits: expected an object/);
});

test("the chain resolves whole Sizes: the Machine's, else the Instance default, then the kit", () => {
  assert.deepEqual(resolveSize(undefined, undefined), {
    memory: { bytes: 2 * 2 ** 30, from: "kit" },
    cpu: { millis: 1000, from: "kit" },
  });
  // The Instance default applies only to a Workspace that states NO Size (ADR-0060): a Machine
  // that states memory alone takes the kit's cpu, so its Size resolves the same on every Instance.
  assert.deepEqual(resolveSize({ limits: { memory: "4Gi" } }, { limits: { memory: "3Gi", cpu: "2" } }), {
    memory: { bytes: 4 * 2 ** 30, from: "machine" },
    cpu: { millis: 1000, from: "kit" },
  });
  // A Workspace with no Size takes the Instance default, and the kit fills what that leaves out.
  assert.deepEqual(resolveSize(undefined, { limits: { cpu: "2" } }), {
    memory: { bytes: 2 * 2 ** 30, from: "kit" },
    cpu: { millis: 2000, from: "instance" },
  });
  // A customize() layers over the workspace(), field by field.
  assert.deepEqual(layerSize({ limits: { memory: "3Gi", cpu: "2" } }, { limits: { cpu: "4" } }), {
    limits: { memory: "3Gi", cpu: "4" },
  });
});

test("the split: the Harness takes the whole Size with no User Container split, requests = limits, pod-level = the whole Size", () => {
  const split = splitSize(resolveSize(undefined, undefined));
  assert.deepEqual(split.pod, { requests: { cpu: "1", memory: "2Gi" }, limits: { cpu: "1", memory: "2Gi" } });
  assert.equal("custodian" in split, false, "the Custodian is outside the pod (ADR-0084): no slice");
  assert.deepEqual(split.harness, {
    requests: { cpu: "1", memory: "2Gi", "ephemeral-storage": "10Gi" },
    limits: { cpu: "1", memory: "2Gi" },
  });
  assert.equal(split.user, undefined, "no split stated → no per-container limit on the User Container");
  assert.equal(split.shmSizeLimit, "512Mi", "25% of the Harness share");
  assert.deepEqual(split.preflight, { requests: { cpu: "10m", memory: "32Mi" }, limits: { memory: "128Mi" } });
});

test("a stated User Container split comes out of the Harness share; requests = limits for what it states", () => {
  const split = splitSize(resolveSize({ limits: { memory: "3Gi", cpu: "2" } }, undefined), {
    limits: { memory: "1Gi" },
  });
  assert.deepEqual(split.user, { requests: { memory: "1Gi" }, limits: { memory: "1Gi" } });
  assert.equal(split.harness.limits!.memory, "2Gi");
  assert.equal(split.harness.limits!.cpu, "2", "no cpu split → the User Container shares the Harness cpu");
});

test("a split that leaves the sandbox container below 256Mi is refused, naming each number and its source", () => {
  assert.throws(
    () => splitSize(resolveSize({ limits: { memory: "1Gi" } }, undefined), { limits: { memory: "800Mi" } }),
    (err: Error) =>
      /leaves the sandbox container 224Mi memory, below its 256Mi floor/.test(err.message) &&
      /memory 1Gi \(the Machine's Size/.test(err.message) &&
      /the User Container's 800Mi \(its user\.resources\.limits\.memory\)/.test(err.message),
  );
  assert.throws(
    () => splitSize(resolveSize(undefined, { limits: { memory: "200Mi" } })),
    /sandbox\.resources\.limits\.memory in jr2\.config\.ts/,
  );
  assert.throws(
    () => splitSize(resolveSize({ limits: { cpu: "500m" } }, undefined), { limits: { cpu: "500m" } }),
    /leaves the sandbox container no cpu/,
  );
});

test("the Docker daemon's stated split comes out of the Harness share beside the User Container's (ADR-0085)", () => {
  const split = splitSize(
    resolveSize({ limits: { memory: "4Gi", cpu: "2" } }, undefined),
    { limits: { memory: "512Mi" } },
    { limits: { memory: "1Gi", cpu: "500m" } },
  );
  assert.deepEqual(split.dockerd, {
    requests: { cpu: "500m", memory: "1Gi" },
    limits: { cpu: "500m", memory: "1Gi" },
  });
  assert.equal(split.harness.limits!.memory, "2560Mi");
  assert.equal(split.harness.limits!.cpu, "1500m");
  assert.equal(splitSize(resolveSize(undefined, undefined)).dockerd, undefined, "no split → no limit of its own");
  assert.throws(
    () =>
      splitSize(
        resolveSize({ limits: { memory: "2Gi" } }, undefined),
        { limits: { memory: "1Gi" } },
        { limits: { memory: "900Mi" } },
      ),
    (err: Error) =>
      /leaves the sandbox container 124Mi memory, below its 256Mi floor/.test(err.message) &&
      /the User Container's 1Gi \(its user\.resources\.limits\.memory\) − the Docker daemon's 900Mi \(its docker\.resources\.limits\.memory\)/.test(
        err.message,
      ) &&
      /shrink the split of the User Container or the Docker daemon \(ADR-0060\)/.test(err.message),
  );
});

test("the User Container seat: a string, or { image, resources? } whose split is a Size", () => {
  assertUserSeat("workspace()", "ghcr.io/acme/sshd:1");
  assertUserSeat("workspace()", { image: "ghcr.io/acme/sshd:1", resources: { limits: { memory: "256Mi" } } });
  assert.throws(() => assertUserSeat("workspace()", ""), /`user` must be a non-empty string/);
  assert.throws(() => assertUserSeat("workspace()", { resources: {} }), /`user` must be a non-empty string/);
  assert.throws(
    () => assertUserSeat("workspace()", { image: "x", resources: { requests: { memory: "1Gi" } } }),
    /workspace\(\) user\.resources\.requests is not accepted/,
  );
  assert.throws(() => assertUserSeat("workspace()", { image: "x", env: [] }), /user\.env is not accepted/);
});
