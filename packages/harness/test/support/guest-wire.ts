// The guest agent's end of a connection, played by a test (ADR-0088): the frames that the spawner's client sent, and
// frames of the test's own, good or wrong. Each frame that the client sends is checked here as the guest agent checks
// it, so no test can pass on a request with a field that is not set.

import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { create } from "@bufbuild/protobuf";
import { atGuest, atHarness, decode } from "../../src/guest/guest-frame.ts";
import { FrameInput } from "../../src/guest/guest-input.ts";
import { FromGuestSchema, ToGuestSchema, type FromGuest } from "../../src/guest/guestpb/jr2/guest/v1/guest_pb.js";
import { Spawner, type ChannelSink, type GuestEvent, type SpawnerTransport } from "../../src/guest/spawner.ts";

/** A frame that the client sent: its call, its kind by the name of its field, and its fields. */
export type Sent = { call: number; kind: string; body: Record<string, unknown> };
/** The kind of a frame from the guest agent, by the name of its field. */
export type FromKind = NonNullable<FromGuest["frame"]["case"]>;

/** One frame from the guest agent. The fields are as the test gives them: one that is left out is absent. */
export function fromGuest(call: number, kind: FromKind, body: Record<string, unknown> = {}): Buffer {
  const frame = { case: kind, value: body } as unknown as FromGuest["frame"];
  return atHarness.encode(create(FromGuestSchema, { call, frame }));
}

/** Reads the client's frames out of its chunks. */
export function readsSent(): (chunk: Buffer) => Sent[] {
  const input = new FrameInput(atGuest, () => undefined);
  return (chunk) => {
    const out: Sent[] = [];
    for (let rest = chunk; ; ) {
      const next = input.next(rest);
      if (next === undefined) return out;
      if ("wrong" in next) assert.fail(`the client sent a frame that no guest agent takes: ${String(next.wrong)}`);
      const { message, refusal } = decode(ToGuestSchema, next.message);
      // A wrong value is the caller's, and the guest agent answers it with EINVAL.
      if (message === undefined) assert.fail(`the client sent a message of a wrong shape: ${String(refusal)}`);
      const { $typeName, ...body } = message.frame.value as unknown as Record<string, unknown>;
      out.push({ call: message.call, kind: message.frame.case!, body });
      rest = next.rest;
    }
  };
}

/** A spawner's client on a channel that the test drives. With `reply`, each frame that the client sends is answered
 * at once with the bytes that `reply` gives. */
export function wire(
  opts: {
    maxRead?: number;
    fileOpMs?: number;
    onEvent?: (event: GuestEvent) => void;
    reply?: (sent: Sent) => Buffer | undefined;
  } = {},
) {
  const sent: Sent[] = [];
  const lines: string[] = [];
  let sink: ChannelSink | undefined;
  let opened = 0;
  let killed = 0;
  const transport: SpawnerTransport = {
    ...(opts.maxRead !== undefined ? { maxRead: opts.maxRead } : {}),
    ...(opts.fileOpMs !== undefined ? { fileOpMs: opts.fileOpMs } : {}),
    restartWords: () => "a new channel is waited for",
    open(s) {
      sink = s;
      opened++;
      const read = readsSent();
      let ended = false;
      const end = (why: string) => {
        if (ended) return;
        ended = true;
        queueMicrotask(() => s.ended(why));
      };
      return {
        write: (frame) => {
          if (ended) return false;
          for (const f of read(frame)) {
            sent.push(f);
            const answer = opts.reply?.(f);
            if (answer !== undefined) queueMicrotask(() => ended || s.data(answer));
          }
          return true;
        },
        hold: () => {},
        room: async () => {},
        kill: () => {
          killed++;
          end("killed");
        },
        end: () => end("ended"),
      };
    },
  };
  const spawner = new Spawner({
    transport,
    log: (l) => lines.push(l),
    ...(opts.onEvent !== undefined ? { onEvent: opts.onEvent } : {}),
  });
  return {
    spawner,
    sent,
    lines,
    /** Bytes from the guest agent, on the channel that is there now. */
    bytes: (chunk: Buffer) => sink!.data(chunk),
    /** One frame from the guest agent. */
    push: (call: number, kind: FromKind, body?: Record<string, unknown>) => sink!.data(fromGuest(call, kind, body)),
    /** The last frame that the client sent, once there is one. */
    last: async (): Promise<Sent> => {
      for (let i = 0; i < 100 && sent.length === 0; i++) await sleep(1);
      return sent.at(-1)!;
    },
    of: (kind: string) => sent.filter((f) => f.kind === kind),
    opened: () => opened,
    killed: () => killed,
  };
}
