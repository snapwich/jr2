// A Query as the read of a look and of a Source, a Chart that borrows a Script and a Query, and the output of a program on
// the run's feed (ADR-0011, ADR-0017, ADR-0067, ADR-0070, ADR-0090): the steps of the `looked`, `listed` and `borrowed`
// workflows of the kind instance, and of the modes `prints` and `silent` of `effected`.

import { Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { watchPrinted } from "./run.steps.ts";
import { httpOutput, kubectl, leakOf, runningCommandPod, toolResultWith, waitSettled } from "./kind.steps.ts";
import type { E2EWorld } from "./world.ts";

const exec = promisify(execFile);

async function until<T>(what: string, ms: number, look: () => Promise<T | undefined> | T | undefined): Promise<T> {
  for (const deadline = Date.now() + ms; ; await sleep(250)) {
    const got = await look();
    if (got !== undefined) return got;
    if (Date.now() >= deadline) throw new Error(`${what} did not come in ${ms / 1000} s`);
  }
}

// ---- a look ----------------------------------------------------------------------------------------------------------

type Look = {
  last?: { at: string; cause: string; outcome: string; reason?: string };
  failed: number;
  waits?: { message: string; since: string };
};

/** Wait until `jr2 gates` shows this read as the last one of the look of the run's Gate. */
async function lastRead(world: E2EWorld, cause: string, outcome: string, failed: number): Promise<Look> {
  let look: Look | undefined;
  return until(`the read "${cause}" that ${outcome}, ${failed} failed in a row`, 120_000, async () => {
    const r = await world.runCli(["gates", "--workflow", "looked"]);
    assert.equal(r.code, 0, r.stderr);
    look = world.resultJson<Array<{ runId: string; look?: Look }>>().find((g) => g.runId === world.runId)?.look;
    const { last } = look ?? {};
    return last?.cause === cause && last.outcome === outcome && look?.failed === failed ? look : undefined;
  }).catch((err: unknown) => assert.fail(`${String(err)}; the look is ${JSON.stringify(look)}`));
}

Then(
  "jr2 gates shows a read of the look, {string}, that passed",
  { timeout: 180_000 },
  async function (this: E2EWorld, cause: string): Promise<void> {
    assert.equal((await lastRead(this, cause, "passed", 0)).last?.reason, undefined);
  },
);

Then(
  "jr2 gates shows a read of the look, {string}, that failed with {string}, failure {int} in a row",
  { timeout: 180_000 },
  async function (this: E2EWorld, cause: string, why: string, failed: number): Promise<void> {
    const { last } = await lastRead(this, cause, "failed", failed);
    assert.ok(last?.reason?.includes(why), `the reason of the failed read says "${why}": ${last?.reason}`);
  },
);

When("the word of the run becomes {string}", async function (this: E2EWorld, word: string): Promise<void> {
  await exec("kubectl", [
    ...["--namespace", "jr2-e2e-seed", "exec", "deploy/echo", "--"],
    ...["wget", "-qO-", `http://127.0.0.1:8080/say/${this.marker}/${word}`],
  ]);
});

/** Each Function object of the run is gone. */
const noFunctionLeft = (world: E2EWorld): Promise<true> =>
  until("the end of each Function object of the run", 60_000, async () => {
    const left = await kubectl(world, ["get", "functions.jr2.dev", "-l", `jr2.dev/run=${world.runId}`, "-o", "name"]);
    return left.trim() === "" ? true : undefined;
  });

Then(
  "{int} reads wrote a line to the run's feed, each from a query pod of its own, and no pod of them is left",
  { timeout: 120_000 },
  async function (this: E2EWorld, count: number): Promise<void> {
    const pods: string[] = printed(this, "function").match(/(?<=^read \w+ in )\S+$/gm) ?? [];
    assert.equal(new Set(pods).size, count, `${JSON.stringify(pods)} in:\n${this.feed}`);
    for (const pod of pods) assert.match(pod, /^jr2-function-/);
    await noFunctionLeft(this);
    const left = (await kubectl(this, ["get", "pods", "-o", "name"])).split("\n");
    assert.deepEqual(
      left.filter((name) => pods.includes(name.replace("pod/", ""))),
      [],
    );
  },
);

// ---- a Source ----------------------------------------------------------------------------------------------------------

Then(
  "the run failed unread, after the items {string} and {string}, with a reason that says {string}",
  { timeout: 240_000 },
  async function (this: E2EWorld, a: string, b: string, why: string): Promise<void> {
    const { status, output } = (await waitSettled(this, 180_000)) as {
      status: string;
      output?: { reason?: string; detail?: { status?: string; items?: object; failures?: object } };
    };
    assert.equal(status, "failed", JSON.stringify(output));
    const { reason = "", detail } = output ?? {};
    assert.match(reason, /^the last read of the Source failed: /);
    assert.ok(reason.includes(why), reason);
    assert.equal(detail?.status, "unread");
    assert.deepEqual([Object.keys(detail.items ?? {}).sort(), detail.failures], [[a, b], {}]);
  },
);

// ---- a Chart -----------------------------------------------------------------------------------------------------------

When(
  "the model picks {string} with the {string} Chart",
  { timeout: 300_000 },
  async function (this: E2EWorld, pick: string, chart: string): Promise<void> {
    assert.ok(this.provider, "the scenario's scripted model is running (World.setupKind)");
    await this.provider.release(pick, { chart: await this.chartText(chart) }, { ms: 240_000 });
  },
);

Then("the model reads that {string} is not lent", async function (this: E2EWorld, name: string): Promise<void> {
  const answer = await toolResultWith(this, `is not a lent actor`, 120_000);
  assert.ok(
    answer.includes(`"${name}\\" is not a lent actor`) || answer.includes(`"${name}" is not a lent actor`),
    answer,
  );
});

Then("no function of the run started", async function (this: E2EWorld): Promise<void> {
  const run = (await this.readRun(this.runId!)) as { functions?: unknown[] } | undefined;
  assert.deepEqual(run?.functions ?? [], []);
});

Then(
  "the Chart's Script ran in the Sandbox and its Query in a query pod, each with the input that the Chart gave",
  { timeout: 420_000 },
  async function (this: E2EWorld): Promise<void> {
    const result = await httpOutput(this);
    const { outcome, output } = result as { outcome?: string; output?: Record<string, Record<string, unknown>> };
    assert.equal(outcome, "done", JSON.stringify(result));
    const [measured, listed] = [output?.measured?.value, output?.listed?.value] as Array<Record<string, unknown>>;
    assert.equal(measured?.characters, `the Chart gave ${this.marker}`.length, JSON.stringify(output));
    assert.match(String(measured.pod), /^jr2-function-/);
    assert.notEqual(measured.sandbox, measured.pod, "the programs of the Script ran in the Sandbox");
    assert.deepEqual(listed?.items, ["1a", "1b", "2a", "2b"], "the Query read as many pages as the Chart said");
    assert.match(String(listed.pod), /^jr2-function-/);
  },
);

// ---- the output of a program on the run's feed ---------------------------------------------------------------------------

type EffectEvent = {
  kind: "effect";
  slot: string;
  stage: string;
  text?: string;
  by?: string;
  output?: Record<string, unknown>;
};

/** The Effect lines of the run's feed. The first line that is kept can be cut (`World.recordFeed`), so it is left out. */
const effectEvents = (world: E2EWorld): EffectEvent[] =>
  world.feed.split("\n").flatMap((line) => {
    if (!line.startsWith('data: {"kind":"effect"')) return [];
    try {
      return [JSON.parse(line.slice("data: ".length)) as EffectEvent];
    } catch {
      return [];
    }
  });

/** What the feed has of the output of programs, or of the lines that functions wrote. */
const printed = (world: E2EWorld, by?: "function"): string =>
  effectEvents(world)
    .filter((e) => e.stage === "output" && e.by === by)
    .map((e) => e.text ?? "")
    .join("");

const hasLine = (world: E2EWorld, line: string): boolean => printed(world).split("\n").includes(line);

const printing = new WeakMap<E2EWorld, string>();

Then(
  "the run's feed has the line {string} of the program, which runs, and not yet the line {string}",
  { timeout: 300_000 },
  async function (this: E2EWorld, first: string, later: string): Promise<void> {
    const pod = await runningCommandPod(this);
    printing.set(this, pod);
    await until(`the line "${first}" on the feed`, 60_000, () => (hasLine(this, first) ? true : undefined)).catch(
      (err: unknown) => assert.fail(`${String(err)}:\n${printed(this)}`),
    );
    assert.ok(!hasLine(this, later), printed(this));
    const phase = await kubectl(this, ["get", "pod", pod, "-o", "jsonpath={.status.phase}"]);
    assert.equal(phase, "Running", "the Command pod is live, so its program runs");
  },
);

When("the command that prints is let go", async function (this: E2EWorld): Promise<void> {
  const pod = printing.get(this);
  assert.ok(pod, "a step before found the Command pod");
  await kubectl(this, ["exec", `pod/${pod}`, "-c", "command", "--", "touch", "/work/jr2-e2e-go"]);
});

Then(
  "the run's feed gets the line {string} of the program",
  { timeout: 60_000 },
  async function (this: E2EWorld, line: string): Promise<void> {
    await until(`the line "${line}" on the feed`, 30_000, () => (hasLine(this, line) ? true : undefined)).catch(
      (err: unknown) => assert.fail(`${String(err)}:\n${printed(this)}`),
    );
  },
);

Then(
  "the run's feed names the secret {string} {int} times",
  async function (this: E2EWorld, name: string, times: number): Promise<void> {
    const mark = `[secret:${name}]`;
    const count = (): number => printed(this).split(mark).length - 1;
    await until(`${mark} ${times} times on the feed`, 20_000, () => (count() >= times ? true : undefined)).catch(
      (err: unknown) => assert.fail(`${String(err)}:\n${printed(this)}`),
    );
    assert.equal(count(), times, printed(this));
  },
);

/** Nothing of the echo token is in this text, which a program wrote. */
function hasNoToken(world: E2EWorld, text: string): void {
  const token = world.echoToken;
  assert.ok(token, "setupKind made this scenario's secrets");
  assert.equal(leakOf(text, token), undefined);
  // The command wrote the first 12 characters alone. Six in a row of the token's own part are no chance.
  for (const form of [token.slice("echo-".length), Buffer.from(token).toString("base64").slice(8, -4)]) {
    for (let at = 0; at + 6 <= form.length; at++) {
      const part = form.slice(at, at + 6);
      assert.ok(!text.includes(part), `"${part}" of the token is in what the program wrote:\n${text}`);
    }
  }
}

Then("no part of the echo token is on the run's feed", async function (this: E2EWorld): Promise<void> {
  await waitSettled(this);
  await until("the end of the feed", 30_000, () => (this.feed.includes("<the feed ended>") ? true : undefined));
  hasNoToken(this, printed(this));
  assert.equal(leakOf(this.feed, this.echoToken!), undefined);
});

/** The echo token as the command with `tail: 0` writes it: each letter and digit is the next one. */
const changedToken = (world: E2EWorld): string => {
  assert.ok(world.echoToken, "setupKind made this scenario's secrets");
  const next = (from: string) => (c: string) => from[(from.indexOf(c) + 1) % from.length]!;
  return world.echoToken.replace(/[a-z]/g, next("abcdefghijklmnopqrstuvwxyz")).replace(/[0-9]/g, next("0123456789"));
};

Then(
  "the command with no tail wrote its secret in a changed form in its Command pod, and it still runs",
  { timeout: 300_000 },
  async function (this: E2EWorld): Promise<void> {
    const pod = await runningCommandPod(this);
    printing.set(this, pod);
    await until("the file of the command", 60_000, () =>
      kubectl(this, ["exec", `pod/${pod}`, "-c", "command", "--", "test", "-e", "/work/jr2-e2e-wrote"]).then(
        () => true,
        () => undefined,
      ),
    );
  },
);

Then(
  "the run's feed has the start and the end of the command with no tail, and nothing that it wrote",
  { timeout: 420_000 },
  async function (this: E2EWorld): Promise<void> {
    const output = await httpOutput(this);
    assert.deepEqual(
      [output.outcome, output.ok, output.code, output.stdout, output.stderr],
      ["exited", false, 3, "", ""],
      JSON.stringify(output),
    );
    await until("the end of the feed", 30_000, () => (this.feed.includes("<the feed ended>") ? true : undefined));
    const own = effectEvents(this).filter((e) => e.slot === "silent");
    assert.deepEqual(
      own.map((e) => e.stage),
      ["started", "settled"],
      JSON.stringify(own),
    );
    assert.deepEqual(own.at(-1)!.output, output);
  },
);

Then("the changed form of the echo token is in no answer of the run", async function (this: E2EWorld): Promise<void> {
  const run = JSON.stringify(await this.readRun(this.runId!));
  for (const [place, text] of Object.entries({ feed: this.feed, run })) {
    assert.ok(!text.includes(changedToken(this)), `the ${place} holds the token in the form that the command wrote`);
  }
});

Then(
  "the watch printed the line {string} of the slot {string}, and no part of the echo token",
  function (this: E2EWorld, line: string, slot: string): void {
    const lines = watchPrinted(this, slot);
    assert.ok(lines.includes(`  ${slot} │ ${line}`), `of the slot "${slot}":\n${lines.join("\n")}`);
    hasNoToken(this, lines.join("\n"));
  },
);

Then("the watch printed no line of the slot {string}", function (this: E2EWorld, slot: string): void {
  assert.deepEqual(watchPrinted(this, slot), []);
});
