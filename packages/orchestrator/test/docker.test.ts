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

test("the start script of jr2-dockerd gives the daemon the uid and the subordinate range that the checks know (ADR-0085)", async () => {
  const script = await readFile(SCRIPT, "utf8");
  const value = (name: string): number => {
    const found = new RegExp(`^${name}=(\\d+)$`, "m").exec(script);
    assert.ok(found, `the script sets ${name}`);
    return Number(found[1]);
  };
  assert.equal(value("uid"), DOCKERD_UID);
  assert.equal(value("subuid_first"), DOCKERD_SUBUIDS.first);
  assert.equal(value("subuid_count"), DOCKERD_SUBUIDS.count);
  // The daemon's user gets exactly that range, for its uids and its gids, and no other.
  const ranges = [...script.matchAll(/echo "jr2d:([^"]*)" >>\/etc\/(sub[ug]id)/g)].map((m) => [m[2], m[1]]);
  assert.deepEqual(ranges, [
    ["subuid", "$subuid_first:$subuid_count"],
    ["subgid", "$subuid_first:$subuid_count"],
  ]);
  assert.match(script, /echo "jr2d:x:\$uid:\$group:/, "the daemon's user has the uid of the script");
});

// What a run showed, with the pinned image in a plain `docker run` (no `--privileged`, no device):
// rootful, the image's `dockerd-entrypoint.sh` execs `dind docker-init -- dockerd`, so docker-init is
// process 1 with no help, and a second one from this script logged tini's warning that it is not
// process 1. Rootless, the entry script execs `rootlesskit` in the script's place: process 1 was
// rootlesskit and the line's timer stayed as a zombie, until the script execs `docker-init -- su …`.
// The image's own docker-init in rootlesskit's process namespace logged the same warning until
// `TINI_SUBREAPER` was set for it. A test of the behaviour needs a container, so this one pins the
// text of the two start lines apart.
test("the start script of jr2-dockerd makes one docker-init process 1 on each path: the image's for rootful, its own for rootless (ADR-0085)", async () => {
  const lines = (await readFile(SCRIPT, "utf8")).split("\n");
  const execs = lines.filter((line) => /^\s*exec /.test(line)).map((line) => line.trim());
  assert.equal(execs.length, 3, execs.join("\n"));
  // Rootful: the image's entry script, which execs docker-init itself. No docker-init of the script's.
  const rootful = execs.filter(
    (line) => line.startsWith("exec dockerd-entrypoint.sh dockerd ") && line.includes("--data-root"),
  );
  assert.equal(rootful.length, 1, "the rootful start execs the image's entry script");
  // Rootless: docker-init as process 1, then su to the daemon's user.
  const rootless = execs.filter((line) => line.startsWith("exec docker-init -- su jr2d "));
  assert.equal(rootless.length, 1, "the rootless start execs docker-init, then su");
  assert.match(rootless[0]!, /TINI_SUBREAPER=1/, "the image's docker-init in rootlesskit's namespace is a subreaper");
  // The command that su runs: the entry script, with no docker-init of its own (the entry script adds one).
  const inner = execs.filter((line) => line.startsWith("exec dockerd-entrypoint.sh dockerd --host=unix"));
  assert.equal(inner.length, 1, "su runs the entry script for the rootless daemon");
  assert.equal(execs.filter((line) => line.includes("docker-init")).length, 1, "the script names docker-init once");
  // The rootful start comes before the rootless one, inside its own branch.
  const branch = lines.findIndex((line) => line.startsWith('if [ "$access" = rootful ]'));
  const end = lines.findIndex((line, i) => i > branch && line === "fi");
  const at = (text: string) => lines.findIndex((line) => line.trim() === text);
  assert.ok(branch < at(rootful[0]!) && at(rootful[0]!) < end, "the rootful start is in the rootful branch");
  assert.ok(at(rootless[0]!) > end, "the rootless start is after the rootful branch");
});
