# A release is a pushed tag, and the publish guard is the credential

[ADR-0043](0043-the-kit-is-tested-as-installed-a-local-registry-stands-in-for-npm.md) made the accidental-publish guard
a manifest line — `publishConfig.registry: http://localhost:4873` — and named the edit of that line the "we are ready"
commit. Preparing the first real publish (2026-09-20) found the guard has no exit: `publishConfig` outranks `--registry`
by design, so the edit that lets the kit reach npmjs is the same edit that breaks every reader of the guard at once —
`packages/cli/test/publish.test.ts` asserts a localhost registry, `scripts/dist-publish.sh` refuses any other, and the
`@dist` fixture publishes to whatever the manifest names. After the flip the local loop cannot publish at all, and
flipping it back per release keeps the unit gate red for the length of the release. The property that made the guard
strong is the property that makes it unreleasable. This ADR amends ADR-0043's guard and settles the rest of the release:
version, images, gate, trigger.

## Decision

- **The guard is the credential, not the manifest.** `publishConfig.registry` leaves every manifest. The only holder of
  an npmjs credential is the release job, and it holds no token: it publishes with npm trusted publishing (OIDC from
  GitHub Actions), so nothing long-lived exists to leak. A `pnpm -r publish` on a dev box reaches npmjs and fails
  `ENEEDAUTH`, which is the guard — an absence that cannot be edited past, where the manifest line was a presence that
  had to be. `publishConfig.access: public` stays on every public package, because a scoped package's first publish is
  402 without it. `scripts/dist-publish.sh` passes `--registry` again, and `publish.test.ts` inverts: it asserts that
  **no** public manifest names a registry, so the old guard cannot be smuggled back in one package and silently pin a
  release to localhost.
- **Lockstep, and `main` carries the next version.** One number across `packages/*` and `templates/default`, because
  [ADR-0019](0019-one-converging-command-against-the-current-context.md)'s one release train already reads a single
  `KIT_VERSION`, ADR-0043's scaffold pins two packages at one exact number, and `workspace:*` packs to an exact
  inter-dependency — independent versions would need ranges, and 0.x ranges break. `0.0.0` stops being special: it was
  the ephemeral registry's value only because nothing was released, and a fresh verdaccio publishes any version cleanly.
  `just release patch|minor|major` (or an explicit version) computes the number the way `npm version` does, writes it to
  every manifest and the template, runs the unit gate (`init.test.ts` is the tripwire), commits, and tags `v<ver>`.
  Nothing rewrites a version at publish time: a loop that edits manifests tests edited manifests (ADR-0043), and a
  checkout `KIT_VERSION` must read the number the checkout will ship.
- **The tag push is the release, and the train runs in order.** `release.yml` runs on `v*`. Its first job refuses if the
  tag disagrees with any manifest, and then asks every other refusal of the publish
  (`scripts/publish.sh --stage --check`: the tree, the ref, the strict docs build, no output block not yet run). These
  take seconds, so a tag that cannot publish starts no tier. Then the full gate, as parallel jobs that each need that
  first one — unit, harness conformance, the default e2e profile and the docs site build in one job; `@kind` as seven
  shards of its `kind` profile, one job of its `@docker` scenarios and one job of the scenarios that change a fact of
  the whole cluster, each with one worker, on a kind cluster of two nodes that its own runner creates (the operator's
  own e2e job already works this way); and `@dist` on one more — so the installed path is proven on the tree that
  publishes, not on a maintainer's box the day before. The tiers are jobs and not steps of one job because one runner
  ran them in series: v0.5.0's job spent 37 minutes in `@kind` alone, two workers being the most a 4-vCPU runner held,
  and then failed at a refusal of the publish that takes a second. Only when every tier job passes does the one job that
  holds the rights run: `scripts/kit-push.sh ghcr.io/snapwich` (multi-arch, `GITHUB_TOKEN` with `packages: write`), and
  **only then** npm: each public package is packed with pnpm, which rewrites `workspace:*` to the exact version, and
  **staged** with `npm stage publish`, the client that speaks trusted publishing — in pnpm's topological order,
  dependencies first, skipping a version npm already holds live so a re-run converges. The order is the contract: a
  package whose images are not at the home fails at pull on the user's first `jr2 up`
  ([ADR-0044](0044-kit-images-live-at-a-canonical-home-a-self-host-mirrors-it.md)); images with no package are inert,
  and stay so while the packages sit staged. A second job, `pages`, follows the release job and deploys the docs site of
  the same tree to GitHub Pages
  ([ADR-0072](0072-the-docs-ship-inside-the-kit-and-an-instances-agents-md-indexes-them.md)). It does not wait for the
  npm approval, so the site can be ahead of the live packages until the maintainer approves them.
- **Each job that pulls or builds asks a mirror of Docker Hub first.** The `kind`, `dist` and `release` jobs pull from
  Docker Hub with no login: kind's node image and the base image of each build. Docker Hub limits the requests of an
  address with no login, and hosted runners share addresses: the first run of v0.12.0 failed in each `@kind` shard and
  in `@dist` at the pull of the node image, before a test ran. The jobs set Google's public mirror, `mirror.gcr.io`, in
  the runner's Docker daemon and in buildx's default configuration (`.github/actions/docker-hub-mirror`). Each asks the
  mirror first and Docker Hub when the mirror has no answer, so the mirror adds no failure. A login was rejected: it
  needs a token, and the workflow holds none.
- **A manual start of `release.yml` proves a change on the runners before a tag, and publishes nothing.** No other way
  runs a `@kind` shard on a hosted runner, and a tag that fails there stays in the repository with no release. A manual
  start (`workflow_dispatch`) runs the tiers on the ref that it names; with its input `shard` it runs that one `@kind`
  shard alone. The job that holds the rights and the job of the docs site run only for a pushed `v*` tag, and the
  refusals of the first job, which are of a tag, do not run.
- **The heavy tiers run each Sandbox on Kata, and a runner with no KVM fails the job.** The `kind` and `dist` jobs make
  their clusters from jr2's kind config files, which give a node the host's `/dev/shm` and the cgroupfs driver
  ([ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)). Their first step
  fails with one line when the runner has no `/dev/kvm`, and each `@kind` shard fails after its warm converge unless its
  node has jr2's Kata (`just e2e-kind-require-kata`). The tier never runs at the Level `node`
  ([ADR-0089](0089-jr2-states-what-a-sandbox-requires-of-its-cluster-and-proves-it.md)) in place of Kata: a release that
  passed on the node's kernel would ship a Kata path that no tier ran. A probe on 2026-11-29 measured a hosted
  `ubuntu-latest` runner: `/dev/kvm` present, 4 cpus, 16 GB of memory, 7.9 GiB of `/dev/shm`, 107 GB of free disk;
  kata-deploy installed in 153 s, and a pod on `kata-jr2` was Ready 2.5 s after its create, on a guest kernel with
  seccomp mode 2. On Kata a scenario with one Workspace asks 1.8 cpu (the control pods' 900m, and the Workspace's
  Custodian, its Size and the RuntimeClass's 250m overhead,
  [ADR-0060](0060-a-workspace-states-its-size-and-jr2-reserves-all-of-it.md)), and two at once with the system pods' 1
  cpu ask more than the 4 cpu of the runner, so each shard runs one worker, and the shards are twice as many as two
  workers needed. One node of the runner does not place every scenario of one worker either: the tier's scenario of two
  Pool workers' nested Workspaces holds four at once and asks 3.3 cpu. So each shard's kind cluster has two nodes that
  both take pods (`e2e/clusters/kind-runner.yaml`, which `just e2e-kind-up` takes from the job): each node reports the
  runner's 4 cpu, so the two place 8 cpu of requests on 4 real ones. On a 16-cpu host, with each of two kind nodes
  allocating 4 cpu and both pinned to 4 host cpus, one worker ran the whole tier with each Sandbox on Kata, 128
  scenarios, in 201 minutes, and each passed (2026-12-10); on one such node, with a Custodian that asked 350m, the
  scenario of four nested Workspaces and a Handoff scenario each failed on `Insufficient cpu`. With QEMU, a Sandbox of
  the tier's Size keeps 1.4 GiB of guest memory in `/dev/shm`, and the largest Sandbox of the tier (2 GiB, 1 cpu) keeps
  about 2.4 GiB and asks 1.25 cpu with the overhead. The two nodes mount the runner's one `/dev/shm`, and QEMU gives the
  file of each VM a name of its own and removes the name at once, so the VMs of the two nodes share no file. A scenario
  of the tier's nested Workflows holds up to four Sandboxes of 1 GiB, which keep 5.6 GiB there. So the runner's 7.9 GiB
  holds each scenario. The `@dist` tier has no scenario with a Sandbox, so its job proves the packed Kata manifest and
  not an install of Kata ([ADR-0043](0043-the-kit-is-tested-as-installed-a-local-registry-stands-in-for-npm.md)).
- **The job stages; the maintainer approves.** Each trusted publisher is configured for `npm stage publish` only, so the
  tag produces one staged tarball per public package and one 2FA approval per package (`npm stage approve`, dependencies
  first) makes them live. This is the one human act a release keeps, and it is kept on purpose: the job's identity is
  bound to the repository and the workflow file, so a stolen GitHub session or a bad edit to that file could otherwise
  publish under the project's name; staged, it can stage and nothing more. It is not a runbook step — nothing has to be
  remembered in order, the staged tarballs wait.
- **Two executors of one train.** `scripts/publish.sh` is the irreversible half — images, then packages, dependencies
  first, live versions skipped — and the job runs it with `--stage`. A maintainer runs it as `just publish` from the
  pushed tag when a 0.x release cannot wait the job's hour: `npm publish` with a 2FA prompt per package in place of an
  approval, and the job converges behind it. The checks are the same in both (lockstep, clean tree, HEAD is the pushed
  tag), and so is the guard: a login alone publishes nothing under write-2FA, so a dev box holds no credential that
  publishes by itself.
- **`ci.yml` on push and PR is the light gate**: frozen install, typecheck, format check, `pnpm -r test`, the default
  Cucumber profile — minutes, no docker. The heavy tiers run on the tag and by hand (`just e2e-kind`, `just e2e-dist`)
  when a change touches build, deploy, or dist code.
- **`@jr2/machines` peers on `@jr2/orchestrator` exactly.** `workspace:*` stays; a Machine is written against one
  orchestrator, and a mismatched pair fails at install with a peer error instead of at run.
- **`engines.node: ">=24"` on every public package and the root.** Every runtime the kit runs in is Node 24 already
  (both Kit Dockerfiles, the instance Dockerfile, the `registerHooks` bin); the root's `>=22` was the straggler.

## Considered options

- **Keep the localhost line; the release job rewrites it before publish.** Rejected by ADR-0043's own rule — the
  published manifest would be one no tier tested.
- **Point the manifests at npmjs; the dist loop rewrites them to localhost.** The same objection inverted: the tier that
  proves the tarballs would test a manifest the release never ships.
- **A `prepublishOnly` guard** (refuse unless localhost or `JR2_RELEASE=1`). In-tree, but it rests on pnpm exposing the
  effective registry to lifecycle scripts, and a one-variable bypass is a guard shaped like a suggestion.
- **CI stamps the version from the tag; `main` stays `0.0.0`.** Rejected twice: edited manifests, and a checkout's
  `KIT_VERSION` would read `0.0.0` forever.
- **Changesets in fixed mode.** The right tool once there are contributors and changelogs; today it is a version PR in
  front of a five-file edit. The contract it would implement — tag equals manifests, lockstep — is the one chosen here,
  so adopting it later changes no ADR.
- **`workflow_dispatch` with a version input.** CI would make the bump commit, so the gate runs on a tree the maintainer
  never saw at that version.
- **The `kind` job on the node's kernel, and a committed record of a local Kata run as a gate of `just release`.** The
  choice if a hosted runner could not run Kata. The probe of 2026-11-29 showed that it can, and a record of a run on a
  maintainer's host is a run of another host, which a release gate must not take in place of a run of the tagged tree.
- **Manual `just kit-push` before tagging.** A runbook step in front of a release (ADR-0019 calls that an interface
  failure), and nothing checks the images exist before npm publish.

## Consequences

- ADR-0043's "What publishes, and the guard" is amended: the guard is credential absence; the "we are ready" commit is
  no longer an edit, it is the first pushed tag. Its consequence "localhost `publishConfig` … is the real shipping
  configuration" no longer holds; the rest of that list does.
- **Bootstrap, once:** create the `jr2` org on npmjs (a scope is a user or an org), publish the first version by hand
  with a token — npm attaches a trusted publisher only to a package that already exists — then configure the trusted
  publisher on each public package and revoke the token. Each new public package needs the same step once: publish its
  first version by hand before the first tag that holds it, or that tag's `npm stage publish` of it fails. After that no
  token that publishes on its own exists anywhere: the job's identity stages, a maintainer's login needs its second
  factor. Likewise once: make the three GHCR packages public after the first push, because GHCR creates them private.
- `publish.test.ts` asserts no registry, `access: public`, and `engines`; `dist-publish.sh` drops its manifest read-back
  and passes `--registry`; the `@dist` fixture takes its registry from `JR2_DIST_PORT`'s default rather than the
  manifest; `kit-push.sh`'s cli-vs-orchestrator cross-check widens to every manifest; `just release` is new;
  `.github/workflows/` gains `ci.yml` and `release.yml`.
- A release costs a runner kind cluster and roughly ten minutes of docker. Accepted: it is the only time the installed
  path must be proven on the exact tree that ships.
- The public tarballs gain the npm-page fields (`description`, `repository` with `directory`, `homepage`, `bugs`,
  `keywords`) and a README each; the root README's "only scaffolding exists" line goes.
