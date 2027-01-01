# operator

jr2's operator: it composes a Sandbox and its Custodian from a Workspace object, a Command pod from a Command
object, and a script pod or a query pod from a Function object. The same binary is the Instance's Repo cache (`/manager instance-cache`, its own image
`images/repo-cache/Dockerfile`) and `jr2 up`'s two short reads of a Sandbox node (`/manager node-read`,
`/manager guest-read`). The manager refuses a first argument that is not a flag and not one of these subcommands
(exit 2), so a stale subcommand never starts a manager. A standalone Go module (kubebuilder / controller-runtime). See
[ADR-0001](../../docs/adr/0001-agent-sandbox-runs-a-sandboxs-pod-the-operator-composes-it-and-the-orchestrator-only-asks.md)
and [ADR-0051](../../docs/adr/0051-a-repo-is-a-slot-on-the-workspace-and-a-cache-in-the-instance.md).

- **Group/Version:** `jr2.dev/v1alpha1`, **Kinds:** `Workspace`, `Command`, `Function`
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
time, but for a Sandbox whose pod the container runtime never started, which it replaces one time when the node's kubelet is 1.36 or later (`replaceSandbox`,
`status.replaced`). It judges `Lost` by UID (ADR-0021), and copies the pods' facts into the status (ADR-0063). The composition itself is
pure code in `internal/workspace/compose.go`.

## The Function object (ADR-0001, ADR-0090)

A `Function` (`functions.jr2.dev`) is the Orchestrator's ask for the pod of one function: a query pod, or a script pod.
A script pod is ready in the pool, for one selection of the converged ConfigMap, until its object names the Workspace
object that took it. `FunctionReconciler` (`internal/controller/function_controller.go`) makes the pod one time, writes
its address and the Levels of its node into the status, and deletes the pod with the object. It dials no such pod.

- **The pool** (`functions.readyScriptPods` in the converged ConfigMap): the operator makes no more ready pods of one
  selection of one Assembly than its size. An object above the size waits. The Orchestrator writes the objects, and it
  deletes the ready ones of an old Assembly. The operator watches no node, so it reads the Levels of a ready pod's node
  again each 30 seconds.
- **The take:** the operator makes the Workspace object the controller owner of the Function object. It adds the two
  opt-outs of a voluntary disruption (ADR-0060) to the live pod when the pod has the selection of the Workspace, and its
  node each Level that the Sandbox of the Workspace needs. If not, it deletes the pod and refuses the object.
- **The composition** is in `internal/workspace/function.go`. `functionCommand` there is what starts the
  program, and `queryLaunch` is what a query pod starts it through (ADR-0089).

## Where a Sandbox lands (ADR-0089)

A Sandbox and a Command pod land only on a node that has each Proof that the Workspace needs, on the RuntimeClass that
those Proofs name: the Requirements, the function `work`, and with Docker access the function `docker`. Before it makes anything of a pair, the operator reads two things past its cache:

- **The cluster's record**, the ConfigMap `jr2-system/jr2-cluster` (`internal/workspace/clusterrecord.go`): the
  RuntimeClasses that a Sandbox may use, and each lower Level that the cluster's admin accepted. A cluster with no
  record has the default runtime and each full Level.
- **The Proofs of the nodes** (`internal/workspace/proofs.go`): the labels
  `<requirement>.proof.jr2.dev.node-restriction.kubernetes.io/<RuntimeClass>`, which a kubelet cannot write on its own
  node, and the annotation `jr2.dev/proofs`, which holds the node's uid and kernel version at the Trials.

The pod selects the labels, and names each node whose labels are not backed by the annotation to stay off it. The
RuntimeClass is the first one of the record that has a proven node. While none has one, the operator makes no Sandbox:
`status.unproven` names the Proof that no node has, or the proven node that `jr2 up` left out, and what helps. The operator selects again each 30 s. A
Command pod has the RuntimeClass of its Sandbox, so it is made, and waits. A record or a node list that the operator
cannot read is a wait, with the cause in the object's status. A script pod needs the four Requirements of a Sandbox and
no function of one (`SelectScriptNodes`). A query pod has no RuntimeClass, and lands on each node with the Proof `query`
(`SelectQueryNodes`), whose label ends with `query_pod` in place of a RuntimeClass. The operator runs no Trial, and its one right on nodes is
`list`.

## The contracts (files)

- `testdata/converged.json` is one complete converged ConfigMap. `testdata/converged.cli.json` is the one that
  `jr2 up`'s own code writes. A Go test parses each `testdata/converged*.json`, with unknown fields refused, and
  composes each pod of it; a test of `packages/cli` compares the writer's output to `converged.cli.json`.
- `testdata/cluster-record.cases.json` and `testdata/proofs.cases.json` hold the cases of the cluster's record and of
  the Proofs of a node, the refused ones too, and the Proofs that a Sandbox needs for each accepted Level. A Go test and
  a test of `packages/cli` read both files.
- `testdata/pair-policy.json` holds the label keys of a pair and the form of its NetworkPolicies: a contract for a
  controller of another owner (ADR-0089), and what the Trial of the Fence uses. A Go test writes it from the operator's
  own policies, and a test of `packages/cli` reads it.
- `testdata/function-pods.json` holds the labels of the pods of a function and the fields that decide what such a pod can
  reach and what it holds, which the operator writes, and the one NetworkPolicy that closes them, which `jr2 up` writes
  (ADR-0084). A Go test compares the operator's pods with it, and another one gives the policy to a real API server. Tests
  of `packages/cli` compare it with the pod of the Trial (ADR-0089) and with the policy that `jr2 up` applies.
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

- `internal/controller/*_test.go` — envtest: the three steps of a pair, the Command pod, the pod of a function, the verdicts.
- `internal/workspace/*_test.go` — the composition, with no cluster.
- `internal/instancecache/*_test.go` — the Instance's Repo cache, with real git.

> The Makefile pins `GOTOOLCHAIN` to the `go` version in `go.mod` so local builds are reproducible and match CI. This
> avoids two `GOTOOLCHAIN=auto` drift bugs: the `golangci-lint custom` build producing a linter that refused the newer
> target, and `make test` failing with `no such tool "covdata"` from an auto-pulled patch toolchain. Override with
> `make GOTOOLCHAIN=auto <target>` to opt back into auto-selection.
