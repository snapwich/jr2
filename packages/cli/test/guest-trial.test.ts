// The Trials of "a kernel of its own" and of "the limits hold" (ADR-0089): the pods, and the judgment of what they read.

import assert from "node:assert/strict";
import { test } from "node:test";
import { NO_RUNTIME_CLASS } from "../src/converge/cluster-record.ts";
import { guestTrialPod, judgeGuest, kernelControlPod } from "../src/converge/guest-trial.ts";
import { KATA_RUNTIME_CLASS } from "../src/converge/kata-install.ts";
import { type PodLike, restrictedViolations } from "../src/converge/pod-security.ts";
import { type Verdict } from "../src/converge/requirements.ts";
import { type EndedPod } from "../src/converge/short-pods.ts";
import { type Json } from "./_kata.ts";
import { controlLine, ended, guestLine, NODE_BOOT, NODE_KERNEL } from "./_trials.ts";

const pod = (message: string): EndedPod => ({ pod: { status: ended(message) } as EndedPod["pod"] & object });
const judge = (guest: object, control: object | EndedPod | null = {}, nodeKernel: string | undefined = NODE_KERNEL) =>
  judgeGuest(
    {
      guest: pod(guestLine(guest)),
      ...(control === null ? {} : { control: "stuck" in control ? control : pod(controlLine(control)) }),
    },
    KATA_RUNTIME_CLASS,
    nodeKernel,
  );
const cause = (v: Verdict) => ("cause" in v ? v.cause : v.level);
const why = (v: Verdict) => ("why" in v ? v.why : "");

test("a pod with another release and another boot_id than its control, whose blocked call fails, proves both", () => {
  assert.deepEqual(judge({}), { kernel: { level: "own" }, limits: { level: "full" } });
});

test("kernel: the release or the boot_id of the node's kernel fails the Trial, also when another fact is not known", () => {
  for (const guest of [{ kernel: NODE_KERNEL }, { bootId: NODE_BOOT }, { kernel: NODE_KERNEL, bootId: "" }]) {
    const { kernel } = judge(guest);
    assert.equal(cause(kernel), "broken", JSON.stringify(guest));
    assert.match(why(kernel), /runs on the node's kernel/);
  }
  assert.equal(cause(judge({ kernel: NODE_KERNEL }, null).kernel), "broken", "the version of the node's API object");
});

test("kernel: each fact that jr2 cannot read is a failure with its cause", () => {
  const cases: Array<[Verdict, RegExp]> = [
    [judge({ kernel: "", kernelWhy: "EACCES" }).kernel, /EACCES/],
    [judge({ bootId: "", kernelWhy: "EACCES" }).kernel, /EACCES/],
    [judge({ bootId: undefined }).kernel, /could not read which kernel/],
    [judge({}, { kernel: "" }).kernel, /the control pod could not read/],
    [judge({}, { bootId: "" }).kernel, /the control pod could not read/],
    [judge({}, { kernel: "7.0" }).kernel, /ran on the kernel 7\.0, and the node reports 6\.6\.87/],
    [judge({}, null).kernel, /the control pod .* gave no result/],
    [judge({}, { stuck: "the image" }).kernel, /the image/],
    [judge({}, {}, "").kernel, /reports no kernel version/],
    [judgeGuest({ guest: { stuck: "the image" } }, KATA_RUNTIME_CLASS, NODE_KERNEL).kernel, /the image/],
    [judgeGuest(undefined, KATA_RUNTIME_CLASS, NODE_KERNEL).kernel, /no result/],
  ];
  for (const [v, text] of cases) {
    assert.equal(cause(v), "unread", String(text));
    assert.match(why(v), text);
  }
});

test("limits: a profile that is not there, and one that permits the call that it must block, fail the Trial", () => {
  const none = judge({ seccomp: "0" });
  assert.equal(cause(none.limits), "broken");
  assert.equal(cause(none.kernel), "own", "the two Requirements are judged apart");
  const allowed = judge({ blockedCall: "allowed" }).limits;
  assert.equal(cause(allowed), "broken", "a mode 2 alone does not show a profile that blocks");
  assert.match(why(allowed), /blocks succeeded/);
});

test("limits: each fact that jr2 cannot read is a failure with its cause", () => {
  assert.equal(cause(judge({ seccomp: "" }).limits), "unread");
  assert.equal(cause(judge({ seccomp: undefined }).limits), "unread");
  const unread = judge({ blockedCall: "unread", blockedCallWhy: "EMFILE" }).limits;
  assert.equal(cause(unread), "unread");
  assert.match(why(unread), /EMFILE/);
  assert.equal(cause(judge({ blockedCall: undefined }).limits), "unread");
  assert.equal(cause(judgeGuest({ guest: { stuck: "x" } }, KATA_RUNTIME_CLASS, NODE_KERNEL).limits), "unread");
});

test("the pods: the first on the RuntimeClass, the control with none, each in jr2-system at `restricted`", () => {
  const guest = guestTrialPod({ name: "t", node: "n", image: "op", runtimeClass: KATA_RUNTIME_CLASS }) as Json;
  const control = kernelControlPod({ name: "c", node: "n", image: "op" }) as Json;
  assert.equal(guest.spec.runtimeClassName, KATA_RUNTIME_CLASS);
  assert.deepEqual(guest.spec.containers[0].command, ["/manager", "guest-read"]);
  assert.ok(!("runtimeClassName" in control.spec));
  assert.deepEqual(control.spec.containers[0].command, ["/manager", "kernel-read"]);
  for (const p of [guest, control]) {
    assert.equal(p.metadata.namespace, "jr2-system");
    assert.equal(p.spec.nodeName, "n");
    assert.deepEqual(restrictedViolations(p as PodLike), []);
    // No label of it is one of a Sandbox or of an Instance (ADR-0085).
    assert.deepEqual(Object.keys(p.metadata.labels).sort(), ["app", "app.kubernetes.io/managed-by"]);
  }
  const none = guestTrialPod({ name: "t", node: "n", image: "op", runtimeClass: NO_RUNTIME_CLASS }) as Json;
  assert.ok(!("runtimeClassName" in none.spec), "the entry no_runtime_class is a pod that names none");
});
