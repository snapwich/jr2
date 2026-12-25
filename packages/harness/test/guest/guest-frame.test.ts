// The frame and the check of the guest protocol (ADR-0088): the shared cases, the cases of the definition, and the
// comparison with Go, which judges the cases that this language makes, and makes cases that this language judges.

import { spawnSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import { create, equals, fromBinary, toBinary, type DescMessage } from "@bufbuild/protobuf";
import { UninterpretedOption_NamePartSchema } from "@bufbuild/protobuf/wkt";
import { atEffector, atGuest, atHarness, check, decode, Refusal, START_BYTES } from "../../src/guest/guest-frame.ts";
import {
  file_jr2_guest_v1_guest,
  FromGuestSchema,
  ToGuestSchema,
} from "../../src/guest/guestpb/jr2/guest/v1/guest_pb.js";
import { bytesOf, fromDefinition, judge, sharedCases, type FrameCase, type Judged } from "../support/frame-cases.ts";
import { CUSTODIAN_DIR, goMissing } from "../support/guest-protocol.ts";

/** The cases whose verdict is not `want`, in words: at most ten, because one fault can fail many. */
function differences(cases: Iterable<FrameCase>, want: (c: FrameCase, i: number) => Judged, who: string): string[] {
  const out: string[] = [];
  let i = 0;
  for (const c of cases) {
    const got = judge(c);
    const wanted = want(c, i++);
    if (got.verdict !== wanted.verdict || got.paths.join() !== wanted.paths.join()) {
      out.push(
        `${c.name}: node says ${got.verdict} [${got.paths}], and ${who} says ${wanted.verdict} [${wanted.paths}]`,
      );
      if (out.length === 10) break;
    }
  }
  return out;
}

const own = (c: FrameCase): Judged => ({ verdict: c.verdict, paths: c.paths ?? [] });

test("each shared case has its verdict", () => {
  const cases = sharedCases();
  assert.ok(cases.length > 0);
  assert.deepEqual(differences(cases, own, "the case"), []);
});

test("each case that the definition gives has its verdict", () => {
  assert.deepEqual(differences(fromDefinition(), own, "the definition"), []);
});

/** Runs the Go side of the comparison. */
function go(mode: "make" | "judge", input: string): unknown[] {
  const run = spawnSync("go", ["run", "./internal/guestframe/framecase/tool", mode], {
    cwd: CUSTODIAN_DIR,
    input,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  assert.equal(run.status, 0, `${run.error ?? ""}${run.stderr}`);
  return run.stdout
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as unknown);
}

test("node gives the cases that Go makes the verdict that Go gives", { skip: goMissing() }, () => {
  const cases = go("make", "") as FrameCase[];
  assert.ok(cases.length > 1000, `${cases.length} cases`);
  assert.deepEqual(differences(cases, own, "Go"), []);
});

test("Go gives the cases that node makes the verdict that node gives", { skip: goMissing() }, () => {
  const cases = [...sharedCases(), ...fromDefinition()];
  const said = go("judge", cases.map((c) => JSON.stringify(c)).join("\n")) as Judged[];
  assert.equal(said.length, cases.length);
  assert.deepEqual(
    differences(cases, (_, i) => said[i]!, "Go"),
    [],
  );
});

test("each field of the definition has the limit that it needs", () => {
  const walk = (messages: readonly DescMessage[]): void => {
    for (const m of messages) {
      const refusal = check(m, new Uint8Array());
      assert.notEqual(refusal?.class, "no-limit", `${m.name}: ${refusal?.message}`);
      walk(m.nestedMessages);
    }
  };
  walk(file_jr2_guest_v1_guest.messages);
});

test("a field with no limit is refused", () => {
  const m = create(UninterpretedOption_NamePartSchema, { namePart: "a", isExtension: true });
  const refusal = check(UninterpretedOption_NamePartSchema, toBinary(UninterpretedOption_NamePartSchema, m));
  assert.equal(refusal?.class, "no-limit");
  assert.deepEqual(refusal.paths, ["name_part"]);
});

test("a frame that is encoded is read", () => {
  const m = create(ToGuestSchema, { call: 7, frame: { case: "read", value: { path: "/a", max: 5n } } });
  const frame = atGuest.encode(m);
  const message = frame.subarray(4);
  assert.equal(atGuest.length(frame.subarray(0, 4)), message.length);
  assert.deepEqual(atGuest.start(message.length, message.subarray(0, START_BYTES)), { call: 7, kind: "read" });
  const got = decode(ToGuestSchema, message);
  assert.equal(got.refusal, undefined);
  assert.ok(equals(ToGuestSchema, got.message!, m));
});

test("encode refuses what its reader refuses at the start", () => {
  const part = (call: number, size: number) =>
    create(FromGuestSchema, { call, frame: { case: "part", value: { data: new Uint8Array(size) } } });
  const refused = (name: string, m: ReturnType<typeof part>, refusal: string): void =>
    assert.throws(
      () => atEffector.encode(m),
      (err) => err instanceof Refusal && err.class === refusal,
      name,
    );
  refused("nothing", create(FromGuestSchema), "length");
  refused("no kind", create(FromGuestSchema, { call: 1 }), "frame");
  refused("no call", create(FromGuestSchema, { frame: { case: "done", value: {} } }), "frame");
  refused("call 0", part(0, 1), "frame");
  refused("above the bound", part(1, 256 * 1024), "length");
  atHarness.encode(part(1, 256 * 1024));
});

test("a wrong value leaves the message decoded, and a wrong shape decodes nothing", () => {
  const m = create(ToGuestSchema, { call: 7, frame: { case: "signal", value: { name: "no" } } });
  const bytes = toBinary(ToGuestSchema, m);
  const value = decode(ToGuestSchema, bytes);
  assert.equal(value.refusal?.class, "value");
  assert.equal(value.message?.call, 7);
  const shape = decode(ToGuestSchema, Buffer.concat([bytes, Buffer.from([0x08, 0x01])]));
  assert.equal(shape.refusal?.class, "twice");
  assert.equal(shape.message, undefined);
});

// A decoder makes an object of each item, also of a list that is too long.
test("a large message with a wrong value decodes nothing, and a kill with a wrong list stays", () => {
  const names = new Array<string>(100_002).fill("a");
  const list = create(FromGuestSchema, { call: 1, frame: { case: "readdirResult", value: { names } } });
  const long = decode(FromGuestSchema, toBinary(FromGuestSchema, list));
  assert.equal(long.refusal?.class, "value");
  // Not `assert.equal`: the text of its failure is a diff of 100,002 names, which takes all the memory of the host.
  assert.ok(long.message === undefined, "a large message with a wrong value was decoded");
  const six = sharedCases().find((c) => c.name.startsWith("a kill with six names of 500 bytes"))!;
  const kill = decode(FromGuestSchema, bytesOf(six));
  assert.ok(kill.refusal?.within("memory_kill.guard.top"));
  assert.ok(kill.message?.frame.case === "memoryKill" && kill.message.frame.value.by.case === "guard");
  assert.equal(kill.message.frame.value.by.value.peakBytes, 5n);
});

test("a decode loses no name: a byte order mark and `__proto__` stay", () => {
  const names = create(FromGuestSchema, { call: 1, frame: { case: "readdirResult", value: { names: ["\ufeffa"] } } });
  const read = decode(FromGuestSchema, toBinary(FromGuestSchema, names)).message!.frame;
  assert.ok(read.case === "readdirResult");
  assert.deepEqual(read.value.names, ["\ufeffa"]);
  const shared = sharedCases().find((c) => c.name === "an env with the name `__proto__`")!;
  const spawn = decode(ToGuestSchema, bytesOf(shared)).message!.frame;
  assert.ok(spawn.case === "spawn");
  assert.deepEqual(Object.entries(spawn.value.env), [["__proto__", "b"]]);
});

test("a refusal is within a field when each of its paths is", () => {
  const top = "memory_kill.guard.top";
  const within = (...paths: string[]): boolean => new Refusal("value", paths).within(top);
  assert.ok(within(top));
  assert.ok(within(top, `${top}.name`));
  assert.ok(!within(`${top}.name`, "memory_kill.limit_bytes"));
  assert.ok(!within("memory_kill.guard"));
  assert.ok(!within(`${top}most`));
});

// The seed is in the name of a failure, so a failure can be run again.
test("no bytes stop the check, and the decoder takes each message that the check takes", () => {
  const seed = Number(process.env.JR2_FRAME_SEED ?? Date.now() % 2 ** 31);
  let state = seed;
  const random = (below: number): number => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return Math.floor((state / 2 ** 31) * below);
  };
  // A case of many MiB would take the time of thousands of others.
  const seeds = sharedCases()
    .map((c) => ({ schema: c.at === "guest" ? ToGuestSchema : FromGuestSchema, bytes: bytesOf(c) }))
    .filter((c) => c.bytes.length <= 1024 * 1024);
  let accepted = 0;
  for (const end = performance.now() + 2_000; performance.now() < end; ) {
    const from = seeds[random(seeds.length)]!;
    const bytes = Buffer.from(from.bytes);
    for (let n = 1 + random(3); n > 0 && bytes.length > 0; n--) bytes[random(bytes.length)] = random(256);
    const cut = random(4) === 0 ? bytes.subarray(0, random(bytes.length + 1)) : bytes;
    const where = `seed ${seed}: ${cut.toString("hex")}`;
    atGuest.start(cut.length, cut.subarray(0, START_BYTES));
    atHarness.start(cut.length, cut.subarray(0, START_BYTES));
    if (check(from.schema as DescMessage, cut) !== undefined) continue;
    accepted++;
    const m = fromBinary(from.schema as DescMessage, cut);
    assert.equal(toBinary(from.schema as DescMessage, m).length, cut.length, where);
  }
  assert.ok(accepted > 0, `seed ${seed}: no message was taken`);
});
