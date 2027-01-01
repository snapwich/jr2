// The parts walk (ADR-0049, ADR-0051): what `jr2 up` and the boot learn about a workflow by walking
// the Machine it registered. The walk must reach every way a Machine composes (a named slot, an
// imported child Machine, a `workspace()` body, a `pool()` worker), must NOT collapse two Machines'
// same-named Agents (exactly what a flat roster could not hold), must report every `file:` docker
// context a `workspace()` carries — and only those, since a registry ref is deployed-never-built —
// and must report every BOUND Repo (deduped by identity), every OPEN slot, and whether any Machine
// composes a Sandbox at all.

import { test } from "node:test";
import assert from "node:assert/strict";
import { fromPromise, setup } from "xstate";
import {
  customizeLine,
  open,
  partsOf,
  placedEffectsOf,
  workspacePodsOf,
  type RepoSlot,
} from "../../src/authoring/parts.ts";
import { dispatch } from "../../src/effects/dispatch-effect.ts";
import { agent } from "../../src/turns/agent-slot.ts";
import { command, commandWith } from "../../src/effects/command-effect.ts";
import { http } from "../../src/effects/http-effect.ts";
import { file, secret } from "../../src/effects/http-parts.ts";
import { push } from "../../src/effects/sandbox-effect.ts";
import { arg } from "../../src/effects/effect.ts";
import { jr2Setup } from "../../src/authoring/setup.ts";
import { openBody } from "../../src/chart/open-body-actor.ts";
import { pool, source } from "../../src/authoring/pool.ts";
import { workspace } from "../../src/authoring/workspace.ts";
import { defineEvent } from "../../src/turns/define-event.ts";
import { z } from "zod";
import { repoKey } from "../../src/config/repo-identity.ts";

const def = (model: string, workspaceAccess?: "write" | "read" | "none") => ({
  model,
  instructions: "i",
  ...(workspaceAccess ? { workspace: workspaceAccess } : {}),
});

/** A leaf Machine carrying one Agent under `slot`. */
function carrier(id: string, slot: string, model: string, workspaceAccess?: "write" | "read" | "none") {
  return jr2Setup({ events: [], actors: { [slot]: agent(def(model, workspaceAccess)) } }).createMachine({
    on: { "agent.fault": {}, "workspace.lost": {} },
    id,
    initial: "working",
    states: { working: { invoke: { id: slot, src: slot, input: { prompt: "go", cwd: "/work" } } } },
  });
}

test("a Machine's own slots are found by the brand, and nothing else is", () => {
  const machine = jr2Setup({
    events: [],
    actors: {
      coder: agent(def("anthropic/claude-x")),
      // Not an Agent: a plain actor is a part of the Machine, but not one this walk reports.
      fetchIt: fromPromise(async () => 1),
    },
  }).createMachine({ id: "w", initial: "idle", states: { idle: {} } });

  assert.deepEqual(partsOf([machine]).agents, [{ name: "coder", definition: def("anthropic/claude-x") }]);
});

test("the walk descends into composed Machines — a named child slot (ADR-0049)", () => {
  const child = carrier("child", "reviewer", "vllm/qwen");
  const parent = jr2Setup({ events: [], actors: { triager: agent(def("anthropic/claude-x")), child } }).createMachine({
    id: "parent",
    initial: "triaging",
    states: { triaging: { invoke: { src: "child" } } },
  });

  assert.deepEqual(partsOf([parent]).agents, [
    { name: "triager", definition: def("anthropic/claude-x") },
    { name: "reviewer", definition: def("vllm/qwen") },
  ]);
});

test("the walk reaches a workspace() body and a pool() worker — the kit's own wrappers", () => {
  // Both name their child as a SLOT since ADR-0049 — `body` and `worker` — so both are reached the
  // same way an imported child Machine is. Either failing would preflight nothing at all for a
  // jr-shaped workflow.
  const wrapped = workspace(carrier("body", "coder", "vllm/qwen"), {
    repos: { app: "https://example.test/app.git" },
  });
  assert.deepEqual(partsOf([wrapped]).agents, [{ name: "coder", definition: def("vllm/qwen") }]);

  const workReady = defineEvent({ name: "work_ready", input: z.object({}) });
  const worker = carrier("worker", "scribe", "anthropic/claude-x");
  const poolMachine = pool(worker, {
    source: source<{ id: string }>({
      next: fromPromise(async (): Promise<{ item: { id: string } | null; open: number }> => ({ item: null, open: 0 })),
      wake: workReady,
    }),
    itemId: (i) => i.id,
  });
  assert.deepEqual(partsOf([poolMachine]).agents, [{ name: "scribe", definition: def("anthropic/claude-x") }]);
});

test("two Machines may each carry a `coder` — both are reported (what a roster could not hold)", () => {
  const deep = carrier("deep", "coder", "anthropic/claude-opus");
  const quick = carrier("quick", "coder", "anthropic/claude-haiku");
  const parent = jr2Setup({ events: [], actors: { deep, quick } }).createMachine({
    id: "parent",
    initial: "idle",
    states: { idle: {} },
  });

  assert.deepEqual(partsOf([parent]).agents, [
    { name: "coder", definition: def("anthropic/claude-opus") },
    { name: "coder", definition: def("anthropic/claude-haiku") },
  ]);
});

test("identical definitions collapse — one definition carried by three Machines is preflighted once", () => {
  const shared = def("vllm/qwen");
  const one = jr2Setup({ events: [], actors: { coder: agent(shared) } }).createMachine({
    id: "one",
    initial: "idle",
    states: { idle: {} },
  });
  const two = jr2Setup({ events: [], actors: { coder: agent({ ...shared }) } }).createMachine({
    id: "two",
    initial: "idle",
    states: { idle: {} },
  });
  // Distinct logics over an equal definition, and one Machine reached twice (as a slot of both
  // roots) — the walk answers once either way.
  assert.deepEqual(partsOf([one, two, one]).agents, [{ name: "coder", definition: shared }]);
});

test("the walk terminates on a Machine that composes itself", () => {
  // Legal (a recursive worker); walking it twice is not. The cycle guard is what makes the
  // converge's walk safe on any registered Machine, not just the shapes jr2 ships.
  const recursive = jr2Setup({ events: [], actors: { coder: agent(def("vllm/qwen")) } }).createMachine({
    id: "recursive",
    initial: "idle",
    states: { idle: {} },
  });
  (recursive.implementations.actors as Record<string, unknown>).self = recursive;

  assert.deepEqual(partsOf([recursive]).agents, [{ name: "coder", definition: def("vllm/qwen") }]);
});

const NOTHING = {
  agents: [],
  failures: [],
  effects: [],
  images: [],
  repos: [],
  openSlots: [],
  openAgents: [],
  openEffects: [],
  sizes: [],
  composesSandbox: false,
  openBodies: [],
  models: [],
  mcpAgents: [],
  guestAgents: [],
};

test("no Agents anywhere is an empty answer — a workflow may invoke none, and compose no Sandbox", () => {
  const plain = setup({}).createMachine({ id: "plain", initial: "idle", states: { idle: {} } });
  assert.deepEqual(partsOf([plain]), NOTHING);
  assert.deepEqual(partsOf([]), NOTHING);
});

// --- the images half (ADR-0037/0049) ----------------------------------------------------------

const ws = (image?: string, user?: string) =>
  workspace(carrier("body", "coder", "vllm/qwen"), {
    ...(image !== undefined ? { image } : {}),
    ...(user !== undefined ? { user } : {}),
    repos: { app: "https://example.test/app.git" },
  });

test("a `file:` image is a context to build; a registry ref is not, and neither is silence", () => {
  // The image is an OPTION because `jr2 up` must find it statically.
  // A ref is deployed-never-built (ADR-0037/0039 — what jr2 did not stamp, jr2 does not touch), and
  // an absent one is the `images/default` fallback, which is a path convention `jr2 up` checks
  // itself rather than something a Machine carries.
  assert.deepEqual(partsOf([ws("file:///srv/pkg/image")]).images, [
    { url: "file:///srv/pkg/image", dir: "/srv/pkg/image", name: "image" },
  ]);
  assert.deepEqual(partsOf([ws("ghcr.io/acme/tools:1")]).images, []);
  assert.deepEqual(partsOf([ws()]).images, []);
});

test("the User Container's image rides the same rule — ADR-0005 gives it the same two origins", () => {
  assert.deepEqual(partsOf([ws("file:///srv/pkg/tools", "file:///srv/pkg/sshd")]).images, [
    { url: "file:///srv/pkg/tools", dir: "/srv/pkg/tools", name: "tools" },
    { url: "file:///srv/pkg/sshd", dir: "/srv/pkg/sshd", name: "sshd" },
  ]);
  assert.deepEqual(partsOf([ws(undefined, "ghcr.io/acme/sshd:1")]).images, []);
});

test("one context named by two Workspaces is built once, and survives a provide() clone", () => {
  // Deduped by URL, because the converge's question is "which contexts must I build". And the
  // attachment is keyed on `machine.config`, which `.provide()` passes through unchanged — the
  // ADR-0049 rule that lets a customized or test-seamed Machine keep the parts it was built with.
  const one = ws("file:///srv/pkg/image");
  const two = ws("file:///srv/pkg/image");
  assert.deepEqual(partsOf([one, two.provide({})]).images, [
    { url: "file:///srv/pkg/image", dir: "/srv/pkg/image", name: "image" },
  ]);
});

test("the image is found through composition, not just at the root", () => {
  // A packaged Machine ships its own context; the Instance registers something that INVOKES it.
  const inner = ws("file:///srv/pkg/image");
  const outer = jr2Setup({ events: [], actors: { research: inner } }).createMachine({
    id: "outer",
    initial: "researching",
    states: { researching: { invoke: { src: "research" } } },
  });
  assert.deepEqual(partsOf([outer]).images, [{ url: "file:///srv/pkg/image", dir: "/srv/pkg/image", name: "image" }]);
});

test("workspace() refuses an empty image at build time, not at the first provision", () => {
  // Static, so checkable now, one build ahead of the provision that would fail on it.
  assert.throws(
    () => ws(""),
    (err: Error) => {
      assert.match(err.message, /`image` must be a non-empty string/);
      assert.match(err.message, /import\.meta\.resolve/, "names both origins");
      return true;
    },
  );
  assert.throws(() => ws(undefined, ""), /`user` must be a non-empty string/);
});

// --- the jr shape, whole (ADR-0049) -------------------------------------------------------------

test("a workspace() inside a jr2Setup() inside a pool() — every part, at every depth", () => {
  // The shape a real jr-shaped workflow has, and the one a converge must
  // read in a single pass: the Pool schedules a worker Machine, the worker composes a Workspace,
  // and the Agents sit one level below that. Two wrapper kinds, an author Machine between them,
  // and both image seats — nothing here is reachable from the root's own `implementations.actors`.
  const body = jr2Setup({
    events: [],
    actors: { coder: agent(def("vllm/qwen")), reviewer: agent(def("anthropic/claude-x", "read")) },
  }).createMachine({
    on: { "workspace.lost": {}, "agent.fault": {} },
    id: "body",
    initial: "coding",
    states: { coding: { invoke: { src: "coder", input: { prompt: "go", cwd: "/work" } } } },
  });

  const feature = workspace(body, {
    image: "file:///srv/pkg/tools",
    user: "file:///srv/pkg/sshd",
    repos: { app: "git@github.com:acme/app.git", docs: open },
  });

  const worker = jr2Setup({
    events: [],
    actors: { triager: agent(def("anthropic/claude-haiku", "none")), feature },
  }).createMachine({ id: "worker", initial: "triaging", states: { triaging: { invoke: { src: "feature" } } } });

  const workReady = defineEvent({ name: "work_ready", input: z.object({}) });
  const top = pool(worker, {
    source: source<{ id: string }>({
      next: fromPromise(async (): Promise<{ item: { id: string } | null; open: number }> => ({ item: null, open: 0 })),
      wake: workReady,
    }),
    itemId: (i) => i.id,
  });

  assert.deepEqual(partsOf([top]), {
    // In walk order, and every one of them is a model `jr2 up` preflights (ADR-0018) — the
    // `workspace: "none"` triager is also what converges the Instance Harness (ADR-0031).
    agents: [
      { name: "triager", definition: def("anthropic/claude-haiku", "none") },
      { name: "coder", definition: def("vllm/qwen") },
      { name: "reviewer", definition: def("anthropic/claude-x", "read") },
    ],
    // The Pool fails the run when it drains with failures (ADR-0017, ADR-0073).
    failures: [{ machine: "pool", path: [], slot: "fail", state: "pool.failing" }],
    effects: [],
    images: [
      { url: "file:///srv/pkg/tools", dir: "/srv/pkg/tools", name: "tools" },
      { url: "file:///srv/pkg/sshd", dir: "/srv/pkg/sshd", name: "sshd" },
    ],
    // The bound Repo is known before any run asks (the boot warms it); the open slot is the
    // converge's refusal, located by the `customize()` route from the root — through the pool's
    // transparent `worker`, then the worker's own `feature` slot; and the pool's worker's
    // workspace is a Sandbox two wrappers down.
    repos: [{ url: "git@github.com:acme/app.git", identity: "github.com/acme/app", key: APP_KEY }],
    openSlots: [{ slot: "docs", path: ["feature"] }],
    openAgents: [],
    openEffects: [],
    // The Workspace states no Size, and is still reported: the converge resolves it against the
    // Instance default and the kit's, and splits it (ADR-0060).
    sizes: [
      {
        path: ["feature"],
        route: ["feature"],
        image: "file:///srv/pkg/tools",
        userContainer: true,
        userImage: "file:///srv/pkg/sshd",
      },
    ],
    composesSandbox: true,
    // No Open body; every bound model is preflighted, and the `"none"` Agent's converges the
    // Instance Harness (ADR-0031).
    openBodies: [],
    models: ["anthropic/claude-haiku", "anthropic/claude-x", "vllm/qwen"],
    instanceHarness: { models: ["anthropic/claude-haiku"], servers: [] },
    mcpAgents: [],
    guestAgents: [],
  });
});

// --- the repos half (ADR-0051) ----------------------------------------------------------------

/** The cache key `github.com/acme/app` normalizes to (repo-identity.ts) — one for every spelling. */
const APP_KEY = repoKey("https://github.com/acme/app");

const wsRepos = (repos: Record<string, RepoSlot> | typeof open) =>
  workspace(carrier("body", "coder", "vllm/qwen"), { repos });

test("bound urls are collected with their identity and key, deduped by IDENTITY across spellings", () => {
  // Two Machines — or two slots — spelling one repository two ways are one Repo and one cache
  // (ADR-0051): the first spelling in walk order is what the CR is created with, the ref rides
  // with it, and the identity is what every later attach finds it by.
  const ssh = wsRepos({ app: { url: "git@github.com:Acme/App.git", ref: "main" } });
  const https = wsRepos({ mirror: "https://GitHub.com/Acme/App/", other: "https://example.test/x.git" });
  assert.deepEqual(partsOf([ssh, https]).repos, [
    {
      url: "git@github.com:Acme/App.git",
      ref: "main",
      identity: "github.com/Acme/App",
      key: repoKey("https://github.com/Acme/App"),
    },
    { url: "https://example.test/x.git", identity: "example.test/x", key: repoKey("https://example.test/x.git") },
  ]);
  assert.equal(partsOf([ssh, https]).repos[0]!.key, repoKey("https://GitHub.com/Acme/App/"), "one key, both spellings");
});

test("a per-run slot contributes nothing — which Repo it binds is the run's business", () => {
  const perRun = wsRepos({
    target: ({ input }) => (input as { repo: string }).repo,
    docs: "https://example.test/d.git",
  });
  const parts = partsOf([perRun]);
  assert.deepEqual(
    parts.repos.map((r) => r.identity),
    ["example.test/d"],
  );
  assert.deepEqual(parts.openSlots, []);
  assert.equal(parts.composesSandbox, true);
});

test("open slots are reported with their `customize()` route from the root — what `jr2 up` refuses by name", () => {
  // The Machine is named by where it sits, never by the wrapper's xstate id (every `workspace()`
  // shares one): the path is the `actors` nesting a `customize()` of the registered root writes
  // to reach the wrapper, so the refusal's fix line pastes.
  const packaged = wsRepos({ target: open, docs: open });
  assert.deepEqual(partsOf([packaged]).openSlots, [
    { slot: "target", path: [] },
    { slot: "docs", path: [] },
  ]);
  assert.deepEqual(partsOf([packaged]).repos, []);

  // Composed under a child slot, then under a pool: the path is the author-written slots alone —
  // `customize()` is transparent to `worker` and `body`, so the route is too.
  const host = jr2Setup({ events: [], actors: { review: packaged } }).createMachine({
    id: "host",
    initial: "reviewing",
    states: { reviewing: { invoke: { src: "review" } } },
  });
  assert.deepEqual(partsOf([host]).openSlots, [
    { slot: "target", path: ["review"] },
    { slot: "docs", path: ["review"] },
  ]);
  // A map declared Open whole (`repos: open`) is one entry with no slot to name — the composer
  // names them — on the same route, so `jr2 up` refuses it by the same line with `<slot>` left to
  // the composer.
  const mapped = jr2Setup({ events: [], actors: { review: wsRepos(open) } }).createMachine({
    id: "host",
    initial: "reviewing",
    states: { reviewing: { invoke: { src: "review" } } },
  });
  assert.deepEqual(partsOf([mapped]).openSlots, [{ slot: undefined, path: ["review"] }]);
  assert.equal(partsOf([mapped]).composesSandbox, true);
  assert.equal(
    customizeLine("top", ["review"], undefined),
    'customize(top, { actors: { review: { repos: { <slot>: "<url>" } } } })',
  );
  const workReady = defineEvent({ name: "work_ready", input: z.object({}) });
  const pooled = pool(host, {
    source: source<{ id: string }>({
      next: fromPromise(async (): Promise<{ item: { id: string } | null; open: number }> => ({ item: null, open: 0 })),
      wake: workReady,
    }),
    itemId: (i) => i.id,
  });
  assert.deepEqual(
    partsOf([pooled]).openSlots.map((o) => o.path),
    [["review"], ["review"]],
  );

  // A `workspace()` invoked INLINE is a Part with no name: refused at build, with the slot form
  // (ADR-0049). A plain Machine invoked inline is walked, but the inline link breaks the route —
  // nothing a `customize()` can name is below it — so the path is undefined and the refusal says
  // so instead of printing a line.
  assert.throws(
    () =>
      jr2Setup({ events: [] }).createMachine({
        id: "inline",
        initial: "reviewing",
        states: { reviewing: { invoke: { src: packaged } } },
      }),
    /machine "inline": state "inline\.reviewing" invokes a Workspace inline — a Part is a key of actors/,
  );
  const inline = jr2Setup({ events: [] }).createMachine({
    id: "inline",
    initial: "reviewing",
    states: { reviewing: { invoke: { src: host } } },
  });
  assert.deepEqual(partsOf([inline]).openSlots, [
    { slot: "target", path: undefined },
    { slot: "docs", path: undefined },
  ]);
});

test("customizeLine renders the fix as the nesting `customize()` accepts", () => {
  assert.equal(customizeLine("codeReview", [], "target"), `customize(codeReview, { repos: { target: "<url>" } })`);
  assert.equal(
    customizeLine("top", ["review", "feature"], "docs"),
    `customize(top, { actors: { review: { actors: { feature: { repos: { docs: "<url>" } } } } } })`,
  );
  // An Agent binds through `agents`, and the placeholder is ADR-0018's two-part spelling: the
  // provider prefix is what picks the endpoint, so `<model>` alone would be a line that pastes and
  // then fails at the next converge.
  assert.equal(
    customizeLine("task", [], "coder", "agent"),
    `customize(task, { agents: { coder: { model: "<provider>/<model>" } } })`,
  );
  assert.equal(
    customizeLine("top", ["review"], "coder", "agent"),
    `customize(top, { actors: { review: { agents: { coder: { model: "<provider>/<model>" } } } } })`,
  );
});

// --- the Open model (ADR-0054) ----------------------------------------------------------------

/** A leaf Machine whose one Agent is Open — what a package exports, since it cannot pay for a
 * model (ADR-0054). */
function unbound(id: string, slot: string) {
  return jr2Setup({ events: [], actors: { [slot]: agent({ model: open, instructions: "i" }) } }).createMachine({
    on: { "agent.fault": {}, "workspace.lost": {} },
    id,
    initial: "working",
    states: { working: { invoke: { id: slot, src: slot, input: { prompt: "go", cwd: "/work" } } } },
  });
}

test("an Open Agent is reported beside the open Repo Slots, and names no model to preflight", () => {
  const packaged = unbound("packaged", "coder");
  const parts = partsOf([packaged]);

  assert.deepEqual(parts.openAgents, [{ slot: "coder", path: [] }]);
  // Still CARRIED: the converge reads `workspace` off it to decide the Instance Harness, and the
  // refusal has to name a slot it walked. What it does not contribute is a model — the preflight
  // probes strings, and this Agent has none yet.
  assert.deepEqual(parts.agents, [{ name: "coder", definition: { model: open, instructions: "i" } }]);
  assert.deepEqual(
    parts.agents.map((a) => a.definition.model).filter((m) => typeof m === "string"),
    [],
  );
});

test("an Open Agent is located by the same `customize()` route a Repo Slot is — through wrappers and all", () => {
  const packaged = workspace(unbound("body", "coder"), { repos: { target: open } });
  const host = jr2Setup({ events: [], actors: { review: packaged } }).createMachine({
    id: "host",
    initial: "reviewing",
    states: { reviewing: { invoke: { src: "review" } } },
  });
  const parts = partsOf([host]);
  // The wrapper's `body` is transparent to `customize()`, so it is absent from both routes — the
  // two Open parts of one packaged Machine are bound by one nesting, in one edit.
  assert.deepEqual(parts.openSlots, [{ slot: "target", path: ["review"] }]);
  assert.deepEqual(parts.openAgents, [{ slot: "coder", path: ["review"] }]);

  // A plain Machine invoked INLINE is walked, but it sits under an actor with no slot key: nothing
  // a `customize()` can name is below it, so the path is undefined and the refusal says so instead
  // of printing a line. (The `workspace()` itself inline is refused — ADR-0049.)
  const inline = jr2Setup({ events: [] }).createMachine({
    id: "inline",
    initial: "reviewing",
    states: { reviewing: { invoke: { src: host } } },
  });
  assert.deepEqual(partsOf([inline]).openAgents, [{ slot: "coder", path: undefined }]);
});

test("an Open Agent and a bound one under the same slot key do not collapse", () => {
  // The dedupe key is the definition serialized whole, and `JSON.stringify` drops a symbol-valued
  // key — so without the canonicalizer's symbol case these two would be one entry, and the walk
  // would report an Open Agent or a model, never both.
  const bound = carrier("bound", "coder", "vllm/qwen");
  const both = jr2Setup({ events: [], actors: { bound, unbound: unbound("unbound", "coder") } }).createMachine({
    id: "both",
    initial: "idle",
    states: { idle: {} },
  });
  assert.deepEqual(partsOf([both]).agents, [
    { name: "coder", definition: def("vllm/qwen") },
    { name: "coder", definition: { model: open, instructions: "i" } },
  ]);
  assert.deepEqual(partsOf([both]).openAgents, [{ slot: "coder", path: ["unbound"] }]);
});

test("composesSandbox is true through a pool and a child, false for a plain Machine — the data-plane switch", () => {
  const inner = wsRepos({ app: "https://example.test/app.git" });
  const outer = jr2Setup({ events: [], actors: { research: inner } }).createMachine({
    id: "outer",
    initial: "researching",
    states: { researching: { invoke: { src: "research" } } },
  });
  assert.equal(partsOf([outer]).composesSandbox, true, "through a child slot");
  const workReady = defineEvent({ name: "work_ready", input: z.object({}) });
  const pooled = pool(inner, {
    source: source<{ id: string }>({
      next: fromPromise(async (): Promise<{ item: { id: string } | null; open: number }> => ({ item: null, open: 0 })),
      wake: workReady,
    }),
    itemId: (i) => i.id,
  });
  assert.equal(partsOf([pooled]).composesSandbox, true, "through a pool worker");
  assert.equal(
    partsOf([carrier("plain", "coder", "vllm/qwen")]).composesSandbox,
    false,
    "an Agent alone is no Sandbox",
  );
});

test("the stamps are read by a SECOND copy of this module — the installed CLI's walk over an Instance's own kit (ADR-0043)", async () => {
  // An installed `jr2` resolves `@jr2/orchestrator` from its own global prefix and the Instance
  // resolves it from its own node_modules: `workspace()` runs in one copy, `partsOf` in the other.
  // A query string makes Node load a second instance of this module, with its own module scope —
  // a WeakMap here would be empty there, and the walk would report no Sandbox at all.
  const copy = new URL("../../src/authoring/parts.ts?installed-copy", import.meta.url).href;
  const other = (await import(copy)) as typeof import("../../src/authoring/parts.ts");
  assert.notEqual(other.partsOf, partsOf, "the import must be a distinct module instance");
  const machine = wsRepos({ app: "https://example.test/app.git" });
  assert.equal(other.composesSandbox(machine), true, "the data-plane switch");
  assert.deepEqual(Object.keys(other.sandboxPartsOf(machine).repos), ["app"]);
  assert.equal(other.wrapperBodyOf(machine), "body");
  assert.deepEqual(
    other.partsOf([machine]).repos.map((r) => r.identity),
    ["example.test/app"],
    "the bound Repo the boot creates a CR for",
  );
});

test("the walk reports every workspace()'s Size and User Container split, located like an Open slot (ADR-0060)", () => {
  const sized = workspace(carrier("inner", "coder", "p/m"), {
    repos: { app: "https://example.test/app.git" },
    resources: { limits: { memory: "3Gi" } },
    user: { image: "ghcr.io/acme/sshd:1", resources: { limits: { memory: "256Mi" } } },
  });
  const unsized = workspace(carrier("other", "coder", "p/m"), {
    repos: { app: "https://example.test/app.git" },
  });
  const top = setup({ actors: { review: sized } }).createMachine({
    id: "top",
    initial: "go",
    states: { go: { invoke: { src: "review" } } },
  });
  const parts = partsOf([top, unsized]);
  assert.deepEqual(parts.sizes, [
    {
      path: ["review"],
      route: ["review"],
      resources: { limits: { memory: "3Gi" } },
      user: { limits: { memory: "256Mi" } },
      userContainer: true,
      userImage: "ghcr.io/acme/sshd:1",
    },
    { path: [], route: [] },
  ]);
  // What `jr2 up` reads to tell whether the Workspace needs a default ACL on /work (ADR-0005, ADR-0089).
  const slots = (opts: Parameters<typeof workspace>[1]) =>
    partsOf([workspace(carrier("bare", "coder", "p/m"), opts)]).sizes.map((s) => s.noSlot);
  assert.deepEqual(slots({}), [true]);
  assert.deepEqual(slots({ user: "ghcr.io/acme/sshd:1" }), [true]);
  assert.deepEqual(slots({ repos: open }), [undefined], "the composer of an Open map names its slots");
  // The object form's image is still a part the walk collects — a `file:` context would be built.
  assert.equal(partsOf([carrier("plain", "coder", "p/m")]).sizes.length, 0, "no workspace(), no Size");
});

test("one workspace() Machine under two Actor slots is two pods: the walk reports its Size and its Docker access at each route (ADR-0060, ADR-0085)", () => {
  const ws = workspace(carrier("inner", "coder", "p/m"), {
    repos: { app: "https://example.test/app.git" },
    docker: true,
  });
  const top = setup({ actors: { first: ws, second: ws } }).createMachine({
    id: "top",
    initial: "a",
    states: { a: { invoke: { src: "first" }, on: { next: "b" } }, b: { invoke: { src: "second" } } },
  });
  const parts = partsOf([top]);
  assert.deepEqual(
    parts.sizes.map((s) => [s.path, s.route, s.docker]),
    [
      [["first"], ["first"], true],
      [["second"], ["second"], true],
    ],
  );
  // The same pods as the placement walk lists.
  assert.deepEqual(
    workspacePodsOf(top).map((p) => p.route),
    parts.sizes.map((s) => s.route),
  );
  // The parts that the Machine carries are still one: its Agent, and its Repo.
  assert.equal(parts.agents.length, 1);
  assert.equal(parts.repos.length, 1);
});

// --- the Effects (ADR-0067) ---------------------------------------------------------------------

test("an Effect slot is carried as plain data: its kind, where it runs, its argv, its timeout", () => {
  const lint = commandWith(
    () => {
      throw new Error("never run");
    },
    ["pnpm", "lint", arg("path")],
    { timeout: "2m" },
  );
  const machine = setup({ actors: { lint } }).createMachine({ id: "m", initial: "a", states: { a: {} } });
  assert.deepEqual(partsOf([machine]).effects, [
    {
      name: "lint",
      path: [],
      route: [],
      kind: "command",
      placement: "harness",
      argv: ["pnpm", "lint", "<path>"],
      timeoutMs: 120_000,
    },
  ]);
});

// --- the Held secrets of each Workspace's pod (ADR-0059) -----------------------------------------

test("each Workspace's pod: its workspace()'s secrets and the models its Turns run on, at every route", () => {
  const body = jr2Setup({
    events: [],
    actors: {
      coder: agent(def("anthropic/claude-x")),
      reviewer: agent(def("openai/gpt-x", "read")),
      // A "none" Agent's Turn runs at the Instance Harness (ADR-0031): not this pod's model.
      advisor: agent(def("google/gemini-x", "none")),
      // A child Machine that is no Workspace runs its Agents in this pod.
      helper: carrier("helper", "linter", "vllm/qwen"),
      // A nested Workspace is a pod of its own.
      nested: workspace(carrier("inner", "fixer", "xai/grok"), {
        repos: { app: "https://example.test/app.git" },
        secrets: ["INNER_KEY"],
      }),
    },
  }).createMachine({ on: { "workspace.lost": {} }, id: "body", initial: "idle", states: { idle: {} } });
  const outer = workspace(body, {
    repos: { app: "https://example.test/app.git" },
    secrets: ["JIRA_TOKEN"],
  });
  const root = jr2Setup({ events: [], actors: { a: outer, b: outer } }).createMachine({
    id: "root",
    initial: "idle",
    states: { idle: {} },
  });
  const bindings = { app: "https://example.test/app.git" };
  const outerPod = {
    secrets: ["JIRA_TOKEN"],
    models: ["anthropic/claude-x", "openai/gpt-x", "vllm/qwen"],
    effects: [],
    bindings,
  };
  const innerPod = { secrets: ["INNER_KEY"], models: ["xai/grok"], effects: [], bindings };
  assert.deepEqual(workspacePodsOf(root), [
    { path: ["a"], route: ["a"], ...outerPod },
    { path: ["a", "nested"], route: ["a", "nested"], ...innerPod },
    // The same workspace() under a second slot key is a second pod.
    { path: ["b"], route: ["b"], ...outerPod },
    { path: ["b", "nested"], route: ["b", "nested"], ...innerPod },
  ]);
  assert.deepEqual(workspacePodsOf(outer)[0], { path: [], route: [], ...outerPod }, "the registered root is route []");
});

test("each Workspace's pod carries the Effects placed in its Workspace's Effector, down to the next workspace(), and its effector image (ADR-0068)", () => {
  const inner = jr2Setup({ events: [], actors: { ship: push({ sign: true }) } }).createMachine({
    on: { "workspace.lost": {} },
    id: "inner",
  });
  const body = jr2Setup({
    events: [],
    actors: {
      tests: command(["pnpm", "test"]),
      deploy: command(["terraform", "apply"], { secrets: { AWS: secret("aws") } }),
      publish: push(),
      helper: jr2Setup({
        events: [],
        actors: { report: http({ method: "PUT", url: "https://files.example.com/r", body: file("r") }) },
      }).createMachine({ id: "helper" }),
      nested: workspace(inner, { repos: { lib: "https://example.test/lib.git" } }),
    },
  }).createMachine({ on: { "workspace.lost": {} }, id: "body", initial: "idle", states: { idle: {} } });
  const ws = workspace(body, {
    repos: { app: "https://example.test/app.git", other: open },
    effector: { image: "registry.example/tools:1" },
  });
  const [outer, nested] = workspacePodsOf(ws);
  assert.deepEqual(
    outer!.effects.map((e) => `${e.name}:${e.kind}`).sort(),
    ["deploy:command", "publish:push", "report:http"],
    "a command that names no secret runs in the Harness; an http whose body is a Worktree file runs here; " +
      "the nested Workspace's push is its own",
  );
  assert.deepEqual(outer!.effector, { image: "registry.example/tools:1" });
  assert.deepEqual(outer!.bindings, { app: "https://example.test/app.git", other: undefined });
  assert.deepEqual(
    nested!.effects.map((e) => e.name),
    ["ship"],
  );
  assert.equal(nested!.effector, undefined);
  assert.throws(
    () =>
      workspace(body, {
        repos: { app: "https://example.test/app.git" },
        effector: { img: "x" } as never,
      }),
    /`effector` is \{ image \}/,
  );
});

test("workspace() refuses a secrets list that is not distinct names", () => {
  for (const secrets of [["A", "A"], [""], "A", [1]]) {
    assert.throws(
      () =>
        workspace(carrier("body", "coder", "vllm/qwen"), {
          repos: { app: "https://example.test/app.git" },
          secrets: secrets as never,
        }),
      /`secrets` must be a list of distinct names/,
    );
  }
});

// --- Open bodies (ADR-0070): the one Open part a run binds --------------------------------------

test("the walk carries each Open body, its allowed models, and the Instance Harness it needs (ADR-0070)", () => {
  const coder = agent({ model: "anthropic/claude-sonnet-4-6", instructions: "code" });
  const wrapper = jr2Setup({
    events: [],
    actors: {
      coder,
      body: openBody({
        lends: { agents: ["coder"] },
        allows: { models: ["openai/gpt-5", "anthropic/claude-sonnet-4-6"], workspace: ["none", "write"] },
        ceilings: { turns: 3, wallClock: "10m", transitions: 100, fanOut: 2, size: 4096 },
      }),
    },
  }).createMachine({
    on: { "agent.fault": {} },
    id: "charted",
    initial: "a",
    states: { a: { invoke: { src: "body", input: {} } } },
  });
  const carried = partsOf([wrapper]);
  assert.deepEqual(
    carried.openBodies.map((b) => ({ slot: b.slot, path: b.path, lends: b.declaration.lends })),
    [{ slot: "body", path: [], lends: { agents: ["coder"] } }],
  );
  assert.deepEqual(carried.models, ["anthropic/claude-sonnet-4-6", "openai/gpt-5"], "every model a key is placed for");
  assert.deepEqual(carried.instanceHarness, { models: ["anthropic/claude-sonnet-4-6", "openai/gpt-5"], servers: [] });
  assert.deepEqual(carried.openAgents, [], "an Open body reports nothing Open");
  assert.deepEqual(carried.openSlots, []);

  const plain = partsOf([
    jr2Setup({ events: [], actors: { coder } }).createMachine({
      on: { "agent.fault": {} },
      id: "p",
      initial: "a",
      states: { a: { invoke: { src: "coder", input: { prompt: "x" } } } },
    }),
  ]);
  assert.deepEqual(plain.openBodies, []);
  assert.deepEqual(plain.models, ["anthropic/claude-sonnet-4-6"]);
  assert.equal(plain.instanceHarness, undefined, 'no "none" Agent and no Open body allowing it');
});

test("an Open body that allows only a Workspace places its models in that Workspace's pod, not the Instance Harness", () => {
  const body = jr2Setup({
    events: [],
    actors: {
      body: openBody({
        lends: {},
        allows: { models: ["openai/gpt-5"], workspace: ["write"] },
        ceilings: { turns: 3, wallClock: "10m", transitions: 100, fanOut: 2, size: 4096 },
      }),
    },
  }).createMachine({
    on: { "agent.fault": {}, "workspace.lost": {} },
    id: "inner",
    initial: "a",
    states: { a: { invoke: { src: "body", input: {} } } },
  });
  const ws = workspace(body, { repos: { app: "https://example.test/app.git" } });
  const carried = partsOf([ws]);
  assert.equal(carried.instanceHarness, undefined);
  assert.deepEqual(carried.models, ["openai/gpt-5"]);
  assert.deepEqual(workspacePodsOf(ws)[0]!.models, ["openai/gpt-5"]);
});

test("a lent Agent's Turn runs where its own access says, so the allowed models are placed there too (ADR-0070)", () => {
  const ceilings = { turns: 3, wallClock: "10m" as const, transitions: 100, fanOut: 2, size: 4096 };
  // A "write" coder lent by a body that allows Chart Agents "none" only: a Chart may dial the
  // coder's model to prov/B, and the coder's Turn runs in the pod, so the pod needs prov/B's key.
  const writeLent = jr2Setup({
    events: [],
    actors: {
      coder: agent({ model: "prov/A", instructions: "code" }),
      body: openBody({ lends: { agents: ["coder"] }, allows: { models: ["prov/B"], workspace: ["none"] }, ceilings }),
    },
  }).createMachine({
    on: { "agent.fault": {}, "workspace.lost": {} },
    id: "inner",
    initial: "a",
    states: { a: { invoke: { src: "body", input: {} } } },
  });
  const ws = workspace(writeLent, { repos: { app: "https://example.test/app.git" } });
  assert.deepEqual(workspacePodsOf(ws)[0]!.models, ["prov/A", "prov/B"]);

  // A "none" Agent lent by a body that allows Chart Agents "write" only: its Turn runs at the
  // Instance Harness, so the Instance Harness needs prov/B's key.
  const noneLent = jr2Setup({
    events: [],
    actors: {
      summarizer: agent({ model: "prov/C", instructions: "sum", workspace: "none" }),
      body: openBody({
        lends: { agents: ["summarizer"] },
        allows: { models: ["prov/B"], workspace: ["write"] },
        ceilings,
      }),
    },
  }).createMachine({
    on: { "agent.fault": {} },
    id: "charted",
    initial: "a",
    states: { a: { invoke: { src: "body", input: {} } } },
  });
  assert.deepEqual(partsOf([noneLent]).instanceHarness, { models: ["prov/B", "prov/C"], servers: [] });
});

test("a dispatch is carried as plain data: the Workflow, the wait, the placement, the target's origin, its token, the slot schema (ADR-0071)", () => {
  const m = jr2Setup({
    events: [],
    actors: {
      here: dispatch("review", { wait: true, input: z.object({ ticket: z.string() }) }),
      away: dispatch("task/review-loop", {
        target: { url: "http://jr2-orchestrator.ops.svc:4000", token: secret("ops") },
      }),
    },
  }).createMachine({ id: "watcher", initial: "a", states: { a: {} } });
  const [here, away] = partsOf([m]).effects;
  assert.deepEqual(here, {
    name: "here",
    path: [],
    route: [],
    kind: "dispatch",
    placement: "orchestrator",
    workflow: "review",
    wait: true,
    timeoutMs: 600_000,
    secrets: [],
    input: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: { ticket: { type: "string" } },
      required: ["ticket"],
      // What the driver sends: the slot schema's parse, which keeps no other field.
      additionalProperties: false,
    },
  });
  assert.deepEqual(away, {
    name: "away",
    path: [],
    route: [],
    kind: "dispatch",
    placement: "instance",
    workflow: "task/review-loop",
    wait: false,
    timeoutMs: 30_000,
    target: { scheme: "http", host: "jr2-orchestrator.ops.svc", port: 4000 },
    secrets: ["ops"],
  });
  assert.deepEqual(partsOf([m]).openEffects, []);
  // The placement walk reads the same arm; no Workspace pod holds a dispatch.
  assert.deepEqual(
    placedEffectsOf(m).map((e) => [e.name, e.placement]),
    [
      ["here", "orchestrator"],
      ["away", "instance"],
    ],
  );
  assert.deepEqual(workspacePodsOf(m), []);
});
