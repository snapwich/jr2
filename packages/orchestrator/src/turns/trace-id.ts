// The trace id of a run (ADR-0087), from its run id alone, so that an Incident's log line, an exemplar
// and a span name one trace. The ids of the spans are in telemetry/trace.ts.

import { createHash } from "node:crypto";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const sha256Hex = (text: string): string => createHash("sha256").update(text).digest("hex");
/** `hex`, or the same length of hex that ends in `1` when `hex` is all zeros (an invalid id). */
export const notZero = (hex: string): string => (/^0+$/.test(hex) ? `${hex.slice(0, -1)}1` : hex);

/**
 * The trace id of a run: 32 lowercase hex characters. A run id that is a UUID gives its own 32 hex
 * digits; another run id gives the first 16 bytes of its SHA-256. Never all zeros. The same run id
 * always gives the same trace id.
 *
 * @example traceIdOf("0b6e0c8e-4f0b-4c4e-9a7a-6a1f2d3c4b5a") === "0b6e0c8e4f0b4c4e9a7a6a1f2d3c4b5a"
 */
export function traceIdOf(runId: string): string {
  const hex = UUID.test(runId) ? runId.replaceAll("-", "").toLowerCase() : sha256Hex(runId).slice(0, 32);
  return notZero(hex);
}
