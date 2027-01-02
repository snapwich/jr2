// The code of a Script and of a Query (src/assembly/function-code.ts): the text that the author wrote, found in the files of
// the Assembly, and what the Machine doc says of it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { codeOf, findFunctionCode } from "../../src/assembly/function-code.ts";
import { functionOf } from "../../src/effects/function-effect.ts";
import { openDoc, serializeMachine } from "../../src/runs/machine-doc.ts";
import { loadWorkflows } from "../../src/server/instance.ts";

const KIT = fileURLToPath(new URL("../../", import.meta.url));

const LIB = `import { script, query, http } from "@jr2/orchestrator";
import { z } from "zod";

// é → a character of more bytes than one, before the code.
type In = { name: string };
export const greet = script(
  async ($, input: In): Promise<string> => {
    type Local = { a: string };
    const local: Local = { a: input.name as string };
    return (await $\`echo \${local.a}\`).stdout;
  },
  { input: z.object({ name: z.string() }), output: z.string() },
);
const get = http({ method: "GET", url: "https://api.example.com", idempotent: true, request: () => ({ path: "/x" }) });
export const look = query(async (calls) => (await calls.get()).status as number, { output: z.number(), uses: { get } });
export const twice = [1, 2].map(() => script(async () => 1, { output: z.number() }))[0]!;
export const again = script(async () => 1, { output: z.number() });
`;
const WORKFLOW = `import { jr2Setup } from "@jr2/orchestrator";
import { again, greet, look, twice } from "../lib/work.ts";
export const machine = jr2Setup({ actors: { greet, look, again, twice } }).createMachine({
  id: "w",
  initial: "a",
  states: {
    a: { invoke: { src: "greet", input: { name: "x" }, onDone: "b" } },
    b: { invoke: { src: "look", onDone: "c" } },
    c: { invoke: { src: "again", onDone: "d" } },
    d: { type: "final" },
  },
});
`;

test("the code of a function is the text of the author, with its types, its file and its line", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "jr2-code-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "workflows"));
  await mkdir(join(dir, "lib"));
  await mkdir(join(dir, "node_modules", "@jr2"), { recursive: true });
  await symlink(KIT, join(dir, "node_modules", "@jr2", "orchestrator"));
  for (const name of ["xstate", "zod"]) {
    await symlink(await realpath(join(KIT, "node_modules", name)), join(dir, "node_modules", name));
  }
  await writeFile(join(dir, "package.json"), '{"type":"module"}');
  await writeFile(join(dir, "lib", "work.ts"), LIB);
  await writeFile(join(dir, "lib", "broken.ts"), "enum E { A }\nconst = ;");
  await writeFile(join(dir, "workflows", "w.ts"), WORKFLOW);
  const loaded = await loadWorkflows(dir);
  const { machine } = loaded[0]!;
  const actors = machine.implementations.actors as Record<string, unknown>;
  const code = (slot: string) => codeOf(functionOf(actors[slot])!).code;

  // Before jr2 read the files: what Node gives, with a space for each character of a type.
  assert.match(code("greet").text, /^async \(\$, input +\) +=> \{/);
  assert.equal(code("greet").file, undefined);

  await findFunctionCode(dir, loaded);
  const from = LIB.indexOf("async ($, input: In)");
  assert.deepEqual(code("greet"), {
    text: LIB.slice(from, LIB.indexOf("\n  },", from) + 4),
    file: "lib/work.ts",
    line: 7,
  });
  assert.equal(code("look").text, "async (calls) => (await calls.get()).status", "the cast is after its end");
  // Two functions of one text: jr2 does not say which place is the one.
  assert.deepEqual(code("again"), { text: "async () => 1" });

  // The whole doc has the code by its id, and the doc of the open band has the id alone.
  const doc = serializeMachine("w", machine);
  const effects = doc.root.states.flatMap((s) => s.invoke.map((i) => i.effect!));
  assert.deepEqual(
    effects.map((e) => ("code" in e ? doc.code![e.code!]!.text : undefined)),
    ["greet", "look", "again"].map((slot) => code(slot).text),
  );
  const open = JSON.stringify(openDoc(doc));
  assert.ok(!open.includes("echo") && !open.includes("lib/work.ts"));
  assert.deepEqual((effects[1] as { calls: unknown[] }).calls, [
    {
      name: "get",
      effect: {
        kind: "http",
        method: "GET",
        target: "https://api.example.com",
        secrets: [],
        timeoutMs: 30_000,
        idempotent: true,
      },
    },
  ]);
});
