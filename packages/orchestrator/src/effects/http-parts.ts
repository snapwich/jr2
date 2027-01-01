// The definition of an `http` Effect (ADR-0067, ADR-0068), as plain data: how an author names a secret
// (`secret`, `text`, `bearer`, `basic`) and a Worktree file (`file`), the parts that `jr2 up` reads off
// a definition without running anything (`httpParts`), and the wire request of one run.
//
// It runs nothing. http-effect.ts has the actor of the Instance Effector's calls, sandbox-effect.ts has
// the actor of a file body, and both build on this module, so neither needs the other's.

import {
  HTTP_METHODS,
  isEffectHeader,
  type TextPart,
  type HttpMethod,
  type HttpOutput,
  type HttpWireOutput,
  type WireAuth,
  type HttpStartRequest,
  type WireBody,
} from "./effector-wire.ts";
import { open } from "../turns/open.ts";
import type { z } from "zod";
import {
  INVALID,
  type Duration,
  type EffectLogic,
  type HttpParts,
  type OnlyReads,
  type OpenHttpParts,
} from "./effect.ts";
import {
  authorMaxBody,
  marksOf,
  maxBodyOf,
  outputMark,
  parseText,
  stateBounds,
  type AnswerBounds,
  type Parsed,
} from "./output-schema.ts";
import type { AnyWorktreePath } from "./worktree.ts";
import { openPartsOf, openEffectLogic, effectBindingShape } from "./open-effect.ts";

// --- Naming a secret -----------------------------------------------------------------------------

// Naming it in an Effect is what places it in that Effect's Effector (ADR-0068). On the wire it is
// a name.
/** What `secret("name")` gives: an Effect secret, by its name in the `secrets` list of
 * `jr2.config.ts`. Put it in an Effect's `auth`, a header, a `text` or a command's `secrets`. Its
 * `.path` is the path of a file that holds the value. The value stays in the Effector, so the
 * Machine and the Agent never see it. */
export type Secret = { readonly secret: string; readonly path: { readonly secret: string; readonly path: true } };

/** What the `text` template gives: a string of literal text and Effect secrets, in order. The
 * Effector builds the string, so the Machine never sees the value of a secret. */
export type Text = { readonly text: readonly TextPart[] };

declare const openSecretMark: unique symbol;
/** The TYPE half of an Open secret (ADR-0054): whatever carries `secret(open)` — the secret, its
 * `.path`, a `text` or a `basic` pair holding it, a `bearer` of it — carries this mark, so the
 * Effect's constructor states the Open part "secret" and `customize()` offers `{ secret }`.
 * Phantom.
 *
 * @internal
 */
export type OpenSecretMark = { readonly [openSecretMark]: true };

/** A secret bound to a name, never `secret(open)`. Where a definition's Open part is a whole that
 * holds a secret — a dispatch's target (ADR-0071) — the secret is bound with it, to a name, so the
 * mark `secret(open)` carries may not be present. One type for the definition and the binding. */
export type NamedSecret = Secret & { readonly [K in keyof OpenSecretMark]?: never };

/** `secret(open)`: a secret a packaged Machine names in its auth, a header or a command's `secrets`, and
 * leaves for its composer to name (ADR-0054). */
export type OpenSecret = {
  readonly secret: string;
  readonly path: { readonly secret: string; readonly path: true } & OpenSecretMark;
} & OpenSecretMark;

/** The name an Open secret stands under in a definition's plain data until `customize()` binds it.
 * `@` is no character of a secret's name, so it can never be one; an Effect that still holds it
 * runs nothing (open-effect.ts). */
export const OPEN_SECRET = "@open";

const SECRET_NAME = /^[A-Za-z0-9._-]{1,253}$/;

/** Each `secret(open)` a definition names, by every object that stands for it — the secret, its
 * `.path`, a `text` part built from it — so a definition that names one Open secret in two places
 * (a value and its `.path`) is told from one that names two. */
const openSecretOf = new WeakMap<object, object>();

/**
 * Name an Effect secret: `secret("jira")`. The name is the `name` of an entry in the `secrets`
 * list of `jr2.config.ts`. The Effector reads the value and puts it into the call, or into the
 * Command pod of a `command`. The Agent never reads it, and the Orchestrator never holds it.
 *
 * Use it in `bearer`, `basic` or `text`, or in the `secrets` of a `command`. In `secrets`,
 * `secret("x")` gives the value, and `secret("x").path` gives the path of a file that holds the
 * value. A `command` can also have it in the `text` of a file of its `files`.
 *
 * `secret(open)` leaves the name to the composer of a packaged Machine, who binds it one time:
 * `customize(machine, { effects: { <slot>: { secret: "<name>" } } })`. An Effect can have one Open
 * secret, in its `auth`, a header or its `secrets`. A url cannot have one: leave the whole url Open
 * (`url: open`) instead.
 *
 * It refuses, when you call it:
 * - a name that is not letters, digits, `.`, `_` and `-`, that starts with `.`, or that is longer
 *   than 253 characters: `secret("<name>"): a secret's name is letters, digits, ".", "_" and "-",
 *   and does not start with "." — it is the file the Effector reads it from (ADR-0068)`
 * - an Effect that names `secret(open)` in two places that are two secrets: `an Effect takes one
 *   Open secret — it names secret(open) in two places that are two secrets; name one secret(open)
 *   and use it in each place, or name the others with secret("<name>") (ADR-0054)`
 * - `secret(open)` in a url: ``secret(open) in a url: a url's secret is not an Open part — leave
 *   the whole url Open (`url: open`) and let the composer bind it with its secret in its path
 *   (ADR-0054)``
 *
 * And at `jr2 up`:
 * - a name that the `secrets` list does not have: ``workflow "<workflow>": the <kind> Effect
 *   "<slot>" names secret("<name>"), which the `secrets` list does not hold — add it: secrets: [{
 *   name: "<name>", value: process.env.<NAME> }] (ADR-0068)``
 * - a value of fewer than 8 characters: `secrets[<i>] (<name>) is an Effect secret shorter than 8
 *   characters — the Effector replaces every match of a secret in what it returns, and a value
 *   this short would match ordinary text. Use the whole credential; the value itself is not shown
 *   (ADR-0068)`
 *
 * @param name - The name of an entry in the `secrets` list.
 * @returns The Effect secret, for an Effect. Its `.path` names the file of the secret, for the
 *   `secrets` of a `command`.
 *
 * @example
 * ```ts
 * import {
 *   command,
 *   fail,
 *   isReady,
 *   jr2Setup,
 *   secret,
 *   workspace,
 *   worktree,
 *   type Workspaced,
 * } from "@jr2/orchestrator";
 *
 * type Input = Workspaced<{}, "app">;
 *
 * const deployTree = (context: Input) => `${context.workspace.repos.app}/deploy` as const;
 *
 * const body = jr2Setup({
 *   types: {} as { context: Input; input: Input },
 *   actors: {
 *     cut: worktree(),
 *     // The command reads the file at $KUBECONFIG. The Agent does not read the secret.
 *     deploy: command(["kubectl", "apply", "-f", "k8s/"], {
 *       secrets: { KUBECONFIG: secret("kube").path },
 *     }),
 *     fail: fail(),
 *   },
 * }).createMachine({
 *   id: "deploy",
 *   context: ({ input }) => input,
 *   on: { "workspace.lost": ".lost" },
 *   initial: "cutting",
 *   states: {
 *     cutting: {
 *       invoke: {
 *         src: "cut",
 *         input: ({ context }) => ({ path: deployTree(context), branch: "deploy" }),
 *         onDone: [{ guard: ({ event }) => isReady(event.output), target: "deploying" }, { target: "notCut" }],
 *       },
 *     },
 *     deploying: {
 *       invoke: { src: "deploy", input: ({ context }) => ({ worktree: deployTree(context) }), onDone: "done" },
 *     },
 *     done: { type: "final" },
 *     notCut: { invoke: { src: "fail", input: { reason: "the Worktree was not cut" } } },
 *     lost: { invoke: { src: "fail", input: { reason: "the Sandbox is gone" } } },
 *   },
 * });
 *
 * export const machine = workspace(body, {
 *   repos: { app: { url: "https://github.com/you/app.git" } },
 * });
 * ```
 *
 * @see docs/concepts/secrets-and-trust.md
 * @see docs/guides/run-a-command-or-call-a-url.md
 * @see docs/reference/decisions/0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md
 * @see docs/reference/decisions/0054-the-kit-ships-machines-and-a-shipped-machine-leaves-its-parts-open.md
 */
export function secret(name: string): Secret;
/**
 * Leave an Effect secret Open: `secret(open)`, in a Machine that you publish as a package. The
 * composer binds its name one time: `customize(machine, { effects: { <slot>: { secret: "<name>"
 * } } })`. {@link secret} tells the rest, and what it refuses.
 *
 * @param name - `open`.
 * @returns The Open secret, for an Effect. Its `.path` names the file of the secret, for the
 *   `secrets` of a `command`.
 *
 * @see docs/concepts/secrets-and-trust.md
 * @see docs/guides/bind-open-parts.md
 * @see docs/reference/decisions/0054-the-kit-ships-machines-and-a-shipped-machine-leaves-its-parts-open.md
 */
export function secret(name: typeof open): OpenSecret;
export function secret(name: string | typeof open): Secret | OpenSecret {
  if ((name as unknown) === open) {
    // An Open secret (ADR-0054): the composer binds its name once, with `customize()`'s
    // `{ effects: { <slot>: { secret: "<name>" } } }`. Its plain data names `OPEN_SECRET` until then.
    const s = { secret: OPEN_SECRET } as OpenSecret;
    const path = Object.freeze({ secret: OPEN_SECRET, path: true as const });
    Object.defineProperty(s, "path", { value: path, enumerable: false });
    openSecretOf.set(s, s);
    openSecretOf.set(path, s);
    return s;
  }
  if (typeof name !== "string" || !SECRET_NAME.test(name) || name.startsWith(".")) {
    throw new Error(
      `secret("${String(name)}"): a secret's name is letters, digits, ".", "_" and "-", and does not start with "." — ` +
        "it is the file the Effector reads it from (ADR-0068)",
    );
  }
  // `.path` names the secret's FILE in the Command pod's own mount, for a command's `secrets`
  // (ADR-0067): `secrets: { KUBECONFIG: secret("kube").path }`. Not enumerable, so a definition's plain
  // data never carries it.
  const s = { secret: name } as Secret;
  Object.defineProperty(s, "path", { value: Object.freeze({ secret: name, path: true as const }), enumerable: false });
  return s;
}

/**
 * What a value that may hold `secret(open)` gives: marked when it does.
 *
 * @internal
 */
type MarkedIf<V, T> = [Extract<V, OpenSecretMark>] extends [never] ? T : T & OpenSecretMark;

/** The values of a record type, or never. */
type ValuesOf<R> = R extends Readonly<Record<string, infer V>> ? V : never;

/** "secret" when one of these values holds `secret(open)`, else never: the Open part it states. */
export type OpenSecretIn<V> = [Extract<V, OpenSecretMark>] extends [never] ? never : "secret";

/** The Open parts an http definition's types state (ADR-0054): its url, when it is `open`, and its
 * secret, when its auth or a header holds `secret(open)`.
 *
 * @internal
 */
export type HttpOpenParts<U, A, H> = (U extends typeof open ? "url" : never) | OpenSecretIn<A | ValuesOf<H>>;

/** A secret's wire part: `{ secret: name }` — for an Open secret, a part that stands for it. */
function partOf(s: Secret): TextPart {
  const part = { secret: s.secret };
  const owner = openSecretOf.get(s);
  if (owner) openSecretOf.set(part, owner);
  return part;
}

/**
 * Make a string from literal text and Effect secrets, as a tagged template:
 * `` text`Token ${secret("x")}` ``. For an `http` Effect, the Effector puts in the value of each
 * secret when it makes the call. Use it for a url with a secret in its path, or for a header value. Use it also for
 * `auth`, where it is the whole `Authorization` header, or for a part of `basic`. In a `command`, use
 * it for the `text` of a file of `files`: jr2 puts in the value when it writes the file in the Command
 * pod.
 *
 * It refuses a `${…}` that is not a `secret(...)` or a string: `` text`…`: a value is a
 * secret("name") or a string, got <value> ``.
 *
 * @param strings - The literal text of the template.
 * @param values - The `${…}` values, each a `secret(...)` or a string.
 * @returns The string, which the Effector makes.
 *
 * @example
 * ```ts
 * import { http, jr2Setup, secret, text } from "@jr2/orchestrator";
 *
 * export const machine = jr2Setup({
 *   actors: {
 *     notify: http({
 *       method: "POST",
 *       url: text`https://api.telegram.org/bot${secret("telegram")}/sendMessage`,
 *       headers: { "x-run-source": text`jr2` },
 *       request: () => ({ json: { chat_id: "12345", text: "The run is done." } }),
 *     }),
 *   },
 * }).createMachine({
 *   id: "notify",
 *   initial: "notifying",
 *   states: {
 *     notifying: { invoke: { src: "notify", onDone: "done" } },
 *     done: { type: "final" },
 *   },
 * });
 * ```
 *
 * @see docs/guides/run-a-command-or-call-a-url.md
 * @see docs/concepts/secrets-and-trust.md
 * @see docs/reference/decisions/0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md
 */
export function text<const V extends Array<Secret | OpenSecret | string>>(
  strings: TemplateStringsArray,
  ...values: V
): MarkedIf<V[number], Text>;
export function text(strings: TemplateStringsArray, ...values: Array<Secret | string>): Text {
  const parts: TextPart[] = [];
  const push = (s: string): void => {
    if (s === "") return;
    const last = parts.at(-1);
    if (last && "text" in last) parts[parts.length - 1] = { text: last.text + s };
    else parts.push({ text: s });
  };
  strings.forEach((s, i) => {
    push(s);
    if (i >= values.length) return;
    const v = values[i];
    if (typeof v === "string") push(v);
    else if (isSecret(v)) parts.push(partOf(v));
    else throw new Error(`text\`…\`: a value is a secret("name") or a string, got ${JSON.stringify(v)}`);
  });
  return { text: parts };
}

/**
 * Make the `auth` of an `http` Effect that sends `Authorization: Bearer <value>`, with the value
 * of an Effect secret. In a packaged Machine, the secret can be `secret(open)`.
 *
 * It refuses a value that is not a secret: `bearer(…) takes a secret("name")`.
 *
 * @param s - The secret: `secret("name")`, or `secret(open)`.
 * @returns The `auth` of an `http` Effect.
 *
 * @example
 * ```ts
 * import { bearer, http, jr2Setup, secret } from "@jr2/orchestrator";
 *
 * export const machine = jr2Setup({
 *   actors: {
 *     status: http({
 *       method: "GET",
 *       url: "https://api.github.com/repos/you/app",
 *       auth: bearer(secret("github")),
 *     }),
 *   },
 * }).createMachine({
 *   id: "status",
 *   initial: "reading",
 *   states: {
 *     reading: { invoke: { src: "status", onDone: "done" } },
 *     done: { type: "final" },
 *   },
 * });
 * ```
 *
 * @see docs/guides/run-a-command-or-call-a-url.md
 * @see docs/concepts/secrets-and-trust.md
 * @see docs/reference/decisions/0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md
 * @see docs/reference/decisions/0054-the-kit-ships-machines-and-a-shipped-machine-leaves-its-parts-open.md
 */
export function bearer<const S extends Secret>(s: S): MarkedIf<S, { readonly bearer: Secret }>;
export function bearer(s: Secret): { readonly bearer: Secret } {
  if (!isSecret(s)) throw new Error('bearer(…) takes a secret("name")');
  return { bearer: s };
}

/**
 * Make the `auth` of an `http` Effect that sends `Authorization: Basic <value>`, where the value
 * is the base64 of `user:password`. The Effector puts in the value of each secret. In an `http`
 * whose body is a Worktree file, which runs in the Workspace's Effector, the Custodian puts in the
 * password's value: there the user must be text, and the password one `secret(...)`.
 *
 * Each of `user` and `password` is a string, a `secret(...)` or a `text`. In a packaged Machine,
 * one of them can hold `secret(open)`. It refuses another value: `` expected a string, a
 * secret("name") or a text`…`, got <value> ``.
 *
 * @param user - The user name: a string, a `secret(...)` or a `text`.
 * @param password - The password: a string, a `secret(...)` or a `text`.
 * @returns The `auth` of an `http` Effect.
 *
 * @example
 * ```ts
 * import { basic, http, jr2Setup, secret } from "@jr2/orchestrator";
 *
 * export const machine = jr2Setup({
 *   actors: {
 *     issue: http({
 *       method: "GET",
 *       url: "https://jira.example.com/rest/api/2/issue/APP-1",
 *       auth: basic("jr2-bot@example.com", secret("jira-token")),
 *     }),
 *   },
 * }).createMachine({
 *   id: "issue",
 *   initial: "reading",
 *   states: {
 *     reading: { invoke: { src: "issue", onDone: "done" } },
 *     done: { type: "final" },
 *   },
 * });
 * ```
 *
 * @see docs/guides/run-a-command-or-call-a-url.md
 * @see docs/concepts/secrets-and-trust.md
 * @see docs/reference/decisions/0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md
 * @see docs/reference/decisions/0054-the-kit-ships-machines-and-a-shipped-machine-leaves-its-parts-open.md
 */
export function basic<const U extends string | Secret | Text, const P extends string | Secret | Text>(
  user: U,
  password: P,
): MarkedIf<U | P, { readonly basic: { user: Text; password: Text } }>;
export function basic(
  user: string | Secret | Text,
  password: string | Secret | Text,
): { readonly basic: { user: Text; password: Text } } {
  return { basic: { user: asText(user), password: asText(password) } };
}

function isSecret(v: unknown): v is Secret {
  return typeof v === "object" && v !== null && typeof (v as Secret).secret === "string" && !("text" in v);
}

/**
 * Whether these places of one definition — wire parts, secrets, `.path`s — name `secret(open)`
 * (ADR-0054). They may name one Open secret, in as many places as the author likes (a value and its
 * `.path`); a second `secret(open)` is refused: one binding names one secret.
 */
export function openSecretsIn(items: readonly unknown[]): boolean {
  const owners = new Set<object>();
  for (const item of items) {
    if (typeof item !== "object" || item === null || (item as { secret?: unknown }).secret !== OPEN_SECRET) continue;
    owners.add(openSecretOf.get(item) ?? item);
  }
  if (owners.size > 1) {
    throw new Error(
      "an Effect takes one Open secret — it names secret(open) in two places that are two secrets; name one " +
        'secret(open) and use it in each place, or name the others with secret("<name>") (ADR-0054)',
    );
  }
  return owners.size === 1;
}

/**
 * One value of a definition with its Open secret named (ADR-0054): `secret(open)` becomes
 * `secret(name)`, its `.path` that secret's `.path`, and a `text` part `{ secret: name }` inside a
 * `text`. A string, a named secret and a `text` with no Open part are as written. `secret(name)`
 * checks the name, as it checks one the author writes.
 */
function bindOpenValue(v: unknown, name: string): unknown {
  if (typeof v !== "object" || v === null) return v;
  const o = v as { secret?: unknown; path?: unknown; text?: unknown };
  if (o.secret === OPEN_SECRET) return o.path === true ? secret(name).path : secret(name);
  if (Array.isArray(o.text)) return { text: o.text.map((part) => bindOpenValue(part, name)) };
  return v;
}

/**
 * A header or env record with its Open secret named (ADR-0054): each VALUE is bound, by its place —
 * a key is the author's header or variable name, whatever it is (`bearer`, `secret`, `basic`), and
 * never read as a shape.
 */
export function bindOpenSecretIn<R extends Readonly<Record<string, unknown>> | undefined>(record: R, name: string): R {
  if (record === undefined) return record;
  return Object.fromEntries(Object.entries(record).map(([k, v]) => [k, bindOpenValue(v, name)])) as R;
}

/** An http definition's auth with its Open secret named (ADR-0054): a `bearer` of it, a `basic`
 * pair holding it, or a `text` of it. */
export function bindOpenAuth<A extends HttpDefinition<z.ZodType | undefined>["auth"]>(auth: A, name: string): A {
  if (auth === undefined) return auth;
  if ("bearer" in auth) return { bearer: bindOpenValue(auth.bearer, name) } as A;
  if ("basic" in auth) {
    return {
      basic: { user: bindOpenValue(auth.basic.user, name), password: bindOpenValue(auth.basic.password, name) },
    } as A;
  }
  return bindOpenValue(auth, name) as A;
}

function asText(v: string | Secret | Text): Text {
  if (typeof v === "string") return { text: v === "" ? [] : [{ text: v }] };
  if (isSecret(v)) return { text: [partOf(v)] };
  if (typeof v === "object" && v !== null && Array.isArray((v as Text).text)) return v;
  throw new Error(`expected a string, a secret("name") or a text\`…\`, got ${JSON.stringify(v)}`);
}

// --- A Worktree file as the body (ADR-0067) ------------------------------------------------------------

/** A value of a file body's part: as written, or from the Effect's input. */
export type FromInput<S, T> = T | ((input: S extends z.ZodType ? z.infer<S> : void) => T);

/** `file(path, { segments?, contentType?, sha256? })`: a Worktree file as an `http` body. */
export type FileBody<S extends z.ZodType | undefined = undefined> = {
  readonly file: {
    /** The file, relative to the Worktree that `worktree` of the Effect's input names, or to `/work`
     * in a Workspace with no Repo Slot. */
    readonly path: FromInput<S, string>;
    /** Path segments that jr2 adds to the end of the url, as `path` of `request` does for a json
     * or text body. */
    readonly segments?: FromInput<S, readonly string[]>;
    /** The content type of the body. Write it or a `content-type` header, not both. With neither,
     * it is `application/octet-stream`. */
    readonly contentType?: string;
    /** The expected sha256: 64 lowercase hex characters. With another value, or bytes with another
     * sha256, nothing is sent, and the output is `refused`. */
    readonly sha256?: FromInput<S, string>;
  };
};

/**
 * Make a Worktree file the body of an `http` Effect: `body: file("dist/report.pdf")`. The Effect
 * then runs in the Effector of the Workspace whose body invokes it. Under a Workspace with
 * Repo Slots, the invoke's input names the Worktree: `input: { worktree: "/work/app/fix" }`. It is a
 * Worktree that a cut of this run made. That Effector opens the file in that Worktree and sends it.
 * In a Workspace with no Repo Slot, the input names no `worktree`, and the path is relative to
 * `/work`, the folder that its steps share. Use it with `PUT`, `POST` or `PATCH`. `path`,
 * `segments` and `sha256` can be functions of the input of the Effect.
 *
 * With `sha256`, the Effector holds the whole file and compares its sha256 before it sends a byte.
 * So an Agent cannot change the file between the state that approved it and the call. The output of
 * a call with a file has the sha256 of the bytes that were sent, in `sha256`.
 *
 * Some inputs, paths and files give the output `refused`, and then nothing is sent. The `worktree`
 * has no cut in this Sandbox: `no cut made <path> in this Sandbox: cut it with worktree(); nothing
 * was sent`. Or the input names a `worktree` in a Workspace with no Repo Slot. Or the path has a
 * symlink in it, has `..`, or is absolute. Or the file is a FIFO, a directory, or a file with more
 * than one link. Or the file does not have the expected `sha256`, or the expected value is not 64
 * lowercase hex characters.
 *
 * It refuses, when you call it:
 * - a path that is not a string or a function: `file(path): the path is a string, or a function of
 *   the Effect's input that returns one`
 * - a `sha256` with the value `undefined`: `file(path, { sha256 }): the expected sha256 is a string,
 *   or a function of the Effect's input that returns one — leave the key out to expect none`
 *
 * And when `http` takes the definition:
 * - a method other than `PUT`, `POST` and `PATCH`: `http({ method: "<method>", body: file(...) }):
 *   a file body is sent with PUT, POST, PATCH (ADR-0068)`
 * - a `request` beside it: ``http({ body: file(...), request }): with a file body the run's part
 *   is file()'s — its path, from the input if it must be, and its `segments` — so write no
 *   `request` (ADR-0068)``
 * - a `content-type` header and `contentType`: `http({ headers, body: file(path, { contentType })
 *   }): "content-type" is set by file()'s contentType — write one of them (ADR-0067)`
 *
 * And at `jr2 up`, an Effect that no `workspace()` invokes: `workflow "<workflow>": the http Effect
 * "<slot>" sends a Worktree file as its body, and no workspace() invokes it — outside a Workspace
 * there is no Worktree to read; invoke it from a workspace()'s body, or send a json or text body
 * (ADR-0068)`.
 *
 * And when it starts, under a Workspace with Repo Slots, an input with no `worktree`: ``http
 * "<slot>" reads a Worktree file, under a Workspace with Repo Slots, and its input names no
 * `worktree` ``.
 *
 * @param path - The file, relative to the Worktree that `worktree` of the input names, or to
 *   `/work` in a Workspace with no Repo Slot: a string, or a function of the input of the Effect
 *   that gives one.
 * @param options - Optional. Each field says what it does.
 * @returns The `body` of an `http` Effect.
 *
 * @example
 * ```ts
 * import {
 *   bearer,
 *   command,
 *   fail,
 *   file,
 *   http,
 *   isReady,
 *   jr2Setup,
 *   secret,
 *   workspace,
 *   worktree,
 *   type Workspaced,
 * } from "@jr2/orchestrator";
 *
 * type Input = Workspaced<{}, "app">;
 *
 * const reportTree = (context: Input) => `${context.workspace.repos.app}/report` as const;
 *
 * const body = jr2Setup({
 *   types: {} as { context: Input; input: Input },
 *   actors: {
 *     cut: worktree(),
 *     build: command(["npm", "run", "report"]),
 *     upload: http({
 *       method: "PUT",
 *       url: "https://files.example.com/reports",
 *       auth: bearer(secret("files")),
 *       body: file("dist/report.pdf", {
 *         segments: ["report.pdf"],
 *         contentType: "application/pdf",
 *       }),
 *     }),
 *     fail: fail(),
 *   },
 * }).createMachine({
 *   id: "report",
 *   context: ({ input }) => input,
 *   on: { "workspace.lost": ".lost" },
 *   initial: "cutting",
 *   states: {
 *     cutting: {
 *       invoke: {
 *         src: "cut",
 *         input: ({ context }) => ({ path: reportTree(context), branch: "report" }),
 *         onDone: [{ guard: ({ event }) => isReady(event.output), target: "building" }, { target: "notCut" }],
 *       },
 *     },
 *     building: {
 *       invoke: { src: "build", input: ({ context }) => ({ worktree: reportTree(context) }), onDone: "uploading" },
 *     },
 *     uploading: {
 *       invoke: { src: "upload", input: ({ context }) => ({ worktree: reportTree(context) }), onDone: "done" },
 *     },
 *     done: { type: "final" },
 *     notCut: { invoke: { src: "fail", input: { reason: "the Worktree was not cut" } } },
 *     lost: { invoke: { src: "fail", input: { reason: "the Sandbox is gone" } } },
 *   },
 * });
 *
 * export const machine = workspace(body, {
 *   repos: { app: { url: "https://github.com/you/app.git" } },
 * });
 * ```
 *
 * @see docs/guides/run-a-command-or-call-a-url.md
 * @see docs/concepts/effects.md
 * @see docs/reference/decisions/0067-an-effect-is-an-actor-slot-and-runs-at-most-once-unless-marked-idempotent.md
 */
export function file<S extends z.ZodType | undefined = undefined>(
  path: FromInput<S, string>,
  options: {
    /**
     * Path segments that jr2 adds to the end of the url, as `path` does in `request` for a json or
     * text body. A list of strings, or a function of the input of the Effect that gives one.
     */
    segments?: FromInput<S, readonly string[]>;
    /**
     * The content type of the body. Default `application/octet-stream`. Do not write it beside a
     * `content-type` header.
     */
    contentType?: string;
    /**
     * The sha256 that the file must have: 64 lowercase hex characters. A string, or a function of
     * the input of the Effect that gives one. With another value, or a file with another sha256,
     * nothing is sent, and the output is `refused`.
     */
    sha256?: FromInput<S, string>;
  } = {},
): FileBody<S> {
  // The Workspace's Effector opens the file beneath the Worktree with no symlink at any component
  // (ADR-0067, ADR-0068); the refusals it makes are output, never a fault.
  if (typeof path !== "string" && typeof path !== "function") {
    throw new Error("file(path): the path is a string, or a function of the Effect's input that returns one");
  }
  checkExpectedSha256(options);
  return {
    file: {
      path,
      ...(options.segments !== undefined ? { segments: options.segments } : {}),
      ...(options.contentType !== undefined ? { contentType: options.contentType } : {}),
      ...(options.sha256 !== undefined ? { sha256: options.sha256 } : {}),
    },
  };
}

/** Refuses the key `sha256` with no value: a lost value is never "no check" (ADR-0068). `httpParts` asks too, for a
 * body that an author wrote with no `file()`. */
function checkExpectedSha256(options: { readonly sha256?: unknown }): void {
  if ("sha256" in options && typeof options.sha256 !== "string" && typeof options.sha256 !== "function") {
    throw new Error(
      "file(path, { sha256 }): the expected sha256 is a string, or a function of the Effect's input that returns " +
        "one — leave the key out to expect none",
    );
  }
}

/** The methods that send a file body. */
const FILE_METHODS: readonly HttpMethod[] = ["PUT", "POST", "PATCH"];

// --- The definition ------------------------------------------------------------------------------

/** What the `request` of an `http` definition returns: the part of the request that changes for
 * each run. The definition fixes the rest. */
export type HttpRequestParts = {
  /**
   * Path segments that jr2 adds to the end of the url. jr2 encodes each segment. A segment that is
   * empty, or that has a part `.` or `..` when it is split at each slash and each backslash, gives
   * the output `refused`, and nothing is sent.
   */
  path?: readonly string[];
  /**
   * Query parameters that jr2 adds to the url, each value a string. jr2 encodes each key and each
   * value. A key that the url of the definition has gives the output `refused`, and nothing is sent.
   */
  query?: Readonly<Record<string, string>>;
  /** A JSON body. Do not give `text` too. When it starts, the Effect refuses both: ``http:
   * `request` returned both json and text``. */
  json?: unknown;
  /** A text body. */
  text?: string;
};

/** An `http` Effect's definition. */
export type HttpDefinition<
  S extends z.ZodType | undefined = undefined,
  M extends HttpMethod = HttpMethod,
  O extends z.ZodType | undefined = undefined,
> = {
  /**
   * The HTTP method: `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE` or `OPTIONS`. It refuses
   * another: `http({ method: "<method>" }): the method is one of GET, HEAD, POST, PUT, PATCH,
   * DELETE, OPTIONS`.
   */
  method: M;
  // The scheme and host are literal so that no param reaches the host (ADR-0068); an Open url is
  // bound once by the composer, never per run (ADR-0054).
  /**
   * The url: `http://` or `https://`, then a literal host. No input, param or Effect secret can
   * change where the call goes. An Effect secret can be only in the path:
   * `` text`https://api.telegram.org/bot${secret("tg")}/sendMessage` ``.
   *
   * Or `open`: a packaged Machine that cannot know the host leaves the url Open, and the composer
   * binds it one time with `customize(machine, { effects: { <slot>: { url } } })`.
   *
   * It refuses:
   * - a scheme or host that is not literal: `` http({ url }): the url is an http:// or https:// url
   *   whose scheme and host are literal — a secret may sit only in its path, after a "/":
   *   text`https://api.example.com/bot${secret("tg")}/send` (ADR-0068) ``
   * - an Effect secret after `?` or `#`: `` http({ url }): secret("<name>") sits in the url's query
   *   or fragment — a secret may sit only in its path; send it in `auth` or a header instead:
   *   headers: { "x-api-key": text`${secret("...")}` } (ADR-0068) ``
   * - a host that is not a host: `http({ url }): "<scheme>://<host>" is not a host`
   * - a user name or password in the url: ``http({ url }): the url carries userinfo — use `auth` ``
   */
  url: string | Text | typeof open;
  /**
   * Headers that are the same for each run. Each name is lowercase. A value is a string, or a
   * `text` with an Effect secret.
   *
   * It refuses:
   * - a name that is not lowercase, or that frames or routes the request (`host`,
   *   `content-length`, `transfer-encoding`, `connection`, `upgrade`, `te`, `trailer`,
   *   `keep-alive`, `proxy-*`): `http({ headers }): "<name>" is not a header an Effect sets — a
   *   lowercase name that does not frame or route the request (ADR-0068)`
   * - an `authorization` header beside `auth`: ``http({ headers }): "authorization" is set by
   *   `auth` — write one of them``
   */
  headers?: Readonly<Record<string, string | Text>>;
  /**
   * The `Authorization` header: `bearer(secret("x"))`, `basic(user, password)`, or a `text` that
   * is the whole value.
   */
  auth?: { readonly bearer: Secret } | { readonly basic: { user: Text; password: Text } } | Text;
  /**
   * The zod schema of the input of the Effect: what the `input` of the `invoke`, or `fromPick`,
   * gives it. jr2 parses the input with it before the call. When it starts, input that does not
   * agree with it makes the Effect fail (its `onError` route): `http "<slot>": its input does not
   * match the definition's input schema — <path>: <message>`, one `<path>: <message>` for each
   * problem, joined by `; `.
   */
  input?: S;
  /**
   * A function that makes the part of the request that changes for each run, from the input:
   * `path` segments, `query` parameters, and a `json` or `text` body. It cannot change the host, a
   * header or an Effect secret. Do not write it beside `body`.
   */
  request?: (input: S extends z.ZodType ? z.infer<S> : void) => HttpRequestParts;
  // A file body is an ADR-0067 Effect: the Effector of the Workspace sends it.
  /**
   * A Worktree file as the body: `file(path, { segments?, contentType?, sha256? })`. The Effect then
   * runs in the Effector of its Workspace. Under a Workspace with Repo Slots, the invoke's
   * input names a Worktree that a cut of this run made, in `worktree`; with none, it refuses when
   * it starts: ``http "<slot>" reads a Worktree file, under a Workspace with Repo Slots, and its
   * input names no `worktree` ``. Do not write `request` beside it: the `segments`
   * of `file` are the path. It refuses another body: ``http({ body }): a body is file(path, {
   * segments?, contentType?, sha256? }) — json and text come from `request` ``.
   */
  body?: FileBody<S>;
  /**
   * The zod schema of the answer: a JSON body with a status of 200 to 299. The output then has
   * `value`, what the schema gives, in place of `body`. When the schema refuses the body, or jr2 cut
   * it, the output is `invalid`, which has the status: the call went out. Another status stays
   * `response`, with its `body`, so a Machine can route on a 404. The schema must be synchronous,
   * and the value must be plain JSON of at most 1 MiB; else the output is `invalid` too.
   */
  output?: O;
  /**
   * How long jr2 waits for the answer: a number and a unit, such as `"30s"` or `"2m"`. Default
   * `"30s"`. With no answer in that time, the output is `unknown`. It refuses a value that is not
   * a positive duration: `http: timeout "<timeout>" is not a positive duration (like "30s",
   * "2m")`.
   */
  timeout?: Duration;
  /**
   * The largest number of bytes of a text response body that jr2 reads. Default 65536 (64 KiB), and
   * 1048576 (1 MiB) with an `output` schema; for a call of a Query, 4194304 (4 MiB). When jr2 cuts the body, `truncated` is `true`, or, with
   * an `output` schema, the output is `invalid`. It refuses a value that is not a positive whole
   * number, or that is more than 16 MiB: `http({ maxBody }): a positive number of bytes, at most
   * 16777216 (16 MiB)`.
   */
  maxBody?: number;
  // The restore rule (ADR-0067): a restore that finds no replica holding the call sends it again
  // only when it is marked; unmarked, it settles `unknown`.
  /**
   * `true` when it is safe to send the call two times: it has its own idempotency key, or it only
   * reads. Default `false`. After an Orchestrator restart, jr2 cannot always tell if the call went
   * out. Then it sends an idempotent call again, and gives any other call the output `unknown`.
   */
  idempotent?: boolean;
  /**
   * Only with `POST`. `true` is your statement that the call changes nothing, for example a search.
   * It implies `idempotent`. jr2 does not check what the server does.
   *
   * It refuses:
   * - another method: ``http({ method: "<method>", reads }): `reads` is for a POST that changes
   *   nothing — a GET or a HEAD that is safe to send again is `idempotent: true`, and another method
   *   is a write (ADR-0067)``
   * - `idempotent: false` beside it: ``http({ reads }): `reads: true` says that the call changes
   *   nothing, so it is safe to send again — do not write `idempotent: false` beside it (ADR-0067)``
   */
  reads?: M extends "POST" ? boolean : never;
};

/** A definition with each of its schemas, whatever they are: what the code of the kind reads.
 *
 * @internal */
export type AnyHttpDefinition<S extends z.ZodType | undefined = z.ZodType | undefined> = HttpDefinition<
  S,
  HttpMethod,
  z.ZodType | undefined
>;

/** The mark of an `http` that a Query can call: GET or HEAD with `idempotent: true`, or POST with `reads: true`, and no
 * file as the body.
 *
 * @internal */
export type HttpReads<D> = D extends { readonly body: object }
  ? unknown
  : D extends { readonly method: "GET" | "HEAD"; readonly idempotent: true }
    ? OnlyReads
    : D extends { readonly method: "POST"; readonly reads: true }
      ? OnlyReads
      : unknown;

/** @internal */
export type HttpInput<S> = S extends z.ZodType ? z.infer<S> : void;

/** The input of an `http` Effect with a Worktree file as its body. Under a Workspace with Repo
 * Slots, `worktree` names the Worktree. In a Workspace with no Repo Slot, the input has no
 * `worktree`, and the path is relative to `/work`. */
export type HttpFileInput<S> = (S extends z.ZodType ? z.infer<S> : unknown) & { worktree?: AnyWorktreePath };

const DEFAULT_TIMEOUT_MS = 30_000;

/** The definition's plain data, checked: every refusal names what to write instead. */
export function httpParts<S extends z.ZodType | undefined>(def: AnyHttpDefinition<S>): HttpParts {
  if (!(HTTP_METHODS as readonly string[]).includes(def.method)) {
    throw new Error(`http({ method: "${def.method}" }): the method is one of ${HTTP_METHODS.join(", ")}`);
  }
  if (def.url === open) throw new Error("httpParts: an Open url has no target — read it with openHttpParts");
  const url = asText(def.url).text;
  if (url.some((p) => "secret" in p && p.secret === OPEN_SECRET)) {
    // A url that carries a secret is left Open whole (ADR-0054): the composer binds it with its
    // secret in its path, so two copies of one Machine spend two teams' secrets.
    throw new Error(
      "secret(open) in a url: a url's secret is not an Open part — leave the whole url Open " +
        "(`url: open`) and let the composer bind it with its secret in its path (ADR-0054)",
    );
  }
  const target = targetOf(url);
  const headers: Record<string, TextPart[]> = {};
  for (const [name, value] of Object.entries(def.headers ?? {})) {
    // The wire's own rule, so a definition the Machine loads is a start the Effector takes.
    if (!isEffectHeader(name)) {
      throw new Error(
        `http({ headers }): "${name}" is not a header an Effect sets — a lowercase name that does not frame or ` +
          "route the request (ADR-0068)",
      );
    }
    if (name === "authorization" && def.auth !== undefined) {
      throw new Error('http({ headers }): "authorization" is set by `auth` — write one of them');
    }
    headers[name] = [...asText(value).text];
  }
  const auth: WireAuth | undefined =
    def.auth === undefined
      ? undefined
      : "bearer" in def.auth
        ? { bearer: { secret: def.auth.bearer.secret } }
        : "basic" in def.auth
          ? { basic: { user: [...def.auth.basic.user.text], password: [...def.auth.basic.password.text] } }
          : { text: [...asText(def.auth).text] };
  const secrets: string[] = [];
  const note = (parts: readonly TextPart[]): void => {
    for (const p of parts) if ("secret" in p && !secrets.includes(p.secret)) secrets.push(p.secret);
  };
  note(url);
  for (const name of Object.keys(headers).sort()) note(headers[name]!);
  if (auth && "bearer" in auth) note([{ secret: auth.bearer.secret }]);
  if (auth && "basic" in auth) {
    note(auth.basic.user);
    note(auth.basic.password);
  }
  if (auth && "text" in auth) note(auth.text);
  // An Open secret (ADR-0054) is the composer's to name: its places are the auth and the headers,
  // one per Effect, and it names no secret until `customize()` binds it.
  const opened = openSecretsIn([
    ...Object.values(headers).flat(),
    ...(def.auth === undefined
      ? []
      : "bearer" in def.auth
        ? [def.auth.bearer]
        : "basic" in def.auth
          ? [...def.auth.basic.user.text, ...def.auth.basic.password.text]
          : asText(def.auth).text),
  ]);
  const named = secrets.filter((name) => name !== OPEN_SECRET);
  secrets.splice(0, secrets.length, ...named);
  for (const name of secrets) secret(name);
  if (def.reads !== undefined && def.method !== "POST") {
    throw new Error(
      `http({ method: "${def.method}", reads }): \`reads\` is for a POST that changes nothing — a GET or a HEAD that is ` +
        "safe to send again is `idempotent: true`, and another method is a write (ADR-0067)",
    );
  }
  const body = def.body?.file;
  if (def.body !== undefined && (typeof body !== "object" || body === null)) {
    throw new Error(
      "http({ body }): a body is file(path, { segments?, contentType?, sha256? }) — json and text come from `request`",
    );
  }
  if (body) checkExpectedSha256(body);
  if (body && !FILE_METHODS.includes(def.method)) {
    throw new Error(
      `http({ method: "${def.method}", body: file(...) }): a file body is sent with ${FILE_METHODS.join(", ")} (ADR-0068)`,
    );
  }
  if (body?.contentType !== undefined && headers["content-type"] !== undefined) {
    throw new Error(
      'http({ headers, body: file(path, { contentType }) }): "content-type" is set by file()\'s contentType — write ' +
        "one of them (ADR-0067)",
    );
  }
  if (body && def.request !== undefined) {
    throw new Error(
      "http({ body: file(...), request }): with a file body the run's part is file()'s — its path, from the input " +
        "if it must be, and its `segments` — so write no `request` (ADR-0068)",
    );
  }
  return {
    kind: "http",
    method: def.method,
    target,
    url,
    headers,
    ...(auth ? { auth } : {}),
    secrets,
    inputKeys: inputKeysOfSchema(def.input),
    timeoutMs: def.timeout === undefined ? DEFAULT_TIMEOUT_MS : parseDuration(def.timeout),
    ...authorMaxBody("http", def.maxBody),
    ...marksOf("http({ reads })", def),
    ...outputMark("http({ output })", def.output),
    ...(opened ? { openSecret: true as const } : {}),
    ...(body
      ? {
          file: {
            ...(body.contentType !== undefined ? { contentType: body.contentType } : {}),
          },
        }
      : {}),
  };
}

/** The url an Open definition's other parts are checked against: it names no secret, and nothing
 * is ever sent to it — the unbound logic sends nothing (open-effect.ts). */
const OPEN_PROBE_URL = "https://open.invalid";

/**
 * An Open url's plain data (ADR-0054): every other part checked as `httpParts` checks it, the
 * secrets its headers and auth name, and the sentinel where the url and its target go. The
 * secrets the bound url names join when `customize()` binds it.
 */
export function openHttpParts<S extends z.ZodType | undefined>(def: AnyHttpDefinition<S>): OpenHttpParts {
  const { url: _url, target: _target, ...rest } = httpParts({ ...def, url: OPEN_PROBE_URL });
  return { ...rest, url: open, target: open };
}

/**
 * The unbound logic of an http definition with Open parts (ADR-0054) — its url, an Open secret in
 * its auth or a header, or both — or undefined when every part is fixed. Binding builds the Effect
 * again, whole, with `rebuild` (its own constructor) over the definition with the bound parts, so
 * the bound one is checked like any definition; a binding that names one of two Open parts gives an
 * Effect still Open in the other.
 */
export function openHttpOf<S extends z.ZodType | undefined>(
  def: AnyHttpDefinition<S>,
  rebuild: (def: AnyHttpDefinition<S>) => unknown,
): EffectLogic<unknown, unknown> | undefined {
  const parts = def.url === open ? openHttpParts(def) : httpParts(def);
  const opened = openPartsOf(parts);
  if (opened.length === 0) return undefined;
  return openEffectLogic(parts, opened, (binding) => {
    if (binding.argv !== undefined) {
      throw new Error(
        `an http Effect's Open parts are its url and its secret — bind it with ${effectBindingShape(opened)}, not an argv`,
      );
    }
    let bound: AnyHttpDefinition<S> = def;
    if (binding.url !== undefined) bound = { ...bound, url: binding.url };
    if (binding.secret !== undefined) {
      const headers = bindOpenSecretIn(bound.headers, binding.secret);
      const auth = bindOpenAuth(bound.auth, binding.secret);
      bound = { ...bound, ...(headers !== undefined ? { headers } : {}), ...(auth !== undefined ? { auth } : {}) };
    }
    return rebuild(bound) as EffectLogic<unknown, unknown>;
  });
}

/** The scheme, host and port, from the url's literal head: a secret may sit only after the host,
 * in the path, so the host is fixed by the definition and never a value. */
function targetOf(url: readonly TextPart[]): HttpParts["target"] {
  const first = url[0];
  const head = first && "text" in first ? first.text : "";
  const m = /^(https?):\/\/([^/?#]*)(.*)$/i.exec(head);
  const literalPathFollows = m !== null && (m[3] !== "" || url.length === 1);
  if (!m || !literalPathFollows) {
    throw new Error(
      "http({ url }): the url is an http:// or https:// url whose scheme and host are literal — a secret may sit " +
        'only in its path, after a "/": text`https://api.example.com/bot${secret("tg")}/send` (ADR-0068)',
    );
  }
  // The Effector encodes a secret as a path segment, which a query or a fragment would read as a
  // different value: a secret after a `?` or a `#` is refused here, as the Effector refuses it.
  let before = "";
  for (const part of url) {
    if ("text" in part) {
      before += part.text;
    } else if (/[?#]/.test(before)) {
      throw new Error(
        `http({ url }): secret("${part.secret}") sits in the url's query or fragment — a secret may sit only in ` +
          'its path; send it in `auth` or a header instead: headers: { "x-api-key": text`${secret("...")}` } (ADR-0068)',
      );
    }
  }
  let parsed: URL;
  try {
    parsed = new URL(`${m[1]}://${m[2]}/`);
  } catch {
    throw new Error(`http({ url }): "${m[1]}://${m[2]}" is not a host`);
  }
  if (parsed.username || parsed.password) throw new Error("http({ url }): the url carries userinfo — use `auth`");
  const scheme = parsed.protocol === "https:" ? "https" : "http";
  const port = parsed.port ? Number(parsed.port) : scheme === "https" ? 443 : 80;
  return { scheme, host: parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase(), port };
}

function inputKeysOfSchema(schema: z.ZodType | undefined): string[] {
  const shape = (schema as { shape?: unknown } | undefined)?.shape;
  return shape && typeof shape === "object" ? Object.keys(shape) : [];
}

function isRecordOfStrings(v: unknown): boolean {
  return (
    typeof v === "object" && v !== null && !Array.isArray(v) && Object.values(v).every((s) => typeof s === "string")
  );
}

/** The wire request for one run: the definition's parts, and `request`'s from the input. */
export function startRequestOf(parts: HttpParts, run: HttpRequestParts, maxBody = maxBodyOf(parts)): HttpStartRequest {
  const path = run.path === undefined ? undefined : [...run.path];
  if (path !== undefined && !path.every((seg) => typeof seg === "string")) {
    throw new Error("http: `request` returned a path that is not a list of strings");
  }
  if (run.query !== undefined && !isRecordOfStrings(run.query)) {
    throw new Error("http: `request` returned a query that is not a record of strings");
  }
  const query = run.query === undefined ? undefined : { ...run.query };
  if (run.json !== undefined && run.text !== undefined) throw new Error("http: `request` returned both json and text");
  const body: WireBody | undefined =
    run.json !== undefined ? { json: run.json } : run.text !== undefined ? { text: run.text } : undefined;
  return {
    kind: "http",
    method: parts.method,
    url: [...parts.url],
    ...(path?.length ? { path } : {}),
    ...(query && Object.keys(query).length ? { query } : {}),
    ...(Object.keys(parts.headers).length ? { headers: { ...parts.headers } as Record<string, TextPart[]> } : {}),
    ...(parts.auth ? { auth: parts.auth } : {}),
    ...(body ? { body } : {}),
    timeoutMs: parts.timeoutMs,
    maxBody,
  };
}

/** The output of the Machine for an answer of the Effector (ADR-0067). With an `output` schema, a status of 200 to 299
 * gives `value` in place of the body, or `invalid`, which keeps the status: the call went out. */
export function httpAnswerOf(
  schema: z.ZodType | undefined,
  parts: HttpParts,
  output: HttpWireOutput,
  bounds: AnswerBounds = stateBounds(parts),
): HttpOutput<unknown> {
  if (schema === undefined || output.outcome !== "response" || output.status < 200 || output.status > 299)
    return output;
  const { body, truncated, ...answer } = output;
  const parsed: Parsed = truncated
    ? {
        reason: `the body was cut: it is longer than maxBody (${bounds.maxBody} bytes), or it stopped before its end`,
      }
    : body === undefined
      ? { reason: `the body is not text (content type "${answer.contentType}", ${answer.size} bytes)` }
      : parseText(schema, "the body", body, bounds.maxValue);
  return "value" in parsed
    ? { ...answer, value: parsed.value }
    : { ...answer, outcome: INVALID, reason: parsed.reason };
}

function parseDuration(d: Duration): number {
  const n = Number.parseFloat(d);
  if (!(n > 0)) throw new Error(`http: timeout "${d}" is not a positive duration (like "30s", "2m")`);
  return d.endsWith("h") ? n * 3_600_000 : d.endsWith("m") ? n * 60_000 : n * 1000;
}
