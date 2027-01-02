// `script()` and `query()` as Effects (ADR-0090): the plain data and the definition of a slot, the shape of the arguments,
// what each reader of a Machine makes of a slot, and a start with no run. The start in a run is in function-start.test.ts.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createActor, setup, type AnyStateMachine } from "xstate";
import { z } from "zod";
import { partsOf } from "../../src/authoring/parts.ts";
import { jr2Setup } from "../../src/authoring/setup.ts";
import { inputKeysOf, inputShapeOf, isEffect, placementOf } from "../../src/effects/effect.ts";
import { functionOf } from "../../src/effects/function-effect.ts";
import { http } from "../../src/effects/http-effect.ts";
import { bearer, secret, text } from "../../src/effects/http-parts.ts";
import { mcp } from "../../src/effects/mcp-effect.ts";
import { push } from "../../src/effects/sandbox-effect.ts";
import { query } from "../../src/effects/query-effect.ts";
import { envFault } from "../../src/effects/script-env.ts";
import { script } from "../../src/effects/script-effect.ts";
import { open } from "../../src/turns/open.ts";
import { serializeMachine } from "../../src/runs/machine-doc.ts";
import { waitFor } from "../_fixtures.ts";

const Verdict = z.object({ verdict: z.string() });
const green = async () => ({ verdict: "green" });
const runs = http({
  method: "GET",
  url: "https://api.github.com/runs",
  auth: bearer(secret("gh")),
  idempotent: true,
});

test("a Script has its plain data with the defaults, and its definition holds the function and the schemas", () => {
  const input = z.object({ version: z.string() });
  const logic = script(green, { output: Verdict, input });
  assert.deepEqual(logic.effect, {
    kind: "script",
    pin: false,
    idempotent: false,
    timeoutMs: 3_600_000,
    inputKeys: ["version"],
    secrets: [],
  });
  assert.deepEqual(functionOf(logic), { kind: "script", fn: green, output: Verdict, input });
  assert.ok(isEffect(logic));
  assert.equal(placementOf(logic.effect), "script-pod");
  assert.deepEqual(inputShapeOf(logic.effect), {
    required: ["version"],
    optional: ["worktree"],
    values: ["version"],
  });
  const pinned = script(green, { output: Verdict, pin: true, idempotent: true, timeout: "90s" });
  assert.deepEqual(inputKeysOf(pinned.effect), ["sha", "worktree"]);
  assert.equal(pinned.effect.timeoutMs, 90_000);
  assert.equal(pinned.effect.idempotent, true);
});

test("a Query has the plain data of each call, and its definition holds the Effects themselves", () => {
  const find = mcp.call("tickets", "find", { reads: true });
  const logic = query(green, { output: Verdict, uses: { runs, find } });
  assert.deepEqual(logic.effect, {
    kind: "query",
    uses: { runs: { ...runs.effect, maxBody: 4 << 20 }, find: { ...find.effect, maxBody: 4 << 20 } },
    timeoutMs: 600_000,
    maxCalls: 1000,
    inputKeys: [],
    idempotent: true,
    secrets: [],
  });
  const definition = functionOf(logic);
  assert.ok(definition?.kind === "query");
  assert.equal(definition.uses.runs, runs);
  assert.equal(definition.fn, green);
  assert.equal(placementOf(logic.effect), "query-pod");
  assert.equal(query(green, { output: Verdict, uses: { runs }, maxCalls: 5000 }).effect.maxCalls, 5000);
});

test("an Effect of another kind, and a Machine, have no definition", () => {
  for (const logic of [runs, push(), setup({}).createMachine({}), undefined, null, "a"]) {
    assert.equal(functionOf(logic), undefined);
  }
});

test("arguments of another shape are refused, and the refusal names the option", () => {
  const s =
    (options: unknown, fn: unknown = green) =>
    () =>
      script(fn as never, options as never);
  const q = (options: unknown) => () => query(green, options as never);
  assert.throws(s({ output: Verdict }, "npm test"), /script\(\): the first argument is the function/);
  assert.throws(s(undefined), /`output` is required/);
  assert.throws(s({}), /`output` is required/);
  assert.throws(s({ output: Verdict, input: {} }), /`input` is a zod schema/);
  assert.throws(s({ output: Verdict, pin: "yes" }), /`pin` is true or false/);
  assert.throws(s({ output: Verdict, idempotent: 1 }), /`idempotent` is true or false/);
  assert.throws(s({ output: Verdict, image: "node" }), /"image" is not an option; .*workspace\(body, \{ effector/);
  assert.throws(s({ output: Verdict, uses: { runs } }), /"uses" is not an option; a Script makes no call.*a Query/);
  assert.throws(s({ output: Verdict, secrets: {} }), /"secrets" is not an option; a Script holds no secret/);
  assert.throws(s({ output: Verdict, retries: 1 }), /"retries" is not an option; the options are output, input/);
  // jr2 reads `worktree` and `sha` beside the input of the schema.
  assert.throws(s({ output: Verdict, input: z.object({ worktree: z.string() }) }), /`input` has the key "worktree"/);
  assert.throws(s({ output: Verdict, pin: true, input: z.object({ sha: z.string() }) }), /has the key "sha"/);
  assert.doesNotThrow(s({ output: Verdict, input: z.object({ sha: z.string() }) }));
  // jr2 reads the keys of the schema, and the state always gives an object.
  const either = z.union([z.object({ a: z.string() }), z.object({ b: z.string() })]);
  const both = z.intersection(z.object({ worktree: z.string() }), z.object({ a: z.string() }));
  for (const input of [z.string(), either, both]) {
    assert.throws(s({ output: Verdict, input }), /`input` is a z\.object, and jr2 cannot read the keys of this schema/);
    assert.doesNotThrow(q({ output: Verdict, uses: { runs }, input }));
  }
  assert.doesNotThrow(s({ output: Verdict, input: z.looseObject({ a: z.string() }).refine(() => true) }));
  for (const output of [z.undefined(), z.void(), z.never()]) {
    assert.throws(s({ output }), /script\(\): `output` accepts no value, and a function always returns one/);
    assert.throws(q({ output, uses: { runs } }), /query\(\): `output` accepts no value/);
  }
  for (const timeout of ["0s", "5", 10, "597h"]) assert.throws(s({ output: Verdict, timeout }), /timeout .* duration/);
  assert.throws(q({ output: Verdict }), /`uses` has at least one call/);
  assert.throws(q({ output: Verdict, uses: {} }), /`uses` has at least one call/);
  assert.throws(
    q({ output: Verdict, uses: { runs }, idempotent: true }),
    /"idempotent" is not an option; a Query only reads/,
  );
  assert.throws(
    q({ output: Verdict, uses: { runs }, secrets: {} }),
    /"secrets" is not an option; a Query holds no secret/,
  );
  for (const maxCalls of [0, 1.5, "9"]) assert.throws(q({ output: Verdict, uses: { runs }, maxCalls }), /`maxCalls`/);
});

const machine = jr2Setup({
  actors: { verify: script(green, { output: Verdict }), ci: query(green, { output: Verdict, uses: { runs } }) },
}).createMachine({
  id: "m",
  initial: "a",
  states: {
    a: { invoke: { src: "verify", onDone: "done", onError: "b" } },
    b: { invoke: { src: "ci", onDone: "done", onError: "end" } },
    done: { type: "final" },
    end: { type: "final" },
  },
}) as unknown as AnyStateMachine;

test("the walk of the parts and the Machine doc read the slot of a Script and of a Query", () => {
  const { effects, openEffects } = partsOf([machine]);
  assert.deepEqual(
    effects.map(({ name, kind, placement, secrets }) => ({ name, kind, placement, secrets })),
    [
      { name: "verify", kind: "script", placement: "script-pod", secrets: [] },
      { name: "ci", kind: "query", placement: "query-pod", secrets: [] },
    ],
  );
  assert.deepEqual(openEffects, []);
  const { root, code } = serializeMachine("w", machine);
  const { states } = root;
  const [id] = Object.keys(code!);
  assert.deepEqual(code, { [id!]: { text: String(green) } }, "one function at two slots is there one time");
  assert.deepEqual(states[0]!.invoke[0]!.effect, {
    kind: "script",
    pin: false,
    idempotent: false,
    timeoutMs: 3_600_000,
    code: id,
  });
  const ci = states[1]!.invoke[0]!.effect!;
  assert.ok(ci.kind === "query");
  assert.deepEqual(
    { ...ci, calls: ci.calls.map((c) => [c.name, c.effect.kind]) },
    {
      kind: "query",
      calls: [["runs", "http"]],
      timeoutMs: 600_000,
      code: id,
    },
  );
});

test("the env of a program takes plain values: a secret() is refused with the reason", () => {
  assert.equal(envFault(undefined), undefined);
  assert.equal(envFault({ CI: "1", EMPTY: "" }), undefined);
  for (const held of [secret("npm"), secret("npm").path, secret(open), text`https://${secret("npm")}@example.com`]) {
    assert.match(
      envFault({ CI: "1", TOKEN: held })!,
      /^env: TOKEN holds a secret, .*plain values — a Script holds no secret/,
    );
  }
  for (const other of [1, text`plain`, { text: "plain" }]) {
    assert.match(envFault({ N: other })!, /^env: N is not a string/);
  }
});

test("outside a run a start takes the `onError` of its state with a clear error, and calls no function", async () => {
  const errors: string[] = [];
  let called = 0;
  const count = async () => {
    called += 1;
    return { verdict: "green" };
  };
  const actors = {
    verify: script(count, { output: Verdict }),
    ci: query(count, { output: Verdict, uses: { runs } }),
  };
  const actor = createActor(machine.provide({ actors } as never), {
    inspect: (event) => {
      if (event.type === "@xstate.event" && event.event.type.startsWith("xstate.error.actor")) {
        errors.push(String((event.event as unknown as { error: Error }).error.message));
      }
    },
  });
  actor.start();
  await waitFor(() => actor.getSnapshot().value === "end");
  assert.equal(called, 0);
  assert.equal(errors.length, 2);
  assert.match(errors[0]!, /^script "verify": this Orchestrator has no cluster/);
  assert.match(errors[1]!, /^query "ci": this Orchestrator has no cluster/);
});
