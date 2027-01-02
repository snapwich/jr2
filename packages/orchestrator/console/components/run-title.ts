// The title of a run (ADR-0009), as each list of runs and the run bar show it. Who started the run gave
// it, or the model of `titles` in the config wrote it: the hover text says which. It needs `read`, so
// without it a run shows its ID alone.

import { h, type JSX } from "preact";
import { runTitle, type Store } from "../store.ts";
import { shownText } from "../run-record.ts";

/** The title of a run, or null when the page has none: then its ID stands in its place. */
export function runTitleOf(store: Store, runId: string): JSX.Element | null {
  const title = runTitle(store, runId);
  if (title === null) return null;
  const text = shownText(title.text);
  return h("span", { class: "run-title", title: title.generated ? `${text} · a model wrote this title` : text }, text);
}
