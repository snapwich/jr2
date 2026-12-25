// Docker access (ADR-0085): the authoring surface `docker?: boolean | { enabled: true, resources? }`,
// and the start script of the Kit image `jr2-dockerd`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { assertDockerAccess, dockerSeatOf } from "../../src/config/docker.ts";

const SCRIPT = new URL("../../../../images/dockerd/jr2-dockerd", import.meta.url);

test("Docker access is true, false or { enabled: true, resources? }, and nothing else (ADR-0085)", () => {
  for (const value of [true, false, { enabled: true }, { enabled: true, resources: { limits: { memory: "1Gi" } } }]) {
    assert.doesNotThrow(() => assertDockerAccess("workspace()", value), JSON.stringify(value));
  }
  const refused: Array<[unknown, RegExp]> = [
    ["rootless", /customize\(\): `docker` is true, false or \{ enabled: true, resources\? \} \(got "rootless"\)/],
    ["rootful", /\(got "rootful"\)/],
    ["none", /\(got "none"\)/],
    [{ access: "rootless" }, /docker\.access is not accepted/],
    [{ enabled: false }, /docker\.enabled is true in the object form \(got false\).*docker: false/],
    [{}, /docker\.enabled is true in the object form \(got undefined\)/],
    [{ enabled: true, resources: { limits: { gpu: "1" } } }, /docker\.resources/],
  ];
  for (const [value, message] of refused) {
    assert.throws(() => assertDockerAccess("customize()", value), message, JSON.stringify(value));
  }
});

test("the seat of Docker access: none for false or no value, the share for the object form (ADR-0085)", () => {
  assert.equal(dockerSeatOf(undefined), undefined);
  assert.equal(dockerSeatOf(false), undefined);
  assert.deepEqual(dockerSeatOf(true), {});
  assert.deepEqual(dockerSeatOf({ enabled: true }), {});
  const resources = { limits: { memory: "512Mi" } };
  assert.deepEqual(dockerSeatOf({ enabled: true, resources }), { resources });
});

// The start of the Kit image `jr2-dockerd` (ADR-0085): one daemon, as root in the guest, on Docker's
// own socket of the work group, with its data on its own folder and no TCP listener. The image's
// entry script execs docker-init as process 1, so the script names none of its own.
test("the start script of jr2-dockerd starts one daemon, as root in the guest, on Docker's socket of the work group, with no TCP listener (ADR-0085)", async () => {
  const script = await readFile(SCRIPT, "utf8");
  const execs = script
    .split("\n")
    .filter((line) => /^\s*exec /.test(line))
    .map((line) => line.trim());
  assert.deepEqual(execs, ['exec dockerd-entrypoint.sh dockerd --host="unix://$socket" --group="$group"']);
  assert.match(script, /^socket=\/var\/run\/docker\.sock$/m);
  // Docker's data is in its default folder, /var/lib/docker, where the operator mounts the block device of the guest
  // (DockerDataDir, packages/operator/internal/workspace): a --data-root elsewhere put it on the guest's virtio-fs
  // root, and the kernel's overlay refused each container there with EINVAL.
  assert.doesNotMatch(script, /--data-root/);
  assert.match(script, /group=\$\(stat -c %g \/work/, "the socket's group is the group of /work");
  const code = script
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");
  assert.doesNotMatch(code, /tcp:\/\/|docker-init|rootless/, "no TCP listener, no second docker-init");
});
