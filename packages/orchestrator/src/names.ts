// The fixed in-namespace object names of a deployed instance (ADR-0019). The namespace is the
// instance's IDENTITY, so names inside it are constants — shared by `jr2 up` (which creates them),
// the CLI transport (which dials them), and the server entrypoint (which consumes them).

/** The orchestrator's Deployment + Service name; the Service targets `ORCHESTRATOR_PORT`. */
export const ORCHESTRATOR_SERVICE = "jr2-orchestrator";
export const ORCHESTRATOR_PORT = 4000;

/** The instance-owned Secret: Instance token + signing key (+ orchestrator-side creds). */
export const INSTANCE_SECRET = "jr2-instance";

/** The Instance Harness's StatefulSet name (ADR-0031): converged by `jr2 up` whenever any Agent
 * definition declares `workspace: "none"`. Doubles as the delivery scope a Menu-only registration
 * records — the name the placement's tokens are signed for (tokens.ts, ADR-0013), which the
 * Custodian holds. The port is the Harness's own listen port (`PORT` default). The pod is on slot 0
 * of the Fence (ADR-0084), and the Orchestrator dials it there, through the Custodian. */
export const INSTANCE_HARNESS_SERVICE = "jr2-instance-harness";
export const INSTANCE_HARNESS_PORT = 8080;

/** The Instance Harness StatefulSet's governing Service (ADR-0031, ADR-0084): headless, and no
 * address routes to it. Its EndpointSlices name the pod's node, which is how the Orchestrator finds
 * the Custodian pod that carries a dial to it. */
export const INSTANCE_HARNESS_PODS_SERVICE = `${INSTANCE_HARNESS_SERVICE}-pods`;

/** The Secret of the Instance Effector's secrets (ADR-0068). `jr2 up` writes it when a registered
 * Machine places an Effect at the Instance, or a Hook needs the Effector (a `mac` verifier, or a
 * kind that declares `posts`). The port is the old Effector's own port, which `jr2 up` still uses. */
export const INSTANCE_EFFECTOR = "jr2-instance-effector";
export const EFFECTOR_PORT = 8082;

/** The Service of the Instance Custodian (ADR-0058, ADR-0068): one pod of one replica, with the
 * containers `harness`, `proxy` and `effector`. The name is the Service name of a Custodian
 * (`jr2-custodian-<placement>`) for the placement `instance`, which no Workspace object can have.
 * The Orchestrator dials the Instance Effector at this Service on 8444 (`EFFECTOR_TLS_PORT`). */
export const INSTANCE_CUSTODIAN = "jr2-custodian-instance";

/** The Secret of the Instance Custodian's Harness key (ADR-0068), which `jr2 up` writes; the kit's,
 * so neither tier of the user's env reads it (ADR-0059). */
export const INSTANCE_CUSTODIAN_HARNESS_SECRET = "jr2-instance-custodian-harness";

/** Where a Harness persists its conversations, and the env var that tells it so (ADR-0031). The
 * Instance Harness's PersistentVolumeClaim is mounted here (deploy.ts); a Sandbox keeps them in its
 * Harness folder (`SANDBOX_CONVERSATIONS_DIR`). Each is in the Harness container alone, and under
 * `/run/jr2`, as each path that the Harness holds alone is, so no process that the Harness confines
 * can read an Agent's history or write into it (ADR-0076). */
export const CONVERSATIONS_DIR = "/run/jr2/conversations";
export const CONVERSATIONS_DIR_ENV = "JR2_CONVERSATIONS_DIR";
export const CONVERSATIONS_VOLUME = "conversations";

/**
 * The Harness folder of a Sandbox (ADR-0005, ADR-0085): one emptyDir mounted into the Harness
 * container alone, under `/run/jr2`, with a folder for each thing that the Harness holds alone —
 * its conversations, the socket of a person's shell, and the whole output of a long `bash` call.
 * One volume, not one for each folder: in the Kata case each emptyDir on disk is a block device of
 * the guest, and each costs ext4 metadata on the node's disk in proportion to that disk. The
 * Harness makes the folders at its start; no container mounts a folder of it with `subPath`, which
 * on jr2's RuntimeClass would be a folder of the node, not of the guest's block device.
 */
export const HARNESS_DIR = "/run/jr2/harness";
export const HARNESS_VOLUME = "harness";
/** A Sandbox's conversations, in its Harness folder. */
export const SANDBOX_CONVERSATIONS_DIR = `${HARNESS_DIR}/conversations`;
/** Where the Harness of a Sandbox listens for a person's shell (`jr2 workspace shell`, ADR-0076):
 * a folder of the Harness folder. No process that the Harness confines can make a file there, so
 * none can listen in the Harness's place. */
export const SHELL_DIR = `${HARNESS_DIR}/shell`;
/** The Harness's own folder for the whole output of a long `bash` call (ADR-0076): a folder of the
 * Harness folder. The Harness's TMPDIR is this folder. Its confined processes read a file there, by
 * the path that the model is given, and make, change, move and remove nothing there. */
export const OUTPUT_DIR = `${HARNESS_DIR}/output`;

/** The env var that tells the Harness of a Sandbox how far up it reads an Agent's context files
 * (ADR-0062): `worktree` or `workspace`, the `workspace()`'s `projectContext`. */
export const PROJECT_CONTEXT_ENV = "JR2_PROJECT_CONTEXT";

/** The env var that tells the Harness of a Sandbox the image user's context folder (ADR-0062),
 * `<home>/.pi/agent`, which the pod mounts read-only from the Sandbox Image, or `""` when the pod
 * mounts none. The model sees the folder at this path. */
export const USER_CONTEXT_ENV = "JR2_USER_CONTEXT";
/** The volume of that mount: the Sandbox Image again, as an `image` volume. */
export const USER_CONTEXT_VOLUME = "user-context";
/** Where the pod mounts the same folder of the image a second time, read-only (ADR-0062): under
 * `/run/jr2`, where no process that the Harness confines moves a folder, so none can put a folder of
 * its own in its place. The Harness reads the user context here alone. */
export const USER_CONTEXT_DIR = "/run/jr2/user-context";

/** The harness config ConfigMap the stock Harness boots from (ADR-0018): what this instance can
 * REACH — the custom model provider minus its key, and the catalog providers' gateways (ADR-0059). No Agents ride it: a Machine carries its own
 * (ADR-0049), and the definition rides each admission, so this holds deployment facts alone
 * (ADR-0050). */
export const HARNESS_CONFIGMAP = "jr2-harness";
/** Its one key, hence the env var's value — `JR2_HARNESS_JSON` on every Harness container. */
export const HARNESS_CONFIG_KEY = "harness.json";

/** The resolved image map `jr2 up` writes and every provision reads (ADR-0037/0038): key → ref for
 * the Harness, the Custodian, and every Sandbox Image context the registered Machines carry — keyed
 * by content digest, plus the reserved `default` (ADR-0049).
 *
 * MOUNTED, never projected into env — the load-bearing part. A mount updates in place through
 * kubelet propagation, so adding a CLI to a Dockerfile costs one propagation window; the same map
 * as Deployment env would be a pod-template change, rolling the Orchestrator and putting every
 * live run through snapshot restore (ADR-0007) for a change that affects only FUTURE Sandboxes. */
export const IMAGES_CONFIGMAP = "jr2-images";
export const IMAGES_MOUNT = "/etc/jr2/images";
/** The ConfigMap key, hence the filename under the mount — the two-sided contract's other half. */
export const IMAGES_KEY = "images.json";

/** The digests of the named Caller tokens (ADR-0078): one key, `CALLER_DIGESTS_KEY`, a JSON object
 * `{ "<name>": "<sha-256 hex of the value>" }`. `jr2 up` writes it, and the Orchestrator reads it
 * through a MOUNT and reads it again when it changes, so a rotation rolls no pod. Until the kubelet
 * updates the mount, about a minute, the old value still works, so `jr2 up` and `jr2 caller rotate`
 * wait until `GET /assembly` reports the new content as loaded. No value is here: each value is in
 * its own Secret (`callerTokenSecret`), which no pod mounts. */
export const CALLER_DIGESTS_SECRET = "jr2-caller-digests";
/** Where the Orchestrator reads the digests. */
export const CALLER_DIGESTS_MOUNT = "/etc/jr2/callers";
/** The Secret's key, hence the filename under the mount. */
export const CALLER_DIGESTS_KEY = "digests.json";
/** The digests of the `token` Hooks' secrets (ADR-0078): one key, `HOOK_DIGESTS_KEY`, a JSON object
 * `{ "<secret name>": "<sha-256 hex of the value>" }`. The door compares the sha-256 of a delivery's
 * token with it, so the Orchestrator holds no Hook secret. Its own Secret, not the Caller digests':
 * `jr2 caller rotate` writes that one whole. The Orchestrator reads it through a mount, again when
 * it changes. */
export const HOOK_DIGESTS_SECRET = "jr2-hook-digests";
/** Where the Orchestrator reads the Hook digests. */
export const HOOK_DIGESTS_MOUNT = "/etc/jr2/hooks";
/** The Secret's key, hence the filename under the mount. */
export const HOOK_DIGESTS_KEY = "digests.json";
/** The Secret that holds one named Caller token's value (ADR-0078), which `jr2 caller token <name>`
 * reads over the kube API. */
export function callerTokenSecret(name: string): string {
  return `jr2-caller-${name}`;
}

/** The Secret of the literal values of `harness.env` (ADR-0013, ADR-0059): the `harness` container of
 * each Custodian reads each one by a `secretKeyRef` (`containerEnvOf`). `jr2 up` writes it while
 * `harness.env` has a literal value, and deletes it when none is left. The operator's
 * `HarnessEnvSecret` is the same name. */
export const HARNESS_ENV_SECRET = "jr2-harness-env";

/** The Secret of the literal values of `sandbox.env` (ADR-0013, ADR-0059): the `sandbox` container of
 * each Sandbox reads each one by a `secretKeyRef` (`containerEnvOf`). `jr2 up` writes it while
 * `sandbox.env` has a literal value, and deletes it when none is left. The operator's
 * `SandboxEnvSecret` is the same name. */
export const SANDBOX_ENV_SECRET = "jr2-sandbox-env";

/** The instance's trust ConfigMap (ADR-0020): the user's `harness.caBundle` as `ca.crt`, and
 * nothing else. It exists only while a `caBundle` is set. Each Harness pod's own bundles are in its
 * own trust ConfigMap, and the Custodian's `upstream.crt` in its own. Public data by nature. */
export const CA_CONFIGMAP = "jr2-ca";

/** A Secret of the older design that held a CA of the Instance for the Held secrets' hosts. Each
 * Custodian's `proxy` now has a CA of its own (ADR-0059, ADR-0084), so no pod reads it: `jr2 up`
 * deletes it where it finds it. */
export const HELD_CA_SECRET = "jr2-held-ca";
/** The prefix of each pod's literal held values (`heldSecretsSecret`): one Secret per pod, one key
 * per name it holds — which only the Custodian reads. */
export const HELD_SECRETS_SECRET = "jr2-held-secrets";
/** The literal held values of one pod (ADR-0059): `jr2-held-secrets-<pod>`. */
export function heldSecretsSecret(pod: string): string {
  return `${HELD_SECRETS_SECRET}-${pod}`;
}
/** A Secret of the older design that held a leaf for each bound host under {@link HELD_CA_SECRET}.
 * No pod reads it: `jr2 up` deletes it where it finds it. */
export const HELD_TLS_SECRET = "jr2-held-tls";
/** What `jr2 up` DECLARES about held secrets: each pod's held manifest (`heldManifestKey` — names,
 * bindings, headers; never a value), and each Sandbox Effector's and the push manifest. Nothing
 * rendered per pod lives here: a shared object stops at 1 MiB. Always applied, possibly holding no
 * secret. */
export const HELD_CONFIGMAP = "jr2-held";
/** Where the Orchestrator reads a Workspace's held manifest, per provision — a mount, so a
 * held-secret edit reaches future Sandboxes without rolling the Orchestrator (the `jr2-images`
 * pattern, ADR-0038). */
export const HELD_MOUNT = "/etc/jr2/held";
/** The `jr2-held` key of one pod's manifest. */
export const heldManifestKey = (pod: string): string => `held-${pod}.json`;
/** The key of the Custodian's fixed Lua in the Custodian's ConfigMap — `custodian.lua` as written,
 * once per Instance; each slot's own table loads it by this name. */
export const CUSTODIAN_PROGRAM_KEY = "program.lua";
/** The Secret of one slot of the Custodian of an Instance (ADR-0084): what its control process reads
 * to render the slot's rules (`custodian-slot.ts`). The Orchestrator writes it (for slots 0–2, `jr2
 * up`) and never reads it; the Custodian may get each of these names, and no other Secret. */
export function custodianSlotSecret(slot: number): string {
  return `jr2-custodian-slot-${slot}`;
}
/** The label of a slot Secret: its slot (ADR-0084). */
export const LABEL_FENCE_SLOT = "jr2.dev/fence-slot";
/** A Sandbox's trust ConfigMap on the Fence (ADR-0059, ADR-0084), owned by its CR: `extra.crt` and
 * `bundle.crt`, each with the Sandbox's own CA. Its Harness container mounts it at `/etc/jr2/ca`. */
export const sandboxTrustConfigMap = (sandbox: string): string => `${sandbox}-trust`;
/** A Sandbox's Stand-ins on the Fence (ADR-0059, ADR-0076), owned by its CR: the secret control
 * Stand-in and one secret Stand-in per held secret, which its Harness container mounts as files. No
 * token and no value: those are in its slot Secret, which no Harness pod mounts. */
export const sandboxStandInSecret = (sandbox: string): string => `${sandbox}-standins`;
/** The Secret of the Instance's dial token (ADR-0084): the token of the Orchestrator's dial through a
 * Custodian pod, and of the API of its control process. One key, `CUSTODIAN_DIAL_KEY`. */
export const CUSTODIAN_DIAL_SECRET = "jr2-custodian-dial";
export const CUSTODIAN_DIAL_KEY = "token";
/** The Custodian of an Instance (ADR-0084): the name of its DaemonSet (one pod on each Sandbox node),
 * of the headless Service whose EndpointSlices name each pod and its node, and of its
 * ServiceAccount, Role, ConfigMap and NetworkPolicy. */
export const CUSTODIAN_SERVICE = "jr2-custodian";
/** The start of the name of each attachment of the Fence (ADR-0084). It is reserved: jr2's admission
 * policies refuse a pod that names an attachment with it outside its Instance's namespace, and an
 * attachment on the bridge of the Fence whose name does not start with it. */
export const FENCE_ATTACHMENT_PREFIX = "jr2-fence-";
/** The attachment of slot i (ADR-0084): a NetworkAttachmentDefinition in the Instance's namespace
 * that puts a pod on the slot's VLAN with the slot's address. A Harness pod's only network. */
export function fenceSlotAttachment(slot: number): string {
  return `${FENCE_ATTACHMENT_PREFIX}${slot}`;
}
/** The attachment of the Custodian pod's trunk (ADR-0084): each VLAN of the Instance's range. */
export const FENCE_TRUNK_ATTACHMENT = `${FENCE_ATTACHMENT_PREFIX}uplink`;
/** The claim of VLAN range k on the cluster (ADR-0084): a Kubernetes Lease object in `jr2-system`
 * whose holder is the namespace of the Instance that uses the range. */
export function fenceRangeClaim(range: number): string {
  return `jr2-fence-range-${range}`;
}
/** The ConfigMap of what the Orchestrator needs of the Fence (ADR-0084, ADR-0020), written by `jr2 up`
 * when the Instance has a Custodian: `upstream.crt` (the roots of the Node that ran `jr2 up`, and the
 * user's `caBundle`) and, when the Instance ships one, `ca.crt` (the `caBundle` alone). The
 * Orchestrator reads both per provision for a Sandbox's trust files. Certificates only. */
export const FENCE_CONFIGMAP = "jr2-fence";
/** Where the Orchestrator mounts {@link FENCE_CONFIGMAP}. */
export const FENCE_MOUNT = "/etc/jr2/fence";
/** The mark on a Sandbox CR that its Fence objects are written (ADR-0059): the pod trusts the CA of
 * that write, and the CA's key is gone, so no later provision of the Sandbox writes them again. */
export const ANNOTATION_FENCE_OBJECTS = "jr2.dev/fence-objects";
/** The Instance Harness's pod, as its held objects are keyed. A Workspace's is `ws-<digest>`
 * (`workspaceHeldPod`), so the two cannot collide. */
export const INSTANCE_HARNESS_HELD_POD = "instance";

/** The Custodian pod's health port (ADR-0084): the kubelet's probe, on the cluster's network. */
export const CUSTODIAN_HEALTH_PORT = 15021;

/** The scaffold's default deploy-key Secret name (ADR-0047/0051): what `jr2 init`'s wildcard
 * `git.credentials` entry names as its `sshKey`, and what `jr2 up`'s ssh offer generates into when
 * an entry names it. Only a default — an entry may name any Secret. */
export const GIT_SSH_SECRET = "jr2-git-ssh";

/** The snapshot store's PVC (sqlite lives on it — ADR-0019). */
export const STATE_PVC = "jr2-state";

/** The cache agent (ADR-0051): the per-Instance DaemonSet that clones each Repo onto its node and
 * fetches it in place, plus its ServiceAccount/Role/RoleBinding, all by this name. */
export const REPO_CACHE = "jr2-repo-cache";
/** The node directory the cache agent owns — `<REPO_CACHE_HOSTPATH>/<namespace>/repos/<key>` is one
 * Repo's bare clone on one node, mounted read-only into every Sandbox there that names it. */
export const REPO_CACHE_HOSTPATH = "/var/lib/jr2";
/** Where a Sandbox sees the node's caches: `/repos/<key>`, one mount per Repo the CR names. */
export const REPOS_MOUNT = "/repos";
/** The Repo readiness gate (ADR-0051): the pod condition that the cache agent on the pod's node sets, and the
 * readiness gate that a Sandbox pod which mounts a Repo declares. */
export const REPO_GATE_CONDITION = "jr2.dev/repos";
/** The label on an agent-sandbox Sandbox's pod template after its first pod (ADR-0021): a later pod of that Sandbox
 * carries it, and jr2's admission policy `jr2-sandbox-created-once` refuses that pod. */
export const LABEL_POD_CREATED = "jr2.dev/pod-created";
/** jr2's record on a Sandbox CR (ADR-0021), written by the Orchestrator: the UID of the Sandbox's one
 * pod, when it first sees the pod and before any attach; and the verdict once that pod is gone or
 * ended, the JSON `{reason, message}`. `jr2 status` and the `jr2 workspace` verbs read both from the
 * cluster with no Orchestrator. */
export const ANNOTATION_POD_UID = "jr2.dev/pod-uid";
export const ANNOTATION_LOST = "jr2.dev/lost";
/** `app.kubernetes.io/managed-by` on each Sandbox pod: the Orchestrator composes it. */
export const SANDBOX_POD_MANAGER = "jr2-orchestrator";

/** Metadata the Orchestrator writes on a `Repo` resource (ADR-0051). `bound` is set when a
 * registered Machine binds the Repo, so `jr2 gc` never evicts it; the identity is what every
 * spelling of the url normalizes to (repo-identity.ts); `last-attached` is the eviction clock for
 * a Repo nothing binds. */
export const LABEL_REPO_BOUND = "jr2.dev/bound";
export const ANNOTATION_REPO_IDENTITY = "jr2.dev/identity";
export const ANNOTATION_REPO_LAST_ATTACHED = "jr2.dev/last-attached";

/** What a Workspace writes on its Sandbox CR (ADR-0012, ADR-0021). The labels carry its run, its
 * Workflow and a selector form of its path; the annotation carries the exact path, which the
 * `jr2 workspace` verbs compare a handle with (ADR-0009). The hold mark says whether a run still holds the Sandbox: `held` from the Lease's first write,
 * `released` when the Lease stops for the body's final state, a fault, a cancel or a parent that
 * leaves the Workspace's state. */
export const LABEL_SANDBOX_RUN = "jr2.dev/run";
export const LABEL_SANDBOX_WORKFLOW = "jr2.dev/workflow";
export const LABEL_SANDBOX_WORKSPACE = "jr2.dev/workspace";
export const ANNOTATION_WORKSPACE_PATH = "jr2.dev/workspace-path";
export const ANNOTATION_HOLD = "jr2.dev/hold";
export const HOLD_HELD = "held";
export const HOLD_RELEASED = "released";

/** The selector form of a Workspace path for the `jr2.dev/workspace` label (ADR-0012): a label
 * value holds at most 63 characters from `[A-Za-z0-9._-]` and starts and ends with an alphanumeric.
 * Each other character becomes `-`; a value above 63 characters is cut and ends with a hash of the
 * whole path. For `kubectl -l` alone: no jr2 reader selects by it. */
export function workspaceLabel(path: string): string {
  const form = path.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "");
  if (form.length <= 63) return form;
  let h = 0;
  for (const ch of path) h = (h * 31 + ch.charCodeAt(0)) | 0;
  const hash = (h >>> 0).toString(36);
  return `${form.slice(0, 62 - hash.length).replace(/[^A-Za-z0-9]+$/, "")}-${hash}`;
}

/** The mark one ask leaves on a Sandbox's pod template, per Repo key (ADR-0053): a timestamp the
 * Orchestrator writes when something inside the pod asks for a fetch. agent-sandbox copies it onto
 * the live pod, and the node's cache agent takes `asked` as the later of the pod's creation and
 * this — so a fetch that started before the ask does not satisfy it. */
export const askedAnnotation = (key: string): string => `jr2.dev/asked-${key}`;

/** The mark an LFS ask leaves on a Sandbox's pod template, per Repo key (ADR-0053): the JSON
 * `{at, base, objects: ["<oid> <size>", ...]}`, where `objects` is the union of the open asks and
 * `at` increases strictly for each Sandbox and key. agent-sandbox copies it onto the pod, and the
 * node's cache agent gets the objects it names. It is separate from {@link askedAnnotation}, so an
 * LFS ask causes no git fetch. */
export const lfsAnnotation = (key: string): string => `jr2.dev/lfs-${key}`;

/** The Binding's base of one Repo of a Sandbox, per Repo key (ADR-0051), written by the
 * Orchestrator when it makes the CR; absent for the Repo's default branch. An LFS ask names this
 * base, never one that the pod sends, so an Agent cannot choose the `.lfsconfig` that picks the LFS
 * server. Only the Orchestrator reads it: it is on the CR, not on the pod template, so no pod has it. */
export const baseAnnotation = (key: string): string => `jr2.dev/base-${key}`;

/** The two PriorityClasses `jr2 up` creates, cluster-scoped, beside the CRDs (ADR-0060) — unless
 * `priorityClasses` in jr2.config.ts names existing ones. `jr2-control` (100000,
 * PreemptLowerPriority) is for the Orchestrator, the operator and the Repo cache agent: small, fixed,
 * and needed by every Sandbox. `jr2-sandbox` (1000, preemptionPolicy Never) is for Sandboxes and the
 * Instance Harness: an ordinary pod cannot preempt a live Workspace, and a waiting Sandbox evicts
 * nobody. Both stay far below the system classes. */
export const PRIORITY_CLASS_CONTROL = "jr2-control";
export const PRIORITY_CLASS_SANDBOX = "jr2-sandbox";

/** The voluntary-disruption opt-outs (ADR-0060) a Sandbox pod and the Instance Harness pod carry:
 * moving either loses work (`/work`; live conversations). No PodDisruptionBudget — `maxUnavailable:
 * 0` blocks node upgrades without end. */
export const NO_DISRUPT_ANNOTATIONS = {
  "cluster-autoscaler.kubernetes.io/safe-to-evict": "false",
  "karpenter.sh/do-not-disrupt": "true",
} as const;

/** The API server's CA as the kubelet mounts it with the Pod's ServiceAccount. The Orchestrator
 * Deployment points `NODE_EXTRA_CA_CERTS` at it, so the Orchestrator's own Kubernetes client
 * (kube-client.ts, ADR-0063) trusts the API server with built-in `fetch` and no TLS code. */
export const SERVICE_ACCOUNT_CA = "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt";
