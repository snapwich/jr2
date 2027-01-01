// A fake Effector, in-process and socket-free (ADR-0010): an `EffectorTransport` that stands for
// the mutual TLS (ADR-0058, ADR-0068) to several replicas, so a test drives the real client. The
// transport proves both keys, so no request is signed; a peer that does not prove the Effector's
// key is a `KeyRefusal` of the transport (`forgePolls`). The test settles each Effect by hand,
// takes a replica down, restarts one (it forgets its Effects), or stops one (it refuses new ones).

import assert from "node:assert/strict";
import { KeyRefusal, PEER_KEY } from "@jr2/agent-protocol/pinned-tls";
import {
  type EffectState,
  type EffectorTransport,
  type HttpOutput,
  type RawAnswer,
  type StartRequest,
} from "../src/effects/effector-wire.ts";

type Held = { req: StartRequest; output?: unknown; pinned?: string; run?: string; waiters: Set<() => void> };
type FakeReplica = { name: string; address: string; effects: Map<string, Held>; down: boolean; stopping: boolean };

/** A connection refused, as Node's fetch reports one. */
const refused = (address: string): Error =>
  Object.assign(new Error(`connect ECONNREFUSED ${address}`), { code: "ECONNREFUSED", syscall: "connect" });

/** The routes of a pinned Script, at a transport that serves none. */
export const noBytes: EffectorTransport["sendBytes"] = async () => assert.fail("no route of a Script is served here");

export class FakeEffector {
  readonly replicas: FakeReplica[] = [];
  /** Every start that started an Effect: id and request, in order. */
  readonly starts: Array<{ id: string; req: StartRequest; replica: string }> = [];
  /** Every Effect a DELETE stopped, by id. */
  readonly stopped: string[] = [];
  /** Every Effect whose outcome a DELETE dropped, by id. */
  readonly dropped: string[] = [];
  /** Every request, as method and path. */
  readonly calls: Array<{ method: string; path: string; address: string }> = [];
  /** How long a poll holds before it answers `running`. */
  hold = 30;
  /** When set, the next start is taken by a replica and its answer lost (a reset). */
  loseNextAnswer = false;
  /** When set, every DELETE is refused a connection: a stop that does not reach the Effector. */
  stopsFail = false;
  /** When set, every DELETE answers 404: no replica holds the Effect (its start had not arrived). */
  stopsMissing = false;
  /** When set, every start gets a 429: the answers that the Effector holds are at their bound (ADR-0068). */
  full = false;
  /** When set, every start waits for it before a replica takes it: a start still on the wire. */
  startsHeld?: Promise<void>;
  /** Every id a DELETE named that no replica held: as the Effector keeps such a stop, a command
   * start with that id that arrives after it runs nothing (ADR-0067). */
  readonly keptStops = new Set<string>();
  /** What a DELETE settles a running command with: `exited` SIGTERM unless set (a stop that came
   * before the program started settles `unknown`). */
  stopOutcome: unknown = { outcome: "exited", ok: false, signal: "SIGTERM", stdout: "", stderr: "" };
  /** How many of the next polls (GET) meet a peer that does not prove the Effector's key — another
   * process on a stale address. */
  forgePolls = 0;
  /** When set, every answer's body is not the wire's shape (a jr2 defect). */
  malformed = false;
  /** The Agent's branch tip a Workspace's Effector reads for a push or a command that runs on a
   * commit and names no pin: its answer carries it (`pinned`). */
  tip = "a".repeat(40);

  /** A peer at every address that does not prove the Effector's key: each request is a key
   * refusal of the transport, and no replica gets it. */
  readonly impostor: boolean;

  constructor(names: string[] = ["effector-a"], opts: { impostor?: boolean } = {}) {
    this.impostor = opts.impostor ?? false;
    names.forEach((name, i) =>
      this.replicas.push({ name, address: `10.0.0.${i + 1}:8082`, effects: new Map(), down: false, stopping: false }),
    );
  }

  replica(name: string): FakeReplica {
    const r = this.replicas.find((x) => x.name === name);
    if (!r) throw new Error(`no replica ${name}`);
    return r;
  }

  /** Settle the newest Effect (or the named one), wherever it is held. */
  settle(output: HttpOutput | Record<string, unknown>, id = this.starts.at(-1)?.id): void {
    for (const r of this.replicas) {
      const held = id ? r.effects.get(id) : undefined;
      if (!held || held.output) continue;
      held.output = output;
      for (const wake of [...held.waiters]) wake();
    }
  }

  /** A dispatch's door answered with `run`, and its wait runs: the running state names it (ADR-0071). */
  name(run: string, id = this.starts.at(-1)?.id): void {
    for (const r of this.replicas) {
      const held = id ? r.effects.get(id) : undefined;
      if (!held || held.output) continue;
      held.run = run;
      for (const wake of [...held.waiters]) wake();
    }
  }

  /** A replica restarts: it forgets every Effect it held. */
  restart(name: string): void {
    const r = this.replica(name);
    for (const held of r.effects.values()) for (const wake of [...held.waiters]) wake();
    r.effects.clear();
  }

  transport: EffectorTransport = {
    proven: true,
    // The one route here with bytes is the stream of a command.
    sendBytes: async (address, method, path) => {
      const id = /^\/effects\/([^/]+)\/stream(?:\?offset=\d+)?$/.exec(path)?.[1];
      assert.ok(method === "GET" && id !== undefined, `${method} ${path} is not served here`);
      const replica = this.replicas.find((r) => r.address === address);
      if (!replica || replica.down) throw refused(address);
      return { status: 404, bytes: Buffer.from(JSON.stringify({ error: "no stream" })) };
    },
    replicas: async () => this.replicas.filter((r) => !r.down).map((r) => r.address),
    send: async (address, method, path, headers, body, signal) => {
      this.calls.push({ method, path, address });
      const replica = this.replicas.find((r) => r.address === address);
      if (!replica || replica.down || (method === "DELETE" && this.stopsFail)) throw refused(address);
      if (this.impostor) {
        throw new TypeError("fetch failed", {
          cause: new KeyRefusal(PEER_KEY, "the peer did not prove the pinned key (ADR-0058)"),
        });
      }
      // The mutual TLS sends no signature and no bearer: only the content type (ADR-0058).
      if (Object.keys(headers).join() !== "content-type") return { status: 400, headers: {}, body: "" };
      if (method === "GET" && this.forgePolls > 0) {
        this.forgePolls--;
        throw new TypeError("fetch failed", {
          cause: new KeyRefusal(PEER_KEY, "the peer did not prove the pinned key (ADR-0058)"),
        });
      }
      const answer = (status: number, value: unknown): RawAnswer => {
        const text = this.malformed ? JSON.stringify({ not: "the wire" }) : JSON.stringify(value);
        return { status, headers: {}, body: text };
      };
      const ofOutcome = path.endsWith("/outcome");
      const id = decodeURIComponent(path.replace(/^\/effects\//, "").replace(/\/outcome$/, ""));
      const stateOf = (held: Held | undefined): EffectState => ({
        effect: id,
        replica: { name: replica.name, address: replica.address },
        state: held === undefined ? "unknown" : held.output ? "settled" : "running",
        ...(held?.pinned ? { pinned: held.pinned } : {}),
        ...(held?.run ? { run: held.run } : {}),
        ...(held?.output ? { output: held.output as EffectState["output"] } : {}),
      });
      if (method === "POST") {
        if (this.startsHeld) await this.startsHeld;
        if (this.keptStops.has(id) && (JSON.parse(body) as StartRequest).kind === "command") {
          return answer(200, {
            ...stateOf(undefined),
            state: "settled",
            output: { outcome: "unknown", reason: "its state exited before the command started; it did not run" },
          });
        }
        const existing = replica.effects.get(id);
        if (existing) return answer(200, stateOf(existing));
        if (this.full) return answer(429, { error: "the answers that the Effector holds are at their bound" });
        if (replica.stopping) return answer(503, { error: "stopping", replica: { name: replica.name, address } });
        const req = JSON.parse(body) as StartRequest;
        const pinOf = (r: StartRequest): string | undefined =>
          "push" in r
            ? (r.push.pin ?? this.tip)
            : "command" in r && r.command.clone
              ? (r.command.clone.pin ?? this.tip)
              : undefined;
        const pinned = pinOf(req);
        const held: Held = { req, ...(pinned ? { pinned } : {}), waiters: new Set() };
        replica.effects.set(id, held);
        this.starts.push({ id, req: held.req, replica: replica.name });
        if (this.loseNextAnswer) {
          this.loseNextAnswer = false;
          throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
        }
        return answer(202, stateOf(held));
      }
      const held = replica.effects.get(id);
      if (ofOutcome) {
        // The drop of an outcome (ADR-0068). It keeps no stop.
        if (!held) return answer(404, stateOf(undefined));
        if (!["http", "mcp", "dispatch"].includes(held.req.kind) || !held.output) {
          return answer(405, {
            error: "DELETE, which drops the outcome of an http, an mcp or a dispatch that settled",
          });
        }
        replica.effects.delete(id);
        this.dropped.push(id);
        return answer(200, { ...stateOf(undefined), state: "dropped" });
      }
      if (!held) {
        if (method === "DELETE") this.keptStops.add(id);
        return answer(404, stateOf(undefined));
      }
      if (method === "DELETE") {
        // The stop route: a command's group is stopped, and a dispatch's wait
        // (ADR-0071); a push, an http or an mcp has none.
        if (held.req.kind !== "command" && held.req.kind !== "dispatch")
          return answer(405, { error: "POST or GET; DELETE stops a command or a dispatch's wait" });
        if (this.stopsMissing) return answer(404, stateOf(undefined));
        this.stopped.push(id);
        if (!held.output) {
          held.output =
            held.req.kind === "dispatch"
              ? { outcome: "unknown", reason: "the wait was stopped: its state exited" }
              : this.stopOutcome;
          for (const wake of [...held.waiters]) wake();
        }
        return answer(200, stateOf(held));
      }
      if (!held.output) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(done, this.hold);
          function done() {
            clearTimeout(timer);
            held!.waiters.delete(done);
            resolve();
          }
          held.waiters.add(done);
          signal?.addEventListener("abort", done, { once: true });
        });
      }
      if (signal?.aborted) throw new Error("aborted");
      return answer(200, stateOf(replica.effects.get(id)));
    },
  };
}
