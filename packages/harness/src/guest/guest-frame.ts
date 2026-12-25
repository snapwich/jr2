// The frame of the guest protocol, and the one check of a message (proto/jr2/guest/v1/guest.proto, ADR-0088).
// `packages/custodian/internal/guestframe` is the same in Go: the cases of proto/jr2/guest/v1/testdata, and the cases
// that each language makes from the definition, hold the two equal.
//
// It holds no state and does no I/O. A reader does these steps for each frame, in this order:
//
//   1. read `LENGTH_BYTES` bytes, and give them to `Reader.length`;
//   2. read at most `START_BYTES` bytes of the message, and give them to `Reader.start`: the kind, the call, and
//      whether a message of this length may be of this kind;
//   3. read the rest, and give the whole message to `decode`.
//
// The order of the frames, and how one value goes with another, are the reader's own to check: the comments of
// the definition state them.

import { isUtf8 } from "node:buffer";
import {
  fromBinary,
  getOption,
  hasOption,
  isFieldSet,
  ScalarType,
  toBinary,
  type DescEnum,
  type DescField,
  type DescMessage,
  type Message,
  type MessageShape,
} from "@bufbuild/protobuf";
import type { GenMessage } from "@bufbuild/protobuf/codegenv2";
import { FromGuestSchema, ToGuestSchema, type FromGuest, type ToGuest } from "./guestpb/jr2/guest/v1/guest_pb.js";
import { limit as limitOption, LimitSchema, TextKind, type Limit } from "./guestpb/jr2/guest/v1/limit_pb.js";

/** The size of the length before each message. */
export const LENGTH_BYTES = 4;
/** How many bytes of a message show its shape, its kind and its call, at the most. */
export const START_BYTES = 16;

// The bounds of a message (guest.proto).
const MAX_HELLO = 256;
const MAX_FILE = 64 * 1024 * 1024;
const MAX_NAMES = 26 * 1024 * 1024;
const MAX_ANSWER = 4 * 1024 * 1024;
const MAX_EVENT = 4 * 1024;
const MAX_EFFECTOR = 256 * 1024;

/**
 * Why a frame is refused. Each but `value` is a wrong shape.
 *
 *   length    a length of 0, or above the bound of the reader or of the kind
 *   frame     not `call` and then one field that reaches the end; or a call of 0 on a frame that needs one, or
 *             another number on a frame that has none
 *   bytes     not the bytes of the message: cut, a field of another type, a number that its type does not hold,
 *             or text that is not UTF-8
 *   unknown   a field that the definition does not name
 *   twice     a field, a member of a `oneof` or a key of a map that is there two times
 *   absent    a field that is not there, or a `oneof` that is not set
 *   enum      an enum value that is 0 or has no name
 *   no-limit  the definition states no limit for a field that needs one: a fault of the definition
 *   value     a value outside the limit of its field
 */
export type RefusalClass =
  | "length"
  | "frame"
  | "bytes"
  | "unknown"
  | "twice"
  | "absent"
  | "enum"
  | "no-limit"
  | "value";

/** Why a frame is refused. It holds nothing of the frame: a path is of names of the definition alone, so it can
 * go into a log line. */
export class Refusal extends Error {
  readonly class: RefusalClass;
  /** The names of the field: `spawn.cwd`; `spawn.env` for a value of a map and `spawn.env.key` for a key. "" is
   * the whole message. A wrong shape has one path. `value` has the path of each wrong value, once. */
  readonly paths: readonly string[];
  constructor(refusalClass: RefusalClass, paths: readonly string[]) {
    super(`a frame of the guest protocol is refused: ${refusalClass}: ${paths.join(", ") || "the message"}`);
    this.class = refusalClass;
    this.paths = paths;
  }

  /** Whether each path of the refusal is `path`, or beneath it: whether the reader has a good message when it
   * drops that field. */
  within(path: string): boolean {
    return this.paths.every((p) => p === path || p.startsWith(`${path}.`));
  }
}

/** What the first bytes of a message say. A kind is the name of a field of the `oneof` in the definition. */
export type Start = { call: number; kind: string };

/** The kinds of a FromGuest that answer no call. */
const EVENTS: ReadonlySet<string> = new Set(["hello", "memory_kill", "memory_peak"]);

/** One end of a connection as the reader of its frames: the message that it reads, and its bounds. */
export class Reader<M extends ToGuest | FromGuest> {
  readonly #schema: GenMessage<M>;
  /** The largest bound of any kind. */
  readonly #largest: number;
  /** The bound of a kind that has no bound of its own. */
  readonly #answer: number;

  constructor(schema: GenMessage<M>, largest: number, answer: number) {
    this.#schema = schema;
    this.#largest = largest;
    this.#answer = answer;
  }

  /** The largest message of `kind` that this reader takes. */
  bound(kind: string): number {
    if (this.#schema.typeName !== ToGuestSchema.typeName) {
      if (kind === "hello") return MAX_HELLO;
      if (kind === "read_result") return this.#largest;
      if (kind === "readdir_result") return Math.min(MAX_NAMES, this.#largest);
      if (kind === "memory_kill" || kind === "memory_peak") return MAX_EVENT;
    }
    return this.#answer;
  }

  /** The length of the message that follows `prefix`, which is `LENGTH_BYTES` bytes. */
  length(prefix: Uint8Array): number | Refusal {
    if (prefix.length !== LENGTH_BYTES) throw new Error(`a length is ${LENGTH_BYTES} bytes, not ${prefix.length}`);
    const n = new DataView(prefix.buffer, prefix.byteOffset, LENGTH_BYTES).getUint32(0);
    return n === 0 || n > this.#largest ? new Refusal("length", [""]) : n;
  }

  /** Reads the start of a message of `length` bytes: its first `START_BYTES` bytes, or all of a shorter one. It
   * refuses a message that is not in the one shape, and one that is above the bound of its kind. */
  start(length: number, start: Uint8Array): Start | Refusal {
    const wrong = (): Refusal => new Refusal("frame", [""]);
    if (start[0] !== ((1 << 3) | WIRE_VARINT)) return wrong();
    const at = new Cursor(start, 1);
    const call = at.varint();
    if (call === undefined || call > MAX_UINT32) return wrong();
    const tag = at.varint();
    if (tag === undefined || tag > MAX_UINT32) return wrong();
    const field = fieldOf(this.#schema, Number(tag));
    if (field === undefined) return new Refusal("unknown", [""]);
    const size = at.varint();
    if (
      field.oneof === undefined ||
      Number(tag) % 8 !== WIRE_BYTES ||
      size === undefined ||
      at.pos + Number(size) !== length
    )
      return wrong();
    const kind = field.name;
    if (length > this.bound(kind)) return new Refusal("length", [kind]);
    const event = this.#schema.typeName !== ToGuestSchema.typeName && EVENTS.has(kind);
    if ((call === 0) !== event) return wrong();
    return { call: Number(call), kind };
  }

  /** The frame of `message`, with its length before it, for this reader. It throws a `Refusal` for a message that
   * this reader would refuse at its start: one with no `call` or no kind, or one above its bound. It does not
   * check the values: a writer that wants that gives the message to `check`. */
  encode(message: M): Buffer {
    const bytes = toBinary(this.#schema, message);
    if (bytes.length === 0 || bytes.length > this.#largest) throw new Refusal("length", [""]);
    const start = this.start(bytes.length, bytes.subarray(0, START_BYTES));
    if (start instanceof Refusal) throw start;
    const frame = Buffer.allocUnsafe(LENGTH_BYTES + bytes.length);
    frame.writeUInt32BE(bytes.length);
    frame.set(bytes, LENGTH_BYTES);
    return frame;
  }
}

/** The guest agent as a reader: the Harness encodes for it. */
export const atGuest = new Reader(ToGuestSchema, MAX_FILE, MAX_FILE);
/** The Harness as a reader. */
export const atHarness = new Reader(FromGuestSchema, MAX_FILE, MAX_ANSWER);
/** The Effector as a reader: for the shared cases. */
export const atEffector = new Reader(FromGuestSchema, MAX_EFFECTOR, MAX_EFFECTOR);

/**
 * Checks `bytes` and decodes them as one message of `schema`.
 *
 * With no `refusal`, `message` is the message. With a refusal of the class `value`, `message` is there too, with
 * its wrong values, when it is no larger than an event may be (4 KiB). So a reader can keep a MemoryKill and drop its
 * list, as the definition says (`Refusal.within`). A larger one is not decoded, because a decoder makes an object of
 * each item of a list that is too long. A reader that ends the connection on each refusal of a larger one says
 * `firstValue`: the check then stops at the first wrong value, because the rest of 26 MiB takes seconds. With each other refusal nothing is decoded, and the connection ends. The bytes
 * fields of `message` can share the memory of `bytes`.
 */
export function decode<M extends Message>(
  schema: GenMessage<M>,
  bytes: Uint8Array,
  firstValue = false,
): { message: MessageShape<GenMessage<M>>; refusal?: Refusal } | { message?: undefined; refusal: Refusal } {
  const large = bytes.length > MAX_EVENT;
  const refusal = check(schema, bytes, firstValue && large);
  if (refusal !== undefined && (refusal.class !== "value" || large)) return { refusal };
  try {
    const message = fromBinary(schema, bytes);
    return refusal === undefined ? { message } : { message, refusal };
  } catch {
    // The check takes no bytes that the decoder refuses (the random test of guest-frame.test.ts).
    return { refusal: new Refusal("bytes", [""]) };
  }
}

/**
 * Reads `bytes` as one message of `desc`, and finds each wrong shape and each wrong value in it, at any depth, by
 * the definition alone (guest.proto). It reads the bytes and not a decoded message, because a decode loses what it
 * must find: a decoder takes the last of two values, drops an unknown field of a map's entry, cuts a number that is
 * too large, and makes an object of each item of a list that is too long.
 *
 * Undefined: a decode of `bytes` gives each field that the definition names, once, inside its limit. A refusal of
 * the class `value` says that no shape in the whole message is wrong, and has the path of each wrong value. With
 * `firstValue` the check ends at the first wrong value: the refusal has its path alone, and says nothing of the rest.
 */
export function check(desc: DescMessage, bytes: Uint8Array, firstValue = false): Refusal | undefined {
  const run = new Check(bytes, firstValue);
  try {
    run.message(rulesOf(desc), 0, bytes.length, "", undefined);
  } catch (err) {
    if (err instanceof WrongShape) return new Refusal(err.refusalClass, [err.path]);
    if (!(err instanceof FirstValue)) throw err;
  }
  return run.values.size > 0 ? new Refusal("value", [...run.values]) : undefined;
}

// The wire types that the definition uses.
const WIRE_VARINT = 0;
const WIRE_BYTES = 2;
const MAX_UINT32 = 0xffff_ffff;
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const SLASH = 0x2f;

/** Reads numbers from bytes. */
class Cursor {
  readonly bytes: Uint8Array;
  pos: number;
  constructor(bytes: Uint8Array, pos: number) {
    this.bytes = bytes;
    this.pos = pos;
  }

  /** The number at `pos`, unsigned: a `number` up to 7 bytes (49 bits), and a `bigint` above. Undefined: no number
   * starts there before `end`, or it is not written in its shortest form, which is the one form that a writer
   * uses. */
  varint(end = this.bytes.length): number | bigint | undefined {
    let low = 0;
    let high = 0n;
    for (let i = 0; i < 10; i++) {
      if (this.pos >= end) return undefined;
      const byte = this.bytes[this.pos++]!;
      if (i === 9 && byte > 1) return undefined;
      if (i < 7) low += (byte & 0x7f) * 2 ** (7 * i);
      else high |= BigInt(byte & 0x7f) << BigInt(7 * i);
      if (byte < 0x80) {
        if (byte === 0 && i > 0) return undefined;
        return i < 7 ? low : high | BigInt(low);
      }
    }
    return undefined;
  }
}

/** What one value is: a scalar, an enum or a message. */
type ValueType =
  | { scalar: ScalarType; enum?: undefined; message?: undefined }
  | { scalar?: undefined; enum: DescEnum; message?: undefined }
  | { scalar?: undefined; enum?: undefined; message: DescMessage };

/** What the definition says of one field. */
type Rule = {
  name: string;
  /** What a value is: of the field, of each item of its list, or of each value of its map. */
  value: ValueType;
  wire: number;
  limit: LimitRule | undefined;
  /** The most items of a list or a map; undefined for each other field. */
  maxItems: number | undefined;
  /** A map: what its key is, and the limit of a key. */
  key: { value: ValueType; limit: LimitRule | undefined } | undefined;
  /** The field's place in the count of what a message holds: its own, or that of its `oneof`. */
  slot: number;
};

/** A `Limit`, read one time. */
type LimitRule = {
  min: bigint | undefined;
  max: bigint | undefined;
  minBytes: number;
  maxBytes: number | undefined;
  /** Undefined: the length as JSON text has no limit of its own. */
  maxJsonBytes: number | undefined;
  /** Undefined: any text. */
  kind: ((raw: Buffer) => boolean) | undefined;
  /** The limit states a kind that this file does not know. */
  wrongKind: boolean;
};

type Rules = {
  fields: Map<number, Rule>;
  /** The names of the fields and of the `oneof`s that must be there; "" for a list and a map. */
  slots: string[];
  /** The name of a field that needs a limit and has none. */
  noLimit: string | undefined;
};

/** The rules of each message, made one time from the definition. */
const known = new WeakMap<DescMessage, Rules>();

function rulesOf(desc: DescMessage): Rules {
  const there = known.get(desc);
  if (there !== undefined) return there;
  const rules: Rules = { fields: new Map(), slots: [], noLimit: undefined };
  const oneofs = new Map<string, number>();
  for (const field of desc.fields) {
    const option = hasOption(field, limitOption) ? getOption(field, limitOption) : undefined;
    const value = valueOf(field);
    const many = field.fieldKind === "list" || field.fieldKind === "map";
    const rule: Rule = {
      name: field.name,
      value,
      wire: field.fieldKind === "map" ? WIRE_BYTES : wireOf(value),
      limit: limitRule(option),
      maxItems:
        many && option !== undefined && isFieldSet(option, LimitSchema.field.maxItems) ? option.maxItems : undefined,
      key: field.fieldKind === "map" ? { value: { scalar: field.mapKey }, limit: limitRule(option?.key) } : undefined,
      slot: rules.slots.length,
    };
    if (rules.noLimit === undefined && !limited(field, rule)) rules.noLimit = field.name;
    rules.fields.set(field.number, rule);
    if (many) {
      rules.slots.push("");
    } else if (field.oneof === undefined) {
      rules.slots.push(field.name);
    } else {
      const slot = oneofs.get(field.oneof.name);
      if (slot === undefined) {
        oneofs.set(field.oneof.name, rule.slot);
        rules.slots.push(field.oneof.name);
      } else {
        rule.slot = slot;
      }
    }
  }
  known.set(desc, rules);
  return rules;
}

function valueOf(field: DescField): ValueType {
  if (field.message !== undefined) return { message: field.message };
  if (field.enum !== undefined) return { enum: field.enum };
  return { scalar: field.scalar! };
}

function wireOf(value: ValueType): number {
  const bytes = value.message !== undefined || value.scalar === ScalarType.STRING || value.scalar === ScalarType.BYTES;
  return bytes ? WIRE_BYTES : WIRE_VARINT;
}

function limitRule(limit: Limit | undefined): LimitRule | undefined {
  if (limit === undefined) return undefined;
  const { field } = LimitSchema;
  const kind = isFieldSet(limit, field.kind) ? limit.kind : undefined;
  return {
    min: isFieldSet(limit, field.min) ? limit.min : undefined,
    max: isFieldSet(limit, field.max) ? limit.max : undefined,
    minBytes: limit.minBytes,
    maxBytes: isFieldSet(limit, field.maxBytes) ? limit.maxBytes : undefined,
    maxJsonBytes: isFieldSet(limit, field.maxJsonBytes) ? limit.maxJsonBytes : undefined,
    kind: kind === undefined ? undefined : TEXT_KINDS.get(kind),
    wrongKind: kind !== undefined && !TEXT_KINDS.has(kind),
  };
}

/** Whether the rule states all that a value of the field needs. */
function limited(field: DescField, rule: Rule): boolean {
  if (rule.key !== undefined) {
    return (
      rule.maxItems !== undefined &&
      limitedValue(rule.key.value, rule.key.limit) &&
      limitedValue(rule.value, rule.limit)
    );
  }
  // A list of numbers is packed: the definition has none, and the check reads none.
  if (field.fieldKind === "list" && (rule.maxItems === undefined || rule.wire !== WIRE_BYTES)) return false;
  return limitedValue(rule.value, rule.limit);
}

function limitedValue(value: ValueType, limit: LimitRule | undefined): boolean {
  if (value.scalar === undefined) return true;
  switch (value.scalar) {
    case ScalarType.BOOL:
      return true;
    case ScalarType.INT32:
    case ScalarType.UINT32:
    case ScalarType.INT64:
    case ScalarType.UINT64:
      return limit?.min !== undefined && limit.max !== undefined && limit.min >= -MAX_SAFE && limit.max <= MAX_SAFE;
    case ScalarType.STRING:
      return limit?.maxBytes !== undefined && !limit.wrongKind;
    case ScalarType.BYTES:
      return limit?.maxBytes !== undefined;
    default:
      return false;
  }
}

/** The field of a tag, for `Reader.start`. */
function fieldOf(desc: DescMessage, tag: number): DescField | undefined {
  const number = Math.floor(tag / 8);
  return desc.fields.find((f) => f.number === number);
}

/** A wrong shape: it ends the check at once. Never thrown out of this file. */
class WrongShape {
  readonly refusalClass: RefusalClass;
  readonly path: string;
  constructor(refusalClass: RefusalClass, path: string) {
    this.refusalClass = refusalClass;
    this.path = path;
  }
}

/** The first wrong value, which ends a check with `firstValue`. Never thrown out of this file. */
class FirstValue {}

/** One run of `check`. */
class Check extends Cursor {
  readonly #buffer: Buffer;
  readonly #firstValue: boolean;
  /** The path of each wrong value. The definition names a bounded number of paths, so the set is bounded too. */
  readonly values = new Set<string>();

  constructor(bytes: Uint8Array, firstValue: boolean) {
    super(bytes, 0);
    this.#buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.#firstValue = firstValue;
  }

  #wrongValue(at: string): void {
    this.values.add(at);
    if (this.#firstValue) throw new FirstValue();
  }

  /** Checks one message, from `pos` to `end`, whose path is `path`. `map` is the rule of the map whose entry the
   * message is: then `path` is the map's, and the bytes of the entry's key are the answer. */
  message(rules: Rules, pos: number, end: number, path: string, map: Rule | undefined): string {
    if (rules.noLimit !== undefined) throw new WrongShape("no-limit", join(path, rules.noLimit));
    this.pos = pos;
    let key = "";
    const seen = new Array<number>(rules.slots.length).fill(0);
    let keys: Map<Rule, Set<string>> | undefined;
    while (this.pos < end) {
      const tag = this.varint(end);
      if (tag === undefined || tag > MAX_UINT32) throw new WrongShape("bytes", path);
      const rule = rules.fields.get(Math.floor(Number(tag) / 8));
      if (rule === undefined) throw new WrongShape("unknown", path);
      const isKey = map !== undefined && rule.slot === 0;
      const at = map === undefined || isKey ? join(path, rule.name) : path;
      if (Number(tag) % 8 !== rule.wire) throw new WrongShape("bytes", at);
      let from = this.pos;
      const v = this.varint(end);
      if (v === undefined) throw new WrongShape("bytes", at);
      if (rule.wire === WIRE_BYTES) {
        from = this.pos;
        if (v > end - from) throw new WrongShape("bytes", at);
        this.pos = from + Number(v);
      }
      const to = this.pos;
      if (isKey) key = this.#buffer.toString("latin1", from, to);
      if (rules.slots[rule.slot] !== "" && seen[rule.slot]! > 0) throw new WrongShape("twice", at);
      const count = ++seen[rule.slot]!;
      if (rule.key === undefined) {
        this.#value(rule.value, map === undefined ? rule.limit : isKey ? map.key!.limit : map.limit, v, from, to, at);
        if (rule.maxItems !== undefined && count > rule.maxItems) this.#wrongValue(at);
      } else {
        const k = this.message(entryRules(rule), from, to, at, rule);
        keys ??= new Map();
        let ofMap = keys.get(rule);
        if (ofMap === undefined) keys.set(rule, (ofMap = new Set()));
        if (ofMap.has(k)) throw new WrongShape("twice", at);
        // The keys after the most that the map may have are not kept: the message is refused already.
        if (count > rule.maxItems!) this.#wrongValue(at);
        else ofMap.add(k);
      }
      this.pos = to;
    }
    for (const [slot, name] of rules.slots.entries()) {
      if (name === "" || seen[slot]! > 0) continue;
      throw new WrongShape("absent", map !== undefined && slot === 1 ? path : join(path, name));
    }
    return key;
  }

  /** Checks one value: the number `v`, or the bytes from `from` to `to`. */
  #value(
    type: ValueType,
    limit: LimitRule | undefined,
    v: number | bigint,
    from: number,
    to: number,
    at: string,
  ): void {
    if (type.message !== undefined) {
      this.message(rulesOf(type.message), from, to, at, undefined);
      return;
    }
    if (type.enum !== undefined) {
      const n = signed(v);
      if (n !== BigInt.asIntN(32, n)) throw new WrongShape("bytes", at);
      if (n === 0n || type.enum.value[Number(n)] === undefined) throw new WrongShape("enum", at);
      return;
    }
    switch (type.scalar) {
      case ScalarType.BOOL:
        if (v > 1) throw new WrongShape("bytes", at);
        return;
      case ScalarType.STRING:
      case ScalarType.BYTES: {
        const raw = this.#buffer.subarray(from, to);
        if (type.scalar === ScalarType.STRING && !isUtf8(raw)) throw new WrongShape("bytes", at);
        // A path is told once, so the rest of a list with a wrong value costs no more than its shape.
        if (this.values.has(at)) return;
        const { minBytes, maxBytes, maxJsonBytes, kind } = limit!;
        const wrong =
          raw.length < minBytes ||
          raw.length > maxBytes! ||
          (type.scalar === ScalarType.STRING &&
            ((maxJsonBytes !== undefined && jsonBytes(raw) > maxJsonBytes) || kind?.(raw) === false));
        if (wrong) this.#wrongValue(at);
        return;
      }
      default: {
        // An integer: `limitedValue` refuses each other scalar.
        const unsigned = type.scalar === ScalarType.UINT32 || type.scalar === ScalarType.UINT64;
        const n = unsigned ? BigInt(v) : signed(v);
        if (type.scalar === ScalarType.INT32 && n !== BigInt.asIntN(32, n)) throw new WrongShape("bytes", at);
        if (type.scalar === ScalarType.UINT32 && n > MAX_UINT32) throw new WrongShape("bytes", at);
        if (n < limit!.min! || n > limit!.max!) this.#wrongValue(at);
      }
    }
  }
}

function signed(v: number | bigint): bigint {
  return BigInt.asIntN(64, BigInt(v));
}

/** The rules of the entries of a map: `key` is field 1 and `value` is field 2. */
function entryRules(map: Rule): Rules {
  let rules = entries.get(map);
  if (rules === undefined) {
    const field = (name: string, value: ValueType, slot: number): Rule => ({
      name,
      value,
      wire: wireOf(value),
      limit: undefined,
      maxItems: undefined,
      key: undefined,
      slot,
    });
    const fields = new Map([
      [1, field("key", map.key!.value, 0)],
      [2, field("value", map.value, 1)],
    ]);
    rules = { fields, slots: ["key", "value"], noLimit: undefined };
    entries.set(map, rules);
  }
  return rules;
}
const entries = new WeakMap<Rule, Rules>();

function join(path: string, name: string): string {
  return path === "" ? name : `${path}.${name}`;
}

/** Whether a text is of its kind. The words of each kind are in limit.proto. The text is UTF-8, and each rule is of
 * ASCII characters alone, so one character for each byte (`latin1`) gives the same answer and costs less. */
const TEXT_KINDS: ReadonlyMap<TextKind, (raw: Buffer) => boolean> = new Map([
  [TextKind.NO_NUL, noNul],
  [TextKind.ABSOLUTE_PATH, (raw: Buffer) => raw[0] === SLASH && noNul(raw)],
  [TextKind.CLEAN_ABSOLUTE_PATH, (raw: Buffer) => raw[0] === SLASH && (raw.length === 1 || relative(raw.subarray(1)))],
  [TextKind.RELATIVE_PATH, relative],
  [TextKind.FILE_NAME, (raw: Buffer) => relative(raw) && !raw.includes(SLASH)],
  [TextKind.ENV_NAME, (raw: Buffer) => raw.length > 0 && !raw.includes(0x3d) && noNul(raw)],
  [TextKind.ERRNO, matches(/^E[A-Z0-9]{1,20}$/)],
  [TextKind.SIGNAL_NAME, matches(/^SIG[A-Z0-9]{1,10}$/)],
  [TextKind.SECRET_NAME, matches(/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/)],
]);

/** The length of a text as JSON text, its quotes not counted (limit.proto). */
function jsonBytes(raw: Buffer): number {
  return Buffer.byteLength(JSON.stringify(raw.toString("utf8"))) - 2;
}

function noNul(raw: Buffer): boolean {
  return !raw.includes(0);
}

function relative(raw: Buffer): boolean {
  return (
    noNul(raw) &&
    raw
      .toString("latin1")
      .split("/")
      .every((part) => part !== "" && part !== "." && part !== "..")
  );
}

function matches(pattern: RegExp): (raw: Buffer) => boolean {
  return (raw) => pattern.test(raw.toString("latin1"));
}
