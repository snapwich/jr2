// The door refuses a Chart that can never end (ADR-0070, rule 6): a Chart with no way from its
// initial state to an end, and each state that it can get to with no way on to one. Socket-free. The
// last test holds the door's graph to what xstate does with the same Chart.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createMachine, getInitialSnapshot, getNextSnapshot, type UnknownActorLogic } from "xstate";
import { z } from "zod";
import { admitChart, ChartRefusal } from "../../src/chart/chart.ts";
import type { LentParts, OpenBodyDeclaration } from "../../src/authoring/open-body.ts";
import { agent } from "../../src/turns/agent-slot.ts";
import { fail } from "../../src/turns/fail.ts";
import { query } from "../../src/effects/query-effect.ts";
import { http } from "../../src/effects/http-effect.ts";
import { toml } from "../_toml.ts";

const decl: OpenBodyDeclaration = {
  lends: { agents: ["coder"], effects: ["payment"], guards: ["ok"], fail: true },
  allows: { models: [], workspace: [] },
  ceilings: { turns: 6, wallClock: "3m", transitions: 500, fanOut: 4, size: 1024 * 1024 },
};
const lent: LentParts = {
  actors: {
    coder: agent({ model: "stub/model", instructions: "You code." }) as unknown as UnknownActorLogic,
    payment: query(async () => ({ paid: true }), {
      input: z.object({ order: z.string() }),
      output: z.object({ paid: z.boolean() }),
      uses: { read: http({ method: "GET", url: "https://shop.example.com/orders", idempotent: true }) },
    }) as unknown as UnknownActorLogic,
    fail: fail() as unknown as UnknownActorLogic,
  },
  guards: { ok: () => true },
  actions: {},
  delays: {},
};

function report(chart: unknown): readonly string[] {
  try {
    admitChart(toml(chart), decl, lent);
  } catch (err) {
    assert.ok(err instanceof ChartRefusal, String(err));
    return err.report;
  }
  return [];
}
const admits = (chart: unknown) => assert.deepEqual(report(chart), []);

const NO_FINAL =
  'states: the Chart has no final state directly under `states`, so it can never end; write one as `[states.<final>]` with `type = "final"`, and give an edge `target = "<final>"`';
const stays = (path: string, why: string, finals: string) =>
  `${path}: no edge leaves this state, so the Chart stays here and never ends${why}; write \`target = "<state>"\` in an edge of this state, with the name of the next state, and lead the Chart to a final state${finals}`;
const noEdge = (path: string, finals: string) =>
  `${path}: no edge leaves this state, so the Chart stays here and never ends; give this state an edge with \`target = "<state>"\`, with the name of the next state, and lead the Chart to a final state${finals}`;
const loops = (path: string, to: string, finals: string) =>
  `${path}: the Chart can never end from this state: its edges lead only to ${to}, and no way from there gets to a final state; write an edge with the \`target\` of a final state (${finals}), or of a state that leads to one`;

const final = { type: "final" };
const lookup = (onDone: unknown) => ({ invoke: { src: "payment", input: { order: "{{input.order}}" }, onDone } });

test("the two edges of a lent Query with no target: the line says that no edge leaves the state, and that an edge needs one", () => {
  const says = (path: string, from: string) => ({ type: "set", path, from });
  const chart = (target: object) => ({
    initial: "lookup",
    context: { verdict: "", answer: "" },
    states: {
      lookup: lookup([
        { guard: "jr2.returned", actions: [says("verdict", "found"), says("answer", "{{event.output}}")], ...target },
        { actions: [says("verdict", "not found"), says("answer", "{{event.output}}")], ...target },
      ]),
      over: final,
    },
    output: { verdict: "{{context.verdict}}", answer: "{{context.answer}}" },
  });
  assert.deepEqual(report(chart({})), [
    stays(
      "states.lookup",
      " (invoke.onDone.0, invoke.onDone.1 have no `target`, and an edge goes on only with one)",
      " (over)",
    ),
  ]);
  admits(chart({ target: "over" }));
});

test("a Chart with no final state has one line for that, and one for each state that no edge leaves", () => {
  assert.deepEqual(report({ initial: "a", states: { a: { after: { 5: "b" } }, b: {} } }), [
    NO_FINAL,
    noEdge("states.b", ""),
  ]);
  assert.deepEqual(report({ initial: "a", states: { a: { after: { 5: "b" } }, b: { after: { 5: "a" } } } }), [
    NO_FINAL,
  ]);
});

test("each state that the Chart can get to and cannot end from has a line, in the order of the Chart", () => {
  const states = {
    // The last edge of `start` ends the Chart, and the one before it goes to a dead end.
    start: { after: { 5: [{ guard: "ok", target: "one" }, "over"] } },
    one: { after: { 5: "two" } },
    two: { after: { 5: [{ guard: "ok", target: "one" }, { target: "two" }] } },
    over: final,
  };
  assert.deepEqual(report({ initial: "start", states }), [
    loops("states.one", "two", "over"),
    loops("states.two", "one", "over"),
  ]);
  // A state that nothing enters is not read: no run gets there.
  admits({ initial: "start", states: { start: { after: { 5: "over" } }, lost: {}, over: final } });
});

test("the states that no edge leaves come before the states that lead to them, so a long chain keeps its cause in the report", () => {
  const n = 60;
  const chain = Object.fromEntries(
    Array.from({ length: n }, (_v, i) => [`s${i}`, i < n - 1 ? { after: { 5: `s${i + 1}` } } : {}]),
  );
  const lines = report({ initial: "s0", states: { ...chain, over: final } });
  assert.equal(lines.length, 50);
  assert.equal(lines[0], noEdge("states.s59", " (over)"));
  assert.equal(lines[1], loops("states.s0", "s1", "over"));
});

test("an edge that goes back to its own state is no way on", () => {
  assert.deepEqual(
    report({ initial: "a", states: { a: { after: { 5: { target: "a", reenter: true }, 6: {} } }, over: final } }),
    [
      stays(
        "states.a",
        " (after.6 has no `target`, and an edge goes on only with one; after.5 goes back to this state)",
        " (over)",
      ),
    ],
  );
  const many = Array.from({ length: 9 }, () => ({ guard: "ok" }));
  assert.match(
    report({ initial: "a", states: { a: { after: { 5: many } }, over: final } })[0]!,
    /, and 5 more have no/,
  );
});

test("each kind of edge is a way on: on, always, after, onDone and onError, and those of a state above", () => {
  const turn = { src: "coder", input: { prompt: "go" } };
  const events = { done: { input: { type: "object", properties: {} } } };
  for (const a of [
    { invoke: turn, on: { done: "over" } },
    { on: { "agent.fault": "over" } },
    { always: { guard: "ok", target: "over" } },
    { after: { 5: "over" } },
    lookup("over"),
    { invoke: { src: "payment", input: { order: "1" }, onDone: {}, onError: "over" } },
    { initial: "x", states: { x: {} }, after: { 5: "over" } },
    { initial: "x", states: { x: { after: { 5: "y" } }, y: final }, after: { 5: "over" } },
  ]) {
    admits({
      id: "c",
      ...(JSON.stringify(a).includes("coder") ? { events } : {}),
      initial: "a",
      states: { a, over: final },
    });
  }
});

test("a final state inside another state does not end the Chart", () => {
  const inner = { initial: "x", states: { x: { after: { 5: "y" } }, y: final } };
  assert.deepEqual(report({ initial: "a", states: { a: inner, over: final } }), [
    "states.a.states.y: this final state is inside another state, so it does not end the Chart, and no edge leaves it: the Chart stays here; only a final state directly under the root `states` ends the Chart; write an edge on states.a with a `target` outside states.a, or give that `target` to each edge that goes to this final state, and lead the Chart to a final state (over)",
    loops("states.a.states.x", "a.y", "over"),
  ]);
  // The edge that the line tells to write.
  admits({ initial: "a", states: { a: { ...inner, after: { 9: "over" } }, over: final } });
  admits({
    id: "c",
    initial: "a",
    states: { a: { ...inner, states: { ...inner.states, y: { after: { 5: "#c.over" } } } }, over: final },
  });
});

test("a parallel state does not end with its regions: one line for it, and an edge of one region that leaves it is a way on", () => {
  const region = (y: object) => ({ initial: "x", states: { x: { after: { 5: "y" } }, y } });
  const chart = (r: object) => ({
    id: "c",
    initial: "p",
    states: { p: { type: "parallel", states: { l: region(final), r: region(r) } }, over: final },
  });
  assert.deepEqual(report(chart(final)), [
    "states.p: no edge leaves this parallel state, so the Chart stays here and never ends: a parallel state does not end when its regions end; write an edge, on it or on a state in it, with a `target` outside it, and lead the Chart to a final state (over)",
  ]);
  admits(chart({ after: { 5: "#c.over" } }));
});

test("a history state is a way back to what its parent had", () => {
  const chart = (out: object) => ({
    initial: "a",
    states: {
      a: { initial: "x", states: { x: { after: { 5: "y" } }, y: {}, h: { type: "history" } }, after: { 9: "b" } },
      b: {
        after: {
          5: ["a.h", ...Object.values(out)].map((target, i, all) =>
            i < all.length - 1 ? { guard: "ok", target } : target,
          ),
        },
      },
      over: final,
    },
  });
  admits(chart({ out: "over" }));
  assert.deepEqual(
    report(chart({})).map((l) => l.split(":")[0]),
    ["states.a.states.x", "states.a.states.y", "states.b"],
  );
});

test("a state that only a history state could enter gets no line, and what a history state restores is a way on", () => {
  const chart = (states: Record<string, unknown>) => ({
    id: "c",
    events: Object.fromEntries(
      ["go", "leave", "back", "fin"].map((e) => [e, { input: { type: "object", properties: {} } }]),
    ),
    initial: "a",
    states: { ...states, over: final },
  });
  const unused = { on: { go: {}, leave: {}, back: {}, fin: {} } };
  const agrees = (states: Record<string, unknown>) => {
    const c = chart(states);
    assert.deepEqual(xstateSays(c as never), { ends: true, always: true });
    // `unused` is a state that no run gets to: it handles each event, so no line names an unhandled one.
    admits(chart({ ...states, unused }));
  };
  // `p` has a history each time that an edge goes to `p.h`, so no run enters the `initial` of `p`.
  agrees({
    a: { on: { go: "#c.p.c" } },
    p: { initial: "i", states: { i: {}, c: { on: { leave: "#c.out" } }, h: { type: "history" } } },
    out: { on: { back: "#c.p.h", fin: "over" } },
  });
  // An edge to a history state directly in a parallel state does nothing before the Chart is there.
  agrees({
    a: { on: { go: "#c.p.h", fin: "over" } },
    p: { type: "parallel", states: { r: {}, h: { type: "history" } } },
  });
  // The shallow history restores `x`, and `x` goes to its `initial`, which no other edge enters.
  agrees({
    a: { on: { go: "#c.p.x.x2" } },
    p: {
      initial: "y",
      states: {
        y: {},
        x: { initial: "x1", states: { x1: { on: { fin: "#c.over" } }, x2: { on: { leave: "#c.out" } } } },
        h: { type: "history" },
      },
    },
    out: { on: { back: "#c.p.h" } },
  });
  // A state that an edge enters with no history state has its line beside one.
  assert.deepEqual(
    report({
      initial: "a",
      states: {
        a: { after: { 5: [{ guard: "ok", target: "p.h" }, { guard: "ok", target: "dead" }, "over"] } },
        p: { initial: "i", states: { i: {}, h: { type: "history" } } },
        dead: {},
        over: final,
      },
    }),
    [noEdge("states.dead", " (over)")],
  );
});

test("a state that runs `fail` is an end, and not where its onError with no guard takes each Failure", () => {
  const broken = (onError?: unknown) => ({
    initial: "a",
    states: {
      a: { invoke: { src: "fail", input: { reason: "no" }, ...(onError ? { onError } : {}) } },
      b: { after: { 5: "b" } },
    },
  });
  admits(broken());
  admits(broken({ guard: "jr2.failure" }));
  assert.equal(report(broken({}))[0], NO_FINAL);
  // A Chart with `fail` and no final state: a dead end beside it has its line, and the line says so.
  assert.deepEqual(
    report({
      initial: "s",
      states: {
        s: { after: { 5: [{ guard: "ok", target: "a" }, "b"] } },
        a: { invoke: { src: "fail", input: { reason: "no" } } },
        b: {},
      },
    }),
    [noEdge("states.b", " (write one as `[states.<final>]`: there is none)")],
  );
});

test("a state with a line for the same cause gets no second line", () => {
  // A target that is no state: the correction of the target is the correction of the end.
  assert.deepEqual(report({ initial: "a", states: { a: { after: { 5: "ovr" } }, over: final } }), [
    'states.a.after.5: target "ovr" resolves to no state; siblings: a, over',
  ]);
  // An Agent's Turn that nothing ends.
  const turn = report({
    initial: "a",
    states: { a: { invoke: { src: "coder", input: { prompt: "go" } } }, over: final },
  });
  assert.equal(turn.length, 1, turn.join("\n"));
  assert.match(turn[0]!, /nothing ends Agent "coder"'s Turn/);
  // An `initial` that is no state.
  assert.equal(report({ initial: "z", states: { a: {}, over: final } }).length, 1);
  assert.equal(report({ initial: "a", states: { a: { initial: "z", states: { x: {} } }, over: final } }).length, 1);
});

test("a fault of the grammar and of a name come before a dead end", () => {
  assert.deepEqual(report({ initial: "a", states: { a: { go: 1 } } }), [
    "states.a.go: this key is not in the Chart grammar here",
  ]);
  const lines = report({ initial: "a", states: { a: { after: { 5: { guard: "nope" } } }, over: final } });
  assert.match(lines[0]!, /^states\.a\.after\.5\.guard: "nope" is not a lent guard/);
  assert.match(lines[1]!, /^states\.a: no edge leaves this state/);
});

test("a hostile Chart at each bound is read in a short time", () => {
  const timed = (chart: unknown): readonly string[] => {
    const text = toml(chart);
    const t0 = performance.now();
    const lines = report(text);
    const ms = performance.now() - t0;
    assert.ok(ms < 2000, `${Math.round(ms)} ms`);
    return lines;
  };
  const n = 199;
  const name = (i: number) => `s${i % n}`;
  // One ring of all the states, with ten edges each, and no way out.
  const ring = Object.fromEntries(
    Array.from({ length: n }, (_v, i) => [
      name(i),
      { after: { 5: Array.from({ length: 10 }, (_w, j) => ({ guard: "ok", target: name(i + j + 1) })) } },
    ]),
  );
  assert.equal(timed({ initial: "s0", states: { ...ring, over: final } }).length, 50);
  // The same ring with one way out: each state can end.
  assert.deepEqual(timed({ initial: "s0", states: { ...ring, s198: { after: { 5: "over" } }, over: final } }), []);
  // 190 states below one with 2000 edges, each edge with many targets, to a state that does not go on.
  const below = Object.fromEntries(Array.from({ length: 190 }, (_v, i) => [name(i), { after: { 5: name(i + 1) } }]));
  const wide = Array.from({ length: 1800 }, () => ({ guard: "ok", target: Array(40).fill("stop") }));
  const lines = timed({
    initial: "a",
    states: { a: { initial: "s0", states: { ...below, s189: {} }, after: { 9: wide } }, stop: {}, over: final },
  });
  assert.equal(lines.length, 50);
});

// --- What xstate does ------------------------------------------------------------------------------

/** A small generator with a seed, so a failure names a Chart that comes again. */
function random(seed: number): (n: number) => number {
  let s = seed;
  return (n) => {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    return (s >>> 8) % n;
  };
}

type State = { type?: string; initial?: string; states?: Record<string, State>; on?: Record<string, unknown> };

/** A random Chart whose each edge has an event of its own, so that xstate can take each edge where it is. */
function randomChart(seed: number, deep: boolean) {
  const pick = random(seed);
  const paths: string[] = [];
  const nodes: State[] = [];
  const make = (prefix: string, depth: number): Record<string, State> => {
    const out: Record<string, State> = {};
    const count = 2 + pick(2);
    for (let i = 0; i < count; i++) {
      const key = `${"abcd"[depth]}${i}`;
      const path = prefix + key;
      const s: State = {};
      out[key] = s;
      const roll = pick(10);
      if (depth > 0 && roll === 0 && i > 0) s.type = "final";
      else if (deep && depth > 0 && roll === 1 && i > 0) s.type = "history";
      else {
        nodes.push(s);
        if (depth < 2 && roll < 6) {
          s.states = make(`${path}.`, depth + 1);
          if (deep && roll < 4) s.type = "parallel";
          else s.initial = `${"abcd"[depth + 1]}0`;
        }
      }
      paths.push(path);
    }
    return out;
  };
  const states: Record<string, State> = { ...make("", 0), over: { type: "final" } };
  const real = (path: string): boolean => {
    let at: { states?: Record<string, State> } | undefined = { states };
    for (const k of path.split(".")) at = at?.states?.[k];
    return at !== undefined;
  };
  const targets = [...paths.filter(real), "over"];
  const events: Record<string, unknown> = {};
  const edges = 2 + pick(nodes.length + 2);
  for (let i = 0; i < edges; i++) {
    const from = nodes[pick(nodes.length)]!;
    const to =
      pick(6) === 0 ? {} : { target: `#c.${targets[pick(targets.length)]}`, ...(pick(3) ? {} : { reenter: true }) };
    (from.on ??= {})[`e${i}`] = to;
    events[`e${i}`] = { input: { type: "object", properties: {} } };
  }
  return { id: "c", events, initial: "a0", states };
}

/** Each snapshot that xstate gets to, by each event, and whether the end can be reached from each of them. */
function xstateSays(chart: ReturnType<typeof randomChart>): { ends: boolean; always: boolean } {
  const { events, ...config } = chart;
  const machine = createMachine(config as never);
  type Snap = ReturnType<typeof getInitialSnapshot<typeof machine>>;
  const keyOf = (s: Snap) =>
    JSON.stringify([
      s.value,
      Object.entries(s.historyValue).map(([k, v]) => [k, (v as Array<{ id: string }>).map((n) => n.id)]),
    ]);
  const first = getInitialSnapshot(machine);
  const seen = new Map<string, { snap: Snap; before: string[] }>([[keyOf(first), { snap: first, before: [] }]]);
  for (const [key, { snap }] of seen) {
    if (snap.status === "done") continue;
    for (const type of Object.keys(events)) {
      const next = getNextSnapshot(machine, snap, { type } as never) as Snap;
      const to = keyOf(next);
      if (!seen.has(to)) seen.set(to, { snap: next, before: [] });
      seen.get(to)!.before.push(key);
    }
  }
  const good = new Set([...seen].filter(([, v]) => v.snap.status === "done").map(([k]) => k));
  for (const key of good) for (const b of seen.get(key)!.before) good.add(b);
  return { ends: good.has(keyOf(first)), always: good.size === seen.size };
}

test("the door and xstate agree: a Chart that can end from each place that it gets to has no line, and with no parallel and no history state each other Chart has one, and with no history state each Chart that cannot end at all has one", () => {
  let refused = 0;
  let admitted = 0;
  for (let seed = 1; seed <= 800; seed++) {
    const deep = seed % 2 === 0;
    const chart = randomChart(seed, deep);
    const says = xstateSays(chart);
    const lines = report(chart).filter((l) => /can never end|never ends|does not end the Chart/.test(l));
    const about = `seed ${seed}: ${JSON.stringify(chart)}\n${lines.join("\n")}`;
    if (says.always) assert.deepEqual(lines, [], about);
    if (!deep && !says.always) assert.notEqual(lines.length, 0, about);
    // What a history state restores depends on the run, so the door can admit a Chart that only one leads to an end.
    if (!says.ends && !JSON.stringify(chart).includes('"history"')) assert.notEqual(lines.length, 0, about);
    if (lines.length) refused++;
    else admitted++;
  }
  assert.ok(refused > 100 && admitted > 100, `${refused} refused, ${admitted} admitted`);
});
