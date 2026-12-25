// The Turn of a guest harness on `proxy` (ADR-0086, ADR-0059): the client of `proxy`'s loopback
// route `/_jr2/guest-turns`. For each Turn the Harness makes a token, gives it to `proxy` with the
// Turn's admitted models and the model target, and gives it to the guest harness as its API key.
// The guest harness then calls `https://model.jr2.internal`, and `proxy` forwards each call to the
// target with the Held secret in place of the Stand-in. When the Turn ends, the Harness withdraws the
// token: `proxy` refuses it from then on, ends each call of it that is in flight, and answers what the
// Turn spent, by model. That count is the Settlement's usage: `proxy` saw each answer, and jr2 trusts
// it. The stream of the guest harness comes from the Sandbox, so its own count is not used. For the
// same reason, `failed` is the one source of a Settlement's `provider` (ADR-0087): the calls of the
// Turn whose answer upstream was a failure, as `proxy` counted them — `limit`, a 429 or a 529;
// `other`, another status of 500 or more, or a call that did not reach the provider.
//
// The wire (W2):
//   POST   /_jr2/guest-turns        {id, token, target, standIn?, models}  → 201 {}
//   DELETE /_jr2/guest-turns/{id}   → 200 {byModel: {<model id>: {input, output, cacheRead, cacheWrite, requests}},
//                                            failed: {limit, other}}
//   DELETE /_jr2/guest-turns        → 200 {turns: {<id>: {byModel, failed}}}  (W2b: every token, as a
//                                            DELETE of each id would; an older `proxy` answers {})
//
// The Harness of a Custodian withdraws every token once when it starts, before it admits a Turn
// (`withdrawLeftTokens`): a restart of the Harness's container cuts its Turns, and the token of a cut
// Turn must not stay live in `proxy`, which did not restart. The answer holds what each such Turn
// spent, and the Harness writes it to its log: the Settlement of such a Turn was made by the rebuild,
// with no usage (ADR-0031).

import { logLine } from "@jr2/agent-protocol/log-line";
import { randomBytes, randomUUID } from "node:crypto";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelUsage, SubmissionUsage } from "@jr2/agent-protocol/wire";

/** The route of `proxy`'s loopback listener for the Turns of a guest harness. */
export const GUEST_TURNS_ROUTE = "/_jr2/guest-turns";

/** What `proxy` counted for one model of a Turn. */
export type GuestModelUsage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  requests: number;
};

/** What `proxy` counted for a Turn, by the model id that each request named. */
export type GuestTurnUsage = Record<string, GuestModelUsage>;

/** The calls of a Turn that failed upstream, as `proxy` counted them. */
export type GuestTurnFailed = { limit: number; other: number };

/** What a withdraw answers: the Turn's usage, and its failed calls (absent from a `proxy` that
 * counts none). */
export type GuestTurnWithdrawn = { byModel: GuestTurnUsage; failed?: GuestTurnFailed };

/** One Turn of a guest harness, as `proxy` takes it. */
export type GuestTurnRegistration = {
  /** 1 to 128 characters of `[A-Za-z0-9._-]`. */
  id: string;
  /** The Turn's token: 32 random bytes, base64url. */
  token: string;
  /** The model target of `proxy`'s config: `model-<provider>`. */
  target: string;
  /** The Stand-in of the provider's key (`jr2-held-<NAME>`), when the provider has a key: `proxy`
   * puts it on each request, and its own swap puts the key in its place. */
  standIn?: string;
  /** The ids that the Turn admits (`admittedModelIds`), 1 to 16. */
  models: string[];
};

/** `proxy` answered the registration of a Turn with a refusal: it holds no token of the Turn. */
export class GuestTurnRefused extends Error {}

/** A new Turn's id and token. */
export function newGuestTurn(): { id: string; token: string } {
  return { id: `turn-${randomUUID()}`, token: randomBytes(32).toString("base64url") };
}

/** How the Harness reaches `proxy`'s loopback route. */
export type GuestTurns = {
  register(turn: GuestTurnRegistration, signal?: AbortSignal): Promise<void>;
  /** Withdraw the token, and read the Turn's Usage and how many of its calls failed. All its
   * tries end within `withdrawMs`. */
  withdraw(id: string): Promise<GuestTurnWithdrawn>;
  /** Withdraw every token that `proxy` holds (W2b), and read what each of their Turns spent, by
   * the Turn's id. */
  withdrawAll(): Promise<Record<string, GuestTurnWithdrawn>>;
  /** The longest time that a withdraw takes, all its tries together. */
  readonly withdrawMs: number;
};

/** The longest time that `proxy` waits for the requests of a withdrawn token to end before it
 * answers the withdraw (`GuestDrain`, packages/custodian/internal/proxy/guest_turn.go). */
export const PROXY_DRAIN_MS = 5_000;

/**
 * The longest time that a withdraw takes, all its tries together (`GuestTurns.withdrawMs`). A token
 * that stays is a token that Workspace code can spend, so a try that fails at once (no connection, a
 * 5xx) is tried again, at most `WITHDRAW_TRIES` times. The first try can use all of this time: a try
 * that stopped before `proxy` drained the Turn's requests (`PROXY_DRAIN_MS`) would find the id gone,
 * and the Turn's usage lost. The held Settlement of a Turn waits longer than this (`claude-turn.ts`),
 * so the usage of a withdraw that ends in time is in the Settlement. When no try succeeds, one more
 * withdraw goes after the bound, to end the token: its usage is not read.
 */
export const WITHDRAW_MS = 2 * PROXY_DRAIN_MS;
const WITHDRAW_TRIES = 3;

/** The client of `proxy`'s loopback listener at `loopback` (`proxy-reach.ts`). */
export function guestTurnsAt(
  loopback: string,
  fetchImpl: typeof fetch = globalThis.fetch,
  withdrawMs: number = WITHDRAW_MS,
): GuestTurns {
  const base = `${loopback.replace(/\/+$/, "")}${GUEST_TURNS_ROUTE}`;
  return {
    withdrawMs,
    async register(turn, signal) {
      const res = await fetchImpl(base, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(turn),
        ...(signal ? { signal } : {}),
      });
      if (res.status !== 201) {
        throw new GuestTurnRefused(
          `proxy did not take the Turn's token: ${res.status} ${await bodyText(res)} (ADR-0086)`,
        );
      }
      await res.body?.cancel();
    },
    async withdraw(id) {
      // One bound for all the tries: each try has the time that is left.
      const deadline = Date.now() + withdrawMs;
      let last: unknown = new Error(`proxy did not answer the withdraw within ${withdrawMs} ms`);
      for (let attempt = 0; attempt < WITHDRAW_TRIES; attempt++) {
        if (attempt > 0) {
          // A pause before the next try, so a short fault of `proxy` (a restart) does not use up
          // the tries in a few milliseconds.
          const wait = Math.min(withdrawMs / 10, deadline - Date.now());
          if (wait <= 0) break;
          await new Promise((resolve) => setTimeout(resolve, wait));
        }
        const left = deadline - Date.now();
        if (left <= 0) break;
        try {
          const res = await fetchImpl(`${base}/${encodeURIComponent(id)}`, {
            method: "DELETE",
            signal: AbortSignal.timeout(left),
          });
          if (res.status !== 200) {
            last = new Error(`proxy did not withdraw the Turn's token: ${res.status} ${await bodyText(res)}`);
            // A 404 is an id that `proxy` does not hold: there is nothing to withdraw, and asking
            // again changes nothing.
            if (res.status === 404) throw last;
            continue;
          }
          return withdrawnOf(await res.json());
        } catch (err) {
          if (err === last) throw err;
          last = err;
        }
      }
      // The usage is lost, but the token can still be live: a try that timed out may not have come
      // to `proxy`. One more withdraw, after the bound and with no wait for it, ends the token.
      void fetchImpl(`${base}/${encodeURIComponent(id)}`, {
        method: "DELETE",
        signal: AbortSignal.timeout(withdrawMs),
      })
        .then((res) => res.body?.cancel())
        .catch(() => {});
      throw last instanceof Error ? last : new Error(String(last));
    },
    async withdrawAll() {
      const res = await fetchImpl(base, { method: "DELETE", signal: AbortSignal.timeout(withdrawMs) });
      if (res.status !== 200) {
        throw new Error(`proxy did not withdraw the tokens: ${res.status} ${await bodyText(res)}`);
      }
      return leftOf(await res.json().catch(() => undefined));
    },
  };
}

/**
 * Withdraw each token that `proxy` holds, when the Harness starts and before it admits a Turn (W2b,
 * ADR-0086). The Turns of an earlier Harness in the pod ended with its container, and the token of
 * such a Turn would stay live: Workspace code could spend it. A failure is logged, and the Harness
 * starts all the same: `proxy` may be an older one, or not up yet.
 */
export async function withdrawLeftTokens(turns: GuestTurns, log: (line: string) => void): Promise<void> {
  try {
    const left = await turns.withdrawAll();
    for (const [turn, { byModel, failed }] of Object.entries(left)) {
      // The count of a Turn that the restart cut: its Settlement has no usage, so the log is where
      // it is read (C-2 of the validation of v0.12.0).
      const sum = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0 };
      for (const u of Object.values(byModel)) {
        sum.input += u.input;
        sum.output += u.output;
        sum.cacheRead += u.cacheRead;
        sum.cacheWrite += u.cacheWrite;
        sum.requests += u.requests;
      }
      log(
        logLine("harness", [
          ["action", "left-turn"],
          ["turn", turn],
          ["models", Object.keys(byModel).join(",")],
          ["input", sum.input],
          ["output", sum.output],
          ["cache_read", sum.cacheRead],
          ["cache_write", sum.cacheWrite],
          ["requests", sum.requests],
          ["failed", (failed?.limit ?? 0) + (failed?.other ?? 0)],
          [
            "msg",
            "proxy withdrew the token of a Turn that a restart of this Harness cut; this is its count (ADR-0086)",
          ],
        ]),
      );
    }
  } catch (err) {
    log(
      logLine("harness", [
        ["action", "withdraw-failed"],
        ["error", err instanceof Error ? err.message : String(err)],
        ["msg", "proxy did not withdraw the tokens of the Turns before this start (ADR-0086)"],
      ]),
    );
  }
}

async function bodyText(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

/** The answer of a withdraw of every token, checked: each Turn's answer as `withdrawnOf` reads it.
 * An answer of an older `proxy` (`{}`) or out of its shape holds no Turn, and an entry out of its
 * shape is left out: the count is for the log alone. */
export function leftOf(body: unknown): Record<string, GuestTurnWithdrawn> {
  const turns = (body as { turns?: unknown } | null | undefined)?.turns;
  if (typeof turns !== "object" || turns === null || Array.isArray(turns)) return {};
  const out: Record<string, GuestTurnWithdrawn> = {};
  for (const [id, raw] of Object.entries(turns as Record<string, unknown>)) {
    try {
      out[id] = withdrawnOf(raw);
    } catch {
      // Not the shape of a withdraw's answer.
    }
  }
  return out;
}

/** The `byModel` of a withdraw's answer, checked: `proxy` is jr2's, but a wrong shape must not be a
 * NaN in a Settlement. */
export function usageOf(body: unknown): GuestTurnUsage {
  const byModel = (body as { byModel?: unknown } | null)?.byModel;
  if (typeof byModel !== "object" || byModel === null || Array.isArray(byModel)) {
    throw new Error(`proxy answered no byModel: ${JSON.stringify(body)?.slice(0, 200)}`);
  }
  const out: GuestTurnUsage = {};
  for (const [id, raw] of Object.entries(byModel as Record<string, unknown>)) {
    const u = (raw ?? {}) as Record<string, unknown>;
    const n = (key: string): number => {
      const v = u[key];
      return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
    };
    out[id] = {
      input: n("input"),
      output: n("output"),
      cacheRead: n("cacheRead"),
      cacheWrite: n("cacheWrite"),
      requests: n("requests"),
    };
  }
  return out;
}

/** A withdraw's answer, checked: its `byModel` (`usageOf`), and its `failed` when it is two
 * counts. A `failed` in another shape is none: it can only take a `provider` away, never add one. */
export function withdrawnOf(body: unknown): GuestTurnWithdrawn {
  const byModel = usageOf(body);
  const failed = (body as { failed?: unknown } | null)?.failed;
  if (typeof failed !== "object" || failed === null || Array.isArray(failed)) return { byModel };
  const { limit, other } = failed as Record<string, unknown>;
  const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
  if (!count(limit) || !count(other)) return { byModel };
  return { byModel, failed: { limit, other } };
}

/** The key of `byModel` for a model id that is not one of the Turn's models (`SubmissionUsage`). */
export const OTHER_MODEL = "other";

/**
 * A Turn's usage in the Settlement's shape: the tokens of each model summed, and the cost priced
 * from the catalog's rates of that model (US dollars per million tokens). `byModel` holds the same
 * Usage by model: each id of one of `models` under that model's specifier (`<provider>/<id>`), and
 * each other id under `other`, at a cost of 0 (no Turn admits one, so `proxy` cannot count one).
 * The fields are the sum of the entries of `byModel`. Undefined when `proxy` counted no request and
 * no token: the Settlement then carries zeros. A stream that was cut after its `message_start` has
 * tokens and no finished request, and it counts.
 */
export function priceGuestUsage(byModel: GuestTurnUsage, models: readonly Model<Api>[]): SubmissionUsage | undefined {
  let requests = 0;
  const split: Record<string, ModelUsage> = {};
  for (const [id, u] of Object.entries(byModel)) {
    requests += u.requests;
    const model = models.find((m) => m.id === id);
    const rate = model?.cost;
    const cost = rate
      ? (u.input * rate.input +
          u.output * rate.output +
          u.cacheRead * rate.cacheRead +
          u.cacheWrite * rate.cacheWrite) /
        1_000_000
      : 0;
    const key = model ? `${model.provider}/${model.id}` : OTHER_MODEL;
    const before = split[key] ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
    split[key] = {
      input: before.input + u.input,
      output: before.output + u.output,
      cacheRead: before.cacheRead + u.cacheRead,
      cacheWrite: before.cacheWrite + u.cacheWrite,
      cost: before.cost + cost,
    };
  }
  const sum: SubmissionUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
  for (const u of Object.values(split)) {
    sum.input += u.input;
    sum.output += u.output;
    sum.cacheRead += u.cacheRead;
    sum.cacheWrite += u.cacheWrite;
    sum.cost += u.cost;
  }
  const tokens = sum.input + sum.output + sum.cacheRead + sum.cacheWrite;
  if (requests === 0 && tokens === 0) return undefined;
  return { ...sum, byModel: split };
}
