// The result lines of the Trials' programs (ADR-0089): testdata/trial-lines.cases.json holds what each program prints and
// what jr2 must read from it. The Go tests of packages/operator/internal/nodefacts and of packages/custodian/cmd/jr2-probe
// print each case with the real printer, so a word or a field that changes on one side fails here or there.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fenceSeenOf, PEER_PREFIX, STAND_IN_PREFIX } from "../src/converge/fence-trial.ts";
import { DOCKER_READ_PREFIX, judgeFunction, WORK_TRIAL_PREFIX } from "../src/converge/function-trials.ts";
import { functionSeenOf } from "../src/converge/query-trial.ts";
import { judgeGuest } from "../src/converge/guest-trial.ts";
import { nodeReadOf } from "../src/converge/node-read.ts";
import { type Verdict } from "../src/converge/requirements.ts";
import { resultLineOf, type EndedPod } from "../src/converge/short-pods.ts";
import { listenersFault, vsockIsolationOf, vsockListenOf } from "../src/converge/vsock-trial.ts";
import { ended } from "./_trials.ts";

type Case = { program: string; name: string; line: string; read: Record<string, unknown> };
const { cases } = JSON.parse(readFileSync(new URL("../testdata/trial-lines.cases.json", import.meta.url), "utf8")) as {
  cases: Case[];
};

const lineOf = (program: string, name: string): string => {
  const c = cases.find((c) => c.program === program && c.name === name);
  assert.ok(c, `the file has the case ${program}: ${name}`);
  return c.line;
};
const pod = (line: string): EndedPod => ({ pod: { status: ended(line) } as EndedPod["pod"] & object });
const word = (v: Verdict): string => ("cause" in v ? v.cause : v.level);
const why = (v: Verdict): string => ("cause" in v ? v.why : (v.less ?? ""));

const RUNTIME_CLASS = "kata-jr2";
const NODE_KERNEL = "6.12.0";
const PORT = 41234;

const guest = (guestLine: string, controlLine: string) => {
  const { kernel, limits } = judgeGuest(
    { guest: pod(guestLine), control: pod(controlLine) },
    RUNTIME_CLASS,
    NODE_KERNEL,
  );
  return { kernel: word(kernel), why: why(kernel), limits: word(limits), limitsWhy: why(limits) };
};
const functionOf = (prefix: string) => (line: string) => {
  const v = judgeFunction(pod(line), { prefix, what: "the function", runtimeClass: RUNTIME_CLASS });
  return { verdict: word(v), why: why(v) };
};
const vsock = (dialLine: string, controlLine: string) => {
  const r = vsockIsolationOf({ ended: pod(dialLine), kernel: "own", privileged: true }, NODE_KERNEL, {
    ended: pod(controlLine),
    port: PORT,
  });
  return { isolated: r.isolated ?? null, why: r.why };
};

/** What jr2 reads from a line of each program, with a good line of the other program of the same Trial. */
const READ: Record<string, (line: string) => Record<string, unknown>> = {
  "kernel-read": (line) => {
    const { kernel, why } = guest(lineOf("guest-read", "a kernel of its own, and the profile holds"), line);
    return { kernel, why };
  },
  "guest-read": (line) => guest(line, lineOf("kernel-read", "the node's kernel")),
  "work-trial": functionOf(WORK_TRIAL_PREFIX),
  "docker-read": functionOf(DOCKER_READ_PREFIX),
  "vsock-listen": (line) => {
    const r = vsockListenOf(line);
    return {
      kernel: r?.kernel,
      port: r?.port,
      control: r?.control,
      noVsock: r?.noVsock,
      why: r?.why,
      error: r?.error,
    };
  },
  "vsock-dial": (line) => vsock(line, lineOf("vsock-control", "the listener accepted nothing")),
  "vsock-control": (line) => vsock(lineOf("vsock-dial", "refused"), line),
  "node-read": (line) => {
    const r = nodeReadOf(pod(line).pod);
    return {
      kvm: r?.kvm,
      kvmWhy: r?.kvmWhy,
      shmBytes: r?.shmBytes,
      shmWhy: r?.shmWhy,
      listeners: listenersFault(r) ?? "none",
    };
  },
  "fence-stand-in": (line) => ({ serves: resultLineOf(STAND_IN_PREFIX, line) !== undefined }),
  "fence-peer": (line) => {
    const r = resultLineOf<{ from?: string; port?: string }>(PEER_PREFIX, line);
    return { from: r?.from, port: r?.port };
  },
  "function-trial": (line) => ({ seen: functionSeenOf(line) ?? null }),
  "fence-trial": (line) => ({ targets: fenceSeenOf(line) ?? null }),
};

test("jr2 reads from the line of each Trial program what testdata/trial-lines.cases.json states", async (t) => {
  assert.deepEqual([...new Set(cases.map((c) => c.program))].sort(), Object.keys(READ).sort());
  for (const c of cases) {
    await t.test(`${c.program}: ${c.name}`, () => {
      // An absent field is one that jr2 did not read; "" is a verdict with no cause.
      const got = Object.fromEntries(
        Object.entries(READ[c.program]!(c.line)).filter(([, v]) => v !== undefined && v !== ""),
      );
      // A verdict's cause has more words than the program's.
      for (const key of ["why", "limitsWhy"]) {
        const [said, want] = [got[key], c.read[key]];
        if (typeof said === "string" && typeof want === "string" && said.includes(want)) got[key] = want;
      }
      assert.deepEqual(got, c.read);
    });
  }
});
