# The Orchestrator is a Kit image, and an Instance publishes its Assembly

[ADR-0008](0008-orchestrator-as-deployed-app.md) and
[ADR-0019](0019-one-converging-command-against-the-current-context.md) made the Orchestrator the one image an Instance
produces: the engine and the Instance's `workflows/` in one content-addressed image, rebuilt and rolled on every edit to
a Machine, to `jr2.config.ts`, or to a Sandbox Dockerfile under `images/`. The Harness and the operator had already
become Kit images released at one version ([ADR-0038](0038-jr2-up-builds-every-image-it-deploys.md),
[ADR-0044](0044-kit-images-live-at-a-canonical-home-a-self-host-mirrors-it.md)), so the Orchestrator was the one
jr2-owned process whose image a user built. Three costs followed. Every Machine edit rolled the daemon that hosts every
run, which is the roll [ADR-0038](0038-jr2-up-builds-every-image-it-deploys.md) moved the image map to a ConfigMap to
avoid. An installed Instance needed docker for `jr2 up` even when it had no `workspace()` and so no image of its own to
build. And a Machine edit stranded every parked run of that Workflow at the deploy
([ADR-0030](0030-a-snapshot-names-the-machine-it-was-written-under.md)), by design, because the new process could
resolve a Workflow's name only to the new Machine. The grill of 2026-10-18 split the one artifact into two.

## Decision

- **The Orchestrator is a Kit image.** `ghcr.io/snapwich/jr2-orchestrator:<kitversion>`, built content-addressed in a
  checkout and published at the version with the Harness and the operator, mirrored by `jr2 kit push`, re-homed by
  `kitRegistry` ([ADR-0038](0038-jr2-up-builds-every-image-it-deploys.md),
  [ADR-0044](0044-kit-images-live-at-a-canonical-home-a-self-host-mirrors-it.md)). It holds `@jr2/orchestrator` and its
  dependency closure and nothing of any Instance. The closure is installed hoisted at `/instance/node_modules`, and an
  Assembly lives at `/instance/.jr2/assemblies/<hash>/`, so Node's walk up from any file in an Assembly reaches the
  image's copies: that walk is the resolution rule of the next bullet. The third-party closure is pinned at the versions
  the kit's own lockfile resolves (`images/orchestrator/closure.json`, checked against the lockfile by a test and by the
  build), so one Kit tag names the same bytes on every day it is built, and the image runs the versions every test tier
  runs. The image an Instance produced retires: an installed Instance with no `workspace()` needs no docker for
  `jr2 up`.
- **An Instance publishes an Assembly.** The Assembly is the Instance's Workflows, its `jr2.config.ts`, the `file:`
  image contexts its Machines name, and what they import, staged as one tree with the Kit's packages stripped (below),
  sealed, and hashed. The tree is hoisted on both bundle paths of
  [ADR-0043](0043-the-kit-is-tested-as-installed-a-local-registry-stands-in-for-npm.md) (`pnpm deploy` too), so the
  Kit's packages are top-level entries the strip deletes, and no pnpm store name reaches the archive. The hash covers
  the tree's structure as well as its bytes: every path in byte order, each file's content, each symlink's target, each
  directory including an empty one, and no mode, so one hash names one Assembly on any host in any locale. The archive
  is a ustar tarball with pax `path`/`linkpath` records for the names ustar cannot hold, relative symlinks only, every
  entry refused that would escape the tree. `jr2 up` publishes it to the running Orchestrator over the Orchestrator's
  own API, and only `jr2 up` does: an Agent never publishes code
  ([ADR-0070](0070-a-machine-lends-its-parts-to-a-chart.md)). The config rides the Assembly because it is TypeScript too
  and the Orchestrator reads it at boot; what was Deployment env stays env (`registry`, `kitRegistry`, the Secret refs).
  The Instance manifests (ADR-0019) are no part of it: the Orchestrator never reads them, and an edit of one must not
  publish an Assembly. Rejected: one bundled file per Workflow, which breaks `import.meta.resolve` for a context a
  Machine ships and splits one lockfile into many; a config ConfigMap published beside the Assembly, which is a second
  artifact that can disagree with the first.
- **A package the Kit image ships resolves from the image, never from the Assembly.** The publisher strips
  `@jr2/orchestrator` and its whole dependency closure from the staged tree, and the Orchestrator resolves them to its
  own copies. Class identity holds by construction, not by dedupe: a second copy of `@jr2/orchestrator`, `xstate` or
  `zod` is a Machine whose Menus are empty with no error anywhere
  ([ADR-0054](0054-the-kit-ships-machines-and-a-shipped-machine-leaves-its-parts-open.md)). "Its closure", not a list of
  three, so a new kit dependency cannot reopen the hole. The Assembly keeps `@jr2/machines` and the Instance's own deps.
- **The pod of a function gets the tree of the Assembly that its run holds.** The function of a Script or of a Query
  runs in a script pod or a query pod
  ([ADR-0090](0090-a-workflows-logic-runs-as-a-script-or-a-query-and-a-write-is-a-state.md)), which imports the workflow
  file there. The Orchestrator sends the tree on the wire, without `images/` and `jr2.config.ts`: a function builds no
  image, and the config is reach and credentials, which the pod does not have. The image of these pods has the packages
  of the Kit image at the Orchestrator's version, so a module resolves in the pod as in the Orchestrator. There is no
  bundle for a Workflow here either. Each such pod gets the tree, so for an Instance with a Script or a Query `jr2 up`
  bounds its size and prints it (ADR-0090).
- **An Assembly names its exact Kit version, and the door refuses any other.** The Assembly's manifest names the
  `@jr2/orchestrator` version it was written against; admission refuses a mismatch naming both numbers, the refusal of
  [ADR-0056](0056-a-global-jr2-forwards-to-the-instances-own-and-an-instance-has-one-kit-version.md) moved to the door.
  Not semver: the kit is 0.x and its minors break, `@jr2/machines` peers exact for the same reason, and a compatibility
  range is a promise jr2 cannot test without a version matrix. Loosening is one line later; tightening after a range has
  been promised is not. So one `jr2 up` that bumps the Kit version rolls the Orchestrator image first and publishes the
  Assembly built against the new version second. The new image boots on the old pointer, whose record names the old Kit
  version, and refuses it as the door would: between the roll and the publish the Orchestrator serves and holds no
  current Assembly: for a kubelet ConfigMap period in a converge, and until the next `jr2 up` after a volume loss. In
  that window `/agents/*` answers 503 for a surface the process does not host, never 404
  ([ADR-0026](0026-a-turn-that-is-over-is-never-prompted.md)). A boot with no current Assembly restores nothing, because
  no config is bound in that window and a run that provisioned under none would fault for good; it leaves the live rows
  untouched, announces them as `waiting`, and the first publish restores them, each inside the Assembly its snapshot
  names. A run whose Assembly was published for the old Kit version is `drifted` at that publish, naming the hash and
  both versions. That verdict is final, and the collection that follows removes the Assembly: an image rolled back
  before the publish still finds every run live, an image rolled back after it does not.
- **The route is one noun and two verbs.** `PUT /assembly`, behind a **publish token**: one tarball, the Kit version and
  the content hash in headers; `200 { hash, kitVersion, workflows, held, collected }` or `4xx` carrying the walk's
  report, the old Assembly untouched. `held` lists every Assembly a live run holds, the current one first, each with the
  runs that hold it; `collected` names the Assemblies the publish let go. The publish token is not the Instance token.
  Publishing an Assembly is importing code into a process that holds the ServiceAccount, so it must cost what deploying
  an image cost: cluster write access. The token lives in the Instance's Secret beside the Instance token, `jr2 up`
  reads it through the kube API alone, and no env var and no `--url` path can supply it, so an ingress-exposed Instance
  exposes no publish door. The Instance token keeps its meaning
  ([ADR-0032](0032-the-console-unlocks-with-a-callers-credential.md)): start runs, answer Gates, read. `GET /assembly`,
  public like `GET /workflows`: the current hash and Kit version, the Assemblies held with the runs that hold them, and,
  when deployed, the digest of each ConfigMap that the process reads through a mount, so a publisher can see what the
  process reads, and each standing Workflow's state and count of held items
  ([ADR-0017](0017-pool-over-a-source-port.md)). `jr2 status` prints it; `/healthz` prints the current hash where it
  printed the content hash. A repeat publish of the current hash answers `200 { unchanged: true }` before the body is
  read; `--force` sends the PUT anyway and gets the same answer, because the hash names bytes the Orchestrator already
  holds. Rejected: an OCI artifact the Orchestrator pulls, which needs the registry that dropping docker removed; a
  ConfigMap, at 1 MiB; a git ref the Orchestrator clones, when the Orchestrator clones nothing (ADR-0051).
- **The walk runs twice, with different duties.** On the host, `jr2 up` keeps the typecheck
  ([ADR-0050](0050-what-code-names-config-declares-what-the-cli-names-discovery-finds.md)) and every duty that needs the
  host or the cluster: it loads the Instance folder with the same `loadWorkflows` and `partsOf` the Orchestrator runs,
  stages the Assembly before any cluster spend and refuses a converge whose staged Workflow set differs from the walked
  one, builds and delivers `file:` Sandbox Images keyed by the digest of each context's staged copy (the bytes the door
  and every provision hash; the folder's own copy may hold a `.env` or a `node_modules` that staging drops), writes the
  Assembly's converged ConfigMap
  ([ADR-0001](0001-agent-sandbox-runs-a-sandboxs-pod-the-operator-composes-it-and-the-orchestrator-only-asks.md)),
  materializes Secrets and held-secret Secrets, has the cache probe the bound Repos, preflights the provider, and
  refuses every Open part nobody bound in one listing, the listing the door produces too. Then it publishes, after the
  cluster objects exist and after any image roll. At the door the Orchestrator unpacks to staging, refuses a Kit package
  carried in the tree, imports the config and every `workflows/*.ts`, which is the first check (no
  `export const machine`, a `jr2Setup.createMachine` refusal), and runs the same walk to refuse what it can see: a zod
  `input` that no door reads (ADR-0033), an Open part, a secret the config does not declare, a `file:` digest absent
  from its map, a Vocabulary error, a Kit version mismatch. The door checks are true when the Assembly lands because the
  cluster work came first, and because the publish waits for the kubelet: a publish rolls no pod, and the ConfigMaps the
  converge wrote reach the process on the kubelet's own period, so `jr2 up` compares the digests `GET /assembly` reports
  with the data it applied and sends the PUT only once they agree. The server has no `tsc`: types are the author's duty
  and the typecheck is the host's gate; a type error that survives shows as an import error at the door, named in the
  refusal.
- **A publish is atomic and reloads; it never rolls.** The Orchestrator unpacks to `assemblies/<hash>/` on its own
  volume beside `state.db`, fsyncs, flips one `current` pointer, and reloads: the `reload()` the deployed entrypoint
  never used. A crash before the flip leaves the old Assembly current; after it, the new. The pod rolls only when the
  Kit version or its env changes; the Instance Secret reaches the process as env, so a pod-template digest of it rolls
  the pod when a token is minted anew, and never otherwise. The entrypoint boots from the current Assembly and never
  from the folder it starts in: a host-booted fixture publishes through the same door `jr2 up` does. Volume loss boots
  an Orchestrator that serves, announces "no Assembly", and holds no Workflows until the next `jr2 up`: degrade the
  capability, not the daemon.
- **A run holds the Assembly it started under.** A new run starts under the current Assembly. A live run keeps the one
  it started under, through restarts too: the snapshot records the Assembly hash, and restore resolves the Workflow's
  name inside that Assembly, imported once per Assembly and never registered, so `jr2 runs`, `jr2 run <name>` and
  `GET /workflows/<name>/machine` are the current Assembly's alone. The Orchestrator holds the current Assembly and
  every Assembly that a live run holds, and lets one go when no live run holds it, by reachability
  ([ADR-0039](0039-image-garbage-collects-by-reachability.md)): at boot after restore, after each publish, and on the
  hourly sweep; a hold is the live row, so a run this process failed to restore still holds its Assembly; the hash the
  `current` pointer names is a root even when this process cannot load it, so an image rolled back finds its Assembly; a
  failed removal is reported and skipped, never allowed to abandon the rest. A held Assembly lends only its Machines:
  the config that applies is always the current Assembly's, because config is reach and credentials, not a Machine, and
  a held run must meet today's `git.credentials` match, not the one it started under. The facts of a Machine that a pod
  needs are in its Assembly's converged ConfigMap, which `jr2 up` keeps while a live run holds the Assembly (ADR-0001):
  a held run's Workspace gets the Size, the images by digest, the Egress list and the Secret names of its own Machine,
  and the roots of the image sweep hold those images. The values are the current converge's: the Secrets, and the config
  and the secrets of the Instance Custodian, which is one pod for every Assembly
  ([ADR-0031](0031-menu-only-agents-run-on-the-instance-harness.md)). A held run that needs a secret, or an Effect on
  the Instance Effector, that the current converge dropped fails at that provision or that Effect, naming the held
  Assembly; so a publish strands no run whose Machine it changed, and a publish that drops a secret or an Instance
  Effect that a parked run has not yet used is the one edit that still can. A held run's `assembly` is in its status and
  in its `GET /runs` summary. The Console marks a run whose Assembly is not the current one, "older Assembly · <hash>",
  and draws it on the run's own Machine, not on the current Machine, from `GET /workflows/:name/runs/:runId/machine`; so
  the lit states are always states of the run's own Machine
  ([ADR-0032](0032-the-console-unlocks-with-a-callers-credential.md)). For a live run the route reads the Machine from
  the Assembly that the run holds. An ended run holds no Assembly, so the run's terminal write keeps its Machine, as
  structure with the Charts that it bound last compiled in and the code of its Scripts and Queries, in a table of its
  own in `state.db`, once for each distinct doc: the key is a digest of the kept doc. The Machine digest of
  [ADR-0030](0030-a-snapshot-names-the-machine-it-was-written-under.md) is not the key, because it hashes only what a
  restore needs, and two Machines that differ in a guard, a description or an Effect's command would share one copy. The
  Console draws every ended run from the route, because the status of an ended run binds no Chart. The run's row holds
  only the key, so a thousand runs of one Workflow on one Assembly keep one copy, and the terminal write adds a row only
  for a doc that the table does not have. The route serves that copy for as long as the row is kept
  ([ADR-0065](0065-a-persist-survives-a-crash-and-history-is-kept-for-a-set-time.md)), and the run sweep deletes a doc
  that no kept row names. So the collection rule above does not change for history: an ended run needs no Assembly to be
  drawn. A `drifted` run has no Machine to keep, because its Assembly could not load: the Console shows no graph for it,
  and shows its drift reason in place of the graph. So a publish strands nothing: the "editing a workflow strands its
  parked runs" consequence of [ADR-0030](0030-a-snapshot-names-the-machine-it-was-written-under.md) is retired, and
  drift is what it always meant, "I can no longer read what I saved": an Assembly that cannot load after a Kit version
  bump, or a volume that lost it. Such a run is `drifted` with a reason naming the Assembly hash and the import error;
  no new status. Drift keeps the snapshot, as it always did; `lost`, which drops it, is for a blob with nothing to keep:
  an empty snapshot, one that names no Workflow, or a live world that `reconcile` reports gone
  ([ADR-0007](0007-durable-machine-state.md)). A fault while reading a held Assembly (a permission, a record that does
  not parse) is `failed`, not drift, and the row stays live and holding
  ([ADR-0030](0030-a-snapshot-names-the-machine-it-was-written-under.md)). Rejected: report the runs a publish will
  strand and let them drift at the next restart, which turns today's loud stranding into a deferred, silent one.
- **The data plane is always wired.** `serverMain` decided at boot, from the walk, whether to wire Sandbox support at
  all; a reload can publish the first `workspace()`. The Orchestrator always wires its kube client, and a provision on a
  cluster that serves no Workspace kind of jr2's fails pointedly naming `jr2 up`. `jr2 up` keeps deciding what to DEPLOY
  for the walk's Sandboxes from its host-side walk, the Sandbox Images, the Instance's cache, the operator and
  agent-sandbox ([ADR-0019](0019-one-converging-command-against-the-current-context.md)); wiring a client is free,
  deploying those is not. The watches of its Workspace objects and Command objects
  ([ADR-0063](0063-the-orchestrator-watches-the-cluster.md)) start when the current Assembly composes a Sandbox, or at
  the first provision, so a cluster with no Sandbox kind is not watched for one.
- **The seal simplifies.** [ADR-0038](0038-jr2-up-builds-every-image-it-deploys.md)'s rule stands: the staged tree
  records nothing about where or when it was staged, so one hash names one Assembly. The `.bin` shims it rewrote are
  deleted instead: the Orchestrator runs no bin from an Assembly (an Effect runs in an Effector,
  [ADR-0068](0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md)), and a path that names the
  Assembly's own directory cannot be rewritten to a path that contains its own hash.

## Considered options

- **Keep the per-Instance image and roll less.** Rejected: nothing short of a separate artifact stops a Machine edit
  from being a pod-template change, and the roll is what strands parked runs.
- **Let an Agent publish an Assembly through an Effect holding the Instance token, behind a Gate.** Rejected: the
  Assembly is code the Orchestrator imports with its ServiceAccount and signing key in reach, so the only fence is who
  may publish, and a reviewer approving generated code under time is a weak fence for a process that holds the cluster.
  The agent path is data: [ADR-0070](0070-a-machine-lends-its-parts-to-a-chart.md).
- **Semver-compatible Assemblies.** Rejected above; one line to loosen later.
- **Keep only the current Assembly and report the runs a publish will strand.** Rejected above.
- **Hold each Assembly that a kept run names, to draw an ended run.** Rejected: an ended run needs only its Machine's
  structure and the text of its Scripts and Queries, not an Assembly that can run, and a hold for each kept row would
  keep every Assembly for `runs.retain` and grow the volume with each publish. The run's structure is kept instead.
- **Keep the Machine in each ended run's row.** Rejected: every run of a Workflow on one Assembly would store the same
  structure again, the space guard never frees rows, and the copy would add work to the synchronous terminal write. One
  copy for each distinct structure, named by the row, costs neither.
- **Draw no graph for an ended run whose Assembly is gone.** Rejected: the graph of a failed run is what a person reads
  first, and the copy in the row is small.

## Consequences

- The deployable unit of [ADR-0008](0008-orchestrator-as-deployed-app.md) is rewritten: a Kit image plus a published
  Assembly. Kubernetes objects alone do not reproduce the Workflows; the Instance repo plus `jr2 up` does, which was
  already the record and already the CI path.
- `npm i -g @jr2/cli && jr2 init && jr2 up` works with no docker on the host for an Instance with no `workspace()`,
  which closes the promise of [ADR-0044](0044-kit-images-live-at-a-canonical-home-a-self-host-mirrors-it.md) for the
  common case. A Sandbox Dockerfile edit no longer rolls the Orchestrator.
- The content hash moves off the Deployment: the Deployment's image is the Kit's, and the Assembly hash is an
  Orchestrator fact, read from `GET /assembly`, not a label `jr2 up` compares. The steady-state converge compares the
  staged hash to the current one and publishes nothing when they agree.
- The `@dist` tier publishes the Orchestrator image to its registry with the other Kit images and drives the installed
  CLI through a publish, so `PUT /assembly`, the stripping rule and the Kit version refusal execute there. The e2e
  fixture boots the same entrypoint as a host process and publishes its instance through `PUT /assembly` with the
  publish token it booted with, so every default-profile scenario crosses the door, and a restart boots from `current`.
  The `@kind` tier builds the Orchestrator image in checkout mode as it builds the Harness.

- `RunBlob` gains the Assembly hash; a blob without one cannot be vouched for and is drift, as a blob without a shape
  stamp was in [ADR-0030](0030-a-snapshot-names-the-machine-it-was-written-under.md). Greenfield: a stale volume is
  deleted, not migrated.
- Many Assemblies held means many module trees in one process. They share the Kit's packages by the resolution rule, so
  no identity problem; they are distinct directories, so Node's module cache keeps them apart.
