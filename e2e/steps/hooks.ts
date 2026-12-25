// Per-scenario lifecycle: allocate a fresh isolated instance before each scenario, and guarantee
// teardown after — even on failure — so a crashed step never leaks a server process or temp folder.
// One thing here is suite-scoped rather than per-scenario, and says so: @dist's published kit.

import { Before, After, AfterAll, setDefaultTimeout, type ITestCaseHookParameter } from "@cucumber/cucumber";
import { closeInstalledKit, installedKit } from "../lib/dist-kit.ts";
import { guestHarnessOf, scenarioRefusal } from "../lib/model-guest.ts";
import { E2EWorld } from "./world.ts";

// Cucumber's 5s default is a unit-test budget. Real steps here wait on real infrastructure — a pod
// scheduling and pulling, an orchestrator restoring, a Sandbox being reaped — so the ceiling is
// raised to 10 minutes. It is above the bound of each poll that a step makes (the longest, a run that
// settles, is 6 minutes), so a step that waits too long fails with its own pointed message, and
// the timeout is only the backstop for a step that hangs outright.
setDefaultTimeout(600_000);

Before({ tags: "not @kind and not @dist and not @model" }, async function (this: E2EWorld): Promise<void> {
  await this.setup();
});

// The kind tier has one fixed instance folder (a workspace package `jr2 up` bundles — see
// World.setupKind), so it opts out of the mkdtemp above rather than getting a folder of its own. The
// scenarios of a worker share one converged Instance of it (`lib/shared-kind.ts`), except the ones that
// change the Instance itself or assert on its converge.
Before({ tags: "@kind and not @docker and not @own-instance" }, async function (this: E2EWorld): Promise<void> {
  await this.setupSharedKind();
});
Before({ tags: "@kind and @own-instance and not @docker" }, async function (this: E2EWorld): Promise<void> {
  await this.setupKind();
});

// Docker access (ADR-0085) has an Instance of its own (World.setupDocker): the kind tier's setup, on
// that folder.
Before({ tags: "@kind and @docker" }, async function (this: E2EWorld): Promise<void> {
  await this.setupDocker();
});

// The model tier (@model, ADR-0066) is the kind tier's shape — one shared instance, a namespace
// per scenario — with a real endpoint profile materialized into it first. On the guest harness axis
// (ADR-0086), a scenario that is not tagged for the guest harness fails here, before it converges:
// its cell would be of jr2's own engine, under the guest harness's key (`lib/model-guest.ts`).
Before({ tags: "@model" }, async function (this: E2EWorld, { pickle }): Promise<void> {
  const refused = scenarioRefusal(
    pickle.tags.map((t) => t.name),
    guestHarnessOf(process.env),
  );
  if (refused !== undefined) throw new Error(refused);
  await this.setupModel();
});

// The dist tier (@dist, ADR-0043) opts out of the mkdtemp above for the opposite reason to @kind:
// its instance must be OUTSIDE this checkout — no workspace, no git repo — so it makes its folder in
// the OS temp dir instead. The kit it drives is the suite-wide one: published, installed, and paid
// for by whichever scenario asks first (the timeout covers a publish plus three docker builds).
Before({ tags: "@dist", timeout: 900_000 }, async function (this: E2EWorld): Promise<void> {
  await this.setupDist(await installedKit());
});

After(async function (this: E2EWorld, { result }: ITestCaseHookParameter): Promise<void> {
  await this.cleanup(result?.status === "PASSED");
});

// The browser tier (@console, ADR-0010 as amended): a REAL Chromium per scenario, driving the
// Console the scenario's own orchestrator serves. playwright is imported dynamically so the
// default profile — which excludes @console exactly like @kind — never touches its runtime (or
// needs its browser binary installed).
Before({ tags: "@console" }, async function (this: E2EWorld): Promise<void> {
  const { chromium } = await import("playwright");
  this.browser = await chromium.launch();
  this.page = await this.browser.newPage();
});

// Registered after the generic After, so (Cucumber runs After hooks in reverse order) the browser
// closes BEFORE the orchestrator it was talking to is stopped — no tab left retrying a dead feed.
After({ tags: "@console" }, async function (this: E2EWorld): Promise<void> {
  await this.page?.close();
  await this.browser?.close();
  this.page = undefined;
  this.browser = undefined;
});

// The Instance that the @kind scenarios of this worker shared. Inert in every other profile.
AfterAll({ timeout: 120_000 }, async function (): Promise<void> {
  await E2EWorld.endShared();
});

// The one SUITE-scoped teardown: the published kit @dist scenarios share. Untagged, because
// Cucumber's global hooks take no tags — and inert unless a @dist scenario actually ran, which is
// what keeps the default profile from ever standing up a registry.
AfterAll({ timeout: 120_000 }, async function (): Promise<void> {
  await closeInstalledKit();
});
