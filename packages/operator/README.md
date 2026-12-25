# operator

jr2's operator: it composes a Sandbox and its Custodian from a Workspace object, and a Command pod from a Command
object. The same binary is the Instance's Repo cache (`/manager instance-cache`, its own image
`images/repo-cache/Dockerfile`) and `jr2 up`'s two short reads of a Sandbox node (`/manager node-read`,
`/manager guest-read`). The manager refuses a first argument that is not a flag and not one of these subcommands
(exit 2), so a stale subcommand never starts a manager. A standalone Go module (kubebuilder / controller-runtime). See
[ADR-0001](../../docs/adr/0001-agent-sandbox-runs-a-sandboxs-pod-the-operator-composes-it-and-the-orchestrator-only-asks.md)
and [ADR-0051](../../docs/adr/0051-a-repo-is-a-slot-on-the-workspace-and-a-cache-in-the-instance.md).

- **Group/Version:** `jr2.dev/v1alpha1`, **Kinds:** `Workspace`, `Command`
- **Module:** `github.com/snapwich/jr2/packages/operator`

A Sandbox is agent-sandbox's `Sandbox` (`agents.x-k8s.io`), not a kind of this module: the operator composes its pod
template from a Workspace object, agent-sandbox makes the pod, and the operator judges the pod and writes the verdict
into the Workspace object's status, which the Orchestrator watches (ADR-0001, ADR-0063).

## The Workspace object (ADR-0001)

A `Workspace` (`jr2.dev/v1alpha1`, `workspaces.jr2.dev`) is the Orchestrator's ask for one Sandbox and its Custodian.
It states only what differs from run to run: `assembly`, `workspace`, `run`, `path`, `repos`, `shutdownTime`,
`publicKey` and `value`. Each field but `shutdownTime` is fixed at create. The facts of the Machine come from the
converged ConfigMap `jr2-converged-<assembly>` (key `converged.json`; the Go types are in
`internal/workspace/converged.go`, and `testdata/converged.json` is a complete example), which the operator reads by
name past its cache.

`WorkspaceReconciler` (`internal/controller/workspace_controller.go`) composes the pair in three steps: the two
NetworkPolicies and the Custodian's Service, selected by one random pair id (`jr2.dev/pair`); the pair's ConfigMap
of `proxy`'s and the Effector's config and the Custodian pod (`harness`, `proxy`, `effector`); and, after the Custodian
pod is Ready and the operator has read `GET :8080/keys`, `GET :8081/keys` and `GET :8082/keys` at the pod's address,
agent-sandbox's `Sandbox` CR. It makes each pod one
time, judges `Lost` by UID (ADR-0021), and copies the pods' facts into the status (ADR-0063). The composition itself is
pure code in `internal/workspace/compose.go`.

## The contracts (files)

- `testdata/converged.json` is one complete converged ConfigMap. `testdata/converged.cli.json` is the one that
  `jr2 up`'s own code writes. A Go test parses each `testdata/converged*.json`, with unknown fields refused, and
  composes each pod of it; a test of `packages/cli` compares the writer's output to `converged.cli.json`.
- `packages/custodian/testdata/pair-config.composed.json` holds the files that the operator writes into the pair's
  ConfigMap (`proxy.json`, `repos.json` and `effector.json`) for each Workspace of `converged.json`. `proxy` and the
  Effector define these files, and a test of the `custodian` module parses each one with their own readers.
- `testdata/repo-cache.config.json` is one config of the Repo cache, as `jr2 up` writes it: a test of `packages/cli`
  compares its output to the file, and a Go test loads it.
- `testdata/repo-cache.objects.json` is the cache's StatefulSet, Service and NetworkPolicy for one fixed Shape
  (`internal/instancecache`).

`go test ./internal/workspace ./internal/instancecache -args -update` writes `repo-cache.objects.json` and
`pair-config.composed.json` again.

## Local dev loop

Requires `kind`, `kubebuilder`, `kubectl`, Docker, Go 1.26+.

```sh
# from repo root
just kind-up                       # create the local kind cluster (e2e/clusters/kind.yaml)

# from packages/operator/
make install                       # install the CRDs into the cluster
make run                           # run the operator against the current kubecontext (foreground)
```

## Tests

```sh
make test          # envtest-backed controller suite + fast fake-client unit tests
make test-e2e      # a kind cluster of its own: the manager's image, deployed, running and serving metrics
```

- `internal/controller/*_test.go` — envtest: the three steps of a pair, the Command pod, the verdicts.
- `internal/workspace/*_test.go` — the composition, with no cluster.
- `internal/instancecache/*_test.go` — the Instance's Repo cache, with real git.

> The Makefile pins `GOTOOLCHAIN` to the `go` version in `go.mod` so local builds are reproducible and match CI. This
> avoids two `GOTOOLCHAIN=auto` drift bugs: the `golangci-lint custom` build producing a linter that refused the newer
> target, and `make test` failing with `no such tool "covdata"` from an auto-pulled patch toolchain. Override with
> `make GOTOOLCHAIN=auto <target>` to opt back into auto-selection.
