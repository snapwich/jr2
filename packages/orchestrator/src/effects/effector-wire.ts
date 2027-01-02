// The Effector's wire, from the Orchestrator's side (ADR-0068): the request it encodes, the
// answers it decodes, and the client that speaks it.
//
// The types are written by hand, here and in Go (`packages/custodian/internal/wire`). Here each zod shape is
// the one definition, and each type is inferred from it.
// The golden fixtures in `packages/custodian/testdata/wire/` keep the two equal: these tests encode each
// request fixture's shape and decode each answer; the Go tests do the reverse. An answer that does
// not decode strictly is a jr2 defect, never an outcome.
//
// No bearer and no signature. Every Effector is reached by the mutual TLS of ADR-0058: the
// placement's derived key proves this side, and only the Effector's own public key is accepted —
// for the Effector of a Sandbox's Custodian the key that the status of its Workspace object gives
// (`pinnedEffectorTransport`), for the Instance Effector the key that `jr2 up` gives the
// Orchestrator (`instanceEffectorTransport`). So the transport proves both sides, and a peer that
// does not prove the pinned key is not the Effector: nothing it sends is an outcome (ADR-0068).

import { isIP } from "node:net";
import type { Duplex } from "node:stream";
import { z } from "zod";
import { readAnswer } from "./answer-room.ts";
import type { LaterOutcome } from "./effect.ts";
import { parseRawKey, type KeyCert } from "@jr2/agent-protocol/key-cert";
import { readHeadAndBytes } from "@jr2/agent-protocol/head-and-bytes";
import { isKeyRefusal, pinnedFetch } from "@jr2/agent-protocol/pinned-tls";
import { isCallDefect } from "../lib/dial.ts";

// --- The request (POST /effects/<id>) ------------------------------------------------------------
//
// Each zod shape is the one definition of its part of the wire; each type is inferred from it.

export const HTTP_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;
export const HttpMethodShape = z.enum(HTTP_METHODS);
/** The method of an `http` Effect: `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE` or `OPTIONS`. */
export type HttpMethod = z.infer<typeof HttpMethodShape>;

/** One part of a string the Effector builds: literal text, or a secret it holds, by name. A
 * secret's value is never on the wire. */
export const TextPartShape = z.union([z.strictObject({ text: z.string() }), z.strictObject({ secret: z.string() })]);
/** One part of a {@link Text}: `{ text }`, literal text, or `{ secret }`, the name of an Effect
 * secret. The `text` template makes the parts. */
export type TextPart = z.infer<typeof TextPartShape>;

export const WireAuthShape = z.union([
  z.strictObject({ bearer: z.strictObject({ secret: z.string() }) }),
  z.strictObject({ basic: z.strictObject({ user: z.array(TextPartShape), password: z.array(TextPartShape) }) }),
  z.strictObject({ text: z.array(TextPartShape) }),
]);
export type WireAuth = z.infer<typeof WireAuthShape>;

/** A Worktree file (a file-body `http`, ADR-0067): the Worktree, relative to the work
 * root, and the file, relative to the Worktree. The Workspace's Effector opens both beneath, with no
 * symlink, and refuses a FIFO and a file with more than one link — output, with nothing sent.
 *
 * `sha256` is the sha256 that the author expects, or `null` when the definition names none. It is always on the
 * wire: a start that lost it is malformed, so a lost value is never "no check". Each string is one to compare: the
 * Effector settles `refused` for one that is not 64 lowercase hex characters, since an Agent's param can give it. */
export const FileRefShape = z.strictObject({
  worktree: z.string(),
  path: z.string(),
  contentType: z.string().optional(),
  sha256: z.string().nullable(),
});
export type FileRef = z.infer<typeof FileRefShape>;

export const WireBodyShape = z.union([
  z.strictObject({ json: z.unknown() }),
  z.strictObject({ text: z.string() }),
  z.strictObject({ file: FileRefShape }),
]);
export type WireBody = z.infer<typeof WireBodyShape>;

/** The headers the Effector sets itself, which a definition may not: they frame or route the
 * request. A `proxy-*` name is one too. The Go side's `framing` is the same list; the reject
 * fixtures hold one start per name, which each side refuses. */
export const FRAMING_HEADERS: ReadonlySet<string> = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "upgrade",
  "te",
  "trailer",
  "keep-alive",
]);
const HEADER_NAME = /^[a-z0-9!#$%&'*+.^_`|~-]+$/;

/** A header an Effect may set: a lowercase name that does not frame or route the request. */
export const isEffectHeader = (name: string): boolean =>
  HEADER_NAME.test(name) && !FRAMING_HEADERS.has(name) && !name.startsWith("proxy-");

/** The most bytes of an answer that an `http` or an `mcp` start may ask for: 16 MiB (ADR-0067). The Go side's `MaxHTTPBody`
 * is the same number. */
export const MAX_HTTP_BODY_BYTES = 16 << 20;

/** An `http` start; its body may be a Worktree file (ADR-0067), which only a Workspace's Effector
 * serves. `query` is the run's query parameters, each key and value as it is: the Effector encodes them, and it
 * settles `refused` for a key that the url has. `maxBody` is always sent: the place of the Effect sets its default. */
export const HttpStartShape = z.strictObject({
  kind: z.literal("http"),
  method: HttpMethodShape,
  url: z.array(TextPartShape),
  path: z.array(z.string()).optional(),
  query: z.record(z.string(), z.string()).optional(),
  headers: z.record(z.string().refine(isEffectHeader), z.array(TextPartShape)).optional(),
  auth: WireAuthShape.optional(),
  body: WireBodyShape.optional(),
  timeoutMs: z.number().int(),
  maxBody: z.number().int().positive().max(MAX_HTTP_BODY_BYTES),
});
export type HttpStartRequest = z.infer<typeof HttpStartShape>;

/** Where one Repo Slot's repositories are in a Sandbox pod (ADR-0004, ADR-0051): the Agent's
 * common git dir and Worktree, relative to `/work`. */
export const RepoRefShape = z.strictObject({ gitDir: z.string(), worktree: z.string() });
export type RepoRef = z.infer<typeof RepoRefShape>;

/** One push's published commit and the Agent's commit it was made from: a ledger push row's pair,
 * with that push's own `squashed` — what its published commit is, which a later push that maps the
 * same commit names (ADR-0067). */
export const PairShape = z.strictObject({
  published: z.string(),
  source: z.string(),
  squashed: z.enum(["signed", "unsigned"]).optional(),
});
export type Pair = z.infer<typeof PairShape>;

/** A `push` start: a cut Worktree's branch to the Repo Slot's Binding, with the push credential of
 * the `git.credentials` entry the url falls under — the Effector's config holds the entries, and
 * matches the url as the fence does (`credential` names one by its `match` instead). `pin` is the
 * commit; absent, the Effector reads the branch's tip and its answer carries it (`pinned`).
 */
export const PushStartShape = z.strictObject({
  kind: z.literal("push"),
  push: z.strictObject({
    repo: RepoRefShape,
    url: z.string(),
    branch: z.string(),
    credential: z.string().optional(),
    pin: z.string().optional(),
    sign: z.boolean().optional(),
    squash: z.string().optional(),
    force: z.boolean().optional(),
    /** The remote must not hold the branch: the push's cut had `expect: "new"`, and no push of the
     * run published the branch yet. The Effector pushes with a lease on no branch (ADR-0075). */
    fresh: z.boolean().optional(),
    /** The Binding's base, where the Binding names one (ADR-0051): the Effector fetches it
     * from the Instance's Repo cache, or from the remote, reads the LFS server from `.lfsconfig` at
     * that commit, and uploads the push's LFS objects
     * there before the branch moves (ADR-0067). Absent, the cache's HEAD. */
    base: z
      .string()
      // 255 BYTES of UTF-8, as the Effector counts them, not 255 UTF-16 code units.
      .refine((b) => Buffer.byteLength(b, "utf8") <= 255, "a base name is at most 255 bytes")
      .refine((b) => !b.startsWith("-") && !/[\0\r\n]/.test(b), "a base name has no leading -, NUL or newline")
      .optional(),
    /** Every pair the ledger holds for the Workspace's Repo Slot, oldest push first (ADR-0067):
     * omitted when there is none, never empty. */
    pairs: z.array(PairShape).min(1).optional(),
  }),
  timeoutMs: z.number().int(),
});
export type PushStartRequest = z.infer<typeof PushStartShape>;

/** The random value of a Command object (ADR-0068): the guest agent's alphabet, 16 to 200
 * characters. The Go side's check is the same rule. */
export const COMMAND_VALUE_PATTERN = /^[A-Za-z0-9._~+/=-]{16,200}$/;

// --- A `command` in a Command pod, its start and its output (ADR-0067, ADR-0068) -----------------
//
// The Go side is packages/custodian/internal/wire/commandpod.go, and the fixtures are `command.*.json`.
//
// What the start names decides what the pod holds. With `clone` it holds a clone of one commit; with `files`,
// these files in a folder of their own; with neither, nothing. A command with no `clone` starts in an empty
// folder: that is `worktree: false`, and it is `files` with no `pin`.

/** The most entries of `files`. */
export const MAX_COMMAND_FILES = 64;
/** The most bytes of a whole `stdout` that an answer has: what an `output` schema reads. */
export const MAX_COMMAND_STDOUT_BYTES = 1 << 20;
/** The most characters of a tail. */
export const MAX_COMMAND_TAIL = 65_536;
/** The most parts of one `text` file, and the most bytes of its literal text: the limits of `FillFile`. */
export const MAX_FILE_PARTS = 1024;
export const MAX_FILE_TEXT_BYTES = 1 << 20;
/** The word of a `from` file whose definition names no expected sha256. `sha256` is always on the wire, so that an
 * expected value that was lost on the way is refused, and is never read as "no check". */
export const NO_SHA256 = "none";

const SECRET_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,252}$/;
const SecretNameShape = z.string().regex(SECRET_NAME);
/** A path with no empty part, `.`, `..` or NUL, relative to a folder. */
const BeneathShape = z
  .string()
  .refine((p) => Buffer.byteLength(p, "utf8") <= 4096 && !p.includes("\0"), "a path is at most 4096 bytes")
  .refine((p) => p.split("/").every((part) => part !== "" && part !== "." && part !== ".."), "a path is relative");
/** The `to` of an entry of `files`: its full path goes there. */
const FileAtShape = z.strictObject({ fileAt: BeneathShape });
const PlainShape = z.string().refine((text) => !text.includes("\0"), "a text holds no NUL");
const VariableShape = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
  .refine((name) => !["PATH", "HOME", "TMPDIR"].includes(name), "PATH, HOME and TMPDIR are the Effector's");

/** One entry of `files`. `from`: a file of the Sandbox, which the Effector carries: the Worktree, relative to the work
 * root (`.` is the work root), and the file beneath it. `text`: the parts, where a secret is a name. */
export const CommandFileShape = z.union([
  z.strictObject({
    to: BeneathShape,
    from: z.strictObject({ worktree: z.string().min(1), path: BeneathShape }),
    /** The expected sha256, 64 lowercase hex characters, or `none`. */
    sha256: z.string().regex(/^(?:[0-9a-f]{64}|none)$/),
  }),
  z.strictObject({
    to: BeneathShape,
    text: z
      .array(z.union([z.strictObject({ text: PlainShape }), z.strictObject({ secret: SecretNameShape })]))
      .max(MAX_FILE_PARTS)
      .refine(
        (parts) => parts.reduce((n, p) => n + ("text" in p ? Buffer.byteLength(p.text) : 0), 0) <= MAX_FILE_TEXT_BYTES,
        "the literal text of a file is at most 1 MiB",
      ),
  }),
]);
export type CommandFile = z.infer<typeof CommandFileShape>;

/** The commit that the pod holds: the tip of `branch`, or `pin`. */
export const CommandCloneShape = z.strictObject({
  repo: RepoRefShape,
  /** The Repo Slot's Binding url, which the Command pod clones. */
  url: z.string().min(1),
  branch: z.string().min(1),
  pin: z
    .string()
    .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
    .optional(),
});

export const CommandPodStartShape = z.strictObject({
  kind: z.literal("command"),
  command: z
    .strictObject({
      /** Each entry is one argument. The first one is a program of the image, never a file of `files`. */
      argv: z.tuple([PlainShape.min(1)], z.union([PlainShape, FileAtShape])),
      /** Plain variables. */
      env: z.record(VariableShape, z.union([PlainShape, FileAtShape])).optional(),
      /** Variables that hold the value of a secret, or with `path` the path of its file. */
      secrets: z
        .record(VariableShape, z.strictObject({ secret: SecretNameShape, path: z.boolean().optional() }))
        .refine((secrets) => Object.keys(secrets).length > 0, "with no secret, `secrets` is omitted")
        .optional(),
      /** A literal. Absent: the program has no stdin. */
      stdin: z.string().optional(),
      clone: CommandCloneShape.optional(),
      files: z.array(CommandFileShape).min(1).max(MAX_COMMAND_FILES).optional(),
      /** The characters that the answer keeps from the end of each of `stdout` and `stderr`. 0 keeps none, and the
       * Effector has no stream of the command. */
      tail: z.number().int().min(0).max(MAX_COMMAND_TAIL),
      /** Only for a command with an `output` schema: the answer of exit code 0 has the whole `stdout`, up to this many
       * bytes, in place of its tail. A command that holds a secret never has it. */
      maxOutput: z.number().int().min(1).max(MAX_COMMAND_STDOUT_BYTES).optional(),
      /** The random value of the Command object, by which the Effector knows the pod. */
      value: z.string().regex(COMMAND_VALUE_PATTERN),
    })
    .superRefine((c, ctx) => {
      const refuse = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
      const files = c.files ?? [];
      const names = new Set(files.map((file) => file.to));
      const holdsSecret =
        c.secrets !== undefined || files.some((file) => "text" in file && file.text.some((part) => "secret" in part));
      if (names.size !== files.length) refuse("files", "two files have one `to`");
      const named = [...c.argv, ...Object.values(c.env ?? {})].flatMap((v) =>
        typeof v === "string" ? [] : [v.fileAt],
      );
      if (named.some((name) => !names.has(name))) refuse("files", "a `fileAt` names no `to` of `files`");
      for (const name of Object.keys(c.env ?? {})) {
        if (c.secrets !== undefined && Object.hasOwn(c.secrets, name)) refuse("env", `${name} is in \`secrets\` too`);
      }
      if (c.clone === undefined && c.secrets === undefined && c.files === undefined) {
        refuse("clone", "a command with no secret, no commit and no file runs in the Sandbox");
      }
      if (c.clone !== undefined && c.clone.pin === undefined) {
        if (c.secrets === undefined) refuse("clone", "only a command with a secret runs on the tip of a branch");
        if (c.files !== undefined) refuse("clone", "a command with `files` and no `pin` holds no commit");
      }
      if (c.clone?.pin !== undefined && files.some((file) => "from" in file && file.sha256 === NO_SHA256)) {
        refuse("files", "with a `pin`, a `from` file has an expected sha256");
      }
      if (holdsSecret && c.maxOutput !== undefined)
        refuse("maxOutput", "a command that holds a secret has only a tail");
    }),
  timeoutMs: z.number().int().positive(),
});
export type CommandPodStart = z.infer<typeof CommandPodStartShape>;

const commandRan = {
  stdout: z.string(),
  stderr: z.string(),
  /** The sha256 of each `from` file, as the Effector carried it. */
  files: z
    .array(z.strictObject({ to: z.string(), sha256: z.string().regex(/^[0-9a-f]{64}$/) }))
    .max(MAX_COMMAND_FILES)
    .optional(),
  /** The Worktree held edits that the command did not see. */
  dirty: z.boolean().optional(),
};
const Failed = z.literal(false);

/**
 * The output of a `command` in a Command pod. `stdout` and `stderr` are scrubbed, and then cut to the tail.
 *
 * - `exited` with `ok: true`: code 0. With `maxOutput`, `stdout` is whole, or `cut` is true, and the Orchestrator then
 *   gives `invalid`.
 * - `exited` with a `signal`: jr2 stopped it (`DELETE`), and `code` is there when the program caught the signal.
 * - `not-started`: the program did not run (no commit, a wrong sha256, a hard link, no such program). The reason is
 *   jr2's word. The Orchestrator gives it to the Machine as `exited` 127 with the reason in `stderr`, also with
 *   `tail: 0`.
 */
export const CommandPodOutputShape = z.union([
  z.strictObject({
    outcome: z.literal("exited"),
    ok: z.literal(true),
    code: z.literal(0),
    cut: z.boolean().optional(),
    ...commandRan,
  }),
  z.strictObject({
    outcome: z.literal("exited"),
    ok: Failed,
    code: z
      .number()
      .int()
      .refine((code) => code !== 0),
    ...commandRan,
  }),
  z.strictObject({
    outcome: z.literal("exited"),
    ok: Failed,
    signal: z.string().min(1),
    code: z.number().int().optional(),
    ...commandRan,
  }),
  z.strictObject({ outcome: z.literal("timeout"), ok: Failed, ...commandRan }),
  z.strictObject({ outcome: z.literal("killed"), ok: Failed, signal: z.string().min(1), ...commandRan }),
  z.strictObject({ outcome: z.literal("not-started"), ok: Failed, reason: z.string() }),
  z.strictObject({ outcome: z.literal("unknown"), reason: z.string() }),
]);
export type CommandPodOutput = z.infer<typeof CommandPodOutputShape>;

/** A string the Effector builds, as parts (the `text` template's wire form). */
export const TextShape = z.array(TextPartShape);

/** A secret the Effector holds, by name. */
export const SecretRefShape = z.strictObject({ secret: z.string() });

/** A Workflow's name as `jr2 run` names it (ADR-0071): a Machine's filename stem, or
 * `<wrapper>/<name>` for a named Chart. The Go side's `Validate` holds the same rule. */
export const WORKFLOW_NAME = /^[a-z0-9][a-z0-9-]*(\/[a-z0-9][a-z0-9-]*)?$/;

/** A dispatch target's origin: a scheme and a host — a DNS name or IPv4 address, or a bracketed
 * IPv6 address — a port when it is not the scheme's, and no path, query, fragment, userinfo or any
 * other character no origin has — the Effector appends the door's path (ADR-0071). The Go side's
 * `origin` is the same rule. */
export const ORIGIN = /^https?:\/\/(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)(:[0-9]{1,5})?$/;

/**
 * Which run started a run, and its place in the chain (ADR-0071): the caller's run and slot, the
 * caller's ledger row id (`effect`, the door's idempotency key), the dispatched run's depth — one
 * below its caller, stated by the caller and recorded as sent, so at least 1 — and, for a caller
 * on another Orchestrator, that Instance as opaque text.
 */
export const DispatchedByShape = z.strictObject({
  run: z.string(),
  slot: z.string(),
  effect: z.string(),
  depth: z.number().int().positive(),
  instance: z.string().optional(),
});

/**
 * A `dispatch` start (ADR-0071), which only the Instance Effector serves: a run of `workflow` on the
 * Orchestrator at `url` (its origin, one text part), the body `input` whole, the Instance token as a
 * bearer by name, `dispatchedBy` as the `jr2-dispatched-by` header — `instance` set, since the
 * caller is foreign by construction — `onBehalfOf` as the `jr2-on-behalf-of` header, `title` as the `jr2-title` header, and, with
 * `wait`, a poll of `GET /runs/<id>` until the run
 * ends or `timeoutMs` passes.
 *
 * `keyOnly` in place of `input`: a key-only ask, sent when the slot's schema refuses the body. The
 * Effector sends the `jr2-key-only` header and no body; the door answers the run under the key, or
 * `{ existing: false }`, which the Effector settles as `absent`. One of the two is set, never both.
 */
export const DispatchStartShape = z
  .strictObject({
    kind: z.literal("dispatch"),
    url: TextShape.refine(
      (parts) => parts.length === 1 && "text" in parts[0]! && ORIGIN.test(parts[0].text),
      "a dispatch url is one text part, an origin: http(s)://host[:port]",
    ),
    workflow: z.string().regex(WORKFLOW_NAME),
    input: z.record(z.string(), z.unknown()).optional(),
    keyOnly: z.literal(true).optional(),
    auth: z.strictObject({ bearer: SecretRefShape }),
    // Every id non-empty, as the door's header shape requires (http.ts): an empty one would be the
    // door's 400, which reads as a defect of the input. The effect is a ledger row id, the key. The Go
    // side's `validateDispatch` holds the same rule.
    dispatchedBy: DispatchedByShape.extend({
      run: z.string().min(1),
      slot: z.string().min(1),
      effect: z
        .string()
        .regex(/^[A-Za-z0-9._-]{1,128}$/)
        .refine((id) => id !== "." && id !== ".."),
      instance: z.string().min(1),
    }),
    wait: z.boolean(),
    timeoutMs: z.number().int().positive(),
    // The first Caller of the calling run's chain (ADR-0071, ADR-0078), sent as the
    // `jr2-on-behalf-of` header: printable ASCII, as a header value is, and at most what the door
    // takes. The other Instance records it and does not check it.
    onBehalfOf: z
      .string()
      .regex(/^[\x20-\x7e]{1,256}$/)
      .optional(),
    // The run's title (ADR-0009), as the value of the `jr2-title` header: percent-encoded here, and
    // sent as it is. 120 characters of at most 4 bytes, each byte 3 characters.
    title: z
      .string()
      .regex(/^[\x21-\x7e]{1,1440}$/)
      .optional(),
  })
  .refine(
    (req) => (req.input === undefined) !== (req.keyOnly === undefined),
    "a dispatch start carries its input, or keyOnly and no input",
  );
export type DispatchStartRequest = z.infer<typeof DispatchStartShape>;

/** An MCP server's name (ADR-0079), as the `mcp` block of `jr2.config.ts` keys it. The Go side's
 * `mcpServer` is the same rule. */
export const MCP_SERVER = /^[a-z][a-z0-9-]*$/;

/**
 * An `mcp` start (ADR-0067, ADR-0079), which only the Instance Effector serves: the server by its
 * name — the Effector reads its url and the name of its secret from `effector.json`, so neither is
 * on the wire — and one request: `call` a tool with its arguments, `read` a resource, or get a
 * `prompt` with its arguments. `timeoutMs` is the author's; absent, the server's `timeout` from
 * `effector.json` applies. `maxBody` bounds the answer's `text` and its `structured` value, at most
 * the bound of an http body.
 */
export const McpStartShape = z.strictObject({
  kind: z.literal("mcp"),
  mcp: z
    .strictObject({
      server: z.string().regex(MCP_SERVER),
      call: z.strictObject({ tool: z.string().min(1), arguments: z.record(z.string(), z.unknown()) }).optional(),
      read: z.strictObject({ uri: z.string().min(1) }).optional(),
      prompt: z.strictObject({ name: z.string().min(1), arguments: z.record(z.string(), z.string()) }).optional(),
    })
    .refine(
      (m) => [m.call, m.read, m.prompt].filter((x) => x !== undefined).length === 1,
      "an mcp start carries exactly one of call, read, prompt",
    ),
  timeoutMs: z.number().int().positive().optional(),
  maxBody: z.number().int().positive().max(MAX_HTTP_BODY_BYTES),
});
export type McpStartRequest = z.infer<typeof McpStartShape>;

/** Every start: the http kinds, a push, a command in a Command pod, a dispatch, an mcp request. */
export const StartRequestShape = z.union([
  HttpStartShape,
  PushStartShape,
  CommandPodStartShape,
  DispatchStartShape,
  McpStartShape,
]);
export type StartRequest = z.infer<typeof StartRequestShape>;

/** The most bytes of a start's body the Effector reads (its `maxRequestBody`). A longer body
 * cannot be verified, so the Effector refuses it as unsigned; the Orchestrator never sends one. */
export const MAX_START_BYTES = 4 << 20;

// --- The answers ---------------------------------------------------------------------------------

/** The `response` outcome: a status came back. The body is there when it is text, bounded and
 * scrubbed; a body that is not text is its size and content type only. `sha256` is there for a file body: the
 * sha256 of the bytes that were sent. */
export const HttpResponseShape = z.strictObject({
  outcome: z.literal("response"),
  status: z.number().int(),
  headers: z.record(z.string(), z.string()),
  contentType: z.string(),
  size: z.number().int().nonnegative(),
  body: z.string().optional(),
  truncated: z.boolean().optional(),
  sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});
export type HttpResponse = z.infer<typeof HttpResponseShape>;

/**
 * An `http` Effect's output on the wire. Every outcome is output (ADR-0067): `response`; `unreachable` (nothing
 * was sent); `refused` (the Effector refused it and sent nothing — a path segment that is empty or has a part `.`
 * or `..`, a query parameter that the url has, a file body with another sha256 than the expected one, a host no
 * Effect placed there names); `unknown` (it may have been sent, and no answer
 * came — or jr2 cannot tell, after a restart or a state exit).
 */
export const HttpOutputShape = z.union([
  HttpResponseShape,
  z.strictObject({ outcome: z.enum(["unreachable", "refused", "unknown"]), reason: z.string() }),
]);
export type HttpWireOutput = z.infer<typeof HttpOutputShape>;

/** The fields of each `http` output that has an answer, with an `output` schema and with none: all but the body. */
type HttpAnswer = Omit<HttpResponse, "outcome" | "body" | "truncated">;

/**
 * The output of an `http` Effect: what the `onDone` of its state gets as `event.output`. Every
 * outcome is output. A 4xx or 5xx status is output too. Route on `outcome`:
 *
 * - `response`: an answer came back. `status` is its HTTP status. `headers`, `contentType` and
 *   `size` tell about the body. `body` is there when the body is text: at most `maxBody` bytes
 *   (`truncated` is `true` when jr2 cut it). A body that is not text gives only its size and
 *   content type. jr2 replaces each value of an Effect secret that the Effector holds, and its
 *   usual encodings, with `[secret:<name>]`, in the body and the headers. `sha256` is there when
 *   the call sent a file: the sha256 of the bytes that were sent. With an `output` schema, an
 *   answer with a status of 200 to 299 has `value`, which the schema gave, and no `body`.
 * - `invalid`: only with an `output` schema. The status is 200 to 299, but the schema refused the
 *   body, the body is not JSON, or jr2 cut it. The call went out. The output has the status and the
 *   headers, and `reason` tells why. It has no `body`.
 * - `unreachable`: the call did not go out, for example because the name did not resolve, or the
 *   connection or TLS failed. `reason` tells why.
 * - `refused`: jr2 or the Effector refused the call, and nothing was sent. For example, a path
 *   segment that is empty or has a part `.` or `..` when it is split at each slash and each
 *   backslash, or a request that is too large. `reason` tells why.
 * - `unknown`: the call can have gone out, but no answer came, or the headers of the answer are longer
 *   than 1 MiB, or jr2 cannot tell after a restart.
 *   `reason` tells why. jr2 does not send it again unless it is marked `idempotent`.
 *
 * `passed(output)` is true for a `response` with a status of 200 to 299. The union is open
 * (`LaterOutcome`): give the rest a last arm with no guard.
 *
 * `T` is the type of `value`: what the `output` schema gives. It is `never` with no schema.
 *
 * @example
 * ```ts
 * import { fail, http, jr2Setup, passed } from "@jr2/orchestrator";
 *
 * export const machine = jr2Setup({
 *   actors: { health: http({ method: "GET", url: "https://app.example.com/healthz" }), fail: fail() },
 * }).createMachine({
 *   id: "health",
 *   initial: "checking",
 *   states: {
 *     checking: {
 *       invoke: {
 *         src: "health",
 *         onDone: [
 *           { guard: ({ event }) => passed(event.output), target: "healthy" },
 *           { target: "unhealthy" },
 *         ],
 *       },
 *     },
 *     healthy: { type: "final" },
 *     // Not a final state: the run ends `failed`, and `jr2 run` exits 1.
 *     unhealthy: { invoke: { src: "fail", input: { reason: "the app is not healthy" } } },
 *   },
 * });
 * ```
 *
 * @see docs/concepts/effects.md
 * @see docs/guides/run-a-command-or-call-a-url.md
 * @see docs/reference/decisions/0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md
 */
export type HttpOutput<T = never> =
  | ({ outcome: "response"; body?: string; truncated?: boolean } & HttpAnswer)
  | ([T] extends [never]
      ? never
      : ({ outcome: "response"; value: T } & HttpAnswer) | ({ outcome: "invalid"; reason: string } & HttpAnswer))
  | { outcome: "unreachable" | "refused" | "unknown"; reason: string }
  | LaterOutcome;

/**
 * A `push` Effect's output (ADR-0067). `pushed`: the published commit, its source (the Agent's
 * commit), what the remote held before, how the new commits were found after a signed push
 * (`ancestry | pair | cherry | force`), `unchanged` when the remote held it already, `newCommits`
 * (how many commits the published commit adds to what jr2 found held, the remote's branch and the
 * Repo cache; 0 when jr2 found the published commit already held, which the Agent reads in words,
 * menu.ts), `squashed` when the published
 * commit is one squashed commit (`signed | unsigned`; absent for signed copies; what the published
 * commit is, an earlier push's included, never only this push's options), and — when the published
 * commit is not the Agent's own — the published commits as a bundle for the sync. `rejected`: a
 * stage and git's words. `diverged`: the published commit is not in the Agent's history and
 * nothing paired it; nothing was pushed.
 */
export const PushOutputShape = z.union([
  z.strictObject({
    outcome: z.literal("pushed"),
    published: z.string(),
    source: z.string(),
    previous: z.string().optional(),
    via: z.string().optional(),
    unchanged: z.boolean().optional(),
    // Optional: a live Sandbox keeps the runtime it started with (ADR-0037), so its older Effector
    // sends no count after `jr2 up`. With no count the Harness makes no claim (menu.ts).
    newCommits: z.number().int().nonnegative().optional(),
    squashed: z.enum(["signed", "unsigned"]).optional(),
    bundle: z.string().optional(),
  }),
  z.strictObject({
    outcome: z.literal("rejected"),
    stage: z.string(),
    reason: z.string(),
    detail: z.string().optional(),
  }),
  z.strictObject({ outcome: z.literal("diverged"), reason: z.string(), published: z.string(), source: z.string() }),
  z.strictObject({ outcome: z.literal("unknown"), reason: z.string() }),
]);
/** @internal */
export type PushWireOutput = z.infer<typeof PushOutputShape>;

/**
 * A `dispatch` Effect's output on the wire (ADR-0071): its own outcome set. `settled.status` is the
 * callee's status as the door served it, in the store's words, and `output` the callee Machine's,
 * passed through scrubbed; `refused` is the door's status and its report, told from an http
 * `refused` (which has a `reason`) by its fields.
 */
export const DispatchOutputShape = z.discriminatedUnion("outcome", [
  z.strictObject({ outcome: z.literal("started"), run: z.string() }),
  z.strictObject({
    outcome: z.literal("settled"),
    run: z.string(),
    // The store's words (ADR-0025) and the timeout's `live`, as `DispatchOutput` types them for the
    // Machine: a door that serves another word (another Kit version) is a malformed answer, the
    // invoke's error, never a status the Machine's type does not name (ADR-0071).
    status: z.enum(["done", "failed", "error", "cancelled", "lost", "drifted", "live"]),
    output: z.unknown().optional(),
  }),
  z.strictObject({ outcome: z.literal("refused"), status: z.number().int(), report: z.array(z.string()) }),
  z.strictObject({ outcome: z.literal("unreachable"), reason: z.string() }),
  z.strictObject({ outcome: z.literal("unknown"), reason: z.string() }),
  // The answer to a key-only ask when no run has the key (ADR-0071): nothing was started. Wire
  // only: the driver makes it the invoke's error, the slot's schema refusal, and the Machine never
  // reads it.
  z.strictObject({ outcome: z.literal("absent") }),
]);
export type DispatchWireOutput = z.infer<typeof DispatchOutputShape>;

/**
 * An `mcp` Effect's output on the wire (ADR-0067, ADR-0079): `returned`, with `isError` for a call
 * alone; or a reason for `refused`, `unreachable`, `input-required` and `unknown`.
 */
export const McpOutputShape = z.union([
  z.strictObject({
    outcome: z.literal("returned"),
    isError: z.boolean().optional(),
    text: z.string(),
    structured: z.unknown().optional(),
    truncated: z.boolean().optional(),
  }),
  z.strictObject({
    outcome: z.enum(["refused", "unreachable", "input-required", "unknown"]),
    reason: z.string(),
  }),
]);
export type McpWireOutput = z.infer<typeof McpOutputShape>;

/** The outcomes that an `mcp` Effect gives besides `returned`. Each one has a `reason` in words. */
type McpNotReturned =
  | { outcome: "refused"; reason: string }
  | { outcome: "unreachable"; reason: string }
  | { outcome: "input-required"; reason: string }
  | { outcome: "unknown"; reason: string }
  | LaterOutcome;
/** The text of an answer of an MCP server, as jr2 keeps it with no `output` schema. `structured` is the data of the
 * answer, when it has some. `truncated` is `true` when jr2 cut the answer at `maxBody`. */
type McpText = { text: string; structured?: unknown; truncated?: boolean };
/** The outcome `invalid`: the server answered, and the `output` schema did not accept the answer. `reason` tells why. It is
 * `never` for an Effect with no `output` schema. */
type McpInvalid<T> = [T] extends [never] ? never : { outcome: "invalid"; reason: string };

/**
 * The output of an `mcp.call` Effect: what the `onDone` of its state gets as `event.output`. Every
 * outcome is output. Route on `outcome`:
 *
 * - `returned`: the server answered the call. `isError` is the tool's own `isError`: the tool ran
 *   and says that it failed. `text` joins the text of the result's content; a part that is not text
 *   is one line that names its type. `structured` is the result's `structuredContent`, when it has
 *   one. `text` and `structured` each have the byte bound of the Effect's `maxBody`: past it, jr2
 *   cuts `text`, drops `structured`, and sets `truncated`. With an `output` schema, a result that
 *   is not an error has `value`, which the schema gave, and no `text` and no `structured`.
 * - `invalid`: only with an `output` schema. The tool ran and gave a result that is not an error,
 *   but the schema refused it, its text is not JSON, or jr2 cut it. `reason` tells why.
 * - `refused`: the request did not run. The server answered an HTTP 3xx or 4xx status (a 401 or a
 *   403 included) at any step, the handshake too; it refused the handshake; or it answered the
 *   request with the JSON-RPC error `-32700`, `-32600`, `-32601` or `-32602`: a request that it
 *   could not read, an unknown method, an unknown tool, or bad arguments; or it answered a read with
 *   `-32002`: the resource does not exist. It is also the Effector's
 *   own refusal, with nothing sent: the server or its secret is not in its `effector.json`.
 * - `unreachable`: nothing of the request was sent: the name did not resolve, or the connection,
 *   TLS or the handshake failed otherwise (a 5xx, the timeout, an answer that is not MCP's, a
 *   revision of MCP that jr2 does not speak).
 * - `input-required`: the server asked for input, which jr2 does not give. After the error
 *   `-32042`, the tool did not run. After an `elicitation/create` request, which comes while the
 *   tool runs, the tool may have begun. jr2 does not send the request again: a Machine that
 *   invokes the Effect again after a Gate can run a part of the tool two times.
 * - `unknown`: the request was sent and no answer came (the timeout, a reset, a stream that ended
 *   first), or the server answered with a 5xx or another JSON-RPC error. The tool may have acted.
 *   jr2 does not send it again unless it is marked `idempotent`.
 *
 * jr2 replaces each value of an Effect secret that the Effector holds with `[secret:<name>]`, in
 * every string of the output. `passed(output)` is true for a result that is not an error. The union
 * is open ({@link LaterOutcome}): give the rest a last arm with no guard.
 *
 * `T` is the type of `value`: what the `output` schema gives. It is `never` with no schema.
 *
 * @see docs/concepts/effects.md
 * @see docs/reference/decisions/0079-an-agent-holds-mcp-tools-a-machine-calls-them-as-an-effect-and-the-machine-is-the-approval.md
 */
export type McpCallOutput<T = never> =
  | ([T] extends [never]
      ? { outcome: "returned"; isError: false } & McpText
      : { outcome: "returned"; isError: false; value: T })
  | ({ outcome: "returned"; isError: true } & McpText)
  | McpInvalid<T>
  | McpNotReturned;

/**
 * The output of an `mcp.read` or an `mcp.prompt` Effect. Its outcomes are those of
 * {@link McpCallOutput}, with no `isError`. For a read, `text` joins the text of the resource's
 * contents, and `structured` is the `contents` list: a blob is given only as its `mimeType` and its
 * size. For a prompt, `text` joins the text of the prompt's messages, and `structured` is the
 * `messages` list. Past the bound, `structured` is dropped and `truncated` is set.
 *
 * With an `output` schema, which only a read takes, `returned` has `value` and no `text` and no
 * `structured`. An answer that the schema refused, that is not JSON, or that was cut is `invalid`.
 *
 * `T` is the type of `value`: what the `output` schema gives. It is `never` with no schema.
 *
 * @see docs/concepts/effects.md
 */
export type McpReadOutput<T = never> =
  | ([T] extends [never] ? { outcome: "returned" } & McpText : { outcome: "returned"; value: T })
  | McpInvalid<T>
  | McpNotReturned;

/** The output of any `mcp` Effect: a call's, a read's or a prompt's. */
export type McpOutput<T = never> = McpCallOutput<T> | McpReadOutput<T>;

/** The replica that holds an Effect, and where to poll it. */
export const ReplicaShape = z.strictObject({ name: z.string(), address: z.string() });
export type Replica = z.infer<typeof ReplicaShape>;

/** Every answer of `/effects/<id>`. `dropped` answers `DELETE /effects/<id>/outcome`
 * alone: the outcome of an http or an mcp Effect is gone. */
export const EffectStateShape = z.strictObject({
  effect: z.string(),
  replica: ReplicaShape,
  state: z.enum(["running", "settled", "unknown", "dropped"]),
  /** The commit a push or a command runs against, read when it started: the
   * Orchestrator writes it to the ledger's intent row. */
  pinned: z.string().optional(),
  /** The run a dispatch started, once the door answered and while its wait runs: the Orchestrator
   * writes it to the ledger's intent row, so the caller names its callee during the wait (ADR-0071). */
  run: z.string().optional(),
  output: z
    .union([HttpOutputShape, PushOutputShape, CommandPodOutputShape, DispatchOutputShape, McpOutputShape])
    .optional(),
});
export type EffectState = z.infer<typeof EffectStateShape>;

/** A refusal's body: the reason, and the replica when it names one. */
export const RefusalShape = z.strictObject({ error: z.string(), replica: ReplicaShape.optional() });

// --- The routes of a pinned Script (ADR-0068, ADR-0090) ------------------------------------------
//
// Each program and each file call of a pinned Script runs in one Command pod with no secret, which the
// Effector of the Workspace drives. The routes are apart from `/effects/<id>`: the function of the
// Script runs in a script pod, so the Script itself is no Effect of the Effector.
//
//   POST   /scripts/<id>            ScriptOpenShape: take the Command pod and check out the commit
//   GET    /scripts/<id>            ScriptStateShape, a long poll
//   DELETE /scripts/<id>            the Script ended: kill each program and forget each call
//   POST   /scripts/<id>/calls/<n>  ScriptCallShape as a head, and bytes; a second one starts nothing
//   GET    /scripts/<id>/calls/<n>  ScriptCallStateShape as a head, and bytes, a long poll
//   DELETE /scripts/<id>/calls/<n>  forget the call; a program that still runs is killed first
//   GET    /scripts/<id>/calls/<n>/stream  what a program writes, while it runs (StreamShape)
//
// Each DELETE leaves a mark: a POST that comes after it starts nothing, and its answer is `unknown`. A call that is
// deleted holds none of the Effector's memory, so delete each one that was read. <n> is the number of the request on
// the wire of the function's pod (function-wire.ts), which has the same shapes for a program and a file call.
//
// <id> names ONE run of the Script, and it opens one time: a POST of an id that ended gives `ended`, also with the value
// of another Command object. So the first run has the id of the Effect, and each further run of an `idempotent` Script
// (ADR-0090) has the id of the Effect, a dot and the number of the run: `<effect>.2`, with a Command object of its own.
//
// A POST of a call gets 429, a refusal as JSON, above the bounds of one Script: MAX_PROGRAMS_AT_ONCE programs that did
// not end, and MAX_IN_FLIGHT_BYTES (function-wire.ts). Nothing starts and no number is taken, so send the same POST
// again later. A program counts for two times its `maxOutput` and a read for its `maxOutput`, with the bytes of the
// request, until they end; then a call counts for the bytes of its answer, until it is deleted. A call that is alone
// is never above. An id or a number that the Effector does not hold gets 404 with `unknown`.
//
// A HEAD AND BYTES: 4 bytes, the length of the head as an unsigned big-endian number; the head, which is
// JSON; and raw bytes to the end. The bytes of a program's request are its stdin, and those of a write the
// content. The bytes of a program's answer are its stdout and then its stderr, and those of a read's answer
// the content. So a program's output is never base64 and is no part of a JSON text, and the 4 MiB of
// MAX_START_BYTES stays the bound of each other route.
//
// The Go side is packages/custodian/internal/wire/script.go, and the fixtures are `script.*.json`.

/** The clone of a pinned Script in its Command pod, which is `$.cwd` there. packages/custodian/testdata/script-clone.json
 * holds the two sides equal. */
export const SCRIPT_CLONE = "/work/checkout";
/** The path of the routes of a pinned Script, before the id of its run. */
export const SCRIPTS_PATH = "/scripts/";
/** The most bytes of a head. */
export const MAX_SCRIPT_HEAD_BYTES = 1 << 20;
/** The bound of each of `stdout` and `stderr` of a program, and of a file, when a call states none. */
export const DEFAULT_PROGRAM_OUTPUT_BYTES = 1 << 20;
/** The most that one call can raise that bound to. It is also the most bytes of a stdin. */
export const MAX_PROGRAM_OUTPUT_BYTES = 16 << 20;
/** How many programs of one Script run at one time. */
export const MAX_PROGRAMS_AT_ONCE = 8;
/** The largest number of a call: the most requests of one Script. */
export const MAX_SCRIPT_CALLS = 10_000;
/** The most bytes of a path. */
export const MAX_SCRIPT_PATH_BYTES = 4096;

const noNul = (text: string): boolean => !text.includes("\0");
const ScriptPathShape = z
  .string()
  .min(1)
  .refine((p) => noNul(p) && Buffer.byteLength(p, "utf8") <= MAX_SCRIPT_PATH_BYTES, "a path is at most 4096 bytes");
const OutputBoundShape = z.number().int().min(1).max(MAX_PROGRAM_OUTPUT_BYTES);
const TimeoutShape = z.number().int().positive();

/** The body of `POST /scripts/<id>`: the Repo and the commit as a `command` start names them, and the
 * random value of the Command object. */
export const ScriptOpenShape = z.strictObject({
  repo: RepoRefShape,
  url: z.string().min(1),
  pin: z.string().regex(/^([0-9a-f]{40}|[0-9a-f]{64})$/),
  value: z.string().regex(COMMAND_VALUE_PATTERN),
  /** The bound on the wait for the pod and the checkout. */
  timeoutMs: TimeoutShape,
});
export type ScriptOpen = z.infer<typeof ScriptOpenShape>;

/** The state of a pinned Script at its Effector. `ended` and `unknown` have a reason. */
export const ScriptStateShape = z.strictObject({
  script: z.string(),
  state: z.enum(["opening", "ready", "ended", "unknown"]),
  reason: z.string().optional(),
});
export type ScriptState = z.infer<typeof ScriptStateShape>;

/** A program that a Script starts: the request of `$`. `cwd` is relative to the working directory of the
 * Script, or absolute; absent, it is that directory. `stdin`: the bytes are the stdin. In a Command pod, `cwd` and the
 * `path` of a file call are in the clone, in the `TMPDIR` of the programs or in `/tmp`, with their links resolved. */
export const ProgramCallShape = z.strictObject({
  call: z.literal("program"),
  argv: z
    .array(z.string().refine(noNul))
    .min(1)
    .refine((argv) => argv[0] !== "", "argv names a program"),
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().refine(noNul)).optional(),
  cwd: ScriptPathShape.optional(),
  stdin: z.boolean().optional(),
  timeoutMs: TimeoutShape,
  /** The bound of each of `stdout` and `stderr`. */
  maxOutput: OutputBoundShape,
});
export type ProgramCall = z.infer<typeof ProgramCallShape>;

/** A program or a file call of a Script. */
export const ScriptCallShape = z.discriminatedUnion("call", [
  ProgramCallShape,
  z.strictObject({ call: z.literal("read"), path: ScriptPathShape, maxOutput: OutputBoundShape }),
  z.strictObject({ call: z.literal("write"), path: ScriptPathShape }),
  z.strictObject({ call: z.literal("exists"), path: ScriptPathShape }),
]);
export type ScriptCall = z.infer<typeof ScriptCallShape>;

const CountShape = z.number().int().min(0).max(MAX_PROGRAM_OUTPUT_BYTES);
/** The bytes after the head are `stdout` bytes of the one and `stderr` bytes of the other. `cut`: one of
 * the two was longer than the bound, and it has only its first half and its last half of the bound. */
const written = { stdout: CountShape, stderr: CountShape, cut: z.boolean() };

/** How a program or a file call ended. `not-started`: the program did not start (it is not found, or its
 * folder is not there). Its reason is jr2's word, so it is apart from what a program wrote, and `$` gives it as
 * `exited` 127 with the reason in `stderr`. `failed` is a file call that could not be done: the code, such as `ENOENT`, and the words. */
export const ScriptAnswerShape = z.union([
  z.strictObject({ call: z.literal("program"), outcome: z.literal("exited"), code: z.number().int(), ...written }),
  z.strictObject({ call: z.literal("program"), outcome: z.literal("timeout"), ...written }),
  z.strictObject({ call: z.literal("program"), outcome: z.literal("killed"), signal: z.string(), ...written }),
  z.strictObject({ call: z.literal("program"), outcome: z.literal("not-started"), reason: z.string() }),
  z.strictObject({ call: z.literal("read"), size: CountShape }),
  z.strictObject({ call: z.literal("write") }),
  z.strictObject({ call: z.literal("exists"), exists: z.boolean() }),
  z.strictObject({ call: z.literal("failed"), error: z.string(), reason: z.string() }),
]);
export type ScriptAnswer = z.infer<typeof ScriptAnswerShape>;

/** The head of the answer of a call's routes. `unknown`: jr2 cannot tell how the call ended, so the Script
 * ends `unknown`. */
export const ScriptCallStateShape = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("running") }),
  z.strictObject({ state: z.literal("settled"), answer: ScriptAnswerShape }),
  z.strictObject({ state: z.literal("unknown"), reason: z.string() }),
]);
export type ScriptCallState = z.infer<typeof ScriptCallStateShape>;

// --- The `mac` check (POST /mac, ADR-0068, ADR-0078) ---------------------------------------------
//
// A Hook's `mac` verifier: the Orchestrator builds the bytes that the service signed, and the
// Instance Effector, which holds the secret, computes the HMAC over them and compares it with the
// signature in constant time. The answer is "match" or "no match", and nothing more: no HMAC and no
// secret ever comes back. The Orchestrator makes every check that needs no secret (the window)
// before it asks.

/** The HMAC algorithms of a `mac` check. */
export const MAC_ALGS = ["sha256", "sha1", "sha512"] as const;

/** A `mac` check: the NAME of the secret, the algorithm, the signed bytes and the signature, each
 * in base64. */
export const MacRequestShape = z.strictObject({
  // A secret's name, as the Effector reads it: a file under its secrets mount.
  secret: z
    .string()
    .regex(/^[A-Za-z0-9._-]{1,253}$/)
    .refine((name) => !name.startsWith("."), "a secret's name does not start with ."),
  alg: z.enum(MAC_ALGS),
  bytes: z.base64(),
  signature: z.base64(),
});
export type MacRequest = z.infer<typeof MacRequestShape>;

/** The answer to a `mac` check: whether the HMAC of the bytes with the secret is the signature. */
export const MacAnswerShape = z.strictObject({ match: z.boolean() });
export type MacAnswer = z.infer<typeof MacAnswerShape>;

/** The path of a `mac` check on the Instance Effector. */
export const MAC_PATH = "/mac";

/** The `mac` check, as the Hook's door asks it: `true` for a match. It rejects when no Effector can
 * answer, and the door then answers 503. */
export type HookMac = (req: {
  secret: string;
  alg: (typeof MAC_ALGS)[number];
  bytes: Uint8Array;
  signature: Uint8Array;
}) => Promise<boolean>;

/**
 * The `mac` check over the Instance Effector's mutual TLS (ADR-0068, ADR-0058): one replica, any
 * one, since each holds the same secrets. A replica that was never reached is passed over for the
 * next. A peer that does not prove the Effector's key gives no verdict.
 */
export function createMacClient(opts: { transport: EffectorTransport }): HookMac {
  const transport = provenTransport(opts.transport);
  return async ({ secret, alg, bytes, signature }) => {
    const body = JSON.stringify({
      secret,
      alg,
      bytes: Buffer.from(bytes).toString("base64"),
      signature: Buffer.from(signature).toString("base64"),
    } satisfies MacRequest);
    const addresses = shuffle(await transport.replicas().catch(notSent));
    if (addresses.length === 0) throw new EffectorNotSent("no Effector replica is serving");
    let last: unknown;
    for (const address of addresses) {
      let answer: RawAnswer;
      try {
        answer = await transport.send(address, "POST", MAC_PATH, { "content-type": "application/json" }, body);
      } catch (err) {
        if (isKeyRefusal(err)) {
          throw new EffectorForged(
            `the peer at ${address} did not prove the Effector's key, or refused the placement's key, on POST ${MAC_PATH}`,
            { cause: err },
          );
        }
        if (neverReached(err)) {
          last = err;
          continue;
        }
        throw err;
      }
      if (answer.status === 503) {
        last = new EffectorNotSent(`the Effector replica at ${address} is stopping`);
        continue;
      }
      if (answer.status !== 200) {
        const refusal = RefusalShape.safeParse(parseJson(answer.body));
        throw new Error(
          `the Effector answered a mac check with ${answer.status}: ${refusal.success ? refusal.data.error : "no reason"}`,
        );
      }
      const parsed = MacAnswerShape.safeParse(parseJson(answer.body));
      if (!parsed.success) throw new EffectorMalformed("the Effector's answer to a mac check is not the wire's shape");
      return parsed.data.match;
    }
    throw last instanceof EffectorNotSent
      ? last
      : new EffectorNotSent(`no Effector replica answered: ${(last as Error | undefined)?.message ?? "none"}`);
  };
}

// --- The transport -------------------------------------------------------------------------------

/** One raw exchange with one replica. */
export type RawAnswer = { status: number; headers: Record<string, string>; body: string };

/**
 * How the client reaches a placement's replicas — the seam the unit tests inject (ADR-0010): the
 * real ones dial each replica over mutual TLS; a test's answers in-process.
 */
export interface EffectorTransport {
  /** The transport itself proves both keys: the mutual TLS of ADR-0058. Every transport of an
   * Effector must; the client refuses one that does not. A peer that does not prove the pinned key
   * is a `KeyRefusal` of the transport, which the client reads as an answer that is not the
   * Effector's. */
  readonly proven: true;
  /** Every replica's address now (`host:port`). */
  replicas(signal?: AbortSignal): Promise<string[]>;
  /** One request to one replica. Rejects on a transport failure; a status is an answer. */
  send(
    address: string,
    method: "POST" | "GET" | "DELETE",
    path: string,
    headers: Record<string, string>,
    body: string,
    signal?: AbortSignal,
  ): Promise<RawAnswer>;
  /** The same for a body and an answer that are bytes: the calls of a pinned Script. */
  sendBytes(
    address: string,
    method: "POST" | "GET" | "DELETE",
    path: string,
    headers: Record<string, string>,
    body: string | Uint8Array<ArrayBuffer>,
    signal?: AbortSignal,
  ): Promise<{ status: number; bytes: Uint8Array }>;
}

/** The request certainly never reached a replica (no address, the connection was refused, the name
 * did not resolve), or the replica that got it refused to start it because it is stopping: sending
 * it again starts it at most once. */
export class EffectorNotSent extends Error {}

/** The Effector started nothing, because the answers that it holds and reads are at their bound (429, ADR-0068). The same
 * start can go out later. */
export class EffectorFull extends EffectorNotSent {}

/** The Effector refused the request as malformed (400): a jr2 or config defect, never retried. */
export class EffectorRefused extends Error {}

/** The client of jr2 threw before it dialed, because a value that jr2 gave it is wrong. Nothing left, and no Effector read
 * it. It is the same defect as a refusal, so each reader of `EffectorRefused` treats it so: never retried, never "may have
 * reached its Effector" (ADR-0067). */
export class EffectorCallDefect extends EffectorRefused {}

/** What the client throws in place of `err` when no Effector read the request, or `err`. */
export function effectorFault(err: unknown, address: string, what: string): unknown {
  // A peer that proves another key, or that refuses this side's key, is not the Effector:
  // nothing it sends is an outcome, and no retry changes the key it is checked with (ADR-0068).
  if (isKeyRefusal(err)) {
    return new EffectorForged(
      `the peer at ${address} did not prove the Effector's key, or refused the placement's key, on ${what}: ${(err as Error).message}`,
      { cause: err },
    );
  }
  if (isCallDefect(err)) {
    return new EffectorCallDefect(`jr2 could not make the request ${what}: ${(err as Error).message}`, { cause: err });
  }
  return err;
}

/** An answer that is not the Effector's: a peer that did not prove the Effector's key, or refused
 * the placement's. No retry changes the key it is checked with, so the Effect that gets one settles
 * `unknown` (ADR-0068). */
export class EffectorForged extends Error {}

/** An answer of a peer that proved the Effector's key that is not the wire's shape: a jr2 defect,
 * never an outcome, never retried. */
export class EffectorMalformed extends Error {}

/** The Effector's wire, as an Effect drives it. */
export interface EffectorPort {
  /** POST: start the Effect on some replica, or attach to it. Rejects with `EffectorNotSent` only
   * when no replica can have started it; any other rejection may follow a start. */
  start(id: string, req: StartRequest, signal: AbortSignal): Promise<EffectState>;
  /** GET on the replica that holds it: settled, still running after the hold, or `unknown`. */
  poll(replica: Replica, id: string, signal: AbortSignal): Promise<EffectState>;
  /** Ask every replica: the state of the one that holds it, or undefined when every replica
   * answered that it holds no such Effect. Rejects when a replica could not answer. */
  find(id: string, signal: AbortSignal): Promise<EffectState | undefined>;
  /** DELETE: stop a command of a Command pod whose state exited (ADR-0067), on the replica that holds
   * it — its state once stopped, or undefined when no replica holds it. Sent once to each replica,
   * on the mutual TLS like every request. A push, an http and an mcp Effect have no stop. */
  stop(id: string, signal: AbortSignal): Promise<EffectState | undefined>;
  /** DELETE of `/effects/<id>/outcome`: drop the outcome of an http, an mcp or a dispatch Effect that settled (ADR-0068). True: no
   * replica holds this id. False: it is in flight, and a replica keeps what it settles to. */
  drop(id: string, signal: AbortSignal): Promise<boolean>;
  /** The part of a command's stream at a position, after the long poll, on the replica that holds the command. `offset`
   * undefined: at the last position that a reader gave. Undefined: the replica does not hold it. */
  stream(
    replica: Replica,
    id: string,
    offset: number | undefined,
    signal: AbortSignal,
  ): Promise<StreamPart | undefined>;
}

// --- The stream of a program of a Command pod (ADR-0067, ADR-0068) ----------------------------------
//
//   GET /effects/<id>/stream?offset=<p>            that of a command, but not of one with `tail: 0`: 404
//   GET /scripts/<id>/calls/<n>/stream?offset=<p>  that of a program of a pinned Script
//
// The answer is a HEAD AND BYTES: StreamShape, and the scrubbed text of stdout and stderr in the order that they came.
// A position is a count of bytes of that text. An ask says that its reader has each byte before its position; one with no
// position gets the text from the largest position that a reader gave. The rules are in
// packages/custodian/internal/wire/stream.go, and the fixtures are `stream.*.json`.

/** The head of an answer of a stream. */
export const StreamShape = z
  .strictObject({
    next: z.number().int().nonnegative(),
    dropped: z.number().int().nonnegative().optional(),
    ended: z.boolean(),
  })
  .refine(({ next, dropped = 0 }) => dropped <= next, "dropped is a part of the bytes before next");

/** One part of a stream: its text, the position after it, how many bytes before it are lost, and whether it is the last. */
export type StreamPart = {
  readonly text: string;
  readonly next: number;
  readonly dropped: number;
  readonly ended: boolean;
};

/** The path of a stream, beneath the path of its command or of its call. */
export const streamPath = (of: string, offset: number | undefined): string =>
  `${of}/stream${offset === undefined ? "" : `?offset=${offset}`}`;

/** The part in the body of an answer to an ask at `offset`. */
export function streamPartOf(body: Uint8Array, offset: number | undefined): StreamPart {
  const read = readHeadAndBytes(body, MAX_SCRIPT_HEAD_BYTES);
  const parsed = "fault" in read ? undefined : StreamShape.safeParse(read.head);
  if ("fault" in read || parsed?.success !== true) {
    throw new EffectorMalformed("the Effector's part of a stream is not the wire's shape");
  }
  const { next, dropped = 0, ended } = parsed.data;
  if (offset !== undefined && next !== offset + dropped + read.bytes.length) {
    throw new EffectorMalformed("the Effector's part of a stream does not go on at the position of the ask");
  }
  const text = Buffer.from(read.bytes.buffer, read.bytes.byteOffset, read.bytes.length).toString("utf8");
  return { text, next, dropped, ended };
}

/** A transport that proves both keys, or a refusal: no Effector is reached by any other (ADR-0058). */
export function provenTransport(transport: EffectorTransport): EffectorTransport {
  if ((transport as { proven?: unknown }).proven !== true) {
    throw new Error("an Effector is reached only over a transport that proves both keys (ADR-0058, ADR-0068)");
  }
  return transport;
}

/** The client over a transport that proves both keys itself: the mutual TLS of ADR-0058. */
export function createEffectorClient(opts: { transport: EffectorTransport }): EffectorPort {
  const transport = provenTransport(opts.transport);

  const exchange = async (
    address: string,
    method: "POST" | "GET" | "DELETE",
    id: string,
    body: string,
    signal: AbortSignal,
    beneath = "",
  ): Promise<RawAnswer> => {
    const path = `/effects/${encodeURIComponent(id)}${beneath}`;
    try {
      return await transport.send(address, method, path, { "content-type": "application/json" }, body, signal);
    } catch (err) {
      throw effectorFault(err, address, `${method} ${path}`);
    }
  };
  const state = (answer: RawAnswer, what: string): EffectState => {
    const parsed = EffectStateShape.safeParse(parseJson(answer.body));
    if (!parsed.success) throw new EffectorMalformed(`the Effector's answer to ${what} is not the wire's shape`);
    return parsed.data;
  };
  const refusal = (answer: RawAnswer): string => {
    const parsed = RefusalShape.safeParse(parseJson(answer.body));
    return parsed.success ? parsed.data.error : `status ${answer.status}`;
  };

  const ask = async (address: string, id: string, signal: AbortSignal): Promise<EffectState> => {
    const answer = await exchange(address, "GET", id, "", signal);
    if (answer.status === 200 || answer.status === 404) return state(answer, "a poll");
    throw new Error(`the Effector at ${address} answered a poll with ${answer.status}: ${refusal(answer)}`);
  };

  return {
    start: async (id, req, signal) => {
      const body = JSON.stringify(req);
      const addresses = shuffle(
        await transport.replicas(signal).catch((err: unknown) => {
          // A placement whose key or address is not to be trusted is not "not sent": no retry mends it.
          if (err instanceof EffectorForged) throw err;
          return notSent(err);
        }),
      );
      if (addresses.length === 0) throw new EffectorNotSent("no Effector replica is serving");
      let last: unknown;
      for (const address of addresses) {
        let answer: RawAnswer;
        try {
          answer = await exchange(address, "POST", id, body, signal);
        } catch (err) {
          // A replica that was never reached is the one failure the next replica may follow.
          if (err instanceof EffectorNotSent || (!signal.aborted && neverReached(err))) {
            last = err;
            continue;
          }
          throw err;
        }
        if (answer.status === 202 || answer.status === 200) return state(answer, "a start");
        if (answer.status === 503) {
          // A stopping replica started nothing: another may take it.
          last = new EffectorNotSent(`the Effector replica at ${address} is stopping`);
          continue;
        }
        if (answer.status === 429) {
          last = new EffectorFull(refusal(answer));
          continue;
        }
        if (answer.status === 400) throw new EffectorRefused(`the Effector refused the request: ${refusal(answer)}`);
        throw new Error(`the Effector answered a start with ${answer.status}: ${refusal(answer)}`);
      }
      throw last instanceof EffectorNotSent
        ? last
        : new EffectorNotSent(`no Effector replica took it: ${(last as Error | undefined)?.message ?? "none"}`);
    },
    poll: (replica, id, signal) => ask(replica.address, id, signal),
    find: async (id, signal) => {
      const addresses = await transport.replicas(signal);
      const states = await Promise.all(addresses.map((address) => ask(address, id, signal)));
      return states.find((s) => s.state !== "unknown");
    },
    stop: async (id, signal) => {
      for (const address of await transport.replicas(signal)) {
        const answer = await exchange(address, "DELETE", id, "", signal);
        if (answer.status === 404) continue;
        if (answer.status === 200) return state(answer, "a stop");
        throw new Error(`the Effector at ${address} answered a stop with ${answer.status}: ${refusal(answer)}`);
      }
      return undefined;
    },
    drop: async (id, signal) => {
      for (const address of await transport.replicas(signal)) {
        const answer = await exchange(address, "DELETE", id, "", signal, "/outcome");
        if (answer.status === 404) continue;
        if (answer.status === 405) return false;
        if (answer.status === 200 && state(answer, "a drop").state === "dropped") return true;
        throw new Error(`the Effector at ${address} answered a drop with ${answer.status}: ${refusal(answer)}`);
      }
      return true;
    },
    stream: async ({ address }, id, offset, signal) => {
      const path = streamPath(`/effects/${encodeURIComponent(id)}`, offset);
      const answer = await transport
        .sendBytes(address, "GET", path, { "content-type": "application/json" }, "", signal)
        .catch((err: unknown) => {
          throw effectorFault(err, address, `GET ${path}`);
        });
      if (answer.status === 200) return streamPartOf(answer.bytes, offset);
      if (answer.status === 404) return undefined;
      const said = `answered GET ${path} with ${answer.status}`;
      if (answer.status === 400) throw new EffectorRefused(`the Effector ${said}`);
      throw new Error(`the Effector at ${address} ${said}`);
    },
  };
}

/** A transport rejection that certainly never reached the replica becomes `EffectorNotSent`. */
function notSent(err: unknown): never {
  throw new EffectorNotSent(`the Effector's replicas could not be listed: ${(err as Error)?.message ?? err}`, {
    cause: err,
  });
}

/** Errnos that mean no connection was ever made (the same reading as the Harness client's). */
const NEVER_REACHED_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"]);

export function neverReached(err: unknown, depth = 0): boolean {
  if (depth > 4 || typeof err !== "object" || err === null) return false;
  const { code, syscall, cause, errors } = err as {
    code?: unknown;
    syscall?: unknown;
    cause?: unknown;
    errors?: unknown;
  };
  if (syscall === "connect" || syscall === "getaddrinfo") return true;
  if (typeof code === "string" && (code === "UND_ERR_CONNECT_TIMEOUT" || NEVER_REACHED_CODES.has(code))) return true;
  if (Array.isArray(errors) && errors.some((nested) => neverReached(nested, depth + 1))) return true;
  return neverReached(cause, depth + 1);
}

export function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

function shuffle<T>(items: T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

// --- The mutual TLS to an Effector (ADR-0058, ADR-0068) --------------------------------------------

/** The port of an Effector where the Orchestrator dials it, with mutual TLS: the Effector of a
 * Custodian, and the Instance Effector in the Instance Custodian. */
export const EFFECTOR_TLS_PORT = 8444;

/** The most bytes of one answer of an Effector that are read. An outcome is bounded by the
 * Effector (a body by `maxBody`, a tail by its bound); a push's bundle is the largest part. */
export const MAX_EFFECTOR_ANSWER_BYTES = 64 << 20;

export type PinnedEffectorOptions = {
  /** The placement's key pair (`placementKey`): the client certificate. */
  own: KeyCert;
  /** The Custodian's address, read for each request: the status of the Workspace object. */
  address: () => string | undefined;
  /** The Effector's public key (raw 32 bytes, base64), read for each connection: the status of the
   * Workspace object. Absent: each request is a `KeyRefusal`, before any connection. */
  effectorKey: () => string | undefined;
  /** Makes the TCP connection. Injectable for socket-free tests. */
  connect?: (host: string, port: number) => Duplex;
  /** The `fetch` of each request. Injectable for tests. Default: `pinnedFetch` with the two keys. */
  fetch?: typeof globalThis.fetch;
};

/**
 * The transport to the Effector of a Sandbox's Custodian: one replica, the Custodian's address on
 * `EFFECTOR_TLS_PORT`, over the mutual TLS of the placement (ADR-0058). Each request dials the
 * address that the status gives NOW, whatever address an answer names: an answer's `replica` is
 * the Effector's word, and the Orchestrator dials no address that a peer chose. An address that
 * is not an IP address, or none, is an `EffectorForged`: the status no longer shows a pair that the
 * Orchestrator trusts (ADR-0021), and no retry mends that.
 */
export function pinnedEffectorTransport(opts: PinnedEffectorOptions): EffectorTransport {
  const fetchImpl =
    opts.fetch ??
    pinnedFetch({
      own: opts.own,
      peerKey: () => opts.effectorKey() ?? "",
      noTicket: true,
      ...(opts.connect ? { connect: opts.connect } : {}),
    });
  const where = (): string => {
    const address = opts.address();
    if (address === undefined || isIP(address) === 0) {
      throw new EffectorForged(
        "the status of the Workspace object gives no address of a Custodian that the Orchestrator trusts (ADR-0058)",
      );
    }
    return `${address.includes(":") ? `[${address}]` : address}:${EFFECTOR_TLS_PORT}`;
  };
  // The address of an answer is never read: each request goes to the one that the status gives now.
  return transportOver(
    async () => [where()],
    (_address, path) => fetchTo(fetchImpl, `https://${where()}${path}`),
  );
}

type Send = (init: RequestInit) => Promise<Response>;
const fetchTo =
  (fetchImpl: typeof globalThis.fetch, url: string): Send =>
  (init) =>
    fetchImpl(url, init);

/** The two forms of a request on one way to a replica. */
function transportOver(
  replicas: () => Promise<string[]>,
  to: (address: string, path: string) => Send,
): EffectorTransport {
  const request = async (
    ...[address, method, path, headers, body, signal]: Parameters<EffectorTransport["sendBytes"]>
  ): Promise<{ res: Response; bytes: Uint8Array }> => {
    const res = await to(
      address,
      path,
    )({
      method,
      headers,
      ...(method === "POST" ? { body } : {}),
      ...(signal ? { signal } : {}),
    });
    const bytes = await readAnswer(res.body, MAX_EFFECTOR_ANSWER_BYTES, signal ? { signal } : {});
    if (bytes === undefined) {
      throw new EffectorMalformed(`the Effector's answer is longer than ${MAX_EFFECTOR_ANSWER_BYTES} bytes`);
    }
    return { res, bytes };
  };
  return {
    proven: true,
    replicas,
    send: async (...args) => {
      const { res, bytes } = await request(...args);
      const headers: Record<string, string> = {};
      res.headers.forEach((value, name) => {
        headers[name.toLowerCase()] = value;
      });
      return {
        status: res.status,
        headers,
        body: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).toString(),
      };
    },
    sendBytes: async (...args) => {
      const { res, bytes } = await request(...args);
      return { status: res.status, bytes };
    },
  };
}

export type InstanceEffectorOptions = {
  /** The Instance's placement key pair (`placementKey(signingKey, "instance")`): the client
   * certificate. `jr2 up` gives its public key to the Instance Custodian's `effector` container as
   * its JR2_ORCHESTRATOR_KEY. */
  own: KeyCert;
  /** The Instance Effector's public key (raw 32 bytes, base64), which `jr2 up` gives the
   * Orchestrator (JR2_INSTANCE_EFFECTOR_KEY). A value that is not such a key is refused here. */
  effectorKey: string;
  /** The Instance Custodian's Service, `host:port` (default `jr2-custodian-instance.<ns>.svc:8444`):
   * the one address of the Instance Effector. */
  address: string;
  /** Makes the TCP connection. Injectable for socket-free tests. */
  connect?: (host: string, port: number) => Duplex;
  /** The `fetch` of each request. Injectable for tests. Default: `pinnedFetch` with the two keys. */
  fetch?: typeof globalThis.fetch;
};

/**
 * The transport to the Instance Effector (ADR-0068, ADR-0058): the `effector` container of the
 * Instance Custodian, which is one pod of one replica, at the Custodian's Service on
 * `EFFECTOR_TLS_PORT`, over the mutual TLS of the Instance's placement. So it has one address. A
 * request goes only to that address: the `replica` of an answer is the Effector's word, and an
 * address that a peer named is not dialed — that request certainly never left
 * (`syscall: "connect"`). During a rollout of the Custodian a start waits for the new Effector,
 * within the Effect's timeout (ADR-0068).
 */
export function instanceEffectorTransport(opts: InstanceEffectorOptions): EffectorTransport {
  const cut = opts.address.lastIndexOf(":");
  const host = cut > 0 ? opts.address.slice(0, cut) : "";
  const port = cut > 0 ? opts.address.slice(cut + 1) : "";
  if (host === "" || !/^[0-9]{1,5}$/.test(port)) {
    throw new Error(`the Instance Effector's address ${JSON.stringify(opts.address)} is not host:port`);
  }
  if (parseRawKey(opts.effectorKey) === undefined) {
    throw new Error(
      "the Instance Effector's key (JR2_INSTANCE_EFFECTOR_KEY) is not the base64 of a raw Ed25519 public key (ADR-0058)",
    );
  }
  const address = `${host}:${port}`;
  const fetchImpl =
    opts.fetch ??
    pinnedFetch({
      own: opts.own,
      peerKey: opts.effectorKey,
      noTicket: true,
      ...(opts.connect ? { connect: opts.connect } : {}),
    });
  return transportOver(
    async () => [address],
    (to, path) => {
      if (to !== address) {
        throw Object.assign(new Error(`${to} is not the Instance Effector's address ${address}`), {
          syscall: "connect",
        });
      }
      return fetchTo(fetchImpl, `https://${address}${path}`);
    },
  );
}

// --- Where a placement's Effector is, and its client ---------------------------------------------

/** Which Effector an Effect asks for: the Instance Effector, or the Effector of one
 * Workspace's Sandbox (ADR-0067). */
export type EffectorPlacement = "instance" | { sandbox: string };

/**
 * Where a placement's Effector is, as the host knows it (ADR-0068). The Instance Effector: its
 * Service and the key its wire is signed with. The Effector of a Sandbox's Custodian: `transport`,
 * the mutual TLS to the Custodian's address with the key that the status of the Workspace object
 * gives (ADR-0058), and no signing key. `missing`: the host knows the placement, and the status
 * gives no address or no Effector key for it now, so nothing can be sent: the Effect faults, with
 * no retry (ADR-0067: "no Effector to send to"). `unknown`: the host has not read the status yet,
 * so nothing is missing: the Effect asks again, under a bound (ADR-0021).
 */
export type EffectorTarget = {
  placement: "instance" | "sandbox";
  /** Where the placement is, for the messages: a Service's `host:port`, or a Custodian's. */
  service: string;
  /** The mutual TLS to its replicas (ADR-0058). Absent only with `missing` or `unknown`. */
  transport?: EffectorTransport;
  missing?: string;
  unknown?: string;
};
/** The mutual TLS of a target. One with no transport can send nothing: each request rejects, before any connection, with
 * why. */
export function transportOf(target: EffectorTarget): EffectorTransport {
  if (target.transport !== undefined) return target.transport;
  const none = async (): Promise<never> => {
    throw new EffectorNotSent(target.missing ?? target.unknown ?? `the Effector at ${target.service} has no wire`);
  };
  return { proven: true, replicas: none, send: none, sendBytes: none };
}
/** The client of a target, over its mutual TLS. */
export const effectorClientOf = (target: EffectorTarget): EffectorPort =>
  createEffectorClient({ transport: transportOf(target) });
export type EffectorPortFactory = (target: EffectorTarget) => EffectorPort;
