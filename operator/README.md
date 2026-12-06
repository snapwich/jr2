# operator

jr2's controller of Repos: the `Repo` CRD, the Repo controller that folds each node's report into one condition, and the
cache agent that keeps one bare cache per node of every `Repo` a Sandbox mounts. The same binary also runs the read-only
view of the cache, the DaemonSet `jr2-fence-node` and `jr2 up`'s reads of a Sandbox node. A standalone Go module
(kubebuilder / controller-runtime). See [ADR-0001](../docs/adr/0001-agent-sandbox-runs-a-sandboxs-pod-the-operator-composes-it-and-the-orchestrator-only-asks.md) and
[ADR-0051](../docs/adr/0051-a-repo-is-a-slot-on-the-workspace-and-a-cache-in-the-instance.md).

- **Group/Version:** `core.jr2.dev/v1alpha1`; **Kind:** `Repo`
- **Module:** `github.com/snapwich/jr2/operator`

A Sandbox is agent-sandbox's `Sandbox` (`agents.x-k8s.io`), not a kind of this module: the Orchestrator composes its pod
template, agent-sandbox makes the pod, and the Orchestrator judges the pod from its Pod watch (ADR-0001, ADR-0063). The
operator's controller reads no pod and makes none; the cache agent reads the pods of its node and writes their
Repo gate.

## The Repo CRD (ADR-0051)

A `Repo` is one git repository the Instance keeps a bare cache of per node: `spec.url` (the Binding's own spelling),
`spec.secretRef` (a Secret with Flux's key names, resolved from `git.credentials` by the Orchestrator that creates the
resource), `spec.refreshInterval`; `status.nodes[]` is written per node by that node's cache agent (`present`, `synced`,
`attempted` — `Probe`, `Clone`, or `Fetch` — `lastAttempt`, `lastFetched`, `lastError`), and `RepoReconciler`
(`internal/controller/repo_controller.go`) folds it into one `Synced` condition. The Orchestrator reads `status.nodes[]`
to prefer, for a Sandbox, the nodes whose cache it needs, and mounts each Repo's leaf of the read-only view at
`/repos/<key>` in the pod template; the clone and the Worktree stay the Orchestrator's step after the pod is Ready
(ADR-0004).

## The cache agent (`/manager repo-cache`)

The same binary is the per-node cache agent (`internal/repocache/`): `jr2 up` runs it as a DaemonSet in every Instance
namespace with a data plane, root-seated over the hostPath `/var/lib/jr2/<namespace>/repos`. Keyed by Repo and woken by
the pods on its node that mount a cache (a Repo's own status writes never wake it — a failed clone or probe would
otherwise re-run ahead of its backoff), it clones a cache the first time a pod there mounts it, probes a Repo nobody asks
for once per spec generation (the sync signal `jr2 status` shows before any run), fetches on demand before an attach and
on `spec.refreshInterval`, pins gc on every cache it clones or adopts (ADR-0004), and evicts a cache once its Repo is
gone and no pod on the node mounts it — a pod, not a Sandbox resource, because the resource is gone before its pod
finishes terminating. Credentials come from `spec.secretRef` alone: an https token rides a credential
helper in the environment, a deploy key is written to `$HOME/.ssh/<key>`. It writes two things on the API: its own entry
in `status.nodes` of each Repo, under an optimistic lock; and the condition `jr2.dev/repos` of each pod on its node that
declares the Repo readiness gate (`internal/repocache/gate.go`), by a strategic merge patch of that one condition
through `pods/status`, with the pod's `resourceVersion` as its precondition. It judges the gate from the pod's creation: each Repo the pod mounts present on the node and
fetched since then (`Fetched`), or present and stale (`FetchFailed`, still True), or held (`RepoMissing`, `RepoPending`,
`RepoCloneFailed`). It sets the condition True once and never sets it back. jr2's admission policy `jr2-repo-gate`
refuses each other write of its ServiceAccount through `pods/status` (ADR-0051). To run one by hand against the current
kubecontext:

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

## Local dev loop

Requires `kind`, `kubebuilder`, `kubectl`, Docker, Go 1.26+.

```sh
# from repo root
just kind-up                       # create the local kind cluster (deploy/kind.yaml)

# from operator/
make install                       # install the CRD into the cluster
make run                           # run the operator against the current kubecontext (foreground)

# in another shell
kubectl apply -f config/samples/core_v1alpha1_repo.yaml
kubectl get repos -w               # the Synced condition, once a cache agent reports on a node
```

## Tests

```sh
make test          # envtest-backed controller suite + fast fake-client unit tests
make test-e2e      # a kind cluster of its own: the manager's image, deployed, running and serving metrics
```

- `internal/controller/repo_controller_test.go` — envtest: the fold of the node reports into `Synced`.
- `internal/repocache/agent_test.go`, `creds_test.go`, `gate_test.go` — fake-client + fake git: clone on demand, probe
  once per generation, on-demand and interval fetch, stale-not-absent on a failed fetch, eviction, the sweep, credential
  shapes, the Repo readiness gate of a pod.

> The Makefile pins `GOTOOLCHAIN` to the `go` version in `go.mod` so local builds are reproducible and match CI. This
> avoids two `GOTOOLCHAIN=auto` drift bugs: the `golangci-lint custom` build producing a linter that refused the newer
> target, and `make test` failing with `no such tool "covdata"` from an auto-pulled patch toolchain. Override with
> `make GOTOOLCHAIN=auto <target>` to opt back into auto-selection.
