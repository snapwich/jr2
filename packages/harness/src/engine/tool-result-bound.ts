// The bound on the tool results of a model answer (ADR-0027): one for every tool that the Turn
// offers, the Working tools, the MCP tools and the Menu, beside each tool's own bound. Each tool
// cuts its own answer (pi's tools and `grep` at 50 KB, an MCP result's text at 64 KiB), so this
// bound cuts nothing that a tool answers as it should. It holds when a tool's own bound does not:
// a tool that has none, a defect in one, or a result's images, which no tool bounds in count.
//
// A Menu pick's answer has no bound of one result: its words are the Machine's (an `answer` value
// that the workflow wrote, a reply's payload), which no Sandbox writes, and a workflow can answer
// with more than 128 KiB. It counts in the model answer's bound only.
//
// A model answer's calls end before the next request, and each result stays in the engine part,
// in the next request and in the Harness's memory, together: so the calls of ONE model answer
// decide what the Harness holds at once. Seven `grep` answers of 7.68 MB in one model answer took
// the `harness` container past a limit of 512Mi (tmp/redteam-v0.12.0/F.md, E-1). The engine takes up to
// the step budget's calls in one model answer, so a bound on each result alone does not bound them.

import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { EngineTool, EngineToolResult } from "./engine.ts";

/** The most text of one tool result, in bytes of UTF-8: above each tool's own bound (pi's 50 KB, an
 * MCP result's 64 KiB and its mark), so it cuts only a result that no tool bounded. */
export const TOOL_RESULT_TEXT_BYTES = 128 * 1024;

/**
 * The most bytes that the results of one model answer hold together: their text and the base64 of
 * their images. It is the largest request of the Anthropic Messages API (32 MB): results above it
 * make a request that the provider refuses, so nothing that a model can use is cut. Each result
 * keeps what fits; an image that does not fit is a line of jr2's text.
 */
export const ANSWER_RESULT_BYTES = 32 * 1024 * 1024;

/** What the model reads at the cut of a result's text. */
export const RESULT_CUT_MARK = "[jr2 cut this result at 128 KiB]";

/** What the model reads at the cut of a result that the model answer's bound cut. */
export const ANSWER_CUT_MARK = "[jr2 cut this result: the results of one model answer hold at most 32 MiB]";

/** What the model reads in place of an image that the model answer's bound did not keep. */
export const ANSWER_IMAGE_TEXT =
  "[jr2: the result has an image that the model does not read: the results of one model answer hold at most 32 MiB]";

/**
 * The count of one model answer's results. `answer()` starts a new count when a model answer ends;
 * `bound(tool)` gives the tool whose results the count cuts.
 */
export class AnswerResults {
  readonly #limit: number;
  readonly #textLimit: number;
  #left: number;

  constructor(limit = ANSWER_RESULT_BYTES, textLimit = TOOL_RESULT_TEXT_BYTES) {
    this.#limit = limit;
    this.#textLimit = textLimit;
    this.#left = limit;
  }

  /** A model answer ended: the results of its calls start a new count. */
  answer(): void {
    this.#left = this.#limit;
  }

  /** `tool`, whose result and whose error text this count cuts. `ofOne: false`: the tool's result
   * has no bound of its own here, only the model answer's (a Menu pick, whose words are the
   * Machine's). */
  bound<T extends EngineTool>(tool: T, ofOne = true): T {
    const textLimit = ofOne ? this.#textLimit : Number.POSITIVE_INFINITY;
    return {
      ...tool,
      execute: async (toolCallId, params, signal) => {
        let result: EngineToolResult;
        try {
          result = await tool.execute(toolCallId, params, signal);
        } catch (err) {
          // The engine makes a throw's message the error result that the model reads.
          if (!(err instanceof Error)) throw err;
          const text = this.#text(err.message, textLimit);
          if (text === err.message) throw err;
          throw new Error(text, { cause: err });
        }
        return { ...result, content: this.content(result.content, textLimit) };
      },
    };
  }

  /** One result's content, cut to what this count still holds, and its text to `textLimit`. */
  content(content: EngineToolResult["content"], textLimit = this.#textLimit): EngineToolResult["content"] {
    let textLeft = textLimit;
    const out: (TextContent | ImageContent)[] = [];
    for (const block of content) {
      if (block.type === "text") {
        const text = this.#text(block.text, textLeft);
        textLeft = Math.max(0, textLeft - Buffer.byteLength(text, "utf8"));
        out.push(text === block.text ? block : { ...block, text });
      } else if (block.type === "image" && block.data.length <= this.#left) {
        this.#left -= block.data.length;
        out.push(block);
      } else {
        out.push({ type: "text", text: ANSWER_IMAGE_TEXT });
        this.#left = Math.max(0, this.#left - ANSWER_IMAGE_TEXT.length);
      }
    }
    return out;
  }

  /** `text` cut at `limit` bytes and at what the count still holds, and taken from the count. */
  #text(text: string, limit: number): string {
    const room = Math.min(limit, this.#left);
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes <= room) {
      this.#left -= bytes;
      return text;
    }
    // The result's own bound cut it, or the model answer's.
    const mark = limit <= this.#left ? RESULT_CUT_MARK : ANSWER_CUT_MARK;
    const kept = cutAt(text, Math.max(0, room - mark.length - 1));
    const out = kept === "" ? mark : `${kept}\n${mark}`;
    this.#left = Math.max(0, this.#left - Buffer.byteLength(out, "utf8"));
    return out;
  }
}

/** The text cut at `limit` bytes of UTF-8, at the start of a character. */
function cutAt(text: string, limit: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= limit) return text;
  let end = limit;
  // Back to the start of a character: a UTF-8 continuation byte is 10xxxxxx.
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
}
