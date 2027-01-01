// The lines that a function writes to the feed of its run (ADR-0090): `$.log` and `console.log`. A line is bounded in
// its length and in its rate, and it has no control character and no format character. The Orchestrator ends a function that
// breaks one of these rules, so the pod keeps them: it cuts a longer line, and it drops the lines above the rate and says
// how many.

import { Console } from "node:console";
import { Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { MAX_FEED_LINE, MAX_FEED_LINES_PER_SECOND } from "../effects/function-wire.ts";

/** The most lines that wait for the function to start: the top of a workflow file can write some. */
const MAX_WAITING = MAX_FEED_LINES_PER_SECOND / 2;

export type Feed = {
  /** Write a text: one line of the feed for each line of it. */
  write(text: string): void;
  /** The function starts: the lines that wait go out. */
  open(): void;
  /** The function ended: say what was dropped since the last line. */
  close(): void;
};

/** The line that says that lines are not there. */
export const droppedLine = (count: number): string =>
  `[jr2] ${count} ${count === 1 ? "line" : "lines"} of this function ${count === 1 ? "is" : "are"} not here: the feed ` +
  `takes ${MAX_FEED_LINES_PER_SECOND} lines in one second (ADR-0090)`;

/** The lines of a text, as the feed takes them. */
export function feedLines(text: string): string[] {
  const lines = stripVTControlCharacters(text).split(/\r\n|[\n\r\u2028\u2029]/);
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  return lines.map((line) => {
    const plain = line.replaceAll("\t", "  ").replace(/[\p{Cc}\p{Cf}]/gu, "");
    return plain.length <= MAX_FEED_LINE ? plain : `${plain.slice(0, MAX_FEED_LINE - 1)}…`;
  });
}

export function feedOf(send: (line: string) => void, now: () => number = () => performance.now()): Feed {
  let state: "waiting" | "open" | "closed" = "waiting";
  let waiting: string[] = [];
  let dropped = 0;
  let left = MAX_FEED_LINES_PER_SECOND;
  let at = now();
  const take = (count: number): boolean => {
    const time = now();
    left = Math.min(MAX_FEED_LINES_PER_SECOND, left + ((time - at) / 1000) * MAX_FEED_LINES_PER_SECOND);
    at = time;
    if (left < count) return false;
    left -= count;
    return true;
  };
  const put = (line: string): void => {
    if (state === "closed") return;
    if (state === "waiting") {
      if (waiting.length < MAX_WAITING) waiting.push(line);
      else dropped++;
      return;
    }
    if (!take(dropped > 0 ? 2 : 1)) {
      dropped++;
      return;
    }
    if (dropped > 0) send(droppedLine(dropped));
    dropped = 0;
    send(line);
  };
  return {
    write: (text) => feedLines(text).forEach(put),
    open() {
      state = "open";
      const lines = waiting;
      waiting = [];
      lines.forEach(put);
    },
    close() {
      if (state === "open" && dropped > 0) send(droppedLine(dropped));
      state = "closed";
    },
  };
}

/** Make the methods of `console` write to the feed. */
export function consoleToFeed(feed: Feed): void {
  const stream = new Writable({
    decodeStrings: false,
    write(chunk: string, _encoding, done) {
      feed.write(String(chunk));
      done();
    },
  });
  const own = new Console({ stdout: stream, stderr: stream, colorMode: false });
  for (const [name, method] of Object.entries(own)) {
    if (typeof method === "function") (console as unknown as Record<string, unknown>)[name] = method;
  }
}
