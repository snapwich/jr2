# operator

jr2's operator: it composes a Sandbox and its Custodian from a Workspace object, and a Command pod from a Command
object. The same binary is the Instance's Repo cache (`/manager instance-cache`, its own image
`deploy/repo-cache/Dockerfile`) and `jr2 up`'s two short reads of a Sandbox node (`/manager node-read`,
`/manager guest-read`). A standalone Go module (kubebuilder / controller-runtime). See
[ADR-0001](../docs/adr/0001-agent-sandbox-runs-a-sandboxs-pod-the-operator-composes-it-and-the-orchestrator-only-asks.md)
and [ADR-0051](../docs/adr/0051-a-repo-is-a-slot-on-the-workspace-and-a-cache-in-the-instance.md).

- **Group/Version:** `jr2.dev/v1alpha1`, **Kinds:** `Workspace`, `Command`
- **Module:** `github.com/snapwich/jr2/operator`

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

## The contracts with `jr2 up` (files)

- `testdata/converged.json` is one complete converged ConfigMap. `testdata/converged.cli.json` is the one that
  `jr2 up`'s own code writes. A Go test parses each `testdata/converged*.json`, with unknown fields refused, and
  composes each pod of it; a test of `packages/cli` compares the writer's output to `converged.cli.json`.
- `testdata/proxy.composed.json` and `testdata/effector.composed.json` are the files that the operator writes into
  the pair's ConfigMap for each Workspace of `converged.json`. A test of the `effector` module parses each one with
  `proxy`'s and the Effector's own readers.
- `testdata/repo-cache.objects.json` is the cache's StatefulSet, Service and NetworkPolicy for one fixed Shape
  (`internal/instancecache`). `go test ./internal/... -args -update` writes the operator's golden files again.

## The old design that stays for now

`jr2 up` and the tests of `packages/cli`, `packages/harness` and `packages/orchestrator` still use parts of the old
design, so they stay in this module until those packages stop using them: the `Repo` kind of `core.jr2.dev` and its
controller, the node cache agent (`internal/repocache`, `/manager repo-cache`), its read-only view
(`internal/repoview`, `/manager repo-view`), the Repo gate (`internal/repogate`), the Sandbox's fetch programs
(`internal/uploadpack`, `internal/lfstransfer`, `cmd/jr2-upload-pack`, `cmd/jr2-lfs`), and the image's git, git-lfs,
ssh, nft and CNI plugins (the DaemonSet `jr2-fence-node`). The manager refuses a first argument that is not a flag and
not one of its subcommands (exit 2), so a stale subcommand never starts a manager.

## Local dev loop

Requires `kind`, `kubebuilder`, `kubectl`, Docker, Go 1.26+.

```sh
# from repo root
just kind-up                       # create the local kind cluster (deploy/kind.yaml)

# from operator/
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
