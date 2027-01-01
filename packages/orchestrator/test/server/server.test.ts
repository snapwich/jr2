// Server-entrypoint tests (ADR-0019/0010): the process the Orchestrator Kit image runs, and the e2e tier's
// per-scenario fixture. `serverMain` is the testable core — the `bin/server.ts` shebang only wires
// process env/cwd/signals onto it. Driven in-process on an ephemeral port, like instance.test.ts.

import { test } from "node:test";
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { serverMain } from "../../src/server/server.ts";
import { kubeClient } from "../../src/cluster/kube-client.ts";
import { fakeKube, type FakeCall, type FakeKube } from "../_fake-kube.ts";
import { packAssembly } from "../../src/assembly/assembly-tar.ts";
import { KIT_VERSION } from "../../src/config/config.ts";
import { assemblyHash } from "../../src/lib/content-hash.ts";
import { workspaceHeldPod } from "../../src/config/held-secrets.ts";
import { kubeWorkspaces } from "../../src/cluster/workspace-kube.ts";
import { makeKeyCert } from "@jr2/agent-protocol/key-cert";
import { placementKey } from "../../src/cluster/placement-key.ts";
import { pinnedFetch } from "@jr2/agent-protocol/pinned-tls";
import { FIXTURE_ASSEMBLY, publishTree, scratchInstance } from "../_assembly.ts";

const KEY_B64 = Buffer.alloc(32, 7).toString("base64");

/** `serverMain` on `dir`, with the env every test here shares plus `env`. */
function boot(
  dir: string,
  env: Record<string, string> = {},
  more: { announce?: (line: string) => void; kube?: ReturnType<typeof kubeClient> } = {},
) {
  return serverMain({
    dir,
    env: { PORT: "0", HOST: "127.0.0.1", JR2_INSTANCE_TOKEN: "tok", JR2_SIGNING_KEY: KEY_B64, ...env },
    announce: more.announce ?? (() => {}),
    ...(more.kube ? { kube: more.kube } : {}),
  });
}

test("boots the instance from env and announces its address and its current Assembly as one JSON line", async () => {
  // The Workflows come through the door (ADR-0069): the first boot has none, a publish brings
  // `echo`, and the next boot serves it from `current`.
  const dir = await scratchInstance("server");
  const first = await boot(dir);
  const hash = await publishTree(first, dir, FIXTURE_ASSEMBLY);
  await first.close();

  const lines: string[] = [];
  const inst = await boot(dir, {}, { announce: (line) => lines.push(line) });
  try {
    // The announcement is the fixture's (and an operator's) discovery seam: parseable, first line.
    const parsed = JSON.parse(lines[0]!) as { url: string; workflows: string[]; assembly: string };
    assert.equal(parsed.url, inst.url);
    assert.deepEqual(parsed.workflows, ["echo"]);
    assert.equal(parsed.assembly, hash);

    // It serves, authenticated with the supplied token (the deployed Secret's credential).
    const res = await fetch(`${inst.url}/runs`, { headers: { authorization: "Bearer tok" } });
    assert.equal(res.status, 200);
  } finally {
    await inst.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("the announce line names the metrics URL; JR2_METRICS_PORT moves it, and a value that is no port stops the start (ADR-0087)", async () => {
  const dir = await scratchInstance("server-metrics");
  const lines: string[] = [];
  const inst = await boot(dir, {}, { announce: (line) => lines.push(line) });
  try {
    const parsed = JSON.parse(lines[0]!) as { metrics: string };
    assert.equal(parsed.metrics, inst.metricsUrl);
    assert.match(parsed.metrics, /^http:\/\/127\.0\.0\.1:\d+\/metrics$/);
    const scrape = await fetch(parsed.metrics);
    assert.equal(scrape.status, 200);
    assert.ok((await scrape.text()).endsWith("# EOF\n"));
  } finally {
    await inst.close();
  }
  // A port that the kernel gives, named in env as a test names it, is the port that it listens on.
  const free = await new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const port = (s.address() as AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
  const moved = await boot(dir, { JR2_METRICS_PORT: String(free) });
  try {
    assert.equal(moved.metricsListener.port, free);
  } finally {
    await moved.close();
  }
  for (const value of ["metrics", "", " 9464 ", "0x10", "1e3", "-1", "65536"]) {
    await assert.rejects(boot(dir, { JR2_METRICS_PORT: value }), /JR2_METRICS_PORT/, JSON.stringify(value));
  }
  await rm(dir, { recursive: true, force: true });
});

test("the announce line names the runs the boot did not resume and the Assemblies it collected, and no `waiting` (ADR-0030, ADR-0069)", async () => {
  // A run parked under A; B published; then the volume loses A. The boot restores the run inside
  // A, which is gone, so the run is drifted naming A. B, current, is kept, and a tree with no
  // record is collected.
  const dir = await scratchInstance("server-drift");
  const first = await boot(dir);
  const a = await publishTree(first, dir, {
    "workflows/task.ts":
      `import { setup } from "xstate";\n` +
      `export const machine = setup({}).createMachine({ id: "task", initial: "coding", states: { coding: {} } });\n`,
  });
  const { runId } = await first.host.start("task");
  const b = await publishTree(first, dir, FIXTURE_ASSEMBLY);
  await first.close();
  const store = join(dir, ".jr2", "assemblies");
  await rm(join(store, a), { recursive: true });
  await rm(join(store, `${a}.json`));
  await mkdir(join(store, "aaaaaaaaaaaa"), { recursive: true });

  const lines: string[] = [];
  const inst = await boot(dir, {}, { announce: (line) => lines.push(line) });
  try {
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    assert.equal(parsed.assembly, b);
    assert.deepEqual(parsed.drifted, [runId]);
    assert.deepEqual(parsed.collected, ["aaaaaaaaaaaa"]);
    assert.equal("waiting" in parsed, false);
    assert.match((await inst.host.read(runId))?.reason ?? "", new RegExp(`Assembly ${a} is not on the volume`));
  } finally {
    await inst.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("JR2_SIGNING_KEY from env keeps the key out of the pod filesystem", async () => {
  // A dir with no `.jr2/secret`: with the env key supplied, none may be minted onto disk — the key
  // must live in the Secret so the control credentials and placement keys survive a pod restart (ADR-0013/0019).
  const dir = await mkdtemp(join(tmpdir(), "jr2-server-"));
  const inst = await serverMain({
    dir,
    env: { PORT: "0", HOST: "127.0.0.1", JR2_SIGNING_KEY: KEY_B64 },
    announce: () => {},
  });
  try {
    await assert.rejects(access(join(dir, ".jr2", "secret")), "signing key must not be written to disk");
  } finally {
    await inst.close();
  }
});

test("a JR2_INSTANCE_EFFECTOR_KEY that is not a raw Ed25519 public key stops the start, naming the variable (ADR-0058)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jr2-server-key-"));
  try {
    for (const bad of ["", "not-a-key", Buffer.alloc(16, 1).toString("base64")]) {
      await assert.rejects(boot(dir, { JR2_INSTANCE_EFFECTOR_KEY: bad }), /JR2_INSTANCE_EFFECTOR_KEY/);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/** An Assembly tree whose one workflow is a `workspace()` — a registered Machine that composes
 * a Sandbox (ADR-0051). The body is trivial and no run needs to reach a cluster: what the process
 * decides off this Machine is the claim. Imported by absolute path: a temp folder resolves no bare
 * `@jr2/orchestrator`. */
async function mkWorkspaceAssembly(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "jr2-server-ws-"));
  await writeFile(join(dir, "jr2.config.ts"), `export default { name: "ws" };\n`);
  await mkdir(join(dir, "workflows"), { recursive: true });
  const src = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "index.ts")).href;
  await writeFile(
    join(dir, "workflows", "ws.ts"),
    `import { setup } from ${JSON.stringify(import.meta.resolve("xstate"))};\n` +
      `import { workspace } from ${JSON.stringify(src)};\n` +
      `const body = setup({}).createMachine({ id: "body", initial: "done", states: { done: { type: "final" } } });\n` +
      `export const machine = workspace(body, { repos: { app: "https://example.test/app.git" } });\n`,
  );
  return dir;
}

const authed = { headers: { authorization: "Bearer tok" } };

/** The fake API server (ADR-0063) behind every data-plane port, answering as an empty namespace
 * would — so no test here reaches a real cluster — and the client the boot is handed over it. */
function fakeCluster(): { api: FakeKube; kube: ReturnType<typeof kubeClient> } {
  const api = fakeKube();
  return { api, kube: kubeClient({ baseUrl: "https://kube.test", fetch: api.fetch, token: async () => api.token }) };
}

/** The first recorded call matching `want` — the boot's Repo pass runs after serving, unawaited.
 * The bound is about 10 s, because a loaded computer can be slow. */
async function until(api: FakeKube, want: (call: FakeCall) => boolean): Promise<FakeCall> {
  for (let i = 0; i < 1_000; i++) {
    const hit = api.calls.find(want);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("the boot never made the call");
}

/** Boot an empty deployed instance on `kube`, then publish `src` (ADR-0069): the Repo pass and the
 * Sandbox watch follow the publish. */
async function bootPublished(
  src: string,
  kube: ReturnType<typeof kubeClient>,
  announce: (line: string) => void = () => {},
  env: Record<string, string> = { JR2_NAMESPACE: "ws" },
) {
  const dir = await mkdtemp(join(tmpdir(), "jr2-server-inst-"));
  const inst = await boot(dir, env, { announce, kube });
  await publishTree(inst, dir, src);
  return { inst, dir };
}

test("a published Machine composing a Sandbox + JR2_NAMESPACE → the data plane serves it (ADR-0051)", async () => {
  // Deployed (JR2_NAMESPACE set), the cluster backend is built and the instance reports a data
  // plane. The blast pattern ADR-0038 chose still holds: no image map is mounted here, and the
  // process serves anyway — only a provision would fail.
  const src = await mkWorkspaceAssembly();
  const { api, kube } = fakeCluster();
  const { inst, dir } = await bootPublished(src, kube);
  try {
    // Deployed, `GET /assembly` reports the digests of the mounts (ADR-0069).
    const view = (await (await fetch(`${inst.url}/assembly`)).json()) as Record<string, unknown>;
    assert.ok("mounts" in view, "a deployed process reports its mounts");
    // The watch of the Workspace objects is up once the Assembly composes a Sandbox (ADR-0063): its
    // first list is the restore reconcile.
    await until(api, (c) => c.target === "workspaces" && c.query.watch === "true" && c.namespace === "ws");
    // A fetch inside a Sandbox goes through `proxy` to the cache (ADR-0053): this server has no
    // route for it.
    const ask = await fetch(`${inst.url}/sandboxes/sb-1/fetch`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer tok" },
      body: JSON.stringify({ identity: "github.com/acme/app" }),
    });
    assert.equal(ask.status, 404);
    await new Promise((r) => setTimeout(r, 100));
    // The Orchestrator reads no pod, no Sandbox CR and no EndpointSlice, and writes no Repo
    // resource: its Role holds no verb on them (ADR-0001, ADR-0021, ADR-0051).
    const own = ["workspaces", "commands", "functions"];
    assert.deepEqual(
      [...new Set(api.calls.map((c) => c.target.split("/")[0]!))].filter((t) => !own.includes(t)),
      [],
      "the calls are on the Workspace, Command and Function kinds alone",
    );
    // No Workflow has a Script, so jr2 holds no ready script pod, and it does not watch the kind: the sweep lists it.
    assert.deepEqual(
      api.calls.filter((c) => c.target === "functions" && (c.method !== "GET" || c.query.watch === "true")),
      [],
    );
  } finally {
    await inst.close();
    for (const d of [dir, src]) await rm(d, { recursive: true, force: true });
  }
});

test("the same Machine with NO namespace → no port, and a workspace() run faults 'no Sandbox backend'", async () => {
  // A Workspace is always a real Sandbox (ADR-0012): a host-booted process has no cluster to drive,
  // so the switch stays off and the run says exactly why — durably, on the run, naming `jr2 up`.
  const src = await mkWorkspaceAssembly();
  const dir = await mkdtemp(join(tmpdir(), "jr2-server-inst-"));
  const inst = await boot(dir);
  try {
    await publishTree(inst, dir, src);
    const view = (await (await fetch(`${inst.url}/assembly`)).json()) as Record<string, unknown>;
    assert.equal("mounts" in view, false, "a host-booted process has no mounts");
    const started = (await (
      await fetch(`${inst.url}/workflows/ws/runs`, {
        method: "POST",
        headers: { ...authed.headers, "content-type": "application/json" },
        body: "{}",
      })
    ).json()) as { runId: string };
    let final: { status: string; fault?: string } | undefined;
    for (let i = 0; i < 1_000 && final?.status !== "error"; i++) {
      await new Promise((r) => setTimeout(r, 10));
      final = (await (await fetch(`${inst.url}/runs/${started.runId}`, authed)).json()) as typeof final;
    }
    assert.equal(final?.status, "error");
    assert.match(final?.fault ?? "", /no Sandbox backend/);
    assert.match(final?.fault ?? "", /JR2_NAMESPACE unset/);
    assert.match(final?.fault ?? "", /`jr2 up`/);
  } finally {
    await inst.close();
    for (const d of [dir, src]) await rm(d, { recursive: true, force: true });
  }
});

test("deployed, the data plane is wired even when no registered Machine composes a Sandbox (ADR-0069)", async () => {
  // A publish can bring the first `workspace()`, so the boot no longer decides from the walk.
  // Wiring a client is free: nothing is dialed for Sandboxes until a port first asks, and the
  // Sandbox watch stays unstarted on a cluster that may have no agent-sandbox.
  const { api, kube } = fakeCluster();
  const dir = await scratchInstance("server");
  const inst = await boot(dir, { JR2_NAMESPACE: "echo" }, { kube });
  try {
    await publishTree(inst, dir, FIXTURE_ASSEMBLY);
    const view = (await (await fetch(`${inst.url}/assembly`)).json()) as Record<string, unknown>;
    assert.ok("mounts" in view, "a deployed process reports its mounts");
    assert.deepEqual(
      api.calls.filter((c) => c.target === "sandboxes" || c.target === "workspaces"),
      [],
      "no watch on a process whose Assembly composes no Sandbox",
    );
  } finally {
    await inst.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a provision on a cluster that does not serve the Workspace kind fails naming the fix, at its first write (ADR-0001, ADR-0069)", async () => {
  // The data plane is always wired, but the operator serves the Workspace kind. With none, the API
  // server answers 404 on the first create, and the fault names `jr2 up`.
  const { api, kube } = fakeCluster();
  api.refuse((c) =>
    c.method === "POST" && c.target === "workspaces"
      ? api.status(404, "NotFound", "the server could not find the requested resource")
      : undefined,
  );
  const port = kubeWorkspaces({ namespace: "ws", client: kube, signingKey: Buffer.from("k"), log: () => {} });
  const req = {
    name: "sb-1",
    runId: "run-1",
    workflow: "w",
    path: "w",
    route: [],
    repos: [],
    assembly: "0123456789ab",
  };
  try {
    await assert.rejects(port.place(req as never, { onWait: () => {} }), (err: Error) => {
      assert.match(err.message, /serves no Workspace kind/);
      assert.match(err.message, /`jr2 up` installs the operator/);
      return true;
    });
  } finally {
    port.stop();
  }
});

/** An Assembly whose one Workflow binds its Repo Slot PER RUN, so the provision checks the url
 * against `git.credentials`, the fence (ADR-0051). `credentials` goes into its `jr2.config.ts`. */
async function mkFencedAssembly(
  credentials: Array<{ match: string }>,
  opts: { waitMs?: number; bound?: boolean } = {},
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "jr2-server-fence-"));
  await writeFile(
    join(dir, "jr2.config.ts"),
    `export default ${JSON.stringify({ name: "ws", git: { credentials } })};\n`,
  );
  await mkdir(join(dir, "workflows"), { recursive: true });
  const src = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "index.ts")).href;
  await writeFile(
    join(dir, "workflows", "ws.ts"),
    `import { setup } from ${JSON.stringify(import.meta.resolve("xstate"))};\n` +
      `import { workspace } from ${JSON.stringify(src)};\n` +
      `const body = setup({}).createMachine({ id: "body", initial: "done", states: { done: { type: "final" } } });\n` +
      // With `bound`, the Slot is bound statically instead, so the Repo pass binds it (ADR-0051).
      `const ws = workspace(body, { repos: { app: ${opts.bound ? "" : "() => "}"https://example.test/app.git" } });\n` +
      // With `waitMs`, the run parks before its Workspace for that long: a timer the restore arms
      // again, so a run saved in one process provisions in the next.
      (opts.waitMs === undefined
        ? `export const machine = ws;\n`
        : `export const machine = setup({ actors: { ws } }).createMachine({ id: "ws", initial: "wait", states: { ` +
          `wait: { after: { ${opts.waitMs}: "work" } }, work: { invoke: { src: "ws" } } } });\n`),
  );
  return dir;
}

/** Start a `ws` run; its id. */
async function startRun(url: string): Promise<string> {
  const started = (await (
    await fetch(`${url}/workflows/ws/runs`, {
      method: "POST",
      headers: { ...authed.headers, "content-type": "application/json" },
      body: "{}",
    })
  ).json()) as { runId: string };
  return started.runId;
}

/** The create of run `runId`'s Workspace object: past the fence, with the per-run url of its Repo
 * Slot (ADR-0001, ADR-0051). */
async function workspaceWritten(api: FakeKube, runId: string): Promise<FakeCall> {
  const call = await until(api, (c) => c.method === "POST" && c.target === "workspaces" && c.body?.spec?.run === runId);
  assert.deepEqual(call.body.spec.repos, [{ slot: "app", url: "https://example.test/app.git" }]);
  assert.equal(call.namespace, "ws");
  return call;
}

/** Start a `ws` run and wait for its fault. */
async function faultOf(url: string): Promise<string> {
  const started = (await (
    await fetch(`${url}/workflows/ws/runs`, {
      method: "POST",
      headers: { ...authed.headers, "content-type": "application/json" },
      body: "{}",
    })
  ).json()) as { runId: string };
  return faultOfRun(url, started.runId);
}

/** Wait for run `runId`'s fault, for about 10 s: a loaded computer can be slow. */
async function faultOfRun(url: string, runId: string): Promise<string> {
  let final: { status: string; fault?: string } | undefined;
  for (let i = 0; i < 1_000 && final?.status !== "error"; i++) {
    await new Promise((r) => setTimeout(r, 10));
    final = (await (await fetch(`${url}/runs/${runId}`, authed)).json()) as typeof final;
  }
  assert.equal(final?.status, "error");
  return final?.fault ?? "";
}

/** A publish over the HTTP door, as `jr2 up` makes it. */
async function putAssembly(url: string, src: string): Promise<void> {
  const res = await fetch(`${url}/assembly`, {
    method: "PUT",
    headers: {
      authorization: "Bearer pub",
      "content-type": "application/x-tar",
      "jr2-kit-version": KIT_VERSION,
      "jr2-assembly-hash": await assemblyHash(src),
    },
    body: new Uint8Array(await packAssembly(src)),
  });
  assert.equal(res.status, 200, await res.clone().text());
}

/** Boot a deployed instance on `dir` with the fenced Assembly `src` published, start one run that
 * parks before its Workspace, and close: the next boot on `dir` restores the run under `src`. */
async function parkedUnder(
  src: string,
  then?: (url: string) => Promise<void>,
): Promise<{ dir: string; runId: string }> {
  const dir = await mkdtemp(join(tmpdir(), "jr2-server-held-"));
  const env = { JR2_NAMESPACE: "ws", JR2_PUBLISH_TOKEN: "pub" };
  const first = await boot(dir, env, { kube: fakeCluster().kube });
  await publishTree(first, dir, src);
  const { runId } = await first.host.start("ws");
  // Saved before the close, or the next boot has nothing to restore.
  const saved = () => {
    const db = new DatabaseSync(join(dir, ".jr2", "state.db"));
    try {
      return db.prepare("SELECT 1 FROM machine_snapshots WHERE run_id = ?").get(runId) !== undefined;
    } finally {
      db.close();
    }
  };
  for (let i = 0; i < 2_000 && !saved(); i++) await new Promise((r) => setTimeout(r, 5));
  await then?.(first.url);
  // A process exit stops no actors; in one test process the restart is simulated by `stop`.
  await first.host.stop(runId);
  await first.close();
  return { dir, runId };
}

test("after a publish, a provision reads the NEW Assembly's config: the fence moves (ADR-0069)", async () => {
  // Publish an Assembly whose config admits no per-run url: the provision refuses it at the fence.
  // Publish an Assembly whose config admits it: the next provision passes the fence and fails
  // later, at the image map no test mounts. The ports read the config through a getter, so no
  // port was rebuilt and no pod rolled. The second publish crosses the HTTP door, as `jr2 up` does.
  const fenced = await mkFencedAssembly([]);
  const { api, kube } = fakeCluster();
  const { inst, dir } = await bootPublished(fenced, kube, () => {}, { JR2_NAMESPACE: "ws", JR2_PUBLISH_TOKEN: "pub" });
  const next = await mkFencedAssembly([{ match: "example.test/" }]);
  try {
    assert.equal(inst.publishToken, "pub");
    assert.match(await faultOf(inst.url), /refuses the per-run repo/);
    assert.equal(api.calls.filter((c) => c.method === "POST" && c.target === "workspaces").length, 0);

    await putAssembly(inst.url, next);

    // Past the fence, the provision writes its Workspace object with the per-run url (ADR-0001).
    const runId = await startRun(inst.url);
    await workspaceWritten(api, runId);
  } finally {
    await inst.close();
    for (const d of [dir, fenced, next]) await rm(d, { recursive: true, force: true });
  }
});

test("a run restored under a held Assembly provisions under the CURRENT config: the fence it started under is gone (ADR-0069)", async () => {
  // R starts under A, whose config admits no per-run url, and parks before its Workspace. B, which
  // admits it, is published; then the process restarts. R restores inside A (its Machine), and
  // its provision reads B's config (D3): it passes the fence and fails later, at the image map.
  const fenced = await mkFencedAssembly([], { waitMs: 800 });
  const open = await mkFencedAssembly([{ match: "example.test/" }]);
  const { dir, runId } = await parkedUnder(fenced, (url) => putAssembly(url, open));
  const { api, kube } = fakeCluster();
  const inst = await boot(dir, { JR2_NAMESPACE: "ws", JR2_PUBLISH_TOKEN: "pub" }, { kube });
  try {
    assert.deepEqual(inst.restored.reattached, [runId]);
    assert.equal(inst.host.status(runId)?.assembly, await assemblyHash(fenced), "R is under A");
    // It passes the fence: its Workspace object is written, under its own Assembly (ADR-0069).
    const written = await workspaceWritten(api, runId);
    assert.equal(written.body.spec.assembly, await assemblyHash(fenced));
  } finally {
    await inst.close();
    for (const d of [dir, fenced, open]) await rm(d, { recursive: true, force: true });
  }
});

test("with no current Assembly, a held run waits, the read routes answer and `/agents/*` answers 503; the publish restores it inside its Assembly, and it provisions under the published config (ADR-0026, ADR-0069)", async () => {
  // The pointer names a tree that is gone, so no config is bound. R waits: no restore, no
  // provision. `jr2 status` reads `GET /assembly` in this window, and it answers, and so does
  // R's feed. A waiting Turn is not over, so the Agents' surface answers 503 (ask
  // again), never 404 (ADR-0026).
  // The publish of B, whose config admits the per-run url A's refused, restores R inside A (its
  // Machine), and R provisions under B's config (D3): it passes the fence and fails later, at the
  // image map no test mounts.
  const fenced = await mkFencedAssembly([], { waitMs: 800 });
  const open = await mkFencedAssembly([{ match: "example.test/" }]);
  const { dir, runId } = await parkedUnder(fenced);
  await writeFile(join(dir, ".jr2", "assemblies", "current"), "0123456789ab\n");
  const lines: string[] = [];
  const env = { JR2_NAMESPACE: "ws", JR2_PUBLISH_TOKEN: "pub" };
  const { api, kube } = fakeCluster();
  const inst = await boot(dir, env, { kube, announce: (l) => lines.push(l) });
  try {
    const announced = JSON.parse(lines[0]!) as Record<string, unknown>;
    assert.equal(announced.assembly, null);
    assert.deepEqual(announced.waiting, [runId]);
    assert.equal("drifted" in announced, false);
    assert.deepEqual(inst.restored.reattached, []);
    assert.equal(inst.host.status(runId), undefined, "not re-attached: no run runs in the window");

    const view = await fetch(`${inst.url}/assembly`);
    assert.equal(view.status, 200, await view.clone().text());
    const a = await assemblyHash(fenced);
    assert.deepEqual(((await view.json()) as { held: unknown }).held, [
      { hash: a, kitVersion: KIT_VERSION, runs: [runId] },
    ]);
    assert.equal((await fetch(`${inst.url}/healthz`)).status, 200);
    const feed = await fetch(`${inst.url}/runs/${runId}/events`, authed);
    assert.equal(feed.status, 200);
    assert.match(await feed.text(), /event: status/, "the feed reads R from its row");

    // The Agents' surface: a waiting run's registration is not here yet, and that is not "over".
    const agents = async () => [
      (await fetch(`${inst.url}/agents/some-iid/surface`, authed)).status,
      (
        await fetch(`${inst.url}/agents/some-iid/events`, {
          method: "POST",
          headers: { ...authed.headers, "content-type": "application/json" },
          body: JSON.stringify({ type: "done" }),
        })
      ).status,
      (await fetch(`${inst.url}/agents/some-iid/deliveries/d1`, authed)).status,
    ];
    assert.deepEqual(await agents(), [503, 503, 503], "not restored yet: ask again");

    await putAssembly(inst.url, open);
    assert.deepEqual(await agents(), [404, 404, 404], "restored: an iid no run holds is over");
    // Read through to the store: R provisions at once, past the fence and under its own Assembly:
    // its Workspace object is written.
    assert.equal((await inst.host.read(runId))?.assembly, a, "R is under A");
    const written = await workspaceWritten(api, runId);
    assert.equal(written.body.spec.assembly, a);
    assert.equal(lines.length, 1, "every run resumed, so the deferred restore announces nothing");
  } finally {
    await inst.close();
    for (const d of [dir, fenced, open]) await rm(d, { recursive: true, force: true });
  }
});

test("the restore a publish runs announces the runs it did not resume, naming the Assembly it landed (ADR-0030, ADR-0069)", async () => {
  // The Kit bump window: A, current, names the old Kit version. The boot leaves R waiting; the
  // publish restores R inside A, which this Kit version cannot load, so R drifts then.
  const dir = await scratchInstance("server-deferred");
  const first = await boot(dir);
  const a = await publishTree(first, dir, {
    "workflows/task.ts":
      `import { setup } from "xstate";\n` +
      `export const machine = setup({}).createMachine({ id: "task", initial: "coding", states: { coding: {} } });\n`,
  });
  const { runId } = await first.host.start("task");
  await first.close();
  const record = join(dir, ".jr2", "assemblies", `${a}.json`);
  await writeFile(record, JSON.stringify({ ...JSON.parse(await readFile(record, "utf8")), kitVersion: "0.0.0-old" }));

  const lines: string[] = [];
  const inst = await boot(dir, {}, { announce: (line) => lines.push(line) });
  try {
    const announced = JSON.parse(lines[0]!) as Record<string, unknown>;
    assert.equal(announced.assembly, null);
    assert.deepEqual(announced.waiting, [runId]);
    const b = await publishTree(inst, dir, FIXTURE_ASSEMBLY);
    assert.deepEqual(
      lines.slice(1).map((l) => JSON.parse(l) as unknown),
      [{ assembly: b, drifted: [runId] }],
    );
    assert.match(
      (await inst.host.read(runId))?.reason ?? "",
      new RegExp(`Assembly ${a} was published for Kit version 0\\.0\\.0-old`),
    );
  } finally {
    await inst.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("deployed, the listener for Harnesses serves with the keys of the Workspace objects' status: the Harness of the status connects, another key does not (ADR-0058)", async () => {
  const { api, kube } = fakeCluster();
  const dir = await scratchInstance("server");
  const name = "ws-run1-coder-0123456789ab";
  const harness = makeKeyCert();
  api.seed("workspaces", {
    apiVersion: "jr2.dev/v1alpha1",
    kind: "Workspace",
    metadata: { name, labels: { "jr2.dev/run": "run-1" } },
    spec: { run: "run-1", path: "coder" },
    status: {
      phase: "Ready",
      custodian: {
        pod: { name: "jr2-p-1", uid: "uid-c", ready: true, containers: [] },
        address: "10.96.0.12",
        keys: { harness: harness.publicKey },
      },
      sandbox: { name, started: true, pod: { name, uid: "uid-s", ready: true, containers: [] } },
    },
  });
  const inst = await boot(dir, { JR2_NAMESPACE: "ws" }, { kube });
  try {
    const at = inst.harnessListener;
    assert.ok(at, "the listener for Harnesses serves");
    const pin = placementKey(Buffer.from(KEY_B64, "base64"), name).publicKey;
    const call = (own: typeof harness) =>
      pinnedFetch({ own, peerKey: pin, servername: name })(`https://127.0.0.1:${at.port}/agents/x/surface`);
    const res = await call(harness);
    assert.notEqual(res.status, 0, "the handshake passed: the app answered");
    await res.text();
    await assert.rejects(call(makeKeyCert()), "a Harness of another key is refused in the handshake");
  } finally {
    await inst.close();
    await rm(dir, { recursive: true, force: true });
  }
});

/** An Assembly whose Workspace has a Script and names a Node class. */
async function mkScriptAssembly(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "jr2-server-script-"));
  await writeFile(join(dir, "jr2.config.ts"), `export default { name: "ws", functions: { readyScriptPods: 2 } };\n`);
  await mkdir(join(dir, "workflows"), { recursive: true });
  const src = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "index.ts")).href;
  await writeFile(
    join(dir, "workflows", "ws.ts"),
    `import { z } from ${JSON.stringify(import.meta.resolve("zod"))};\n` +
      `import { jr2Setup, script, workspace } from ${JSON.stringify(src)};\n` +
      `const verify = script(async () => 1, { output: z.number() });\n` +
      `const body = jr2Setup({ actors: { verify } }).createMachine({\n` +
      `  id: "body", initial: "a", on: { "workspace.lost": ".b" },\n` +
      `  states: { a: { invoke: { src: "verify", onDone: "b", onError: "b" } }, b: { type: "final" } },\n` +
      `});\n` +
      `export const machine = workspace(body, {});\n`,
  );
  return dir;
}

test("a published Assembly with a Script: the server holds its ready script pods, the sweep of the next boot deletes the objects of ended runs, and a publish with no Script ends the pool (ADR-0001, ADR-0090)", async () => {
  const src = await mkScriptAssembly();
  const plain = await mkWorkspaceAssembly();
  const { api, kube } = fakeCluster();
  const names = () => api.calls.filter((c) => c.target === "functions" && c.method === "POST");
  const objects = () =>
    names()
      .map((c) => (c.body as { metadata: { name: string } }).metadata.name)
      .filter((name) => api.object("functions", name) !== undefined);
  const holds = async (count: number): Promise<void> => {
    for (let i = 0; i < 1_000 && new Set(objects()).size !== count; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(new Set(objects()).size, count);
  };
  const dir = await mkdtemp(join(tmpdir(), "jr2-server-inst-"));
  const inst = await boot(dir, { JR2_NAMESPACE: "ws" }, { kube });
  let next: Awaited<ReturnType<typeof boot>> | undefined;
  try {
    const hash = await publishTree(inst, dir, src);
    await holds(2);
    for (const name of objects()) {
      const { spec } = api.object("functions", name)!;
      assert.deepEqual([spec.kind, spec.selection, spec.take], ["script", { assembly: hash }, undefined]);
    }
    await inst.close();
    assert.equal(objects().length, 2, "a stop deletes nothing");

    // A Query of a run that is over: nobody deleted its object, because the process ended.
    const old = "query-00000000000000000000000000000001";
    api.seed("functions", {
      metadata: { name: old, labels: { "jr2.dev/run": "run-gone" } },
      spec: { kind: "query", orchestratorKey: "k", value: "v", timeoutSeconds: 60 },
    });
    next = await boot(dir, { JR2_NAMESPACE: "ws" }, { kube });
    for (let i = 0; i < 1_000 && api.object("functions", old) !== undefined; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(api.object("functions", old), undefined);
    await holds(2);
    assert.equal(names().length, 2, "the next process uses the ready pods of the one before");

    await publishTree(next, dir, plain);
    await holds(0);
  } finally {
    await inst.close().catch(() => undefined);
    await next?.close();
    for (const d of [dir, src, plain]) await rm(d, { recursive: true, force: true });
  }
});

test("the sweep of the next boot deletes the object of a Query that ended, also when its run is live (ADR-0001)", async () => {
  const src = await mkdtemp(join(tmpdir(), "jr2-server-query-"));
  await writeFile(join(src, "jr2.config.ts"), `export default { name: "ws" };\n`);
  await mkdir(join(src, "workflows"), { recursive: true });
  const kit = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "index.ts")).href;
  await writeFile(
    join(src, "workflows", "ws.ts"),
    `import { z } from ${JSON.stringify(import.meta.resolve("zod"))};\n` +
      `import { http, jr2Setup, query } from ${JSON.stringify(kit)};\n` +
      `const runs = http({ method: "GET", url: "https://api.example.com/runs", idempotent: true });\n` +
      `const count = query(async () => 1, { output: z.number(), uses: { runs } });\n` +
      `export const machine = jr2Setup({ actors: { count } }).createMachine({\n` +
      `  id: "ws", initial: "a",\n` +
      `  states: { a: { invoke: { src: "count" }, after: { 500: "b" } }, b: {} },\n` +
      `});\n`,
  );
  const { api, kube } = fakeCluster();
  const until = async (what: () => boolean): Promise<void> => {
    for (let i = 0; i < 1_000 && !what(); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(what(), `${what}`);
  };
  const { dir, inst } = await bootPublished(src, kube);
  let next: Awaited<ReturnType<typeof boot>> | undefined;
  try {
    const { runId } = await inst.host.start("ws");
    const made = () => api.calls.find((c) => c.target === "functions" && c.method === "POST")?.body as any;
    await until(() => made() !== undefined);
    const { name } = made().metadata;
    const object = structuredClone(api.object("functions", name));
    await until(() => inst.host.status(runId)?.value === "b" && api.object("functions", name) === undefined);
    await inst.close();
    // As when the process ended between the row and the delete.
    api.seed("functions", object);
    next = await boot(dir, { JR2_NAMESPACE: "ws" }, { kube });
    assert.equal(next.host.status(runId)?.value, "b", "the run is live");
    assert.equal(api.object("functions", name), undefined);
  } finally {
    await inst.close().catch(() => undefined);
    await next?.close();
    for (const d of [dir, src]) await rm(d, { recursive: true, force: true });
  }
});
