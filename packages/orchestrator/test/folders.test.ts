// The folders of `src`, from the base up. A file imports from its own folder and from the folders before
// it, and there is no cycle of value imports (`scripts/import-graph.mts` has the rules).
//
// This list is the one record of the folders and their direction. When an import goes the wrong way, a
// declaration is usually in the wrong file: move it to the file that owns it. An import that is right as
// it is goes in `exceptions`, with the reason.

import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { layoutFaults, readSources, type Layout } from "../../../scripts/import-graph.mts";

const BINDING =
  "a run's binding is the one way from an actor to the host, so its type names the ports and the rows of the folders above";

const layout: Layout = {
  name: "@jr2/orchestrator",
  folders: [
    ["lib", "general code that knows no Machine and no run"],
    ["hook-kinds", "the kinds of a Hook"],
    ["config", "the facts and credentials of an Instance"],
    ["turns", "an Agent's Turn, and what it reads off its Machine and tells of its run"],
    ["effects", "the Effects and the Effector's wire"],
    ["authoring", "what an author builds a Machine with"],
    ["cluster", "the Kubernetes objects, and the keys and the listener of the pods"],
    ["chart", "the Chart, its door, its names and the Open body that runs it"],
    ["assembly", "what `jr2 up` publishes, and the checks of it"],
    ["function", "the program in a script pod and in a query pod, which runs a function"],
    ["runs", "the run host, its store and its views"],
    ["telemetry", "the listeners of the tap"],
    ["server", "the process and its HTTP surface"],
    ["dashboards", "the Grafana dashboards, made from the metrics"],
  ],
  entries: ["index.ts", "internal.ts"],
  exceptions: [
    { from: "turns/registration.ts", to: "effects/effect.ts", kind: "type", why: BINDING },
    { from: "turns/registration.ts", to: "effects/effector-wire.ts", kind: "type", why: BINDING },
    { from: "turns/registration.ts", to: "effects/command-pods.ts", kind: "type", why: BINDING },
    { from: "turns/registration.ts", to: "effects/function-effect.ts", kind: "type", why: BINDING },
    { from: "turns/registration.ts", to: "effects/function-service.ts", kind: "type", why: BINDING },
    { from: "turns/registration.ts", to: "effects/function-wire.ts", kind: "type", why: BINDING },
    { from: "turns/registration.ts", to: "authoring/gate.ts", kind: "type", why: BINDING },
    { from: "turns/registration.ts", to: "authoring/workspace.ts", kind: "type", why: BINDING },
    { from: "turns/registration.ts", to: "runs/run-host.ts", kind: "type", why: BINDING },
    {
      from: "turns/tap.ts",
      to: "runs/conversations.ts",
      kind: "type",
      why: "the tap carries what the store tells of its entries, and the store owns the shape of an entry",
    },
    {
      from: "effects/command-pods.ts",
      to: "cluster/workspace-object.ts",
      kind: "type",
      why: "the view of a Command pod has the view of a pod, which cluster reads off each object's status",
    },
    {
      from: "chart/charts.ts",
      to: "runs/run-host.ts",
      kind: "type",
      why: "the registry of named Charts tells the run host, by a type that is two methods of it",
    },
    {
      from: "runs/run-host.ts",
      to: "telemetry/metrics.ts",
      kind: "type",
      why: "the run host gives its levels as samples, and the table of the metrics owns their names",
    },
  ],
};

const sources = readSources(fileURLToPath(new URL("../src", import.meta.url)));

test("src has no cycle of value imports, and each import goes with the direction of the folders", () => {
  assert.deepEqual(layoutFaults(sources, layout), []);
});

test("the check fails on a planted cycle, a planted import the wrong way or by the package's own name, and when it finds no files", () => {
  const planted = (files: Record<string, string>) =>
    layoutFaults(new Map([...sources, ...Object.entries(files)]), layout);

  assert.deepEqual(
    planted({
      "lib/planted-a.ts": 'import { b } from "./planted-b.ts";\nexport const a = b;\n',
      "lib/planted-b.ts": 'import { type A } from "./planted-a.ts";\nexport const b = 1;\n',
    }),
    ["a cycle of value imports: lib/planted-a.ts -> lib/planted-b.ts -> lib/planted-a.ts"],
  );
  assert.deepEqual(planted({ "lib/planted.ts": 'import type { X } from "../server/http.ts";\n' }), [
    "lib/planted.ts imports server/http.ts (type): server is above lib",
  ]);
  // An exception for a type import permits no value import.
  const registration = sources.get("turns/registration.ts")!;
  assert.ok(
    planted({ "turns/registration.ts": `${registration}\nexport { gate } from "../authoring/gate.ts";\n` }).includes(
      "turns/registration.ts imports authoring/gate.ts (value): authoring is above turns",
    ),
  );
  // The package's own name leads through an entry, so it is a fault in each form.
  assert.deepEqual(
    planted({
      "lib/planted.ts":
        'export { x } from "@jr2/orchestrator/internal";\nimport type { Y } from "@jr2/orchestrator";\nawait import("@jr2/orchestrator/internal");\n',
    }),
    [
      "lib/planted.ts imports @jr2/orchestrator/internal (value): src does not import its own package by name",
      "lib/planted.ts imports @jr2/orchestrator (type): src does not import its own package by name",
    ],
  );
  assert.match(layoutFaults(new Map(), layout)[0]!, /^src has no files/);
});
