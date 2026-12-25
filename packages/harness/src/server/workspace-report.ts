// The figures of a Workspace, as its Harness reports them (ADR-0087): the highest memory use of the
// Sandbox's container that the guest agent's guard read (`GuestKills.peak`, ADR-0061), and
// `proxy`'s counts of its refusals (`GET /_jr2/refusals` on the pod's loopback, ADR-0059). Each
// Settlement of a Sandbox's Harness carries the report, and `GET /report` answers it, which the
// Orchestrator reads once more before it deletes the Sandbox.
//
// A Settlement is made at once (`Conversation.settle` is synchronous), so it carries the report that
// this module holds. The counts of `proxy` are read again at each Submission's end, and nothing
// waits for them: a Settlement carries the counts of the read before. `GET /report` waits for one
// read, bounded, so the last report is new.
//
// `proxy` is jr2's own and on the pod's loopback, but what it says is still checked for its shape:
// a body out of its form is no count, and the report keeps what it had. `boot` is `proxy`'s id for
// one start of its process: its counts start at 0 again with a new `boot`, so within one `boot` a
// count only goes up, and this module keeps the highest that it read.

import { logLine } from "@jr2/agent-protocol/log-line";
import { randomBytes } from "node:crypto";
import type { WorkspaceReport } from "@jr2/agent-protocol/wire";

/** The route of `proxy`'s loopback listener that gives its counts of refusals (ADR-0087). */
export const REFUSALS_ROUTE = "/_jr2/refusals";

/** `proxy`'s counts since its start `boot`: Egress list refusals apart from refused DNS queries,
 * and the dial guard refusals of `proxy`. */
export type ProxyRefusals = { boot: string; egress: number; dns: number; dialGuard: number };

/** Reads `proxy`'s counts. Throws when it cannot. */
export type RefusalsReader = (signal?: AbortSignal) => Promise<ProxyRefusals>;

/** The longest time that one read of `proxy`'s counts takes. */
export const REFUSALS_READ_MS = 5_000;
/** The longest time that `GET /report` waits for a read of `proxy`'s counts, far below the 2 s
 * that the Orchestrator gives the whole read before a delete (ADR-0087). */
export const REPORT_FRESH_MS = 1_000;
/** The most bytes of `/_jr2/refusals` that the Harness reads: its body is a few numbers. */
const MAX_REFUSALS_BYTES = 4 * 1024;
/** A `boot` as `proxy` writes one: short, and only these characters. */
const BOOT = /^[A-Za-z0-9._:-]{1,64}$/;

/** An id for one start of this Harness process (ADR-0087): random, and new at each start. */
export function harnessBoot(): string {
  return randomBytes(8).toString("hex");
}

/** A body of `/_jr2/refusals`, checked: its `boot` and its three counts, or undefined when it is
 * out of that form. */
export function refusalsOf(body: unknown): ProxyRefusals | undefined {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
  const { boot, egress, dns, dialGuard } = body as Record<string, unknown>;
  const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
  if (typeof boot !== "string" || !BOOT.test(boot)) return undefined;
  if (!count(egress) || !count(dns) || !count(dialGuard)) return undefined;
  return { boot, egress, dns, dialGuard };
}

/** A reader of `proxy`'s `/_jr2/refusals` at `loopback`. `fetchImpl` is a seam of the tests. */
export function refusalsReaderOf(loopback: string, fetchImpl: typeof fetch = globalThis.fetch): RefusalsReader {
  return async (signal) => {
    const timeout = AbortSignal.timeout(REFUSALS_READ_MS);
    const res = await fetchImpl(`${loopback.replace(/\/+$/, "")}${REFUSALS_ROUTE}`, {
      redirect: "manual",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`proxy answered ${res.status} for ${REFUSALS_ROUTE}`);
    }
    const text = await res.text();
    if (Buffer.byteLength(text) > MAX_REFUSALS_BYTES) throw new Error(`${REFUSALS_ROUTE} is longer than it can be`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`${REFUSALS_ROUTE} is not JSON`);
    }
    const refusals = refusalsOf(parsed);
    if (refusals === undefined) throw new Error(`${REFUSALS_ROUTE} is out of its form`);
    return refusals;
  };
}

export type WorkspaceReportsOptions = {
  /** The guard's highest reading and the container's limit (`GuestKills.peak`). Omitted, or
   * undefined, the report has no `memory`. */
  peak?: () => { peakBytes: number; limitBytes?: number } | undefined;
  /** `proxy`'s counts (`refusalsReaderOf`). Omitted, the report has no `refusals`. */
  refusals?: RefusalsReader;
  /** Where a read that failed is said: once, until a read passes again. */
  log?: (line: string) => void;
  /** The clock of `at`. */
  now?: () => Date;
};

/** The report of one Workspace, cached: `current` for a Settlement, `turnEnded` to read again,
 * `fresh` for `GET /report`. */
export class WorkspaceReports {
  readonly #peak: WorkspaceReportsOptions["peak"];
  readonly #read: RefusalsReader | undefined;
  readonly #log: (line: string) => void;
  readonly #now: () => Date;
  #refusals: ProxyRefusals | undefined;
  #reading: Promise<void> | undefined;
  #failSaid = false;

  constructor(options: WorkspaceReportsOptions = {}) {
    this.#peak = options.peak;
    this.#read = options.refusals;
    this.#log = options.log ?? ((line) => console.error(line));
    this.#now = options.now ?? (() => new Date());
  }

  /** The report now, from what this module holds. Throws nothing. */
  current(): WorkspaceReport {
    let peak: { peakBytes: number; limitBytes?: number } | undefined;
    try {
      peak = this.#peak?.();
    } catch {
      peak = undefined;
    }
    const refusals = this.#refusals;
    return {
      at: this.#now().toISOString(),
      ...(peak === undefined
        ? {}
        : {
            memory: {
              peakBytes: peak.peakBytes,
              ...(peak.limitBytes === undefined ? {} : { containerLimitBytes: peak.limitBytes }),
            },
          }),
      ...(refusals === undefined ? {} : { refusals: { ...refusals } }),
    };
  }

  /** A Submission ended: read `proxy`'s counts again. Nothing waits for it. */
  turnEnded(): void {
    void this.refresh();
  }

  /** The report after one read of `proxy`'s counts, which waits at most `boundMs`. */
  async fresh(boundMs: number = REPORT_FRESH_MS): Promise<WorkspaceReport> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.refresh(), new Promise<void>((resolve) => (timer = setTimeout(resolve, boundMs)))]);
    clearTimeout(timer);
    return this.current();
  }

  /** One read of `proxy`'s counts; a read that runs is joined, not started twice. Never rejects. */
  refresh(): Promise<void> {
    if (this.#read === undefined) return Promise.resolve();
    this.#reading ??= this.#readOnce().finally(() => {
      this.#reading = undefined;
    });
    return this.#reading;
  }

  async #readOnce(): Promise<void> {
    try {
      const read = await this.#read!();
      this.#failSaid = false;
      const held = this.#refusals;
      // Within one start of `proxy` a count only goes up: a read that crossed an older one keeps
      // the highest.
      this.#refusals =
        held !== undefined && held.boot === read.boot
          ? {
              boot: read.boot,
              egress: Math.max(held.egress, read.egress),
              dns: Math.max(held.dns, read.dns),
              dialGuard: Math.max(held.dialGuard, read.dialGuard),
            }
          : read;
    } catch (err) {
      if (this.#failSaid) return;
      this.#failSaid = true;
      this.#log(
        logLine("harness", [
          ["action", "refusals-unread"],
          ["error", err instanceof Error ? err.message : String(err)],
          ["msg", "cannot read proxy's counts of refusals: the report keeps the last counts (ADR-0087)"],
        ]),
      );
    }
  }
}
