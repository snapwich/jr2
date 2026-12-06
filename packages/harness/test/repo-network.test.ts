// git-lfs by its absolute path (ADR-0037, ADR-0053): the exact filter and hook texts that the attach
// writes into a clone's config and hooks folder, and that the cut sets by `-c`. Neither names
// `git-lfs` or `git lfs` on the PATH.

import { test } from "node:test";
import assert from "node:assert/strict";
import { GUEST_GIT_LFS, LFS_HOOKS, lfsFilter, lfsHookText } from "../src/repo-network.ts";

test("jr2's git-lfs in a Sandbox is the static one beside the guest agent (ADR-0037)", () => {
  assert.equal(GUEST_GIT_LFS, "/opt/jr2/bin/git-lfs");
});

test("the LFS filter names git-lfs by its absolute path (ADR-0053)", () => {
  assert.deepEqual(lfsFilter(), [
    ["filter.lfs.process", "/opt/jr2/bin/git-lfs filter-process"],
    ["filter.lfs.clean", "/opt/jr2/bin/git-lfs clean -- %f"],
    ["filter.lfs.smudge", "/opt/jr2/bin/git-lfs smudge -- %f"],
    ["filter.lfs.required", "true"],
  ]);
});

test("each of git-lfs's four hooks calls git-lfs by its absolute path (ADR-0053)", () => {
  assert.deepEqual([...LFS_HOOKS], ["post-checkout", "post-commit", "post-merge", "pre-push"]);
  assert.equal(lfsHookText("post-checkout"), '#!/bin/sh\nexec /opt/jr2/bin/git-lfs post-checkout "$@"\n');
  assert.equal(lfsHookText("post-commit"), '#!/bin/sh\nexec /opt/jr2/bin/git-lfs post-commit "$@"\n');
  assert.equal(lfsHookText("post-merge"), '#!/bin/sh\nexec /opt/jr2/bin/git-lfs post-merge "$@"\n');
  assert.equal(lfsHookText("pre-push"), '#!/bin/sh\nexec /opt/jr2/bin/git-lfs pre-push "$@"\n');
});

test("a git-lfs path that is not plain and absolute is refused, so no text quotes it (ADR-0053)", () => {
  for (const bad of ["git-lfs", "bin/git-lfs", "/opt/jr2/bin/git lfs", "/x;rm -rf /", "/x'y", "/x$y", ""]) {
    assert.throws(() => lfsFilter(bad), /not a plain absolute path/, bad);
    assert.throws(() => lfsHookText("pre-push", bad), /not a plain absolute path/, bad);
  }
});
