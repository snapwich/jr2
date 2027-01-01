import assert from "node:assert/strict";
import { test } from "node:test";

import { http, jr2Setup, query } from "@jr2/orchestrator";
import { z } from "zod";
import { dialedNamesOf, fullServiceName, shortServiceNameWarnings } from "../src/converge/service-names.ts";

test("a single label is a short name of a cluster Service: its full form adds the namespace and svc.cluster.local", () => {
  assert.equal(fullServiceName("ops"), "ops.<namespace>.svc.cluster.local");
  assert.equal(fullServiceName("ops."), "ops.<namespace>.svc.cluster.local", "a trailing dot is still one label");
  assert.equal(fullServiceName("OPS"), "OPS.<namespace>.svc.cluster.local");
});

test("a name that ends in .svc is a short name: its full form adds cluster.local", () => {
  assert.equal(fullServiceName("ops.jr2.svc"), "ops.jr2.svc.cluster.local");
  assert.equal(fullServiceName("ops.jr2.svc."), "ops.jr2.svc.cluster.local");
  assert.equal(fullServiceName("ops.jr2.SVC"), "ops.jr2.SVC.cluster.local");
});

test("a full name, a name of two labels with no .svc, and an address get no warning", () => {
  assert.equal(fullServiceName("ops.jr2.svc.cluster.local"), undefined);
  assert.equal(fullServiceName("ops.jr2"), undefined, "two labels can be a public name");
  assert.equal(fullServiceName("example.com"), undefined);
  assert.equal(fullServiceName("hooks.example.com"), undefined);
  assert.equal(fullServiceName("svc.example.com"), undefined);
  assert.equal(fullServiceName("10.96.0.10"), undefined);
  assert.equal(fullServiceName("::1"), undefined);
  assert.equal(fullServiceName("fd00::10"), undefined);
  assert.equal(fullServiceName("[fd00::10]"), undefined);
});

test("each warning names the entry, the host and the full form; each pair is warned once", () => {
  const lines = shortServiceNameWarnings([
    { entry: 'workflow "w": http Effect "notify"', host: "hooks", adr: "ADR-0068" },
    { entry: 'workflow "w": http Effect "notify"', host: "hooks", adr: "ADR-0068" },
    { entry: 'workflow "w": dispatch "away"', host: "jr2-ops.ops.svc", adr: "ADR-0071" },
    { entry: "mcp.slack.url", host: "mcp.slack.example", adr: "ADR-0079" },
    { entry: "mcp.local.url", host: "mcp", adr: "ADR-0079" },
  ]);
  assert.deepEqual(lines, [
    'workflow "w": http Effect "notify": the host "hooks" is a short name of a cluster Service — the dial guard ' +
      "looks a name up as it is written, with no search list, so a call there gets no answer; name its full form, " +
      "hooks.<namespace>.svc.cluster.local (ADR-0068, ADR-0084)",
    'workflow "w": dispatch "away": the host "jr2-ops.ops.svc" is a short name of a cluster Service — the dial ' +
      "guard looks a name up as it is written, with no search list, so a call there gets no answer; name its full " +
      "form, jr2-ops.ops.svc.cluster.local (ADR-0071, ADR-0084)",
    'mcp.local.url: the host "mcp" is a short name of a cluster Service — the dial guard looks a name up as it is ' +
      "written, with no search list, so a call there gets no answer; name its full form, " +
      "mcp.<namespace>.svc.cluster.local (ADR-0079, ADR-0084)",
  ]);
});

test("the host of each call of a Query is dialed too, by the Instance Effector (ADR-0068, ADR-0090)", () => {
  const uses = { runs: http({ method: "GET", url: "http://ci/runs", idempotent: true }) };
  const look = query(async () => ({ n: 1 }), { output: z.object({ n: z.number() }), uses });
  const machine = jr2Setup({ events: [], actors: { look } }).createMachine({ initial: "idle", states: { idle: {} } });
  assert.deepEqual(dialedNamesOf([{ name: "w", machine }], undefined), [
    { entry: 'workflow "w": http Effect "look.runs"', host: "ci", adr: "ADR-0068" },
  ]);
});
