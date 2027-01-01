// The `mcp` Effect (ADR-0067, ADR-0079): call a tool of an MCP server, read one of its resources,
// or get one of its prompts, from the Instance Effector, with the server's secret that the Agent
// never reads. It has the shape of `http`, with a server and a tool in place of a url:
//
//   post: mcp.call("slack-acme", "post_message", { input: z.object({ channel: z.string(), text: z.string() }) })
//
// The server is a name of the `mcp` block of `jr2.config.ts`: its url and its secret are the
// config's, never a part and never a param. `jr2 up` places the secret in the Instance Effector as
// an Effect secret and writes the server into `effector.json`; the start names the server alone,
// so the Effector reads the url and the secret from what `jr2 up` wrote. An Agent's param reaches
// the tool's arguments only (or a prompt's), through the input.
//
// The driver is the Instance Effector's, shared with `http` (`instanceEffectLogic`): the
// write-ahead intent row, the restore rule (at most once unless the author marks it idempotent;
// the server's `idempotentHint` is not read), a forged answer, and D1.

import type { z } from "zod";
import {
  INVALID,
  type Duration,
  type EffectLogic,
  type McpOp,
  type McpParts,
  type OnlyReads,
  type OpenMcpParts,
  type SchemaValue,
} from "./effect.ts";
import {
  MCP_SERVER,
  effectorClientOf,
  type McpCallOutput,
  type McpOutput,
  type McpReadOutput,
  type McpStartRequest,
  type McpWireOutput,
  type EffectorPortFactory,
} from "./effector-wire.ts";
import { instanceEffectLogic } from "./http-effect.ts";
import { open } from "../turns/open.ts";
import { effectBindingShape, openEffectLogic, openPartsOf, type OpenOf } from "./open-effect.ts";
import {
  authorMaxBody,
  marksOf,
  maxBodyOf,
  outputMark,
  parseJson,
  parseText,
  stateBounds,
  type AnswerBounds,
  type Parsed,
} from "./output-schema.ts";

/** The options of an `mcp` Effect: those of `mcp.prompt`, and the ones that each of the three has. */
export type McpOptions<S extends z.ZodObject | undefined = undefined> = {
  /**
   * The zod schema of the input of the Effect: what the `input` of the `invoke`, or `fromPick`,
   * gives it. For `mcp.call` the parsed input is the tool's arguments; for `mcp.prompt`, the
   * prompt's arguments, each a string. jr2 parses the input with it before the call. When it
   * starts, input that does not agree with it makes the Effect fail (its `onError` route): `mcp
   * "<slot>": its input does not match the definition's input schema — <path>: <message>`. With no
   * schema, the input of the `invoke` is the arguments as it is, and `{}` when it has none.
   */
  input?: S;
  /**
   * How long jr2 waits for the answer: a number and a unit, such as `"30s"` or `"2m"`. Default:
   * the server's `timeout` in `jr2.config.ts` (60 seconds when it sets none). With no answer in
   * that time, the output is `unknown`. It refuses a value that is not a positive duration: `mcp:
   * timeout "<timeout>" is not a positive duration (like "30s", "2m")`.
   */
  timeout?: Duration;
  /**
   * The largest number of bytes of `text`, and of `structured` as JSON, that jr2 reads. Default
   * 65536 (64 KiB), and 1048576 (1 MiB) with an `output` schema; for a call of a Query, 4194304
   * (4 MiB). Past it, jr2 cuts `text`, drops
   * `structured`, and sets `truncated`; with an `output` schema, the output is `invalid`. It refuses
   * a value that is not a positive whole number, or that is more than 16 MiB: `mcp({ maxBody }): a
   * positive number of bytes, at most 16777216 (16 MiB)`.
   */
  maxBody?: number;
  // The restore rule (ADR-0067): the author's mark alone. The server's `idempotentHint` is the
  // server's word, not the author's (ADR-0079).
  /**
   * `true` when it is safe to send the request two times: the tool only reads, or it has its own
   * idempotency key. Default `false`. After an Orchestrator restart, jr2 cannot always tell if the
   * request went out. Then it sends an idempotent one again, and gives any other the output
   * `unknown`. jr2 does not read the tool's `idempotentHint`.
   */
  idempotent?: boolean;
};

/** The options of `mcp.call`. */
export type McpCallOptions<
  S extends z.ZodObject | undefined = undefined,
  O extends z.ZodType | undefined = undefined,
> = McpOptions<S> & {
  /**
   * The zod schema of a result that is not an error: of `structured` when the tool gives it, else of
   * `text` as JSON. The output then has `value`, what the schema gives, in place of `text` and
   * `structured`. When the schema refuses the result, or jr2 cut it, the output is `invalid`: the
   * tool ran. The schema must be synchronous, and the value must be plain JSON of at most 1 MiB;
   * else the output is `invalid` too.
   */
  output?: O;
  /**
   * `true` is your statement that the tool changes nothing. It implies `idempotent`. jr2 does not
   * check what the tool does, and it does not read the tool's `readOnlyHint`. It refuses
   * `idempotent: false` beside it: ``mcp.call({ reads }): `reads: true` says that the call changes
   * nothing, so it is safe to send again — do not write `idempotent: false` beside it (ADR-0067)``.
   */
  reads?: boolean;
};

/** The options of `mcp.read`. */
export type McpReadOptions<O extends z.ZodType | undefined = undefined> = Omit<McpOptions, "input"> & {
  /**
   * The zod schema of the resource: of its `text`, as JSON, and never of `structured`, which is the
   * protocol's list of contents. The output then has `value`, what the schema gives, in place of
   * `text` and `structured`. When the schema refuses the text, or jr2 cut the text or the list, the
   * output is `invalid`. The list holds the text again, so it reaches `maxBody` first. The schema
   * must be synchronous, and the value must be plain JSON of at most 1 MiB; else the output is
   * `invalid` too.
   */
  output?: O;
};

/** @internal */
export type McpInput<S> = S extends z.ZodObject ? z.infer<S> : void;

/** The mark of an `mcp` that a Query can call: a call with `reads: true`, or a read or a prompt with `idempotent: true`,
 * with no Open part. @internal */
export type McpReads<Open, Mark> = [Open] extends [never] ? (Mark extends true ? OnlyReads : unknown) : unknown;

/** Which parts of an `mcp` Effect are Open, by the values the author wrote. @internal */
export type McpOpenParts<V, T> = (V extends typeof open ? "server" : never) | (T extends typeof open ? "tool" : never);

/** The definition of one `mcp` Effect, as the three constructors give it. */
type McpDefinition = {
  op: McpOp;
  server: string | typeof open;
  /** The tool (a call), the resource's uri (a read) or the prompt's name (a prompt). */
  name: string | typeof open;
  options: McpCallOptions<z.ZodObject | undefined, z.ZodType | undefined>;
};

const WHAT: Record<McpOp, string> = { call: "tool", read: "uri", prompt: "prompt name" };

/** The definition's plain data, checked: every refusal names what to write instead. */
function mcpPartsOf(def: McpDefinition): OpenMcpParts {
  const { op, server, name, options } = def;
  if (server !== open && (typeof server !== "string" || !MCP_SERVER.test(server) || server === "jr2")) {
    throw new Error(
      `mcp.${op}(server): ${JSON.stringify(server)} is not a server name — a name of the mcp block of ` +
        'jr2.config.ts, lowercase letters, digits and -, not "jr2"; or `open`, which the composer binds (ADR-0079)',
    );
  }
  if (name === open && op !== "call") {
    throw new Error(`mcp.${op}(): its ${WHAT[op]} is the author's, never Open — only a call's tool is (ADR-0079)`);
  }
  if (name !== open && (typeof name !== "string" || name === "")) {
    throw new Error(`mcp.${op}(): the ${WHAT[op]} is a non-empty string`);
  }
  if (op === "prompt" && options.output !== undefined) {
    throw new Error("mcp.prompt(): a prompt takes no `output` schema — its text is a prompt, not data (ADR-0067)");
  }
  if (op !== "call" && options.reads !== undefined) {
    throw new Error(
      `mcp.${op}({ reads }): \`reads\` is for mcp.call — a ${op} that is safe to send again is \`idempotent: true\` ` +
        "(ADR-0067)",
    );
  }
  const timeoutMs = options.timeout === undefined ? undefined : parseDuration(options.timeout);
  const shape = (options.input as { shape?: unknown } | undefined)?.shape;
  if (op === "prompt" && shape && typeof shape === "object") {
    for (const [key, field] of Object.entries(shape)) {
      if (!isStringSchema(field)) {
        throw new Error(
          `mcp.prompt(${JSON.stringify(name)}): the input field "${key}" is not a string schema, and a prompt's ` +
            "arguments are strings (MCP's prompts/get)",
        );
      }
    }
  }
  return {
    kind: "mcp",
    op,
    server,
    ...(op === "call" ? { tool: name } : op === "read" ? { uri: name as string } : { prompt: name as string }),
    inputKeys: shape && typeof shape === "object" ? Object.keys(shape) : [],
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...authorMaxBody("mcp", options.maxBody),
    ...marksOf(`mcp.${op}({ reads })`, options),
    ...outputMark(`mcp.${op}({ output })`, options.output),
    secrets: [],
  };
}

/**
 * The wire request for one run: the server, the operation and its arguments.
 *
 * @internal
 */
export function mcpStartOf(
  parts: McpParts,
  args: Record<string, unknown>,
  maxBody = maxBodyOf(parts),
): McpStartRequest {
  const request =
    parts.op === "call"
      ? { call: { tool: parts.tool!, arguments: args } }
      : parts.op === "read"
        ? { read: { uri: parts.uri! } }
        : { prompt: { name: parts.prompt!, arguments: promptArguments(args) } };
  return {
    kind: "mcp",
    mcp: { server: parts.server, ...request },
    ...(parts.timeoutMs !== undefined ? { timeoutMs: parts.timeoutMs } : {}),
    maxBody,
  };
}

/** The output of the Machine for an answer of the Effector (ADR-0067, ADR-0079). With an `output` schema, a result that
 * is not an error gives `value` in place of `text` and `structured`, or `invalid`. */
function mcpAnswerOf(
  schema: z.ZodType | undefined,
  parts: McpParts,
  output: McpWireOutput,
  bounds: AnswerBounds = stateBounds(parts),
): McpOutput<unknown> {
  // The wire has `isError` for a call alone, so the type of each operation is its own.
  if (schema === undefined || output.outcome !== "returned" || output.isError) return output as McpOutput<unknown>;
  const { isError, text, structured, truncated } = output;
  // The list of a read holds the text again, so it can reach the bound when the text is whole.
  const long =
    parts.op === "read"
      ? "its text, or the list of its contents (it has the text again),"
      : "its text or its structured value";
  const parsed: Parsed = truncated
    ? { reason: `the result was cut: ${long} is longer than maxBody (${bounds.maxBody} bytes)` }
    : parts.op === "call" && structured !== undefined
      ? parseJson(schema, "the structured result", structured, bounds.maxValue)
      : parseText(schema, "the text of the result", text, bounds.maxValue);
  if ("reason" in parsed) return { outcome: INVALID, reason: parsed.reason };
  return { outcome: "returned", ...(isError === undefined ? {} : { isError }), value: parsed.value };
}

/** The schema types whose value is a string, and the wrappers that leave it one when present. */
const STRING_TYPES = new Set(["string", "enum", "literal", "template_literal"]);
const WRAPPERS = new Set(["optional", "default", "prefault", "catch", "readonly", "nonoptional"]);

/** Whether a zod field's value is a string (or absent): what a prompt's argument may be. */
function isStringSchema(field: unknown): boolean {
  let def = (field as { _zod?: { def?: { type?: string; innerType?: unknown; values?: unknown[] } } })?._zod?.def;
  while (def?.type !== undefined && WRAPPERS.has(def.type)) {
    def = (def.innerType as { _zod?: { def?: typeof def } } | undefined)?._zod?.def;
  }
  if (def?.type === undefined || !STRING_TYPES.has(def.type)) return false;
  return def.values === undefined || def.values.every((v) => typeof v === "string");
}

/** A prompt's arguments are strings (MCP's `prompts/get`): another value is a defect of the Machine. */
function promptArguments(args: Record<string, unknown>): Record<string, string> {
  for (const [key, value] of Object.entries(args)) {
    if (typeof value !== "string") {
      throw new Error(`mcp.prompt: the argument "${key}" is ${typeof value}, and a prompt's arguments are strings`);
    }
  }
  return args as Record<string, string>;
}

/**
 * The slot logic of an `mcp` Effect over an injected port factory: the seam the constructors and
 * the unit tests share, as `httpWith` is for an http Effect.
 *
 * @internal
 */
export function mcpWith<O>(portFactory: EffectorPortFactory, def: McpDefinition): EffectLogic<unknown, O> {
  const parts = mcpPartsOf(def);
  const opened = openPartsOf(parts);
  if (opened.length > 0) {
    return openEffectLogic(parts, opened, (binding) => {
      const keys = Object.keys(binding).filter((k) => (binding as Record<string, unknown>)[k] !== undefined);
      if (keys.some((k) => k !== "server" && k !== "tool")) {
        throw new Error(
          `an mcp Effect's Open parts are its server and its tool — bind it with ${effectBindingShape(opened)}`,
        );
      }
      return mcpWith(portFactory, {
        ...def,
        ...(binding.server !== undefined ? { server: binding.server } : {}),
        ...(binding.tool !== undefined ? { name: binding.tool } : {}),
      }) as EffectLogic<unknown, unknown>;
    }) as unknown as EffectLogic<unknown, O>;
  }
  const bound = parts as McpParts;
  const target = bound.op === "call" ? `${bound.server}/${bound.tool}` : `${bound.server} ${bound.op}`;
  return instanceEffectLogic<unknown, O>(
    bound,
    {
      kind: "mcp",
      idempotent: bound.idempotent,
      label: `mcp ${target}`,
      request: (input, slot, maxBody) => {
        let args: unknown = input ?? {};
        const schema = def.options.input;
        if (schema !== undefined) {
          const parsed = schema.safeParse(input);
          if (!parsed.success) {
            throw new Error(
              `mcp "${slot}": its input does not match the definition's input schema — ` +
                parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; "),
            );
          }
          args = parsed.data;
        }
        if (typeof args !== "object" || args === null || Array.isArray(args)) {
          throw new Error(`mcp "${slot}": its input is the request's arguments, an object`);
        }
        return mcpStartOf(bound, args as Record<string, unknown>, maxBody);
      },
      answer: (output, bounds) => mcpAnswerOf(def.options.output, bound, output as McpWireOutput, bounds),
    },
    portFactory,
  );
}

/** The real port: the Instance Effector's headless Service, over its mutual TLS. */
const instancePort: EffectorPortFactory = effectorClientOf;

/** A duration as milliseconds, a whole number of 1 or more. */
function parseDuration(d: Duration): number {
  const m = /^(\d+(?:\.\d+)?)(s|m|h)$/.exec(d);
  const ms = m === null ? 0 : Math.round(Number(m[1]) * (m[2] === "h" ? 3_600_000 : m[2] === "m" ? 60_000 : 1000));
  if (!(ms >= 1)) {
    throw new Error(`mcp: timeout "${d}" is not a positive duration (like "30s", "2m")`);
  }
  return ms;
}

/**
 * Call a tool of an MCP server: an Effect that the Machine runs, with no model. Put it in
 * `actors`, and invoke it by its key: `actors: { post: mcp.call("slack-acme", "post_message", {
 * input }) }`, then `invoke: { src: "post" }`.
 *
 * `server` is a name of the `mcp` block of `jr2.config.ts`: a remote server, whose url and secret
 * are the config's. The Effect runs in the Instance Effector, which holds that secret as an Effect
 * secret and sends it as `Authorization: Bearer <value>`. The Agent and the Orchestrator never read
 * it. `jr2 up` refuses a server that the `mcp` block does not declare, and a stdio server: an `mcp`
 * Effect calls a remote server only.
 *
 * `server` and `tool` can each be `open`: a packaged Machine that cannot know them leaves them
 * Open, and the composer binds them one time with `customize(machine, { effects: { <slot>: {
 * server, tool } } })`.
 *
 * Every outcome is output ({@link McpCallOutput}): `returned`, `refused`, `unreachable`,
 * `input-required` or `unknown`. A tool's own error is `returned` with `isError: true`. With an
 * `output` schema, a good result has a typed `value`, and one that the schema refuses is `invalid`.
 * Guard with `passed(event.output)`. jr2 sends the call at most one time, unless you mark it
 * `idempotent` or `reads`. When its state exits while the call runs, jr2 stops waiting for it. The
 * Effector can still send it.
 *
 * This is how an Agent's request gets an approval: the Agent picks, a Gate waits for a person,
 * and the Effect makes the call. The Effect's output is the pick's answer.
 *
 * @param server - A server name of the `mcp` block of `jr2.config.ts`, or `open`.
 * @param tool - The tool's name, or `open`.
 * @param options - The input and the output schema, the timeout, the output bound, `idempotent` and
 *   `reads`.
 * @returns An Effect, for `actors`.
 *
 * @see docs/concepts/effects.md
 * @see docs/reference/decisions/0079-an-agent-holds-mcp-tools-a-machine-calls-them-as-an-effect-and-the-machine-is-the-approval.md
 * @see docs/reference/decisions/0067-an-effect-is-an-actor-slot-and-runs-at-most-once-unless-marked-idempotent.md
 */
function call<
  const V extends string | typeof open,
  const T extends string | typeof open,
  S extends z.ZodObject | undefined = undefined,
  O extends z.ZodType | undefined = undefined,
  const R extends boolean | undefined = undefined,
>(
  server: V,
  tool: T,
  options: McpCallOptions<S, O> & { output?: O; reads?: R } = {},
): EffectLogic<
  McpInput<S>,
  McpCallOutput<SchemaValue<O>>,
  OpenOf<McpOpenParts<V, T>> & McpReads<McpOpenParts<V, T>, R>
> {
  return mcpWith(instancePort, { op: "call", server, name: tool, options }) as never;
}

/**
 * Read a resource of an MCP server: an Effect that the Machine runs, with no model. `server` is
 * as {@link mcp}`.call` takes it, and can be `open`. `uri` is the author's, never Open and never a
 * param. The output is {@link McpReadOutput}: `text` joins the text of the resource's contents,
 * and `structured` is the `contents` list. With an `output` schema it has a typed `value`, which the
 * schema gives from the text as JSON. jr2 sends it at most one time, unless you mark it
 * `idempotent`.
 *
 * @param server - A server name of the `mcp` block of `jr2.config.ts`, or `open`.
 * @param uri - The resource's uri.
 * @param options - The output schema, the timeout, the output bound, and `idempotent`.
 * @returns An Effect, for `actors`.
 *
 * @see docs/concepts/effects.md
 */
function read<
  const V extends string | typeof open,
  O extends z.ZodType | undefined = undefined,
  const I extends boolean | undefined = undefined,
>(
  server: V,
  uri: string,
  options: McpReadOptions<O> & { output?: O; idempotent?: I } = {},
): EffectLogic<
  void,
  McpReadOutput<SchemaValue<O>>,
  OpenOf<McpOpenParts<V, string>> & McpReads<McpOpenParts<V, string>, I>
> {
  return mcpWith(instancePort, { op: "read", server, name: uri, options }) as never;
}

/**
 * Get a prompt of an MCP server: an Effect that the Machine runs, with no model. `server` is as
 * {@link mcp}`.call` takes it, and can be `open`. `name` is the author's. The input is the
 * prompt's arguments, each a string. The output is {@link McpReadOutput}: `text` joins the text of
 * the prompt's messages, and `structured` is the `messages` list.
 *
 * @param server - A server name of the `mcp` block of `jr2.config.ts`, or `open`.
 * @param name - The prompt's name.
 * @param options - The input schema, the timeout, the output bound, and `idempotent`.
 * @returns An Effect, for `actors`.
 *
 * @see docs/concepts/effects.md
 */
function prompt<
  const V extends string | typeof open,
  S extends z.ZodObject | undefined = undefined,
  const I extends boolean | undefined = undefined,
>(
  server: V,
  name: string,
  options: McpOptions<S> & { idempotent?: I } = {},
): EffectLogic<McpInput<S>, McpReadOutput, OpenOf<McpOpenParts<V, string>> & McpReads<McpOpenParts<V, string>, I>> {
  return mcpWith(instancePort, { op: "prompt", server, name, options }) as never;
}

/**
 * The `mcp` Effects (ADR-0067, ADR-0079): `mcp.call(server, tool, { input })` calls a tool,
 * `mcp.read(server, uri)` reads a resource, and `mcp.prompt(server, name, { input })` gets a
 * prompt. Each one is an Effect that the Machine runs, with no model, in the Instance Effector.
 * Put it in `actors`, and invoke it by its key.
 *
 * `server` is a name of the `mcp` block of `jr2.config.ts`: a remote server, whose url and secret
 * are the config's. The Instance Effector holds that secret as an Effect secret, and sends it as
 * `Authorization: Bearer <value>`. The Agent and the Orchestrator never read it. `jr2 up` refuses
 * a server that the `mcp` block does not declare, and a stdio server. `server`, and a call's
 * `tool`, can each be `open`: the composer binds them one time with `customize(machine, { effects:
 * { <slot>: { server, tool } } })`.
 *
 * Every outcome is output ({@link McpCallOutput}, {@link McpReadOutput}): `returned`, `refused`,
 * `unreachable`, `input-required` or `unknown`; with an `output` schema, which a call and a read
 * take, also `invalid`. jr2 sends the request at most one time, unless you mark it `idempotent`, or
 * `reads` for a call that changes nothing. jr2 does not read the tool's `idempotentHint`.
 *
 * An Agent that holds a server's tools (its `mcp` list) calls them with no approval. When a call
 * needs an approval, the Machine makes it: the Agent picks, a Gate waits for a person, and the
 * Effect makes the call. The Effect's output is the pick's answer.
 *
 * @example
 * ```ts
 * import { assign } from "xstate";
 * import { z } from "zod";
 * import { agent, defineEvent, fail, gate, jr2Setup, mcp, passed } from "@jr2/orchestrator";
 *
 * const postMessage = defineEvent({
 *   name: "post_message",
 *   description: "Post one message to the team's channel. A person approves it first.",
 *   input: z.object({ text: z.string() }),
 * });
 * const approve = defineEvent({ name: "approve", input: z.object({ by: z.string() }) });
 * const reject = defineEvent({ name: "reject", input: z.object({ by: z.string() }) });
 *
 * export const machine = jr2Setup({
 *   types: {} as { context: { text: string } },
 *   events: [postMessage, approve, reject],
 *   actors: {
 *     writer: agent({
 *       model: "anthropic/claude-haiku-5-5",
 *       instructions: "You write the release note for the team.",
 *       workspace: "none",
 *     }),
 *     // A person answers it, in the Console or with `jr2 answer`.
 *     approval: gate({ meta: z.object({ text: z.string() }), delivers: [approve, reject], look: "none" }),
 *     // "slack-acme" is a remote server of the mcp block of jr2.config.ts.
 *     post: mcp.call("slack-acme", "post_message", {
 *       input: z.object({ channel: z.string(), text: z.string() }),
 *     }),
 *     fail: fail(),
 *   },
 * }).createMachine({
 *   id: "release-note",
 *   context: { text: "" },
 *   on: { "agent.fault": ".failed" },
 *   initial: "writing",
 *   states: {
 *     writing: {
 *       invoke: { src: "writer", input: { prompt: "Write the release note, then post it." } },
 *       initial: "ready",
 *       states: {
 *         ready: {
 *           on: {
 *             post_message: { target: "approving", actions: assign({ text: ({ event }) => event.text }) },
 *           },
 *         },
 *         approving: {
 *           invoke: { src: "approval", input: ({ context }) => ({ meta: { text: context.text } }) },
 *           on: { approve: "posting", reject: "ready" },
 *         },
 *         posting: {
 *           invoke: {
 *             src: "post",
 *             input: ({ context }) => ({ channel: "#releases", text: context.text }),
 *             // On another outcome, the Agent reads the output as the answer to its pick.
 *             onDone: [
 *               { guard: ({ event }) => passed(event.output), target: "#posted" },
 *               { target: "ready" },
 *             ],
 *           },
 *         },
 *       },
 *     },
 *     posted: { id: "posted", type: "final" },
 *     failed: { invoke: { src: "fail", input: { reason: "the Agent's Turn could not go on" } } },
 *   },
 * });
 * ```
 *
 * @see docs/concepts/effects.md
 * @see docs/reference/decisions/0079-an-agent-holds-mcp-tools-a-machine-calls-them-as-an-effect-and-the-machine-is-the-approval.md
 */
export const mcp: { readonly call: typeof call; readonly read: typeof read; readonly prompt: typeof prompt } =
  Object.freeze({ call, read, prompt });
