# packages/operator: the operator

[README.md](./README.md) tells what the operator does, its contracts with the other packages, and its development loop.
The module is made with Kubebuilder (`go.kubebuilder.io/v4`). Run each `make` target in this folder.

## Generated files: do not edit

| File                                 | Its source                                                | Its target       |
| ------------------------------------ | --------------------------------------------------------- | ---------------- |
| `config/crd/bases/*.yaml`            | the types and markers in `api/jr2/v1alpha1/`              | `make manifests` |
| `config/rbac/role.yaml`              | the `+kubebuilder:rbac` markers in `internal/controller/` | `make manifests` |
| `api/jr2/v1alpha1/zz_generated.*.go` | the types in `api/jr2/v1alpha1/`                          | `make generate`  |
| `PROJECT`                            | the `kubebuilder` CLI                                     |                  |

Keep each `+kubebuilder:scaffold:*` comment: the `kubebuilder` CLI writes its code there.

## After a change

- After a change of a `*_types.go` file or of a marker: `make manifests generate`, and commit what it writes.
- After a change of a `.go` file: `make lint` and `make test`. `make test` also makes the generated files, and runs the
  controllers against a real API server (envtest).
- `make test-e2e` makes a kind cluster of its own, and deletes it after. Do not point it at another cluster.
