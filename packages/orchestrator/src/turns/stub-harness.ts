// The wire-compatible stub Harness (ADR-0011: dev stubbing happens at the wire, not in the actor).
// The e2e world hosts it on localhost, so a workflow with no Workspace runs with no data plane. An
// endpoint is only a URL: the Agent actor has ONE code path and cannot tell that the Harness is a
// stub. The stub admits a Turn and records the admission. It never acts for an Agent: e2e plays the
// Agent against `/mcp/<iid>` (ADR-0031), and the Machine parks as it parks against a real Harness
// that is silent.
//
// The wire (ADR-0027; `@jr2/harness` serves it for real). The stub keeps a log of chunks for each
// conversation; an offset is an index into that log, as the real Harness's offset is.
//   POST /agents/:name/:id  {message, cwd?, definition, model?, thinkingLevel?, notices?, steering?, kept?}
//        → 200 { streamUrl, offset, submissionId }. `offset` is the end of the log at the admission.
//        (`message` and `cwd` are the Turn's Frame, ADR-0057. `kept` admits as any POST does: the stub
//        keeps every conversation.)
//   GET  /agents/:name/:id?offset=…[&view=updates]  → 200, the chunks from `offset` to the end of the
//        log, with `stream-next-offset` (the end of the log) and `stream-up-to-date: true`.
//   GET  /agents/:name/:id?…&live=long-poll         → the same answer at once when the log has a chunk
//        at or after `offset`; otherwise parked until a chunk comes, or 204 with the same headers
//        after `longPollMs`.
//   POST /agents/:name/:id/abort  [{cause?, submissionId?}] → 200 { aborted }
//   GET  /agents/:name/:id?view=history             → 200 { …, settlements }
//   GET  /memory-kills                              → 200 { kills: [] } (a stub runs no process, ADR-0062)
//
// A stub Submission ends in one way only: the sweep (ADR-0024). The abort settles each Submission
// of the conversation that is not settled, in admission order, as the real Harness does: the
// running one (the first) `ended` when the cause is `pick` and names its id, else `aborted`; each one
// queued behind it `aborted`. An `aborted` Settlement has the error `submission_aborted`. Each
// Settlement goes on the stream as a `submission-settled` chunk, and into the history view's
// `settlements`, with a Usage: the running Submission gets the scripted Usage (zeros when no script
// gives one), and each queued Submission gets zeros, because it never ran. The Usage of the
// running Submission is the script at the time of the abort. With `settleDelayMs`, the chunks and
// the history entries come that long after the abort; the abort answers at once.
//
// What a reader sees. The actor of a Turn is stopped before the sweep, so the stub's Settlement is
// read by a `wait` that starts at the admission's offset: it reads every chunk after the admission
// and takes the one with its own `submissionId`. A second Submission of the conversation is
// admitted at the end of the log, after the first one's chunk when the first one settled before it,
// and before that chunk when the chunk is still to come; `wait` skips a chunk of another
// Submission. A `wait` that starts again at the admission's offset (an actor attached again after a
// restore) reads the same chunk again. A Submission that is never swept is never settled, and its
// `wait` parks.

import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import {
  STREAM_NEXT_OFFSET_HEADER,
  SUBMISSION_ABORTED,
  type ModelUsage,
  type Notice,
  type SteeringMessage,
  type SubmissionSettledEvent,
  type SubmissionUsage,
} from "@jr2/agent-protocol/wire";

/** One admission of an Agent: which slot, which durable exchange, this Turn's FRAME (the prompt
 * and where it works — ADR-0057), the DEFINITION the Machine's slot carried here (ADR-0049), and
 * this Submission's dials (ADR-0018) — captured so a mechanics-tier test can assert which Agent a
 * state ran, at what settings and in which directory, exactly as it asserts the prompt. The stub
 * is inert and never READS any of it: a real Harness runs the Turn, this one only proves each
 * piece rode the wire. */
export type Admission = {
  agentName: string;
  instanceId: string;
  message?: string;
  /** Where the Working tools would be rooted (ADR-0057). Absent when the Turn carried no `cwd`,
   * which is the workspace-less run a real Harness answers with `/work`. */
  cwd?: string;
  definition?: Record<string, unknown>;
  model?: string;
  thinkingLevel?: string;
  /** The notices the admission carried (ADR-0062). Absent when it carried none. */
  notices?: Notice[];
  /** The Steering messages the admission carried (ADR-0002). Absent when it carried none. */
  steering?: SteeringMessage[];
};

/** One settled Submission, in the shape that `history()` reports it. The stub settles a Submission
 * only at an abort (ADR-0024), so `outcome` is one of the two that a sweep gives. `error` is
 * `submission_aborted` on an `aborted` one and absent on an `ended` one. */
export type StubSettlement = {
  submissionId: string;
  outcome: "ended" | "aborted";
  error?: { type: typeof SUBMISSION_ABORTED };
  usage: SubmissionUsage;
};

/** What the stub's Settlements carry. `usage`: the Usage of the running Submission at an abort;
 * absent, zeros. A queued Submission always gets zeros. `settleDelayMs`: how long after an abort
 * the Settlements go on the stream and into the history view; absent or 0, before the abort
 * answers. */
export type StubScript = { usage?: SubmissionUsage; settleDelayMs?: number };

export type StubHarnessOptions = StubScript & {
  /** Listen port. Default 0 → ephemeral (read back from `url`). */
  port?: number;
  /** Listen hostname. Default `127.0.0.1`. */
  hostname?: string;
  /** How long a live long-poll parks before answering "nothing yet". Default 25s. */
  longPollMs?: number;
};

export type RunningStubHarness = {
  /** The base URL — what a test workflow passes as its run-input `endpoint`. */
  url: string;
  /** Admissions seen so far (assertable in tests: which agents were admitted, with what). */
  admissions: Admission[];
  /** Set the script for each abort from now on. It replaces the whole script: a field that is
   * absent goes back to its default (zeros, no delay). */
  settleWith: (script: StubScript) => void;
  close: () => Promise<void>;
};

/** The Usage of a Submission that no model answered. */
const ZERO_USAGE: ModelUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };

const AGENT_PATH = /^\/agents\/([^/]+)\/([^/]+)$/;
const ABORT_PATH = /^\/agents\/([^/]+)\/([^/]+)\/abort$/;

/** The log of one conversation's stream, and the long-polls parked on it. */
type Conversation = { log: SubmissionSettledEvent[]; waiters: Set<() => void> };

/** Start the stub Harness. It never acts: it admits, holds the stream open, and settles at an
 * abort. */
export async function startStubHarness(opts: StubHarnessOptions = {}): Promise<RunningStubHarness> {
  const hostname = opts.hostname ?? "127.0.0.1";
  const longPollMs = opts.longPollMs ?? 25_000;
  const admissions: RunningStubHarness["admissions"] = [];
  let script: StubScript = { usage: opts.usage, settleDelayMs: opts.settleDelayMs };
  let submissionSeq = 0;

  // A stub Submission never settles on its own, so "not settled" is "admitted and not yet swept".
  // An abort sweeps all of them: the running Submission and each one queued behind it (ADR-0024).
  const unsettled = new Map<string, string[]>();
  const settlements = new Map<string, StubSettlement[]>();
  const conversations = new Map<string, Conversation>();
  const key = (agentName: string, instanceId: string) => `${agentName}/${instanceId}`;
  const conversationOf = (k: string): Conversation => {
    let c = conversations.get(k);
    if (!c) conversations.set(k, (c = { log: [], waiters: new Set() }));
    return c;
  };

  // Settlements that wait for `settleDelayMs`; close() clears them.
  const delayed = new Set<NodeJS.Timeout>();

  /** Put the Settlements on the conversation's stream and into its history, and wake the parked
   * long-polls. */
  const settle = (k: string, instanceId: string, settled: StubSettlement[]) => {
    const c = conversationOf(k);
    for (const s of settled) {
      c.log.push({
        type: "submission-settled",
        conversationId: instanceId,
        position: { batch: c.log.length, index: 0 },
        ...s,
      });
    }
    settlements.set(k, [...(settlements.get(k) ?? []), ...settled]);
    const woken = [...c.waiters];
    c.waiters.clear();
    for (const wake of woken) wake();
  };

  /** The chunks from `offset` to the end of the log. An offset that does not parse reads from the
   * start, as the real Harness reads it. */
  const updates = (c: Conversation | undefined, offset: string | null) => {
    const log = c?.log ?? [];
    const n = Number.parseInt(offset ?? "", 10);
    const from = Number.isInteger(n) && n >= 0 ? Math.min(n, log.length) : 0;
    return {
      events: log.slice(from),
      headers: { [STREAM_NEXT_OFFSET_HEADER]: String(log.length), "stream-up-to-date": "true" },
    };
  };

  const answer = (res: ServerResponse, view: ReturnType<typeof updates>, status: 200 | 204) => {
    if (status === 204) {
      res.writeHead(204, view.headers);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json", ...view.headers });
    res.end(JSON.stringify(view.events));
  };

  // Parked long-polls hold sockets open; close() must sever them or it hangs on graceful close.
  const sockets = new Set<Socket>();

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://stub");

    // End every Submission of one conversation that is not settled (`agents.abort`, ADR-0024).
    // Answers `{ aborted }`: whether there was anything to end, as the real Harness does.
    const aborting = req.method === "POST" && ABORT_PATH.exec(url.pathname);
    if (aborting) {
      const [, agentName, instanceId] = aborting as unknown as [string, string, string];
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk));
      req.on("end", () => {
        const sent = safeParse(body) as { cause?: unknown; submissionId?: unknown } | undefined;
        const id = decodeURIComponent(instanceId);
        const k = key(decodeURIComponent(agentName), id);
        const ended = unsettled.get(k)?.splice(0) ?? [];
        const byPick = sent?.cause === "pick" && sent.submissionId === ended[0];
        const settled: StubSettlement[] = ended.map((submissionId, i) => ({
          submissionId,
          ...(byPick && i === 0
            ? { outcome: "ended" as const }
            : { outcome: "aborted" as const, error: { type: SUBMISSION_ABORTED } }),
          usage: i === 0 ? { ...(script.usage ?? ZERO_USAGE) } : { ...ZERO_USAGE },
        }));
        const delayMs = script.settleDelayMs ?? 0;
        if (settled.length > 0 && delayMs > 0) {
          const timer = setTimeout(() => {
            delayed.delete(timer);
            settle(k, id, settled);
          }, delayMs);
          delayed.add(timer);
        } else if (settled.length > 0) settle(k, id, settled);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ aborted: ended.length > 0 }));
      });
      return;
    }

    // The pod's memory kills (ADR-0062): a stub runs no process, so none. Answered, not a 404, so a
    // Turn the stub admits logs no failed read.
    if (req.method === "GET" && url.pathname === "/memory-kills") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ kills: [] }));
      return;
    }

    // The title of a run (ADR-0031): the stub has no model, so the title is the input that it read.
    if (req.method === "POST" && url.pathname === "/title") {
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk));
      req.on("end", () => {
        const sent = safeParse(body) as { input?: string } | undefined;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ title: `stub: ${sent?.input ?? ""}` }));
      });
      return;
    }

    const match = AGENT_PATH.exec(url.pathname);
    if (!match) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: `stub harness: no route ${url.pathname}` }));
      return;
    }
    const [, agentName, instanceId] = match as unknown as [string, string, string];
    const k = key(decodeURIComponent(agentName), decodeURIComponent(instanceId));

    if (req.method === "POST") {
      // Admission: accept the prompt and mint the durable handle. Nothing acts.
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk));
      req.on("end", () => {
        const sent = safeParse(body) as
          | {
              message?: string;
              cwd?: string;
              definition?: Record<string, unknown>;
              model?: string;
              thinkingLevel?: string;
              notices?: Notice[];
              steering?: SteeringMessage[];
            }
          | undefined;
        const admission: Admission = {
          agentName: decodeURIComponent(agentName),
          instanceId: decodeURIComponent(instanceId),
          message: sent?.message,
          // Recorded only when the Frame carried one, so an admission without a `cwd` reads as
          // the absence it is rather than a directory the state never named (ADR-0057).
          ...(sent?.cwd === undefined ? {} : { cwd: sent.cwd }),
          ...(sent?.definition ? { definition: sent.definition } : {}),
          ...(sent?.model ? { model: sent.model } : {}),
          ...(sent?.thinkingLevel ? { thinkingLevel: sent.thinkingLevel } : {}),
          ...(sent?.notices?.length ? { notices: sent.notices } : {}),
          ...(sent?.steering?.length ? { steering: sent.steering } : {}),
        };
        admissions.push(admission);
        const submissionId = `stub-${++submissionSeq}`;
        unsettled.set(k, [...(unsettled.get(k) ?? []), submissionId]);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            streamUrl: `http://${hostname}:${port}${url.pathname}`,
            offset: String(conversationOf(k).log.length),
            submissionId,
          }),
        );
      });
      return;
    }

    if (req.method === "GET" && url.searchParams.get("view") === "history") {
      // The conversation snapshot (`agents.history`). Messages are not modeled — the stub has no
      // model — but SETTLEMENTS are: `settlements[].outcome` is how a Turn's end is seen from
      // outside (ADR-0024), and `settlements[].usage` is the Usage that the stream carried.
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          v: 1,
          conversationId: decodeURIComponent(instanceId),
          offset: String(conversations.get(k)?.log.length ?? 0),
          messages: [],
          settlements: settlements.get(k) ?? [],
        }),
      );
      return;
    }

    if (req.method === "GET") {
      // A read of the stream. A catch-up read answers at once. A live long-poll answers at once
      // when there is a chunk to give; otherwise it parks until a Settlement comes or the poll
      // times out (204).
      const offset = url.searchParams.get("offset");
      const now = updates(conversations.get(k), offset);
      if (url.searchParams.get("live") !== "long-poll" || now.events.length > 0) {
        answer(res, now, 200);
        return;
      }
      const c = conversationOf(k);
      const wake = () => {
        clearTimeout(timer);
        answer(res, updates(c, offset), 200);
      };
      const timer = setTimeout(() => {
        c.waiters.delete(wake);
        answer(res, updates(c, offset), 204);
      }, longPollMs);
      c.waiters.add(wake);
      req.on("close", () => {
        clearTimeout(timer);
        c.waiters.delete(wake);
      });
      return;
    }

    res.writeHead(405, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: `stub harness: ${req.method} not supported` }));
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  const port = await new Promise<number>((resolve) => {
    server.listen(opts.port ?? 0, hostname, () => resolve((server.address() as AddressInfo).port));
  });

  return {
    url: `http://${hostname}:${port}`,
    admissions,
    settleWith: (next) => {
      script = { usage: next.usage, settleDelayMs: next.settleDelayMs };
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        for (const timer of delayed) clearTimeout(timer);
        delayed.clear();
        server.close((err) => (err ? reject(err) : resolve()));
        for (const socket of sockets) socket.destroy(); // sever parked long-polls
      }),
  };
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
