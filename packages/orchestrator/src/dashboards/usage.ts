// The Usage dashboard (ADR-0087): what the runs of an Instance use, where it goes, and whether the
// count is complete. Each panel's title is the name that a metric's `reader` gives.

import {
  bars,
  counted,
  heatmap,
  legendOf,
  part,
  perInterval,
  stat,
  table,
  total,
  type By,
  type Dashboard,
} from "./kit.ts";

/** The color of each kind of token, the same on each panel of this dashboard. */
const TOKEN_COLORS: Readonly<Record<string, string>> = {
  input: "blue",
  output: "green",
  cache_read: "purple",
  cache_write: "orange",
};

/** The kinds of token that are input to a model: the tokens that it read, from the cache or not. */
const INPUT_KINDS = ["input", "cache_read", "cache_write"] as const;

/** The rows of the table "By Workflow, Agent and model". */
const BY_MODEL: By = ["workflow", "agent", "model"];
/** The rows of the table "By Workflow and Agent". The Turn counters have no `model` label. */
const BY_AGENT: By = ["workflow", "agent"];

/** The rates of a model: where a cost comes from, and when it is 0. */
const RATES =
  "A model has a cost only when it has rates: a model of a hosted provider has the rates of jr2's model catalog, and a model of your own endpoint has the `rates` that the config gives it. A model with no rates costs 0, and its tokens are still counted.";

export const usage: Dashboard = {
  uid: "jr2-usage",
  name: "Usage",
  title: "jr2 Usage",
  description:
    "The Usage of the runs of one jr2 Instance: what they use, where it goes (by Workflow, Agent and model), and whether the count is complete.",
  datasources: [],
  rows: [
    {
      title: "In the time range",
      panels: [
        stat({
          title: "Cost",
          description: `The cost of the Usage that the runs' records counted in the time range, in US dollars. ${RATES}`,
          w: 6,
          h: 4,
          expr: counted("jr2_usage_cost_usd"),
          unit: "currencyUSD",
          decimals: 2,
        }),
        stat({
          title: "Tokens",
          description:
            "All the tokens that the runs' records counted in the time range: input, output, cache read and cache write together. The panel 'Tokens by kind' shows each kind.",
          w: 6,
          h: 4,
          expr: counted("jr2_usage_tokens"),
          unit: "short",
        }),
        stat({
          title: "Cache part",
          description:
            "The part of the input tokens that the provider read from its cache: cache read / (input + cache read + cache write). When it is low and the input is high, the start of the conversation changes between requests, so the provider cannot use its cache. An endpoint that reports no cache shows 0.",
          w: 6,
          h: 4,
          expr: part("jr2_usage_tokens", { kind: "cache_read" }, undefined, { kind: INPUT_KINDS }),
          unit: "percentunit",
          noNumber: "no input tokens",
        }),
        stat({
          title: "Submissions with no Usage",
          description:
            "The Submissions in the time range whose Usage jr2 does not know, for example because the Harness restarted under them. Above 0, the cost and the tokens on this dashboard are a lower bound. `jr2 runs --status ended` shows `costComplete: false` for each such run, and `jr2 status <run>` says `at least`.",
          w: 6,
          h: 4,
          expr: counted("jr2_usage_unknown_submissions"),
          decimals: 0,
          unit: "short",
          steps: [{ value: 1, color: "orange" }],
        }),
      ],
    },
    {
      title: "Over time",
      panels: [
        bars({
          title: "Cost by Workflow",
          description: `The cost of the Usage that the runs' records counted in each interval, by Workflow. A Workflow that costs more than you expect is the one to read first. ${RATES}`,
          w: 8,
          h: 8,
          unit: "currencyUSD",
          series: [{ expr: perInterval("jr2_usage_cost_usd", ["workflow"]), legend: legendOf("workflow") }],
        }),
        bars({
          title: "Cost by model",
          description: `The cost of the Usage that the runs' records counted in each interval, by model. A model that is \`other\` is one that jr2 does not name in a label. ${RATES}`,
          w: 8,
          h: 8,
          unit: "currencyUSD",
          series: [{ expr: perInterval("jr2_usage_cost_usd", ["model"]), legend: legendOf("model") }],
        }),
        bars({
          title: "Tokens by kind",
          description:
            "The tokens that the runs' records counted in each interval, by kind: input, output, cache read and cache write. Much input and little cache read tells you that the provider cannot use its cache: see 'Cache part'.",
          w: 8,
          h: 8,
          unit: "short",
          series: [{ expr: perInterval("jr2_usage_tokens", ["kind"]), legend: legendOf("kind") }],
          colors: TOKEN_COLORS,
        }),
      ],
    },
    {
      title: "Runs",
      panels: [
        heatmap({
          title: "A run's cost",
          description: `The cost of each run at its end, for a run whose cost is more than 0. A point is an exemplar with the run id; when the Orchestrator sends spans, it also links to the trace of its run, so open a run that costs more than the others. ${RATES}`,
          w: 12,
          h: 8,
          histogram: "jr2_run_cost_usd",
          unit: "currencyUSD",
        }),
        heatmap({
          title: "A run's tokens",
          description:
            "The tokens of each run at its end (input, output, cache read and cache write), for a run with counted Usage. A point is an exemplar with the run id; when the Orchestrator sends spans, it also links to the trace of its run, so open a run that uses more tokens than the others.",
          w: 12,
          h: 8,
          histogram: "jr2_run_tokens",
          unit: "short",
        }),
      ],
    },
    {
      title: "Agents",
      panels: [
        table({
          title: "By Workflow, Agent and model",
          description: `For each Workflow, Agent and model in the time range: the cost, the tokens of each kind, and the part of the input from the cache. A low cache part with much input tells you that the start of that Agent's conversation changes between requests. ${RATES}`,
          w: 24,
          h: 9,
          by: { workflow: "Workflow", agent: "Agent", model: "Model" },
          columns: [
            { name: "Cost", expr: total("jr2_usage_cost_usd", {}, BY_MODEL), unit: "currencyUSD" },
            { name: "Input", expr: total("jr2_usage_tokens", { kind: "input" }, BY_MODEL), unit: "short" },
            { name: "Output", expr: total("jr2_usage_tokens", { kind: "output" }, BY_MODEL), unit: "short" },
            { name: "Cache read", expr: total("jr2_usage_tokens", { kind: "cache_read" }, BY_MODEL), unit: "short" },
            { name: "Cache write", expr: total("jr2_usage_tokens", { kind: "cache_write" }, BY_MODEL), unit: "short" },
            {
              name: "Cache part",
              expr: part("jr2_usage_tokens", { kind: "cache_read" }, BY_MODEL, { kind: INPUT_KINDS }),
              unit: "percentunit",
            },
          ],
        }),
        table({
          title: "By Workflow and Agent",
          description:
            "For each Workflow and Agent in the time range: the Turns that ended, the nudges in the time range for each Turn that ended in it, and the wakes. A nudge prompts a Turn again because it sent no pick: many nudges for each Turn tell you that the Agent does not pick, so read its conversation with `jr2 logs <run id> <agent>`. A wake prompts an open Turn again because its picks are allowed again.",
          w: 24,
          h: 8,
          by: { workflow: "Workflow", agent: "Agent" },
          columns: [
            { name: "Turns ended", expr: total("jr2_turns_ended", {}, BY_AGENT), unit: "short", decimals: 0 },
            {
              name: "Nudges for each Turn",
              expr: `${total("jr2_turn_nudges", {}, BY_AGENT)} / ${total("jr2_turns_ended", {}, BY_AGENT)}`,
              unit: "short",
            },
            { name: "Wakes", expr: total("jr2_turn_wakes", {}, BY_AGENT), unit: "short", decimals: 0 },
          ],
        }),
      ],
    },
  ],
};
