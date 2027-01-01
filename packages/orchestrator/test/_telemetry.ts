// The real listeners of the tap for a run host of a test: `tap` goes in its ports, `series` reads the text that a scrape gets,
// and `spans` has each span that the builder sent, checked against its row of SPANS.

import assert from "node:assert/strict";
import { createTap, type TapEvent, type TapEventType } from "../src/turns/tap.ts";
import { countTap } from "../src/telemetry/metrics-tap.ts";
import { createMetrics, type LevelSample } from "../src/telemetry/metrics.ts";
import { createTraceBuilder } from "../src/telemetry/trace-tap.ts";
import { checkSpan, type Span } from "../src/telemetry/trace.ts";

export function telemetry() {
  const tap = createTap();
  const metrics = createMetrics({ version: "v" });
  const spans: Span[] = [];
  const events: TapEvent[] = [];
  tap.listen(countTap(metrics));
  tap.listen(createTraceBuilder({ send: (span) => void spans.push(span) }).listen);
  tap.listen((event) => void events.push(event));
  return {
    tap,
    spans,
    of: <T extends TapEventType>(type: T) => events.filter((e): e is Extract<TapEvent, { type: T }> => e.type === type),
    levels: (source: () => LevelSample[]) => metrics.levels(source),
    /** The samples of a counter, or of the count of a histogram, that are not 0: the labels as the text has them, and the value. */
    series: (name: string): Record<string, number> => {
      const sample = new RegExp(`^${name}(?:_total|_count)?(?:\\{(.*)\\})? ([0-9.]+)$`);
      return Object.fromEntries(
        metrics
          .text()
          .split("\n")
          .flatMap((line) => {
            const found = sample.exec(line);
            return found !== null && Number(found[2]) > 0
              ? [[(found[1] ?? "").replaceAll('"', ""), Number(found[2])]]
              : [];
          }),
      );
    },
    /** The spans of this name. Each one is of a kind that SPANS has, with no attribute that its row does not name. */
    named: (name: string): Span[] => {
      for (const span of spans) assert.deepEqual(checkSpan(span), []);
      return spans.filter((span) => span.name === name);
    },
  };
}

/** The value of an attribute of a span. */
export const attribute = (span: Span, name: string): unknown => span.attributes[name]?.value;
