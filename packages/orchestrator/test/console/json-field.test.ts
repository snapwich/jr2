// The start form's multi-line fields (ADR-0033, ADR-0070): an object or array property goes as JSON
// of its type; a Chart field, which the door schema marks with the TOML media type, goes as its
// text, line breaks and all, so a Chart wrapper's one-shot door can be started from the Console.

import assert from "node:assert/strict";
import { test } from "node:test";
import { CHART_MEDIA_TYPE, chartField, isChartField, jsonField } from "../../console/json-field.ts";
import { CHART_MEDIA_TYPE as SERVER_CHART_MEDIA_TYPE } from "../../src/chart/chart.ts";

test("an object property's text is sent as the object, never as a string", () => {
  assert.deepEqual(jsonField("tags", { type: "object" }, ' { "a": 1 } '), { a: 1 });
  assert.deepEqual(jsonField("tags", { type: "array" }, '["x"]'), ["x"]);
});

test("an empty JSON field is absent; text of the wrong type or not JSON names the field", () => {
  assert.equal(jsonField("tags", { type: "object" }, "  "), undefined);
  assert.throws(() => jsonField("tags", { type: "object" }, "{"), /^Error: tags: not valid JSON$/);
  assert.throws(() => jsonField("tags", { type: "object" }, "[1]"), /tags: must be a JSON object/);
  assert.throws(() => jsonField("tags", { type: "object" }, '"{}"'), /tags: must be a JSON object/);
  assert.throws(() => jsonField("tags", { type: "array" }, "{}"), /tags: must be a JSON array/);
});

test("a Chart field is a string with the TOML media type that the server states", () => {
  assert.equal(CHART_MEDIA_TYPE, SERVER_CHART_MEDIA_TYPE);
  assert.equal(isChartField({ type: "string", contentMediaType: "application/toml" }), true);
  assert.equal(isChartField({ type: "string", description: "the Chart" }), false, "a plain string field");
  assert.equal(isChartField({ type: "object", contentMediaType: "application/toml" }), false);
});

test("a Chart field's text is sent as given, its line breaks kept; white space alone is absent", () => {
  const text = 'initial = "a"\n\n[states.a]\ntype = "final"\n';
  assert.equal(chartField(text), text);
  assert.equal(chartField("  \n\t"), undefined);
  // Text that is not TOML goes too: the door names its fault.
  assert.equal(chartField("this is { not TOML"), "this is { not TOML");
});
