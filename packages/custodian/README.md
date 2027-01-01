# custodian

The Effector and `proxy` of a Custodian, and the guest agent that they and the Harness talk to. The Custodian's third
container, the Harness, is [`packages/harness`](../harness).

A standalone Go module, `github.com/snapwich/jr2/packages/custodian`, with no `package.json`: npm does not get it. It
ships in the Kit images. The operator, which composes the pods, is a Go module of its own
([`packages/operator/`](../operator)), and the two share no code.

| Program           | What it is                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cmd/effector`    | The Effector, the `effector` container of a Custodian ([ADR-0068](../../docs/adr/0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md)).                                                                                                                                                                                                               |
| `cmd/jr2-proxy`   | `proxy`, the container of a Custodian that holds the Held secrets ([ADR-0059](../../docs/adr/0059-a-harness-holds-stand-ins-and-the-custodian-holds-the-keys.md)).                                                                                                                                                                                                            |
| `cmd/jr2-guest`   | The guest agent, the first process of a Sandbox and of a Command pod ([ADR-0084](../../docs/adr/0084-a-sandboxs-only-network-leads-to-the-custodian.md)).                                                                                                                                                                                                                     |
| `cmd/jr2-install` | The command of a Sandbox's init container, which fills `/opt/jr2` ([ADR-0037](../../docs/adr/0037-a-sandbox-image-is-built-or-brought-jr2-adds-only-the-guest-agent.md)).                                                                                                                                                                                                     |
| `cmd/jr2-launch`  | The first program of a query pod, which puts jr2's own seccomp filter (`internal/syscallfilter`) on it. The pod of the Trial of a query pod starts through it too ([ADR-0089](../../docs/adr/0089-jr2-states-what-a-sandbox-requires-of-its-cluster-and-proves-it.md)).                                                                                                       |
| `cmd/jr2-probe`   | The exec probe of jr2's containers ([ADR-0063](../../docs/adr/0063-the-orchestrator-watches-the-cluster.md)), and the programs of the Fence's Trial ([ADR-0084](../../docs/adr/0084-a-sandboxs-only-network-leads-to-the-custodian.md)) and of the Trial of a query pod ([ADR-0089](../../docs/adr/0089-jr2-states-what-a-sandbox-requires-of-its-cluster-and-proves-it.md)). |

Some contracts have a side in another package, and shared files hold the sides equal:

- The Effector's wire: `internal/wire`, and `effector-wire.ts` of `@jr2/orchestrator`. The files are in
  `testdata/wire/`.
- The guest protocol: [`proto/`](../../proto) defines it
  ([ADR-0088](../../docs/adr/0088-the-guest-protocol-is-defined-in-protobuf-and-each-end-refuses-what-it-does-not-know.md)).
  `just guest-protocol` writes `internal/guestpb`.
- The config files of `proxy` and of the Effector, which the operator writes: `testdata/pair-config.composed.json`.
- The ranges of the dial guard (`internal/dialguard`), of which the Repo cache has a copy:
  `testdata/dial-guard.cases.json`.

```sh
just custodian-test   # loopback only: no docker and no cluster
just custodian-lint
```
