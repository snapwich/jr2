// The fixed in-namespace object names of a deployed instance (ADR-0019). The namespace is the
// instance's IDENTITY, so names inside it are constants — shared by `jr2 up` (which creates them),
// the CLI transport (which dials them), and the server entrypoint (which consumes them).

/** The orchestrator's Deployment + Service name; the Service targets `ORCHESTRATOR_PORT`. */
export const ORCHESTRATOR_SERVICE = "jr2-orchestrator";
export const ORCHESTRATOR_PORT = 4000;

/** The instance-owned Secret: Instance token + signing key (+ orchestrator-side creds). */
export const INSTANCE_SECRET = "jr2-instance";

/** The name of the Instance Harness (ADR-0031): converged by `jr2 up` whenever any Agent
 * definition declares `workspace: "none"`. Doubles as the delivery scope a Menu-only registration
 * records — the name the placement's tokens are signed for (tokens.ts, ADR-0013). */
export const INSTANCE_HARNESS_SERVICE = "jr2-instance-harness";

/** A name that `deploy.ts` exports again and no code reads. */
export const INSTANCE_HARNESS_PODS_SERVICE = `${INSTANCE_HARNESS_SERVICE}-pods`;

/** The Secret of the Instance Effector's secrets (ADR-0068). `jr2 up` writes it when a registered
 * Machine places an Effect at the Instance, or a Hook needs the Effector (a `mac` verifier, or a
 * kind that declares `posts`). */
export const INSTANCE_EFFECTOR = "jr2-instance-effector";

/** The Service of the Instance Custodian (ADR-0058, ADR-0068): one pod of one replica, with the
 * containers `harness`, `proxy` and `effector`. The name is the Service name of a Custodian
 * (`jr2-custodian-<placement>`) for the placement `instance`, which no Workspace object can have.
 * The Orchestrator dials the Instance Effector at this Service on 8444 (`EFFECTOR_TLS_PORT`). */
export const INSTANCE_CUSTODIAN = "jr2-custodian-instance";

/** The Secret of the Instance Custodian's Harness key (ADR-0068), which `jr2 up` writes; the kit's,
 * so neither tier of the user's env reads it (ADR-0059). */
export const INSTANCE_CUSTODIAN_HARNESS_SECRET = "jr2-instance-custodian-harness";

/** Where a Harness persists its conversations (ADR-0031): a folder of the `harness` container of
 * the Custodian, which no Sandbox mounts. */
export const CONVERSATIONS_DIR = "/run/jr2/conversations";

/** The Harness's own folder under `/run/jr2`, which the Harness makes at its start. No pod mounts
 * it. A test of `@jr2/harness` holds the Harness's own paths equal to this one and to the three
 * below. */
export const HARNESS_DIR = "/run/jr2/harness";
/** The folder of the Harness folder for the socket of a person's shell (ADR-0076). */
export const SHELL_DIR = `${HARNESS_DIR}/shell`;
/** The folder of the Harness folder for the whole output of a long `bash` call (ADR-0076). */
export const OUTPUT_DIR = `${HARNESS_DIR}/output`;

/** The path from which the Harness reads the user context (ADR-0062). No pod mounts it. */
export const USER_CONTEXT_DIR = "/run/jr2/user-context";

/** The key of the harness config (ADR-0018): what this instance can REACH — the custom model
 * provider minus its key, and the catalog providers' gateways (ADR-0059). No Agents ride it: a
 * Machine carries its own (ADR-0049). */
export const HARNESS_CONFIG_KEY = "harness.json";

/** The resolved image map that `jr2 up` writes and the publish door reads (ADR-0037/0038, ADR-0069):
 * key → ref for the Harness, `proxy`, and every Sandbox Image context the registered Machines carry
 * — keyed by content digest, plus the reserved `default` (ADR-0049).
 *
 * MOUNTED, never projected into env — the load-bearing part. A mount updates in place through
 * kubelet propagation; the same map as Deployment env would be a pod-template change, which rolls
 * the Orchestrator for a change that only a later publish reads. */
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
 * nothing else. It exists only while a `caBundle` is set. Public data by nature. */
export const CA_CONFIGMAP = "jr2-ca";

/** A Secret name that the kit reserves (`KIT_SECRETS`): no jr2 object has it, and neither tier
 * of the user's env can name it. Each Custodian's `proxy` has a CA of its own (ADR-0059, ADR-0084). */
export const HELD_CA_SECRET = "jr2-held-ca";
/** The prefix of each pod's literal held values (`heldSecretsSecret`): one Secret per pod, one key
 * per name it holds — which only the Custodian reads. */
export const HELD_SECRETS_SECRET = "jr2-held-secrets";
/** The literal held values of one pod (ADR-0059): `jr2-held-secrets-<pod>`. */
export function heldSecretsSecret(pod: string): string {
  return `${HELD_SECRETS_SECRET}-${pod}`;
}
/** A Secret name that the kit reserves (`KIT_SECRETS`): no jr2 object has it, and neither tier
 * of the user's env can name it. */
export const HELD_TLS_SECRET = "jr2-held-tls";
/** The ConfigMap of what `jr2 up` declares about held secrets (names, never a value). Always
 * applied, possibly holding no secret. */
export const HELD_CONFIGMAP = "jr2-held";
/** Where the Orchestrator mounts {@link HELD_CONFIGMAP}. */
export const HELD_MOUNT = "/etc/jr2/held";
/** The stem of the names of a Workspace's Custodian (ADR-0084): the operator names its pod, its
 * Service and its NetworkPolicy `jr2-custodian-<pair>`. Each Secret name that starts
 * `jr2-custodian-` is the kit's (`KIT_SECRET_PREFIXES`). */
export const CUSTODIAN_SERVICE = "jr2-custodian";
/** The Instance Custodian's placement, as its held objects are keyed. A Workspace's is
 * `ws-<digest>` (`workspaceHeldPod`), so the two cannot collide. */
export const INSTANCE_HARNESS_HELD_POD = "instance";

/** The scaffold's default deploy-key Secret name (ADR-0047/0051): what `jr2 init`'s wildcard
 * `git.credentials` entry names as its `sshKey`, and what `jr2 up`'s ssh offer generates into when
 * an entry names it. Only a default — an entry may name any Secret. */
export const GIT_SSH_SECRET = "jr2-git-ssh";

/** The snapshot store's PVC (sqlite lives on it — ADR-0019). */
export const STATE_PVC = "jr2-state";

/** The cache agent (ADR-0051): the per-Instance DaemonSet that clones each Repo onto its node and
 * fetches it in place, plus its ServiceAccount/Role/RoleBinding, all by this name. */
export const REPO_CACHE = "jr2-repo-cache";
/** The label on an agent-sandbox Sandbox's pod template after its first pod (ADR-0021): a later pod of that Sandbox
 * carries it, and jr2's admission policy `jr2-sandbox-created-once` refuses that pod. */
export const LABEL_POD_CREATED = "jr2.dev/pod-created";
/** What a Workspace writes on its Sandbox CR (ADR-0012, ADR-0021). The labels carry its run, its
 * Workflow and a selector form of its path; the annotation carries the exact path, which the
 * `jr2 workspace` verbs compare a handle with (ADR-0009). The hold mark says whether a run still holds the Sandbox: `held` from the Lease's first write,
 * `released` when the Lease stops for the body's final state, a fault, a cancel or a parent that
 * leaves the Workspace's state. */
export const LABEL_SANDBOX_RUN = "jr2.dev/run";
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

/** The two PriorityClasses `jr2 up` creates, cluster-scoped, beside the CRDs (ADR-0060) — unless
 * `priorityClasses` in jr2.config.ts names existing ones. `jr2-control` (100000,
 * PreemptLowerPriority) is for the Orchestrator, the operator and the Repo cache agent: small, fixed,
 * and needed by every Sandbox. `jr2-sandbox` (1000, preemptionPolicy Never) is for Sandboxes and the
 * Instance Harness: an ordinary pod cannot preempt a live Workspace, and a waiting Sandbox evicts
 * nobody. Both stay far below the system classes. */
export const PRIORITY_CLASS_CONTROL = "jr2-control";
export const PRIORITY_CLASS_SANDBOX = "jr2-sandbox";

/** The API server's CA as the kubelet mounts it with the Pod's ServiceAccount. The Orchestrator
 * Deployment points `NODE_EXTRA_CA_CERTS` at it, so the Orchestrator's own Kubernetes client
 * (kube-client.ts, ADR-0063) trusts the API server with built-in `fetch` and no TLS code. */
export const SERVICE_ACCOUNT_CA = "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt";
