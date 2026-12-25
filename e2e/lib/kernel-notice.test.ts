// The copy of the notice of a kernel kill (`kernel-notice.ts`), pinned against the Briefing's
// source without a cluster: a change there that this copy misses fails here, not in a @kvm Rule.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { KERNEL_KILL_NOTICE_FRAGMENTS, kernelKillNotice } from "./kernel-notice.ts";

test("the Briefing still writes each fragment of the kernel kill's notice (ADR-0062)", () => {
  const briefing = readFileSync(new URL("../../packages/harness/src/turn/briefing.ts", import.meta.url), "utf8");
  for (const fragment of KERNEL_KILL_NOTICE_FRAGMENTS) assert.ok(briefing.includes(fragment), fragment);
});

test("the copy gives the words of each cause, as the Briefing's test states them (ADR-0061, ADR-0062)", () => {
  assert.equal(
    kernelKillNotice(1, "limit", "2Gi", "coder"),
    "Notice: the kernel killed one process on this machine at its memory limit of 2Gi during `coder`'s Turn. " +
      "It is not known which process it was. This kill did not end the other processes, and /dev/shm was not cleared.",
  );
  assert.equal(
    kernelKillNotice(1, "sandbox", "1Gi", "coder"),
    "Notice: the kernel killed one process on this machine during `coder`'s Turn, because the machine ran out of " +
      "memory. The Agents' processes used less than their memory limit of 1Gi: another process on this machine, " +
      "outside them, may have used that memory. It is not known which process it was. This " +
      "kill did not end the other processes, and /dev/shm was not cleared.",
  );
  assert.equal(
    kernelKillNotice(3, undefined, "2Gi"),
    "Notice: the kernel killed 3 processes on this machine for memory. It is not known whether the Agents' processes " +
      "were at their memory limit of 2Gi. It is not known which processes they were. These kills did not end the " +
      "other processes, and /dev/shm was not cleared.",
  );
});
