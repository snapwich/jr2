// The deployed orchestrator's entrypoint (ADR-0019): the process the Orchestrator Kit image runs
// — and, by the same token, the e2e tier's per-scenario fixture (ADR-0010 boots exactly this
// process on the host). Configuration is env, kube-style; the instance folder is the process cwd.
// The Kit image holds the engine there and nothing of any Instance (ADR-0069): the Workflows and
// `jr2.config.ts` are the CURRENT ASSEMBLY's, which `jr2 up` publishes onto the state volume
// (assembly.ts). The folder the process starts in is never loaded: a host-booted fixture publishes
// through the same door. No dev.json, no stub Harness: those were host-dev affordances, and there
// is no host dev mode.
//
//   PORT               listen port (default 4000 — what the Service targets)
//   HOST               listen hostname (default 0.0.0.0: pods must be reachable off-loopback)
//   JR2_INSTANCE_TOKEN  the Instance credential (ADR-0013), from the instance's Secret; minted
//                      per boot when absent (then only the announce line knows it — fixtures set it)
//   JR2_PUBLISH_TOKEN   the publish credential (ADR-0069): `PUT /assembly` alone accepts it. From
//                      the same Secret; minted per boot when absent, so no host-booted process has
//                      a publish door anyone outside it can open.
//   JR2_SIGNING_KEY     base64 key Sandbox tokens are signed with; from the Secret so live Sandboxes
//                      survive a pod restart. Absent → minted into `<dir>/.jr2/secret` (dev-grade).
//   JR2_CALLER_DIGESTS  the file of the named Caller tokens' digests (ADR-0078). Default, deployed:
//                      the `jr2-caller-digests` mount; host-booted: none. Read again when it
//                      changes, so a rotation needs no restart.
//   JR2_HOOK_DIGESTS    the file of the `token` Hooks' secrets' digests (ADR-0078). Default,
//                      deployed: the `jr2-hook-digests` mount; host-booted: none. Read again when
//                      it changes.
//   JR2_INSTANCE_EFFECTOR  the Instance Effector's address, `host:port` (ADR-0068). Default,
//                      deployed: its Service; host-booted: none. A host-booted fixture names its
//                      own, which speaks the same signed wire (the e2e tier's `mac` Hook check).
//   JR2_STATE_VOLUME    the size of the state volume claim that `jr2 up` applied (ADR-0065): the
//                      space guard measures against it. Absent: `runs.volume`, or `5Gi`.
//   JR2_INSTANCE_HARNESS_KEY  the Instance Harness's public key (ADR-0058), when `jr2 up` runs it in
//                      an Instance Custodian: the base64 of its raw Ed25519 key. Then its wire is the
//                      mutual TLS. Absent: the Instance Harness keeps the bearer.
//   JR2_HARNESS_LISTENER_PORT  the port of the listener for Harnesses (ADR-0058). Default 9443 in a
//                      pod (KUBERNETES_SERVICE_HOST set), else a port the kernel gives.
//   JR2_NAMESPACE       the pod's own namespace (Deployment fieldRef) — presence = "deployed":
//                      Sandboxes are driven in it, and the Custodians' route home is Service DNS.
//
// No git token reaches this process (ADR-0068): `jr2 up` writes each entry's clone Secret, and
// the Repo port names it from `git-clone.json` in the `jr2-held` mount.
//
// The first stdout line is one JSON object `{ url, workflows, assembly, kitVersion }` — the
// discovery seam a fixture (or a human tailing pod logs) parses instead of racing the socket.
// `assembly` is the current Assembly's hash, or `null` with `assemblyError` saying why when the
// volume named one this process cannot load. The line also names the runs the boot did not resume
// (`lost`, `drifted`, `failed`; ADR-0030), each restored inside the Assembly its snapshot names,
// and the Assemblies the boot `collected` because no live run holds them (ADR-0069), and, when any
// exists, the named Charts as `charts: { files, runtime, unrunnable }` (ADR-0070). A boot with
// no current Assembly restores nothing: it names the live runs it left untouched as `waiting`, and
// the first publish that lands restores them and announces one more line,
// `{ assembly, lost?, drifted?, failed? }`, when any run was not resumed. The hourly sweep
// announces what it collects as one more line, `{ collected }`; a publish names it in its answer.
// Deployed, the boot then creates one `Repo` resource per identity the Machines of its held
// Assemblies bind (ADR-0051, ADR-0069)
// and announces each as `{ repo, url, bound: true }` — or `{ repo, error }` — one line apiece,
// after serving: a Repo the cluster refuses is a degraded Repo (ADR-0048), never a boot that did
// not happen. An Assembly that binds none still runs the same pass and binds nothing, which
// unlabels every Repo a previous deploy bound — an Instance that drops its last `workspace()`
// leaves `jr2 gc` able to collect what it stopped using. Each publish runs the pass again. With no
// current Assembly there is no pass: nothing says what is bound, and the next publish decides.

import { join } from "node:path";
import { resolveAssembly, type ResolvedAssembly } from "./assembly.ts";
import { KIT_VERSION, loadConfig, type JR2Config } from "./config.ts";
import { readImageRefs } from "./images.ts";
import { loadedDigests, readMountDigests } from "./mount-digest.ts";
import { GIT_CLONE_MANIFEST_KEY, readGitCloneManifest } from "./git-clone.ts";
import { loadWorkflows, startInstance, type RunningInstance } from "./instance.ts";
import {
  HELD_MOUNT,
  IMAGES_KEY,
  IMAGES_MOUNT,
  INSTANCE_HARNESS_PORT,
  INSTANCE_HARNESS_PODS_SERVICE,
  INSTANCE_EFFECTOR,
  EFFECTOR_PORT,
  CALLER_DIGESTS_KEY,
  CALLER_DIGESTS_MOUNT,
  CALLER_DIGESTS_SECRET,
  HOOK_DIGESTS_KEY,
  HOOK_DIGESTS_MOUNT,
  HOOK_DIGESTS_SECRET,
} from "./names.ts";
import type { AnyStateMachine } from "xstate";
import { partsOf, type CarriedRepo } from "./parts.ts";
import { kubeClient, type KubeClient } from "./kube-client.ts";
import { kubeRepoFetches, type LfsAsk, type RepoFetches } from "./repo-fetch.ts";
import { kubeRepos, type RepoResources } from "./repos.ts";
import { kubeWorkspaces, type KubeWorkspacesPort } from "./workspace-kube.ts";
import { kubeCommands, type CommandPods } from "./command-kube.ts";
import {
  custodianClient,
  type CustodianClient,
  fenceSlotAddress,
  governedPodNode,
  installFenceRoute,
  slotOfAddress,
} from "./custodian-client.ts";
import { INSTANCE_HARNESS_SLOT } from "./fence-slots.ts";
import { slotVlan } from "./custodian-rules.ts";
import { fenceRangesOf, type FenceRanges } from "./egress.ts";
import { watchSandboxes, type SandboxWatch } from "./sandbox-watch.ts";
import { custodianDialToken, loadSigningKey, mintInstanceToken, watchCallerDigests } from "./tokens.ts";
import { HARNESS_LISTENER_PORT } from "./harness-listener.ts";

export type ServerMainOptions = {
  /** The instance folder (deployed: the image's WORKDIR, with the state volume at `.jr2`;
   * fixtures: a temp instance, whose `.jr2` receives what the fixture publishes). */
  dir: string;
  /** The environment to read the contract above from (deployed: `process.env`). */
  env: Record<string, string | undefined>;
  /** Where the one-line JSON announcement goes (deployed: stdout). */
  announce: (line: string) => void;
  /** The Kubernetes client behind the data plane's ports (ADR-0063), injectable for tests.
   * Deployed: the in-cluster client over the Pod's ServiceAccount. */
  kube?: KubeClient;
};

/** Boot the instance the env describes; resolves once serving (the caller owns signals/exit). */
export async function serverMain(opts: ServerMainOptions): Promise<RunningInstance> {
  const { env } = opts;
  const port = env.PORT !== undefined ? Number(env.PORT) : 4000;
  const signingKey =
    env.JR2_SIGNING_KEY !== undefined ? Buffer.from(env.JR2_SIGNING_KEY, "base64") : await loadSigningKey(opts.dir);

  // Deployed (JR2_NAMESPACE set): Custodians dial the orchestrator at its own Service DNS — stable
  // by nature, which is what lets live Sandboxes outlive orchestrator restarts (ADR-0013). `jr2 up`
  // writes that address into the Custodian's bootstrap; nothing here passes it on.
  const namespace = env.JR2_NAMESPACE;

  // From the instance Secret when deployed; per-boot for a host-booted fixture.
  const instanceToken = env.JR2_INSTANCE_TOKEN ?? mintInstanceToken();
  const publishToken = env.JR2_PUBLISH_TOKEN ?? mintInstanceToken();
  // The named Callers' digests (ADR-0078), from the mount `jr2 up` writes. A host-booted process
  // has none unless the env names a file.
  const digestsPath =
    env.JR2_CALLER_DIGESTS ?? (namespace !== undefined ? join(CALLER_DIGESTS_MOUNT, CALLER_DIGESTS_KEY) : undefined);
  const digests = digestsPath !== undefined ? watchCallerDigests(digestsPath) : undefined;
  // The `token` Hooks' digests (ADR-0078): the same form, another mount.
  const hookDigestsPath =
    env.JR2_HOOK_DIGESTS ?? (namespace !== undefined ? join(HOOK_DIGESTS_MOUNT, HOOK_DIGESTS_KEY) : undefined);
  const hookDigests = hookDigestsPath !== undefined ? watchCallerDigests(hookDigestsPath) : undefined;
  const instanceEffector =
    env.JR2_INSTANCE_EFFECTOR ??
    (namespace !== undefined ? `${INSTANCE_EFFECTOR}.${namespace}.svc:${EFFECTOR_PORT}` : undefined);

  // The current Assembly (ADR-0069), and its config and Workflows read from its ROOT, never from
  // the folder directly. A published Assembly that does not load (a Kit bump that broke an import,
  // say) is no current Assembly: the process serves and says why (ADR-0048).
  let resolved: ResolvedAssembly = await resolveAssembly(opts.dir);
  // The config that applies is ALWAYS the current Assembly's (ADR-0069): the ports read it through
  // this binding, and a publish replaces it. `bound` is whether a current Assembly binds one at all:
  // an Assembly with no `jr2.config.ts` binds `undefined`, which is the defaults; no current
  // Assembly binds nothing. In that window no run runs: the boot defers its restore to the first
  // publish, which binds a config before it restores (instance.ts), and no Workflow is registered
  // to start. The read routes (`GET /repos`, `GET /assembly`, `/healthz`, the feeds) read no
  // config, so they answer in the window.
  let config: JR2Config | undefined;
  let bound = false;
  // The current Assembly's hash, beside its config: a held run's provision names it (ADR-0069).
  let currentHash: string | undefined;
  let carried = partsOf([]);
  if (resolved.current) {
    const current = resolved.current;
    try {
      config = await loadConfig(current.root);
      carried = partsOf((await loadWorkflows(current.root)).map((w) => w.machine));
      bound = true;
      currentHash = current.hash;
    } catch (err) {
      config = undefined;
      resolved = {
        current: null,
        error: `the current Assembly ${current.hash} does not load: ${err instanceof Error ? err.message : err}`,
      };
    }
  }

  // The data plane is ALWAYS wired when deployed (ADR-0069): a publish can bring the first
  // `workspace()`, and wiring a client is free. `jr2 up` still decides from its host-side walk
  // whether to DEPLOY the operator; a provision on a cluster with none fails naming `jr2 up`
  // (sandbox-kube.ts). A host-booted process has no cluster: its `workspace()` runs fault pointedly.
  const dataPlane = namespace !== undefined;
  let sandbox: KubeWorkspacesPort | undefined;
  let commandPods: CommandPods | undefined;
  let fence: FenceWiring | undefined;
  // The Instance Harness's public key (ADR-0058), when `jr2 up` runs it in an Instance Custodian:
  // then its wire is the mutual TLS too. Absent: the old path, the bearer.
  const instanceHarnessKey = env.JR2_INSTANCE_HARNESS_KEY;
  let repos: RepoResources | undefined;
  let fetches: RepoFetches | undefined;
  let watch: LazyWatch | undefined;
  if (namespace !== undefined) {
    /** The config that applies now, or a pointed refusal while no current Assembly binds one.
     * Only a provision (`settings`) and a Repo pass (`credentials`, through `bind`/`ensure`) read
     * it; `repos.list()`, which `GET /repos` reads, does not. No run reaches it in the window: the
     * restore is deferred and nothing is registered to start. The guard exists so that a future
     * caller cannot provision with an empty fence and no placement, a config nobody wrote. */
    const applied = (): JR2Config | undefined => {
      if (!bound) throw new Error(NO_CONFIG);
      return config;
    };
    const credentials = () => applied()?.git?.credentials ?? [];
    // ONE client for the process (ADR-0063): one write cap over every port that writes, and the
    // token read fresh on every request. Nothing is dialed until a port first asks.
    const client = opts.kube ?? kubeClient({ env });
    // The Instance's Custodian (ADR-0084), when `jr2 up` installed one: the VLAN range it claimed for
    // the Instance, the two ranges, and the trust texts in `jr2-fence`, read per provision.
    fence = fenceWiring(env, namespace, signingKey, client);
    // The Repo resources (ADR-0051): created by this process, cloned by the operator's cache agent
    // on every node that needs them. The port resolves `git.credentials` into each resource's
    // `secretRef` and only names the Secret: `jr2 up` wrote each token's clone Secret and listed
    // them in `git-clone.json`, read here per call so a converge reaches the next attach (ADR-0068).
    // This port is also what unlabels the Repos an earlier deploy bound, so it hangs off DEPLOYED.
    repos = kubeRepos({
      namespace,
      credentials,
      cloneSecrets: async () => new Set((await readGitCloneManifest(join(HELD_MOUNT, GIT_CLONE_MANIFEST_KEY))).secrets),
      client,
    });
    // The Sandbox watch of the old design, for the old fetch ask alone (ADR-0053 as it was): it
    // starts on the first ask. The Sandbox port watches the Workspace objects (below).
    watch = lazyWatch(() => watchSandboxes(client, { namespace }));
    // The ask a pod makes when something inside it fetches (ADR-0053): it marks the Sandbox's pod
    // template and waits on the same watch the provision waits on.
    fetches = kubeRepoFetches({ namespace, client, watch });
    // The Sandbox port (ADR-0001): one Workspace object for each Sandbox, and its status alone is
    // read. The operator composes the pair from the object and the converged ConfigMap of the
    // Assembly, so this process names no image, no Secret and no Size. Its watch is its own, on the
    // Workspace kind, and starts on the first use.
    sandbox = kubeWorkspaces({
      namespace,
      client,
      signingKey,
      // The fence (ADR-0051): a per-run url must match an entry, read off the config that applies.
      credentials,
      // A run that names no Assembly asks under the current one (ADR-0069).
      currentAssembly: () => currentHash,
      // The Instance Harness's key, when `jr2 up` runs it in an Instance Custodian (ADR-0058).
      ...(instanceHarnessKey !== undefined ? { instanceHarnessKey } : {}),
    });
    if (carried.composesSandbox) sandbox.start();
    // The Command pods (ADR-0068): one Command object for each start of a credentialed command,
    // deleted when its outcome is read; the operator makes and deletes the pod.
    commandPods = kubeCommands({ namespace, client });
    // The process's route to the Instance Harness behind the old Fence (ADR-0084): through the
    // Custodian pod on its node. A Sandbox's Harness is in its own Custodian, at the address that
    // the status of its Workspace object gives, and needs no route.
    if (fence) {
      const { ranges, range } = fence;
      const harnessNode = governedPodNode({ kube: client, namespace, service: INSTANCE_HARNESS_PODS_SERVICE });
      installFenceRoute({
        custodian: fence.custodian,
        slotOf: (host) => slotOfAddress(ranges, range, host),
        nodeOf: (slot) => (slot === INSTANCE_HARNESS_SLOT ? harnessNode() : Promise.resolve(undefined)),
      });
    }
  }

  // The Repo passes run one after another on one chain, so the newest pass always finishes last:
  // a slow boot pass can never reconcile after a publish has bound other Repos.
  // A pass binds the Repos of every HELD Assembly's Machines, not the current one's alone
  // (ADR-0051, ADR-0069): a run under a held Assembly mounts the Repos its own Machine binds, so
  // they stay bound, and the boot restates their spec, while a live run holds that Assembly.
  // Read when the pass runs, so it sees the holds of that moment.
  let held: (() => Promise<AnyStateMachine[]>) | undefined;
  let passes: Promise<void> = Promise.resolve();
  const repoPass = (port: RepoResources): void => {
    passes = passes.then(async () => {
      let repos = carried.repos;
      try {
        if (held) repos = partsOf(await held()).repos;
      } catch (err) {
        opts.announce(JSON.stringify({ repos: [], error: (err as Error).message }));
        return;
      }
      await ensureBound(port, repos, opts.announce);
    });
  };

  const inst = await startInstance({
    dir: opts.dir,
    assembly: resolved,
    port,
    hostname: env.HOST ?? "0.0.0.0",
    ...(env.JR2_STATE_VOLUME ? { stateVolume: env.JR2_STATE_VOLUME } : {}),
    instanceToken,
    publishToken,
    ...(digests ? { callerDigests: digests.current } : {}),
    ...(hookDigests ? { hookDigests: hookDigests.current } : {}),
    signingKey,
    sandbox,
    dataPlane,
    // The door reads the same image map a provision reads (ADR-0069): a `file:` context whose
    // digest it lacks is refused at the publish rather than at the first provision.
    ...(dataPlane
      ? {
          imageMap: () => readImageRefs(join(IMAGES_MOUNT, IMAGES_KEY)),
          // The ConfigMaps as the mounts hold them, and the digests Secrets as this process LOADED
          // them (ADR-0078): a token works when the authenticator holds its digest, not when the
          // file has it.
          mounts: async () => ({
            ...(await readMountDigests()),
            ...loadedDigests({ [CALLER_DIGESTS_SECRET]: digests, [HOOK_DIGESTS_SECRET]: hookDigests }),
          }),
        }
      : {}),
    // A publish landed (ADR-0069): its config is the one that applies from now on, and its
    // Machines may bind other Repos, so the Repo pass runs again. Synchronous: the walk is over
    // the Machines the door already imported.
    onPublish: ({ current: published, config: next, workflows }) => {
      config = next;
      bound = true;
      currentHash = published.hash;
      carried = partsOf(workflows.map((w) => w.machine));
      if (carried.composesSandbox) sandbox?.start();
      if (repos) repoPass(repos);
    },
    // The Assemblies the hourly sweep let go (ADR-0069): a run that finished released its hold.
    onCollect: (collected) => opts.announce(JSON.stringify({ collected })),
    // The restore a boot with no current Assembly deferred, run by the first publish that lands
    // (ADR-0069): the runs it did not resume ride one line, as the boot's do (ADR-0030).
    onRestore: ({ assembly, lost, drifted, failed }) => {
      if (!lost.length && !drifted.length && !failed.length) return;
      opts.announce(
        JSON.stringify({
          assembly,
          ...(lost.length ? { lost } : {}),
          ...(drifted.length ? { drifted } : {}),
          ...(failed.length ? { failed } : {}),
        }),
      );
    },
    // Read per request, never snapshotted: the Repos as the cluster reports them right now. An
    // instance without a data plane reports none — `GET /repos` answers `{ dataPlane: false,
    // repos: [] }` (http.ts), and what its dropped Machines left behind is `jr2 gc`'s to name.
    ...(dataPlane && repos ? { repos: () => repos.list() } : {}),
    // The pod's route out (ADR-0053), same shape: read per request, off the port.
    ...(fetches
      ? {
          fetchRepo: (name: string, identity: string, lfs?: LfsAsk) =>
            lfs ? fetches.fetchLfs(name, identity, lfs) : fetches.fetch(name, identity),
        }
      : {}),
    // Where a Menu-only Turn runs (ADR-0031, ADR-0084): the Instance Harness's address, slot 0 of
    // the Instance's VLAN range, which the process's route dials through the Custodian pod on its
    // node. `jr2 up` converges the StatefulSet whenever any definition declares `workspace: "none"`,
    // and gives the Instance a range whenever it has a Harness pod, so deployed, the address exists
    // exactly when it is needed.
    instanceHarness: fence
      ? `http://${fenceSlotAddress(fence.ranges, fence.range, INSTANCE_HARNESS_SLOT)}:${INSTANCE_HARNESS_PORT}`
      : undefined,
    // What a foreign dispatch names this Orchestrator by at the callee's door (ADR-0071): its
    // namespace, which is stable and not secret — never a run's Instance ID.
    ...(namespace ? { orchestratorName: namespace } : {}),
    // Where an http Effect runs (ADR-0068): the Instance Effector's headless Service. `jr2 up`
    // converges it whenever a registered Machine carries an http Effect.
    ...(instanceEffector !== undefined ? { instanceEffector } : {}),
    // The Effector of a Sandbox's Custodian (ADR-0068): at the Custodian's address, port 8444, on
    // the mutual TLS with the Effector's key, both from the status of the Workspace object. A
    // credentialed command writes a Command object.
    ...(sandbox ? { sandboxCustodians: sandbox } : {}),
    ...(commandPods ? { commandPods } : {}),
    // The public key of each placement's Harness (ADR-0058): from the status of its Workspace object,
    // and for `instance` from `JR2_INSTANCE_HARNESS_KEY`. Every call of the Harness's wire to a
    // Sandbox goes on the mutual TLS with it, and the listener for Harnesses serves.
    ...(sandbox
      ? {
          harnessKeys: sandbox.harnessKeys,
          instanceHarnessPinned: instanceHarnessKey !== undefined,
          // Port 9443 in a pod (ADR-0058); `JR2_HARNESS_LISTENER_PORT` moves it, and a process that
          // is not in a pod (a test's fixture) takes a port that the kernel gives.
          harnessListenerPort:
            env.JR2_HARNESS_LISTENER_PORT !== undefined
              ? Number(env.JR2_HARNESS_LISTENER_PORT)
              : env.KUBERNETES_SERVICE_HOST !== undefined
                ? HARNESS_LISTENER_PORT
                : 0,
        }
      : {}),
  });
  held = inst.heldMachines;
  for (const watched of [digests, hookDigests]) {
    if (!watched) continue;
    const close = inst.close;
    inst.close = async () => {
      watched.stop();
      await close();
    };
  }
  // The watches end with the instance: their streams are the one thing here that never settles alone.
  if (watch || sandbox) {
    const close = inst.close;
    inst.close = async () => {
      watch?.stop();
      sandbox?.stop();
      commandPods?.stop();
      await close();
    };
  }
  // Resumed runs are routine and stay quiet; runs this boot did NOT resume are not, so they ride
  // the announce line (ADR-0030) — the one thing every boot prints, whatever is reading it. Without
  // this, `drifted` is only reachable by asking after a run id nobody knows to ask about.
  const { lost, drifted, failed } = inst.restored;
  const chartCounts = inst.charts;
  opts.announce(
    JSON.stringify({
      url: inst.url,
      workflows: inst.workflows,
      // Which Assembly this process serves (ADR-0069), and the Kit version it accepts at the door.
      assembly: inst.assembly?.hash ?? null,
      kitVersion: KIT_VERSION,
      ...(inst.assemblyError !== undefined ? { assemblyError: inst.assemblyError } : {}),
      ...(lost.length ? { lost } : {}),
      ...(drifted.length ? { drifted } : {}),
      ...(failed.length ? { failed } : {}),
      // The live runs a boot with no current Assembly left untouched; the first publish restores them.
      ...(inst.waiting.length ? { waiting: inst.waiting } : {}),
      ...(inst.collected.length ? { collected: inst.collected } : {}),
      // The named Charts (ADR-0070), when any exists: how many Chart files and runtime Charts, and
      // the ones that cannot run now, with why.
      ...(chartCounts.files || chartCounts.runtime ? { charts: chartCounts } : {}),
    }),
  );
  // After serving, never awaited: the bound Repos' resources (ADR-0051). Serving does not wait on
  // the cluster — a run whose Repo the boot could not record still finds its provision ensuring
  // it again — and a refusal is one announced line per Repo, in ADR-0048's shape. A deployed
  // instance that binds nothing still runs this: the walk names no Repo, so the reconcile is the
  // whole of it, and every resource an earlier deploy bound becomes evictable. A boot with no
  // current Assembly does not: an empty walk there means "unknown", not "binds nothing", and
  // unlabeling every Repo would let `jr2 gc` evict them until the publish.
  if (repos && inst.assembly) repoPass(repos);
  return inst;
}

/** The old Fence of a deployed Orchestrator (ADR-0084), which the Instance Harness is still behind:
 * the Instance's VLAN range, its two ranges, and its Custodian. */
export type FenceWiring = { range: number; ranges: FenceRanges; custodian: CustodianClient };

/**
 * The Fence of a deployed Orchestrator (ADR-0084), from the env that `jr2 up` sets when it installs
 * the Instance's Custodian: `JR2_FENCE_RANGE` (the claimed VLAN range), and `JR2_FENCE_SEGMENT` and
 * `JR2_FENCE_PLACEHOLDERS` when the Instance's `fence` moves them. Undefined with no range: the
 * Instance has no Custodian. Only the route to the Instance Harness reads it: a Sandbox is behind
 * the Fence of its own pair, which the operator composes (ADR-0001).
 */
export function fenceWiring(
  env: Record<string, string | undefined>,
  namespace: string,
  signingKey: Buffer,
  kube: KubeClient,
): FenceWiring | undefined {
  if (env.JR2_FENCE_RANGE === undefined) return undefined;
  const range = Number(env.JR2_FENCE_RANGE);
  // A range that gives no VLAN is a defect of the deploy: refused at boot, by name.
  slotVlan(range, 0);
  return {
    range,
    ranges: fenceRangesOf({
      ...(env.JR2_FENCE_SEGMENT ? { segment: env.JR2_FENCE_SEGMENT } : {}),
      ...(env.JR2_FENCE_PLACEHOLDERS ? { placeholders: env.JR2_FENCE_PLACEHOLDERS } : {}),
    }),
    custodian: custodianClient({ kube, namespace, dialToken: custodianDialToken(signingKey) }),
  };
}

/** What a port that reads the config says while no current Assembly binds one (ADR-0069). */
export const NO_CONFIG =
  "no current Assembly: no config applies, so this Orchestrator provisions nothing — `jr2 up` publishes one";

/** The one Sandbox watch, started on first use or by {@link LazyWatch.start}. */
type LazyWatch = SandboxWatch & { start(): void };

/**
 * A watch that starts on its first use (ADR-0063, ADR-0069). The data plane is wired on every
 * deployed boot, but a cluster with no agent-sandbox serves no Sandbox kind: a watch started there
 * would only log its retries. Every method but `stop` starts it.
 */
function lazyWatch(begin: () => SandboxWatch): LazyWatch {
  let inner: SandboxWatch | undefined;
  const live = () => (inner ??= begin());
  return {
    start: () => void live(),
    synced: () => live().synced(),
    get: (name) => live().get(name),
    subscribe: (name, listener) => live().subscribe(name, listener),
    view: (cr) => live().view(cr),
    repo: (key) => live().repo(key),
    stop: () => inner?.stop(),
  };
}

/**
 * The boot's half of ADR-0051's "the Orchestrator creates Repo resources": one per identity the
 * Machines of the held Assemblies bind (ADR-0069), so statically known repositories are KNOWN before a run asks (the
 * cache agent probes each; a node clones on first demand) — then
 * the bound label reconciled, so a slot unbound since the last deploy is a Repo `jr2 gc` may
 * evict. The boot is the ONE writer of a bound resource's spec: a redeploy that moved a url or a
 * credential restates it here, and no provision does. Sequential, and each failure its own
 * line: a wrong url on one Machine must not hide the others.
 */
async function ensureBound(
  repos: RepoResources,
  bound: CarriedRepo[],
  announce: (line: string) => void,
): Promise<void> {
  for (const repo of bound) {
    try {
      await repos.bind({ url: repo.url, identity: repo.identity, key: repo.key });
      announce(JSON.stringify({ repo: repo.key, url: repo.url, bound: true }));
    } catch (err) {
      announce(JSON.stringify({ repo: repo.key, url: repo.url, error: (err as Error).message }));
    }
  }
  try {
    await repos.reconcileBound(bound.map((r) => r.key));
  } catch (err) {
    announce(JSON.stringify({ repos: bound.map((r) => r.key), error: (err as Error).message }));
  }
}
