// The Activity tab: what the selected run did, step by step (ADR-0032), and the emits that this page
// heard. An Agent's step has the title and the end of its conversation, and a click opens it. The
// steps come from the run's record, so they need `read`; the emits are on the open feed.

import { h, type JSX } from "preact";
import { activeConversation, runFacts, type Store } from "../store.ts";
import { clock, runSteps, type Step } from "../run-record.ts";
import { AgentIcon, GearIcon } from "./icon.ts";
import type { AppApi } from "./app.ts";

export function ActivityTab(props: { store: Store; canRead: boolean; api: AppApi }): JSX.Element {
  const { store, canRead, api } = props;
  const runId = store.selectedRunId;
  const record = runId === null ? undefined : store.records.get(runId);
  const steps = canRead ? runSteps(record, store.talk?.rows ?? [], runFacts(store, 0)?.status ?? null) : [];
  const open = store.bottom.open ? activeConversation(store)?.instanceId : undefined;
  return h(
    "div",
    null,
    runId === null
      ? h("p", { class: "dim" }, "choose a run to see its steps")
      : canRead
        ? h(
            "ol",
            { id: "run-steps" },
            record?.functionsDropped
              ? h(
                  "li",
                  { key: "dropped", class: "dim" },
                  `${record.functionsDropped} older Scripts and Queries are not listed`,
                )
              : null,
            record?.effectsDropped
              ? h("li", { key: "effects", class: "dim" }, `${record.effectsDropped} older Effects are not listed`)
              : null,
            steps.map((step, i) => stepRow(step, i, open, api)),
          )
        : h("p", { class: "dim" }, "to see the steps of a run, the Caller needs the read scope"),
    store.emits.length || !canRead
      ? h("section", { id: "emits" }, h("h3", null, "Emits"), h("ul", { id: "emit-log" }, emits(store)))
      : null,
  );
}

function stepRow(step: Step, i: number, open: string | undefined, api: AppApi): JSX.Element {
  const end = h("span", { class: `tone--${step.tone}` }, step.end);
  const at = h("span", { class: "dim", title: step.at ?? "" }, clock(step.at));
  const conversation = step.conversation;
  if (conversation === undefined) {
    const sign = h("span", null, step.kind === "effect" ? h(GearIcon, null) : null);
    return h(
      "li",
      { key: i, class: `step step--${step.kind}` },
      at,
      sign,
      h("span", { title: step.where }, step.text, step.why ? h("span", { class: "step-why" }, step.why) : null),
      end,
    );
  }
  return h(
    "li",
    { key: conversation },
    h(
      "button",
      {
        class: `step step--agent${conversation === open ? " selected" : ""}`,
        title: "read this conversation",
        onClick: () => api.dispatch({ kind: "bottom", open: true, conversation }),
      },
      at,
      h("span", null, h(AgentIcon, null)),
      h("span", null, h("span", { class: "step-agent" }, step.agent ?? ""), step.text),
      end,
    ),
  );
}

function emits(store: Store): JSX.Element | JSX.Element[] {
  if (!store.emits.length) return h("li", { class: "empty" }, "no emits yet");
  return store.emits.map((emitted) =>
    h("li", null, emitted.type, h("span", { class: "dim" }, emitted.runId.slice(0, 8))),
  );
}
