// The spawner's client against random frames (ADR-0088): good answers, answers out of order, wrong values, changed
// bytes and any split into chunks. After each step the client and `Order`, the plain second statement of the rules,
// must agree on whether the connection ended. Nothing may throw, and each call must settle.
//
// The run is the same each time: each round has its number as its seed, which a failure names.
// JR2_RANDOM_ROUNDS=<n> runs more of them, and JR2_RANDOM_FROM=<n> starts at another one.

import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import type { GuestEvent } from "../../src/guest/spawner.ts";
import { ONE, Order, type State } from "../support/guest-order.ts";
import { fromGuest, wire, type FromKind } from "../support/guest-wire.ts";

const ROUNDS = Number(process.env.JR2_RANDOM_ROUNDS ?? 12_000);
const FROM = Number(process.env.JR2_RANDOM_FROM ?? 1);
const STEPS = 14;

/** Random numbers from a seed (mulberry32). */
function random(seed: number) {
  let a = seed * 2654435761;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const below = (n: number) => Math.floor(next() * n);
  return { below, chance: (p: number) => next() < p, pick: <T>(of: readonly T[]): T => of[below(of.length)]! };
}
type Random = ReturnType<typeof random>;

/** The fields of a frame of a kind: most of them good, and some with a wrong value. */
function bodyOf(r: Random, kind: FromKind, total: number): Record<string, unknown> {
  const data = Buffer.alloc(r.chance(0.01) ? 0 : 1 + r.below(r.pick([4, 4, 12])), 0x61);
  const count = BigInt(r.chance(0.97) ? total : r.below(20));
  const size = r.chance(0.02) ? 2n ** 60n : BigInt(r.below(8));
  switch (kind) {
    case "hello":
      return { value: "v" };
    case "error":
      return {
        code: r.pick([
          "ENOENT",
          "EIO",
          "ECANCELED",
          "EACCES",
          "EPERM",
          "ETOOLARGE",
          r.chance(0.1) ? "no code" : "EINVAL",
        ]),
        message: "m",
      };
    case "started":
      return { pid: r.chance(0.02) ? 1 : 2 + r.below(1000) };
    case "output":
      return { stream: r.chance(0.03) ? 0 : 1 + r.below(2), data };
    case "exit":
      return {
        end: r.pick([
          { case: "code", value: r.below(260) },
          { case: "signal", value: "SIGTERM" },
          { case: "unknown", value: {} },
        ]),
      };
    case "readResult":
    case "part":
      return { data };
    case "statResult":
      return {
        kind: r.chance(0.05) ? 3 : r.pick([1, 2, 4]),
        size,
        mtimeMs: -5n,
        realpath: r.chance(0.97) ? "/x" : "x",
      };
    case "lstatResult": {
      const k = 1 + r.below(4);
      return { kind: k, size, mtimeMs: 5n, target: (k === 3) === r.chance(0.97) ? "t" : "" };
    }
    case "readdirResult":
      return { names: Array.from({ length: r.below(3) }, (_, i) => (r.chance(0.02) ? ".." : `n${i}`)) };
    case "envResult":
      return { env: r.chance(0.9) ? { A: "1", __proto__x: "2" } : { "A=B": "1" } };
    case "readOpened":
      return { size, links: 1n };
    case "readEnd":
    case "wrote":
    case "writeEnd":
      return { total: count };
    case "removeResult":
      return { removed: r.chance(0.03) ? 0 : r.pick([1, 2]) };
    case "memoryKill": {
      const top = [{ name: r.chance(0.3) ? "x".repeat(65) : "node", bytes: 5n }];
      const by = r.chance(0.5)
        ? { case: "guard", value: { peakBytes: 9n, top } }
        : { case: "kernel", value: { processes: 1, cause: 1 + r.below(3) } };
      return { limitBytes: r.chance(0.05) ? 0n : 10n, ageMs: 0n, dropped: 0, by };
    }
    case "memoryPeak":
      return { peakBytes: r.chance(0.3) ? 0n : 9n, limitBytes: 10n };
    default:
      return {};
  }
}

const KINDS = [
  "error", "done", "started", "output", "exit", "readResult", "statResult", "lstatResult", "readdirResult", "envResult",
  "readOpened", "part", "readEnd", "writeOpened", "wrote", "writeEnd", "removeResult", "hello",
] as const satisfies FromKind[]; // prettier-ignore
/** The answers that a call can have now: a random one of them is most often good. */
function near(c: State): FromKind[] {
  switch (c.request.kind) {
    case "spawn":
      return c.started ? ["output", "output", "output", "exit", "error"] : ["started", "started", "error"];
    case "streamRead":
      if (!c.started) return ["readOpened"];
      return c.credit > 0 ? ["part", "part", "part", "readEnd", "error"] : ["readEnd", "error"];
    case "streamWrite":
      if (!c.started) return ["writeOpened"];
      if (c.chunks.length > 0) return ["wrote"];
      return c.closed ? ["writeEnd"] : ["error"];
    default:
      return [ONE[c.request.kind]!, ONE[c.request.kind]!, "error"];
  }
}

test(`${ROUNDS} random exchanges: the client ends the connection exactly when the rules say so, and each call settles`, async () => {
  const seen = { broken: 0, whole: 0, taken: new Set<string>() };
  for (let seed = FROM; seed < FROM + ROUNDS; seed++) {
    const r = random(seed);
    const events: GuestEvent[] = [];
    const w = wire({ onEvent: (e) => void events.push(e) });
    const order = new Order();
    let told = 0;
    const tell = () => {
      for (; told < w.sent.length; told++) order.sent(w.sent[told]!);
    };
    const { spawner } = w;
    const calls: Promise<unknown>[] = [];
    /** What the caller of an open call may do next. */
    const acts: Array<() => void> = [];
    const open = () => {
      const settles = (p: Promise<unknown>) =>
        void calls.push(
          p.then(
            () => {},
            () => {},
          ),
        );
      switch (r.below(10)) {
        case 0:
        case 1: {
          const p = spawner.spawn({ argv: ["x"], env: {}, cwd: "/", stdin: true });
          acts.push(
            () => p.write("in"),
            () => p.signal("SIGTERM"),
            () => p.pause(),
          );
          settles(p.started);
          return settles(p.exited);
        }
        case 2:
        case 3: {
          const { opened, body } = spawner.readStream("/r", "f", { max: 5 + r.below(60), window: 1 + r.below(30) });
          // A body that no one reads does not close at its end, as each Readable.
          if (r.chance(0.8)) {
            body.on("data", () => {});
            settles(new Promise((done) => body.once("close", done)));
          }
          acts.push(() => body.destroy());
          return settles(opened);
        }
        case 4:
        case 5: {
          const { body, done } = spawner.writeStream("/r", "f", { window: 1 + r.below(30) });
          const write = () => body.writable && body.write(Buffer.alloc(1 + r.below(9)));
          acts.push(
            write,
            write,
            () => void body.end(),
            () => body.destroy(),
          );
          return settles(done);
        }
        case 6:
          return settles(spawner.read("/f", { max: r.below(20) }));
        case 7:
          return settles(spawner.readdir("/d", { max: r.below(6) }));
        case 8:
          return settles(r.pick([() => spawner.stat("/f"), () => spawner.lstat("/f"), () => spawner.env()])());
        default:
          return settles(
            r.pick([() => spawner.unlink("/f"), () => spawner.remove("/r", "f"), () => spawner.write("/f", "x")])(),
          );
      }
    };
    /** The next frame of the guest agent, most often an answer that can come now. */
    const frame = (): Buffer => {
      if (r.chance(0.1)) {
        const kind = r.pick(["memoryKill", "memoryPeak"] as const);
        return fromGuest(0, kind, bodyOf(r, kind, 0));
      }
      const [call, state] = r.pick([...order.calls]) ?? [1 + r.below(5), undefined];
      let kind: FromKind = r.pick(KINDS);
      if (state !== undefined && r.chance(0.98)) kind = r.pick(near(state));
      const chunk = kind === "wrote" ? (state?.chunks[0] ?? 0) : 0;
      const bytes = Buffer.from(
        fromGuest(kind === "hello" ? 0 : call, kind, bodyOf(r, kind, (state?.total ?? 0) + chunk)),
      );
      if (r.chance(0.02)) bytes[r.below(bytes.length)] = r.below(256);
      return r.chance(0.01) ? bytes.subarray(0, r.below(bytes.length)) : bytes;
    };
    open();
    open();
    for (let step = 0; step < STEPS && !order.broken; step++) {
      tell();
      if (r.chance(0.25)) open();
      if (acts.length > 0 && r.chance(0.5)) r.pick(acts)();
      await tick();
      tell();
      if (order.calls.size === 0) continue;
      // The bytes come in any split. A frame can also bring more frames of the client (a credit), which the rules must
      // know before the next frame.
      let bytes = frame();
      while (bytes.length > 0 && !order.broken) {
        const n = r.chance(0.5) ? bytes.length : 1 + r.below(bytes.length);
        const part = Buffer.from(bytes.subarray(0, n));
        order.got(part);
        w.bytes(part);
        tell();
        bytes = bytes.subarray(n);
      }
      await tick();
      assert.equal(w.killed(), order.broken ? 1 : 0, `seed ${seed}, step ${step}: ${w.lines.join("\n")}`);
    }
    assert.ok(!w.lines.some((l) => l.includes("frame-threw")), `seed ${seed}: ${w.lines.join("\n")}`);
    const kept = order.taken.filter((k) => k === "memoryKill" || k === "memoryPeak").length;
    assert.equal(events.length, kept, `seed ${seed}: each good event reached the taker`);
    order.broken ? seen.broken++ : seen.whole++;
    for (const k of order.taken) seen.taken.add(k);
    spawner.close();
    let settled = false;
    void Promise.all(calls).then(() => (settled = true));
    for (let i = 0; i < 50 && !settled; i++) await tick();
    assert.ok(settled, `seed ${seed}: a call did not settle after the connection ended`);
  }
  // The rounds see both ends, and a good frame of each kind: else the test proves less than it says.
  if (ROUNDS >= 12_000) {
    assert.ok(seen.broken > ROUNDS / 10 && seen.whole > ROUNDS / 10, JSON.stringify(seen));
    assert.equal(seen.taken.size, KINDS.length - 1 + 2, [...seen.taken].join(" "));
  }
});
