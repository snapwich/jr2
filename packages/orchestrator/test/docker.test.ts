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

test("the start script of jr2-dockerd runs each daemon under docker-init, which reaps the line's timer (ADR-0085)", async () => {
  const script = await readFile(SCRIPT, "utf8");
  // The rootful daemon, and the rootless one through `su`: the line in su's command runs under the
  // same docker-init.
  const starts = script.split("\n").filter((line) => /^\s*exec docker-init -- /.test(line));
  assert.deepEqual(
    starts.map((line) => line.trim().split(" ")[3]),
    ["dockerd-entrypoint.sh", "su"],
    starts.join("\n"),
  );
  const bare = script.split("\n").filter((line) => /^\s*exec (?!docker-init )/.test(line));
  assert.deepEqual(
    bare.map((line) => line.trim().split(" ")[1]),
    ["dockerd-entrypoint.sh"],
    "only the command that su runs execs the daemon with no docker-init of its own",
  );
});
