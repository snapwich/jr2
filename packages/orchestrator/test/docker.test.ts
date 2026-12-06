// The uids of the rootless Docker daemon (ADR-0085): its own uid and its subordinate range. Root in
// a container of the daemon holds each capability over a file of each of them, so a container of
// the pod that runs as one of them gives its files to Workspace code. The start script of the Kit
// image `jr2-dockerd` writes the same numbers, and this file compares them.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DOCKERD_SUBUIDS, DOCKERD_UID, DOCKERD_UIDS_TEXT, isDockerdUid, isDockerdUser } from "../src/docker.ts";

const SCRIPT = new URL("../../../deploy/dockerd/jr2-dockerd", import.meta.url);

test("a uid of the rootless daemon is its own uid or one of its subordinate range (ADR-0085)", () => {
  for (const uid of [2375, 100000, 100001, 165535]) assert.equal(isDockerdUid(uid), true, `uid ${uid}`);
  for (const uid of [0, 1000, 2374, 2376, 99999, 165536]) assert.equal(isDockerdUid(uid), false, `uid ${uid}`);
  assert.equal(DOCKERD_UIDS_TEXT, "2375 and 100000 to 165535");
});

test("an image's USER is the daemon's when its uid is one of the daemon's; a name is not judged (ADR-0085)", () => {
  for (const user of ["2375", "2375:2000", "100000", "165535:0", " 120000 ", "0100000"]) {
    assert.equal(isDockerdUser(user), true, `USER ${user}`);
  }
  for (const user of ["1000", "1000:100000", "99999", "165536", "dev", "dev:2375", "", "root"]) {
    assert.equal(isDockerdUser(user), false, `USER ${user}`);
  }
});

// The start of the Kit image `jr2-dockerd` (ADR-0085): one daemon, as root in the guest, on Docker's
// own socket of the work group, with its data on its own folder and no TCP listener. The image's
// entry script execs docker-init as process 1, so the script names none of its own.
test("the start script of jr2-dockerd starts one rootful daemon on Docker's socket of the work group, with no TCP listener (ADR-0085)", async () => {
  const script = await readFile(SCRIPT, "utf8");
  const execs = script
    .split("\n")
    .filter((line) => /^\s*exec /.test(line))
    .map((line) => line.trim());
  assert.deepEqual(execs, ['exec dockerd-entrypoint.sh dockerd --host="unix://$socket" --group="$group"']);
  assert.match(script, /^socket=\/var\/run\/docker\.sock$/m);
  // Docker's data is in its default folder, /var/lib/docker, where the operator mounts the block device of the guest
  // (DockerDataDir, operator/internal/workspace): a --data-root elsewhere put it on the guest's virtio-fs root, and
  // the kernel's overlay refused each container there with EINVAL.
  assert.doesNotMatch(script, /--data-root/);
  assert.match(script, /group=\$\(stat -c %g \/work/, "the socket's group is the group of /work");
  const code = script
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");
  assert.doesNotMatch(code, /tcp:\/\/|docker-init|rootless/, "no TCP listener, no second docker-init");
});
