// @kind: an Agent whose guest harness is Claude Code, in a real Sandbox (ADR-0086). The REAL `claude`
// 2.1.346 runs in the Sandbox (`kind-instance/images/claude-code`), the stock Harness drives it from
// the Custodian over the guest agent's stream, and `proxy` serves its model at `model.jr2.internal`
// with a token of the Turn. The model is the scripted Anthropic Messages model on the host
// (`lib/fake-anthropic.ts`), the only fake (ADR-0038). Each step reads what it asserts from outside the
// pod: the scripted model's record, the Harness's history view, the pod's log, a file in the Sandbox,
// and what `proxy` answers Workspace code.

import { Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import {
  CLAUDE_RESTARTED,
  guestRefusals,
  NO_CLAUDE,
  toolResultOf,
  toolUseId,
  type GuestRefusal,
} from "../lib/anthropic-script.ts";
import { GUEST_BASE_URL, KILL_PROBE, TOKEN_PROBE } from "../lib/guest-probes.ts";
import type { AnthropicCall, FakeAnthropic } from "../lib/fake-anthropic.ts";
import {
  continuedIid,
  harnessGet,
  historyPath,
  kubectl,
  sandboxExec,
  waitForAttached,
  waitSettled,
  workspaceHarness,
} from "./kind.steps.ts";
import { E2EWorld } from "./world.ts";

/** The model of the tier's Claude Code Agent (`claudeCoder`, `kind-instance/workflows/_agents.ts`),
 * and the model that its `extraModels` (`"cheaper"`) gives the `haiku` alias: the Turn admits both. */
const MAIN_MODEL = "claude-sonnet-5-5";
const ADMITTED = [MAIN_MODEL, "claude-haiku-5-5"];
/** A model of pi's catalog provider `anthropic` that the Turn does not admit. */
const NOT_ADMITTED = "claude-opus-5-5";
/** A server tool that reaches the web (ADR-0059): `proxy` refuses its type by its prefix. */
const WEB_SEARCH = "web_search_20250305";

/** What one scenario's steps know of the guest harness's Turn. */
type GuestState = {
  /** The request of the Turn that a step saw held last. */
  held?: AnthropicCall;
  /** A request that a step answered last, with a pick. */
  picked?: AnthropicCall;
  /** A request that a step answered last, with a call of Claude Code's own tool. */
  ran?: AnthropicCall;
  /** The requests up to this one are not the live `claude`'s: a kill ended the process that sent them,
   * and `proxy` still reads their answers, so they stay held at the scripted model. */
  floor: number;
  /** What the token probe of Workspace code got, by its name. */
  probe?: Record<string, { status?: number; body?: string; error?: string }>;
  /** The Harness's whole log, and when it ended, of a run whose end takes the Custodian's pod. */
  ending?: Promise<{ log: string; endedAt: number }>;
};

/** A program for the Harness's container: the copies of a Claude Code session in its conversations'
 * records (`<root>/<agent>/<instance id>/engine/claude-code/<id>.jsonl`, claude-session.ts), as a JSON
 * list of paths. The root is `JR2_CONVERSATIONS_DIR`, else `/run/jr2/conversations` (children.ts). */
const SESSION_COPIES = `
const fs = require("fs");
const path = require("path");
const root = process.env.JR2_CONVERSATIONS_DIR || "/run/jr2/conversations";
const found = [];
const walk = (dir) => {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (/\\/engine\\/claude-code\\/[0-9a-f-]{36}\\.jsonl$/.test(p)) found.push(p);
  }
};
walk(root);
console.log(JSON.stringify(found));
`;

const states = new WeakMap<E2EWorld, GuestState>();
const stateOf = (world: E2EWorld): GuestState => {
  let state = states.get(world);
  if (!state) states.set(world, (state = { floor: 0 }));
  return state;
};

function anthropicOf(world: E2EWorld): FakeAnthropic {
  assert.ok(world.anthropic, "the scenario's scripted Anthropic model is running (World.setupKind)");
  return world.anthropic;
}

/** The Harness's log in the Workspace's Custodian: where the printed conversation goes (ADR-0023). */
async function harnessLog(world: E2EWorld): Promise<string> {
  return kubectl(world, ["logs", `pod/${(await workspaceHarness(world)).pod}`, "-c", "harness"]);
}

// --- the Turn ------------------------------------------------------------------------------------

/** The model is still writing its answer: the Turn's request is held at the scripted model. The first
 * Turn of a guest harness in a Sandbox checks `claude --version` first. */
Then(
  "the scripted Anthropic model holds a request of the Agent's Turn that offers {string}",
  async function (this: E2EWorld, tool: string): Promise<void> {
    const state = stateOf(this);
    state.held = await anthropicOf(this).holding(tool, { after: state.floor });
  },
);

/** The scripted model answers the held request with a call of a Menu tool: Claude Code calls it on
 * the SDK MCP server `jr2` in the Harness, and the pick reaches the Machine. */
When(
  "the Claude Code Agent calls {string} with summary {string}",
  async function (this: E2EWorld, tool: string, summary: string): Promise<void> {
    await waitForAttached(this);
    const state = stateOf(this);
    state.picked = await anthropicOf(this).release(tool, { summary }, { after: state.floor });
  },
);

/** The scripted model answers with a call of Claude Code's own `Bash`, which runs in the Sandbox, in
 * the Turn's Worktree (`claude`'s cwd). No Menu tool is picked, so the Machine does not move. */
When(
  "the Claude Code Agent runs {string} with its Bash tool",
  async function (this: E2EWorld, command: string): Promise<void> {
    await waitForAttached(this);
    const state = stateOf(this);
    state.ran = await anthropicOf(this).release(
      "Bash",
      { command, description: "Run a command" },
      { after: state.floor },
    );
  },
);

/** The scripted model answers with a call of `Bash` that makes a PDF of `megabytes` MB in the Worktree:
 * a small head, one stream of bytes that do not compress, and a trailer. `claude` reads a PDF of at
 * most 20 MB whole, and gives it to the model as one base64 document. */
When(
  "the Claude Code Agent makes a PDF of {int} MB at {string} with its Bash tool",
  async function (this: E2EWorld, megabytes: number, path: string): Promise<void> {
    await waitForAttached(this);
    const state = stateOf(this);
    const bytes = megabytes * 1_000_000;
    const head =
      "%%PDF-1.4\\n1 0 obj\\n<< /Type /Catalog /Pages 2 0 R >>\\nendobj\\n" +
      "2 0 obj\\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\\nendobj\\n" +
      "3 0 obj\\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\\nendobj\\n" +
      `4 0 obj\\n<< /Length ${bytes} >>\\nstream\\n`;
    const tail = "\\nendstream\\nendobj\\ntrailer\\n<< /Size 5 /Root 1 0 R >>\\n%%%%EOF\\n";
    const command = `{ printf '${head}'; head -c ${bytes} /dev/urandom; printf '${tail}'; } > ${path} && echo made-the-pdf`;
    state.ran = await anthropicOf(this).release("Bash", { command, description: "Make a PDF" }, { after: state.floor });
  },
);

/** The scripted model answers the held request with a call of Claude Code's own `Read`. `claude`
 * prints the result as one line of its stdout that holds the file two times (ADR-0086). */
When(
  "the Claude Code Agent reads {string} with its Read tool",
  async function (this: E2EWorld, path: string): Promise<void> {
    const state = stateOf(this);
    assert.ok(state.held, "a step found a held request of the Turn");
    state.ran = await anthropicOf(this).release("Read", { file_path: path }, { after: state.held.seq - 1 });
  },
);

/** The held request of the Turn is at least this large: it carries the file as a document. */
Then("that request of the Agent's Turn has more than {int} MB", function (this: E2EWorld, megabytes: number): void {
  const state = stateOf(this);
  assert.ok(state.held, "a step found a held request of the Turn");
  assert.ok(
    state.held.raw.length > megabytes * 1_000_000,
    `request ${state.held.seq} has ${state.held.raw.length} characters`,
  );
});

/** The next request of the Turn carries the result of the call of `Bash`: the `tool_result` block of
 * that call's id holds the text. Each request of the Turn holds the Worktree's path in jr2's Turn
 * part, so only the result block tells that the command ran there. */
Then(
  "the next request of the Agent's Turn holds the result {string}",
  async function (this: E2EWorld, text: string): Promise<void> {
    const state = stateOf(this);
    assert.ok(state.ran, "a step answered a request with a call of Bash");
    const held = await anthropicOf(this).holding("finish", { after: state.ran.seq });
    const id = toolUseId(state.ran.seq);
    const result = toolResultOf(held.raw, id);
    assert.ok(result !== undefined, `request ${held.seq} holds the result of the call ${id}`);
    assert.ok(
      result.includes(text),
      `the result of the call ${id} holds ${JSON.stringify(text)}: ${JSON.stringify(result)}`,
    );
    state.held = held;
  },
);

Then(
  "the file {string} in the Sandbox holds {string}",
  async function (this: E2EWorld, path: string, text: string): Promise<void> {
    assert.equal((await sandboxExec(this, ["cat", path])).trim(), text, `the file ${path} in the Sandbox`);
  },
);

/** The Settlement's usage is `proxy`'s count of the Turn (ADR-0086, ADR-0059): the sum of the usage of
 * each answer that the model gave on the Turn's token, priced from pi's catalog. The workflow has one
 * Turn, so each answer of the scripted model after the converge is the Turn's. */
Then(
  "the Settlement of the Agent's Turn has the tokens of each answer of the scripted Anthropic model",
  async function (this: E2EWorld): Promise<void> {
    const iid = continuedIid(this.runId!, "body", "coder");
    const { status, body } = await harnessGet(this, await workspaceHarness(this), historyPath("coder", iid));
    assert.equal(status, 200, `the Harness serves the conversation history: HTTP ${status} ${body}`);
    type Tokens = Record<"input" | "output" | "cacheRead" | "cacheWrite" | "cost", number>;
    const settlements = (
      JSON.parse(body) as {
        settlements?: Array<{ outcome: string; usage?: Tokens & { byModel?: Record<string, Tokens> } }>;
      }
    ).settlements;
    assert.equal(settlements?.length, 1, `one Settlement: ${JSON.stringify(settlements)}`);
    const usage = settlements[0]!.usage;
    assert.ok(usage, `the Settlement carries the Turn's usage: ${JSON.stringify(settlements[0])}`);
    const anthropic = anthropicOf(this);
    const answered = anthropic.answered();
    assert.ok(
      anthropic.calls.some((c) => c.kind === "turn" && c.usage),
      "the scripted model answered a request of the Turn",
    );
    assert.deepEqual(
      { input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite },
      answered,
      `the Settlement's tokens are the sum of each answer (${JSON.stringify(anthropic.calls.map((c) => ({ seq: c.seq, kind: c.kind, model: c.model, usage: c.usage })))})`,
    );
    assert.ok((usage.cost ?? 0) > 0, `pi's catalog priced the Turn: ${JSON.stringify(usage)}`);
    // `byModel` (ADR-0087): one entry for each model that answered, keyed by its specifier, as
    // `<provider>/<model id>` of the models that the Turn admits; the Turn's own model is one key.
    // The top fields are the sum of the entries.
    const byModel = usage.byModel ?? {};
    assert.ok(byModel[`anthropic/${MAIN_MODEL}`], `byModel has the Turn's model: ${JSON.stringify(usage)}`);
    for (const key of Object.keys(byModel)) {
      assert.match(
        key,
        /^anthropic\/claude-/,
        `each key is a specifier of an admitted model: ${JSON.stringify(usage)}`,
      );
    }
    const entries = Object.values(byModel);
    for (const field of ["input", "output", "cacheRead", "cacheWrite"] as const) {
      assert.equal(
        entries.reduce((n, e) => n + e[field], 0),
        usage[field],
        `the ${field} of byModel sums to the Settlement's: ${JSON.stringify(usage)}`,
      );
    }
    const cost = entries.reduce((n, e) => n + e.cost, 0);
    assert.ok(
      Math.abs(cost - usage.cost) < 1e-12,
      `the cost of byModel sums to the Settlement's: ${JSON.stringify(usage)}`,
    );
  },
);

/** The printed conversation names the program, its version, the model and the effort (ADR-0023,
 * ADR-0086): the version is what `claude --version` said in the Sandbox. */
Then(
  "the Harness printed the Turn as one of claude-code {string} on {string}",
  async function (this: E2EWorld, version: string, model: string): Promise<void> {
    const log = await harnessLog(this);
    const line = `[guest harness] claude-code ${version}, model ${model}, effort low: the lines of this Turn come from a program in the Sandbox (ADR-0086)`;
    assert.ok(log.includes(line), `the Harness's log has "${line}":\n${log.slice(-4000)}`);
  },
);

// --- the token -----------------------------------------------------------------------------------

/** Workspace code takes the Turn's token from the env of `claude` and calls the model with it
 * (`TOKEN_PROBE`): what `proxy` answered each call. */
async function tokenProbe(world: E2EWorld, mode: "live" | "after"): Promise<GuestState["probe"]> {
  const out = await sandboxExec(world, [
    "node",
    "-e",
    TOKEN_PROBE,
    GUEST_BASE_URL,
    mode,
    MAIN_MODEL,
    NOT_ADMITTED,
    WEB_SEARCH,
  ]);
  const probe = JSON.parse(out.trim()) as GuestState["probe"] & { error?: string };
  assert.equal(probe.error, undefined, `the probe found the token: ${out}`);
  return probe;
}

function assertRefused(got: { status?: number; body?: string; error?: string } | undefined, want: GuestRefusal) {
  assert.ok(got && got.status !== undefined, `proxy answered: ${JSON.stringify(got)}`);
  assert.deepEqual({ status: got.status, body: JSON.parse(got.body ?? "null") }, want);
}

When(
  "Workspace code reads the Turn's token from the environment of claude, and calls the model with it",
  async function (this: E2EWorld): Promise<void> {
    stateOf(this).probe = await tokenProbe(this, "live");
  },
);

Then("the token is live for a model of the Turn", function (this: E2EWorld): void {
  const admitted = stateOf(this).probe?.admitted;
  assert.equal(admitted?.status, 200, `a call that the Turn admits passes: ${JSON.stringify(admitted)}`);
  assert.ok(anthropicOf(this).counts() >= 1, "the scripted model answered the count of tokens");
});

Then(
  "the Custodian refused the token for a model the Turn did not admit, for another path and for a server tool",
  function (this: E2EWorld): void {
    const probe = stateOf(this).probe;
    assertRefused(probe?.model, guestRefusals.model(NOT_ADMITTED, ADMITTED));
    assertRefused(probe?.path, guestRefusals.path());
    assertRefused(probe?.serverTool, guestRefusals.webSearch(WEB_SEARCH));
  },
);

When("Workspace code calls the model with the token of the Turn that ended", async function (this: E2EWorld) {
  stateOf(this).probe = await tokenProbe(this, "after");
});

Then("the Custodian refused the token as not live", function (this: E2EWorld): void {
  assertRefused(stateOf(this).probe?.after, guestRefusals.notLive());
});

Then("the scripted Anthropic model received no request that the Custodian refused", function (this: E2EWorld) {
  const anthropic = anthropicOf(this);
  assert.deepEqual(anthropic.unauthorized, [], "each request that reached the model carried the key");
  const refused = anthropic.calls.filter((c) => c.model === NOT_ADMITTED || c.tools.includes("web_search"));
  assert.deepEqual(refused, [], "no refused request reached the model");
  assert.ok(
    anthropic.calls.every((c) => c.kind === "preflight" || ADMITTED.includes(c.model)),
    "each request of the Turn named a model that the Turn admits",
  );
});

// --- the resume ----------------------------------------------------------------------------------

/**
 * The `claude` of the Turn ends while its request is held: Workspace code kills it (`KILL_PROBE`), as
 * the kernel can (ADR-0061). `proxy` reads the answer of the request that the process left to its
 * end, so that request stays held at the scripted model: the steps after this one answer only the
 * requests of the resumed `claude`.
 */
When("claude is killed in the Sandbox while its request is held", async function (this: E2EWorld): Promise<void> {
  const state = stateOf(this);
  assert.ok(state.held, "a step saw the Turn's request held");
  const killed = JSON.parse((await sandboxExec(this, ["node", "-e", KILL_PROBE, GUEST_BASE_URL])).trim()) as number[];
  assert.equal(killed.length, 1, `one claude process of the Turn was killed: ${JSON.stringify(killed)}`);
  state.floor = state.held.seq;
});

Then(
  "the scripted Anthropic model holds a request of the resumed claude, with the text that the machine restarted",
  async function (this: E2EWorld): Promise<void> {
    const state = stateOf(this);
    state.held = await anthropicOf(this).holding("finish", { after: state.floor, saying: CLAUDE_RESTARTED });
  },
);

Then("the Harness logged that claude ended in the middle of the Turn", async function (this: E2EWorld) {
  const log = await harnessLog(this);
  assert.ok(
    log.includes("jr2.harness action=claude-ended agent=coder "),
    `the Harness's log names the end of claude:\n${log.slice(-4000)}`,
  );
});

// --- the end of the run --------------------------------------------------------------------------

/** The pick, with the Harness's log followed from before it: the pick ends the run, so the Custodian's
 * pod goes, and its log with it. `kubectl logs -f` ends when the container does. */
When(
  "the Claude Code Agent calls {string} with summary {string} while the Harness's log is followed",
  async function (this: E2EWorld, tool: string, summary: string): Promise<void> {
    await waitForAttached(this);
    const state = stateOf(this);
    const { pod } = await workspaceHarness(this);
    state.ending = kubectl(this, ["logs", "-f", `pod/${pod}`, "-c", "harness", "--timestamps"]).then((log) => ({
      log,
      endedAt: Date.now(),
    }));
    state.ending.catch(() => {});
    await sleep(1_000); // The follow is attached before the pick.
    state.picked = await anthropicOf(this).release(tool, { summary }, { after: state.floor });
  },
);

Then("the run is done", async function (this: E2EWorld): Promise<void> {
  const settled = await waitSettled(this);
  assert.equal(settled.status, "done", `the run ended ${settled.status}: ${JSON.stringify(settled)}`);
});

Then(
  "the Harness stopped within {int} s of its drain, and lost no process",
  { timeout: 60_000 },
  async function (this: E2EWorld, seconds: number): Promise<void> {
    const { ending } = stateOf(this);
    assert.ok(ending, "a step followed the Harness's log");
    const { log, endedAt } = await ending;
    const drain = /^(\S+) jr2\.harness action=drain /m.exec(log);
    assert.ok(drain, `the Harness drained:\n${log.slice(-4000)}`);
    const took = (endedAt - Date.parse(drain[1]!)) / 1000;
    assert.ok(!log.includes("action=spawn-lost"), `the Harness lost no process:\n${log.slice(-4000)}`);
    assert.ok(took < seconds, `the Harness stopped ${took} s after its drain:\n${log.slice(-4000)}`);
  },
);

// --- no claude -----------------------------------------------------------------------------------

Then(
  "the run failed, and its fault says that the Sandbox Image has no claude",
  async function (this: E2EWorld): Promise<void> {
    const settled = await waitSettled(this);
    assert.equal(settled.status, "failed", `the run ended ${settled.status}: ${JSON.stringify(settled)}`);
    assert.equal(settled.output?.reason, "the coder's Turn could not go on");
    const fault = (settled.output?.detail as { fault?: string } | undefined)?.fault ?? "";
    assert.ok(fault.includes(NO_CLAUDE), `the fault names the program and the range: ${JSON.stringify(fault)}`);
  },
);

/** After the converge, the scripted model got no request at all: no Turn's, and none beside one. */
Then("the scripted Anthropic model got no request after the converge", function (this: E2EWorld): void {
  const calls = anthropicOf(this).sinceConverge();
  assert.deepEqual(
    calls.map((c) => ({ seq: c.seq, kind: c.kind, model: c.model })),
    [],
    "no token was made and no model was asked",
  );
});

// --- the session ---------------------------------------------------------------------------------

/**
 * The end of a Turn copies the session's file into the Custodian (ADR-0086), after `claude` exited:
 * the Settlement comes before it. The copy is the engine part's `<session id>.jsonl` in the
 * conversation's record, in the Harness's container. It is written to a `.tmp` file and then renamed,
 * so when the file is there, the copy is whole. The workflow has one conversation of a guest harness.
 */
Then("the Harness copied the session of Claude Code into the Custodian", async function (this: E2EWorld) {
  const { pod } = await workspaceHarness(this);
  let last = "";
  for (const deadline = Date.now() + 60_000; Date.now() < deadline; await sleep(1000)) {
    last = await kubectl(this, ["exec", `pod/${pod}`, "-c", "harness", "--", "node", "-e", SESSION_COPIES]);
    if (JSON.parse(last.trim()).length === 1) return;
  }
  assert.fail(`the Custodian holds one copy of the session: ${last}`);
});

/** The loss of the session's file in the Sandbox. On this Sandbox Image (no USER, ADR-0037's fallback
 * seat), the file is under HOME, an emptyDir volume of the pod: a restart of the container keeps it,
 * and a new pod of the Sandbox loses it. The step deletes the file, as a new pod would lose it. */
When("the session file of Claude Code is deleted in the Sandbox", async function (this: E2EWorld): Promise<void> {
  const out = await sandboxExec(this, ["sh", "-c", 'find "$HOME/.claude/projects" -name "*.jsonl" -print -delete']);
  assert.ok(out.trim().split("\n").filter(Boolean).length >= 1, `a session file was deleted: ${JSON.stringify(out)}`);
});

/** The next Turn resumes the session from the Custodian's copy: its request holds the first Turn's
 * prompt, and the first Turn's pick by the id that the scripted model gave it. */
Then(
  "the scripted Anthropic model holds a request that offers {string} and holds the first Turn's messages",
  async function (this: E2EWorld, tool: string): Promise<void> {
    const state = stateOf(this);
    assert.ok(state.picked, "a step answered the first Turn with a pick");
    const held = await anthropicOf(this).holding(tool, { after: state.picked.seq });
    for (const text of ["implement the thing", toolUseId(state.picked.seq)]) {
      assert.ok(held.raw.includes(text), `the request of the second Turn holds ${JSON.stringify(text)}`);
    }
    state.held = held;
    const log = await harnessLog(this);
    assert.ok(
      !log.includes("jr2.harness action=session-gone "),
      `the Harness did not start a new session:\n${log.slice(-4000)}`,
    );
    assert.ok(
      log.includes("jr2.harness action=session-put-back "),
      `the Harness put its copy of the session back:\n${log.slice(-4000)}`,
    );
  },
);
