// The output of a run's Effects, as `jr2 watch --output` and `jr2 run --output` print it (ADR-0009, ADR-0067): the lines
// that the pieces of the feed make, and both verbs on the feed of a real run with real programs.

import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fromPromise, type AnyStateMachine } from "xstate";
import { z } from "zod";
import { command, defineEvent, dispatch, jr2Setup, pool, source, type PoolNextInput } from "@jr2/orchestrator";
import { createApp, type EffectMarker } from "@jr2/orchestrator/internal";
import { main } from "../src/cli.ts";
import { OutputLines } from "../src/effect-output.ts";
import type { Io } from "../src/output.ts";
import { fixtures } from "./_orchestrator.ts";

const { fakeWorkspace, functionRig, handles, sandboxMachine, sandboxRig, waitFor } = fixtures;

const RUN = "0b6c2f1e-1111-4222-8333-444455556666";
const event = (over: Partial<EffectMarker>): EffectMarker => ({
  kind: "effect",
  slot: "tests",
  effect: "e1",
  stage: "output",
  ...over,
});
/** The lines of these events, and then of the end of the run. */
const printed = (...events: Partial<EffectMarker>[]): string[] => {
  const output = new OutputLines();
  return [...events.flatMap((e) => output.take(event(e))), ...output.rest()];
};

test("a line comes out when its end comes, in the order of the feed, and each Effect, program and function has its own", () => {
  const output = new OutputLines();
  const take = (over: Partial<EffectMarker>) => output.take(event(over));
  assert.deepEqual(take({ text: "ok 1 - gre" }), []);
  assert.deepEqual(take({ text: "x", effect: "e2", slot: "lint" }), []);
  assert.deepEqual(take({ text: "a\n", slot: "verify", effect: "e3", program: 1 }), ["verify[1] │ a"]);
  assert.deepEqual(take({ text: "b", slot: "verify", effect: "e3", program: 2 }), []);
  assert.deepEqual(take({ text: "says\n", slot: "verify", effect: "e3", by: "function" }), ["verify │ says"]);
  assert.deepEqual(take({ text: "ets\n\nok 2\nok" }), ["tests │ ok 1 - greets", "tests │", "tests │ ok 2"]);
  assert.deepEqual(take({ stage: "settled", text: undefined }), ["tests │ ok"], "the Effect settled: no end comes");
  assert.deepEqual(take({ stage: "aborted", effect: "e3" }), ["verify[2] │ b"]);
  assert.deepEqual(output.rest(), ["lint │ x"], "the run ended");
  assert.deepEqual(output.rest(), []);
});

test("an Effect with no output prints nothing, and holds nothing (a command with `tail: 0`)", () => {
  assert.deepEqual(printed({ stage: "started", text: "npm publish" }, { stage: "settled" }), []);
});

test("the pieces of a text make the same lines wherever it is cut", () => {
  const text = "one\r\ntwo\n\nthree \u001b[31mred\u001b[0m\u{1F600}\r\n\r\nend";
  const whole = printed({ text });
  assert.deepEqual(
    whole,
    ["one", "two", "", "three red\u{1F600}", "", "end"].map((l) => `tests │ ${l}`.trimEnd()),
  );
  for (let at = 1; at < text.length; at++) {
    assert.deepEqual(printed({ text: text.slice(0, at) }, { text: text.slice(at) }), whole, `cut at ${at}`);
  }
  assert.deepEqual(printed(...[...text].map((c) => ({ text: c }))), whole);
});

test("a program that writes its progress over one line gives a line for each state, and no blank ones", () => {
  assert.deepEqual(printed({ text: "\r\u001b[K10%\r\u001b[K" }, { text: "20%\r\u001b[K100%\n" }), [
    "tests │ 10%",
    "tests │ 20%",
    "tests │ 100%",
  ]);
});

test("nothing of the feed can move the cursor, change the terminal or hide a text", () => {
  const evil =
    "\u001b[2J\u001b[1A\u001b]0;title\u0007\u001b]8;;https://evil.test\u0007a\u001b]8;;\u0007\b\b\v\f\u009b2K" +
    "\u202eb\u2066\u200b\u00ad\ud800c\td\u001b[";
  const lines = printed(
    { text: `${evil}\n` },
    { text: `${evil}\n`, slot: "s\u001b[2J\n\u202e", child: "p/\u001b]0;x\u0007\r\nI-1" },
  );
  assert.equal(lines.length, 2);
  for (const line of lines) {
    assert.doesNotMatch(line, /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u);
    assert.ok(line.includes("c  d"), line);
  }
  // A name is as `jr2 status` shows it.
  assert.ok(lines[1]!.startsWith("s\ufffd[2J\ufffd\ufffd in p/\ufffd]0;x\ufffd\ufffd\ufffdI-1 │ "));
});

test("a text that starts a title many times and ends none costs no more than another text", () => {
  for (const opener of ["\u001b]", "\u001b];", "\u001b]8;;a"]) {
    const text = `${opener.repeat(16_000 / opener.length)}\n`;
    const from = performance.now();
    for (let n = 0; n < 100; n++) assert.equal(printed({ text }).length, 1);
    const ms = performance.now() - from;
    assert.ok(ms < 1000, `${JSON.stringify(opener)}: ${ms} ms`);
  }
  assert.deepEqual(printed({ text: "a\u001b]0;title\u0007b\u001b]c\u001b\u001b]]d\n" }), ["tests │ abc]d"]);
});

test("a function that runs again ends the lines of the run before: its programs have the same numbers", () => {
  assert.deepEqual(
    printed(
      { text: "Downloading 45%", program: 1 },
      { stage: "started", text: "verify.ts: run 2 of at most 3" },
      { text: "$ pnpm install\n", program: 1 },
    ),
    ["tests[1] │ Downloading 45%", "tests[1] │ $ pnpm install"],
  );
});

test("a sentence of jr2 has no `│`, and does not join the line of a program", () => {
  assert.deepEqual(
    printed(
      { text: "progress 50%" },
      { by: "jr2", text: "timeout: its Effector is asked to stop it\n" },
      { text: "\n" },
    ),
    ["tests: timeout: its Effector is asked to stop it", "tests │ progress 50%"],
  );
});

test("a long line is cut at 4096 characters and says so, also one whose end never comes", () => {
  const long = "x".repeat(5000);
  const cut = `tests │ ${"x".repeat(4095)}…`;
  assert.deepEqual(printed({ text: `${long}\nnext\n` }), [cut, "tests │ next"]);
  assert.deepEqual(printed({ text: `${"x".repeat(4096)}\n` }), [`tests │ ${"x".repeat(4096)}`]);

  // It is printed when the bound is passed, and the rest of it is not held.
  const output = new OutputLines();
  const first = output.take(event({ text: "x".repeat(20_000) }));
  assert.deepEqual(first, [cut]);
  for (let n = 0; n < 50; n++) assert.deepEqual(output.take(event({ text: long })), []);
  assert.deepEqual(output.take(event({ text: "tail\nnext\n" })), ["tests │ next"]);
  // Half of a character is not printed.
  const faces = printed({ text: `x${"\u{1F600}".repeat(3000)}\n` })[0]!;
  assert.match(faces, /^tests │ x\u{1F600}+…$/u);
});

test("at most 256 lines with no end are held: above it the oldest is printed as it is", () => {
  const output = new OutputLines();
  const take = (n: number) => output.take(event({ effect: `e${n}`, text: `line ${n}` }));
  for (let n = 0; n < 256; n++) assert.deepEqual(take(n), []);
  assert.deepEqual(take(256), ["tests │ line 0"]);
  assert.equal(output.rest().length, 256);
});

test("text that is lost has one line that says how much, where it is lost, and no program can write that line", () => {
  assert.deepEqual(printed({ text: "ok 1\nok" }, { text: " 999\nok 1000\n", dropped: 1048576 }, { dropped: 7 }), [
    "tests │ ok 1",
    "tests │ ok",
    "tests: at least 1048576 bytes of output are lost here: the program wrote faster than jr2 reads",
    "tests │  999",
    "tests │ ok 1000",
    "tests: at least 7 bytes of output are lost here: the program wrote faster than jr2 reads",
  ]);
});

test("an Effect of a child Machine names it, as `jr2 status` does, but not the body of the run's own Workspace", () => {
  const name = (over: Partial<EffectMarker>) => printed({ text: "x\n", ...over })[0]!.split(" │ ")[0];
  assert.equal(name({ child: "body" }), "tests");
  assert.equal(name({ child: "ISSUE-1/body" }), "tests in ISSUE-1/body");
  assert.equal(name({ child: "body/pool/ISSUE-2", program: 3 }), "tests[3] in body/pool/ISSUE-2");
  // The item that tells two workers apart can be at each place of a path.
  const path = (item: string) => name({ child: `issues/${item}/${"deep/".repeat(20)}${item}/body` });
  assert.equal(path("ISSUE-1"), `tests in issues/ISSUE-1/${"deep/".repeat(20)}ISSUE-1/body`);
  assert.equal(name({ child: "x".repeat(400) }), `tests in ${"x".repeat(300)}…`);
  // The path has the id of an item, which is outside data: it cannot name another writer.
  assert.equal(name({ child: "x │ evil/body" }), "tests in x | evil/body");
});

// --- the verbs ---------------------------------------------------------------------------------------------------

const frame = (name: string, data: object): string => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
const status = (state: string, value: string, more: object = {}): string =>
  frame("status", { runId: RUN, workflow: "w", status: state, value, ...more });

/** `jr2` with this feed behind it. */
async function jr2(frames: string | string[], ...args: string[]) {
  const feeds = [frames].flat();
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    env: { JR2_URL: "http://test" },
    cwd: "/",
    fetch: async (_url, init) =>
      init?.method === "POST"
        ? Response.json({ runId: RUN })
        : new Response(feeds.shift(), { headers: { "content-type": "text/event-stream" } }),
  };
  const code = await main(args, io);
  return { code, out: out.join(""), err: err.join("") };
}

const FEED =
  status("active", "verifying") +
  frame("effect", event({ stage: "started", text: "node --test" })) +
  frame("effect", event({ text: "ok 1 - greets\nok 2" })) +
  frame("emit", { type: "progress" }) +
  frame("effect", event({ text: " - parses" })) +
  status("done", "released");

test("the lines of the output are between the lines of the status, and a line with no end comes before the last status", async () => {
  const lines = [
    '  → active "verifying"',
    "  tests │ ok 1 - greets",
    '  emit {"type":"progress"}',
    "  tests │ ok 2 - parses",
    '  → done "released"',
  ];
  const watched = await jr2(FEED, "watch", RUN, "--output");
  assert.equal(watched.code, 0);
  assert.equal(watched.out, [`run ${RUN} (w) — attached`, ...lines, ""].join("\n"));
  const ran = await jr2(FEED, "run", "w", "--output");
  assert.equal(ran.code, 0);
  assert.ok(ran.err.endsWith(watched.out), ran.err);
  assert.equal((JSON.parse(ran.out) as { status: string }).status, "done", "stdout has the result alone");
});

test("with --json the output is activity on stderr, and stdout has each status alone", async () => {
  const { code, out, err } = await jr2(FEED, "watch", RUN, "--output", "--json");
  assert.equal(code, 0);
  assert.deepEqual(
    out
      .trim()
      .split("\n")
      .map((l) => (JSON.parse(l) as { status: string }).status),
    ["active", "done"],
  );
  assert.ok(err.endsWith('tests │ ok 1 - greets\nemit {"type":"progress"}\ntests │ ok 2 - parses\n'), err);
});

test("without the flag both verbs print no output, and the flag does not change an exit code", async () => {
  for (const [end, runs] of [
    ["done", 0],
    ["failed", 1],
  ] as const) {
    const feed = FEED.replace('"status":"done"', `"status":"${end}"`);
    for (const flags of [[], ["--output"]]) {
      const watched = await jr2(feed, "watch", RUN, ...flags);
      const ran = await jr2(feed, "run", "w", ...flags);
      assert.deepEqual([watched.code, ran.code], [0, runs]);
      for (const text of [watched.out, ran.err]) assert.equal(text.includes("│"), flags.length > 0, text);
    }
  }
});

test("a feed with an Effect that has no output is followed to its end (a command with `tail: 0`)", async () => {
  const feed =
    status("active", "publishing") +
    frame("effect", event({ stage: "started", text: "npm publish" })) +
    frame("effect", event({ stage: "settled", output: { outcome: "exited", ok: true } as never })) +
    status("done", "published");
  const { code, out } = await jr2(feed, "watch", RUN, "--output");
  assert.equal(code, 0);
  assert.equal(out, `run ${RUN} (w) — attached\n  → active "publishing"\n  → done "published"\n`);
});

test("a run that is parked: what is held is printed before the line that says so", async () => {
  const feed = status("active", "verifying") + frame("effect", event({ text: "ok 1" })) + frame("gone", {});
  const { out, err } = await jr2(feed, "watch", RUN, "--output");
  assert.ok(out.endsWith("  tests │ ok 1\n"), out);
  assert.match(err, /is parked/);
  assert.match((await jr2(feed, "run", "w", "--output")).err, / {2}tests │ ok 1\nrun .* is parked/);
});

test("a feed that is attached again says that output can be lost, and no line goes over the gap", async () => {
  const first = status("active", "verifying") + frame("effect", event({ text: "ok 1 - gre" }));
  const second = status("active", "verifying") + frame("effect", event({ text: "ses\n" })) + status("done", "released");
  const lines = [
    '  → active "verifying"',
    "  tests │ ok 1 - gre",
    "  output can be lost here: jr2 attached to the feed again",
    '  → active "verifying"',
    "  tests │ ses",
    '  → done "released"',
    "",
  ].join("\n");
  const watched = await jr2([first, second], "watch", RUN, "--output");
  assert.equal(watched.out, `run ${RUN} (w) — attached\n${lines}`);
  const ran = await jr2([first, second], "run", "w", "--output");
  assert.ok(ran.err.endsWith(lines), ran.err);
  assert.ok(!(await jr2([first, second], "watch", RUN)).out.includes("lost"), "only with the flag");
});

test("the number of a real program is that of its call of `$`: a file call before it has a number too", async (t) => {
  const { host, start } = (await sandboxRig(t, sandboxMachine("writes"))).boot();
  const app = createApp(host);
  const runId = await start("scripts");
  let out = "";
  let closed = false;
  const io: Io = {
    stdout: (s) => void (out += s),
    stderr: () => {},
    env: { JR2_URL: "http://test" },
    cwd: "/",
    fetch: async (url, init) => {
      const res = await app.request(url, init);
      if (!url.endsWith("/events") || closed) return res;
      // The server closes the first feed after its first frame, as it closes a reader that is behind.
      closed = true;
      const reader = res.body!.getReader();
      const { value } = await reader.read();
      await reader.cancel();
      return new Response(value, res);
    },
  };
  const code = main(["watch", runId, "--output"], io);
  await waitFor(() => host.status(runId)?.value === "done", 30_000);
  await host.cancel(runId);
  assert.equal(await code, 0);
  const lines = out.split("\n").map((l) => l.trim());
  assert.ok(lines.includes("output can be lost here: jr2 attached to the feed again"), out);
  assert.ok(lines.includes("writes[2] in 0.outer.running │ says"), out);
  assert.ok(!out.includes("writes[1]"), out);
});

test("the feed of a real Script with real programs: each line is printed while the program runs, with its slot, its number and its Machine", async (t) => {
  const rig = await sandboxRig(t, sandboxMachine("marks"));
  const { host, start } = rig.boot();
  const app = createApp(host);
  const runId = await start("scripts");
  let out = "";
  const io: Io = {
    stdout: (s) => void (out += s),
    stderr: () => {},
    env: { JR2_URL: "http://test" },
    cwd: "/",
    fetch: (url, init) => Promise.resolve(app.request(url, init)),
  };
  const code = main(["watch", runId, "--output"], io);
  const has = (line: string) => out.split("\n").some((l) => l.startsWith(line));
  // The second program waits for the file, so what is here now came while the Script runs.
  await waitFor(() => has("  marks[2] in 0.outer.running │ $ "), 30_000);
  assert.ok(has("  marks[1] in 0.outer.running │ end of one"), out);
  assert.ok(!out.includes("end of two"), out);
  writeFileSync(join(rig.work, "go-on"), "");
  await waitFor(() => host.status(runId)?.value === "done", 30_000);
  await host.cancel(runId);
  assert.equal(await code, 0);
  const lines = out.split("\n").filter((l) => l.includes("│"));
  assert.deepEqual(
    lines.map((l) => l.replace(/│ \$ .*/, "│ $ …")),
    [
      // What the function itself wrote has no number.
      "  marks in 0.outer.running │ the top of the file",
      ...["one", "two", "three"].flatMap((name, n) => [
        `  marks[${n + 1}] in 0.outer.running │ $ …`,
        `  marks[${n + 1}] in 0.outer.running │ end of ${name}`,
      ]),
    ],
  );
});

test("a real command with `tail: 0` gives no line and holds nothing up, and the one after it gives its lines (ADR-0067)", async (t) => {
  // The feed has only what comes after `jr2 watch` attaches, so each program writes when the file is there.
  const code = (mark: string) =>
    `const fs = require("node:fs"); setInterval(() => { if (!fs.existsSync("go-on")) return; ` +
    `console.log("${mark} out"); process.stderr.write("${mark} err"); process.exit(0); }, 20);`;
  const machine = jr2Setup({
    actors: {
      ws: fakeWorkspace(handles({})),
      quiet: command([process.execPath, "-e", code("quiet")], { tail: 0 }),
      loud: command([process.execPath, "-e", code("loud")]),
    },
  }).createMachine({
    id: "m",
    invoke: { src: "ws" },
    initial: "quiet",
    states: {
      quiet: { invoke: { src: "quiet", onDone: "loud" } },
      loud: { invoke: { src: "loud", onDone: "done" } },
      done: { type: "final" },
    },
  } as never) as unknown as AnyStateMachine;
  const rig = await sandboxRig(t, machine);
  const { host, start } = rig.boot();
  const app = createApp(host);
  const runId = await start("scripts");
  let out = "";
  const io: Io = {
    stdout: (s) => void (out += s),
    stderr: () => {},
    env: { JR2_URL: "http://test" },
    cwd: "/",
    fetch: (url, init) => Promise.resolve(app.request(url, init)),
  };
  const ended = main(["watch", runId, "--output"], io);
  await waitFor(() => out.includes('→ active "quiet"'), 30_000);
  writeFileSync(join(rig.work, "go-on"), "");
  assert.equal(await ended, 0);
  const lines = out.split("\n").slice(1, -1);
  const wrote = lines.filter((l) => !l.startsWith("  → "));
  assert.deepEqual(wrote.sort(), ["  loud │ loud err", "  loud │ loud out"], out);
  const at = (line: string) => lines.indexOf(line);
  assert.ok(at('  → active "quiet"') < at('  → active "loud"') && at('  → active "loud"') < at(wrote[0]!), out);
  assert.equal(lines.at(-1), '  → done "done"');
});

test("two workers of a Pool with one slot: each line names its worker, and a dispatch is a line as soon as its run started", async (t) => {
  const done = defineEvent({ name: "done", input: z.object({}) });
  const worker = jr2Setup({
    actors: { release: dispatch("callee", { input: z.object({}), wait: true }) },
  }).createMachine({
    id: "worker",
    initial: "releasing",
    states: { releasing: { invoke: { src: "release", input: {}, onDone: "end" } }, end: { type: "final" } },
  });
  // The Source gives its items when `jr2 watch` is attached: the feed has only what comes after that.
  let attached!: () => void;
  const isAttached = new Promise<void>((resolve) => (attached = resolve));
  const items = ["ISSUE-1", "ISSUE-2"];
  const machine = pool(worker, {
    id: "issues",
    source: source<string>({
      next: fromPromise(async ({ input }: { input: PoolNextInput }) => {
        await isAttached;
        return items.find((i) => !input.active.includes(i)) ?? null;
      }),
    }),
    itemId: (item: string) => item,
    cap: 2,
    itemInput: () => ({}),
  }) as unknown as AnyStateMachine;
  const callee = jr2Setup({ events: [done] }).createMachine({
    id: "callee",
    initial: "waiting",
    states: { waiting: { invoke: { src: "gate", id: "ctl" }, on: { done: "end" } }, end: { type: "final" } },
  }) as unknown as AnyStateMachine;
  const { host, start } = (await functionRig(t, machine, () => "wait")).boot();
  host.register({ name: "callee", machine: callee, provide: () => ({}) } as never);
  const app = createApp(host);
  const runId = await start();
  let out = "";
  const io: Io = {
    stdout: (s) => {
      out += s;
      attached();
    },
    stderr: () => {},
    env: { JR2_URL: "http://test" },
    cwd: "/",
    fetch: (url, init) => Promise.resolve(app.request(url, init)),
  };
  const code = main(["watch", runId, "--output"], io);
  const named = () => out.split("\n").filter((l) => l.startsWith("  release in "));
  // The runs still wait at their Gate, so no Effect settled.
  await waitFor(() => named().length === 2, 10_000).catch(() => assert.fail(out));
  for (const [n, item] of items.entries()) {
    assert.match(named().sort()[n]!, new RegExp(`^  release in ${item}: .*callee.*: run [0-9a-f-]{36}$`));
  }
  await host.cancel(runId);
  assert.equal(await code, 0);
});
