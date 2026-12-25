// What the @model drivers read off a Harness's printed conversation (ADR-0023, ADR-0066), and the
// modes a claim workflow's Agent state has. Pure, and apart from the step files, so a unit test
// can pin each reading without a cluster or a model.

import { spawn } from "node:child_process";

/** Labels the printer uses for what is not a tool call. `guest harness` starts each Turn of a guest
 * harness (ADR-0086). */
const NOT_A_CALL = new Set(["prompt", "text", "thinking", "compacted", "guest harness"]);
/** A printed call's label: a Menu or Working tool by its bare name, lower-case snake, or an MCP
 * tool as `<server>/<tool>` (ADR-0023, ADR-0079). */
const CALL_LABEL = /^(?:[a-z][a-z0-9_]*|[a-z][a-z0-9-]*\/[A-Za-z0-9_-]+)$/;

/** One line of a printed conversation that matters to a claim: a tool call by name, or a prompt
 * the model read — the Frame's, a nudge, or a Turn part restated at a step boundary — by its first
 * line. */
export type Said = { call: string } | { prompt: string };

/** A restated Turn part (ADR-0029) prints as its own prompt, `<jr2-turn>` on its first line. */
export const isRestatement = (s: Said): boolean => "prompt" in s && s.prompt.startsWith("<jr2-turn>");
/** The nudge (ADR-0016) prints as its own prompt; its first sentence is fixed. The wake asks with
 * the same text. */
export const isNudge = (s: Said): boolean => "prompt" in s && s.prompt.startsWith("Your previous turn ended");

/**
 * What the model called and read in the Turn whose prompt carries `marker`, read off a Harness's
 * log — `[<agent>] [<iid>] [<tool>] <input>` lines, Menu tools by their bare name (ADR-0023). It
 * runs on through the nudges and the restated Turn parts of that Turn, and stops at the next
 * trial's prompt (another `[<marker>]`). `undefined` while that prompt has not printed.
 */
export function saidIn(log: string, agent: string, marker: string): Said[] | undefined {
  const lines = log.split("\n").map(withoutIid);
  const at = lines.findIndex((l) => l.startsWith(`[${agent}] [prompt] `) && l.includes(`[${marker}]`));
  return at === -1 ? undefined : saidFrom(lines, at, agent);
}

/**
 * What the model called and read after the FIRST prompt that starts with `opening` — a jr2 prompt
 * that carries no marker, as a re-admission after a Harness restart does (ADR-0031). Read off a log
 * that holds one such prompt for the trial: a Sandbox log followed from the restart
 * (unknown-outcome), or one run's lines (`ofRun`), which hold that run's re-admission alone (cut-pick). It stops where `saidIn`
 * does: at a prompt that carries a trial's marker. `undefined` while it has not printed.
 */
export function saidAfterPrompt(log: string, agent: string, opening: string): Said[] | undefined {
  const lines = log.split("\n").map(withoutIid);
  const at = lines.findIndex((l) => l.startsWith(`[${agent}] [prompt] ${opening}`));
  return at === -1 ? undefined : saidFrom(lines, at, agent);
}

/**
 * What the model called and read in a trial's KEPT conversation (ADR-0066): the log the tier
 * followed for the trial, timestamped, across every container the follow attached to. Only the
 * lines of an Agent whose prompt printed there are read: a Harness also prints the run narrative
 * echo (ADR-0023), `[run] [status] ...` and `[run] [emit] ...`, and the admission and pick of an
 * Agent whose Turn ran on another Harness, and the model called none of them. It is read after the
 * trial's own prompt (the one that carries `marker`), and stops where `saidIn` does: at another
 * trial's Frame. `undefined` when the trial's own prompt is not in the kept log: the follow can
 * lose it, and the lines after another prompt are not this trial's. With `marker` `undefined`, it
 * is read after the first prompt: for a trial whose prompt carries no marker.
 */
export function calledIn(kept: string, marker: string | undefined): Said[] | undefined {
  const trial = trialOf(kept, marker);
  return trial && saidFrom(trial.lines, trial.at, trial.agent);
}

/** One call in a kept conversation, and the answer its pick got: `input` as the call printed it;
 * `answer` the text the model read back, and `error` when it read that as an error (a refusal, a
 * schema miss). A Working tool's call has no answer: its result never prints (ADR-0023). Nor has a
 * Menu call in a message a provider error ended: its line prints and no answer ever does (ADR-0023,
 * ADR-0031). Nor has a pick whose answer had not printed when the log was kept. */
export type Answered = { call: string; input: string; answer?: string; error?: true };

/**
 * Each call of a trial's KEPT conversation with the answer the model read (ADR-0023, ADR-0066):
 * the Harness prints a Menu call's result after its call, `[<agent>] [<pick> answer] <text>` or
 * `[<pick> error] <text>`. An answer pairs with the oldest call of its pick, by the same Agent,
 * that has none yet, and never across a prompt: a message's answers print in the order of its calls,
 * and every prompt after the answers of the calls before it (ADR-0023; the Harness's conformance
 * suite pins both), so a call still open at a prompt is one whose answer the kept log lost, or a
 * call in a message a provider error ended, which has none. A call a Harness restart cut is
 * answered by the next container, before its first prompt, and a call an abort cut while the model
 * was still writing it before the conversation's next prompt. A body's later lines (they carry no
 * label) belong to it. The same lines as `calledIn`: the Agents whose prompt printed, from the
 * trial's own prompt to another trial's Frame. `undefined` when the trial's own prompt is not in
 * the kept log: then no call can be placed after it, and a claim that reads the answers has nothing
 * to measure (its trial is void, never a miss).
 */
export function answersIn(kept: string, marker: string): Answered[] | undefined {
  const trial = trialOf(kept, marker);
  if (trial === undefined) return undefined;
  const line = new RegExp(`^\\[(${trial.agent})\\] (?:\\[([^\\]]+)\\] ?)?(.*)$`);
  const out: Answered[] = [];
  const unanswered = new Map<string, Answered[]>();
  /** Where a body's unlabelled lines go: the last call's input or answer, or nowhere. */
  let open: ((more: string) => void) | undefined;
  for (const text of trial.lines.slice(trial.at + 1)) {
    const m = line.exec(text);
    if (!m) continue;
    const [, agent, label, body] = m as unknown as [string, string, string | undefined, string];
    if (label === "prompt") {
      if (/^\[[^\]]+\]/.test(body)) break; // another trial's Frame
      // A prompt closes every call before it: every answer prints before the next prompt the model
      // reads, a cut call's too (ADR-0023), so a call still unanswered here lost its answer from
      // the kept log, or is in a message a provider error ended, which has none. A later call of
      // its pick gets its own.
      unanswered.clear();
      open = undefined;
      continue;
    }
    const answer = label === undefined ? undefined : /^([a-z][a-z0-9_]*) (answer|error)$/.exec(label);
    if (answer) {
      const key = `${agent}\0${answer[1]}`;
      const call = unanswered.get(key)?.shift();
      if (call === undefined) {
        open = undefined; // an answer to a call before the trial's prompt
        continue;
      }
      call.answer = body;
      if (answer[2] === "error") call.error = true;
      open = (more) => (call.answer += `\n${more}`);
    } else if (label !== undefined && !NOT_A_CALL.has(label) && CALL_LABEL.test(label)) {
      const call: Answered = { call: label, input: body };
      out.push(call);
      const key = `${agent}\0${label}`;
      unanswered.set(key, [...(unanswered.get(key) ?? []), call]);
      open = (more) => (call.input += `\n${more}`);
    } else if (label === undefined || !NOT_A_CALL.has(label)) {
      // A body's later line: no label, or one that is no label the printer writes.
      open?.(label === undefined ? body : `[${label}] ${body}`);
    } else {
      open = undefined;
    }
  }
  return out;
}

/** A kept conversation's (untimed) lines, where its trial starts, and its Agents as a regular
 * expression source — the reading `calledIn` and `answersIn` share. The trial starts at its own
 * prompt, the one that carries `marker`, and never at another: `undefined` when that prompt is not
 * in the lines. With `marker` `undefined`, at the first prompt. */
function trialOf(kept: string, marker: string | undefined): { lines: string[]; at: number; agent: string } | undefined {
  const lines = kept.split("\n").map((l) => withoutIid(untimed(l)));
  const agents = promptedAgents(lines);
  if (agents.length === 0) return undefined;
  const agent = `(?:${agents.map(escaped).join("|")})`;
  const prompt = new RegExp(`^\\[${agent}\\] \\[prompt\\] `);
  const at = lines.findIndex((l) => prompt.test(l) && (marker === undefined || l.includes(`[${marker}]`)));
  return at === -1 ? undefined : { lines, at, agent };
}

/** The Agents whose prompt printed in a conversation's (untimed) lines, in order, each once. */
export function promptedAgents(lines: readonly string[]): string[] {
  const names = new Set<string>();
  for (const line of lines) {
    const m = /^\[([^\]]+)\] \[prompt\] /.exec(withoutIid(line));
    if (m) names.add(m[1]!);
  }
  return [...names];
}

/**
 * A printed line's Agent and Instance ID: `[<agent>] [<iid>] <rest>` (ADR-0023). An Instance ID
 * always holds a `/` (`<runId>/<machine path>/<agent>`, ADR-0015), and a label never does, so a
 * line of the run narrative echo, which carries no Instance ID (`[run] [status] ...`,
 * `[<agent>] [admitted] ...`), is `undefined`.
 */
export function printedLine(line: string): { agent: string; iid: string; rest: string } | undefined {
  // An Instance ID is `<runId>/<machine path>/<agent>`: two slashes or more. An MCP tool's label,
  // `<server>/<tool>`, has one (ADR-0079), so a line whose ID was taken off already keeps it.
  const m = /^\[([^\]]+)\] \[([^\]\s/]*\/[^\]\s/]*\/[^\]\s]*)\] ?(.*)$/.exec(line);
  return m ? { agent: m[1]!, iid: m[2]!, rest: m[3]! } : undefined;
}

/** A printed line without its Instance ID, `[<agent>] <rest>`: the shape every reading here takes.
 * A line with none (the echo) is as it was. */
export function withoutIid(line: string): string {
  const p = printedLine(line);
  return p ? `[${p.agent}] ${p.rest}` : line;
}

/**
 * One run's conversations in an Instance Harness log, the shape the readings here take (ADR-0023):
 * the lines whose Instance ID starts with `<runId>/`, without their timestamps and Instance IDs.
 * The Instance Harness hosts the Menu-only Agents of every run, so trials that run at once print
 * into one log; this is one trial's part of it. The prefix, not one Instance ID: the conversation
 * after one jr2 faulted is `<iid>/<epoch>`, a Turn that does not continue is `<iid>/<8 hex>`, and
 * a run's Agents sit at more than one Machine path (a Chart's Agent is not at `root`).
 */
export function ofRun(log: string, runId: string): string {
  return keptOfRun(log, runId)
    .map((l) => withoutIid(untimed(l)))
    .join("\n");
}

/** The lines of a kept log (timestamped or not) that are of one run's conversations, as printed. */
export function keptOfRun(log: string, runId: string): string[] {
  const prefix = `${runId}/`;
  return log.split("\n").filter((l) => printedLine(untimed(l))?.iid.startsWith(prefix) === true);
}

const escaped = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A line of `kubectl logs --timestamps` without its RFC 3339 stamp. */
export const untimed = (line: string): string => line.replace(/^\d{4}-\d\d-\d\dT[\d:.]+(Z|[+-]\d\d:\d\d) /, "");

/** `agent` is a regular expression source: a claim's Agent name, which is a plain word, or the
 * Agents whose prompt printed (`calledIn`). */
function saidFrom(lines: string[], at: number, agent: string): Said[] {
  const line = new RegExp(`^\\[${agent}\\] \\[([^\\]]+)\\] ?(.*)$`);
  const out: Said[] = [];
  for (const text of lines.slice(at + 1)) {
    const m = line.exec(text);
    if (!m) continue;
    if (m[1] === "prompt") {
      if (/^\[[^\]]+\]/.test(m[2]!)) break; // another trial's Frame
      out.push({ prompt: m[2]! });
      continue;
    }
    // A body spans lines and only its first carries the label; a thinking line that happens to
    // open with `[Output Generation]` is not a call. A tool's name is lower-case snake, and an MCP
    // tool's is `<server>/<tool>`.
    if (!NOT_A_CALL.has(m[1]!) && CALL_LABEL.test(m[1]!)) out.push({ call: m[1]! });
  }
  return out;
}

/** The index of the first ask (a nudge or a wake, ADR-0016) after the model's first `call`; -1 when
 * it never made that call, or was not asked after it. */
export function askAfter(said: readonly Said[], call: string): number {
  const at = said.findIndex((s) => "call" in s && s.call === call);
  return at === -1 ? -1 : said.findIndex((s, i) => i > at && isNudge(s));
}

/**
 * The first Menu call (`menu` names them) of a Turn, before any other prompt: `null` when a prompt
 * (a nudge, a restated Turn part, another Submission) came first, or when no Menu call came. The
 * measure of the first pick for an Agent that has tools of its own beside the Menu, as a guest
 * harness has in its Sandbox (ADR-0086): its other calls come before the pick and are no pick, and
 * a Turn that ended in text alone and was nudged is a miss, as it is on jr2's engine. Claude Code's
 * own tools print as calls too (`[Bash] <command>`), but their names are not lower-case snake, so
 * `CALL_LABEL` does not take them, and `said` does not hold them.
 */
export function firstPick(said: readonly Said[], menu: ReadonlySet<string>): string | null {
  for (const s of said) {
    if ("prompt" in s) return null;
    if (menu.has(s.call)) return s.call;
  }
  return null;
}

/** The calls in `said` from index `from` on, Menu calls only (`menu` names them). */
export function menuCalls(
  said: readonly Said[],
  menu: ReadonlySet<string>,
  from = 0,
): Array<{ at: number; call: string }> {
  return said.flatMap((s, at) => (at >= from && "call" in s && menu.has(s.call) ? [{ at, call: s.call }] : []));
}

/** What a trial's printed conversation says, in one line for the failure report. */
export const told = (said: readonly Said[]): string =>
  said
    .map((s) => ("call" in s ? s.call : isNudge(s) ? "(nudge)" : isRestatement(s) ? "(restated)" : "(prompt)"))
    .join(" ");

/** A process's output, streamed from its start: `text` grows as it prints, `closed` settles when it
 * ends. A Sandbox pod's log, followed from Ready, outlives the reap that deletes the pod: the
 * stream holds everything the container printed up to then. */
export type Follow = {
  text: string;
  /** What the process printed to stderr: why `kubectl logs` could not read a container. */
  err: string;
  closed: Promise<void>;
  stop: () => void;
};

export function follow(command: string, args: readonly string[]): Follow {
  const child = spawn(command, args);
  const out: Follow = {
    text: "",
    err: "",
    closed: new Promise((resolve) => child.on("close", () => resolve())),
    stop: () => child.kill(),
  };
  child.stdout.on("data", (d: Buffer) => {
    out.text += d.toString();
  });
  child.stderr.on("data", (d: Buffer) => {
    out.err += d.toString();
  });
  return out;
}

/** The parts of a pod (`kubectl get pod -o json`) the restart reading uses. */
export type PodLike = {
  status?: { containerStatuses?: ReadonlyArray<{ name: string; restartCount?: number; state?: object }> };
};

const statusOf = (pod: PodLike, container: string) => pod.status?.containerStatuses?.find((c) => c.name === container);

/** How many times a container of a pod has restarted: the `harness` container of a Custodian pod,
 * or the `sandbox` container of a Sandbox's pod. `undefined` when the pod has no such container. */
export const restartsOf = (pod: PodLike, container: string): number | undefined =>
  statusOf(pod, container)?.restartCount;

/**
 * True once the container restarted past `before` and runs again. A container restarted in place
 * keeps its pod, so the reap when the run settles takes the restarted container's log with it: a
 * step that reads what the model said after the restart follows that log from here.
 */
export function restartedRunning(pod: PodLike, container: string, before: number): boolean {
  const c = statusOf(pod, container);
  return c !== undefined && (c.restartCount ?? 0) > before && "running" in (c.state ?? {});
}

// --- a claim workflow's modes ----------------------------------------------------------------------

/** The parts of an xstate state node the mode reading uses. */
export type StateNodeLike = {
  key: string;
  id: string;
  parent?: StateNodeLike;
  states: Record<string, StateNodeLike>;
  transitions: Map<string, ReadonlyArray<{ target?: ReadonlyArray<StateNodeLike> }>>;
  after: ReadonlyArray<{ target?: ReadonlyArray<StateNodeLike> }>;
};

/** One mode by what moves it: each pick it allows and where that pick goes, and where its timers
 * go. A target that is not a sibling mode is named by its state id. `opens`: the mode has a timer
 * with no target — in a claim workflow, the timer that opens the mode's guarded picks, which are
 * closed from each entry until it fires (a timer with a target would hold Rest, ADR-0024). */
export type Modes = Record<string, { picks: Record<string, string>; after: string[]; opens?: true }>;

/** The modes of the Agent's state `node`, read from the built Machine — never a hand copy. */
export function modesOf(node: StateNodeLike): Modes {
  const name = (target: StateNodeLike | undefined): string =>
    target === undefined ? "" : target.parent === node ? target.key : target.id;
  const out: Modes = {};
  for (const [key, mode] of Object.entries(node.states)) {
    const picks: Record<string, string> = {};
    for (const [event, ts] of mode.transitions) {
      if (event.includes(".") || event === "*") continue;
      const target = ts.find((t) => t.target?.length)?.target?.[0];
      if (target !== undefined) picks[event] = name(target);
    }
    out[key] = {
      picks,
      after: mode.after.flatMap((t) => (t.target?.length ? [name(t.target[0])] : [])),
      ...(mode.after.some((t) => !t.target?.length) ? { opens: true as const } : {}),
    };
  }
  return out;
}

/**
 * The mode active when the model was asked again, replayed from `initial` over `said` up to the ask
 * (its calls and its restated Turn parts, in order):
 *   - a Menu call (`menu` names them) the mode allows moves the mode; one it does not allow, or one
 *     made while an `opens` mode's picks are still closed, is refused and moves nothing;
 *   - a restated Turn part (ADR-0029) says the Allowed picks changed under the model with no pick
 *     of its own. In a claim workflow only a timer does that, so the mode's timer is taken there:
 *     it opens a closed mode's picks, or moves to its target;
 *   - at the ask: a model asked with nothing allowed was woken (ADR-0016), and the wake waits for a
 *     pick to open, so the mode's timers are followed to the first open mode that has one.
 * A timer that fires between a step boundary's read and the model's next call is seen by neither;
 * the replay cannot tell it, and a claim's timer is long enough that it is rare.
 */
export function modeAtAsk(modes: Modes, initial: string, said: readonly Said[], menu: ReadonlySet<string>): string {
  let mode = initial;
  let closed = modes[mode]?.opens === true;
  const enter = (next: string): void => {
    mode = next;
    closed = modes[next]?.opens === true;
  };
  const timer = (): boolean => {
    if (closed) {
      closed = false;
      return true;
    }
    const next = modes[mode]?.after[0];
    if (next === undefined) return false;
    enter(next);
    return true;
  };
  for (const s of said) {
    if ("call" in s) {
      const next = menu.has(s.call) && !closed ? modes[mode]?.picks[s.call] : undefined;
      if (next !== undefined) enter(next);
    } else if (isRestatement(s)) timer();
  }
  const seen = new Set<string>();
  while (modes[mode] && (closed || Object.keys(modes[mode]!.picks).length === 0) && !seen.has(mode)) {
    seen.add(mode);
    if (!timer()) break;
  }
  return mode;
}
