// The guest agent's memory kills, as the Harness hears them (ADR-0061, ADR-0084): each event is data
// of the Sandbox, so its shape is checked, its numbers bounded, its rate bounded, and nothing in it
// throws. A good kill goes on the board (`KillBoard`): to the running `bash`
// calls, the streams, and the pod's list, which is the Harness's own file.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { harnessApp } from "../../src/server/app.ts";
import { GuestKills, killOf, MAX_KILL_AGE_MS, RATE } from "../../src/guest/guest-kills.ts";
import { KillCause, type MemoryKill } from "../../src/guest/guestpb/jr2/guest/v1/guest_pb.js";
import { POD_KILLS_FILE } from "../../src/guest/pod-kills.ts";
import type { MemoryKillsResponse, StreamEvent } from "@jr2/agent-protocol/wire";
import { wire, type FromKind } from "../support/guest-wire.ts";

const Mi = 1024 * 1024;
const Gi = 1024 * Mi;

const PiB = 2 ** 50;

type Fields = Record<string, unknown>;
type Event = [kind: FromKind, body: Fields];
const event = (by: Fields, more: Fields): Event => [
  "memoryKill",
  { limitBytes: BigInt(2 * Gi), ageMs: 0n, dropped: 0, by, ...more },
];
/** A kill of the guard, with `more` in the place of its good fields. */
const guard = (more: Fields = {}, value: Fields = {}): Event =>
  event({ case: "guard", value: { peakBytes: BigInt(Math.floor(1.9 * Gi)), top: [], ...value } }, more);
const kernel = (more: Fields = {}, value: Fields = {}): Event =>
  event({ case: "kernel", value: { processes: 2, cause: KillCause.SANDBOX, ...value } }, more);
const peak = (peakBytes: number, limitBytes = 2 * Gi): Event => [
  "memoryPeak",
  { peakBytes: BigInt(peakBytes), limitBytes: BigInt(limitBytes) },
];
const guardKill = guard();
const kernelKill = kernel();

/** Sends events to `kills` as the guest agent does: on a connection, whose client checks each one. It gives the line
 * that says why the connection was ended, or undefined. */
function teller(kills: GuestKills): (event: Event) => string | undefined {
  const w = wire({ onEvent: (e) => kills.receive(e) });
  return ([kind, body]) => {
    w.push(0, kind, body);
    return w.lines.find((l) => l.includes("action=channel-broken"));
  };
}

for (const [what, frame] of [
  ["no limit", guard({ limitBytes: undefined })],
  ["a limit of 0", guard({ limitBytes: 0n })],
  ["a limit above 1 PiB", guard({ limitBytes: BigInt(PiB) + 1n })],
  ["a peak of 0", guard({}, { peakBytes: 0n })],
  ["no peak", guard({}, { peakBytes: undefined })],
  ["neither a guard nor a kernel", event({ case: undefined }, {})],
  ["a count of 0", kernel({}, { processes: 0 })],
  ["a count above 999", kernel({}, { processes: 1000 })],
  ["a cause the contract does not name", kernel({}, { cause: 9 })],
  ["no cause", kernel({}, { cause: undefined })],
  ["an age that no clock has", guard({ ageMs: 2n ** 60n })],
  ["no age", guard({ ageMs: undefined })],
  ["no count of dropped kills", guard({ dropped: undefined })],
] as Array<[string, Event]>) {
  test(`an event with ${what} is wrong: it ends the connection, and reaches no one`, () => {
    const kills = new GuestKills(() => {});
    const heard: unknown[] = [];
    kills.onKill((k) => heard.push(k));
    assert.match(teller(kills)(frame) ?? "", /the guest agent sent a frame .*memory_kill/);
    assert.deepEqual(heard, []);
  });
}

test("a good event is a kill with the sizes in the Harness's own words", () => {
  const kills = new GuestKills(() => {});
  const tell = teller(kills);
  const heard: unknown[] = [];
  kills.onKill((k) => heard.push(k));
  assert.equal(tell(guardKill), undefined);
  assert.equal(tell(kernelKill), undefined);
  // The guard could not tell the cause: the kill names none.
  assert.equal(tell(kernel({ limitBytes: BigInt(512 * Mi) }, { processes: 1, cause: KillCause.UNKNOWN })), undefined);
  assert.equal(tell(kernel({}, { cause: KillCause.LIMIT })), undefined);
  assert.deepEqual(heard, [
    { seq: 1, peak: "1.9Gi", limit: "2Gi" },
    { seq: 2, limit: "2Gi", processes: 2, cause: "sandbox" },
    { seq: 3, limit: "512Mi", processes: 1 },
    { seq: 4, limit: "2Gi", processes: 2, cause: "limit" },
  ]);
});

test("a kill that waited in the guest agent says when it happened, and an age above a day is a day", () => {
  const kills = new GuestKills(() => {});
  const tell = teller(kills);
  const heard: Array<{ at?: Date }> = [];
  kills.onKill((k) => heard.push(k));
  const before = Date.now();
  tell(guard({ ageMs: 60_000n }));
  tell(guard({ ageMs: BigInt(Number.MAX_SAFE_INTEGER) }));
  const after = Date.now();
  assert.ok(heard[0]!.at!.getTime() >= before - 60_000 && heard[0]!.at!.getTime() <= after - 60_000);
  assert.ok(heard[1]!.at!.getTime() >= before - MAX_KILL_AGE_MS && heard[1]!.at!.getTime() <= after - MAX_KILL_AGE_MS);
});

test("a kill of the guard is the verdict of each running bash call; a kernel kill is no call's (ADR-0061)", () => {
  const kills = new GuestKills(() => {});
  const tell = teller(kills);
  const told: Array<[number, string]> = [];
  kills.onTold((seq, owner) => told.push([seq, owner.agent]));
  const running = kills.watch({ agent: "coder", instanceId: "i1" });
  tell(kernelKill);
  assert.equal(running.verdict(), undefined, "no one can say whose process the kernel killed");
  tell(guardKill);
  running.end();
  assert.equal(running.verdict(), "killed: memory limit (peak 1.9Gi of 2Gi); use fewer workers or a larger Size");
  running.told();
  assert.deepEqual(told, [[2, "coder"]]);
  const later = kills.watch();
  later.end();
  assert.equal(later.verdict(), undefined, "a call that started after the kill does not hear it");
});

test("a flood of events: the first in each window reach the board, the rest are dropped and said once", () => {
  let now = 0;
  const lines: string[] = [];
  const kills = new GuestKills(
    (l) => lines.push(l),
    () => now,
  );
  const tell = teller(kills);
  let heard = 0;
  kills.onKill(() => heard++);
  for (let i = 0; i < 100_000; i++) assert.equal(tell(guardKill), undefined);
  assert.equal(heard, RATE.kills);
  assert.equal(lines.length, 1, lines.join("\n"));
  assert.match(lines[0]!, /^jr2\.harness action=kills-rate kills=10 window_s=60 /);
  now += RATE.windowMs;
  tell(guardKill);
  assert.equal(heard, RATE.kills + 1, "a new window takes kills again");
  assert.match(lines[1]!, /^jr2\.harness action=kills-dropped dropped=99990 msg=/);
});

test("a flood of events that each carry a dropped count: the count's line is under the rate too", () => {
  const lines: string[] = [];
  const kills = new GuestKills(
    (l) => lines.push(l),
    () => 0,
  );
  const tell = teller(kills);
  for (let i = 0; i < 1000; i++) tell(guard({ dropped: 1 }));
  assert.equal(
    lines.filter((l) => /^jr2\.harness action=kills-dropped guest_dropped=1 msg=/.test(l)).length,
    RATE.kills,
  );
  assert.equal(lines.length, RATE.kills + 1, lines.slice(0, 3).join("\n"));
});

test("the guest agent's count on an event that the rate drops is said at the end of the window", () => {
  const lines: string[] = [];
  let now = 0;
  const kills = new GuestKills(
    (l) => lines.push(l),
    () => now,
  );
  const tell = teller(kills);
  for (let i = 0; i < RATE.kills; i++) tell(guardKill);
  tell(guard({ dropped: 500 }));
  tell(guard({ dropped: 7 }));
  now = RATE.windowMs;
  tell(guardKill);
  assert.ok(
    lines.some((l) => /^jr2\.harness action=kills-dropped dropped=2 guest_dropped=507 msg=/.test(l)),
    lines.join("\n"),
  );
});

test("a listener that throws stops no other, and the event is still taken", () => {
  const lines: string[] = [];
  const kills = new GuestKills((l) => lines.push(l));
  const tell = teller(kills);
  let heard = 0;
  kills.onKill(() => {
    throw new Error("boom");
  });
  kills.onKill(() => heard++);
  assert.equal(tell(guardKill), undefined);
  assert.equal(heard, 1);
  assert.match(lines[0]!, /^jr2\.harness action=listener-threw error=boom msg="a listener of memory kills threw"$/);
});

test("the guest agent's count of the kills it dropped is said in the log", () => {
  const lines: string[] = [];
  const kills = new GuestKills((l) => lines.push(l));
  const tell = teller(kills);
  tell(guard({ dropped: 3 }));
  assert.match(
    lines[0]!,
    /^jr2\.harness action=kills-dropped guest_dropped=3 msg="the guest agent dropped memory kills that it kept while no connection was live/,
  );
});

test("a guest agent's kill is kept in the pod's list, in the Harness's own file, under the id of its stream event (ADR-0062)", async () => {
  const root = mkdtempSync(join(tmpdir(), "jr2-guest-kills-"));
  const kills = new GuestKills(() => {});
  const tell = teller(kills);
  const app = harnessApp({
    longPollMs: 25,
    runSubmissionFor: () => () => new Promise<void>(() => {}),
    conversationsDir: root,
    memoryKills: (listener) => kills.onKill(listener),
    memoryTold: (teller) => kills.onTold(teller),
  });
  tell(guardKill);
  tell(kernel({ ageMs: 5_000n }));
  const res = await app.request("/memory-kills");
  assert.equal(res.status, 200);
  const listed = ((await res.json()) as MemoryKillsResponse).kills;
  assert.equal(listed.length, 2);
  assert.deepEqual(
    listed.map(({ peak, limit, processes, cause, told }) => ({ peak, limit, processes, cause, told })),
    [
      { peak: "1.9Gi", limit: "2Gi", processes: undefined, cause: undefined, told: [] },
      { peak: undefined, limit: "2Gi", processes: 2, cause: "sandbox", told: [] },
    ],
  );
  assert.ok(Date.now() - Date.parse(listed[1]!.at) >= 5_000, "the kernel kill's time is when it happened");
  const file = join(root, POD_KILLS_FILE);
  assert.ok(existsSync(file));
  assert.equal(readFileSync(file, "utf8").trim().split("\n").length, 2);
});

const top = [
  { name: "node", bytes: Math.floor(1.2 * Gi) },
  { name: "esbuild", bytes: 300 * Mi },
];
/** `top`, as the guest agent sends it. */
const named = top.map((p) => ({ ...p, bytes: BigInt(p.bytes) }));

test("a kill of the guard names its top processes: they reach the board and the pod's list, and the verdict does not name them (ADR-0087)", async () => {
  const kills = new GuestKills(() => {});
  const tell = teller(kills);
  const app = harnessApp({
    longPollMs: 25,
    runSubmissionFor: () => () => new Promise<void>(() => {}),
    memoryKills: (listener) => kills.onKill(listener),
    memoryTold: (teller) => kills.onTold(teller),
  });
  const heard: unknown[] = [];
  kills.onKill((k) => heard.push(k));
  const watch = kills.watch();
  assert.equal(tell(guard({}, { top: named })), undefined);
  watch.end();
  assert.deepEqual(heard, [{ seq: 1, peak: "1.9Gi", limit: "2Gi", top }]);
  assert.doesNotMatch(watch.verdict() ?? "", /node|esbuild/, "the verdict an Agent reads does not change");
  const listed = ((await (await app.request("/memory-kills")).json()) as MemoryKillsResponse).kills;
  assert.deepEqual(listed[0]!.top, top);
});

test("a top with a wrong value is dropped and said, and the kill is kept: no name may cost a kill (ADR-0087)", () => {
  const good = { name: "node", bytes: 1n };
  for (const [what, wrong] of [
    ["a name of 65 bytes", [{ name: "x".repeat(65), bytes: 1n }]],
    // Escaped, six bytes each: 15 of them pass the bound of 64 bytes.
    ["a name whose JSON text is too long", [{ name: "\u0001".repeat(15), bytes: 1n }]],
    ["a size above 1 PiB", [{ name: "node", bytes: BigInt(PiB) + 1n }]],
    ["six names", Array.from({ length: 6 }, () => good)],
  ] as Array<[string, Fields[]]>) {
    const lines: string[] = [];
    const kills = new GuestKills((l) => lines.push(l));
    const heard: unknown[] = [];
    kills.onKill((k) => heard.push(k));
    assert.equal(teller(kills)(guard({}, { top: wrong })), undefined, what);
    assert.deepEqual(heard, [{ seq: 1, peak: "1.9Gi", limit: "2Gi" }], what);
    assert.match(lines.join("\n"), /named its processes with a wrong value: kept without them/);
  }
  // Five is the most.
  const kills = new GuestKills(() => {});
  const heard: unknown[] = [];
  kills.onKill((k) => heard.push(k));
  const five = Array.from({ length: 5 }, (_, i) => ({ name: `p${i}`, bytes: 5 - i }));
  teller(kills)(guard({}, { top: five.map((p) => ({ ...p, bytes: BigInt(p.bytes) })) }));
  assert.deepEqual(heard, [{ seq: 1, peak: "1.9Gi", limit: "2Gi", top: five }]);
});

test("a kill is its values alone: numbers, and no message of the guest agent", () => {
  const [, body] = guard({ ageMs: 7n, dropped: 3 }, { top: named });
  assert.deepEqual(killOf(body as unknown as MemoryKill, false), {
    limitBytes: 2 * Gi,
    peakBytes: Math.floor(1.9 * Gi),
    ageMs: 7,
    dropped: 3,
    top,
  });
});

test("the guard's peak frames are kept apart from the kills: the highest is kept, with the container's limit, and a kill's peak counts (ADR-0087)", () => {
  const kills = new GuestKills(() => {});
  const tell = teller(kills);
  assert.equal(kills.peak(), undefined);
  assert.equal(tell(peak(500 * Mi)), undefined);
  assert.deepEqual(kills.peak(), { peakBytes: 500 * Mi, limitBytes: 2 * Gi });
  tell(peak(400 * Mi));
  assert.deepEqual(kills.peak(), { peakBytes: 500 * Mi, limitBytes: 2 * Gi }, "a peak never goes down");
  tell(guardKill);
  assert.deepEqual(kills.peak(), { peakBytes: Math.floor(1.9 * Gi), limitBytes: 2 * Gi });
  // A kernel kill has no peak (ADR-0061).
  tell(kernelKill);
  assert.deepEqual(kills.peak(), { peakBytes: Math.floor(1.9 * Gi), limitBytes: 2 * Gi });
});

test("each peak frame is read: a higher frame soon after another, as a new connection's start frame, raises the peak (ADR-0087)", () => {
  const kills = new GuestKills(() => {});
  const tell = teller(kills);
  tell(peak(100 * Mi));
  // At once after it: the guest agent dialed again, and its start frame names the peak it reached.
  tell(peak(900 * Mi));
  assert.equal(kills.peak()?.peakBytes, 900 * Mi, "the guard sends no other frame for this peak");
});

test("60 peak frames do not stop a kill: a flood of them counts against no rate of the kills and breaks no channel (ADR-0087)", () => {
  const lines: string[] = [];
  const kills = new GuestKills((l) => lines.push(l));
  const tell = teller(kills);
  let heard = 0;
  kills.onKill(() => heard++);
  for (let i = 0; i < 60; i++) {
    assert.equal(tell(peak((100 + i) * Mi)), undefined);
  }
  // Wrong ones too: dropped, said once, never a fault of the channel.
  for (let i = 0; i < 60; i++) {
    assert.equal(tell(peak(0)), undefined);
  }
  for (let i = 0; i < RATE.kills; i++) assert.equal(tell(guardKill), undefined);
  assert.equal(heard, RATE.kills, "every kill of the window reached the board");
  assert.equal(lines.filter((l) => /a memory peak with a wrong value/.test(l)).length, 1);
  assert.ok(!lines.some((l) => /more than 10 memory kills/.test(l)), lines.join("\n"));
});

test("a peak has a limit or none, and one that is not in its bounds is dropped (ADR-0087)", () => {
  const kills = new GuestKills(() => {});
  const tell = teller(kills);
  tell(peak(5, 0));
  assert.deepEqual(kills.peak(), { peakBytes: 5 }, "a limit of 0: the guard could not read it");
  tell(peak(6, 9));
  assert.deepEqual(kills.peak(), { peakBytes: 6, limitBytes: 9 });
  for (const wrong of [peak(0), peak(PiB + 1), peak(7, PiB + 1)]) {
    assert.equal(tell(wrong), undefined);
    assert.deepEqual(kills.peak(), { peakBytes: 6, limitBytes: 9 });
  }
});

test("the top processes of a kill ride the stream of the running Submission (ADR-0087)", async () => {
  const kills = new GuestKills(() => {});
  const tell = teller(kills);
  let release!: () => void;
  const app = harnessApp({
    longPollMs: 25,
    runSubmissionFor: () => () => new Promise<void>((r) => (release = r)),
    memoryKills: (listener) => kills.onKill(listener),
  });
  const res = await app.request("/agents/coder/iid-1", {
    method: "POST",
    body: JSON.stringify({ message: "go", definition: { model: "m/x", instructions: "x" } }),
    headers: { "content-type": "application/json" },
  });
  assert.equal(res.status, 200);
  tell(guard({}, { top: named }));
  tell(kernelKill);
  const events = (await (await app.request("/agents/coder/iid-1?offset=0")).json()) as StreamEvent[];
  const limits = events.filter((e) => e.type === "memory-limit");
  assert.deepEqual(
    limits.map((e) => (e.type === "memory-limit" ? e.top : undefined)),
    [top, undefined],
  );
  release();
});
