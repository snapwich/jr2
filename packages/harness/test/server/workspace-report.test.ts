// The Workspace's figures (ADR-0087): the guard's peak and `proxy`'s counts of refusals, cached for
// each Settlement, read again at each Submission's end with no wait, and read once more, bounded,
// for `GET /report`. What `proxy` says is checked for its shape.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  REFUSALS_ROUTE,
  refusalsOf,
  refusalsReaderOf,
  WorkspaceReports,
  type ProxyRefusals,
} from "../../src/server/workspace-report.ts";

const at = new Date("2026-12-14T10:00:00.000Z");
const now = () => at;
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test("a report with no source has its time alone; the peak and the counts each come when their source gives them", async () => {
  assert.deepEqual(new WorkspaceReports({ now }).current(), { at: at.toISOString() });
  let peak: { peakBytes: number; limitBytes?: number } | undefined;
  const counts: ProxyRefusals = { boot: "b1", egress: 2, dns: 1, dialGuard: 0 };
  const reports = new WorkspaceReports({ now, peak: () => peak, refusals: async () => counts });
  assert.deepEqual(reports.current(), { at: at.toISOString() }, "no peak yet, and proxy not read yet");
  peak = { peakBytes: 100 };
  assert.deepEqual(reports.current(), { at: at.toISOString(), memory: { peakBytes: 100 } });
  peak = { peakBytes: 100, limitBytes: 1000 };
  await reports.refresh();
  assert.deepEqual(reports.current(), {
    at: at.toISOString(),
    memory: { peakBytes: 100, containerLimitBytes: 1000 },
    refusals: counts,
  });
});

test("within one boot of proxy a count only goes up; a new boot starts again (ADR-0087)", async () => {
  const answers: ProxyRefusals[] = [
    { boot: "b1", egress: 5, dns: 3, dialGuard: 1 },
    { boot: "b1", egress: 4, dns: 4, dialGuard: 1 },
    { boot: "b2", egress: 1, dns: 0, dialGuard: 0 },
  ];
  const reports = new WorkspaceReports({ now, refusals: async () => answers.shift()! });
  await reports.refresh();
  await reports.refresh();
  assert.deepEqual(reports.current().refusals, { boot: "b1", egress: 5, dns: 4, dialGuard: 1 });
  await reports.refresh();
  assert.deepEqual(reports.current().refusals, { boot: "b2", egress: 1, dns: 0, dialGuard: 0 });
});

test("the end of a Submission reads again and waits for nothing; one read at a time (ADR-0087)", async () => {
  let reads = 0;
  let answer!: (r: ProxyRefusals) => void;
  const reports = new WorkspaceReports({
    now,
    refusals: () => {
      reads++;
      return new Promise<ProxyRefusals>((resolve) => (answer = resolve));
    },
  });
  reports.turnEnded();
  reports.turnEnded();
  assert.equal(reads, 1, "a read that runs is joined");
  assert.equal(reports.current().refusals, undefined, "the Settlement does not wait for it");
  answer({ boot: "b1", egress: 1, dns: 0, dialGuard: 0 });
  await flush();
  assert.equal(reports.current().refusals?.egress, 1);
});

test("GET /report's read is bounded: a proxy that does not answer gives the last counts (ADR-0087)", async () => {
  const reports = new WorkspaceReports({ now, refusals: () => new Promise<ProxyRefusals>(() => {}) });
  const started = Date.now();
  assert.deepEqual(await reports.fresh(50), { at: at.toISOString() });
  assert.ok(Date.now() - started < 1_000);
});

test("a read that fails keeps the last counts and is said once, until a read passes again", async () => {
  const lines: string[] = [];
  const answers: Array<ProxyRefusals | Error> = [
    { boot: "b1", egress: 1, dns: 0, dialGuard: 0 },
    new Error("connection refused"),
    new Error("connection refused"),
    { boot: "b1", egress: 2, dns: 0, dialGuard: 0 },
    new Error("connection refused"),
  ];
  const reports = new WorkspaceReports({
    now,
    log: (l) => lines.push(l),
    refusals: async () => {
      const next = answers.shift()!;
      if (next instanceof Error) throw next;
      return next;
    },
  });
  for (let i = 0; i < 5; i++) await reports.refresh();
  assert.equal(lines.length, 2, lines.join("\n"));
  assert.match(
    lines[0]!,
    /^jr2\.harness action=refusals-unread error="connection refused" msg="cannot read proxy's counts of refusals/,
  );
  assert.equal(reports.current().refusals?.egress, 2);
});

test("a peak source that throws gives a report with no memory: the report never throws", () => {
  const reports = new WorkspaceReports({
    now,
    peak: () => {
      throw new Error("no guard");
    },
  });
  assert.deepEqual(reports.current(), { at: at.toISOString() });
});

test("a body of /_jr2/refusals is checked: a boot of its form and three whole counts", () => {
  assert.deepEqual(refusalsOf({ boot: "3f9a-01", egress: 0, dns: 2, dialGuard: 7 }), {
    boot: "3f9a-01",
    egress: 0,
    dns: 2,
    dialGuard: 7,
  });
  for (const wrong of [
    null,
    [],
    { egress: 0, dns: 0, dialGuard: 0 },
    { boot: "", egress: 0, dns: 0, dialGuard: 0 },
    { boot: "x".repeat(65), egress: 0, dns: 0, dialGuard: 0 },
    { boot: "a b", egress: 0, dns: 0, dialGuard: 0 },
    { boot: "b", egress: -1, dns: 0, dialGuard: 0 },
    { boot: "b", egress: 1.5, dns: 0, dialGuard: 0 },
    { boot: "b", egress: 0, dns: "1", dialGuard: 0 },
    { boot: "b", egress: 0, dns: 0 },
  ]) {
    assert.equal(refusalsOf(wrong), undefined, JSON.stringify(wrong));
  }
});

test("the reader asks proxy's loopback route, and a status other than 200 or a body out of its form is a failed read", async () => {
  let answer: [number, string] = [200, JSON.stringify({ boot: "b1", egress: 3, dns: 1, dialGuard: 2 })];
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.writeHead(answer[0], { "content-type": "application/json" }).end(answer[1]);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const read = refusalsReaderOf(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    assert.deepEqual(await read(), { boot: "b1", egress: 3, dns: 1, dialGuard: 2 });
    assert.deepEqual(seen, [`GET ${REFUSALS_ROUTE}`]);
    answer = [404, "{}"];
    await assert.rejects(read(), /proxy answered 404/);
    answer = [200, "not json"];
    await assert.rejects(read(), /is not JSON/);
    answer = [200, JSON.stringify({ boot: "b1", egress: "many" })];
    await assert.rejects(read(), /out of its form/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
