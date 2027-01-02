// The titles that a model writes (ADR-0031): for a run that got none at its start, when the config
// names a model (`titles`). The question goes to the Instance Harness after the start, and the run
// does not wait for it: a title that does not come costs the run nothing, and the run shows its id.
//
// Not kept on disk: an Orchestrator that stops forgets the questions that it holds.

import type { TitleRequest } from "@jr2/agent-protocol/wire";
import { errorOf, orchestratorLine } from "../lib/log.ts";
import { titleOf, wellFormed } from "../lib/run-title.ts";
import { TitleFailed } from "../turns/harness-client.ts";

/** The most questions at one time: a Pool can start many runs at once, and the model is small. */
export const TITLES_AT_ONCE = 4;
/** The most runs that wait for a question. The title of a run above it is not asked. */
export const TITLES_WAITING = 500;
/** How long until each next try, while the Instance Harness is not there: a rollout of its pod takes
 * less than the sum. */
const TITLE_WAITS_MS = [1_000, 5_000, 15_000, 30_000, 60_000, 60_000, 120_000];

/** The most characters of one text of the input that the model reads, and of the whole input. */
const TEXT_MAX = 1_500;
const INPUT_MAX = 6_000;

/** The run's input as the model reads it: JSON text, with each long text cut, so that one of them
 * does not push out the others. */
export function titleInput(input: Record<string, unknown>): string {
  const cut = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);
  const json = JSON.stringify(input, (_key, v: unknown) => (typeof v === "string" ? cut(v, TEXT_MAX) : v)) ?? "{}";
  return wellFormed(cut(json, INPUT_MAX));
}

/** One question: the run, and what the model reads of it. */
export type TitleAsk = { runId: string } & Omit<TitleRequest, "model">;

export class RunTitles {
  /** The model of `titles` in the config that applies now. Undefined: no title is asked. */
  model: string | undefined;
  readonly #write: (ask: TitleRequest, signal: AbortSignal) => Promise<string>;
  readonly #give: (runId: string, title: string) => void;
  readonly #waits: readonly number[];
  readonly #waiting: TitleAsk[] = [];
  readonly #stop = new AbortController();
  #running = 0;

  constructor(opts: {
    /** Asks the model (`createTitleAsk`). */
    write: (ask: TitleRequest, signal: AbortSignal) => Promise<string>;
    /** Takes each title that came. */
    give: (runId: string, title: string) => void;
    /** Injectable for a test. */
    waitsMs?: readonly number[];
  }) {
    this.#write = opts.write;
    this.#give = opts.give;
    this.#waits = opts.waitsMs ?? TITLE_WAITS_MS;
  }

  /** Ask for the title of a run. Answers at once. */
  ask(ask: TitleAsk): void {
    if (this.model === undefined || this.#stop.signal.aborted) return;
    if (this.#waiting.length >= TITLES_WAITING) return this.#failed(ask.runId, "too many runs wait for a title");
    this.#waiting.push(ask);
    this.#next();
  }

  close(): void {
    this.#stop.abort();
    this.#waiting.length = 0;
  }

  #next(): void {
    while (this.#running < TITLES_AT_ONCE) {
      const ask = this.#waiting.shift();
      if (ask === undefined) return;
      this.#running++;
      void this.#one(ask).finally(() => {
        this.#running--;
        this.#next();
      });
    }
  }

  async #one({ runId, ...ask }: TitleAsk): Promise<void> {
    const { signal } = this.#stop;
    for (let tries = 0; ; tries++) {
      const model = this.model;
      if (model === undefined || signal.aborted) return;
      try {
        const title = titleOf(await this.#write({ model, ...ask }, signal));
        if (signal.aborted) return;
        if (title === undefined) return this.#failed(runId, "the model wrote no title");
        return this.#give(runId, title);
      } catch (err) {
        if (signal.aborted) return;
        const wait = this.#waits[tries];
        if (!(err instanceof TitleFailed && err.again) || wait === undefined) return this.#failed(runId, err);
        await pause(wait, signal);
      }
    }
  }

  #failed(runId: string, error: unknown): void {
    console.error(
      orchestratorLine(
        "title-failed",
        ["run", runId],
        ["model", this.model],
        ["error", typeof error === "string" ? error : errorOf(error)],
        ["msg", "the run has no title, and shows its id"],
      ),
    );
  }
}

/** Wait, and end early on the abort. The timer holds no process alive. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal.addEventListener("abort", done, { once: true });
  });
}
