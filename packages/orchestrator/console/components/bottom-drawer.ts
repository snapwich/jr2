// The conversations drawer (ADR-0032, ADR-0023): the selected run's kept conversations, full width
// across the bottom of the page. Closed, it is a bar of tabs, one for each Agent of the Machine with
// the count of its conversations, and a dot on one whose Turn is open. Open, it shows the chosen
// Agent's conversations as a list, and one of them beside it, followed while its Turn is open: the
// prompt, folded, the model's words, each tool call folded with its answer, the picks, the Steering
// messages, the notices, the refusals, the cut and swept marks, and how the Turn ended. The Steering
// box is beside it, for a Caller with `steer` on a live run.
//
// The entries are store belief (main.ts reads them); the height is the viewer's own, kept in
// localStorage (a per-viewer convenience — the page works the same without it).

import { h, type JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { activeConversation, activeSlot, agentOf, may, slotRows, slotTabs, type Store } from "../store.ts";
import {
  foldEntries,
  promptLine,
  turnEnd,
  type ConversationEntry,
  type ConversationItem,
  type ConversationRow,
} from "../conversation.ts";
import { clock, incidentGroups } from "../run-record.ts";
import { placesOfRow, type Place } from "../places.ts";
import { AgentIcon } from "./icon.ts";
import type { AppApi } from "./app.ts";

const HEIGHT_KEY = "jr2.console.bottom.height";
const HEIGHT_DEFAULT = 360;
const HEIGHT_MIN = 120;

function storedHeight(): number {
  try {
    const value = Number(localStorage.getItem(HEIGHT_KEY));
    const kept = Number.isFinite(value) && value >= HEIGHT_MIN ? value : HEIGHT_DEFAULT;
    // A height kept on a taller window must leave room for the Machine on this one.
    return Math.min(kept, maxHeight());
  } catch {
    return HEIGHT_DEFAULT;
  }
}

/** The tallest the drawer goes: the Machine keeps at least 160px. */
function maxHeight(): number {
  return Math.max(HEIGHT_MIN, window.innerHeight - 160);
}

function keepHeight(height: number): void {
  try {
    localStorage.setItem(HEIGHT_KEY, String(Math.round(height)));
  } catch {
    // no storage (a private window, or blocked): the height lasts for this page only
  }
}

export function BottomDrawer(props: {
  store: Store;
  places: readonly Place[];
  canRead: boolean;
  api: AppApi;
}): JSX.Element | null {
  const { store, places, canRead, api } = props;
  const [height, setHeight] = useState(storedHeight);
  const run = store.selectedRunId;
  const workflow = store.workflow;
  const live = run !== null && store.runs.has(run);
  const canSteer = live && workflow !== null && may(store, "steer", workflow);
  // The observer's page has no conversation to show and no Agent to steer (ADR-0014).
  if (!canRead && !canSteer) return null;
  if (run === null) {
    return h(
      "section",
      { id: "bottom-drawer" },
      h("div", { class: "bottom-tabs dim" }, "Conversations: choose a run to read them"),
    );
  }

  const tabs = slotTabs(store, places);
  const slot = activeSlot(store) ?? tabs[0]?.slot ?? null;
  const open = store.bottom.open;
  const tab = tabs.find((t) => t.slot === slot);
  const rows = slotRows(store, slot);
  const row = activeConversation(store);
  const at = row ? rows.indexOf(row) : -1;
  const step = (by: number): void => {
    const next = rows[(at + by + rows.length) % rows.length];
    if (next) api.dispatch({ kind: "bottom", conversation: next.instanceId });
  };

  const startResize = (e: PointerEvent): void => {
    e.preventDefault();
    const startY = e.clientY;
    const startHeight = height;
    let last = startHeight;
    const move = (ev: PointerEvent): void => {
      last = Math.min(maxHeight(), Math.max(HEIGHT_MIN, startHeight + (startY - ev.clientY)));
      setHeight(last);
    };
    const up = (): void => {
      removeEventListener("pointermove", move);
      removeEventListener("pointerup", up);
      removeEventListener("pointercancel", up);
      keepHeight(last);
    };
    addEventListener("pointermove", move);
    addEventListener("pointerup", up);
    addEventListener("pointercancel", up);
  };

  return h(
    "section",
    {
      id: "bottom-drawer",
      class: open ? "bottom--open" : "",
      style: open ? { height: `${Math.min(height, maxHeight())}px` } : undefined,
    },
    open ? h("div", { class: "bottom-resize", title: "drag to change the height", onPointerDown: startResize }) : null,
    h(
      "div",
      { class: "bottom-tabs" },
      h(
        "button",
        {
          id: "bottom-toggle",
          title: open ? "close the conversations" : "open the conversations",
          onClick: () => api.dispatch({ kind: "bottom", open: !open }),
        },
        open ? "▾" : "▴",
      ),
      h("span", { class: "bottom-title" }, "Conversations of this run"),
      tabs.length
        ? tabs.map((t) =>
            h(
              "button",
              {
                key: t.slot,
                class: `slot-tab${t.slot === slot ? " tab--active" : ""}`,
                title: t.open ? `${t.slot}: a Turn is open` : t.slot,
                "data-slot": t.slot,
                onClick: () => api.dispatch({ kind: "bottom", open: true, slot: t.slot }),
              },
              t.open ? h("span", { class: "live-dot" }) : null,
              t.label,
              canRead ? h("strong", null, ` ${t.count}`) : null,
            ),
          )
        : h("span", { class: "dim" }, canRead ? "no Agent has a conversation in this run yet" : ""),
      open && rows.length > 1
        ? h(
            "span",
            { class: "bottom-step" },
            h("button", { id: "conversation-before", title: "the conversation before", onClick: () => step(-1) }, "‹"),
            h("span", null, `${at + 1} of ${rows.length}`),
            h("button", { id: "conversation-after", title: "the conversation after", onClick: () => step(1) }, "›"),
          )
        : null,
    ),
    open
      ? h(
          "div",
          { class: "bottom-body" },
          canRead && rows.length ? conversationList(rows, row, places, api) : null,
          h(
            "div",
            { class: "conversation-pane" },
            !canRead
              ? h("p", { class: "dim" }, "to read a conversation, the Caller needs the read scope")
              : row
                ? h(Conversation, { key: row.instanceId, store, row })
                : h(
                    "p",
                    { class: "dim" },
                    slot === null
                      ? "no Agent has a conversation in this run yet"
                      : `${tab?.label ?? agentOf(slot)} has no conversation in this run`,
                  ),
          ),
          canSteer && slot !== null
            ? h(SteeringBox, { key: `${run}/${slot}`, runId: run, slot, steerable: tab?.steerable ?? false, api })
            : null,
        )
      : null,
  );
}

/** One Agent's conversations, the first first: what each is about, how it ended, when it started and in
 *  which state. */
function conversationList(
  rows: readonly ConversationRow[],
  shown: ConversationRow | null,
  places: readonly Place[],
  api: AppApi,
): JSX.Element {
  return h(
    "ul",
    { id: "conversation-list" },
    rows.map((row) => {
      const end = turnEnd(row);
      const states = [...new Set(placesOfRow(places, row).map((p) => p.state))];
      // The last segment of the Instance ID tells one conversation of a slot from another.
      const id = row.instanceId.slice(row.instanceId.lastIndexOf("/") + 1);
      return h(
        "li",
        { key: row.instanceId },
        h(
          "button",
          {
            class: row === shown ? "selected" : "",
            title: row.instanceId,
            onClick: () => api.dispatch({ kind: "bottom", conversation: row.instanceId }),
          },
          h("span", { class: "one-line" }, row.title ?? "no title"),
          h("span", { class: `tone--${end?.tone ?? "dim"}` }, end?.text ?? ""),
          h(
            "span",
            { class: "dim small" },
            `${clock(row.startedAt)}${states.length ? ` in ${states.join(", ")}` : ""}`,
          ),
          h("span", { class: "dim small" }, id === row.agent ? "" : id),
        ),
      );
    }),
  );
}

/** One conversation. A live Turn is followed: the pane stays at the end while the reader is at the
 *  end, and a reader who scrolls up stays where they are. A closed one starts at its first entry. */
function Conversation(props: { store: Store; row: ConversationRow }): JSX.Element {
  const { store, row } = props;
  const entries: ConversationEntry[] = store.talk?.entries.get(row.instanceId) ?? [];
  const ended = store.talk?.ended.get(row.instanceId);
  const ref = useRef<HTMLDivElement>(null);
  const atEnd = useRef(row.open);
  useEffect(() => {
    const el = ref.current;
    if (el && atEnd.current) el.scrollTop = el.scrollHeight;
  }, [entries.length]);
  const onScroll = (): void => {
    const el = ref.current;
    if (el) atEnd.current = row.open && el.scrollHeight - el.scrollTop - el.clientHeight < 24;
  };
  const swept = row.swept ?? ended?.swept;
  const cut = (row.cut || ended?.cut) && !entries.some((e) => e.kind === "cut");
  const record = store.selectedRunId === null ? undefined : store.records.get(store.selectedRunId);
  const incidents = incidentGroups(record?.incidents?.filter((i) => i?.instanceId === row.instanceId));
  return h(
    "div",
    { id: "conversation", ref, onScroll },
    h("div", { class: "conversation-head dim" }, h(AgentIcon, null), `${row.agent} · ${row.instanceId}`),
    swept ? h("div", { class: "conv-mark conv-swept" }, `conversation swept: ${swept}`) : null,
    foldEntries(entries).map((item, i) => itemView(item, i)),
    cut ? h("div", { class: "conv-mark conv-cut" }, "cut: the conversation reached its size limit") : null,
    incidents.map((i, n) =>
      h(
        "div",
        { key: `incident ${n}`, class: "conv-end tone--bad" },
        h("span", null, i.each.length > 1 ? `${i.kind}, ${i.each.length} times` : i.kind),
        h("span", null, i.facts),
      ),
    ),
    turnEndView(row),
  );
}

/** How the newest Turn ended: the pick, or the fault with its reason. */
function turnEndView(row: ConversationRow): JSX.Element | null {
  const end = turnEnd(row);
  if (!end) return null;
  if (end.tone === "live")
    return h("div", { class: "conv-end dim" }, h("span", { class: "live-dot" }), "the Turn is open");
  const text = row.ended?.cause === "pick" ? `pick ${end.text}` : end.text;
  return h(
    "div",
    { id: "conversation-end", class: "conv-end dim" },
    h("span", null, "Turn ended"),
    h(
      "span",
      null,
      h("span", { class: `tone--${end.tone}` }, text),
      row.ended?.reason !== undefined ? `: ${row.ended.reason}` : "",
      row.ended?.at !== undefined ? ` at ${clock(row.ended.at)}` : "",
    ),
  );
}

/** The first line of a text, short, for a folded item's summary. */
function firstLine(text: string, max = 120): string {
  const line = text.split("\n", 1)[0] ?? "";
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

function itemView(item: ConversationItem, i: number): JSX.Element {
  switch (item.type) {
    case "text":
      return h("div", { key: i, class: "conv-text" }, item.text);
    case "thinking":
      return h(
        "details",
        { key: i, class: "conv-thinking" },
        h("summary", null, h("span", { class: "conv-label" }, "thinking"), ` ${firstLine(item.text)}`),
        h("div", { class: "conv-body" }, item.text),
      );
    case "prompt": {
      const lines = item.text.split("\n").length;
      return h(
        "details",
        { key: i, class: "conv-prompt" },
        h(
          "summary",
          null,
          h("span", { class: "conv-label" }, "prompt"),
          ` ${firstLine(promptLine(item.text))}`,
          lines > 1 ? h("span", { class: "conv-lines" }, ` ${lines} lines`) : null,
        ),
        h("div", { class: "conv-body" }, item.text),
      );
    }
    case "notice":
    case "steering":
      return h(
        "details",
        { key: i, class: `conv-${item.type}`, open: true },
        h("summary", null, h("span", { class: "conv-label" }, item.type), ` ${firstLine(item.text)}`),
        h("div", { class: "conv-body" }, item.text),
      );
    case "call": {
      const result = item.result;
      const label = result ? (result.error ? "refused" : "pick") : "tool";
      return h(
        "details",
        { key: i, class: `conv-call${result?.error ? " conv-refused" : ""}` },
        h(
          "summary",
          null,
          h("span", { class: "conv-label" }, label),
          ` ${item.tool}`,
          item.input ? h("span", { class: "dim" }, ` ${firstLine(item.input, 100)}`) : null,
        ),
        item.input ? h("div", { class: "conv-body" }, item.input) : null,
        result ? h("div", { class: "conv-body conv-answer" }, result.text) : null,
      );
    }
    default:
      return h(
        "div",
        { key: i, class: `conv-mark conv-${item.type}` },
        item.label ? `${item.label}: ${item.text}` : item.text,
      );
  }
}

/**
 * The Steering box (ADR-0002) beside the slot it steers. What the person types is theirs
 * (uncontrolled), and a refusal shows where they typed. A slot that the run says is not steerable
 * shows the box and cannot send.
 */
function SteeringBox(props: { runId: string; slot: string; steerable: boolean; api: AppApi }): JSX.Element {
  const { runId, slot, steerable, api } = props;
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const send = (e: Event): void => {
    e.preventDefault();
    const form = e.currentTarget as HTMLFormElement;
    const area = form.elements.namedItem("text") as HTMLTextAreaElement | null;
    const text = area?.value.trim() ?? "";
    if (!text) return setNote("write the message");
    setBusy(true);
    setNote(null);
    void api.steer(runId, slot, text).then((failure) => {
      setBusy(false);
      if (failure) return setNote(`not sent: ${failure}`);
      if (area) area.value = "";
      setNote(`sent to ${slot}: it reads the message at its next step`);
    });
  };
  return h(
    "form",
    { id: "steering-box", class: "schema-form steering-box", onSubmit: send },
    h("div", { class: "dim" }, steerable ? `steer ${slot}` : `${slot} cannot be steered now`),
    h("textarea", { name: "text", rows: 4, disabled: !steerable }),
    h("button", { type: "submit", disabled: busy || !steerable }, "send"),
    h("div", { class: note?.startsWith("sent to ") ? "dim" : "form-error", hidden: note === null }, note ?? ""),
  );
}
