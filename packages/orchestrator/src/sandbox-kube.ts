// The canonical SandboxPort (ADR-0012 / GAP(3)): writes agent-sandbox's Sandbox CR (ADR-0001), with
// the whole pod composed here in its template, through the Orchestrator's own Kubernetes client
// (kube-client.ts, ADR-0063) — plain REST on built-in `fetch`, no dependency — and reads the CR, its
// pod and the Repos back through the one watch (sandbox-watch.ts), which judges each Sandbox. Every
// wait that polled is now a watch event: the placing's node (ADR-0064), the provision's Ready,
// Continuity and the Harness's restarts (ADR-0021). agent-sandbox makes the pod and ends the CR at
// its shutdown time; the scheduler's word or a quota's refusal, `Lost` with the pod's reason, and
// each container's restarts and last end come off the CR and the pod. The client and the watch are
// injectable, so the mapping is unit-testable against a fake API server; the kind e2e tier
// exercises the real thing.
//
// Reachability: the orchestrator always runs in-cluster (ADR-0019). It dials the slot's address
// that the CR names, through the Custodian pod on the pod's node (ADR-0084) — stable across
// orchestrator restarts by nature, which is what ADR-0012's "same endpoint" re-attach promise rides
// on.
//
// Every operation is idempotent (SandboxPort contract): apply is create-or-update, the attach is
// the Harness's own `POST /attach`, which guards every clone and worktree (ADR-0063), delete
// ignores absent.
//
// WHICH REPOS a Sandbox attaches arrive resolved from the `workspace()`'s Repo Slots (ADR-0051):
// the pod mounts each by its cache key, the node's cache read-only at `/repos/<key>`, and its Repo
// readiness gate holds Ready on it, and the Harness's attach clones off that mount. The one judgement
// made here is the FENCE: a per-run url must match a `git.credentials` entry, or it is refused
// before anything is applied.
//
// WHICH IMAGE a Sandbox runs is not an option here (ADR-0037/0038/0049). The request carries what
// the `workspace()` wrapper statically declared — a `file:` docker context or a registry ref — and
// the resolved key→ref map arrives as a mounted ConfigMap read on EVERY provision, so a `jr2 up`
// that rebuilds an image reaches future Sandboxes without rolling this process.
//
// The pod's primary container is the Sandbox Image BYTE-FOR-BYTE (ADR-0037): no appended layers,
// no rewritten Dockerfile, no jr2 knowledge inside it. jr2's runtime arrives at POD time instead —
// an `image` volume of the kit's Harness image, its `/opt/jr2` mounted read-only at `/opt/jr2` —
// and the container's COMMAND is overridden to start the Harness from that volume. The kubelet
// mounts the image's own layers, so every Sandbox on a node reads one set of runtime pages. The
// image's own `USER` and `HOME` are respected (the human who execs in lands in the environment its
// author built); only its `ENTRYPOINT`/`CMD` do not run, because a container has one command and the
// Harness must own it — its death must be the container's death, which is what the pod's
// Ready probe and restart semantics at `:8080` mean. A process the image WANTS running is not
// lost: it has its own seat, the User Container (ADR-0005), composed here when the wrapper's static
// `user` option names an image (ADR-0049).
//
// So this module composes the whole pod — one volume from the kit, one init step, and up to three
// containers:
//
//   volume        runtime     the kit's Harness image, as an `image` volume → /opt/jr2
//   volume        harness     an emptyDir → /run/jr2/harness, the Harness container's alone, with a
//                             folder that the Harness makes for each of: its conversations
//                             (ADR-0031: a Harness restart inside the pod keeps them), the socket of
//                             a person's shell (`jr2 workspace shell`, ADR-0076), and the whole
//                             output of a long `bash` call, which the domain reads (ADR-0076)
//   initContainer preflight   the USER'S image + that volume → ADR-0037's probe, the thing that
//                             proves a registry ref, whose first appearance is this provision
//   container     harness     the Sandbox Image, command overridden, /work + /opt/jr2 mounted
//   container     user        optional, the image's own entrypoint, the checkouts (/work, plus
//                             /repos and /opt/jr2 read-only) and NOTHING else
//
// and SIZES it (ADR-0060): the Workspace's Size, resolved down its chain, is the pod-level ceiling;
// the User Container takes its split if the Machine states one, and the Harness container the rest
// as its own limit. Every request equals its limit, so the pod is Guaranteed and the CPU limit is
// enforced.
//
// The pod holds no credential (ADR-0013, ADR-0059, ADR-0084): the Custodian of the Instance holds
// them, outside every Harness pod, and the pod is on the Fence, with no address on the cluster's
// network. The Harness container gets the Custodian's URL and a Stand-in for each credential. What
// the Custodian holds for a Sandbox is `jr2 up`'s placement for THIS Workspace — the Held secrets its
// `workspace()` lists and its Agents' providers claim (ADR-0059) — read per provision from the
// `jr2-held` mount. The provision is:
//
//   slot      the slot allocator gives the Sandbox a slot of the Instance's VLAN range (fence-slots.ts)
//   CR        `fenceComposition` (sandbox-fence.ts) gives it the slot's attachment and nameserver, and
//             the Harness container its env and mounts; the Sandbox Effector gets exec probes
//   objects   the slot Secret, the Stand-in Secret and the trust ConfigMap, with a new CA for the
//             Sandbox whose key goes with the call, written once for the Sandbox's life
//   live      each ready Custodian pod makes the slot's rules live (custodian-client.ts)
//   Ready     the pod's Ready, for the pod whose UID jr2 recorded, on the Fence (sandbox-watch.ts)
//   attach    `http://<slot address>:8080`, through the Custodian pod on the pod's node (`fenceRouted`)
//
// The Sandbox Effector is reached the same way, at `<slot address>:8082`, the address its requests
// are signed for (ADR-0068). An Orchestrator with no Custodian (`fence`) refuses each provision.

import { join } from "node:path";
import {
  matchCredential,
  type GitCredential,
  type HarnessEnvFromSource,
  type HarnessEnvVar,
  type SandboxPlacement,
} from "./config.ts";
import { heldStandInKey } from "./custodian.ts";
import { dialFetch, neverDelivered, routabilityLine, transportCode, transportDetail } from "./dial.ts";
import { fenceRouted, fenceSlotAddress, LIVE_WAIT_MS, type CustodianClient } from "./custodian-client.ts";
import { httpHostOf, type FenceRanges } from "./egress.ts";
import { slotAllocator, slotOfAttachment, type SlotAllocator } from "./fence-slots.ts";
import {
  fenceComposition,
  fencePodNetwork,
  harnessHealthcheck,
  sandboxFenceObjects,
  withPushTokens,
  type PushToken,
} from "./sandbox-fence.ts";
import { readHeldManifest, workspaceHeldPod, type HeldManifest } from "./held-secrets.ts";
import { markHarnessEnv } from "./harness-env.ts";
import { harnessTransport, type HarnessPinned } from "./harness-transport.ts";
import { isKeyRefusal } from "./pinned-tls.ts";
import {
  effectorManifestKey,
  readSandboxEffectorManifest,
  SANDBOX_EFFECTOR_GIT_DIR,
  sandboxEffectorKeySecret,
  type SandboxEffectorManifest,
} from "./sandbox-effector.ts";
import { GIT_PUSH_MANIFEST_KEY, placedPushRefusal, readGitPushManifest } from "./git-push.ts";
import { readImageRefs, resolveSandboxImage, resolveUserImage, type HeldImageScope, type ImageRefs } from "./images.ts";
import {
  CONVERSATIONS_DIR_ENV,
  HARNESS_DIR,
  HARNESS_VOLUME,
  SANDBOX_CONVERSATIONS_DIR,
  PROJECT_CONTEXT_ENV,
  USER_CONTEXT_DIR,
  USER_CONTEXT_ENV,
  USER_CONTEXT_VOLUME,
  HELD_MOUNT,
  ANNOTATION_FENCE_OBJECTS,
  heldManifestKey,
  IMAGES_KEY,
  IMAGES_MOUNT,
  PRIORITY_CLASS_SANDBOX,
  REPOS_MOUNT,
  sandboxStandInSecret,
  sandboxTrustConfigMap,
  ANNOTATION_HOLD,
  ANNOTATION_WORKSPACE_PATH,
  baseAnnotation,
  HOLD_HELD,
  HOLD_RELEASED,
  LABEL_SANDBOX_NAME,
  LABEL_SANDBOX_RUN,
  LABEL_SANDBOX_WORKFLOW,
  REPO_CACHE_HOSTPATH,
  REPO_GATE_CONDITION,
  SANDBOX_POD_MANAGER,
  LABEL_SANDBOX_WORKSPACE,
  workspaceLabel,
} from "./names.ts";
import {
  CONFIGMAPS,
  SANDBOX_API_VERSION,
  SANDBOXES,
  SECRETS,
  isAlreadyExists,
  isNotFound,
  kubeClient,
  type KubeClient,
  type KubeObject,
} from "./kube-client.ts";
import { repoIdentity } from "./repo-identity.ts";
import type { RepoResources } from "./repos.ts";
import { resolveSize, splitSize, type ResourceRequirements, type Size, type SizeSplit } from "./size.ts";
import {
  attachmentOf,
  REASON_QUOTA_EXCEEDED,
  watchSandboxes,
  type AgentSandbox,
  type Condition,
  type ContainerFacts,
  type ContainerWaiting,
  type SandboxObject,
  type SandboxWatch,
  type Termination,
} from "./sandbox-watch.ts";
import { effectorKey, harnessToken, harnessTokenDigest } from "./tokens.ts";
import {
  DOCKER_DATA_MOUNT,
  DOCKER_DATA_VOLUME,
  DOCKER_HOST,
  DOCKERD_CONTAINER,
  DOCKERD_UID,
  DOCKERD_UIDS_TEXT,
  isDockerdUid,
} from "./docker.ts";
import type { AttachError, AttachRequest, AttachResponse } from "./wire.ts";
import type { Continuity, MemoryKill, PlacingWait, ProvisionedRepo, SandboxLoss, SandboxPort } from "./workspace.ts";

/** Where jr2's runtime lands in every container that gets it (ADR-0037). `/opt/jr2` and not `/app`
 * because a stranger's base may already use `/app`, and one layout must serve both the stock
 * Harness image and an arbitrary Sandbox Image. It is a PUBLISHED surface: `bin/` beside `lib/`
 * (node's rpath is `$ORIGIN/../lib`), `src/main.ts`, `node_modules/`. */
export const RUNTIME_MOUNT = "/opt/jr2";

/** How every seat that holds the runtime mounts it (ADR-0037). The volume is the WHOLE harness
 * image, so `subPath` narrows it to that image's own `/opt/jr2` — the published surface, laid out
 * exactly as the Harness image runs it, so node's `$ORIGIN/../lib` holds with nothing rearranged.
 * Read-only in every seat: an image volume is read-only anyway, and the Agent has code execution
 * in the Harness container, so the CR says so rather than leaving it to the volume type. The
 * layers stay owned by root and the Sandbox Image may run any uid, so the image's MODE is the
 * guarantee that any uid reads it — the harness Dockerfile's build-time check holds it there. */
const RUNTIME_VOLUME = "runtime";
const RUNTIME_VOLUME_MOUNT = { name: RUNTIME_VOLUME, mountPath: RUNTIME_MOUNT, subPath: "opt/jr2", readOnly: true };

/** The primary container's command (ADR-0037). Absolute, so it never depends on the image's
 * `WORKDIR`, and identical to the stock Harness image's own `CMD` — one runtime, two placements.
 * `tini` is PID 1 (ADR-0061): the Agent's processes are the Harness's children, and a tree the
 * memory guard kills must leave no zombies behind. The Harness holds the Stand-ins in its memory,
 * and below Landlock ABI 6 a confined child can still signal it (ADR-0076): `effector nocore`
 * starts it with no core file, so a dumping signal writes nothing a child reads, and
 * `--disable-sigusr1` keeps SIGUSR1 from opening Node's inspector, which would run a child's code
 * in the Harness. `--harness-env` gives the Harness process only the names jr2 composed, less each
 * name that loads code from a path, and the domain the whole start env (`harness-env.ts`). */
const HARNESS_COMMAND = [
  `${RUNTIME_MOUNT}/bin/tini`,
  "--",
  `${RUNTIME_MOUNT}/bin/effector`,
  "nocore",
  "--harness-env",
  "--",
  `${RUNTIME_MOUNT}/bin/node`,
  "--disable-sigusr1",
  `${RUNTIME_MOUNT}/src/main.ts`,
];

/** Where the Harness attaches (ADR-0004): the `work` volume's mount in every seat that holds the
 * checkouts. Fixed, because the Harness's attach writes exactly here (ADR-0063). */
const WORK_ROOT = "/work";

/** ADR-0005's default work group. Convention, not config: the pod's `fsGroup` is granted to every
 * container as a supplemental group, so the Harness writes `/work` whatever the number and no
 * image's `/etc/group` needs to know it. The one override is the spec's `workGroup`. */
const DEFAULT_WORK_GROUP = 2000;

/**
 * The isolation baseline for a jr2-owned seat (ADR-0001/0005): the Harness container, the init
 * step, and each container beside them that states nothing about itself. Deliberately not applied
 * to the `user` container: that seat's identity is "what jr2 does not own".
 */
const HARDENED = {
  runAsNonRoot: true,
  allowPrivilegeEscalation: false,
  capabilities: { drop: ["ALL"] },
  seccompProfile: { type: "RuntimeDefault" },
};

/** The Sandbox Effector's port in its pod (ADR-0068's default). */
export const SANDBOX_EFFECTOR_PORT = 8082;

/** The Harness's port in a Sandbox pod (ADR-0001). */
const HARNESS_PORT = 8080;

export { sandboxEffectorSecret } from "./sandbox-effector.ts";

/**
 * The Sandbox Effector's container (ADR-0067, ADR-0068), beside the Harness in the pod template: the
 * push Secrets go into it alone, by its name `effector`. The provision adds it for a `workspace()` whose body
 * holds an Effect placed there (`push`, a file-body `http`, a credentialed `command`) — which `jr2 up` read
 * off the Machines and declared in the pod's manifest. Its image is the Sandbox Image unless the
 * `workspace()` names `effector: { image }`; its command is jr2's binary on the runtime volume; it
 * runs as its image's own `USER`. Its mounts: `/work`, `/repos/<key>` and `/opt/jr2` read-only,
 * the secrets its Effects name and the credentials its pushes spend at `/run/jr2/secrets` (0400),
 * its per-pod key (derived from the Sandbox's name, like the Sandbox token) and `effector.json` at
 * `/run/jr2/effector`, and an emptyDir scratch that is its `$HOME`. The push credentials are not
 * mounted by its own volumes: each entry Secret is projected into `/run/jr2/secrets/@git/<name>/`
 * (`projectGitCredentials`, ADR-0051). No `harness.env`, and no env
 * beyond where its mounts are and the downward API's name, address and node — the node is what
 * its Landlock refusal names. It says why it ended in its termination message, which the Pod watch
 * reads (`status.containers.effector`).
 */
export function sandboxEffectorContainer(opts: {
  image: string;
  keys: readonly string[];
  securityContext: Record<string, unknown>;
  secretVolume: string;
  keyVolume: string;
  scratchVolume: string;
  /** The volume of its trust (`sandboxEffectorVolumes`): the Sandbox's `bundle.crt` (ADR-0068). */
  caVolume: string;
}) {
  const env = (name: string, value: string) => ({ name, value });
  return {
    name: "effector",
    image: opts.image,
    command: [`${RUNTIME_MOUNT}/bin/effector`],
    env: [
      env("JR2_EFFECTOR_PORT", String(SANDBOX_EFFECTOR_PORT)),
      env("JR2_EFFECTOR_WORK", WORK_ROOT),
      env("JR2_EFFECTOR_REPOS", REPOS_MOUNT),
      env("JR2_EFFECTOR_KEY", "/run/jr2/effector/key"),
      env("JR2_EFFECTOR_CONFIG", "/run/jr2/effector/effector.json"),
      env("JR2_EFFECTOR_SECRETS", "/run/jr2/secrets"),
      env("JR2_EFFECTOR_GIT", `/run/jr2/secrets/${SANDBOX_EFFECTOR_GIT_DIR}`),
      env("JR2_EFFECTOR_SCRATCH", "/run/jr2/scratch"),
      env("HOME", "/run/jr2/scratch"),
      env("JR2_CA_FILE", `${EFFECTOR_CA_MOUNT}/ca.crt`),
      { name: "POD_NAME", valueFrom: { fieldRef: { fieldPath: "metadata.name" } } },
      { name: "POD_IP", valueFrom: { fieldRef: { fieldPath: "status.podIP" } } },
      { name: "NODE_NAME", valueFrom: { fieldRef: { fieldPath: "spec.nodeName" } } },
    ],
    ports: [{ name: "effector", containerPort: SANDBOX_EFFECTOR_PORT }],
    // Pod Ready waits on it, and the Sandbox's Ready on pod Ready (ADR-0063): no Effect request is
    // signed before the Effector process that verifies it started, which it would refuse, unsigned
    // (ADR-0068). It answers only once it holds its key and listens. The pod is on the Fence, where no
    // probe of the kubelet reaches it (ADR-0084), so the probes are `effector healthcheck` from inside
    // the container (ADR-0063): every second until it first answers, then every 10 s, as the Harness
    // is probed.
    startupProbe: {
      exec: { command: EFFECTOR_HEALTHCHECK },
      timeoutSeconds: 2,
      periodSeconds: 1,
      failureThreshold: 600,
    },
    readinessProbe: { exec: { command: EFFECTOR_HEALTHCHECK }, timeoutSeconds: 2, periodSeconds: 10 },
    terminationMessagePolicy: "FallbackToLogsOnError",
    volumeMounts: [
      { name: "work", mountPath: WORK_ROOT, readOnly: true },
      RUNTIME_VOLUME_MOUNT,
      ...opts.keys.map((key) => ({ name: repoVolumeName(key), mountPath: repoMountPath(key), readOnly: true })),
      { name: opts.secretVolume, mountPath: "/run/jr2/secrets", readOnly: true },
      { name: opts.keyVolume, mountPath: "/run/jr2/effector", readOnly: true },
      { name: opts.scratchVolume, mountPath: "/run/jr2/scratch" },
      { name: opts.caVolume, mountPath: EFFECTOR_CA_MOUNT, readOnly: true },
    ],
    securityContext: opts.securityContext,
  };
}

const EFFECTOR_CA_MOUNT = "/etc/jr2/effector-ca";

/** The Sandbox Effector's exec probe: the Effector binary's own GET of its `/healthz`,
 * bounded at 1 s (`effector healthcheck`, ADR-0063). */
const EFFECTOR_HEALTHCHECK = [
  `${RUNTIME_MOUNT}/bin/effector`,
  "healthcheck",
  `http://127.0.0.1:${SANDBOX_EFFECTOR_PORT}/healthz`,
];

/**
 * The Sandbox Effector's volumes, by the names its container mounts. `/run/jr2/secrets` also holds the Stand-in of each secret the Custodian holds for it, from the
 * Sandbox's `<sandbox>-standins` (ADR-0068); and its trust is the Sandbox's `bundle.crt` (the
 * Instance's upstream roots and the Sandbox's CA), because each host whose secret the Custodian
 * holds is an Intercepted host, whose TLS a leaf of that CA ends.
 */
export function sandboxEffectorVolumes(opts: { sandbox: string; manifest: SandboxEffectorManifest }) {
  const standIns = opts.manifest.standIns ?? [];
  const sources = [
    ...opts.manifest.sources,
    ...(standIns.length
      ? [
          {
            secret: {
              name: sandboxStandInSecret(opts.sandbox),
              items: standIns.map((s) => ({ key: heldStandInKey(s.binding), path: s.name })),
            },
          },
        ]
      : []),
  ];
  return [
    { name: "effector-secrets", projected: { defaultMode: 0o400, sources } },
    {
      name: "effector-own",
      projected: {
        defaultMode: 0o400,
        sources: [
          { secret: { name: sandboxEffectorKeySecret(opts.sandbox), items: [{ key: "key", path: "key" }] } },
          { secret: { name: opts.manifest.secret, items: [{ key: "effector.json", path: "effector.json" }] } },
        ],
      },
    },
    { name: "effector-scratch", emptyDir: {} },
    {
      name: "effector-ca",
      configMap: { name: sandboxTrustConfigMap(opts.sandbox), items: [{ key: "bundle.crt", path: "ca.crt" }] },
    },
  ];
}

/**
 * ADR-0037's fallback seat, for a BUILT image that declares no `USER` (the converge's `docker
 * inspect` is what saw that; images.ts holds the record). jr2 sets `runAsUser` nowhere else — an
 * image's own `USER` decides its seat's uid (ADR-0005) — so this applies only where the image
 * chose nothing and the alternative is root, which the hardened context refuses.
 *
 * The home is a POD volume, not a directory in the image: uid 1000 on a stranger's base has no
 * home at all, and the floor needs a writable one (`git config --global` writes `$HOME/.gitconfig`
 * on every attach; a real toolchain wants `~/.npm`, `~/.cargo`, `~/.cache`). An emptyDir lands
 * group-writable under the pod's fsGroup, so uid 1000 owns it in practice without jr2 chown-ing
 * anything. `/home/jr2` and not `/home/node`: the number is jr2's choice here, so the path is too.
 */
const FALLBACK_UID = 1000;
const FALLBACK_HOME = "/home/jr2";

/**
 * The CPU hints (ADR-0060), each the Harness container's own `limits.cpu` through the Downward API
 * (divisor 1, so a fractional limit rounds UP to whole cpus). For the tools that read neither the
 * cgroup's limit nor their affinity: `OMP_NUM_THREADS` also makes `nproc` answer N, and
 * `PYTHON_CPU_COUNT` and `GOMAXPROCS` speak for their runtimes. `os.cpus()` still reports the node —
 * a Machine that runs Playwright passes `--workers=$JR2_CPUS`.
 *
 * The Agent is told its CPU count and Size by the Briefing's standing part, never by the Frame
 * (ADR-0060, ADR-0062) — and that needs no wire: the Harness reads `JR2_CPUS` from this env and its
 * Size from its own cgroup, so the Orchestrator sends neither.
 */
const CPU_HINTS = ["JR2_CPUS", "OMP_NUM_THREADS", "PYTHON_CPU_COUNT", "GOMAXPROCS"] as const;
const cpuHintEnv = (): HarnessEnvVar[] =>
  CPU_HINTS.map((name) => ({ name, valueFrom: { resourceFieldRef: { resource: "limits.cpu", divisor: "1" } } }));

/**
 * How many times the Harness container may end before the provision stops waiting for it
 * (ADR-0063). The Pod watch reads its restarts and last end, so a
 * Harness that dies on start — a Sandbox Image that misses ADR-0037's floor in a way the preflight
 * did not catch, a runtime the image cannot run — fails the provision by NAME, with the kubelet's
 * reason and exit code, instead of burning the whole Ready budget. Two, not one: a single restart
 * on the way up (a memory kill during a heavy start, ADR-0061) is a pod that may still come up.
 */
const CRASH_LOOP_RESTARTS = 2;

/**
 * The kubelet's verdict on a container whose image resolves to root, or to a non-numeric user,
 * under `runAsNonRoot` (ADR-0005). A BUILT image is judged at converge from its recorded USER; a
 * brought registry ref is never inspected (ADR-0037), so this waiting reason is the only place
 * its USER is known. Reason AND message: the reason alone also covers a missing Secret or
 * ConfigMap key, a different fault with a different fix.
 */
const ROOT_IMAGE_REASON = "CreateContainerConfigError";
const ROOT_IMAGE_MESSAGE = /runAsNonRoot/i;

/** Waiting reasons that no retry mends: the kubelet will never start the container. A failing
 * pull is not here — it may recover (a registry blip, node credentials), so the pod budget
 * decides, and its expiry names it. */
const TERMINAL_WAITING = new Set(["InvalidImageName", "ErrImageNeverPull"]);

/** The kubelet's reason for a container the kernel killed at its memory limit (ADR-0061). */
const OOM_KILLED = "OOMKilled";

/** How long a lost conversation waits for the kubelet's word on a memory kill (ADR-0061). The
 * Harness can be serving again — and answering 404 — a moment before the kubelet's status for its
 * last run has reached the pod. */
const MEMORY_FAULT_GRACE_MS = 5_000;

/** Clock skew allowed between a node's kubelet stamping `finishedAt` and this process's `since`. */
const MEMORY_FAULT_SKEW_MS = 10_000;

/** How long an attach keeps re-sending a request that never reached the Harness (ADR-0042): the
 * attach is now the FIRST thing that dials a Sandbox's Service, and Ready is not routable. The
 * same measured window the admission uses (harness-client.ts). */
const ATTACH_WINDOW_MS = 90_000;

/**
 * ADR-0037's preflight, VERBATIM: git present · `$HOME` writable · glibc new enough for jr2's node
 * (with the relocated `libstdc++`) · the vendored ripgrep, reached through the mounted `/opt/jr2`.
 *
 * The three commands are the floor, one each: `git config --global` proves git is on the system
 * PATH AND that `$HOME` is writable for the image's user; `node -e ""` proves the glibc is no
 * older than the one jr2's node was built against (this is where musl dies); `rg` UNQUALIFIED
 * proves the vendored static binary resolves THROUGH PATH, which is what the Harness's own append
 * buys at runtime.
 *
 * ONE prover, and this is it (ADR-0037/0041). A converge cannot hold an image to this floor: the
 * floor is a HARNESS-SEAT obligation, a built context may equally be destined for the User
 * Container seat — which owes no floor at all (ADR-0005) — and which seat a directory serves is
 * workflow-internal and statically unrecoverable (ADR-0031). Here the seat is known, and here is
 * also the only moment a registry ref exists at all, since jr2 never builds or inspects one.
 */
const SANDBOX_PREFLIGHT = `git config --global safe.directory "*" && ${RUNTIME_MOUNT}/bin/node -e "" && rg --version`;

/**
 * The probe as a shell line. The PATH append is mechanism, not part of the claim, and it is not
 * optional: nothing bakes `/opt/jr2/bin` into the user's image any more, so a probe that skipped it
 * would report `rg: not found` for every image on earth. APPENDED, never prepended — a toolchain
 * the image pinned wins, which is as much the property being proved as `rg`'s presence (ADR-0037).
 * The seat gets no login shell at either end, so `$PATH` is whatever the image itself set.
 */
function preflightShell(): string {
  return `export PATH="$PATH:${RUNTIME_MOUNT}/bin"; ${SANDBOX_PREFLIGHT}`;
}

/**
 * The preflight as an init step IN THE USER'S IMAGE with `/opt/jr2` mounted. It fails the pod
 * before the Harness starts, instead of surfacing as a tool failure mid-turn on a pod nobody is
 * watching.
 *
 * It PROVES, it does not set up: the `.gitconfig` it writes lives in this container's own
 * ephemeral filesystem, so the attach script still runs the same line in the Harness container.
 *
 * `sh -c`, not `sh -ec`: the failure is handled below, because "node did not execute" is not
 * actionable and the message has to name the fix.
 */
const PREFLIGHT_SCRIPT = [
  `${preflightShell()} && exit 0`,
  `echo "jr2: this Sandbox Image does not meet the floor (ADR-0037): a glibc base no older than ` +
    `jr2's node (musl is out entirely), git on the system PATH, a writable HOME for the image's ` +
    `USER, and /opt/jr2 + /work + :8080 unclaimed. jr2 vendors the rest." >&2`,
  `exit 1`,
].join("\n");

/**
 * The preflight of a Sandbox with Docker access (ADR-0085, ADR-0037): the floor, and then `docker` on
 * the image's own PATH. jr2 vendors no Docker client, so the Sandbox Image brings it, and a Sandbox
 * whose Agents would find no `docker` fails here, with the fix, before any Turn.
 */
const DOCKER_PREFLIGHT_SCRIPT = [
  `${preflightShell()} || { echo "jr2: this Sandbox Image does not meet the floor (ADR-0037): a glibc base no ` +
    `older than jr2's node (musl is out entirely), git on the system PATH, a writable HOME for the image's ` +
    `USER, and /opt/jr2 + /work + :8080 unclaimed. jr2 vendors the rest." >&2; exit 1; }`,
  `command -v docker >/dev/null 2>&1 && exit 0`,
  `echo "jr2: this Workspace has Docker access, and its Sandbox Image has no docker on its PATH (ADR-0085): ` +
    `jr2 vendors no Docker client. Add one to the image, for example ` +
    `COPY --from=docker:29-cli /usr/local/bin/docker /usr/local/bin/docker" >&2`,
  `exit 1`,
].join("\n");

/**
 * The one init step (ADR-0037): `preflight`, the USER'S image with the runtime volume mounted,
 * running the probe. It is a plain init container of the pod template, which agent-sandbox makes
 * without understanding — agent-sandbox stays agent-agnostic (ADR-0001), so "how a
 * Sandbox proves its image" is composed here, not reconciled there. Nothing populates the volume
 * first: it is the kit's image, mounted (see `runtimeVolume`).
 *
 * It carries jr2's hardened context explicitly, and runs the probe in the SAME seat the Harness
 * will get — the image's own user, or ADR-0037's fallback — because a probe that proved a
 * different uid's `$HOME` proved nothing.
 */
function initContainersFor(seat: Seat, split: SizeSplit, docker: boolean) {
  return [
    {
      name: "preflight",
      image: seat.image,
      command: ["/bin/sh", "-c", docker ? DOCKER_PREFLIGHT_SCRIPT : PREFLIGHT_SCRIPT],
      ...(seat.env.length ? { env: seat.env } : {}),
      volumeMounts: [RUNTIME_VOLUME_MOUNT, ...seat.homeMount],
      // Small and fixed, inside the pod's budget (ADR-0060): it runs before the others start.
      resources: split.preflight,
      securityContext: seat.securityContext,
    },
  ];
}

/**
 * jr2's runtime (ADR-0037): the kit's Harness image as an `image` volume. This is what makes the
 * runtime's version ride the VOLUME rather than the image: a kit edit moves the harness image's
 * own tag and re-images future pods without touching a single Sandbox Image tag, which is the
 * only way a registry-ref image could ever follow a kit update. A live pod keeps the image it
 * started with — the same create-if-absent stance ADR-0038 takes for images. No `pullPolicy`:
 * the kubelet's default for a volume is its default for a container, so the ref is pulled
 * exactly as the cluster already pulls the Harness image, and the volume adds nothing to deliver.
 */
function runtimeVolume(harnessImage: string) {
  return { name: RUNTIME_VOLUME, image: { reference: harnessImage } };
}

/**
 * The primary container's seat: which image runs, as whom, and with what home. One value, built
 * once per provision and shared by the Harness container and the preflight, so the probe cannot
 * drift from the thing it proves.
 */
type Seat = {
  image: string;
  env: HarnessEnvVar[];
  homeVolume: Array<{ name: string; emptyDir: Record<string, never> }>;
  homeMount: Array<{ name: string; mountPath: string }>;
  securityContext: typeof HARDENED & { runAsUser?: number };
  /** The image user's context folder that the pod mounts read-only from the image (ADR-0062). */
  userContext?: string;
};

/**
 * The Fence's place of a Sandbox pod (`fenceComposition`, ADR-0084): the slot's attachment and
 * nameserver, the Harness container's env and mounts, and the pod's volumes. The Custodian is
 * outside the pod.
 */
export type PodComposition = {
  harnessEnv: HarnessEnvVar[];
  harnessMounts: Array<{ name: string; mountPath: string; readOnly?: boolean }>;
  volumes: Array<Record<string, unknown>>;
  /** The pod's place on the Fence (ADR-0084): the slot's attachment and its nameserver. */
  network: { attachment: string; nameserver: string };
};

/** The containers beside the Harness (ADR-0005), in order: the User Container when the spec named
 * one, the Sandbox Effector when `jr2 up` placed an Effect there, the Docker daemon when the
 * Workspace has Docker access. */
export function sandboxSidecars(
  user?: Record<string, unknown>,
  effector?: Record<string, unknown>,
  dockerd?: Record<string, unknown>,
): Array<Record<string, unknown>> {
  return [
    ...(user !== undefined ? [user] : []),
    ...(effector !== undefined ? [effector] : []),
    ...(dockerd !== undefined ? [dockerd] : []),
  ];
}

/**
 * The Docker daemon's container (ADR-0085, ADR-0005), beside the Harness in the pod template: the Kit image
 * `jr2-dockerd`, privileged in the guest of the Sandbox's VM, root at its start. Its one argument is
 * the Docker access: with `rootless`, its own start drops the daemon to uid {@link DOCKERD_UID} in a
 * user namespace of its own; with `rootful`, the daemon runs as root in the guest. It holds no credential: no
 * Stand-in, nothing of `/run/jr2`, no trust bundle, no `/opt/jr2`, and the pod mounts no
 * ServiceAccount token. Its mounts: `/work` at `/work`, so a bind mount of a path in `/work` names the
 * same files on both sides; each `/repos/<key>` read-only at the same path, so git in a container of
 * the daemon finds the objects that a Worktree borrows; and its own emptyDir for Docker's data, a
 * block device of the guest. Its share of the Size when the Machine states one; otherwise none, and
 * its containers use the pod's.
 *
 * The pod is Ready only when the daemon answers: an exec probe of `docker version` against its
 * listener, each second until it first answers, then each 10 s, as the Harness is probed. It says
 * why it ended in its termination message (its last log lines), which the Orchestrator's Pod watch
 * reads off the pod's status, as it reads every container's.
 */
export function dockerdContainer(opts: {
  image: string;
  keys: readonly string[];
  access: "rootless" | "rootful";
  resources?: ResourceRequirements;
}) {
  const probe = ["docker", "--host", DOCKER_HOST, "version", "--format", "{{.Server.Version}}"];
  return {
    name: DOCKERD_CONTAINER,
    image: opts.image,
    args: [opts.access],
    ...(opts.resources !== undefined ? { resources: opts.resources } : {}),
    // Privileged in the guest (ADR-0085): the rootless network needs `/dev/net/tun`, which the start
    // makes, and the daemon's own process namespace needs the whole `/proc`; a rootful daemon is root
    // in the guest. The guest's kernel boundary holds the node; the admission policy keeps such a
    // container on jr2's RuntimeClass.
    securityContext: { privileged: true, runAsUser: 0, runAsNonRoot: false, allowPrivilegeEscalation: true },
    startupProbe: { exec: { command: probe }, timeoutSeconds: 2, periodSeconds: 1, failureThreshold: 600 },
    readinessProbe: { exec: { command: probe }, timeoutSeconds: 2, periodSeconds: 10 },
    terminationMessagePolicy: "FallbackToLogsOnError",
    volumeMounts: [
      { name: "work", mountPath: WORK_ROOT },
      ...opts.keys.map((key) => ({ name: repoVolumeName(key), mountPath: repoMountPath(key), readOnly: true })),
      { name: DOCKER_DATA_VOLUME, mountPath: DOCKER_DATA_MOUNT },
    ],
  };
}

/** What `sandboxCr` composes a Sandbox CR from: each part resolved, so the composition is pure. */
export type SandboxCrInput = {
  namespace: string;
  req: { name: string; runId: string; workflow: string; path: string; workGroup?: number };
  seat: Seat;
  repos: ReadonlyArray<{ key: string; url: string; base?: string }>;
  pod: PodComposition;
  split: SizeSplit;
  /** The containers beside the Harness, in order: the User Container, the Sandbox Effector. More
   * containers are more entries; each that states no `securityContext` gets jr2's, except the User
   * Container (ADR-0005). */
  sidecars: Array<Record<string, unknown>>;
  /** The volumes of the containers beside the Harness: the Sandbox Effector's (ADR-0068), Docker's
   * data (ADR-0085). */
  sidecarVolumes?: Array<Record<string, unknown>>;
  /** The Workspace has Docker access (ADR-0085): the preflight also proves `docker`. The daemon's
   * container is in `sidecars`, its data volume in `sidecarVolumes`. */
  docker?: boolean;
  /** The Harness container's env, marked (`markHarnessEnv`, ADR-0076). */
  env: HarnessEnvVar[];
  envFrom: HarnessEnvFromSource[];
  /** The kit's Harness image, mounted as jr2's runtime (ADR-0037). */
  harnessImage: string;
  gitCredentials: readonly string[];
  placement?: SandboxPlacement;
  /** jr2's RuntimeClass in the Kata case (ADR-0085); absent in the node's-kernel case. */
  runtimeClassName?: string;
  priorityClassName: string;
  /** The nodes whose Repo status holds each key's cache, for the pod's soft affinity (ADR-0052). */
  repoNodes?: Readonly<Record<string, readonly string[]>>;
  /** The CR's first `shutdownTime` (ADR-0001): the first Lease. RFC 3339. */
  shutdownTime: string;
};

/** Each Sandbox pod is on these (ADR-0060): moving the pod loses `/work`, so neither the cluster
 * autoscaler nor Karpenter may consolidate it away. A drain still ends in `workspace.lost`, and the
 * body's policy decides (ADR-0021). No PodDisruptionBudget: `maxUnavailable: 0` would block node
 * upgrades without end. */
const NO_DISRUPTION = {
  "cluster-autoscaler.kubernetes.io/safe-to-evict": "false",
  "karpenter.sh/do-not-disrupt": "true",
};

/** The keys of an entry's push Secret that jr2 writes (ADR-0051): Flux's names for a token and an
 * ssh key, the signing key, and what the entry is. Each is projected when the Secret holds it. */
const GIT_CREDENTIAL_KEYS = [
  "entry.json",
  "username",
  "password",
  "identity",
  "identity.pub",
  "known_hosts",
  "sign.identity",
  "sign.private.asc",
];
/** Where the Sandbox Effector mounts its secrets; the push Secrets sit beside them (ADR-0068). */
const EFFECTOR_SECRETS = "/run/jr2/secrets";

/** The Harness's exec probes (ADR-0063, ADR-0084): no HTTP or TCP probe of the kubelet reaches a pod
 * on the Fence. The startup probe asks every second until the Harness first answers, so the pod is
 * Ready within a second of it; then the readiness probe asks every 10 s, which bounds the probes'
 * CPU (each exec probe is a process the runtime starts). 600 failures is 10 minutes: not shorter
 * than the wait for a Ready pod, because a restart there counts toward the crash loop that ends the
 * provision. The command bounds its GET at 1 s and must start first, so each timeout is 2 s. */
const HARNESS_PROBES = {
  startupProbe: {
    exec: { command: harnessHealthcheck(HARNESS_PORT) },
    timeoutSeconds: 2,
    periodSeconds: 1,
    failureThreshold: 600,
  },
  readinessProbe: { exec: { command: harnessHealthcheck(HARNESS_PORT) }, timeoutSeconds: 2, periodSeconds: 10 },
};

/**
 * The push Secret of each entry the Sandbox's pushes spend, projected into the Sandbox Effector
 * ALONE (ADR-0051, ADR-0068), at `@git/<name>/<key>` beside its secrets: as more sources of the
 * projected volume that container mounts at /run/jr2/secrets. Each source is optional per key (a
 * token's Secret holds no ssh key), and the kubelet reads the Secret, never the Orchestrator. With no
 * Sandbox Effector nothing is projected: no other container may hold a push credential.
 */
function projectGitCredentials(
  names: readonly string[],
  volumes: Array<Record<string, unknown>>,
  containers: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  if (names.length === 0) return volumes;
  const effector = containers.find((c) => c["name"] === "effector");
  const mount = (effector?.["volumeMounts"] as Array<{ name: string; mountPath: string }> | undefined)?.find(
    (m) => m.mountPath === EFFECTOR_SECRETS,
  );
  if (mount === undefined) return volumes;
  const sources = names.map((name) => ({
    secret: {
      name,
      items: GIT_CREDENTIAL_KEYS.map((key) => ({ key, path: `${SANDBOX_EFFECTOR_GIT_DIR}/${name}/${key}` })),
      optional: true,
    },
  }));
  return volumes.map((v) => {
    const projected = v["projected"] as { sources?: unknown[] } | undefined;
    return v["name"] === mount.name && projected !== undefined
      ? { ...v, projected: { ...projected, sources: [...(projected.sources ?? []), ...sources] } }
      : v;
  });
}

/** One hostPath volume per Repo — the key's folder in the read-only view of the node's cache
 * (ADR-0085) — and its read-only mount in the Harness container. The type is `Directory`: the view
 * is read-only on the node, so the kubelet cannot make the folder, and the cache agent makes it in
 * the writable cache as soon as it sees a pod on its node that names the key. Until then the mount
 * fails and the kubelet tries again: the pod waits, and never mounts an empty folder in its place.
 * Read-only is load-bearing twice (ADR-0004): no write contention on the shared thing, and nothing in
 * a Sandbox can `gc` the objects its clones borrow. */
function repoVolumes(namespace: string, keys: readonly string[]) {
  return {
    volumes: keys.map((key) => ({
      name: repoVolumeName(key),
      hostPath: { path: `${REPO_CACHE_HOSTPATH}/${namespace}/view/${key}`, type: "Directory" },
    })),
    mounts: keys.map((key) => ({ name: repoVolumeName(key), mountPath: repoMountPath(key), readOnly: true })),
  };
}

/** The soft affinity toward the nodes that hold the Sandbox's caches (ADR-0052): one preferred term
 * of weight 1 for each (key, node), so a node holding more of them scores higher. A term matches the
 * node by `metadata.name`, the name the cache agent reports; the `kubernetes.io/hostname` label is
 * not that name on every cluster. Never a requirement, so node count never bounds placement. */
function repoAffinity(keys: readonly string[], nodes: Readonly<Record<string, readonly string[]>> | undefined) {
  const terms = keys.flatMap((key) =>
    [...(nodes?.[key] ?? [])].sort().map((node) => ({
      weight: 1,
      preference: { matchFields: [{ key: "metadata.name", operator: "In", values: [node] }] },
    })),
  );
  return terms.length ? { affinity: { nodeAffinity: { preferredDuringSchedulingIgnoredDuringExecution: terms } } } : {};
}

/**
 * A Sandbox CR (ADR-0001): agent-sandbox's `Sandbox`, with the WHOLE pod in `spec.podTemplate`.
 * agent-sandbox makes the pod from it and changes nothing in its spec, so each part of the pod is
 * composed here. Pure.
 */
export function sandboxCr(input: SandboxCrInput) {
  const { req, seat, repos, pod, split, gitCredentials, placement } = input;
  const keys = repos.map((r) => r.key);
  const repo = repoVolumes(input.namespace, keys);
  const fence = fencePodNetwork(input.namespace, pod.network);
  const harness = {
    name: "harness",
    // The Sandbox Image, unmodified (ADR-0037) — the user's tools, its own USER and HOME, and
    // jr2's runtime arriving beside it on a volume. This container is both the Harness and the
    // human's `exec` shell.
    image: seat.image,
    // The one thing jr2 takes from the image: its command. A container has exactly one, and it
    // must be the Harness's — a pod whose main process is the user's entrypoint keeps "Running"
    // through a Harness death, which makes the Ready probe a lie.
    command: HARNESS_COMMAND,
    // Never empty: the Custodian's URL is unconditional. The seat's own vars (the fallback
    // `HOME`) come FIRST, so the instance's `harness.env` can still override them the way it
    // overrides anything the image set. Marked (`harness-env.ts`, ADR-0076): the Harness's start
    // tells jr2's names from the image's. What the AGENT gets: the Custodian's URL and a Stand-in
    // for every credential, and no credential anywhere (ADR-0013, ADR-0059, ADR-0084).
    env: input.env,
    ...(input.envFrom.length ? { envFrom: input.envFrom } : {}),
    // The Size (ADR-0060): the rest of the Size after the User Container, requests = limits, plus
    // the `/work` disk as an ephemeral-storage request with no limit.
    resources: split.harness,
    ports: [{ name: "http", containerPort: HARNESS_PORT, protocol: "TCP" }],
    ...HARNESS_PROBES,
    // A Harness that dies says why in its log, not in a termination-log file it never writes
    // (ADR-0063): the kubelet takes the last log lines as the termination message.
    terminationMessagePolicy: "FallbackToLogsOnError",
    // Hardened, and the ONLY place jr2 ever names a uid: ADR-0037's fallback for an image that
    // declared none.
    securityContext: seat.securityContext,
    volumeMounts: [
      { name: "work", mountPath: WORK_ROOT },
      RUNTIME_VOLUME_MOUNT,
      { name: HARNESS_VOLUME, mountPath: HARNESS_DIR },
      ...seat.homeMount,
      // Twice, read-only. At its own path (`JR2_USER_CONTEXT`): a program that reads
      // `~/.pi/agent` reads the image's files, and no Agent writes them. And under /run/jr2: an
      // Agent can move `~/.pi` in its HOME and put a folder of its own in its place, and under
      // /run/jr2 it moves nothing. The Harness reads the user context there alone, and the
      // system prompt names its files there, where the model reads a skill's file (ADR-0062).
      ...(seat.userContext !== undefined
        ? [seat.userContext, USER_CONTEXT_DIR].map((mountPath) => ({
            name: USER_CONTEXT_VOLUME,
            mountPath,
            subPath: seat.userContext!.slice(1),
            readOnly: true,
          }))
        : []),
      // The trust bundles and the Stand-ins (ADR-0020, ADR-0059).
      ...pod.harnessMounts,
      // The Repos this Sandbox attaches, by cache key (ADR-0051).
      ...repo.mounts,
      // `/dev/shm` (ADR-0060), in the Harness container only: a quarter of the Harness share,
      // minimum 64Mi, charged inside its limit, so it reserves nothing extra; full, it is ENOSPC or
      // SIGBUS — a tool error, never a memory kill. In the Kata case (ADR-0085) the `sizeLimit`
      // does not hold: the mount is a tmpfs in the guest with no size of its own, full at about half
      // the guest's memory, and still charged inside the Harness container's limit.
      { name: SHM_VOLUME, mountPath: "/dev/shm" },
    ],
  };
  // The containers beside it (ADR-0005): each that states nothing about itself is hardened, except
  // the User Container, whose identity is "what jr2 does not own".
  const containers = [
    harness,
    ...input.sidecars.map((c) =>
      c["securityContext"] === undefined && c["name"] !== "user" ? { ...c, securityContext: HARDENED } : c,
    ),
  ];
  const volumes = projectGitCredentials(
    gitCredentials,
    [
      // The worktree root is a POD volume, not a directory baked into the image. Two reasons, both
      // load-bearing: every jr2-owned seat runs as an unprivileged uid, which cannot mkdir under `/`
      // — so an image-owned `/work` would make every attach fail — and `/work` is the one thing all
      // three containers share (ADR-0005), so human and Agent see identical files. An emptyDir
      // lands group-writable under the pod's fsGroup, so it is writable whatever uid the Sandbox
      // Image runs as: `/work` unclaimed is the only image contract.
      { name: "work", emptyDir: {} },
      // jr2's runtime (ADR-0037): the kit's Harness image, mounted.
      runtimeVolume(input.harnessImage),
      // The Harness folder (ADR-0005, ADR-0076): one emptyDir, mounted into the Harness container
      // ALONE, with a folder that the Harness makes at its start for each thing it holds alone. Its
      // conversations (ADR-0031): a Harness container that restarts inside a living pod rebuilds
      // them from here; the folder goes with the pod, and that Workspace is `Lost` (ADR-0021); the
      // User Container must not read an Agent's history. Its shell socket (ADR-0076), where no
      // process that it confines makes a file. Its TMPDIR (ADR-0076): pi's `bash` keeps a long
      // command's whole output there and opens it by its path again; the confined processes read
      // there and write nothing. No `sizeLimit`: the kubelet would evict the pod past it. The
      // Harness prunes the output after each `bash` call (`output-folder.ts`). One volume, not
      // three: on jr2's RuntimeClass each emptyDir on disk is a block device of the guest whose ext4
      // metadata costs the node's disk (ADR-0085), and no mount takes a folder of it with
      // `subPath`, which there would be a folder of the node.
      { name: HARNESS_VOLUME, emptyDir: {} },
      // Only for ADR-0037's fallback seat: uid 1000 on a stranger's base has no home at all.
      ...seat.homeVolume,
      // The image user's context (ADR-0062): the Sandbox Image itself, a second time, for the
      // read-only mount above. Only when the converge saw that folder in the image.
      ...(seat.userContext !== undefined ? [{ name: USER_CONTEXT_VOLUME, image: { reference: seat.image } }] : []),
      // The Stand-ins and the trust files (ADR-0020, ADR-0059).
      ...pod.volumes,
      // The volumes of the containers beside the Harness: the Sandbox Effector's secrets, its key
      // and config, its scratch (ADR-0068); Docker's data, which only the daemon's container mounts
      // (ADR-0085).
      ...(input.sidecarVolumes ?? []),
      ...repo.volumes,
      { name: SHM_VOLUME, emptyDir: { medium: "Memory", sizeLimit: split.shmSizeLimit } },
    ],
    containers,
  );
  return {
    apiVersion: SANDBOX_API_VERSION,
    kind: "Sandbox",
    metadata: {
      name: req.name,
      namespace: input.namespace,
      // The run↔workspace link the `jr2 workspace` verbs read (ADR-0009/0012), without the host:
      // the run, the Workflow and a selector form of the path as labels, the exact path as an
      // annotation. The hold mark is `held` from this first write (ADR-0021); the Lease writes it
      // again with each renewal, and `released` when it stops for good.
      labels: {
        [LABEL_SANDBOX_RUN]: req.runId,
        [LABEL_SANDBOX_WORKFLOW]: req.workflow,
        ...(req.path ? { [LABEL_SANDBOX_WORKSPACE]: workspaceLabel(req.path) } : {}),
      },
      // The Binding's base of each Repo that has one (ADR-0051): the LFS ask names it, so an Agent
      // cannot choose the `.lfsconfig` that picks the LFS server. On the CR, not on the template:
      // the pod cannot read it, and cannot write this CR.
      annotations: {
        ...(req.path ? { [ANNOTATION_WORKSPACE_PATH]: req.path } : {}),
        [ANNOTATION_HOLD]: HOLD_HELD,
        ...Object.fromEntries(repos.flatMap((r) => (r.base !== undefined ? [[baseAnnotation(r.key), r.base]] : []))),
      },
    },
    spec: {
      // No Service: the Orchestrator reaches the pod at its slot's address, through the Custodian
      // (ADR-0084). Stated, because agent-sandbox keeps a Service of another owner under the
      // Sandbox's name when the field is unset, and reports an error.
      service: false,
      // The end (ADR-0001): agent-sandbox deletes the CR at `shutdownTime`, and the garbage
      // collector the pod and each object the CR owns. Stated, because agent-sandbox's default
      // keeps the CR. The Lease moves the time.
      shutdownPolicy: "Delete",
      shutdownTime: input.shutdownTime,
      podTemplate: {
        metadata: {
          // What the Pod watch selects by (ADR-0063), and who composed the pod.
          labels: { "app.kubernetes.io/managed-by": SANDBOX_POD_MANAGER, [LABEL_SANDBOX_NAME]: req.name },
          // The Fence (ADR-0084): the slot's attachment as the pod's only network.
          annotations: { ...NO_DISRUPTION, ...fence.annotations },
        },
        spec: {
          // Long-lived and interactive: restart a crashed container in place (ADR-0021).
          restartPolicy: "Always",
          // The Repo readiness gate (ADR-0051): the kubelet holds the pod's Ready until the cache
          // agent on its node sets the condition True. A pod that mounts no Repo declares none,
          // since nothing would set it.
          ...(keys.length ? { readinessGates: [{ conditionType: REPO_GATE_CONDITION }] } : {}),
          // Before any container starts: prove the image on the mounted `/opt/jr2`.
          initContainers: initContainersFor(seat, split, input.docker === true),
          containers,
          volumes,
          // The whole Size, pod-level (KEP-2837): the ceiling the pod never passes (ADR-0060).
          resources: split.pod,
          // Priority (ADR-0060): a pod of ordinary priority cannot preempt a live Workspace, and a
          // waiting Sandbox evicts nobody (the class's preemptionPolicy is Never).
          priorityClassName: input.priorityClassName,
          // A node already holding the caches saves a clone (ADR-0052).
          ...repoAffinity(keys, input.repoNodes),
          // Placement (ADR-0052): the Instance's word on which nodes are Sandbox nodes, raw pod-spec
          // shapes. Absent keys are absent here too, and the pod lands wherever an ordinary pod
          // lands. The affinity above is a preference, and never meets these requirements.
          ...(placement?.nodeSelector ? { nodeSelector: placement.nodeSelector } : {}),
          ...(placement?.tolerations?.length ? { tolerations: placement.tolerations } : {}),
          // The Isolation case (ADR-0085): in the Kata case the pod runs on jr2's RuntimeClass, one
          // VM with a kernel of its own, whose own scheduling keeps it on a node with jr2's Kata and
          // whose overhead the scheduler adds to the Size. Absent in the node's-kernel case.
          ...(input.runtimeClassName ? { runtimeClassName: input.runtimeClassName } : {}),
          // An untrusted Agent must not reach the Kubernetes API: no ServiceAccount token, and every
          // jr2-owned container runs non-root under the default seccomp profile.
          automountServiceAccountToken: false,
          // The work group (ADR-0005), the ownership half of cross-uid sharing on `/work`.
          // Kubernetes grants it as a supplemental group to every container, and puts a setgid
          // group on the volume root that propagates down; the WRITABILITY half is the default ACL
          // the Harness's attach stamps on each repo root (ADR-0063), without which fsGroup gives
          // group-READ, which is the trap. Both are inert when the uids match. No pod-level
          // `runAsNonRoot`: the User Container may run root (ADR-0005).
          securityContext: { seccompProfile: { type: "RuntimeDefault" }, fsGroup: req.workGroup ?? DEFAULT_WORK_GROUP },
          // On the Fence, the uplink's nameserver alone (ADR-0084).
          dnsPolicy: fence.dnsPolicy,
          dnsConfig: fence.dnsConfig,
        },
      },
    },
  };
}

/** The memory-backed emptyDir at `/dev/shm` of the Harness container (ADR-0060). */
const SHM_VOLUME = "shm";

export type KubeSandboxOptions = {
  /** The mounted image map (ADR-0037/0038) — every ref this port can name, written by `jr2 up`.
   * Default: the `jr2-images` ConfigMap's mount. No image option here: which image a Sandbox runs
   * is the `workspace()` wrapper's static `image` option (ADR-0049) — carried on the Machine, read
   * off it at invoke time, handed to `provision()` as a string — and resolved against this map at
   * provision. The per-run spec never names one (ADR-0051). */
  imagesPath?: string;
  /** Where each Workspace's held manifest is (ADR-0059): `held-<pod>.json` per pod `jr2 up`
   * placed, read per provision like the image map, so a held-secret edit reaches future Sandboxes
   * without rolling this process. Default: the `jr2-held` ConfigMap's mount. */
  heldDir?: string;
  /** Extra env for the HARNESS container (`harness.env`) — merged ahead of the
   * mechanism-owned vars, which win on collision. */
  env?: HarnessEnvVar[];
  /** Whole-Secret/ConfigMap env for the Harness container (`harness.envFrom`) — how a real
   * Harness gets its model API key without the value ever touching jr2 config. */
  envFrom?: HarnessEnvFromSource[];
  /** Where a Sandbox may land (ADR-0052): the Instance's `sandbox.nodeSelector` and
   * `sandbox.tolerations`, written on the pod template verbatim, with nothing merged in. Absent → wherever an ordinary pod lands. */
  placement?: SandboxPlacement;
  /** The Instance's default Size (`sandbox.resources`, ADR-0060): applied only to a Workspace
   * that states no Size, never under or over a stated one. Absent → the kit default. */
  defaultSize?: Size;
  /** The Sandbox pod's PriorityClass (ADR-0060): `priorityClasses.sandbox`, or the `jr2-sandbox`
   * class `jr2 up` creates. */
  priorityClassName?: string;
  /** The Isolation case's RuntimeClass (ADR-0085): jr2's `kata-jr2` in the Kata case, which `jr2 up`
   * found and gives this process as `JR2_RUNTIME_CLASS`; absent in the node's-kernel case. A fact
   * of the Instance, not of the config: a new case rolls this process. */
  runtimeClassName?: string;
  /** The instance ships a private-CA bundle (ADR-0020): the HARNESS container trusts it. */
  caBundle?: boolean;
  /** The key Sandbox tokens are signed with — from the instance Secret (ADR-0013/0019). */
  signingKey?: Buffer;
  /** Kube namespace for Sandbox CRs. Default `default`. */
  namespace?: string;
  /** How long after the CR's write, and after each renewal, agent-sandbox deletes a Sandbox whose
   * Lease stopped (`spec.shutdownTime`, ADR-0001). Default 30m. */
  shutdownAfterMs?: number;
  /** How often a workspace's lease actor renews (ADR-0001/0021): the cadence at which
   * `spec.shutdownTime` moves, ±20%. Must be ≪ shutdownAfterMs, since a lapsed lease is what lets
   * agent-sandbox delete the Sandbox. Default 5m. */
  leaseIntervalMs?: number;
  /** Await-Ready budget for the POD: from the pod's scheduling until the watch judges it Ready
   * (ADR-0064) — the wait for a node is `placing`'s, with no deadline, and spends none of it.
   * Default 120s, measured against watch events. A pod that never comes up (an image that misses
   * ADR-0037's floor) is what this bounds; a pod that is up and waiting on its Repos is
   * `repoTimeoutMs`'s. */
  readyTimeoutMs?: number;
  /**
   * Await-Ready budget for the REPOS (ADR-0051): once the Repo readiness gate holds a Sandbox whose pod is
   * Ready on a Repo reason — the node's cache agent is cloning a cold node, or fetching before the
   * attach — the wait is measured against this, from the same instant as the pod's. Sized for a
   * clone, not a pod: the agent's clone budget is 20m, and this must exceed it so a clone that
   * runs out of time fails BY NAME (`RepoCloneFailed`, git's words) instead of as this port's
   * timeout. The Lease renews from the CR's write (ADR-0064), so the shutdown time does not bound
   * it. Default 25m.
   */
  repoTimeoutMs?: number;
  /**
   * The Repo-resource port (ADR-0051, repos.ts): every Repo a provision names must exist as a
   * `Repo` resource before the CR names it, or the cache agent reports it missing and the Sandbox
   * never reaches Ready. So `provision` ensures each one here — a per-run url's resource is
   * created at first attach, a bound one is found as the boot stated it — and REFUSES to run
   * without the port: a Sandbox whose Repos nobody creates parks on `RepoMissing` for the whole
   * Ready budget. The other operations (attach, renew, destroy) need no port, so it is optional
   * at construction.
   */
  repos?: RepoResources;
  /**
   * The instance's `git.credentials` (ADR-0051) — THE FENCE. A per-run url is run input, a
   * ticket field, and otherwise a way to spend the cluster's credential against any host: one
   * whose identity matches no entry is refused here, before a Secret or a CR exists, naming the
   * list. A bound url is code the instance typechecked and deployed, admitted without a match.
   * Default: no entries, so every per-run url is refused.
   */
  credentials?: readonly GitCredential[];
  /** The Kubernetes client (ADR-0063), shared with the Repo ports so one write cap covers the
   * process. Default: the in-cluster client. */
  client?: KubeClient;
  /** The one Sandbox watch (ADR-0063), shared with the fetch ask. Default: one started on first
   * use, over `client`, in `namespace`. */
  watch?: SandboxWatch;
  /** The transport the attach dials the Harness with (ADR-0063). Injectable for tests. Default:
   * `dialFetch()`, whose connect is bounded (ADR-0042), so a dropped first SYN costs the bound and
   * a retry, not the global `fetch`'s 10 s. */
  harnessFetch?: typeof fetch;
  /** How long an attach re-sends a request that never reached the Harness. Default 90s. */
  attachWindowMs?: number;
  /** Where the routability line goes when an attach had to retry (ADR-0042). Default
   * `console.warn`. */
  log?: (line: string) => void;
  /**
   * The config-derived options, read on every use instead of the static ones above (ADR-0069). The
   * config that applies is always the current Assembly's, and a publish swaps it without a new
   * port. So the fence, the Harness env, the CA bundle, the placement, the default Size and the
   * PriorityClass that a provision reads are the ones current when it runs.
   */
  settings?: () => KubeSandboxSettings;
  /** The current Assembly's hash, read per provision (ADR-0069). A provision for a run under
   * another Assembly (a held run) whose `file:` context is not in the image map fails naming both
   * hashes, because the map holds the current Assembly's contexts only. Absent → no current
   * Assembly is known, and such a failure names none. */
  currentAssembly?: () => string | undefined;
  /** The Instance's Custodian (ADR-0084): each Sandbox goes behind the Fence (above). Without it,
   * each provision is refused: no Sandbox has an address on the cluster's network. */
  fence?: FenceWiring;
};

/** What a provision on the Fence needs (ADR-0084): the Instance's VLAN range, its two ranges, its
 * Custodian, and the trust texts that each Sandbox's trust files start with (ADR-0020). */
export type FenceWiring = {
  /** The Instance's VLAN range (`jr2-fence-range-<k>`). */
  range: number;
  ranges: FenceRanges;
  custodian: CustodianClient;
  /** The text of the Instance's `upstream.crt`, read per provision. */
  upstream: () => Promise<string>;
  /** The text of the user's `caBundle`, read per provision; undefined when there is none. */
  caBundle: () => Promise<string | undefined>;
  /** How long a provision waits for the Custodian to make the slot's rules live. Default 60 s. */
  liveTimeoutMs?: number;
};

/** The port, and on the Fence where its pods are (ADR-0084). */
export type KubeSandboxPort = SandboxPort & {
  /** The node of the Sandbox on a Fence slot, or undefined when no Sandbox of the slot has a node. */
  fenceNode(slot: number): Promise<string | undefined>;
  /** The Sandbox Effector's address (`<slot address>:8082`, what its requests are signed for), or
   * undefined when the Sandbox names no Fence slot. */
  fenceEffector(sandbox: string): Promise<string | undefined>;
};

/** The options of {@link KubeSandboxOptions} that come from the Instance's config. */
export type KubeSandboxSettings = Pick<
  KubeSandboxOptions,
  "credentials" | "env" | "envFrom" | "caBundle" | "placement" | "defaultSize" | "priorityClassName"
>;

export function kubeSandbox(opts: KubeSandboxOptions = {}): KubeSandboxPort {
  // The config-derived options, read per use (ADR-0069): `cfg().credentials`, never a copy.
  const cfg = (): KubeSandboxSettings => (opts.settings ? opts.settings() : opts);
  const ns = opts.namespace ?? "default";
  const imagesPath = opts.imagesPath ?? join(IMAGES_MOUNT, IMAGES_KEY);
  const heldDir = opts.heldDir ?? HELD_MOUNT;
  const readyTimeoutMs = opts.readyTimeoutMs ?? 120_000;
  const repoTimeoutMs = opts.repoTimeoutMs ?? 25 * 60_000;
  const leaseIntervalMs = opts.leaseIntervalMs ?? 5 * 60_000;
  const shutdownAfterMs = opts.shutdownAfterMs ?? 30 * 60_000;
  /** The end of a Sandbox whose Lease stops now (ADR-0001). */
  const shutdownTime = (): string => new Date(Date.now() + shutdownAfterMs).toISOString();
  // On the Fence, a slot address goes through the Custodian pod on the pod's node.
  const harnessFetch = opts.harnessFetch ?? fenceRouted(dialFetch());
  const fence = opts.fence;
  const attachWindowMs = opts.attachWindowMs ?? ATTACH_WINDOW_MS;
  const log = opts.log ?? ((line: string) => console.warn(line));

  // Built on first use, never at construction: a boot that builds this port has not yet reached
  // the cluster, and must not need to (ADR-0048's stance for the Repos, held for the Sandboxes).
  let client: KubeClient | undefined = opts.client;
  const kube = () => (client ??= kubeClient());
  let watch: SandboxWatch | undefined = opts.watch;
  const sandboxes = () => (watch ??= watchSandboxes(kube(), { namespace: ns }));

  // --- the Fence (ADR-0084) ----------------------------------------------------------------------

  /** The slot allocator, made again from the API on first use: each Sandbox CR keeps the slot it
   * names. The Orchestrator may not list Secrets, so a slot whose CR went before this process
   * started waits for the Custodian's word alone (fence-slots.ts, ADR-0084). */
  let allocator: Promise<SlotAllocator> | undefined;
  /** The Sandboxes whose CR the watch has shown, so that the watch's word that one is gone frees
   * its slot. A take before the CR exists hears "absent" first, which is not a deletion. */
  const watched = new Map<string, { seen: boolean; stop: () => void }>();
  const watchSlot = (name: string, slots: SlotAllocator): void => {
    if (watched.has(name)) return;
    const entry = { seen: false, stop: () => {} };
    watched.set(name, entry);
    entry.stop = sandboxes().subscribe(name, (sandbox) => {
      if (sandbox !== undefined) {
        entry.seen = true;
        return;
      }
      if (!entry.seen) return;
      entry.stop();
      watched.delete(name);
      slots.release(name);
    });
  };
  const slots = (): Promise<SlotAllocator> => {
    if (fence === undefined) throw new Error("kubeSandbox: no Fence");
    allocator ??= (async () => {
      const list = await kube().list<AgentSandbox>(SANDBOXES, ns);
      const held = list.items.flatMap((sb) => {
        const name = sb.metadata?.name;
        const slot = slotOfAttachment(attachmentOf(sb));
        return name !== undefined && slot !== undefined ? [{ name, slot }] : [];
      });
      const made = slotAllocator({ sandboxes: held, secrets: [], reports: (slot) => fence.custodian.reports(slot) });
      for (const { name } of held) watchSlot(name, made);
      return made;
    })();
    // A list that failed is not kept: the next provision asks again.
    allocator.catch(() => (allocator = undefined));
    return allocator;
  };
  /** The slot a Sandbox's template puts its pod on, if it is on the Fence. */
  const slotOfCr = (sandbox: SandboxObject | undefined): number | undefined =>
    slotOfAttachment(sandbox?.spec?.network?.attachment);
  /** The Harness's address of a Sandbox: its slot's address. */
  const endpointOf = (sandbox: SandboxObject | undefined): string | undefined => {
    const slot = slotOfCr(sandbox);
    return fence === undefined || slot === undefined
      ? undefined
      : `http://${fenceSlotAddress(fence.ranges, fence.range, slot)}:${HARNESS_PORT}`;
  };

  /**
   * The Sandbox's Fence objects (sandbox-fence.ts): its slot Secret, its Stand-ins and its trust
   * ConfigMap, owned by the CR. Written once for the Sandbox's life, and the CR is then marked: each
   * write makes a new CA, and the pod trusts the CA of the write it started with, whose key is gone.
   * The trust ConfigMap is last, because the pod cannot start without it, and it is a create: a
   * trust ConfigMap that is there with no mark on the CR is of a write that did not finish, whose CA
   * the pod may trust already, so the provision fails and names it.
   */
  const writeFenceObjects = async (
    name: string,
    applied: AgentSandbox,
    slot: number,
    manifest: HeldManifest,
    heldPod: string,
  ): Promise<void> => {
    if (fence === undefined || !opts.signingKey) throw new Error("kubeSandbox: the Fence needs a signingKey");
    if (applied.metadata?.annotations?.[ANNOTATION_FENCE_OBJECTS] !== undefined) return;
    const uid = applied.metadata?.uid;
    if (!uid) throw new Error(`Sandbox "${name}": the CR's apply answered with no uid to own its Fence objects`);
    const caBundle = await fence.caBundle();
    const objects = sandboxFenceObjects({
      namespace: ns,
      sandbox: name,
      uid,
      slot,
      manifest,
      heldPod,
      ranges: fence.ranges,
      signingKey: opts.signingKey,
      upstream: await fence.upstream(),
      ...(caBundle !== undefined ? { caBundle } : {}),
    });
    await kube().apply(SECRETS, ns, objects.slotSecret);
    await kube().apply(SECRETS, ns, objects.standIns);
    try {
      await kube().create(CONFIGMAPS, ns, objects.trust);
    } catch (err) {
      if (!isAlreadyExists(err)) throw err;
      throw new Error(
        `Sandbox "${name}" cannot be provisioned: its trust ConfigMap is of an earlier provision that did not ` +
          "finish, and the pod may trust that CA, whose key is gone. The Sandbox must be made again (ADR-0059)",
      );
    }
    await kube().patch(SANDBOXES, ns, name, { metadata: { annotations: { [ANNOTATION_FENCE_OBJECTS]: "written" } } });
  };

  /**
   * The User Container (ADR-0005): the opt-in third seat, composed only when the wrapper's static
   * `user` option names an image (ADR-0049). The ZERO-CONTRACT seat — jr2 injects nothing, probes
   * nothing, overrides nothing. So: no `command` (its own entrypoint runs, untouched), no `env`,
   * no `envFrom`, no CA bundle, no ports, no resources. Every key jr2 forwarded would be a crack in
   * "jr2 puts nothing in it", and widening the one authoring string to an object stays compatible
   * if a concrete need ever argues its own way in. (Git's dubious-ownership guard is the line's
   * cost, accepted with
   * eyes open — ADR-0005: safe.directory is honored only from files this seat's image owns, so an
   * image whose sessions run git carries its own line.)
   *
   * `/work` read-write plus the checkouts' two read-only halves are the single exception, and they
   * are not an injection but the point: this seat and the Harness mount ONE worktree, so the human
   * and the Agent see identical files — which is also why ADR-0005's cross-uid pair (the pod's
   * `fsGroup`, the attach's default ACL) exists at all. The caches ride along because they are
   * half of the same files: the worktrees are `--shared` clones whose alternates resolve objects
   * from `/repos/<key>` (ADR-0004/0051), so a seat with `/work` alone holds checkouts whose every
   * borrowed object is missing ("unable to normalize alternate object path"). `/opt/jr2` is the
   * other half (ADR-0053): `origin`'s fetch url is a program on that volume, so a seat without it
   * holds checkouts whose `git fetch` dies — and with it the human gets the same fetch as the
   * Agent, with no credential of their own. Nothing else follows it in: `ext::` names the program
   * by absolute path, so this seat still gets no env, no command, and no probe. The repo volumes
   * are the template's — `repo-<key>` for every key the Sandbox names — so this seat mounts
   * them by name. It also carries no `securityContext`, and the composition hardens it not — root is
   * ALLOWED here, because hardening a seat whose identity is "what jr2 does not own" is an opinion,
   * and the standard managed-access shape (a root sshd that setuids sessions down) must run
   * unmodified.
   */
  const userSidecar = async (
    refs: ImageRefs,
    image: string,
    keys: string[],
    split: SizeSplit,
    held: HeldImageScope | undefined,
  ) => ({
    name: "user",
    image: await resolveUserImage(refs, image, held),
    volumeMounts: [
      { name: "work", mountPath: WORK_ROOT },
      RUNTIME_VOLUME_MOUNT,
      ...keys.map((key) => ({ name: repoVolumeName(key), mountPath: repoMountPath(key), readOnly: true })),
    ],
    // Its split of the Size, only when the Machine states one (ADR-0060) — a fact the Machine
    // wrote, not an injection. Otherwise the seat has no limit of its own and shares the pod's.
    ...(split.user ? { resources: split.user } : {}),
  });

  /** The pod's sidecar list (`sandboxSidecars`), with the User Container's image resolved. */
  const sidecarsFor = async (
    refs: ImageRefs,
    keys: string[],
    split: SizeSplit,
    held: HeldImageScope | undefined,
    user?: string,
    effector?: Record<string, unknown>,
    dockerd?: Record<string, unknown>,
  ) =>
    sandboxSidecars(
      user !== undefined ? await userSidecar(refs, user, keys, split, held) : undefined,
      effector,
      dockerd,
    );

  /**
   * The Sandbox Effector (ADR-0068), when `jr2 up` placed an Effect there: its
   * container and volumes. Its image is the one the `workspace()` names, resolved like the User
   * Container's (a `file:` context to its built ref), or the Sandbox Image; it runs as that image's
   * own `USER` — the seat rule every jr2 seat follows, ADR-0037's fallback included — hardened.
   */
  const effectorFor = async (
    req: { name: string; effector?: string },
    refs: ImageRefs,
    keys: string[],
    seat: Seat,
    manifest: SandboxEffectorManifest,
    held: HeldImageScope | undefined,
  ) => {
    let image = seat.image;
    let securityContext: Record<string, unknown> = seat.securityContext;
    if (req.effector !== undefined) {
      const named = await resolveSandboxImage(refs, req.effector, held);
      if (named.refusedUser !== undefined) {
        throw new Error(
          `the Sandbox Effector's image "${req.effector}" declares \`USER ${named.refusedUser}\`, which cannot run a jr2 ` +
            "seat: every jr2-owned container is `runAsNonRoot` with no `runAsUser`, so the kubelet needs a NUMERIC " +
            "non-zero uid (ADR-0005). Change the Dockerfile's last `USER` to that uid, then re-run `jr2 up`.",
        );
      }
      image = named.ref;
      securityContext = named.fallbackSeat ? { ...HARDENED, runAsUser: FALLBACK_UID } : HARDENED;
    }
    return {
      container: sandboxEffectorContainer({
        image,
        keys,
        securityContext,
        secretVolume: "effector-secrets",
        keyVolume: "effector-own",
        scratchVolume: "effector-scratch",
        caVolume: "effector-ca",
      }),
      volumes: sandboxEffectorVolumes({ sandbox: req.name, manifest }),
    };
  };

  // The Harness container's env: the instance's passthrough (`harness.env` — e.g. model
  // config) first, then the mechanism-owned vars (the Custodian's URL, the control Stand-in's file
  // and the trust bundles — sandbox-fence.ts), which win on collision. User env/envFrom land on the
  // HARNESS container only (ADR-0013).
  //
  // The gate rides LAST (ADR-0058): the digest of the bearer the Orchestrator derives for THIS
  // Sandbox. A digest because the Agent reads this env; last because a `harness.env` entry of the
  // same name must not be able to choose the Harness's credential.
  const harnessEnv = (
    name: string,
    pod: PodComposition,
    hints: HarnessEnvVar[],
    projectContext: "worktree" | "workspace",
    userContext: string | undefined,
    docker: boolean,
  ): HarnessEnvVar[] => {
    if (!opts.signingKey) throw new Error("kubeSandbox: a Harness needs a signingKey to check its bearer");
    return [
      ...(cfg().env ?? []),
      ...pod.harnessEnv,
      // The CPU hints (ADR-0060) are mechanism: they say what the Size gives, so they win over a
      // `harness.env` entry of the same name.
      ...hints,
      // The Docker daemon's listener (ADR-0085), in a pod with Docker access: not a name of jr2's
      // own, so the Agents' programs get it, and `docker` finds the daemon with no setting.
      ...(docker ? [{ name: "DOCKER_HOST", value: DOCKER_HOST }] : []),
      // How far up the Harness reads an Agent's context files (ADR-0062): the `workspace()`'s
      // word, so no `harness.env` entry chooses it.
      { name: PROJECT_CONTEXT_ENV, value: projectContext },
      // The image user's context folder that this pod mounts read-only from the image (ADR-0062),
      // or "" for none: always set, so no `harness.env` entry names a folder that is not that mount.
      { name: USER_CONTEXT_ENV, value: userContext ?? "" },
      // Where the Harness persists its conversations (ADR-0031) — the volume below, mechanism, so
      // no `harness.env` entry chooses it.
      { name: CONVERSATIONS_DIR_ENV, value: SANDBOX_CONVERSATIONS_DIR },
      { name: "JR2_HARNESS_TOKEN_SHA256", value: harnessTokenDigest(opts.signingKey, name) },
    ];
  };

  const seatFor = async (
    refs: ImageRefs,
    name: string | undefined,
    held: HeldImageScope | undefined,
  ): Promise<Seat> => {
    // ONE resolution, so the ref and the two seat facts can never come off different legs of
    // ADR-0037's chain (images.ts). It is async because a `file:` context is keyed by its content
    // digest, which is a directory walk — the price of the host and the pod agreeing about an
    // image without a path table (ADR-0049).
    const { ref: image, fallbackSeat, refusedUser, userContext } = await resolveSandboxImage(refs, name, held);
    // Fail HERE, before a Secret or a CR exists, on a `USER` the kubelet will refuse (images.ts).
    // The alternative is the worst shape a failure has: the preflight container never starts, so
    // it has no logs, and the whole 120s Ready budget burns before anything is said. The converge
    // already inspected the image, so this is knowable at zero cost — and the message names the
    // edit, because the fix is one line of the caller's own Dockerfile.
    if (refusedUser !== undefined) {
      throw new Error(
        `the Sandbox Image "${name ?? "default"}" declares \`USER ${refusedUser}\`, which cannot run a jr2 seat: ` +
          "every jr2-owned container is `runAsNonRoot` with no `runAsUser`, so the kubelet needs a NUMERIC " +
          "non-zero uid it can check without reading the image (ADR-0005). Change the Dockerfile's last " +
          "`USER` to that uid (e.g. `USER 1000`, or drop the line entirely and jr2 supplies uid 1000 with a " +
          "writable HOME — ADR-0037), then re-run `jr2 up`.",
      );
    }
    // The common case, and the one ADR-0037 is written around: the image chose its `USER` and its
    // `HOME`, and jr2 touches neither — the human who execs in lands in the environment the
    // image's author built, dotfiles included.
    if (!fallbackSeat) {
      return {
        image,
        env: [],
        homeVolume: [],
        homeMount: [],
        securityContext: HARDENED,
        ...(userContext !== undefined ? { userContext } : {}),
      };
    }
    return {
      image,
      env: [{ name: "HOME", value: FALLBACK_HOME }],
      homeVolume: [{ name: "home", emptyDir: {} }],
      homeMount: [{ name: "home", mountPath: FALLBACK_HOME }],
      securityContext: { ...HARDENED, runAsUser: FALLBACK_UID },
    };
  };

  const crFor = async (
    req: {
      name: string;
      runId: string;
      workflow: string;
      path: string;
      image?: string;
      user?: string;
      workGroup?: number;
      userResources?: Size;
      effector?: string;
      assembly?: string;
      projectContext?: "worktree" | "workspace";
      docker?: "rootless" | "rootful";
    },
    refs: ImageRefs,
    repos: FencedRepo[],
    pod: PodComposition,
    split: SizeSplit,
    effectorManifest?: SandboxEffectorManifest,
    gitCredentials: readonly string[] = [],
  ) => {
    const placement = cfg().placement;
    // A run under a held Assembly (ADR-0069): an image this map lacks is that case, not a stale
    // deployment, and the failure says so, naming both hashes.
    const current = opts.currentAssembly?.();
    const held: HeldImageScope | undefined =
      req.assembly !== undefined && req.assembly !== current
        ? { runId: req.runId, assembly: req.assembly, current }
        : undefined;
    const seat = await seatFor(refs, req.image, held);
    const keys = repos.map((r) => r.key);
    const effector = effectorManifest ? await effectorFor(req, refs, keys, seat, effectorManifest, held) : undefined;
    const docker = req.docker !== undefined;
    // The daemon's Kit image (ADR-0085): `jr2 up` delivers it and writes it in the map when a
    // registered Machine has Docker access. A map without it is of a converge that saw none.
    if (docker && refs.dockerd === undefined) {
      throw new Error(
        `Sandbox "${req.name}" cannot be provisioned: its Workspace has Docker access, and the image map names no ` +
          "`dockerd` image. `jr2 up` delivers the Docker daemon's Kit image when a registered Machine has Docker " +
          "access: run `jr2 up` again (ADR-0085).",
      );
    }
    const dockerd =
      req.docker !== undefined
        ? dockerdContainer({
            image: refs.dockerd!,
            keys,
            access: req.docker,
            ...(split.dockerd !== undefined ? { resources: split.dockerd } : {}),
          })
        : undefined;
    const sidecars = await sidecarsFor(refs, keys, split, held, req.user, effector?.container, dockerd);
    // The volumes of the containers beside the Harness: the Sandbox Effector's, and Docker's data
    // (ADR-0085), an emptyDir that only the daemon's container mounts: a block device of the guest on
    // jr2's RuntimeClass, where the kernel's overlay works.
    const sidecarVolumes = [
      ...(effector?.volumes ?? []),
      ...(docker ? [{ name: DOCKER_DATA_VOLUME, emptyDir: {} }] : []),
    ];
    // The nodes that hold each cache now, off the Repo watch (ADR-0052): a soft preference, so a
    // watch that has not listed yet costs a clone, never a placement.
    const repoNodes = Object.fromEntries(
      keys.map((key) => [
        key,
        (sandboxes().repo(key)?.status?.nodes ?? []).flatMap((n) => (n.present ? [n.node] : [])),
      ]),
    );
    const marked = markHarnessEnv(
      [
        ...seat.env,
        ...harnessEnv(req.name, pod, cpuHintEnv(), req.projectContext ?? "worktree", seat.userContext, docker),
      ],
      cfg().envFrom ?? [],
    );
    return sandboxCr({
      namespace: ns,
      req,
      seat,
      repos,
      pod,
      split,
      sidecars,
      ...(sidecarVolumes.length ? { sidecarVolumes } : {}),
      repoNodes,
      ...(docker ? { docker } : {}),
      env: marked.env,
      envFrom: marked.envFrom,
      harnessImage: refs.harness,
      gitCredentials,
      ...(placement ? { placement } : {}),
      ...(opts.runtimeClassName ? { runtimeClassName: opts.runtimeClassName } : {}),
      priorityClassName: cfg().priorityClassName ?? PRIORITY_CLASS_SANDBOX,
      shutdownTime: shutdownTime(),
    });
  };

  /** A Sandbox the watch has not listed yet, read from the API server and judged with what the watch
   * holds. */
  const viewOf = async (name: string): Promise<SandboxObject | undefined> => {
    const cr = await kube().get<AgentSandbox>(SANDBOXES, ns, name);
    return cr === undefined ? undefined : sandboxes().view(cr);
  };

  const conditionOf = (sandbox: SandboxObject | undefined, type: string): Condition | undefined =>
    sandbox?.status?.conditions?.find((c) => c.type === type);

  /**
   * This Sandbox's Effector key (ADR-0068): `effectorKey(signing key, <Sandbox name>)`,
   * derived like the Sandbox token, so a re-provision re-applies the same value, and written into a
   * Secret the CR owns, which only the `effector` container mounts.
   */
  const applyEffectorKey = async (name: string, owner: KubeObject): Promise<void> => {
    if (!opts.signingKey) throw new Error("kubeSandbox: a Sandbox Effector needs a signingKey to derive its key");
    const uid = owner.metadata?.uid;
    if (!uid) throw new Error(`Sandbox "${name}": the CR's apply answered with no uid to own its Effector key`);
    await kube().apply(SECRETS, ns, {
      apiVersion: "v1",
      kind: "Secret",
      metadata: {
        name: sandboxEffectorKeySecret(name),
        namespace: ns,
        labels: { "jr2.dev/sandbox": name },
        ownerReferences: [
          {
            apiVersion: SANDBOX_API_VERSION,
            kind: "Sandbox",
            name,
            uid,
            controller: true,
            blockOwnerDeletion: false,
          },
        ],
      },
      type: "Opaque",
      data: { key: Buffer.from(effectorKey(opts.signingKey, name)).toString("base64") },
    });
  };

  /**
   * Every Repo the provision names, resolved to its identity and key — and FENCED (ADR-0051). A
   * per-run url is the run's input; one no `git.credentials` entry admits is refused here, before
   * anything is read or applied, naming the list. A bound url is admitted without a match: it is
   * code the instance typechecked and deployed. Two slots spelling one repository collapse to one
   * CR entry (first spelling, and its base, wins) — one cache, however many slots borrow from it — and the
   * resource is BOUND when any of those slots is the Machine's: a per-run slot alone leaves it on
   * `jr2 gc`'s clock.
   */
  const fencedRepos = (name: string, repos: ProvisionedRepo[]): FencedRepo[] => {
    const byKey = new Map<string, FencedRepo>();
    for (const repo of repos) {
      const { identity, key } = repoIdentity(repo.url);
      if (repo.perRun && !matchCredential(identity, cfg().credentials ?? [])) {
        const entries = (cfg().credentials ?? []).map((c) => c.match).join(", ") || "none";
        throw new Error(
          `Sandbox "${name}" refuses the per-run repo ${repo.url} for slot "${repo.slot}": no git.credentials ` +
            `entry matches "${identity}" (entries: ${entries}). A per-run url can spend the cluster's credential ` +
            "against any host, so jr2.config.ts must admit it by prefix (ADR-0051).",
        );
      }
      const seen = byKey.get(key);
      if (seen === undefined) {
        byKey.set(key, { key, url: repo.url, identity, bound: !repo.perRun, ...(repo.ref ? { base: repo.ref } : {}) });
      } else seen.bound ||= !repo.perRun;
    }
    return [...byKey.values()];
  };

  /**
   * The push Secrets a Sandbox's pushes spend (ADR-0051): for each pushed Repo Slot, the url
   * this provision attaches — static, per-run or `customize()`-bound alike — matched to its
   * `git.credentials` entry (longest prefix, the attach match), and that entry's Secret as `jr2 up`
   * wrote it (`git-push.json`: names only). Refused with the fix, by the same rule `jr2 up` applies
   * to a static Binding: no entry, a local path or `git://`, `http://`, an entry whose credentials
   * the url's scheme cannot spend or that `jr2 up` placed none for, `sign` with no `sign` field, an
   * unsigned squash on an entry with neither `sign` nor `committer`.
   */
  const gitCredentialsFor = async (
    name: string,
    repos: readonly ProvisionedRepo[],
    pushes: ReadonlyArray<{ slot: string; sign: boolean; squash?: true }>,
  ): Promise<{ names: string[]; tokens: PushToken[] }> => {
    if (pushes.length === 0) return { names: [], tokens: [] };
    const manifest = await readGitPushManifest(join(heldDir, GIT_PUSH_MANIFEST_KEY));
    const names: string[] = [];
    const tokens: PushToken[] = [];
    for (const { slot, sign, squash } of pushes) {
      const repo = repos.find((r) => r.slot === slot);
      if (repo === undefined) {
        throw new Error(
          `Sandbox "${name}" cannot be provisioned: its Workspace pushes Repo Slot "${slot}", which this ` +
            "provision does not attach",
        );
      }
      const at = `Sandbox "${name}" refuses the push of Repo Slot "${slot}" (${repo.url})`;
      const out = placedPushRefusal(
        { at, url: repo.url, sign, squash: squash === true },
        cfg().credentials ?? [],
        manifest,
      );
      if ("refusal" in out) throw new Error(out.refusal);
      if (!names.includes(out.entry.secret)) names.push(out.entry.secret);
      // A push over https spends the entry's token, which the Custodian holds (ADR-0068).
      const https = /^https:\/\//i.test(repo.url) ? httpHostOf(repo.url) : undefined;
      if (https !== undefined) tokens.push({ secret: out.entry.secret, ...https });
    }
    return { names, tokens };
  };

  /**
   * What the Repo readiness gate will hold this Sandbox's Ready on, and what an attach reads afterwards
   * (ADR-0051). `Ready` with reason `RepoCloneFailed` is terminal for the provision — the cache
   * agent could not clone onto the node the pod landed on, and the reason names it — so the wait
   * fails on it by name rather than burning the budget. `ReposFresh=False` is the other verdict:
   * the caches are there but a fetch since this CR asked failed, so the attach proceeds STALE and
   * says so. Remembered per name until the Sandbox is destroyed, because the attach is a separate
   * call. The cache agent sets that verdict once per pod and keeps it, so a provision re-run on
   * snapshot restore reads the same one — unless the pod was replaced, which is the lease's news.
   */
  const staleByName = new Map<string, string>();

  /** The Harness's `POST /attach` (ADR-0063), re-sent while it demonstrably never reached the
   * Harness. Idempotent on the Harness's side (every step guarded, calls serialized), so a re-send
   * after a request that DID land is harmless too — but only a transport failure is retried: an
   * answer is an answer. A 202 is the Harness's word that the attach still runs (a cold attach
   * gets its large files, ADR-0053), and the same body is sent again to wait on it. Each try's
   * connect is bounded (`dialFetch`), and a retry that cost something says so in one routability
   * line (ADR-0042). */
  const postAttach = async (
    name: string,
    endpoint: string,
    body: AttachRequest,
    signal?: AbortSignal,
    pinned?: HarnessPinned,
  ): Promise<AttachResponse> => {
    // The Harness's wire (ADR-0058): its mutual TLS, with no bearer, for a Harness in a Custodian;
    // otherwise the bearer, through the old Custodian.
    if (!pinned && !opts.signingKey) {
      throw new Error("kubeSandbox: the attach needs a signingKey for the Harness bearer");
    }
    const wire = harnessTransport(
      endpoint,
      pinned
        ? { pinned, ...(opts.harnessFetch ? { fetch: opts.harnessFetch } : {}) }
        : { token: harnessToken(opts.signingKey!, name) },
      harnessFetch,
    );
    const url = new URL("/attach", wire.baseUrl).toString();
    const headers = { "content-type": "application/json", ...wire.auth };
    const startedAt = Date.now();
    // The routability line's duration is on the monotonic clock: a step of the wall clock must not
    // make it negative (ADR-0042).
    const startedMono = performance.now();
    // The window for a Harness that does not answer, counted again after each answer.
    let until = startedAt + attachWindowMs;
    let reached = false;
    let backoff = 250;
    let attempts = 0;
    let lastCode = "?";
    for (;;) {
      attempts += 1;
      let res: Response;
      try {
        res = await wire.fetch(url, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          ...(signal ? { signal } : {}),
        });
      } catch (err) {
        // The caller gave up (the Sandbox was lost under the attach): its reason, never a retry.
        if (signal?.aborted) throw err;
        // A refused key is refused on each retry (ADR-0058): a fault now, not a wait.
        if (isKeyRefusal(err)) {
          throw new Error(`Sandbox "${name}": the attach was refused on its key: ${transportDetail(err)} (ADR-0058)`, {
            cause: err,
          });
        }
        // Ready is not routable (ADR-0042): the EndpointSlice behind the Service is programmed after
        // the pod passes its probe, and the attach is now the first thing that dials it. After an
        // answer, a fault is a Harness that restarted: the next request attaches again.
        lastCode = transportCode(err);
        if (Date.now() >= until) {
          // Say which: a Harness that answered before and is now lost, a request that provably
          // never connected, or one that may have reached the Harness and then heard nothing (the
          // idle bound, ADR-0042) or lost its connection.
          throw new Error(
            reached
              ? `Sandbox "${name}": the attach lost its Harness at ${endpoint}: ${transportDetail(err)}`
              : neverDelivered(err)
                ? `Sandbox "${name}": the attach never reached its Harness at ${endpoint}: ${transportDetail(err)}`
                : `Sandbox "${name}": the attach got no answer from its Harness at ${endpoint}: ${transportDetail(err)}`,
          );
        }
        await sleep(backoff, signal);
        backoff = Math.min(backoff * 2, 5_000);
        continue;
      }
      if (!reached && attempts > 1)
        log(routabilityLine("attach", url, attempts, Math.round(performance.now() - startedMono), lastCode));
      reached = true;
      until = Date.now() + attachWindowMs;
      backoff = 250;
      let text: string;
      try {
        text = await res.text();
      } catch (err) {
        if (signal?.aborted) throw err;
        throw new Error(
          `Sandbox "${name}": the attach reached its Harness at ${endpoint} and its answer broke off: ${transportDetail(err)}`,
        );
      }
      // 202: the attach still runs, past one poll's wait (a cold attach gets its large files,
      // ADR-0053). The same body again waits on it, so no request waits as long as the idle bound.
      if (res.status === 202) continue;
      if (res.ok) return JSON.parse(text) as AttachResponse;
      // The Harness's own words: the slot, the step, and git's stderr.
      let error = text;
      try {
        error = (JSON.parse(text) as AttachError).error ?? text;
      } catch {
        // not an AttachError: the raw body is the most there is
      }
      throw new Error(`Sandbox "${name}": the attach failed (${res.status}): ${error}`);
    }
  };

  /**
   * A wait, as watch events (ADR-0063): every change of this Sandbox, of its pod or of a Repo it mounts is
   * judged as it lands. `judge` answers a result, throws a named failure, or answers undefined to
   * keep waiting. `budget`, when given, is a timer re-read after every judgement, because the Repo
   * budget replaces the pod's the moment the gate holds the Sandbox on its Repos; without one
   * the wait has no deadline (ADR-0064's `placing`). `signal` ends it early, rejecting with its
   * reason.
   */
  const waitFor = <T>(
    name: string,
    judge: (sandbox: SandboxObject | undefined) => T | undefined,
    budget?: () => { deadline: number; expire: (last: SandboxObject | undefined) => Error },
    signal?: AbortSignal,
  ): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      let settled = false;
      let last: SandboxObject | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsubscribe();
        signal?.removeEventListener("abort", onAbort);
        fn();
      };
      const onAbort = () => finish(() => reject(signal!.reason));
      const arm = () => {
        if (!budget) return;
        clearTimeout(timer);
        const { deadline, expire } = budget();
        timer = setTimeout(() => finish(() => reject(expire(last))), Math.max(0, deadline - Date.now()));
      };
      const unsubscribe = sandboxes().subscribe(name, (sandbox) => {
        last = sandbox;
        try {
          const out = judge(sandbox);
          if (out !== undefined) return finish(() => resolve(out));
        } catch (err) {
          return finish(() => reject(err));
        }
        arm();
      });
      arm();
      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });
    });

  /**
   * A Sandbox judged Lost, or one the watch saw and then lost, fails the wait at once and
   * by name (ADR-0021): it never comes back. `seen` is the caller's: a wait that began with the
   * write may hear nothing before the watch lists the new CR, and that is not a deletion.
   */
  const judgeLoss = (name: string, sandbox: SandboxObject | undefined, seen: boolean, doing: string): void => {
    if (sandbox === undefined) {
      if (seen) throw new Error(`Sandbox "${name}" was deleted while it ${doing} (ADR-0021)`);
      return;
    }
    const lost = lossOf(sandbox);
    if (lost) {
      throw new Error(
        `Sandbox "${name}" is Lost while it ${doing}: ${lost.reason}: ${lost.message} — a Sandbox has one pod ` +
          "for its life, and jr2's admission policy refuses another (ADR-0021)",
      );
    }
  };

  return {
    async place(req, { onWait, signal }) {
      // Docker access needs a Sandbox on a kernel of its own (ADR-0085): the daemon's container is
      // privileged, which on the node's kernel is root on the node. `jr2 up` refuses such a Machine in
      // the node's-kernel case; this second guard refuses one that a defect lets past it, before
      // anything is written, and never gives the Workspace less in silence.
      if (req.docker !== undefined && !opts.runtimeClassName) {
        throw new Error(
          `Sandbox "${req.name}" cannot be provisioned: its Workspace has Docker access ("${req.docker}"), and this ` +
            "Instance's Isolation case is the node's kernel: no Sandbox node has jr2's Kata, so a Sandbox has no " +
            "kernel of its own, and the Docker daemon's privileged container would be root on the node. Run the " +
            'Instance on nodes with KVM, or set `docker: "none"` on the `workspace()` (ADR-0085).',
        );
      }
      // The credentials fence first: a refused url costs nothing — no map read, no Secret, no CR.
      const repos = fencedRepos(req.name, req.repos);
      // The Size next (ADR-0060), for the same price: the Machine's, then the Instance default, then
      // the kit's, split inside the pod — or refused before anything exists. `jr2 up` makes the
      // same refusal at the converge; this one covers a Machine it never walked.
      let split: SizeSplit;
      try {
        split = splitSize(resolveSize(req.resources, cfg().defaultSize), req.userResources, req.dockerResources);
      } catch (err) {
        throw new Error(`Sandbox "${req.name}" cannot be provisioned: ${(err as Error).message}`);
      }
      if (opts.repos === undefined) {
        throw new Error(
          `Sandbox "${req.name}" cannot be provisioned: this port has no Repo-resource port (ADR-0051). The ` +
            "Repo readiness gate holds a Sandbox's Ready until every Repo it names exists as a resource, and creating " +
            "them is this provision's job — build the port with `repos: kubeRepos(...)`.",
        );
      }
      // Read PER PROVISION, and next (ADR-0038). Not hoisted into `kubeSandbox()`: a boot-time
      // read would freeze the map for the process lifetime, which is precisely the Deployment-env
      // behavior the ConfigMap mount was chosen over — the point of the mount is that a `jr2 up`
      // reaches future Sandboxes without rolling the Orchestrator. Reading before the Secret apply
      // also means an unknown image name costs nothing: no Secret, no CR, nothing to clean up.
      const refs = await readImageRefs(imagesPath);
      // The same stance for what the Custodian holds (ADR-0059): `jr2 up` placed it host-side,
      // where `.env` exists, per Workspace — the one its workflow and its route name — and this
      // process reads that pod's manifest, never its own config, whose `.env` values are absent
      // in-cluster. A Workspace `jr2 up` never walked has none, and is refused by name.
      const pod = workspaceHeldPod({ workflow: req.workflow, route: req.route });
      const placed = await readHeldManifest(join(heldDir, heldManifestKey(pod)));
      // The Sandbox Effector (ADR-0068): present when `jr2 up` placed an Effect of this Workspace
      // there, and declared it in the pod's manifest beside the Held one; absent otherwise.
      const effectorManifest = await readSandboxEffectorManifest(join(heldDir, effectorManifestKey(pod)));
      // Its pushes' credentials (ADR-0051): each pushed slot's url, as this run binds it, is
      // matched against the fence, and the entry's push Secret is named on the CR — or the push is
      // refused here, before anything is written, as a per-run url outside the fence is.
      const { names: gitCredentials, tokens } = await gitCredentialsFor(
        req.name,
        req.repos,
        effectorManifest?.pushes ?? [],
      );
      // No Fence: refused here, as the refusals above, before anything is written (ADR-0084).
      // `jr2 up` claims no range when the current Assembly composes no Harness pod, and deletes the
      // Custodian when none is left; a held run's next Sandbox then has no slot to go on.
      if (fence === undefined) {
        throw new Error(
          `Sandbox "${req.name}" cannot be provisioned: this Orchestrator has no Fence (ADR-0084), so the ` +
            "Sandbox would have an address on the cluster's network. `jr2 up` installs the Custodian and " +
            "claims a VLAN range only while the current Assembly composes a Harness pod: run `jr2 up` " +
            "again with a config whose workflows compose a Sandbox",
        );
      }
      // The Custodian holds each push's token toward its url's host (ADR-0068).
      let manifest: HeldManifest;
      try {
        manifest = withPushTokens(placed, tokens, fence.ranges);
      } catch (err) {
        throw new Error(`Sandbox "${req.name}" cannot be provisioned: ${(err as Error).message}`);
      }
      // A slot last (ADR-0084): each refusal above costs no slot. The Sandbox keeps it for its life;
      // its CR names it, so a provision again takes the same one.
      const allocated = await slots();
      // A Sandbox that is watched has a CR that names its slot: the watch gives that slot back.
      // Otherwise this take gives a slot that no CR names until the apply below is sent, and a
      // failure before that gives it back here. The `destroy` of the Workspace's end cannot do it
      // when the API server cannot be reached, and nothing else would.
      const fresh = !watched.has(req.name);
      const slot = await allocated.take(req.name);
      let cr: Awaited<ReturnType<typeof crFor>>;
      try {
        const composition: PodComposition = fenceComposition(manifest, {
          sandbox: req.name,
          slot,
          ranges: fence.ranges,
          ...(req.secrets?.length ? { granted: req.secrets } : {}),
          caBundle: cfg().caBundle === true,
        });
        cr = await crFor(req, refs, repos, composition, split, effectorManifest, gitCredentials);

        // The Repo resources, BEFORE the CR names them (ADR-0051): a bound one already exists from
        // the boot and only its eviction clock moves — this run's spelling never rewrites the spec
        // the boot stated; a per-run one is created here, at its first attach, and every later
        // attach anywhere finds it and restates its credential, so the `git.credentials` fix
        // `repoCloneError` names reaches the cache at the next run. After the image resolution, so
        // a refused image still costs nothing; before the CR and its token Secret, so neither exists
        // for a Sandbox whose Repo could not be recorded.
        for (const { base: _base, ...repo } of repos) {
          await opts.repos.ensure(repo).catch(noOperator(req.name, "Repo"));
        }
      } catch (err) {
        if (fresh) allocated.release(req.name);
        throw err;
      }

      // The watch is started before the write (on first use), and it is level-based: whatever it
      // holds when the wait below subscribes is the first thing judged, so no event about this
      // Sandbox can fall between the write and the wait. Not awaited: an API server that cannot
      // be reached fails the apply below at once, rather than hanging on a list.
      sandboxes();
      // The slot's watch, before the write too: an apply that fails can have written the CR, so
      // its slot is given back when that CR goes, and not before.
      watchSlot(req.name, allocated);
      const applied = await kube().apply(SANDBOXES, ns, cr).catch(noOperator(req.name, "Sandbox"));
      // After the CR: its uid owns them, so they go when it goes. No Service: the Orchestrator
      // reaches the pod's Harness and Effector at its slot's address, through the Custodian (ADR-0084).
      await writeFenceObjects(req.name, applied as unknown as AgentSandbox, slot, manifest, pod);
      if (effectorManifest) await applyEffectorKey(req.name, applied);
      // A provision waits until the rules are live on each node (ADR-0084): a Harness pod that
      // starts before its rules are live is refused by the Custodian.
      await fence.custodian.makeLive(slot, {
        ...(signal ? { signal } : {}),
        timeoutMs: fence.liveTimeoutMs ?? LIVE_WAIT_MS,
      });

      // The wait for a node, with no deadline (ADR-0064): jr2 cannot tell "full now" from "never
      // fits", so a bound is the Machine's `after`. Its reason — the scheduler's, or a quota's
      // refusal of the pod create, which agent-sandbox keeps retrying — is said each time it changes.
      let seen = false;
      let said: PlacingWait | undefined;
      await waitFor<true>(
        req.name,
        (sandbox) => {
          judgeLoss(req.name, sandbox, seen, "waited for a node");
          if (sandbox === undefined) return undefined;
          seen = true;
          // Scheduled, or a pod that is Ready already.
          if (conditionOf(sandbox, "Scheduled")?.status === "True" || sandbox.status?.phase === "Ready") return true;
          const wait = placingWaitOf(sandbox);
          if (wait && (wait.on !== said?.on || wait.message !== said.message)) {
            said = wait;
            onWait(wait);
          }
          return undefined;
        },
        undefined,
        signal,
      );
    },

    async provision(name) {
      // Two budgets from one instant — NOW, the pod scheduled (ADR-0064), so neither is spent on a
      // wait for capacity: the pod's until the watch has seen the pod Ready, the Repos' from the
      // first event that finds the Sandbox held on a Repo reason — which the gate reports only
      // once the pod IS Ready, so the preflight has already passed and what remains is a clone or a
      // fetch on the node. Sticky: a pod that came up once is not a pod that will never come up,
      // whatever it does afterwards.
      const at = Date.now();
      let held = false;
      return waitFor(
        name,
        (sandbox) => {
          // The pod was placed, so the watch has held this Sandbox: absent now is deleted.
          judgeLoss(name, sandbox, true, "provisioned");
          const status = sandbox?.status;
          const ready = conditionOf(sandbox, "Ready");
          if (status?.phase !== "Ready") {
            // A container the kubelet will never start (ADR-0063): no log, no termination — its
            // waiting reason, off the pod, is the only evidence. Named at once.
            const fault = waitingFault(name, status?.waiting);
            if (fault) throw new Error(fault);
          }
          // Terminal for THIS provision: the cache agent tried to clone onto the pod's node and git
          // refused. The cache agent's message carries the key, the node, and git's own words; the
          // agent keeps retrying on its own, so `jr2 status` will show the same error until it is fixed.
          if (status?.phase !== "Ready" && ready?.reason === REPO_CLONE_FAILED) {
            throw new Error(repoCloneError(name, ready.message ?? ready.reason));
          }
          // A Harness that keeps dying before it is ever Ready (ADR-0063): the kubelet's reason and
          // exit code, off the pod, instead of the rest of the budget.
          const harness = status?.containers?.harness;
          if (status?.phase !== "Ready" && (harness?.restartCount ?? 0) >= CRASH_LOOP_RESTARTS) {
            throw new Error(crashLoopError(name, harness!));
          }
          // A Sandbox Effector that ended before the pod was ever Ready (ADR-0068): it ends only
          // for a start it cannot serve — a node whose kernel cannot confine a credentialed
          // command's child, a mount it cannot read — and says so in its termination message,
          // which no retry mends. Named at once, before any Turn.
          const effector = status?.containers?.effector?.lastTerminated;
          if (status?.phase !== "Ready" && effector !== undefined) throw new Error(effectorStartError(name, effector));
          // A Docker daemon that ended before the pod was ever Ready (ADR-0085): one that cannot start —
          // a Docker that refuses its listener, a guest that refuses its namespaces — says why in its
          // termination message, and the provision names it at once, before any Turn.
          const dockerd = status?.containers?.[DOCKERD_CONTAINER]?.lastTerminated;
          if (status?.phase !== "Ready" && dockerd !== undefined) throw new Error(dockerdStartError(name, dockerd));
          if (ready?.reason !== undefined && REPO_HELD.has(ready.reason)) held = true;
          if (status?.phase !== "Ready") return undefined;
          // Rootless Docker access keeps ADR-0076's guarantee only when no other container of the pod
          // runs as a uid of the daemon: its own, or one of its subordinate range (ADR-0085). A registry image's `USER` is not read, so each uid is
          // the kubelet's word in the pod's status, which the Pod watch reads; a uid that it does not
          // report is never taken for another. A rootful daemon runs as root, so the other uids change
          // nothing there.
          if (dockerdAccessOf(sandbox) === "rootless") {
            const fault = dockerUidFault(name, podContainersOf(sandbox), status.containers);
            if (fault) throw new Error(fault);
          }
          // Only `phase: Ready` means serving (ADR-0001). The address is the slot's, which the CR
          // names (ADR-0084).
          const endpoint = endpointOf(sandbox);
          if (!endpoint) throw new Error(`Sandbox "${name}" is Ready but names no Fence slot`);
          // Freshness degrades, absence does not (ADR-0051): Ready with `ReposFresh=False` is a
          // Sandbox whose caches exist but could not be fetched since it asked. Remembered for the
          // attach, which is where a slot can be named; forgotten when the caches are fresh.
          const fresh = conditionOf(sandbox, "ReposFresh");
          if (fresh?.status === "False" && fresh.message) staleByName.set(name, fresh.message);
          else staleByName.delete(name);
          return { endpoint };
        },
        () => ({
          deadline: at + (held ? repoTimeoutMs : readyTimeoutMs),
          // A Sandbox the gate held on its Repos ran out the Repo budget: the pod is up and the
          // preflight passed, so the hint about the image would be a lie. What is true is the
          // cache agent's own verdict — which Repo, on which node — and that it is still at it.
          expire: (last) =>
            new Error(
              held
                ? repoWaitError(name, repoTimeoutMs, conditionOf(last, "Ready"))
                : notReadyError(name, last, readyTimeoutMs),
            ),
        }),
      );
    },

    async attach(req, opts) {
      // The Harness's own route (ADR-0063): the same bearer as every Harness call (ADR-0058), and
      // the Repo's identity and cache key resolved HERE, so the cache the Harness clones from is
      // the one the pod mounts, by construction (ADR-0051). The address is the Sandbox's
      // own, off the watch — the one provision just waited on, or a restore's first list — or the
      // API server's, for one the watch has not listed yet.
      const sandbox = sandboxes().get(req.name) ?? (await viewOf(req.name));
      const endpoint = endpointOf(sandbox);
      if (!endpoint) throw new Error(`Sandbox "${req.name}" has no endpoint to attach through — is it gone?`);
      if (req.repos.length === 0) {
        throw new Error(
          "the attach names no Repo Slot — nothing to attach (a Workspace with no Repo Slot skips the attach, ADR-0051)",
        );
      }
      const body: AttachRequest = {
        slots: req.repos.map((r) => {
          const { identity, key } = repoIdentity(r.url);
          return { slot: r.slot, url: r.url, identity, key, ...(r.ref !== undefined ? { ref: r.ref } : {}) };
        }),
      };
      const { repos, bases } = await postAttach(req.name, endpoint, body, opts?.signal, opts?.harness);
      const stale = staleSlots(req.repos, staleByName.get(req.name));
      return { repos, bases, ...(stale ? { stale } : {}) };
    },

    leaseIntervalMs,

    async renew(name) {
      // A write, and only that (ADR-0021): the CR's `shutdownTime`, which agent-sandbox deletes the
      // Sandbox at (ADR-0001), and the hold mark, written again so a restored run's Lease marks the
      // Sandbox `held`. A change of the CR's spec, not of the pod. What the workspace IS comes from
      // the watch, never from this answer.
      await kube().patch(SANDBOXES, ns, name, {
        metadata: { annotations: { [ANNOTATION_HOLD]: HOLD_HELD } },
        spec: { shutdownTime: shutdownTime() },
      });
    },

    async releaseHold(name) {
      // The Lease stopped for good (ADR-0021): no run holds this Sandbox now, and `jr2 workspace rm`
      // may remove it. A write, and only that.
      await kube().patch(SANDBOXES, ns, name, { metadata: { annotations: { [ANNOTATION_HOLD]: HOLD_RELEASED } } });
    },

    async releaseRun(runId) {
      // A restore ended this run without hosting it (ADR-0021): no Lease runs, so each of its
      // Sandboxes gets the mark here. The list is the cluster's, not the watch's cache, which may
      // not have listed yet at boot.
      const list = await kube().list<AgentSandbox>(SANDBOXES, ns, { labelSelector: `${LABEL_SANDBOX_RUN}=${runId}` });
      await Promise.all(
        list.items.flatMap((sb) => {
          const name = sb.metadata?.name;
          return name
            ? [kube().patch(SANDBOXES, ns, name, { metadata: { annotations: { [ANNOTATION_HOLD]: HOLD_RELEASED } } })]
            : [];
        }),
      );
    },

    continuity(name, listener) {
      // The watch's word on this name (ADR-0063): the first list, then every event. A dropped
      // watch says nothing, so this says nothing either — unknown is never loss.
      return sandboxes().subscribe(name, (sandbox) => listener(continuityOf(sandbox)));
    },

    harnessRestarts(name, listener) {
      // The same watch (ADR-0021): the Harness container's restarts and its last end, off its pod.
      // A name the watch does not hold says nothing — that is Continuity's news, or the Instance
      // Harness, which is not a Sandbox.
      return sandboxes().subscribe(name, (sandbox) => {
        const harness = sandbox?.status?.containers?.harness;
        if (sandbox === undefined) return;
        listener({
          restartCount: harness?.restartCount ?? 0,
          ...(harness?.lastTerminated ? { lastTerminated: harness.lastTerminated } : {}),
        });
      });
    },

    async memoryFault(name, since) {
      // Only a Sandbox the watch knows: the Instance Harness is a StatefulSet, not a Sandbox, and
      // waiting on a name that will never appear would only delay its fault (ADR-0031).
      if (!sandboxes().get(name)) return undefined;
      const judge = (sandbox: SandboxObject | undefined) => memoryFaultOf(sandbox, since);
      const now = judge(sandboxes().get(name));
      if (now !== undefined) return now;
      // The kubelet's word can trail the Harness's restart; give it a moment, then call it lost.
      return waitFor<MemoryKill>(name, judge, () => ({
        deadline: Date.now() + MEMORY_FAULT_GRACE_MS,
        expire: () => new Error("no memory kill"),
      })).catch(() => undefined);
    },

    async destroy(name) {
      staleByName.delete(name);
      // The token Secret is the CR's child from birth, so deleting the CR reaps it (ADR-0001).
      await kube().delete(SANDBOXES, ns, name, { foreground: true });
      // A retry of the same invoke id takes the same name, and the pod takes it too: a new Sandbox
      // must not find the old pod on its way out, and read `Lost` (ADR-0075). So the wait is
      // for the pod as well: foreground keeps the CR until the pod is gone. Bounded: a stuck finalizer
      // is the cluster's to report, and the run does not wait on it for ever.
      for (let i = 0; i < 120; i++) {
        if (
          (await kube()
            .get<SandboxObject>(SANDBOXES, ns, name)
            .catch(() => undefined)) === undefined
        ) {
          // The CR and its pod are gone: the slot waits its 2 minutes, then may be given again.
          if (allocator !== undefined) (await allocator.catch(() => undefined))?.release(name);
          watched.get(name)?.stop();
          watched.delete(name);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    },

    async fenceNode(slot) {
      if (fence === undefined) return undefined;
      const name = (await slots()).holder(slot);
      if (name === undefined) return undefined;
      const sandbox = sandboxes().get(name) ?? (await viewOf(name));
      return slotOfCr(sandbox) === slot ? sandbox?.status?.node : undefined;
    },

    async fenceEffector(name) {
      if (fence === undefined) return undefined;
      const sandbox = sandboxes().get(name) ?? (await viewOf(name));
      const slot = slotOfCr(sandbox);
      return slot === undefined
        ? undefined
        : `${fenceSlotAddress(fence.ranges, fence.range, slot)}:${SANDBOX_EFFECTOR_PORT}`;
    },
  };
}

/** A Sandbox as Continuity (ADR-0021): gone, or present — and Lost, when its pod is gone or ended. */
function continuityOf(sandbox: SandboxObject | undefined): Continuity {
  if (!sandbox) return { present: false };
  const lost = lossOf(sandbox);
  return lost ? { present: true, lost } : { present: true };
}

/**
 * The verdict that this Sandbox's one pod is gone or terminal (ADR-0021): phase `Lost`, with the
 * `Lost` condition's reason and the pod's own words. Terminal — jr2's admission policy refuses the
 * Sandbox another pod, so nothing here waits for one.
 */
export function lossOf(sandbox: SandboxObject | undefined): SandboxLoss | undefined {
  if (sandbox?.status?.phase !== "Lost") return undefined;
  const condition = sandbox.status.conditions?.find((c) => c.type === "Lost");
  return {
    reason: condition?.reason || "Lost",
    message: condition?.message || "its pod is gone or ended",
  };
}

/**
 * Why a Sandbox with no node waits (ADR-0064), off its `Scheduled` condition: `False` with
 * `QuotaExceeded` is a ResourceQuota refusing the pod create (agent-sandbox keeps trying), any
 * other `False` the scheduler finding no node. `Unknown` (the scheduler has not looked yet) is no reason at all: most pods are
 * placed in milliseconds, and a wait worth a feed line is one the cluster has explained.
 */
export function placingWaitOf(sandbox: SandboxObject | undefined): PlacingWait | undefined {
  const scheduled = sandbox?.status?.conditions?.find((c) => c.type === "Scheduled");
  if (scheduled?.status !== "False") return undefined;
  return {
    on: scheduled.reason === REASON_QUOTA_EXCEEDED ? "quota" : "node",
    message: scheduled.message || scheduled.reason || "no reason given",
  };
}

/**
 * The memory kill (ADR-0061), or undefined: the Harness container's last run ended
 * `OOMKilled`, at or after `since` (less the skew a node's clock may carry). The prefix is FIXED —
 * `memory limit` — so a Machine, `jr2 status` and the feed can tell a memory kill from a Turn lost
 * to any other restart (ADR-0021) and from a conversation lost (a 404); the limit named is the
 * Harness container's own, the one the kernel enforced. `limit` and `at` ride beside the reason as data: the next Turn's notice is made
 * of them (ADR-0062), and `at` tells two Turns ended by one kill that it was one.
 */
export function memoryFaultOf(sandbox: SandboxObject | undefined, since: Date): MemoryKill | undefined {
  const last = sandbox?.status?.containers?.harness?.lastTerminated;
  if (last?.reason !== OOM_KILLED) return undefined;
  const finished = last.finishedAt === undefined ? NaN : Date.parse(last.finishedAt);
  if (Number.isNaN(finished) || finished < since.getTime() - MEMORY_FAULT_SKEW_MS) return undefined;
  const limit = sandbox?.spec?.resources?.limits?.memory;
  const reason =
    `memory limit (${OOM_KILLED}${limit ? `, limit ${limit}` : ""}): the Workspace's processes passed the ` +
    "Harness container's memory limit and the kernel killed the container, the conversation with it. " +
    "Use fewer workers, or give the Workspace a larger Size (ADR-0060, ADR-0061).";
  return { reason, ...(limit ? { limit } : {}), at: last.finishedAt! };
}

/** The pod volume of one Repo's node cache, and where it lands in the Harness container
 * (ADR-0051). Two halves of one contract with the cache agent, spelled here so the
 * User Container's mounts and the attach's clone source agree with it by construction. */
export const repoVolumeName = (key: string): string => `repo-${key}`;
export const repoMountPath = (key: string): string => `${REPOS_MOUNT}/${key}`;

/** One Repo of a Sandbox as the provision names it, by cache key: the CR entry, plus what its
 * resource records — the identity, and whether a Machine's slot (not only the run's) binds it.
 * `base` is the Binding's base of the first slot that binds it, absent for the Repo's default
 * branch: the Orchestrator's own record of where the node cache reads the Repo's `.lfsconfig`
 * (ADR-0051), never a pod's word. */
type FencedRepo = { key: string; url: string; identity: string; bound: boolean; base?: string };

/** The gate's reason when the cache agent could not clone onto the pod's node
 * (`operator/internal/repogate`) — the one Ready verdict a provision cannot wait out. */
const REPO_CLONE_FAILED = "RepoCloneFailed";

/** The gate's reasons that hold a Sandbox whose containers are Ready on its Repos
 * (`operator/internal/repogate`): the resource not yet seen, or the node's cache
 * agent still cloning or fetching. The wait against them is the Repo budget, not the pod's. */
const REPO_HELD: ReadonlySet<string> = new Set(["RepoMissing", "RepoPending"]);

/**
 * The Repo budget ran out with the gate still holding the Sandbox. The pod is up, so the
 * preflight is not the question; the verdict names the Repo and the node, and the port adds
 * what the cache agent cannot say: the agent is still working, `jr2 status` shows it per node, and
 * the budget is the port's, not the clone's.
 */
function repoWaitError(name: string, budgetMs: number, ready: Condition | undefined): string {
  const verdict = ready?.message ? `${ready.reason ?? "?"}: ${ready.message}` : "no Ready condition reported";
  return (
    `Sandbox "${name}" waited ${Math.round(budgetMs / 60_000)}m for its Repos and the Repo readiness gate still holds it — ` +
    `${verdict} (ADR-0051). The node's cache agent clones a cold node once and fetches before every attach; ` +
    "`jr2 status` reports each Repo per node. Start the run again once the cache is present, or raise " +
    "the port's `repoTimeoutMs` for a repository whose clone outlasts it."
  );
}

/**
 * The fix beside the symptom. The cache agent's message carries the Repo, the node, and git's own
 * words; what it cannot say is that the cache agent keeps retrying, that `jr2 status` reports the
 * same line per node, or where a credential is configured (ADR-0047/0051).
 */
function repoCloneError(name: string, verdict: string): string {
  return (
    `Sandbox "${name}" cannot start: ${verdict} (ADR-0051). The node's cache agent keeps retrying on its own — ` +
    "fix the url or its git.credentials entry (an ssh url needs its deploy key registered with the host, " +
    "ADR-0047), then start the run again; `jr2 status` reports the same error per node until it clears."
  );
}

/**
 * A Harness that never came up (ADR-0063): the kubelet's reason and exit code for its last run,
 * off the pod, and where the rest is — the container's own log. A preflight
 * that passes and a Harness that still dies is a Sandbox Image the floor did not fully prove, or
 * a Harness that ran out of memory on the way up (ADR-0061).
 */
function crashLoopError(name: string, harness: ContainerFacts): string {
  const last = harness.lastTerminated;
  const how = last ? `${last.reason ?? "?"}, exit ${last.exitCode ?? "?"}` : "no reason reported";
  // The Harness's own last words (ADR-0063): its termination message falls back to its last log
  // lines (`FallbackToLogsOnError`, in the template), so the fault quotes them rather than
  // sending the reader to a log a gone pod no longer has. Quoted, never interpreted.
  const words = last?.message?.trim();
  return (
    `Sandbox "${name}" cannot start: its Harness has ended ${harness.restartCount} times before it was ever ` +
    `Ready (last: ${how}).` +
    (words
      ? ` Its last output:\n${words
          .split("\n")
          .map((line) => `  ${line}`)
          .join("\n")}\n`
      : " ") +
    `See its output: \`kubectl logs ${name} -c harness --previous\`` +
    (last?.reason === OOM_KILLED
      ? " — it passed its memory limit, so give the Workspace a larger Size (ADR-0060)."
      : ".")
  );
}

/** A Sandbox Effector that could not start, in its own words (its termination message). */
function effectorStartError(name: string, last: Termination): string {
  const words = last.message?.trim();
  return (
    `Sandbox "${name}" cannot start: its Sandbox Effector ended before the pod was Ready ` +
    `(${last.reason ?? "?"}, exit ${last.exitCode ?? "?"})` +
    (words ? `: ${words}` : "") +
    ` — see \`kubectl logs ${name} -c effector --previous\` (ADR-0068)`
  );
}

/** A Docker daemon that could not start, in its own words (its termination message: its last log
 * lines, ADR-0085). */
function dockerdStartError(name: string, last: Termination): string {
  const words = last.message?.trim();
  return (
    `Sandbox "${name}" cannot start: its Docker daemon ended before the pod was Ready ` +
    `(${last.reason ?? "?"}, exit ${last.exitCode ?? "?"})` +
    (words
      ? `. Its last output:\n${words
          .split("\n")
          .map((line) => `  ${line}`)
          .join("\n")}\n`
      : " — ") +
    `see \`kubectl logs ${name} -c ${DOCKERD_CONTAINER} --previous\` (ADR-0085)`
  );
}

/** The Docker access of the Sandbox's pod, from the Docker daemon's container in its pod template
 * (ADR-0085): its one argument. Undefined when the pod has no such container. A container with no
 * argument is the rootless one, which the start script runs by default. */
export function dockerdAccessOf(sandbox: SandboxObject | undefined): "rootless" | "rootful" | undefined {
  const dockerd = sandbox?.spec?.containers?.find((c) => c.name === DOCKERD_CONTAINER);
  if (dockerd === undefined) return undefined;
  return dockerd.args?.[0] === "rootful" ? "rootful" : "rootless";
}

/** The containers of the Sandbox's pod template, init containers left out: the Harness, then each
 * container beside it in order. */
export function podContainersOf(sandbox: SandboxObject | undefined): string[] {
  return (sandbox?.spec?.containers ?? []).map((c) => c.name);
}

/**
 * The provision's verdict on the uids of a pod with rootless Docker access (ADR-0085), or undefined
 * when it may serve. `containers` are the containers of the pod template; each one but the
 * daemon's must run as a uid that is not the daemon's ({@link isDockerdUid}: its own uid, or one of
 * its subordinate range): root in a container of the daemon is its own uid in the guest, and holds
 * each capability over a file of each uid of the range. `facts` are the Pod watch's facts of each
 * container by name, its uid among them. With no uid reported for one, jr2 cannot tell, and a fact
 * that it cannot read is never taken for a different uid.
 */
export function dockerUidFault(
  name: string,
  containers: readonly string[],
  facts: Readonly<Record<string, { uid?: number }>> | undefined,
): string | undefined {
  const others = containers.filter((c) => c !== DOCKERD_CONTAINER);
  const uidOf = (c: string): number | undefined => facts?.[c]?.uid;
  const unread = others.filter((c) => uidOf(c) === undefined);
  if (unread.length > 0) {
    return (
      `Sandbox "${name}" cannot serve its Workspace's Docker access: the pod's status gives no uid for its ` +
      `container${unread.length === 1 ? "" : "s"} ${unread.map((c) => `"${c}"`).join(", ")} ` +
      "(`status.containerStatuses[].user.linux.uid`), so jr2 cannot see that no container runs as a uid of the " +
      `Docker daemon (${DOCKERD_UIDS_TEXT}). The kubelet reports it for a pod on jr2's RuntimeClass; a cluster ` +
      "whose kubelet or container runtime reports none cannot give a Workspace Docker access (ADR-0085)."
    );
  }
  const same = others.filter((c) => isDockerdUid(uidOf(c)!));
  if (same.length === 0) return undefined;
  const one = same.length === 1;
  return (
    `Sandbox "${name}" cannot serve its Workspace's Docker access: its container${one ? "" : "s"} ` +
    `${same.map((c) => `"${c}" (uid ${uidOf(c)})`).join(", ")} run${one ? "s" : ""} as a uid of the Docker daemon ` +
    `(${DOCKERD_UIDS_TEXT}), so root in a container of the daemon could read and change the files of ` +
    `${one ? "that container" : "those containers"} on a volume that they share. Give ${one ? "that container's image" : "each such image"} ` +
    "a `USER` that is not one of these uids (ADR-0085)."
  );
}

/**
 * The provision's verdict on a waiting container, or undefined to keep waiting (ADR-0063). Init
 * containers come first in the list, and they run first: the `preflight` step runs the Sandbox
 * Image before the Harness container exists, so that is where a root image dies.
 */
function waitingFault(name: string, waiting: ContainerWaiting[] | undefined): string | undefined {
  for (const w of waiting ?? []) {
    if (w.reason === ROOT_IMAGE_REASON && w.message && ROOT_IMAGE_MESSAGE.test(w.message)) {
      return rootImageError(name, `container "${w.container}": ${w.message}`);
    }
    if (w.reason !== undefined && TERMINAL_WAITING.has(w.reason)) {
      return `Sandbox "${name}" cannot start: container "${w.container}" ${w.reason}${w.message ? `: ${w.message}` : ""}`;
    }
  }
  return undefined;
}

/**
 * The fix, not the symptom. The kubelet's message says what it refused; it cannot say that the
 * image is a Sandbox Image, that jr2 declined to patch a uid onto it, or where the one-line edit
 * goes. Only a brought ref reaches here: a built image's USER was judged at converge, and one that
 * declares none gets the uid fallback.
 */
function rootImageError(name: string, fault: string): string {
  return (
    `Sandbox "${name}" cannot start: its image runs as ROOT, and every jr2-owned seat is hardened ` +
    `with runAsNonRoot (ADR-0005). The kubelet refused it — ${fault}\n` +
    `  - the fix is one line in the image: a NUMERIC non-root \`USER <uid>\` (e.g. \`USER 1000\`)\n` +
    `  - numeric because the kubelet does not read the image's /etc/passwd, so \`USER app\` is ` +
    `refused too — it cannot prove that name is non-root\n` +
    `  - jr2 does not supply a uid for a brought registry ref: it is never inspected and never ` +
    `modified, which is what "bring your own image" means (ADR-0037). Only an image jr2 BUILDS, ` +
    `and only one that declares no USER at all, gets the uid-${FALLBACK_UID} fallback.`
  );
}

/**
 * The pod budget ran out. The most likely cause is an image that misses ADR-0037's floor, and that
 * failure is an INIT container's — invisible in the phase alone. A musl or git-less base dies
 * INSIDE the preflight, on jr2's own message; a root image never starts it. The budget starts once
 * the pod is scheduled (ADR-0064), so the scheduler is never the answer here.
 */
function notReadyError(name: string, last: SandboxObject | undefined, timeoutMs: number): string {
  const said = (c: Condition | undefined) => (c?.message ? `${c.reason ?? "?"}: ${c.message}` : undefined);
  const ready = said(last?.status?.conditions?.find((c) => c.type === "Ready"));
  // A pod that the kubelet never got a sandbox for (ADR-0063, ADR-0085): no container started, so
  // the image is not the question. The pod's status cannot tell the two causes apart: the kubelet
  // waits on a volume of the pod (`FailedMount`) before it asks the runtime, or the runtime failed to
  // make the sandbox (`FailedCreatePodSandBox`; on jr2's Kata, a guest that did not start, which the
  // kubelet tries again). Only the pod's events name which, so the words name both and point there.
  const started = last?.status?.conditions?.find((c) => c.type === "ReadyToStartContainers");
  if (started?.status === "False") {
    return (
      `Sandbox "${name}" never reached Ready (last phase: ${last?.status?.phase ?? "absent"}) — the kubelet ` +
      `got no sandbox for its pod in ${Math.round(timeoutMs / 1000)} s: it waits on a volume of the pod ` +
      `(FailedMount), or the container runtime failed to make the sandbox (FailedCreatePodSandBox; on jr2's ` +
      `Kata, the guest that holds the pod did not start, ADR-0085); the pod's events name which: ` +
      `\`kubectl describe pod ${name}\`` +
      (ready ? `\n  its Ready condition says: ${ready}` : "")
    );
  }
  // Routine waits (the init step still running) say nothing; anything else is what the kubelet
  // was stuck on — a failing pull, a config error.
  const stuck = (last?.status?.waiting ?? [])
    .filter((w) => w.reason && w.reason !== "PodInitializing" && w.reason !== "ContainerCreating")
    .map((w) => `\n  container "${w.container}" is waiting: ${w.reason}${w.message ? `: ${w.message}` : ""}`)
    .join("");
  return (
    `Sandbox "${name}" never reached Ready (last phase: ${last?.status?.phase ?? "absent"}) — if its ` +
    "Sandbox Image is new, check the preflight: `kubectl logs " +
    name +
    " -c preflight` (ADR-0037's floor: glibc, git, a writable HOME, a numeric non-root USER — an image " +
    "that runs as root never starts it, and `kubectl describe pod` says so)." +
    stuck +
    (ready ? `\n  its Ready condition says: ${ready}` : "")
  );
}

/**
 * The `ReposFresh=False` message, keyed back to SLOTS for the attach's `stale`. The cache agent
 * writes one clause per stale Repo — `Repo "<key>" on node <n> is stale: <error>` — joined by
 * `; `; each slot whose key a clause names gets that clause. A message that names no key at all
 * lands on every slot: a verdict with no address is still a verdict.
 */
function staleSlots(
  repos: Array<{ slot: string; url: string }>,
  message: string | undefined,
): Record<string, string> | undefined {
  if (!message) return undefined;
  const byKey = new Map<string, string>();
  for (const clause of message.split("; ")) {
    const key = /^Repo "([^"]+)"/.exec(clause)?.[1];
    if (key !== undefined) byKey.set(key, clause);
  }
  const stale: Record<string, string> = {};
  for (const repo of repos) {
    const clause = byKey.size === 0 ? message : byKey.get(repoIdentity(repo.url).key);
    if (clause !== undefined) stale[repo.slot] = clause;
  }
  return Object.keys(stale).length ? stale : undefined;
}

/** A pause that `signal` ends early, rejecting with its reason. */
const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/**
 * The refusal of a provision on a cluster that does not serve a kind it writes (ADR-0069). The data
 * plane is always wired, but the Repo kind is the operator's to install and the Sandbox kind
 * agent-sandbox's: with none, the API server answers 404 on the first create. `jr2 up` deploys the
 * operator on every converge unless `operator.manage: false`, and installs agent-sandbox when the
 * current Assembly composes a Sandbox (ADR-0019), so the fix names each. Any other error passes
 * through.
 */
function noOperator(sandbox: string, kind: "Repo" | "Sandbox"): (err: unknown) => never {
  return (err) => {
    if (!isNotFound(err)) throw err;
    throw new Error(
      kind === "Repo"
        ? `Sandbox "${sandbox}" cannot be provisioned: no operator on this cluster — install it, or remove ` +
            `\`operator.manage: false\` so \`jr2 up\` deploys it (the API server does not serve the Repo kind: ` +
            `${(err as Error).message})`
        : `Sandbox "${sandbox}" cannot be provisioned: no agent-sandbox on this cluster — \`jr2 up\` installs it ` +
            `when a workflow composes a Sandbox (the API server does not serve the Sandbox kind of agents.x-k8s.io: ` +
            `${(err as Error).message})`,
    );
  };
}
