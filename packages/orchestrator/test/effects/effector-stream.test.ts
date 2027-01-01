// The follower of a stream of a Command pod (ADR-0067, ADR-0068), with a stream that the test makes. The stream of the real
// Effector is in test/function/script-in-command-pod.test.ts.

import { mock, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { followStream, STREAM_TIMING } from "../../src/effects/effector-stream.ts";
import { EffectorMalformed, type StreamPart } from "../../src/effects/effector-wire.ts";

type Answer = Partial<StreamPart> | Error | "none" | "wait";
const about = [["effect", "e"]] as const;

/** A follower of a stream that gives `answers` in turn, and then waits. */
function rig(
  t: TestContext,
  answers: Answer[],
  onMark = (): void => {},
  times: Partial<typeof STREAM_TIMING> = { againMs: 1 },
) {
  const before = { ...STREAM_TIMING };
  Object.assign(STREAM_TIMING, times);
  const asked: Array<number | undefined> = [];
  const marks: unknown[] = [];
  const state = new AbortController();
  const follower = followStream(
    async (offset, signal) => {
      asked.push(offset);
      const answer = answers.shift() ?? "wait";
      if (answer instanceof Error) throw answer;
      if (answer === "none") return undefined;
      if (answer !== "wait") return { text: "", next: 0, dropped: 0, ended: false, ...answer };
      return new Promise((_resolve, reject) => {
        if (signal.aborted) reject(signal.reason);
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
    (marker) => {
      marks.push(marker);
      onMark();
    },
    state.signal,
    about,
  );
  t.after(() => {
    follower.stop();
    Object.assign(STREAM_TIMING, before);
  });
  return { asked, marks, follower, state };
}
const until = async (pred: () => boolean): Promise<void> => {
  for (let i = 0; i < 1000 && !pred(); i++) await new Promise((r) => setTimeout(r, 2));
  assert.ok(pred());
};

test("a reader with no position goes on at each `next`, after an ask that failed at the same one, and says what is lost", async (t) => {
  const { asked, marks, follower } = rig(t, [
    { text: "one\n", next: 4 },
    new Error("socket hang up"),
    { text: "two\n", next: 8 },
    {},
    { text: "late", next: 112, dropped: 100, ended: true },
  ]);
  await until(() => asked.length === 5);
  await follower.rest();
  assert.deepEqual(asked, [undefined, 4, 4, 8, 0]);
  assert.deepEqual(marks, [
    { stage: "output", text: "one\n" },
    { stage: "output", text: "two\n" },
    { stage: "output", text: "late", dropped: 100 },
  ]);
});

test("the next ask comes at once after the feed has the text, so a next Orchestrator gets no text again", async (t) => {
  const { asked, marks } = rig(t, [{ text: "a", next: 1 }]);
  await until(() => marks.length === 1);
  // No timer runs between them.
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(asked, [undefined, 1]);
});

test("the rest of a stream comes before the outcome", async (t) => {
  const { marks, follower } = rig(t, [
    { text: "a", next: 1 },
    { text: "b", next: 2 },
    { ended: true, next: 2 },
  ]);
  await follower.rest();
  assert.equal(marks.length, 2);
});

test("a feed that throws ends the stream with one line of the log, and changes no outcome", async (t) => {
  const warned = mock.method(console, "warn", () => {});
  t.after(() => warned.mock.restore());
  const unhandled = t.mock.fn();
  process.on("unhandledRejection", unhandled);
  t.after(() => process.off("unhandledRejection", unhandled));
  const broken = (): void => {
    throw new Error("no feed");
  };
  await rig(t, [{ text: "a", next: 1 }], broken).follower.rest();
  // One that is only stopped.
  const { follower, marks } = rig(t, [{ text: "a", next: 1 }], broken);
  await until(() => marks.length === 1);
  follower.stop();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(unhandled.mock.callCount(), 0);
  assert.equal(warned.mock.callCount(), 2);
  assert.match(String(warned.mock.calls[0]!.arguments[0]), /action=effect-stream-ended .*no feed/);
});

test("an outcome waits a bounded time for a stream that does not end, and no time for one that fails", async (t) => {
  const slow = rig(t, ["wait"], undefined, { restWithinMs: 30 });
  await slow.follower.rest();
  const fails = rig(t, [new Error("socket hang up")], undefined, { againMs: 60_000, restWithinMs: 60_000 });
  await until(() => fails.asked.length === 1);
  await fails.follower.rest();
  assert.deepEqual([slow.marks, fails.marks], [[], []]);
});

test("a stream that is no stream ends with one line of the log, and one that the Effector does not hold with none", async (t) => {
  const warned = mock.method(console, "warn", () => {});
  t.after(() => warned.mock.restore());
  await rig(t, ["none"]).follower.rest();
  assert.equal(warned.mock.callCount(), 0);
  await rig(t, [new EffectorMalformed("no shape")]).follower.rest();
  assert.equal(warned.mock.callCount(), 1);
  assert.match(String(warned.mock.calls[0]!.arguments[0]), /action=effect-stream-ended .*effect=e .*no shape/);
});

test("no line comes after the state exited", async (t) => {
  const { marks, state, follower } = rig(t, ["wait"]);
  state.abort();
  await follower.rest();
  assert.deepEqual(marks, []);
});
