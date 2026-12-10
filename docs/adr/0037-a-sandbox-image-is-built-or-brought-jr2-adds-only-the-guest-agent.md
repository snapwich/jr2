# A Sandbox Image is built or brought; jr2 adds only the guest agent, at pod time

Working tools execute in the Sandbox
([ADR-0076](0076-an-agents-control-credential-lives-only-where-no-workspace-code-runs.md),
[ADR-0028](0028-what-an-agent-may-do-to-the-workspace-is-part-of-its-definition.md)), so the tools an Agent can reach
are whatever its image carries: a toolchain is the one part of a Sandbox a user genuinely owns. Users own toolchains in
two shapes: a Dockerfile the instance iterates on locally, and an image already baked, versioned, and hosted on their
own registry. jr2 needs one program of its own in that filesystem, the guest agent, and the constraint that decides the
mechanism is ownership: the user's image must stay the user's, with zero jr2 layers, zero rebuild, and zero opinions
about its `USER`, `HOME`, or entrypoint. Any build-time modification makes "bring your own image" impossible (jr2
becomes the owner of every build) and promotes incidental image properties into contract items.

## Decision

- **Two origins, one meaning.** A built Sandbox Image is a docker context the Machine names,
  `workspace(body, { image: import.meta.resolve("./image") })`, a `file:` URL to the folder, which a package ships
  beside its Machine and `jr2 up` finds by walking the registered Machines
  ([ADR-0049](0049-a-machine-carries-its-parts-and-composes-by-invoke.md)). The build context is **that directory**, so
  the content hash covers exactly what the build can see and a workflow edit invalidates no image; there is no
  cross-image `FROM`. `jr2 up` builds it, content-tags it, and delivers it
  ([ADR-0038](0038-jr2-up-builds-every-image-it-deploys.md)). **Or a registry ref**: a `workspace()`'s `image` may name
  an image jr2 never builds, baked and hosted by the user, pulled by the cluster, its tag discipline its owner's. The
  two are distinguishable by shape (a `file:` scheme is a context; anything else is a ref). Resolution is: the wrapper's
  `image` → the Instance's `images/default` → the kit's stock Sandbox Image, `jr2-sandbox:<kitversion>`. The middle step
  is a **path convention, not discovery**: `jr2 init` scaffolds `images/default/Dockerfile`, `jr2 up` builds that one
  folder when it exists, and a `workspace()` that names nothing gets it, so a local Machine never has to spell
  `import.meta.resolve("../images/default")`. A `file:` URL that names no folder fails at `jr2 up`; a ref is the
  cluster's to pull.
- **The guest agent arrives by a copy at pod time, never by build.** Every Sandbox has a volume at `/opt/jr2`, an
  emptyDir in memory, and an init container of a Kit image copies jr2's files into it: the guest agent, a static git-lfs
  ([ADR-0053](0053-a-fetch-inside-the-sandbox-asks-the-cache-and-the-cache-asks-the-remote.md)), a static ripgrep, jr2's
  git config (below) and the CA files ([ADR-0059](0059-a-harness-holds-stand-ins-and-the-custodian-holds-the-keys.md)).
  They are some megabytes, and each program is a static binary, so it runs on any C library. Each container that mounts
  the volume mounts it read-only. The **command** of the container of the Sandbox Image is the guest agent. The image
  the pod runs is the user's, byte-for-byte: no appended layers, no rewritten Dockerfile, no jr2 knowledge inside it.
  Its own `USER` and `HOME` are respected: the human who execs in lands in the environment the image's author built,
  dotfiles included. Its `ENTRYPOINT`/`CMD` do not run, because a container has one command and the guest agent must own
  it: its death must be the container's death, so that the pod's probe and its restart tell the truth
  ([ADR-0061](0061-a-memory-kill-ends-the-agents-processes-not-the-sandbox.md)). A **built** image that declares no user
  runs as uid 1000 with `HOME=/home/jr2` on an emptyDir as the fallback: jr2 learns "declares none" for free at build
  time (`docker inspect`) and records it beside the ref. A **brought** ref is never inspected, which is the point of
  refs, so the fallback cannot apply: a ref must declare a numeric non-root `USER` itself, and one that would run as
  root fails at provision with an error that names that line (never as the kubelet's silent
  `CreateContainerConfigError`). A process the image _wants_ running is not lost: it has its own seat, the User
  Container ([ADR-0005](0005-sandbox-pod-composition.md)).
- **The Harness is not in the image, and needs nothing from it.** It is a container of the Sandbox's Custodian, from the
  kit's own image (ADR-0076). So a Sandbox Image owes no node and no C library to jr2.
- **A guest harness's program arrives by an image volume.** This is the design of a guest harness: v1 does not have one,
  and no Agent can name one. A program such as Claude Code is some hundreds of megabytes, so a copy of it for each pod
  is not acceptable (Considered options). A Sandbox of an Agent with a guest harness mounts the Kit image that holds the
  program as an `image` volume, read-only: the kubelet mounts the image's own layers, so nothing is copied, and every
  Sandbox on a node reads one set of pages. Image volumes are on by default from Kubernetes 1.35, with containerd 2.1 or
  later. `jr2 up` reads the server version and refuses an Agent with a guest harness below 1.35, naming the version
  found and the floor ([ADR-0046](0046-a-converge-failure-carries-its-diagnosis.md)). The guest harness reads its own
  user context from the image user's home (`~/.claude`), as the Harness reads `~/.pi/agent`
  ([ADR-0062](0062-jr2-briefs-the-agent-on-its-seat-never-on-its-task.md)).
- **PATH is appended at the process level, never prepended.** The guest agent gives each program that it starts
  `PATH="${PATH}:/opt/jr2/bin"`, so the image's `rg` and toolchain win where present and jr2's are the fallback;
  prepending would silently shadow a pinned toolchain inside the user's own image. The same process-level discipline
  carries `umask 002`, so even what a program writes _outside_ a repo tree stays group-writable for the pod's work
  group. Inside the repo trees the umask stops mattering: the guest agent sets a default ACL on each repo root, with no
  program of the image, and POSIX ignores the umask where one exists (ADR-0005); this is the defence-in-depth layer,
  inert when no other uid ever writes. `jr2 workspace shell` starts a person's shell through the guest agent's own
  program, so it has the same env (ADR-0076).
- **git's system level is jr2's default identity, at the lowest rung.** An image with no git identity made the Agent's
  first `git commit` fail ("Author identity unknown"), and a model then spent its Turn on `git config`; real Haiku 5.5
  runs lost trials to it. The image is the author's, and the author may set git config at any level, so jr2's identity
  must never override one. `/opt/jr2/etc/gitconfig` holds `[user] name = jr2 Agent`, `email = agent@jr2.invalid`, then
  `[include] path = /etc/gitconfig`. The guest agent sets `GIT_CONFIG_SYSTEM` to it for each program that it starts, at
  the process level like PATH, so every git that an Agent's work runs reads it. The include reads the image's own system
  file after jr2's lines, so the image's values win key by key, and every higher level wins anyway: global
  (`~/.gitconfig`, XDG), repo-local, `-c`, and `GIT_AUTHOR_*`/`GIT_COMMITTER_*`. The guest agent sets nothing when:
  - the image sets `GIT_CONFIG_SYSTEM` or `GIT_CONFIG_NOSYSTEM` (any value): it made its own choice about git's system
    level, and a file jr2 put in front of the image's would replace a value the image set;
  - the image's git reads another system file than `/etc/gitconfig`, or the guest agent cannot tell which. A git built
    with another prefix (a source build in `/usr/local`, Homebrew, conda) reads `<prefix>/etc/gitconfig`, which jr2's
    file does not include, so its `safe.directory`, credential helper and identity would be lost. git 2.42 and later
    name the file (`git var GIT_CONFIG_SYSTEM`); for an older git the guest agent reads `git --exec-path`, and only
    `/usr/lib/git-core` or `/usr/libexec/git-core` (prefix `/usr`, which reads `/etc/gitconfig`) passes. No git on PATH
    gets nothing too. Such an image gets no default identity: that is the limit, and it sets its own.

  Four limits are known and accepted. A git older than 2.32 does not read `GIT_CONFIG_SYSTEM`: it is safe (it reads
  `/etc/gitconfig` as before) and gets no default identity. "The image's values win" holds for the config git uses (a
  commit, `git config --get`), not for a `--system` read: `git config --system` does not follow the include, so
  `--system --get user.name` answers `jr2 Agent` where the image's `/etc/gitconfig` names another, and `--system --list`
  omits the image's values. An image that sets `user.useConfigOnly = true` and no identity no longer stops a commit,
  because jr2's file supplies one; such an image sets `GIT_CONFIG_SYSTEM=/etc/gitconfig` itself, and jr2 then adds
  nothing. With the variable set, `git config --system <key> <value>` writes jr2's file on the read-only volume and
  fails (exit 4). A `--global` or repo-local write works as before. A raw `kubectl exec` shell does not get the
  variable, as it does not get the PATH append; `jr2 workspace shell` does
  ([ADR-0009](0009-cli-and-instance-interface.md)). jr2's other git is out of scope: the sync runs under
  `GIT_CONFIG_NOSYSTEM` (ADR-0067), and the Effector and a Command pod have their own committer rules
  ([ADR-0068](0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md)).

- **The contract is the floor, and the preflight proves it.** What an Agent's work needs from the image, and nothing
  more: a POSIX shell, **`git`** on the system PATH (relocating git means `/usr/lib/git-core`, templates,
  `git-remote-https` → curl + openssl + CA store, a rabbit hole, and the agent wants the git you chose), a writable
  `HOME` for the image's user (the attach writes `$HOME/.gitconfig`, and any real toolchain needs `~/.npm`, `~/.cargo`,
  `~/.cache`), and `/opt/jr2` and `/work` unclaimed. jr2 brings the rest in `/opt/jr2`. The probe is one command,
  `git config --global safe.directory "*" && rg --version`, and it runs **only where the seat is known: as an init step
  in the user's own image**, `/opt/jr2` mounted, before the guest agent starts. It cannot run at converge: the floor is
  an obligation of the Agent's seat, a built context may equally be destined for the User Container seat, which owes no
  floor at all (ADR-0005), and which seat a directory serves is workflow-internal and statically unrecoverable
  ([ADR-0031](0031-menu-only-agents-run-on-the-instance-harness.md)). So a broken toolchain image surfaces at its first
  provision, in the `preflight` init container's log, with an error that names the fix, never as a mid-turn tool
  failure, and never as a converge refusal for a contract the image was not under. When the `workspace()` has Docker
  access ([ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)), the probe also
  proves `docker` on the PATH: jr2 vendors no Docker client, so the Sandbox Image brings it, and the preflight fails the
  pod with that fix. Because it runs in the image with the image's own files in view, the preflight also writes the
  system store that the `sandbox` container mounts: the image's own store, with the Sandbox's CA and the `caBundle`
  added to its bundle ([ADR-0059](0059-a-harness-holds-stand-ins-and-the-custodian-holds-the-keys.md)).
- **`workspace()` names the image as a STATIC OPTION, never from run input.** What the Sandbox is _made of_ is the
  wrapper's business in the same way its clones are, and it is a fact about the MACHINE, not about a run: `jr2 up` finds
  it by walking the registered Machines (ADR-0049), and no walk can evaluate a function of run input. The User Container
  rides the same rule and the same resolution as one more option beside `image` (`user?: string`, ADR-0005). The
  operator reads both from the converged facts of the run's Assembly, never from the Workspace object
  ([ADR-0001](0001-agent-sandbox-runs-a-sandboxs-pod-the-operator-composes-it-and-the-orchestrator-only-asks.md)).
- **A Menu-only Agent never gets a Sandbox Image.** `workspace: "none"` withholds the entire Working toolset (ADR-0028),
  so there is no tooling to carry; the Instance Harness (ADR-0031) has no Sandbox. The feature has exactly one seat, and
  it is the Workspace.

## Considered options

- **A build-time wrap**: jr2 builds a kit-owned stage `FROM` the user's image (`COPY /opt/jr2`, `USER 1000`,
  `HOME=/home/jr2`, `CMD` = jr2's program). Rejected on four counts. It makes jr2 the owner of every Sandbox Image
  build, so an image baked and hosted by the user cannot exist: the registry-ref origin is unimplementable. It promotes
  non-inherent properties into contract (`USER 1000` forced, `HOME=/home/jr2` forced, "your image must not set
  `ENTRYPOINT`") where the inherent floor is only a shell, git and a writable home. It couples every Sandbox Image tag
  to the kit's version, so a kit source edit re-tags, rebuilds, and re-delivers every user image on the cluster. And it
  needs an intermediate tag between the user's build and the wrap build, a mutable shared name that serializes
  concurrent converges of one checkout.
- **The user layers on jr2** (`FROM` a kit image). Simplest, and the contracts come inherited. Rejected: it pins every
  instance to jr2's base forever. You could never start from `golang:1.23` or a company base image, which is the entire
  feature.
- **jr2 installs the missing floor packages into the image.** Rejected: package-manager sniffing
  (`apt`/`apk`/`dnf`/`zypper`/`pacman`) is a fragile shell ladder, and reaching the network to mutate someone's image
  behind their back fails in exactly the proxied enterprise environments where it is least debuggable. Static programs
  in `/opt/jr2` cover the same ground without any of it.
- **A published `jr2-base:<kitversion>` for the scaffold to start from.** Rejected: one more image on the release train
  that re-couples the user's Dockerfile to a jr2 tag. It would also absorb a future contract change silently, when a
  contract change should be loud in every instance.
- **Keeping the image's own `CMD` as the container's main process** (the guest agent as a second process, or supervised
  by the user's entrypoint). Rejected: the container's lifecycle must be the guest agent's. A pod whose main process is
  the user's entrypoint keeps "Running" through the guest agent's death. Unattended services belong in the User
  Container (ADR-0005), whose command jr2 deliberately does not own.
- **An `image` volume for the guest agent.** It copies nothing. Rejected: it makes Kubernetes 1.35 and a container
  runtime with image volumes the floor of each Instance, for some megabytes that an init container copies into memory in
  a moment.
- **An init container that copies a guest harness's program.** Rejected on measurement (2026-09-27, home-lab Sandbox
  node, 4 cores, with jr2's runtime of 272 MB in 18k files): the cost of the copy grows with how many pods start on the
  node together, 3 s for one pod, a 37 s median for 20 at once and 46 s for 40, where an `image` volume took a 3.0 s
  median for the same 20. It also charges the copy to every pod. A copy as the path below Kubernetes 1.35 would be two
  pod shapes to test in every tier, so an Agent with a guest harness is refused there.
- **The Agent definition or an `agentRun` dial names the image.** Rejected on both doctrine and physics: available
  tooling is what an Agent may _do_ (ADR-0028 territory, identity; only `model` and `thinkingLevel` are dials,
  [ADR-0018](0018-instance-agents-are-definitions-jr2-assembles-the-harness.md)), and a Turn cannot change the image of
  a pod that already exists. A definition-level _assertion_ ("this Agent requires image X, fail at admission if its
  Workspace provisioned another") stays available later.

## Consequences

- **The guest agent's version rides the kit, not the image.** A kit edit moves the Kit image that the init container
  copies from, and re-images _future_ pods without touching any Sandbox Image tag: the only way a registry-ref image
  could ever follow a kit update. Live Sandboxes keep the guest agent that they started with, the same create-if-absent
  stance ADR-0038 takes for images.
- **A registry ref sits outside the build-and-label world**: never built, never labeled, never swept
  ([ADR-0039](0039-image-garbage-collects-by-reachability.md): what jr2 did not stamp, jr2 does not touch). Its pull is
  the cluster's own; a mutable ref is its owner's stale-image risk, named here, not solved.
- **Concurrent converges of one checkout share no mutable image name**: a Sandbox Image build is one `docker build`
  straight to its content tag, with no intermediate tag at all. The `@kind` tier's `--parallel` rides on this
  ([ADR-0010](0010-bdd-acceptance-tests.md)).
- **A human who execs into a Sandbox gets no credential of jr2's.** The Sandbox holds the Stand-ins that its Workspace
  grants and nothing else (ADR-0059).
- **No C library floor.** An image on musl, such as Alpine, serves, because each program that jr2 adds is static.
- **A Kubernetes floor: 1.30**, where ValidatingAdmissionPolicy is stable (ADR-0085). `jr2 up` reads the server version
  and refuses below it. A Workspace, and the Instance Custodian, need 1.33, where the ServiceCIDR object states the
  cluster's Service range, which each dial guard refuses
  ([ADR-0059](0059-a-harness-holds-stand-ins-and-the-custodian-holds-the-keys.md)): no other object of the API states
  it. `jr2 up` refuses below 1.33, naming the version found and the floor: before it applies anything when the Machines
  show the need (a `workspace()`, or a Menu-only Agent), and at its read of the cluster's ranges when only an Effect or
  a Hook in the Instance Effector shows it. An Agent with a guest harness needs 1.35 (above), and a container runtime
  with image volumes (containerd ≥ 2.1, CRI-O ≥ 1.31); jr2 cannot see the runtime cheaply, so an older one fails at the
  first provision, in the pod's own events.
- **An image volume serves a Sandbox in the VM case too** (ADR-0085): containerd mounts the image on the node, and Kata
  shares it into the guest. A run of jr2's Sandbox pod on Kata 4.3.1 saw image volumes work, with jr2's runtime as the
  image. The volume of a guest harness's program is mounted whole, with no `subPath`.
- **The mode is what every uid gets.** The Sandbox Image may run any uid, so the init container copies each file
  readable by every uid, and executable where the build made it so; a build-time check of the Kit image holds it there.
- **`images/` is instance-local by design.** A built Sandbox Image travels as a folder to copy; a shared one travels as
  a registry ref.
