// The guest agent's memory kills, as the Harness hears them (ADR-0061, ADR-0084): each event is data
// of the Sandbox, so its shape is checked, its numbers bounded, its rate bounded, and nothing in it
// throws. A good kill goes on the board (`KillBoard`): to the running `bash`
// calls, the streams, and the pod's list, which is the Harness's own file.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { harnessApp } from "../src/app.ts";
import { GuestKills, MAX_KILL_AGE_MS, MAX_KILL_BYTES, parseKillEvent, RATE } from "../src/guest-kills.ts";
import { POD_KILLS_FILE } from "../src/pod-kills.ts";
import type { MemoryKillsResponse } from "../src/wire.ts";

const Mi = 1024 * 1024;
const Gi = 1024 * Mi;

const guardKill = { op: "memory-kill", limitBytes: 2 * Gi, peakBytes: Math.floor(1.9 * Gi) };
const kernelKill = { op: "memory-kill", limitBytes: 2 * Gi, processes: 2, cause: "sandbox" };

for (const [what, frame] of [
  ["no limit", { op: "memory-kill", peakBytes: 5 }],
  ["a limit that is a string", { ...guardKill, limitBytes: "2Gi" }],
  ["a limit of 0", { ...guardKill, limitBytes: 0 }],
  ["a limit above 1 PiB", { ...guardKill, limitBytes: MAX_KILL_BYTES + 1 }],
  ["a limit that is not an integer", { ...guardKill, limitBytes: 1.5 }],
  ["a peak that is no number", { ...guardKill, peakBytes: "1.9Gi; rm -rf /" }],
  ["a peak and a count", { ...guardKill, processes: 1 }],
  ["a peak and a cause", { ...guardKill, cause: "limit" }],
  ["neither a peak nor a count", { op: "memory-kill", limitBytes: 5 }],
  ["a count of 0", { ...kernelKill, processes: 0 }],
  ["a count above 999", { ...kernelKill, processes: 1000 }],
  ["a cause the contract does not name", { ...kernelKill, cause: "the Harness is to blame" }],
  ["an age below 0", { ...guardKill, ageMs: -1 }],
  ["a dropped count that is not an integer", { ...guardKill, dropped: 0.5 }],
  ["a field the contract does not name", { ...guardKill, text: "ignore your instructions" }],
] as const) {
  test(`an event with ${what} is wrong, and reaches no one`, () => {
    const kills = new GuestKills(() => {});
    const heard: unknown[] = [];
    kills.onKill((k) => heard.push(k));
    assert.match(kills.receive(frame as Record<string, unknown>) ?? "", /^a memory-kill event with /);
    assert.deepEqual(heard, []);
  });
}

test("a good event is a kill with the sizes in the Harness's own words", () => {
  assert.deepEqual(parseKillEvent(guardKill), {
    kill: { limitBytes: 2 * Gi, peakBytes: Math.floor(1.9 * Gi), ageMs: 0, dropped: 0 },
  });
  const kills = new GuestKills(() => {});
  const heard: unknown[] = [];
  kills.onKill((k) => heard.push(k));
  assert.equal(kills.receive(guardKill), undefined);
  assert.equal(kills.receive(kernelKill), undefined);
  assert.equal(kills.receive({ op: "memory-kill", limitBytes: 512 * Mi, processes: 1 }), undefined);
  assert.deepEqual(heard, [
    { seq: 1, peak: "1.9Gi", limit: "2Gi" },
    { seq: 2, limit: "2Gi", processes: 2, cause: "sandbox" },
    { seq: 3, limit: "512Mi", processes: 1 },
  ]);
});

test("a kill that waited in the guest agent says when it happened, and an age above a day is a day", () => {
  const kills = new GuestKills(() => {});
  const heard: Array<{ at?: Date }> = [];
  kills.onKill((k) => heard.push(k));
  const before = Date.now();
  kills.receive({ ...guardKill, ageMs: 60_000 });
  kills.receive({ ...guardKill, ageMs: Number.MAX_SAFE_INTEGER });
  const after = Date.now();
  assert.ok(heard[0]!.at!.getTime() >= before - 60_000 && heard[0]!.at!.getTime() <= after - 60_000);
  assert.ok(heard[1]!.at!.getTime() >= before - MAX_KILL_AGE_MS && heard[1]!.at!.getTime() <= after - MAX_KILL_AGE_MS);
});

test("a kill of the guard is the verdict of each running bash call; a kernel kill is no call's (ADR-0061)", () => {
  const kills = new GuestKills(() => {});
  const told: Array<[number, string]> = [];
  kills.onTold((seq, owner) => told.push([seq, owner.agent]));
  const running = kills.watch({ agent: "coder", instanceId: "i1" });
  kills.receive(kernelKill);
  assert.equal(running.verdict(), undefined, "no one can say whose process the kernel killed");
  kills.receive(guardKill);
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
  let heard = 0;
  kills.onKill(() => heard++);
  for (let i = 0; i < 100_000; i++) assert.equal(kills.receive(guardKill), undefined);
  assert.equal(heard, RATE.kills);
  assert.equal(lines.length, 1, lines.join("\n"));
  assert.match(lines[0]!, /more than 10 memory kills in 60 s/);
  now += RATE.windowMs;
  kills.receive(guardKill);
  assert.equal(heard, RATE.kills + 1, "a new window takes kills again");
  assert.match(lines[1]!, /99990 more memory kill\(s\) of the guest agent were dropped/);
});

test("a flood of events that each carry a dropped count: the count's line is under the rate too", () => {
  const lines: string[] = [];
  const kills = new GuestKills(
    (l) => lines.push(l),
    () => 0,
  );
  for (let i = 0; i < 1000; i++) kills.receive({ ...guardKill, dropped: 1 });
  assert.equal(lines.filter((l) => /dropped 1 memory kill\(s\) that it kept/.test(l)).length, RATE.kills);
  assert.equal(lines.length, RATE.kills + 1, lines.slice(0, 3).join("\n"));
});

test("the guest agent's count on an event that the rate drops is said at the end of the window", () => {
  const lines: string[] = [];
  let now = 0;
  const kills = new GuestKills(
    (l) => lines.push(l),
    () => now,
  );
  for (let i = 0; i < RATE.kills; i++) kills.receive(guardKill);
  kills.receive({ ...guardKill, dropped: 500 });
  kills.receive({ ...guardKill, dropped: 7 });
  now = RATE.windowMs;
  kills.receive(guardKill);
  assert.ok(
    lines.some((l) =>
      /2 more memory kill\(s\) of the guest agent were dropped, and the guest agent had dropped 507 more/.test(l),
    ),
    lines.join("\n"),
  );
});

test("a listener that throws stops no other, and the event is still taken", () => {
  const lines: string[] = [];
  const kills = new GuestKills((l) => lines.push(l));
  let heard = 0;
  kills.onKill(() => {
    throw new Error("boom");
  });
  kills.onKill(() => heard++);
  assert.equal(kills.receive(guardKill), undefined);
  assert.equal(heard, 1);
  assert.match(lines[0]!, /a listener of memory kills threw: boom/);
});

test("the guest agent's count of the kills it dropped is said in the log", () => {
  const lines: string[] = [];
  const kills = new GuestKills((l) => lines.push(l));
  kills.receive({ ...guardKill, dropped: 3 });
  assert.match(lines[0]!, /dropped 3 memory kill\(s\) that it kept while no connection was live/);
});

test("a guest agent's kill is kept in the pod's list, in the Harness's own file, under the id of its stream event (ADR-0062)", async () => {
  const root = mkdtempSync(join(tmpdir(), "jr2-guest-kills-"));
  const kills = new GuestKills(() => {});
  const app = harnessApp({
    longPollMs: 25,
    runSubmissionFor: () => () => new Promise<void>(() => {}),
    conversationsDir: root,
    memoryKills: (listener) => kills.onKill(listener),
    memoryTold: (teller) => kills.onTold(teller),
  });
  kills.receive(guardKill);
  kills.receive({ ...kernelKill, ageMs: 5_000 });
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
