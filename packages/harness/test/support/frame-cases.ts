// The shared cases of the guest protocol (ADR-0088): a message, and what a reader says of it.
// proto/jr2/guest/v1/testdata/cases.json holds the cases that a person wrote, and `fromDefinition` makes the cases
// that the definition itself gives, for every field. `packages/custodian/internal/guestframe/framecase` is the same in
// Go: each language judges the cases that the other one makes. The two makers are written apart on purpose, so a fault
// in one is not in the other.

import { readFileSync } from "node:fs";
import { getOption, ScalarType, type DescEnum, type DescField, type DescMessage } from "@bufbuild/protobuf";
import {
  atEffector,
  atGuest,
  atHarness,
  decode,
  Refusal,
  START_BYTES,
  type RefusalClass,
} from "../../src/guest/guest-frame.ts";
import { FromGuestSchema, ToGuestSchema } from "../../src/guest/guestpb/jr2/guest/v1/guest_pb.js";
import { limit as limitOption, TextKind, type Limit } from "../../src/guest/guestpb/jr2/guest/v1/limit_pb.js";

/** A part of a message: bytes, `times` times (1 or more; default once). So a case of 64 MiB is a short line. */
export type Piece = { hex: string; times?: number };

export type FrameCase = {
  name: string;
  /** The reader of the frame: the case is judged from its length on. Absent: the case is a message alone. */
  at?: "guest" | "harness" | "effector";
  /** The message when `at` is absent. */
  message?: "ToGuest" | "FromGuest";
  pieces: Piece[];
  /** The length that the frame says, when it is not that of `pieces`. Then `pieces` are the start of the message,
   * and the case is judged on its start alone. */
  length?: number;
  verdict: Verdict;
  /** The paths of the refusal, sorted. */
  paths?: string[];
};

export type Verdict = "accept" | RefusalClass;
export type Judged = { verdict: Verdict; paths: string[] };

const CASES = new URL("../../../../proto/jr2/guest/v1/testdata/cases.json", import.meta.url);

export function sharedCases(): FrameCase[] {
  return JSON.parse(readFileSync(CASES, "utf8")) as FrameCase[];
}

/** The message of a case. */
export function bytesOf(c: FrameCase): Buffer {
  const parts = c.pieces.map((p) => ({ bytes: Buffer.from(p.hex.replaceAll(" ", ""), "hex"), times: p.times ?? 1 }));
  const out = Buffer.alloc(parts.reduce((n, p) => n + p.bytes.length * p.times, 0));
  let at = 0;
  for (const { bytes, times } of parts) {
    const end = at + bytes.length * times;
    if (bytes.length > 0) out.fill(bytes, at, end);
    at = end;
  }
  return out;
}

const READERS = { guest: atGuest, harness: atHarness, effector: atEffector };

/** What this language's reader says of a case. */
export function judge(c: FrameCase): Judged {
  const bytes = bytesOf(c);
  const toGuest = c.at === "guest" || c.message === "ToGuest";
  if (c.at !== undefined) {
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32BE(c.length ?? bytes.length);
    const length = READERS[c.at].length(prefix);
    if (length instanceof Refusal) return judged(length);
    const start = READERS[c.at].start(length, bytes.subarray(0, START_BYTES));
    if (start instanceof Refusal) return judged(start);
    if (c.length !== undefined) return judged(undefined);
  }
  return judged((toGuest ? decode(ToGuestSchema, bytes) : decode(FromGuestSchema, bytes)).refusal);
}

function judged(refusal: Refusal | undefined): Judged {
  return refusal === undefined
    ? { verdict: "accept", paths: [] }
    : { verdict: refusal.class, paths: [...refusal.paths].sort() };
}

/** A way to write a value, a field or a message, and what the check says of it. */
type Variant = { name: string; pieces: Piece[]; verdict: Verdict; path: string[] };

/**
 * Cases for every field of ToGuest and of FromGuest, at any depth, from the definition alone: the field absent,
 * twice, of another type, and with an unknown field beside it; each number and each length at its limit and one past
 * it; each enum value, 0 and one with no name; each text kind with texts that are not of it. So a new message or a
 * new field has its cases with no word here.
 */
export function* fromDefinition(): Generator<FrameCase> {
  for (const [message, schema] of [
    ["ToGuest", ToGuestSchema],
    ["FromGuest", FromGuestSchema],
  ] as const) {
    for (const v of messageVariants(schema)) {
      const paths = v.verdict === "accept" ? {} : { paths: [v.path.join(".")] };
      // A piece of no bytes is left out: `times: 0` is not a case's to say.
      const pieces = v.pieces.filter((p) => p.times !== 0 && p.hex !== "");
      yield { name: `${message} ${v.name}`, message, pieces, verdict: v.verdict, ...paths };
    }
  }
}

const good = (name: string, pieces: Piece[]): Variant => ({ name, pieces, verdict: "accept", path: [] });
const bad = (verdict: RefusalClass, name: string, pieces: Piece[], ...path: string[]): Variant => ({
  name,
  pieces,
  verdict,
  path,
});

function varint(value: bigint | number): Piece {
  let rest = BigInt.asUintN(64, BigInt(value));
  const bytes: number[] = [];
  do {
    const low = Number(rest & 0x7fn);
    rest >>= 7n;
    bytes.push(rest > 0n ? low | 0x80 : low);
  } while (rest > 0n);
  return { hex: Buffer.from(bytes).toString("hex") };
}

const text = (s: string, times = 1): Piece => ({ hex: Buffer.from(s).toString("hex"), times });
const hex = (h: string): Piece => ({ hex: h });
const sizeOf = (pieces: Piece[]): number => pieces.reduce((n, p) => n + (p.hex.length / 2) * (p.times ?? 1), 0);
const flat = (pieces: Piece[]): string => pieces.map((p) => p.hex.repeat(p.times ?? 1)).join("");

/** A field of length-prefixed bytes, and a field of a number. */
const bytesField = (number: number, value: Piece[]): Piece[] => [
  varint(number * 8 + 2),
  varint(sizeOf(value)),
  ...value,
];
const numberField = (number: number, value: Piece[]): Piece[] => [varint(number * 8), ...value];

/** What a value is, for a field, an item, a key or a value of a map. */
type Of = { scalar?: ScalarType; enum?: DescEnum; message?: DescMessage; limit: Limit | undefined };

const isBytes = (of: Of): boolean =>
  of.message !== undefined || of.scalar === ScalarType.STRING || of.scalar === ScalarType.BYTES;
const write = (number: number, of: Of, value: Piece[]): Piece[] =>
  isBytes(of) ? bytesField(number, value) : numberField(number, value);
const sample = (of: Of): Piece[] => valueVariants(of).find((v) => v.verdict === "accept")!.pieces;

function ofField(field: DescField): Of {
  return { scalar: field.scalar, enum: field.enum, message: field.message, limit: getOption(field, limitOption) };
}

/** Puts each variant of a value into its field, beneath `path`. */
function placed(variants: Variant[], path: string[], wrap: (value: Piece[]) => Piece[]): Variant[] {
  return variants.map((v) => ({
    name: `${path.join(".")} ${v.name}`,
    pieces: wrap(v.pieces),
    verdict: v.verdict,
    path: v.verdict === "accept" ? [] : [...path, ...v.path],
  }));
}

/** A thing that a message must have, or a list or a map: a good one, and each variant of it. */
type Slot = { good: Piece[]; variants: Variant[] };

function messageVariants(desc: DescMessage): Variant[] {
  const slots: Slot[] = [];
  for (const member of desc.members) {
    if (member.kind === "oneof") {
      const [first, ...others] = member.fields.map(single);
      const names = member.fields.map((f) => f.name);
      slots.push({
        good: first!.good,
        variants: [
          bad("absent", `${member.name} is not set`, [], member.name),
          ...first!.variants,
          ...others.flatMap((o) => o.variants),
          ...others.map((o, i) =>
            bad("twice", `${names[0]} and ${names[i + 1]}`, [...first!.good, ...o.good], names[i + 1]!),
          ),
        ],
      });
    } else if (member.fieldKind === "list") {
      slots.push(list(member));
    } else if (member.fieldKind === "map") {
      slots.push(map(member));
    } else {
      const { good: one, variants } = single(member);
      slots.push({ good: one, variants: [...variants, bad("absent", `${member.name} is absent`, [], member.name)] });
    }
  }
  const whole = (but: number, instead: Piece[]): Piece[] => slots.flatMap((s, i) => (i === but ? instead : s.good));
  const base = whole(-1, []);
  const unknown = numberField(1000, [varint(1)]);
  return [
    good("", base),
    bad("unknown", "an unknown field at the end", [...base, ...unknown]),
    bad("unknown", "an unknown field at the start", [...unknown, ...base]),
    bad("bytes", "a tag that is cut", [...base, hex("80")]),
    ...slots.flatMap((s, i) => s.variants.map((v) => ({ ...v, pieces: whole(i, v.pieces) }))),
  ];
}

function single(field: DescField): Slot {
  const of = ofField(field);
  const { name, number } = field;
  const one = write(number, of, sample(of));
  return {
    good: one,
    variants: [
      ...placed(valueVariants(of), [name], (v) => write(number, of, v)),
      bad("twice", `${name} is there twice`, [...one, ...one], name),
      bad("bytes", `${name} has another wire type`, [varint(number * 8 + 1), hex("0100000000000000")], name),
    ],
  };
}

function list(field: DescField): Slot {
  const of = ofField(field);
  const { name, number } = field;
  const item = write(number, of, sample(of));
  const many = (times: number): Piece[] => [{ hex: flat(item), times }];
  const most = of.limit!.maxItems;
  return {
    good: item,
    variants: [
      good(`${name} is empty`, []),
      ...placed(valueVariants(of), [name], (v) => write(number, of, v)),
      good(`${name} has the most items`, many(most)),
      bad("value", `${name} has one item too many`, many(most + 1), name),
    ],
  };
}

function map(field: DescField & { fieldKind: "map" }): Slot {
  const { name, number } = field;
  const ofValue = ofField(field);
  const ofKey: Of = { scalar: field.mapKey, limit: ofValue.limit!.key };
  const key = write(1, ofKey, sample(ofKey));
  const value = write(2, ofValue, sample(ofValue));
  const entry = (...parts: Piece[][]): Piece[] => bytesField(number, parts.flat());
  const most = ofValue.limit!.maxItems;
  const entries = Array.from({ length: most + 1 }, (_, i) => flat(entry(write(1, ofKey, [text(`k${i}`)]), value)));
  return {
    good: entry(key, value),
    variants: [
      good(`${name} is empty`, []),
      bad("absent", `${name} has an entry with no key`, entry(value), name, "key"),
      bad("absent", `${name} has an entry with no value`, entry(key), name),
      bad("twice", `${name} has an entry with two keys`, entry(key, key, value), name, "key"),
      bad("twice", `${name} has an entry with two values`, entry(key, value, value), name),
      bad("twice", `${name} has a key twice`, [...entry(key, value), ...entry(key, value)], name),
      bad("unknown", `${name} has an unknown field`, entry(key, value, numberField(3, [varint(1)])), name),
      ...placed(valueVariants(ofKey), [name, "key"], (v) => entry(write(1, ofKey, v), value)),
      ...placed(valueVariants(ofValue), [name], (v) => entry(key, write(2, ofValue, v))),
      good(`${name} has the most items`, [hex(entries.slice(0, most).join(""))]),
      bad("value", `${name} has one item too many`, [hex(entries.join(""))], name),
    ],
  };
}

/** The variants of one value, with no tag and no length. The first good one is the sample. */
function valueVariants(of: Of): Variant[] {
  if (of.message !== undefined) return messageVariants(of.message);
  if (of.enum !== undefined) {
    const named = of.enum.values.map((v) => v.number);
    return [
      bad("enum", "is 0", [varint(0)]),
      ...named.filter((n) => n !== 0).map((n) => good(`is ${n}`, [varint(n)])),
      bad("enum", "has no name", [varint(Math.max(...named) + 1)]),
      bad("enum", "is -1", [varint(-1)]),
      bad("bytes", "is above 32 bits", [varint(2n ** 32n + 1n)]),
    ];
  }
  const limit = of.limit;
  switch (of.scalar) {
    case ScalarType.BOOL:
      return [good("is false", [varint(0)]), good("is true", [varint(1)]), bad("bytes", "is 2", [varint(2)])];
    case ScalarType.STRING:
      return textVariants(limit!);
    case ScalarType.BYTES: {
      const fill = (n: number): Piece[] => [{ hex: "00", times: n }];
      return [
        good("has its least length", fill(limit!.minBytes)),
        good("has its largest length", fill(limit!.maxBytes)),
        bad("value", "is one byte too long", fill(limit!.maxBytes + 1)),
        ...(limit!.minBytes > 0 ? [bad("value", "is one byte too short", fill(limit!.minBytes - 1))] : []),
      ];
    }
    default: {
      const past = (name: string, v: bigint): Variant => {
        const held =
          of.scalar === ScalarType.UINT32
            ? BigInt.asUintN(32, v) === v
            : of.scalar === ScalarType.INT32
              ? BigInt.asIntN(32, v) === v
              : true;
        return bad(held ? "value" : "bytes", name, [varint(v)]);
      };
      return [
        good("is its min", [varint(limit!.min)]),
        good("is its max", [varint(limit!.max)]),
        past("is below its min", limit!.min - 1n),
        past("is above its max", limit!.max + 1n),
        past("is the least of 64 bits", -(2n ** 63n)),
        bad("bytes", "is not in its shortest form", [hex("8100")]),
        bad("bytes", "has no end in 10 bytes", [hex("ffffffffffffffffffff01")]),
      ];
    }
  }
}

/** How a good text of each kind starts, texts that are not of the kind, and whether it has ASCII alone. */
const TEXTS: Record<TextKind, { start?: string; wrong: string[]; ascii?: true }> = {
  [TextKind.UNSPECIFIED]: { wrong: [] },
  [TextKind.NO_NUL]: { wrong: ["\0", "a\0"] },
  [TextKind.ABSOLUTE_PATH]: { start: "/", wrong: ["a/b", "~", " /a", "/\0"] },
  [TextKind.CLEAN_ABSOLUTE_PATH]: { start: "/", wrong: ["a", "//a", "/a/", "/a/./b", "/..", "/a/../b", "/a\0"] },
  [TextKind.RELATIVE_PATH]: { wrong: ["/", "/a", "a/", "a//b", ".", "a/.", "..", "../a", "a/../b", "a\0"] },
  [TextKind.FILE_NAME]: { wrong: [".", "..", "/", "a/", "\0"] },
  [TextKind.ENV_NAME]: { wrong: ["=", "a=", "\0"] },
  [TextKind.ERRNO]: { start: "E", wrong: ["XX", "Ee", "E-A", "ENOENT\n", "\nENOENT", "E\0"], ascii: true },
  [TextKind.SIGNAL_NAME]: { start: "SIG", wrong: ["TERM", "SIGt", "SIG_A", "SIGKILL\n", "SIG\0"], ascii: true },
  [TextKind.SECRET_NAME]: { wrong: [".", "..", ".a", "a/b", "a\n", " ", "a\0"], ascii: true },
};

function textVariants(limit: Limit): Variant[] {
  const { start = "", wrong, ascii } = TEXTS[limit.kind];
  const fill = (n: number, unit = "Z"): Piece[] =>
    n <= start.length
      ? [text(start.slice(0, n))]
      : [text(start), text(unit, Math.floor((n - start.length) / Buffer.byteLength(unit)))];
  const { minBytes, maxBytes } = limit;
  const startHex = Buffer.from(start).toString("hex");
  return [
    good("has its least length", fill(minBytes)),
    good("has its largest length", fill(maxBytes)),
    bad("value", "is one byte too long", fill(maxBytes + 1)),
    ...(minBytes > 0 ? [bad("value", "is one byte too short", fill(minBytes - 1))] : []),
    bad("bytes", "is not UTF-8", [hex(`${startHex}c3`)]),
    bad("bytes", "has a NUL in two bytes", [hex(`${startHex}c080`)]),
    ...(ascii
      ? []
      : [
          // Fewer characters than the limit, and more bytes.
          bad("value", "is too long in bytes and not in characters", fill(maxBytes + 4, "\u{1f600}")),
          good("starts with a byte order mark", [text(`${start}\ufeff`)]),
        ]),
    // Characters whose JSON text is longer: a newline is 2 bytes of it, and a NUL is 6.
    ...(limit.maxJsonBytes === 0
      ? []
      : [
          good("has its largest length as JSON text", [
            text(start),
            text("\n", (limit.maxJsonBytes - start.length) >> 1),
          ]),
          bad("value", "is too long as JSON text", [
            text(start),
            text("\n", ((limit.maxJsonBytes - start.length) >> 1) + 1),
          ]),
          bad("value", "is too long in NULs as JSON text", [
            text(start),
            text("\0", Math.floor(limit.maxJsonBytes / 6) + 1),
          ]),
        ]),
    ...wrong.map((w) => bad("value", `is ${JSON.stringify(w)}`, [text(w)])),
  ];
}
