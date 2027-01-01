// The output of the Effects of a run, as `jr2 watch --output` and `jr2 run --output` print it (ADR-0009, ADR-0067): one line
// `<name> │ <line>` for each line that a program wrote, or that the function of a Script or a Query wrote, in the order of
// the feed. A line that jr2 itself says has no ` │ `: it is `<name>: <sentence>`.
//
// The feed gives a piece of text, not a line, and the programs of a run write at one time. So each program of each Effect
// has its own held text, which waits for the end of its line.
//
// A program writes what it wants, and the feed has it as it is (the Orchestrator cleans only the command line of a program
// and the lines of a function). This prints to the terminal of a person, so each text loses here what moves a cursor,
// changes a terminal, hides a text or turns its direction.

import { stripVTControlCharacters } from "node:util";
import type { EffectMarker } from "@jr2/orchestrator/internal";
import { shownText } from "./output.ts";

/** The most characters of one line that is printed. The rest of the line is not printed, and `…` says so. */
const MAX_LINE = 4096;
/** The most characters that are held for a line with no end: above it the line is printed, cut. It is more than `MAX_LINE`,
 * because the codes that set a color go. */
const MAX_HELD = 4 * MAX_LINE;
/** The most lines with no end that are held. Above it the one that was held first is printed as it is. */
const MAX_HELD_LINES = 256;

/** The ends of a line. A lone `\r` is one: a program that shows its progress writes each state over the one before it. */
const LINE_END = /\r\n|[\n\r\u2028\u2029]/g;

/** What is held of one program, or of one function. */
type Held = {
  effect: string;
  /** The name of the writer, and what is between it and the text. */
  name: string;
  mark: " │" | ":";
  /** The text of a line that has no end yet. */
  text: string;
  /** The line was printed, cut: what comes up to its end is not printed. */
  cut: boolean;
  /** The last text ended a line with `\r`, so a `\n` that comes next is of the same end. */
  cr: boolean;
};

export class OutputLines {
  readonly #held = new Map<string, Held>();

  /** The lines that this event completes. An Effect that settled or that was aborted gives what is held of it. One that
   * started does too: its function runs again, and the numbers of its programs start again at 1. */
  take(ev: EffectMarker): string[] {
    if (ev.stage !== "output") return this.rest(ev.effect);
    const key = JSON.stringify([ev.effect, ev.program, ev.by]);
    const held = this.#held.get(key) ?? {
      effect: ev.effect,
      name: nameOf(ev),
      mark: ev.by === "jr2" ? ":" : " │",
      text: "",
      cut: false,
      cr: false,
    };
    const lines: string[] = [];

    if (ev.dropped !== undefined && ev.dropped > 0) {
      if (held.text !== "") lines.push(lineOf(held));
      // No ` │ `: a program cannot write this line. The feed counts bytes for a Command pod and characters for the
      // Sandbox, and a character has one byte or more.
      lines.push(
        `${held.name}: at least ${ev.dropped} bytes of output are lost here: the program wrote faster than jr2 reads`,
      );
      Object.assign(held, { text: "", cut: false, cr: false });
    }

    let text = ev.text ?? "";
    if (text !== "") {
      if (held.cr && text.startsWith("\n")) text = text.slice(1);
      held.cr = false;
    }
    let from = 0;
    for (const end of text.matchAll(LINE_END)) {
      held.text += text.slice(from, end.index);
      from = end.index + end[0].length;
      const line = lineOf(held);
      // A program clears its line of progress with `\r` before it writes the next one.
      const blank = end[0] === "\r" && line === held.name + held.mark;
      if (!held.cut && !blank) lines.push(line);
      held.cr = end[0] === "\r" && from === text.length && (held.cut || !blank);
      held.text = "";
      held.cut = false;
    }
    if (!held.cut) held.text += text.slice(from);
    if (held.text.length > MAX_HELD) {
      lines.push(lineOf(held));
      held.text = "";
      held.cut = true;
    }

    // A program whose line is complete holds nothing. One that is held again is the newest.
    this.#held.delete(key);
    if (held.text !== "" || held.cut || held.cr) this.#held.set(key, held);
    if (this.#held.size > MAX_HELD_LINES) {
      const [first, oldest] = this.#held.entries().next().value!;
      this.#held.delete(first);
      if (oldest.text !== "") lines.push(lineOf(oldest));
    }
    return lines;
  }

  /** The feed was attached again. It does not give an Effect's output a second time, so what came between is lost. */
  reattached(): string[] {
    return [...this.rest(), "output can be lost here: jr2 attached to the feed again"];
  }

  /** What is held of this Effect, or of each one when the run ends: lines that got no end. */
  rest(effect?: string): string[] {
    const lines: string[] = [];
    for (const [key, held] of this.#held) {
      if (effect !== undefined && held.effect !== effect) continue;
      this.#held.delete(key);
      if (held.text !== "") lines.push(lineOf(held));
    }
    return lines;
  }
}

/** The line that is held, as it is printed. */
function lineOf({ name, mark, text }: Held): string {
  const plain = plainOf(text.slice(0, MAX_HELD));
  const line = plain.length > MAX_LINE || text.length > MAX_HELD ? `${plainOf(plain.slice(0, MAX_LINE - 1))}…` : plain;
  return line === "" ? name + mark : `${name}${mark} ${line}`;
}

/**
 * Who wrote the line: the slot of the Effect. A program of a Script has its number, which is the number of its call of `$`:
 * a file call has one too, so the first program is not always 1. It is there also when the program is the only one: nobody
 * knows if a second one comes, and a line of the function, which has the slot alone, then never reads as a line of a
 * program. The Machine that invokes the Effect is named as `jr2 status` names it, but not the root and not the `body` of
 * the run's own Workspace: a run has one of each.
 */
function nameOf({ slot, child, program }: EffectMarker): string {
  return (
    shortOf(slot) +
    (program === undefined ? "" : `[${program}]`) +
    (child === undefined || child === "body" ? "" : ` in ${shortOf(child)}`)
  );
}

/** A name as `jr2 status` shows it. It has no `│`, so it cannot end before its end, and no invisible character. */
const shortOf = (text: string): string => plainOf(shownText(text)).replaceAll("│", "|");

/** A text with nothing that changes a terminal: no escape sequence, no control or format character and no half of a
 * character. A tab is two spaces. */
function plainOf(text: string): string {
  // `stripVTControlCharacters` looks for the end of each `ESC ]` up to the end of the text. Many of them with no end cost the
  // square of their number, so each one after the last end loses its `ESC ]` first. The NUL keeps its two sides apart.
  const ends = Math.max(...["\u0007", "\u001b\\", "\u009c"].map((end) => text.lastIndexOf(end))) + 1;
  return stripVTControlCharacters(text.slice(0, ends) + text.slice(ends).replaceAll("\u001b]", "\0"))
    .replaceAll("\t", "  ")
    .replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, "");
}
