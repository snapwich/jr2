# operator

The Kubernetes operator that reconciles the generic `Sandbox` CRD into a Pod, reports its `status.phase`,
and keeps one bare cache per node of every `Repo` a Sandbox names. A standalone Go module (kubebuilder /
controller-runtime). See [ADR-0001](../docs/adr/0001-operator-owned-generic-sandbox.md) and
[ADR-0051](../docs/adr/0051-a-repo-is-a-slot-on-the-workspace-and-a-cache-on-the-node.md).

- **Group/Version:** `core.jr2.dev/v1alpha1`; **Kinds:** `Sandbox`, `Repo`

No part of jr2 writes a `core.jr2.dev` Sandbox: each Sandbox of jr2 is agent-sandbox's `Sandbox`, whose pod template the
Orchestrator composes, and the Orchestrator judges the pod itself (ADR-0001, ADR-0063). This module's Sandbox kind and
its reconciler are not used, and the sections on them below describe code that no Sandbox runs through.
- **Module:** `github.com/snapwich/jr2/operator`

## Two CRDs (ADR-0051)

A `Repo` is one git repository the Instance keeps a bare cache of per node: `spec.url` (the Binding's own spelling),
`spec.secretRef` (a Secret with Flux's key names, resolved from `git.credentials` by the Orchestrator that creates the
resource), `spec.refreshInterval`; `status.nodes[]` is written per node by that node's cache agent (`present`, `synced`,
`attempted` — `Probe`, `Clone`, or `Fetch` — `lastAttempt`, `lastFetched`, `lastError`), and `RepoReconciler` folds it
into one `Synced` condition. A `Sandbox` names the Repos it attaches by cache key in `spec.repos[]`; for each the
operator adds a read-only hostPath volume `repo-<key>` at `/repos/<key>` in the primary container, prefers nodes whose
`Repo` status holds the cache (one soft term per node, matched by `metadata.name`), publishes `status.node` (for a
reader of the Sandbox — the key into each Repo's `status.nodes[]`; the cache agent reads demand off pods), and holds
`Ready` until every key is present on that node and fetched since the Sandbox was created — a cache whose refresh
failed is `Ready` with `ReposFresh=False`, a cold node whose `Clone` failed is held with `RepoCloneFailed` (a failed
`Probe` is not that: the pod's arrival makes the agent clone). That gate is asked until it passes for the pod, and its
verdict then stands for that pod's life: the `Repo` resource's later state, or its absence once `jr2 gc` evicted it
under a pod still mounting the cache, never moves a serving Sandbox off `Ready`. A Sandbox has one pod for its life
(ADR-0021): a pod that is gone or terminal makes it `Lost`, with a `Lost` condition carrying the pod's own reason, and no
second pod is made. A pod create a ResourceQuota refuses is published as `Scheduled=False` with reason `QuotaExceeded`
and retried (ADR-0064).
That list of keys is the whole of what the Sandbox CRD knows about git; clone and worktree stay the Orchestrator's
post-Ready step (ADR-0004).

## The cache agent (`/manager repo-cache`)

The same binary is the per-node cache agent (`internal/repocache/`): `jr2 up` runs it as a DaemonSet in every Instance
namespace with a data plane, root-seated over the hostPath `/var/lib/jr2/<namespace>/repos`. Keyed by Repo and woken by
the pods on its node that mount a cache (a Repo's own status writes never wake it — a failed clone or probe would
otherwise re-run ahead of its backoff), it clones a cache the first time a pod there mounts it, probes a Repo nobody asks
for once per spec generation (the sync signal `jr2 status` shows before any run), fetches on demand before an attach and
on `spec.refreshInterval`, pins gc on every cache it clones or adopts (ADR-0004), and evicts a cache once its Repo is
gone and no pod on the node mounts it — a pod, not a Sandbox resource, because the resource is gone before its pod
finishes terminating. Credentials come from `spec.secretRef` alone: an https token rides a credential
helper in the environment, a deploy key is written to `$HOME/.ssh/<key>`. It writes two things on the API: its own
entry in `status.nodes` of each Repo, under an optimistic lock; and the condition `jr2.dev/repos` of each pod on its
node that declares the Repo readiness gate (`internal/repocache/gate.go`), by a strategic merge patch of that one
condition through `pods/status`. It judges the gate from the pod's creation: each Repo the pod mounts present on the node
and fetched since then (`Fetched`), or present and stale (`FetchFailed`, still True), or held (`RepoMissing`,
`RepoPending`, `RepoCloneFailed`). It sets the condition True once and never sets it back. jr2's admission policy
`jr2-repo-gate` refuses each other write of its ServiceAccount through `pods/status` (ADR-0051). To run one by hand against the current kubecontext:

```sh
# from operator/
go run ./cmd repo-cache --cache-dir /tmp/jr2-cache --namespace <ns> --node <name>
```

`--namespace` and `--node` default to `JR2_NAMESPACE` and `NODE_NAME` (the DaemonSet's downward API); `--min-backoff`
and `--max-backoff` bound the retry after a failed clone or probe; `--clone-timeout`, `--fetch-timeout`, and
`--on-demand-fetch-timeout` bound one git call, so a hung remote fails the one Repo instead of holding the node's
worker. The on-demand budget is the short one: a Sandbox is held on that fetch, and past the bound it goes Ready stale
on the objects the cache holds (ADR-0051); the interval fetch, with nobody waiting, gets the full budget. The clone
budget sits inside the Orchestrator's Repo budget for a provision, so a clone that runs out of time reaches the waiting
run by name. The image carries `git` and `ssh` for it, which is why the final stage is alpine rather than distroless.

## What it does (ADR-0001)

The `Sandbox` CRD describes infrastructure — containers, volumes, resources, secrets, idle timeout — and the Repos it
attaches by identity. The operator is git-aware to exactly the extent of the `Repo` CRD and the cache agent; it knows
nothing about clones, worktrees, or Agents. Agents are injected one layer up as plain Kubernetes `Container` fragments
in `spec.sidecars`; the operator schedules them without understanding them.

The reconciler (`internal/controller/sandbox_controller.go`):

- Builds a **bare Pod** (no Deployment/Job) from `spec.image` (the primary "harness" container) plus any
  `spec.sidecars`, with `spec.volumes` / `volumeMounts` / `resources` / `env` / `envFrom`.
- Creates **no Service**: with `spec.network` the pod is on the Fence (ADR-0084), and the Orchestrator reaches it at its
  slot's address through the Custodian.
- Owns the Pod via an owner reference, so deleting the `Sandbox` garbage-collects it.
- Reports `status.phase` (`Pending` → `Ready` → `Terminating`), gating **Ready on the pod's `Ready` condition** (not
  just scheduling) and, with `spec.network`, on Multus's report of the attachment, and populates `podRef`.
- Garbage-collects an **orphaned** Sandbox (no owner references) once `spec.idleTimeout` elapses.

## Sandbox spec/status

```yaml
spec:
  image: <harness image> # primary container, required
  command/args: [...] # optional entrypoint override
  port: 8080 # the port the Orchestrator dials and the default probe asks
  network: { attachment: jr2-fence-<i>, nameserver: <address> } # the Fence (ADR-0084)
  repos: [{ key: <cache key> }...] # Repos to attach; each mounted read-only at /repos/<key> (ADR-0051)
  sidecars: [<corev1.Container>...] # generic; agents live here, operator stays agnostic
  volumes / volumeMounts: [...]
  resources: { requests, limits }
  env / envFrom: [...] # e.g. an ANTHROPIC_API_KEY secret
  idleTimeout: 30m # GC an orphaned Sandbox after this
status:
  phase: Pending | Ready | Terminating
  podRef: { name }
  node: <node name> # where the pod landed; the key into each Repo's status.nodes[]
  conditions: [...] # Ready mirrors status.phase; ReposFresh reports the caches' last fetch
```

## Local dev loop

Requires `kind`, `kubebuilder`, `kubectl`, Docker, Go 1.26+.

```sh
# from repo root
just kind-up                       # create the local kind cluster (deploy/kind.yaml)

# from operator/
make install                       # install the CRD into the cluster
make run                           # run the operator against the current kubecontext (foreground)

# in another shell
kubectl apply -f config/samples/core_v1alpha1_sandbox.yaml
kubectl get sandbox -w             # watch Pending -> Ready (or Lost), podRef populated
kubectl delete sandbox sandbox-sample   # owner-ref GC of the Pod
```

## Tests

```sh
make test          # envtest-backed controller suite + fast fake-client unit tests
```

- `internal/controller/sandbox_controller_test.go` — envtest: owned Pod creation, Pending→Ready transition, podRef and
  the pod facts.
- `internal/controller/idletimeout_test.go` — fake-client: orphan idle-GC fires; owned Sandbox survives and provisions.
- `internal/repocache/agent_test.go`, `creds_test.go` — fake-client + fake git: clone on demand, probe once per
  generation, on-demand and interval fetch, stale-not-absent on a failed fetch, eviction, the sweep, credential shapes.

> The Makefile pins `GOTOOLCHAIN` to the `go` version in `go.mod` so local builds are reproducible and match CI. This
> avoids two `GOTOOLCHAIN=auto` drift bugs: the `golangci-lint custom` build producing a linter that refused the newer
> target, and `make test` failing with `no such tool "covdata"` from an auto-pulled patch toolchain. Override with
> `make GOTOOLCHAIN=auto <target>` to opt back into auto-selection.
