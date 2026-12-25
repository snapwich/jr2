<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/site/public/jr2-mark-dark.svg">
    <img alt="jr2" src="docs/site/public/jr2-mark-light.svg" height="96">
  </picture>
</h1>

Next-generation [`jr`](https://www.richsnapp.com/article/2026/03-30-automating-your-agents) orchestrator. A kit for
building agentic workflows modeled as [xstate](https://xstate.js.org) state machines, where each Agent runs in its own
host-isolated Kubernetes pod (Sandbox), hosted by jr2's own Harness (ADR-0027, built on
[pi-agent-core](https://github.com/earendil-works/pi)). Local development runs on [kind](https://kind.sigs.k8s.io/)
(Kubernetes in Docker).

## Documentation

The documentation is on the **[docs site](https://snapwich.github.io/jr2/)**. It describes the latest release. Its
source is [docs/site/](./docs/site/).

| Section                                                                    | Read it to                                                                                                           |
| -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| [Why jr2](https://snapwich.github.io/jr2/why)                              | Learn which problem jr2 solves.                                                                                      |
| [Get started](https://snapwich.github.io/jr2/get-started/install)          | Install the CLI, create an Instance, connect a model and run an Agent in a Sandbox.                                  |
| [Concepts](https://snapwich.github.io/jr2/concepts/machines-and-workflows) | Learn what you write (Machines, Agents, Gates, Effects, Workspaces) and what runs where.                             |
| [Guides](https://snapwich.github.io/jr2/guides/start-a-run)                | Do one task, for example start a run, answer a Gate, use a hosted provider or push a branch.                         |
| [Reference](https://snapwich.github.io/jr2/reference/cli)                  | Find the CLI, `jr2.config.ts`, the HTTP API, the Authoring surface, `@jr2/machines`, the glossary and the decisions. |

In this repository:

- [GLOSSARY.md](./GLOSSARY.md) defines the terms. This README and the docs use each term with that meaning only.
- [docs/adr/](./docs/adr/) records the architecture decisions (ADRs).
- [docs/site/README.md](./docs/site/README.md) tells how to write a page for the docs site.

## Packages

| Path                       | Lang | What it is                                                                                                                |
| -------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------- |
| `packages/cli/`            | TS   | The `jr2` binary: each command of the [CLI reference](https://snapwich.github.io/jr2/reference/cli) (ADR-0009).           |
| `packages/orchestrator/`   | TS   | The Orchestrator: xstate runtime, HTTP API + Console, Actors, and the Authoring surface.                                  |
| `packages/harness/`        | TS   | jr2's own Harness (ADR-0027): hosts the Agents in the `harness` container of each Custodian, outside every Sandbox.       |
| `packages/machines/`       | TS   | The Machines that the kit ships, with their parts Open for a composer to bind (ADR-0054).                                 |
| `packages/agent-protocol/` | TS   | What the Orchestrator and the Harness share: the Harness wire, the mutual TLS and its keys, and the log form.             |
| `packages/operator/`       | Go   | Kubernetes operator: composes each Sandbox and its Custodian, and each Command pod (ADR-0001); the Repo cache (ADR-0051). |
| `packages/custodian/`      | Go   | The Effector and `proxy` of each Custodian (ADR-0068, ADR-0059), and the guest agent of each Sandbox (ADR-0076).          |

`packages/custodian/` and `packages/operator/` are standalone Go modules; the other `packages/*` are pnpm workspace
packages. `e2e/` has the acceptance suite (ADR-0010), and `evals/` measures real models (ADR-0066). `proto/` defines the
guest protocol (ADR-0088), `templates/default/` is the Instance that `jr2 init` writes, `scripts/` has the scripts of
the release and of the tests, and `docs/intro/` is a talk with its demo Instance. `orchestrator`, `operator`, `harness`,
`proxy`, `effector`, `guest`, `sandbox`, `repo-cache` and `dockerd` ship as the Kit images (ADR-0038); the Dockerfile of
each is in `images/<name>/`. Each Workspace has a Custodian, outside its Sandbox, with the containers `harness`, `proxy`
and `effector` (ADR-0059, ADR-0084). The Pinned images are agent-sandbox's controller (ADR-0001) and the three images of
kata-deploy (ADR-0085).

## Status

Pre-1.0. The instance-facing packages publish to npm as `@jr2/{cli,orchestrator,agent-protocol,machines}`; 0.x minors
break.

## Prerequisites

- Node.js >= 24, pnpm
- Go >= 1.26 (`packages/custodian/`, `packages/operator/`)
- Docker, kubectl, [just](https://github.com/casey/just)
- For a local cluster and the `@kind` tier: [kind](https://kind.sigs.k8s.io/), the
  [cilium CLI](https://github.com/cilium/cilium-cli) (ADR-0084), and KVM on the host for Kata (ADR-0085)

## Work on jr2

```sh
pnpm install
pnpm -r test                                   # the unit tests of each TypeScript package
pnpm --filter @jr2/e2e test:e2e --parallel 8   # the acceptance suite, with no cluster
just --list                                    # the other recipes: clusters, images, the other tiers
```

`make test` in `packages/custodian/` and in `packages/operator/` runs the tests of each Go module.
[AGENTS.md](./AGENTS.md) has the rules for a change, for a person and for an agent, and [e2e/AGENTS.md](./e2e/AGENTS.md)
tells what each test tier needs.

## Releasing

One release train (ADR-0019/0055): the npm version is the Kit image tag, every manifest carries the one number, and the
tag push is the release.

```sh
just release minor          # bump, gate, commit `release: x.y.0`, tag vx.y.0
git push origin main vx.y.0
```

The tag runs `.github/workflows/release.yml`: the publish's refusals first, then every tier in parallel jobs (`@kind` as
eight shards, each on its own runner kind cluster with each Sandbox on Kata), the Kit images to `ghcr.io/snapwich`, then
the public packages **staged** on npm by trusted publishing. Approve them with 2FA, dependencies first
(`npm stage list`, then `npm stage approve <stage-id>`, or the Staged Packages tab on npmjs.com), and the release is
live. Or, when a release cannot wait on the job, `just publish` from the pushed tag does the same half by hand — images,
then `npm publish` with a 2FA prompt per package — and the job converges behind it. Either way the guard is the
credential: the job holds no token, and a login without its second factor publishes nothing.

## License

[MIT](./LICENSE) © Rich Snapp
