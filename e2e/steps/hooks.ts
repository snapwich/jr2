// Per-scenario lifecycle: allocate a fresh isolated instance before each scenario, and guarantee
// teardown after — even on failure — so a crashed step never leaks a server process or temp folder.
// One thing here is suite-scoped rather than per-scenario, and says so: @dist's published kit.

import {
  Before,
  After,
  AfterAll,
  setDefaultTimeout,
  setParallelCanAssign,
  type ITestCaseHookParameter,
} from "@cucumber/cucumber";
import { closeInstalledKit, installedKit } from "../lib/dist-kit.ts";
import { E2EWorld } from "./world.ts";

// Cucumber's 5s default is a unit-test budget. Real steps here wait on real infrastructure — a pod
// scheduling and pulling, an orchestrator restoring, a Sandbox being reaped — so the ceiling is
// raised to 10 minutes. It is above the bound of each poll that a step makes (the longest, a run that
// settles, is 6 minutes), so a step that waits too long fails with its own pointed message, and
// the timeout is only the backstop for a step that hangs outright.
setDefaultTimeout(600_000);

// `@alone`: a scenario that changes a fact of the whole cluster, such as the cluster's record or a policy in `jr2-system`
// (ADR-0089), which each converge of another worker would read. Cucumber gives it to a worker only when no other scenario
// runs, and gives none out while it runs. So these scenarios come last, one at a time. The `kind` profile leaves them
// out, and the `kind-cluster` profile has them alone (`just e2e-kind-cluster`); the `kind-nokvm` profile runs them.
type Tagged = { tags: ReadonlyArray<{ name: string }> };
const alone = (p: Tagged): boolean => p.tags.some((t) => t.name === "@alone");
setParallelCanAssign((next, running) => running.length === 0 || (!alone(next) && !running.some(alone)));

// `evals/steps/hooks.ts` sets up a `@model` scenario.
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
// that folder. The scenarios of the `kind-docker` profile share it in the same way. No profile runs
// scenarios that share this Instance beside ones that share the kind instance.
Before({ tags: "@kind and @docker and not @own-instance" }, async function (this: E2EWorld): Promise<void> {
  await this.setupSharedKind(() => this.setupDocker());
});
Before({ tags: "@kind and @docker and @own-instance" }, async function (this: E2EWorld): Promise<void> {
  await this.setupDocker();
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
