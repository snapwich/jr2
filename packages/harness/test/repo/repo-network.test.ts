// git-lfs by its absolute path (ADR-0037, ADR-0053): the exact filter and hook texts that the attach
// writes into a clone's config and hooks folder, and that the cut sets by `-c`. Neither names
// `git-lfs` or `git lfs` on the PATH.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  findImageGit,
  GUEST_GIT_LFS,
  LFS_HOOKS,
  lfsFilter,
  lfsHookText,
  SYSTEM_PATH,
} from "../../src/repo/repo-network.ts";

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

test("the image's git is found in the system folders alone, and only a system folder's git is taken (ADR-0037)", async () => {
  const asked: Array<{ argv: readonly string[]; env: Record<string, string> }> = [];
  const probe =
    (answer: { code: number | null; out: string }) => async (argv: readonly string[], env: Record<string, string>) => {
      asked.push({ argv, env });
      return answer;
    };
  const found = await findImageGit(probe({ code: 0, out: "/usr/bin/git\n" }));
  assert.deepEqual(found, {
    git: "/usr/bin/git",
    path: "/usr/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/sbin:/bin",
  });
  // The probe has the system folders alone as its PATH: no folder of the Sandbox's PATH.
  assert.deepEqual(asked[0], {
    argv: ["/bin/sh", "-c", "command -v git"],
    env: { PATH: SYSTEM_PATH.join(":"), LC_ALL: "C" },
  });
  // The answer is the Sandbox's data: a path outside the system folders, a relative one, a
  // function or alias name, or a failed probe, is no git.
  for (const answer of [
    { code: 0, out: "/go/bin/git" },
    { code: 0, out: "/usr/bin/../../go/bin/git" },
    { code: 0, out: "git" },
    { code: 0, out: "/usr/bin/git-shell" },
    { code: 1, out: "/usr/bin/git" },
    { code: null, out: "" },
  ]) {
    await assert.rejects(findImageGit(probe(answer)), /no git in its system folders/, JSON.stringify(answer));
  }
});
