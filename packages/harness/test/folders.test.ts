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

const layout: Layout = {
  name: "@jr2/harness",
  folders: [
    ["lib", "general code that knows no Turn and no Sandbox"],
    ["wire", "the checks of what the Orchestrator hands the Harness, and the shapes of the Harness's config"],
    ["provider", "the model providers, and the way to them through `proxy`"],
    ["guest", "the guest agent: its protocol, its connection, its programs and its memory kills"],
    ["engine", "the engine seam, and what each engine uses: the record, the transcript, the tool rules"],
    ["pi", "pi's engine loop, Compaction and Working tools, behind jr2's own shapes"],
    ["tools", "the Working tools and their I/O"],
    ["mcp", "the client of the MCP servers"],
    ["repo", "jr2's git in the Sandbox: the attach, the cut and the sync"],
    ["handoff", "the two halves of a Handoff"],
    ["turn", "a conversation and its Turn on an engine, and what the model reads"],
    ["claude-code", "the Turn of a guest harness"],
    ["server", "the process, its listeners, and the provider preflight"],
  ],
  entries: ["main.ts"],
  exceptions: [
    {
      from: "engine/transcript.ts",
      to: "pi/pi-compaction.ts",
      kind: "value",
      why: "the entries that a Compaction leaves in the context are pi's rule, and jr2 keeps no copy of it (ADR-0036)",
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
  assert.deepEqual(planted({ "lib/planted.ts": 'import type { X } from "../server/serve.ts";\n' }), [
    "lib/planted.ts imports server/serve.ts (type): server is above lib",
  ]);
  // The package's own name leads through an entry, so it is a fault in each form.
  assert.deepEqual(
    planted({
      "lib/planted.ts":
        'export { x } from "@jr2/harness/app";\nimport type { Y } from "@jr2/harness";\nawait import("@jr2/harness/app");\n',
    }),
    [
      "lib/planted.ts imports @jr2/harness/app (value): src does not import its own package by name",
      "lib/planted.ts imports @jr2/harness (type): src does not import its own package by name",
    ],
  );
  assert.match(layoutFaults(new Map(), layout)[0]!, /^src has no files/);
});
