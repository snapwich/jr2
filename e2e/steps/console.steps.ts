// Browser-tier steps (@console, ADR-0010 as amended): drive the Console the scenario's own
// orchestrator serves, through the real Chromium the `Before("@console")` hook launched. Black-box
// one band up from the CLI steps: everything here is what a READER sees — rendered boxes, badges,
// buttons, cards — addressed by the page's own stable ids/classes, never by reaching into store.js.
//
// playwright is used in LIBRARY form (no @playwright/test): Cucumber owns the lifecycle and the
// assertions, so the only playwright surface here is Locator waiting — `waitFor` for "it appears",
// plus plain node:assert once it has.

import { Given, Then, When, type DataTable } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import type { Locator, Page } from "playwright";
import { E2EWorld } from "./world.ts";

/** How long a locator may take to appear. Generous for a first paint (elk layout + SSE attach);
 * every wait fails with the locator's own description long before the step's 120s backstop. */
const APPEAR = 15_000;

function thePage(world: E2EWorld): Page {
  assert.ok(world.page, "the @console Before hook launched a browser page");
  return world.page;
}

/** The rail entry for one workflow — the `li` whose name span says so. */
function railItem(page: Page, workflow: string): Locator {
  return page.locator("li.wf").filter({ has: page.locator(".wf-name", { hasText: workflow }) });
}

// --- navigation ----------------------------------------------------------------------------------

When("I open the Console at {string}", async function (this: E2EWorld, path: string): Promise<void> {
  assert.ok(this.server?.url, "the orchestrator is serving");
  await thePage(this).goto(`${this.server.url}${path}`);
});

// --- the diagram ---------------------------------------------------------------------------------

Then("the diagram shows the state {string}", async function (this: E2EWorld, name: string): Promise<void> {
  const page = thePage(this);
  await page
    .locator("#machine-svg .state-title", { hasText: name })
    .first()
    .waitFor({ state: "attached", timeout: APPEAR });
});

// --- observer vs control (ADR-0032) --------------------------------------------------------------

Then("the Console offers no start button", async function (this: E2EWorld): Promise<void> {
  const page = thePage(this);
  // Wait until the rail has painted at all — an unpainted page proves nothing.
  await page.locator("#workflow-list li").first().waitFor({ state: "attached", timeout: APPEAR });
  assert.equal(await page.locator(".wf-start-btn").count(), 0, "no start button in observer mode");
});

Then("the Console offers no Attention tab", async function (this: E2EWorld): Promise<void> {
  const page = thePage(this);
  assert.ok(await page.locator("#tab-attention").isHidden(), "the Attention tab does not exist for an observer");
  assert.ok(await page.locator("#attention-badge").isHidden(), "nor does the attention badge");
});

When("I enter the Instance token", async function (this: E2EWorld): Promise<void> {
  assert.ok(this.server?.token, "the fixture server was booted with an Instance token");
  const field = thePage(this).locator("#token");
  await field.fill(this.server.token);
  await field.blur(); // commit — the page validates on the change event
});

When("I enter the token {string}", async function (this: E2EWorld, value: string): Promise<void> {
  const field = thePage(this).locator("#token");
  await field.fill(value);
  await field.blur();
});

When("I enter the Caller token {string}", async function (this: E2EWorld, name: string): Promise<void> {
  const value = this.callerTokens.get(name);
  assert.ok(value, `the instance declares the Caller token "${name}"`);
  const field = thePage(this).locator("#token");
  await field.fill(value);
  await field.blur();
});

Then("the Console acts as {string}", async function (this: E2EWorld, who: string): Promise<void> {
  // The nav names who the page acts as (ADR-0032), off `GET /whoami`.
  await thePage(this)
    .locator("#caller", { hasText: `as ${who}` })
    .waitFor({ state: "visible", timeout: APPEAR });
});

When("I log in at the issuer", async function (this: E2EWorld): Promise<void> {
  const page = thePage(this);
  const button = page.locator("#token-box button.login");
  await button.waitFor({ state: "visible", timeout: APPEAR });
  // The page goes to the issuer, and the issuer comes back to the Console's root with a code. The
  // steps after this one wait for what the return gives the page.
  await button.click();
});

Then("the address is {string}", async function (this: E2EWorld, path: string): Promise<void> {
  // The return lands on `/` with a code; the page puts the address back where the login began.
  await thePage(this).waitForURL((url) => url.pathname === path && url.search === "", { timeout: APPEAR });
});

When("I sign out", async function (this: E2EWorld): Promise<void> {
  await thePage(this).locator("#sign-out").click({ timeout: APPEAR });
});

Then("the token badge reads {string}", async function (this: E2EWorld, state: string): Promise<void> {
  await thePage(this).locator(`#token-state.token-state--${state}`).waitFor({ state: "attached", timeout: APPEAR });
});

Then("the Console offers a start button for {string}", async function (this: E2EWorld, wf: string): Promise<void> {
  await railItem(thePage(this), wf).locator(".wf-start-btn").waitFor({ state: "visible", timeout: APPEAR });
});

// --- a Caller's scopes (ADR-0078) ----------------------------------------------------------------

Given(
  "the instance declares the Caller token {string} that may answer {string}",
  async function (this: E2EWorld, name: string, workflow: string): Promise<void> {
    await this.declareCallerToken(name, { answer: [workflow] });
  },
);

// --- start run from the schema form (ADR-0033) ---------------------------------------------------

When("I open the start form for {string}", async function (this: E2EWorld, wf: string): Promise<void> {
  const item = railItem(thePage(this), wf);
  await item.locator(".wf-start-btn").click();
  // The schema arrives async ("loading input schema…" first) — wait for the real form.
  await item.locator(".start-form .schema-form").waitFor({ state: "visible", timeout: APPEAR });
});

Then("the start form offers a typed {string} field", async function (this: E2EWorld, key: string): Promise<void> {
  const form = thePage(this).locator(".start-form .schema-form");
  const input = form.locator("label", { hasText: key }).locator("input");
  await input.waitFor({ state: "visible", timeout: APPEAR });
  assert.equal(await input.getAttribute("type"), "text", `"${key}" renders as a typed input`);
  assert.equal(await form.locator("textarea").count(), 0, "a declared schema never falls back to the raw textarea");
});

When(
  "I submit the start form with {string} set to {string}",
  async function (this: E2EWorld, key: string, value: string): Promise<void> {
    const form = thePage(this).locator(".start-form .schema-form");
    await form.locator("label", { hasText: key }).locator("input").fill(value);
    await form.locator("button[type=submit]").click();
  },
);

Then("the rail lists a run of {string}", async function (this: E2EWorld, wf: string): Promise<void> {
  await railItem(thePage(this), wf).locator(".wf-runs .run-id").first().waitFor({ state: "attached", timeout: APPEAR });
});

// --- the gate inbox (ADR-0032) -------------------------------------------------------------------

Then("the Attention drawer shows a gate card for {string}", async function (this: E2EWorld, gate: string) {
  await thePage(this)
    .locator("#gate-inbox .gate-card", { hasText: gate })
    .first()
    .waitFor({ state: "visible", timeout: APPEAR });
});

When("I send {string} from the gate card", async function (this: E2EWorld, event: string): Promise<void> {
  await thePage(this)
    .locator("#gate-inbox .gate-card .gate-event", { hasText: event })
    .locator("button[type=submit]")
    .click();
});

Then("the rail shows the run as {string}", async function (this: E2EWorld, status: string): Promise<void> {
  await thePage(this)
    .locator(`#workflow-list .wf-runs .run-status.status--${status}`)
    .first()
    .waitFor({ state: "attached", timeout: APPEAR });
});

Then("the gate inbox reads empty", async function (this: E2EWorld): Promise<void> {
  // The card's leaving IS the assertion: the next re-fetch came back empty (never local bookkeeping).
  await thePage(this).locator("#gate-inbox li.empty").waitFor({ state: "attached", timeout: APPEAR });
});

// --- fold vs select on the diagram ---------------------------------------------------------------

Then("the diagram shows a child-machine subgraph with states inside", async function (this: E2EWorld) {
  const box = thePage(this).locator("#machine-svg .child-machine").first();
  await box.waitFor({ state: "attached", timeout: APPEAR });
  assert.ok((await box.locator("g.state").count()) > 0, "the subgraph renders its inner states");
});

When("I fit the diagram to the page", async function (this: E2EWorld): Promise<void> {
  // A large Machine starts at a readable size on its first state, so a box below is not on the page.
  await thePage(this).getByRole("button", { name: "fit", exact: true }).click({ timeout: APPEAR });
});

When("I click the child-machine box body", async function (this: E2EWorld): Promise<void> {
  // The box's own TITLE text — always in the header strip, never over an inner state or the fold
  // icon, whatever scale the diagram landed at. (Document order puts the box's title before any
  // child's, so `.first()` is the box's own.)
  await thePage(this).locator("#machine-svg .child-machine .state-title").first().click();
});

Then("the child-machine box is selected and still unfolded", async function (this: E2EWorld): Promise<void> {
  const page = thePage(this);
  const box = page.locator("#machine-svg .child-machine.selected").first();
  await box.waitFor({ state: "attached", timeout: APPEAR });
  assert.ok((await box.locator("g.state").count()) > 0, "a body click never folds — the states are still there");
});

When("I click the child-machine fold icon", async function (this: E2EWorld): Promise<void> {
  await thePage(this).locator("#machine-svg .child-machine .fold-icon").first().click();
});

Then("the child-machine subgraph is folded shut", async function (this: E2EWorld): Promise<void> {
  const page = thePage(this);
  const box = page.locator("#machine-svg .child-machine--collapsed").first();
  await box.waitFor({ state: "attached", timeout: APPEAR });
  assert.equal(await box.locator("g.state").count(), 0, "a folded subgraph hides its inner states");
});

// --- the seats (ADR-0015) --------------------------------------------------------------------------

When(/^I open the (Run|Activity|Machine) tab$/, async function (this: E2EWorld, tab: string): Promise<void> {
  await thePage(this).locator(`#tab-${tab.toLowerCase()}`).click({ timeout: APPEAR });
});

Then(
  "the seats show {string} as {string} sending {string}",
  async function (this: E2EWorld, state: string, party: string, names: string): Promise<void> {
    // One row per seat, read as the reader reads it: the state, the party, the names.
    const row = thePage(this)
      .locator("#seats .seat-list li")
      .filter({
        has: thePage(this).locator(".seat-state", { hasText: new RegExp(`^${state.replace(/\./g, "\\.")}$`) }),
      });
    await row.first().waitFor({ state: "visible", timeout: APPEAR });
    assert.equal((await row.first().innerText()).replace(/\s+/g, " ").trim(), `${state} ${party} ${names}`);
  },
);

// --- the Gate inbox from GET /gates, the ended runs, the bottom drawer (ADR-0011, ADR-0023, ADR-0032)

Then("the gate card for {string} says when it opened", async function (this: E2EWorld, gate: string) {
  await thePage(this)
    .locator("#gate-inbox .gate-card", { hasText: gate })
    .first()
    .locator("span", { hasText: "open since" })
    .waitFor({ state: "visible", timeout: APPEAR });
});

Then("the Attention drawer shows no gate card for {string}", async function (this: E2EWorld, gate: string) {
  const page = thePage(this);
  // The inbox has painted (another card shows), so an absent card is the server's answer.
  await page.locator("#gate-inbox .gate-card").first().waitFor({ state: "visible", timeout: APPEAR });
  assert.equal(await page.locator("#gate-inbox .gate-card", { hasText: gate }).count(), 0);
});

Then("the rail lists that ended run of {string}", async function (this: E2EWorld, wf: string): Promise<void> {
  await railItem(thePage(this), wf)
    .locator(".wf-runs li.settled .run-id", { hasText: this.runId!.slice(0, 8) })
    .waitFor({ state: "attached", timeout: APPEAR });
});

When("I select that run in the rail", async function (this: E2EWorld): Promise<void> {
  assert.ok(this.runId, "a run was started");
  await thePage(this)
    .locator("#workflow-list .wf-runs li .run-id", { hasText: this.runId.slice(0, 8) })
    .first()
    .click({ timeout: APPEAR });
});

Then(
  "the bottom drawer has a tab for {string} with a live dot",
  async function (this: E2EWorld, slot: string): Promise<void> {
    await thePage(this)
      .locator(`#bottom-drawer .slot-tab[data-slot="${slot}"]`)
      .locator(".live-dot")
      .waitFor({ state: "attached", timeout: APPEAR });
  },
);

When("I open the bottom drawer tab {string}", async function (this: E2EWorld, slot: string): Promise<void> {
  await thePage(this).locator(`#bottom-drawer .slot-tab[data-slot="${slot}"]`).click({ timeout: APPEAR });
});

Then("the conversation shows {string}", async function (this: E2EWorld, text: string): Promise<void> {
  await thePage(this)
    .locator("#bottom-drawer #conversation", { hasText: text })
    .waitFor({ state: "visible", timeout: APPEAR });
});

// --- the run's record (ADR-0087) -----------------------------------------------------------------

Then("the Run tab shows the Usage:", async function (this: E2EWorld, table: DataTable): Promise<void> {
  const facts = thePage(this).locator("#run-record #usage .fact");
  for (const [name, value] of table.raw() as [string, string][]) {
    // The Usage is counted after the sweep, and a save of a live run sends a frame that reads it.
    const fact = facts.filter({ has: thePage(this).locator("span", { hasText: new RegExp(`^${name}$`) }) });
    await fact.filter({ hasText: value }).waitFor({ state: "visible", timeout: APPEAR });
    assert.equal(await fact.locator("span").last().innerText(), value);
  }
});

Then("the run bar shows {string}", async function (this: E2EWorld, text: string): Promise<void> {
  await thePage(this).locator("#run-bar", { hasText: text }).waitFor({ state: "visible", timeout: APPEAR });
});

// --- the address, and the conversations on the graph (ADR-0032) ----------------------------------

/** The address of the scenario's run, with a conversation by its Instance ID after the run's. */
function runAddress(world: E2EWorld, conversation?: string): string {
  assert.ok(world.runId, "a run was started");
  const query = conversation === undefined ? "" : `?conversation=${conversation}`;
  return `/workflows/review/runs/${world.runId}${query}`;
}

async function waitForAddress(world: E2EWorld, address: string): Promise<void> {
  await thePage(world).waitForURL((url) => url.pathname + url.search === address, { timeout: APPEAR });
}

Then("the address names that run", async function (this: E2EWorld): Promise<void> {
  await waitForAddress(this, runAddress(this));
});

Then(
  "the address names that run and the conversation {string}",
  async function (this: E2EWorld, conversation: string): Promise<void> {
    await waitForAddress(this, runAddress(this, conversation));
  },
);

When(
  "I open the Console at the address of that run and the conversation {string}",
  async function (this: E2EWorld, conversation: string): Promise<void> {
    assert.ok(this.server?.url, "the orchestrator is serving");
    await thePage(this).goto(`${this.server.url}${runAddress(this, conversation)}`);
  },
);

When("I go back", async function (this: E2EWorld): Promise<void> {
  await thePage(this).goBack();
});

When(
  "I click the {string} mark of the state {string}",
  async function (this: E2EWorld, mark: string, state: string): Promise<void> {
    await thePage(this)
      .locator("#machine-svg .state--agent")
      .filter({ has: thePage(this).locator(".state-title", { hasText: state }) })
      .locator(".agent-badge", { hasText: mark })
      .click({ timeout: APPEAR });
  },
);

When("I click the state {string}", async function (this: E2EWorld, state: string): Promise<void> {
  // The title of the box: never over the badge, and a box that is an Agent's has both.
  await thePage(this)
    .locator("#machine-svg .state-title", { hasText: new RegExp(`^${state}$`) })
    .click({ timeout: APPEAR });
});

// --- the Machine tab: all the states, and one of them (ADR-0032) -----------------------------------

Then(
  "the Machine tab says of the state {string} {string}",
  async function (this: E2EWorld, state: string, says: string): Promise<void> {
    await thePage(this)
      .locator("#state-list .state-row")
      .filter({ has: thePage(this).locator(".state-name", { hasText: new RegExp(`^${state}$`) }) })
      .locator(".state-says", { hasText: says })
      .waitFor({ state: "visible", timeout: APPEAR });
  },
);

Then("the Machine tab shows the state {string}", async function (this: E2EWorld, state: string): Promise<void> {
  await thePage(this)
    .locator("#state-view h2", { hasText: new RegExp(`^${state}$`) })
    .waitFor({ state: "visible", timeout: APPEAR });
});

Then("the Machine tab shows {string}", async function (this: E2EWorld, text: string): Promise<void> {
  await thePage(this).locator("#state-view", { hasText: text }).waitFor({ state: "visible", timeout: APPEAR });
});

When("I go to the state {string} from the list of the states", async function (this: E2EWorld, state: string) {
  await thePage(this)
    .locator("#state-list .state-row")
    .filter({ has: thePage(this).locator(".state-name", { hasText: new RegExp(`^${state}$`) }) })
    .click({ timeout: APPEAR });
});

Then(
  /^the (Activity|Machine) tab has the step "([^"]+)" that ended "([^"]+)"$/,
  async function (this: E2EWorld, tab: string, name: string, end: string): Promise<void> {
    await thePage(this)
      .locator(`${tab === "Activity" ? "#run-steps" : "#state-steps"} .step--effect`)
      .filter({ hasText: name })
      .filter({ hasText: end })
      .waitFor({ state: "visible", timeout: APPEAR });
  },
);

Then("the Machine tab shows no code", async function (this: E2EWorld): Promise<void> {
  assert.equal(await thePage(this).locator("#state-view .code").count(), 0, "the code needs the scope `read`");
});

Then(
  "the Machine tab has the code of {string}, with the line {string}",
  async function (this: E2EWorld, file: string, line: string): Promise<void> {
    const code = thePage(this).locator("#state-view .code");
    await code.locator("summary", { hasText: file }).click({ timeout: APPEAR });
    await code.locator("pre", { hasText: line }).waitFor({ state: "visible", timeout: APPEAR });
  },
);

When("I go to the state {string} from the Machine tab", async function (this: E2EWorld, state: string): Promise<void> {
  await thePage(this).locator("#state-view .exit-target", { hasText: state }).first().click({ timeout: APPEAR });
});

// --- the Runs page (ADR-0032) ----------------------------------------------------------------------

When("I click {string} in the rail", async function (this: E2EWorld, text: string): Promise<void> {
  await thePage(this).locator("#fleet").getByRole("button", { name: text }).click({ timeout: APPEAR });
});

When("I click {string} above the graph", async function (this: E2EWorld, label: string): Promise<void> {
  await thePage(this).locator("#center-pages").getByRole("button", { name: label }).click({ timeout: APPEAR });
});

Then("the rail has no selected Workflow", async function (this: E2EWorld): Promise<void> {
  assert.equal(await thePage(this).locator("#fleet .wf--selected").count(), 0);
});

Then("the rail has the link {string}", async function (this: E2EWorld, text: string): Promise<void> {
  await thePage(this).locator("#fleet").getByRole("button", { name: text }).waitFor({ timeout: APPEAR });
});

Then("the rail has no link {string}", async function (this: E2EWorld, text: string): Promise<void> {
  assert.equal(await thePage(this).locator("#fleet").getByRole("button", { name: text }).count(), 0);
});

Then("the rail marks {string} as the page that shows", async function (this: E2EWorld, text: string): Promise<void> {
  await thePage(this).locator("#fleet button[aria-current=page]", { hasText: text }).waitFor({ timeout: APPEAR });
});

When("I filter the runs by {string}", async function (this: E2EWorld, label: string): Promise<void> {
  await thePage(this).locator("#runs-filters").getByRole("button", { name: label, exact: true }).click();
});

When("I select the runs of {string}", async function (this: E2EWorld, label: string): Promise<void> {
  await thePage(this).locator("#runs-workflow").selectOption({ label });
});

When("I find the runs with {string}", async function (this: E2EWorld, text: string): Promise<void> {
  await thePage(this).locator("#runs-find").fill(text);
});

When("I give the run the title {string}", async function (this: E2EWorld, title: string): Promise<void> {
  await thePage(this).locator(".run-title-field").fill(title, { timeout: APPEAR });
});

Then("the rail shows the title {string}", async function (this: E2EWorld, title: string): Promise<void> {
  await thePage(this).locator(".rail-run .run-title", { hasText: title }).waitFor({ timeout: APPEAR });
});

Then("the title {string} shows above the graph", async function (this: E2EWorld, title: string): Promise<void> {
  await thePage(this).locator("#run-bar .run-title", { hasText: title }).waitFor({ timeout: APPEAR });
});

Then("no title shows", async function (this: E2EWorld): Promise<void> {
  await thePage(this).locator("#runs-live-only").waitFor({ timeout: APPEAR });
  assert.equal(await thePage(this).locator(".run-title").count(), 0);
});

When("I find the runs that start with that run's ID", async function (this: E2EWorld): Promise<void> {
  assert.ok(this.runId, "a run was started");
  await thePage(this).locator("#runs-find").fill(this.runId.slice(0, 8));
});

Then(
  "the Runs page lists that run under {string} as {string}",
  async function (this: E2EWorld, head: string, status: string): Promise<void> {
    assert.ok(this.runId, "a run was started");
    const page = thePage(this);
    await page
      .locator("#runs-rows .run-line", { hasText: this.runId.slice(0, 8) })
      .filter({ hasText: status })
      .waitFor({ state: "visible", timeout: APPEAR });
    await page.locator("#runs-rows h3", { hasText: head }).waitFor({ state: "visible", timeout: APPEAR });
  },
);

Then("the Runs page has {int} run(s)", async function (this: E2EWorld, count: number): Promise<void> {
  const rows = thePage(this).locator("#runs-rows .run-line");
  // The list can still be of the filter before: wait for the count, then assert it.
  for (let i = 0; i < 100 && (await rows.count()) !== count; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(await rows.count(), count);
});

When("I open that run from the Runs page", async function (this: E2EWorld): Promise<void> {
  assert.ok(this.runId, "a run was started");
  await thePage(this)
    .locator("#runs-rows .run-line", { hasText: this.runId.slice(0, 8) })
    .click({ timeout: APPEAR });
});

Then("the address of the page is {string}", async function (this: E2EWorld, address: string): Promise<void> {
  await waitForAddress(this, address);
});

Then("the bottom drawer is closed", async function (this: E2EWorld): Promise<void> {
  await thePage(this).locator("#conversation").waitFor({ state: "detached", timeout: APPEAR });
});

Then("the Console says {string}", async function (this: E2EWorld, text: string): Promise<void> {
  await thePage(this).getByText(text).first().waitFor({ state: "visible", timeout: APPEAR });
});
