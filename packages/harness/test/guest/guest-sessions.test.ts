// The shared sessions of the guest protocol, run by the Harness (ADR-0088): proto/jr2/guest/v1/testdata/README.md
// says how. The listener, the transport and the spawner's client are the real ones, on a real TLS connection, and the
// test plays the guest agent: each `to` is what the client sends when its caller asks for it, and each `from` is sent
// as the session holds it. The sessions say what is good; the client gets no hint.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import { connect } from "node:tls";
import { setTimeout as sleep } from "node:timers/promises";
import { fromJson, toBinary, type JsonValue } from "@bufbuild/protobuf";
import { atGuest } from "../../src/guest/guest-frame.ts";
import { GuestListener, GuestTransport } from "../../src/guest/guest-listener.ts";
import {
  AtEnd,
  FromGuestSchema,
  IfThere,
  ToGuestSchema,
  type ToGuest,
} from "../../src/guest/guestpb/jr2/guest/v1/guest_pb.js";
import { makeKeyCert } from "@jr2/agent-protocol/key-cert";
import { EXIT_AFTER_KILL_MS, REMOVE_BATCH, Spawner, SpawnerGoneError, type Spawned } from "../../src/guest/spawner.ts";
import { fromGuest, readsSent, type Sent } from "../support/guest-wire.ts";

type Step = {
  to?: JsonValue;
  from?: JsonValue;
  toHex?: string;
  fromHex?: string;
  append?: string;
  cut?: number;
  giveUp?: number;
  ends?: "guest" | "peer";
};
type Session = { name: string; run: string[]; greeting?: boolean; steps: Step[] };

const VALUE = "pod-value-1";
const ROOT = "/root-of-the-test";
const FILE = new URL("../../../../proto/jr2/guest/v1/testdata/sessions.json", import.meta.url);
const sessions = (JSON.parse(readFileSync(FILE, "utf8").replaceAll("ROOT", ROOT)) as Session[]).filter((s) =>
  s.run.includes("harness"),
);

/** The bytes of a `from`. */
function bytesOf(step: Step): Buffer {
  if (step.fromHex !== undefined) return Buffer.from(step.fromHex.replaceAll(" ", ""), "hex");
  const message = toBinary(FromGuestSchema, fromJson(FromGuestSchema, step.from!));
  const bytes = Buffer.concat([message, Buffer.from((step.append ?? "").replaceAll(" ", ""), "hex")]);
  const head = Buffer.alloc(4);
  head.writeUInt32BE(bytes.length);
  const frame = Buffer.concat([head, bytes]);
  return frame.subarray(0, frame.length - (step.cut ?? 0));
}

/** Waits up to 5 s until `ok` holds. */
async function until(ok: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 2500 && !ok(); i++) await sleep(2);
  assert.ok(ok(), what);
}

/** What the caller of the client sees of one call. */
type Seen = { result?: unknown; error?: Error; settled: boolean; bytes: Buffer[] };

class Caller {
  readonly seen = new Map<number, Seen>();
  readonly #spawner: Spawner;
  readonly #processes = new Map<number, Spawned>();
  readonly #reads = new Map<number, Readable>();
  readonly #writes = new Map<number, Writable>();
  /** The remove that runs: one `remove` of the client is more than one call. */
  #removing: number | undefined;
  constructor(spawner: Spawner) {
    this.#spawner = spawner;
  }

  /** Does what makes the client send `frame`. */
  ask({ call, frame }: ToGuest): void {
    const s = this.#spawner;
    const op = (p: Promise<unknown>) => this.#opens(call, p);
    switch (frame.case) {
      case "read":
        return void op(s.read(frame.value.path, { max: Number(frame.value.max) }));
      case "write":
        return void op(s.write(frame.value.path, Buffer.from(frame.value.data)));
      case "stat":
        return void op(s.stat(frame.value.path));
      case "lstat":
        return void op(s.lstat(frame.value.path));
      case "readdir":
        return void op(s.readdir(frame.value.path, { max: frame.value.max }));
      case "unlink":
        return void op(s.unlink(frame.value.path));
      case "env":
        return void op(s.env());
      case "mkdir":
        return void op(s.mkdir(frame.value.root, frame.value.path));
      case "defaultAcl":
        return void op(s.defaultAcl(frame.value.root, frame.value.path));
      case "rename": {
        const { root, from, to, ifThere } = frame.value;
        return void op(s.rename(root, from, to, { noReplace: ifThere === IfThere.FAIL }));
      }
      case "remove":
        // The client sends the next call of a remove by itself.
        if (this.#removing !== undefined && !this.seen.get(this.#removing)!.settled) return;
        this.#removing = call;
        return void op(s.remove(frame.value.root, frame.value.path));
      case "spawn": {
        const { argv, env, folder, stdin, atEnd, oom, guestHarness } = frame.value;
        const out = (chunk: Buffer) => void this.seen.get(call)!.bytes.push(chunk);
        const proc = s.spawn(
          {
            argv,
            env,
            cwd: folder.value!,
            stdin,
            tied: atEnd === AtEnd.KILL,
            guestHarness,
            ...(oom.case === "oomScoreAdj" ? { oomScoreAdj: oom.value } : {}),
          },
          { onStdout: out, onStderr: out },
        );
        this.#processes.set(call, proc);
        return void op(proc.exited);
      }
      case "stdin":
        return this.#processes.get(call)!.write(Buffer.from(frame.value.data));
      case "stdinEnd":
        return this.#processes.get(call)!.end();
      case "signal":
        return this.#processes.get(call)!.signal(frame.value.name as NodeJS.Signals);
      case "pause":
        return this.#processes.get(call)!.pause();
      case "resume":
        return this.#processes.get(call)!.resume();
      case "streamRead": {
        const { root, path, max, window } = frame.value;
        const { opened, body } = s.readStream(root, path, { max: Number(max), window });
        const seen = op(opened.then(() => new Promise((end, fail) => body.once("end", end).once("error", fail))));
        body.on("data", (chunk: Buffer) => void seen.bytes.push(chunk));
        return void this.#reads.set(call, body);
      }
      case "streamWrite": {
        const { root, path, mode } = frame.value;
        const { body, done } = s.writeStream(root, path, { mode });
        this.#writes.set(call, body);
        return void op(done);
      }
      case "chunk":
        return void this.#writes.get(call)!.write(Buffer.from(frame.value.data));
      case "close":
        return void this.#writes.get(call)!.end();
      case "cancel":
        return void (this.#reads.get(call) ?? this.#writes.get(call))!.destroy();
      // The client gives credit by itself, as its reader reads.
      case "credit":
        return;
      default:
        throw new Error(`no caller of the Harness makes a ${frame.case}`);
    }
  }

  /** The caller wants nothing more of the call. */
  giveUp(call: number, t: TestContext): void {
    (this.#reads.get(call) ?? this.#writes.get(call))?.destroy();
    const proc = this.#processes.get(call);
    // A read has no cancel: its caller takes no notice of the answer.
    if (proc === undefined) return;
    // The client gives up on a process whose exit does not come after SIGKILL.
    t.mock.timers.enable({ apis: ["setTimeout"] });
    proc.signal("SIGKILL");
    t.mock.timers.tick(EXIT_AFTER_KILL_MS);
    t.mock.timers.reset();
  }

  #opens(call: number, p: Promise<unknown>): Seen {
    const seen: Seen = { settled: false, bytes: [] };
    this.seen.set(call, seen);
    p.then(
      (result) => Object.assign(seen, { result, settled: true }),
      (error: Error) => Object.assign(seen, { error, settled: true }),
    );
    return seen;
  }
}

/** A frame that the client sent, as text: the same for two frames with the same fields. */
function words({ call, kind, body }: Sent): string {
  const plain = (_: string, v: unknown) =>
    typeof v === "bigint" ? `${v}n` : v instanceof Uint8Array ? Buffer.from(v).toString("hex") : v;
  // How many names one call of a remove takes is the Harness's own choice.
  const fields = kind === "remove" ? { ...body, max: REMOVE_BATCH } : body;
  // The JSON of a Buffer is made before `plain` sees it, so the bytes are changed first.
  const flat = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, plain(k, v)]));
  return JSON.stringify([call, kind, Object.entries(flat).sort(([a], [b]) => (a < b ? -1 : 1))], plain);
}

test("the Harness has sessions of its own to run", () => assert.ok(sessions.length >= 50, `${sessions.length}`));

for (const session of sessions) {
  test(`session: ${session.name}`, async (t) => {
    const kc = makeKeyCert();
    const lines: string[] = [];
    const log = (line: string) => void lines.push(line);
    const listener = new GuestListener({ keyPem: kc.keyPem, certPem: kc.certPem, value: VALUE, log });
    const transport = new GuestTransport(listener);
    // How many bytes after the hello the client has taken.
    let taken = 0;
    const open = transport.open.bind(transport);
    transport.open = (sink) =>
      open({
        ended: (why) => sink.ended(why),
        data: (chunk) => {
          sink.data(chunk);
          taken += chunk.length;
        },
      });
    const events: unknown[] = [];
    const spawner = new Spawner({ transport, log, onEvent: (e) => void events.push(e) });
    const { port } = await listener.listening;
    const guest = connect({ host: "127.0.0.1", port, rejectUnauthorized: false, minVersion: "TLSv1.3" });
    let closed = false;
    guest.on("error", () => {}).on("close", () => (closed = true));
    await once(guest, "secureConnect");
    const sent: Sent[] = [];
    const reads = readsSent();
    guest.on("data", (chunk: Buffer) => void sent.push(...reads(chunk)));
    t.after(() => {
      guest.destroy();
      spawner.close();
    });

    const caller = new Caller(spawner);
    const givenUp = new Set<number>();
    /** The next frame of the client: not a credit, and not of a call that its caller gave up. */
    const nextSent = async (what: string): Promise<Sent> => {
      const at = () => sent.findIndex((f) => f.kind !== "credit" && !givenUp.has(f.call));
      await until(() => at() >= 0 || closed, `the client sends ${what}`);
      assert.ok(at() >= 0, `the connection ended before ${what}: ${lines.join("\n")}`);
      return sent.splice(at(), 1)[0]!;
    };
    let given = 0;
    let greeted = false;
    const give = async (bytes: Buffer) => {
      guest.write(bytes);
      if (!greeted) {
        greeted = true;
        return;
      }
      given += bytes.length;
      await until(() => taken >= given || closed, "the client reads the frame");
    };
    if (!session.greeting) await give(fromGuest(0, "hello", { value: VALUE }));

    let ends = false;
    const outputs = new Map<number, Buffer[]>();
    let eventsGiven = 0;
    for (const [i, step] of session.steps.entries()) {
      if (step.to !== undefined) {
        const want = fromJson(ToGuestSchema, step.to);
        const [expected] = readsSent()(atGuest.encode(want));
        caller.ask(want);
        assert.equal(words(await nextSent(want.frame.case!)), words(expected!), `step ${i}`);
      } else if (step.from !== undefined || step.fromHex !== undefined) {
        const wrong = session.steps[i + 1]?.ends === "peer";
        await give(bytesOf(step));
        if (step.cut !== undefined) guest.end();
        if (!wrong) assert.ok(!closed && !lines.some((l) => l.includes("broken")), `step ${i}: ${lines.join("\n")}`);
        if (wrong || step.from === undefined) continue;
        const { call, frame } = fromJson(FromGuestSchema, step.from);
        if (frame.case === "memoryKill" || frame.case === "memoryPeak") eventsGiven++;
        if ((frame.case === "part" || frame.case === "output") && !givenUp.has(call)) {
          outputs.set(call, [...(outputs.get(call) ?? []), Buffer.from(frame.value.data)]);
        }
        if (frame.case === "readResult" && !givenUp.has(call)) {
          await until(() => caller.seen.get(call)!.settled, "the read settles");
          assert.deepEqual(caller.seen.get(call)!.result, Buffer.from(frame.value.data));
        }
        if (frame.case === "error" && !givenUp.has(call)) {
          await until(() => caller.seen.get(call)!.settled, "the call fails");
          // The code, or, for Error in the place of an exit, a message with it.
          const error = caller.seen.get(call)!.error as (Error & { code?: string }) | undefined;
          assert.ok(`${error?.code} ${error?.message}`.includes(frame.value.code), String(error));
        }
      } else if (step.giveUp !== undefined) {
        givenUp.add(step.giveUp);
        caller.giveUp(step.giveUp, t);
      } else {
        assert.equal(step.ends, "peer", "a client never sends what makes the guest agent end the connection");
        assert.equal(i, session.steps.length - 1);
        ends = true;
      }
    }

    if (ends) {
      await until(() => closed, `the client closes the connection: ${lines.join("\n")}`);
      for (const [call, seen] of caller.seen) {
        await until(() => seen.settled, `call ${call} settles`);
      }
      const last = [...caller.seen.values()].at(-1);
      const over = session.steps.some((s) => (s.from as { exit?: unknown } | undefined)?.exit !== undefined);
      if (last !== undefined && !over && givenUp.size === 0) assert.ok(last.error instanceof SpawnerGoneError);
    } else {
      // The connection serves another call after the session.
      const more = spawner.stat("/x");
      const ask = await nextSent("one call more");
      assert.equal(ask.kind, "stat");
      await give(fromGuest(ask.call, "statResult", { kind: 1, size: 1n, mtimeMs: 1n, realpath: "/x" }));
      assert.equal((await more).kind, "file");
      assert.ok(!closed);
      for (const [call, seen] of caller.seen) await until(() => seen.settled, `call ${call} settles`);
      assert.deepEqual(
        sent.filter((f) => f.kind !== "credit" && !givenUp.has(f.call)),
        [],
        "the client sent nothing that the session does not hold",
      );
    }
    for (const [call, chunks] of outputs) {
      assert.deepEqual(Buffer.concat(caller.seen.get(call)!.bytes), Buffer.concat(chunks), `the bytes of call ${call}`);
    }
    assert.equal(events.length, eventsGiven);
    assert.ok(!lines.some((l) => l.includes("frame-threw")), lines.join("\n"));
  });
}
