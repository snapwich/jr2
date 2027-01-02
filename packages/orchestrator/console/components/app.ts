// The Console shell (ADR-0032): nav over a master–detail main — the fleet rail on the left; the
// selected workflow's Machine, or its runs, in the center, under the line of the run bar; the panel of tabs on the
// right; and under those the drawer with the selected run's conversations (ADR-0023). One pure
// render over the store plus the bootstrap's working state; Preact's diff replaces main.js's
// hand-rolled memo()/paint() machinery (ADR-0034). Which drawer tab the reader chose is view state
// like the zoom — component state, never the store's.

import { Fragment, h, type JSX } from "preact";
import { useMemo, useRef, useState } from "preact/hooks";
import { may, selectedRun, selectedRunGates, type Frame, type Store } from "../store.ts";
import { agentPlaces } from "../canvas.ts";
import type { MachineDoc } from "../machine.ts";
import { talkOfPlaces } from "../places.ts";
import type { LoginIssuer } from "../login.ts";
import type { RunsFilter } from "../runs-list.ts";
import { Nav } from "./nav.ts";
import { Fleet } from "./fleet.ts";
import { Drawer, type DrawerTab } from "./drawer.ts";
import { MachinePane } from "./machine-pane.ts";
import { RunBar } from "./run-bar.ts";
import { RunsPage } from "./runs-page.ts";
import { BottomDrawer } from "./bottom-drawer.ts";

/**
 * What the bootstrap (main.ts) hands the components: every write path in one object, so no
 * component ever reaches a fetch, the history API, or the canvas on its own. `dispatch` stays the
 * store's one door (ADR-0032 store-first); the rest wrap the guarded surface and the viewport.
 */
export type AppApi = {
  /** Fold one frame into the store and re-render — the ONLY way belief changes. A person's act: an
   *  address that it moves is a new entry of the history. */
  dispatch(frame: Frame): void;
  /** Move the selection: store, address, feed, diagram — `push` on a click. `runId` absent follows
   *  the newest live run, and `null` shows the Machine alone. `runs`: the Runs page with
   *  this filter, of each Workflow when `name` is null. */
  selectWorkflow(
    name: string | null,
    opts?: { push?: boolean; runId?: string | null; runs?: RunsFilter },
  ): Promise<void>;
  toggleStartForm(name: string): Promise<void>;
  /** POST the start body; resolves to an inline error string, or null when the run started. */
  startRun(name: string, body: Record<string, unknown>, title: string): Promise<string | null>;
  /** POST one gate event; same contract as {@link AppApi.startRun}. */
  deliverGate(runId: string, gate: string, event: string, body: Record<string, unknown>): Promise<string | null>;
  /** POST CANCEL to a run (ADR-0002); same contract as {@link AppApi.startRun}. */
  cancelRun(runId: string): Promise<string | null>;
  /** POST one Steering message to an Agent slot of a run; same contract as {@link AppApi.startRun}. */
  steer(runId: string, agent: string, text: string): Promise<string | null>;
  /** Read the next page of the Runs page. */
  moreRuns(): void;
  /** Keep a typed credential (empty clears it) and ask `GET /whoami` what it may do. */
  setToken(value: string): void;
  /** Go to an issuer to log in (OIDC code + PKCE, ADR-0032). */
  login(issuer: LoginIssuer): void;
  /** The canvas reports its zoom readout through here (the pane renders it). */
  onScale(pct: number): void;
  zoomIn(): void;
  zoomOut(): void;
  zoomReset(): void;
  zoomFit(): void;
  /** Bring a node of the diagram into view. */
  reveal(nodeId: string): void;
};

/** The center pane's working state — the machine doc in hand (or why there is none). Fetch
 *  bookkeeping like main.ts's doc cache, deliberately NOT store belief: the doc is structure the
 *  server serves, and `dispatch` stays the only door into what the page believes. */
export type MachineView = {
  doc: MachineDoc | null;
  /** `/` — nothing selected; the canvas says what to do instead. */
  placeholder: string | null;
  /** An error ("no workflow"), or — with `notice` — a caveat about the diagram (opaque states). */
  note: { text: string; notice: boolean } | null;
};

export function App(props: {
  store: Store;
  view: MachineView;
  zoomPct: number;
  initialToken: string;
  logins: readonly LoginIssuer[];
  loginNote: string | null;
  schemas: ReadonlyMap<string, unknown>;
  api: AppApi;
}): JSX.Element {
  const { store, view, zoomPct, initialToken, logins, loginNote, schemas, api } = props;
  const run = selectedRun(store);
  const canRead = store.workflow !== null && may(store, "read", store.workflow);
  // The tab that the person chose; until then the panel shows what the page's state asks for.
  const [chosenTab, setChosenTab] = useState<DrawerTab | null>(null);
  // A click on a box shows its state in the Machine tab; a second click deselects it, and the panel
  // goes back to the tab that the person had.
  const tabBefore = useRef<DrawerTab | null>(null);
  const onSelectNode = (nodeId: string): void => {
    if (nodeId === store.selectedNodeId) setChosenTab(tabBefore.current);
    else {
      if (chosenTab !== "machine") tabBefore.current = chosenTab;
      setChosenTab("machine");
    }
    api.dispatch({ kind: "selectNode", nodeId });
  };
  // The Runs page has the width of the right panel, so a tab that the nav asks for shows the graph.
  const onNavTab = (tab: DrawerTab): void => {
    setChosenTab(tab);
    if (store.runsPage.open) api.dispatch({ kind: "runsPage", open: false });
  };
  const runsPage = store.runsPage.open;
  // Where the Agents are on the diagram, and the conversations of each.
  const places = useMemo(() => agentPlaces(view.doc, run), [view.doc, run]);
  const rows = canRead ? store.talk?.rows : undefined;
  const talk = useMemo(() => (rows ? talkOfPlaces(places, rows) : null), [places, rows]);
  return h(
    Fragment,
    null,
    h(Nav, { store, initialToken, logins, loginNote, onChooseTab: onNavTab, api }),
    h(
      "main",
      null,
      h(
        "div",
        { id: "work" },
        h(Fleet, { store, schemas, api }),
        h(
          "div",
          { id: "upper", class: runsPage ? "upper--runs" : "" },
          h(
            "div",
            { id: "center" },
            h(RunBar, { store, onOpenRun: () => setChosenTab("run"), api }),
            h(MachinePane, {
              view,
              run,
              selectedNodeId: store.selectedNodeId,
              gates: selectedRunGates(store),
              talk,
              zoomPct,
              onSelectNode,
              api,
            }),
            runsPage ? h(RunsPage, { store, api }) : null,
          ),
          h(Drawer, { store, doc: view.doc, places, canRead, chosenTab, onChooseTab: setChosenTab, api }),
        ),
      ),
      // Full width under the rail, the Machine and the right panel (ADR-0032).
      runsPage ? null : h(BottomDrawer, { store, places, canRead, api }),
    ),
  );
}
