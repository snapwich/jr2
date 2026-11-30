# The Sandbox pod's containers: Harness, and an optional User Container, Sandbox Effector and Docker daemon

A Sandbox pod composes up to four containers around one shared worktree volume (`/work`):

- **Harness container** — the pod's primary container: the Sandbox Image (user-built or user-brought,
  [ADR-0037](0037-an-instance-builds-its-sandbox-images-jr2-injects-the-harness.md)) with jr2's runtime mounted at
  `/opt/jr2` and the command overridden to start the Harness. The Agent's toolchain lives here because the Working tools
  (read/write/edit/bash) execute here — the tools the Agent can reach are this image's. It is also where a human
  inspects a run with the agent's exact tools, worktrees, and filesystem: `jr2 workspace shell` starts its shell through
  the spawner, as an Agent's `bash` starts ([ADR-0009](0009-cli-and-instance-interface.md)), so the shell does not reach
  the control Stand-in. One Harness container serves every workspace-ful Agent of the Sandbox. Each process that the
  Harness starts in `/work` — a Working tool's shell, a test, git, a `command` Effect — runs as a confined child of the
  Harness process, so no code from `/work` reaches the control credential that the Harness process holds
  ([ADR-0076](0076-an-agents-control-credential-lives-only-where-no-workspace-code-runs.md)), except in a Sandbox with
  rootful Docker access, where a container that such code starts can be root in the guest (below).
- **User Container** — opt-in seat, composed only when the `workspace()` names its image (a `file:` docker context the
  Machine ships or a registry ref, the same resolution as the Sandbox Image, no default —
  [ADR-0049](0049-a-machine-carries-its-parts-and-composes-by-invoke.md)). The authoring surface is that string —
  `user?: string` among `workspace()`'s options, beside `image` — or the object it widens to,
  `{ image, resources?: { limits: { memory?, cpu? } } }`, whose only other key is the seat's split of the Workspace's
  Size ([ADR-0060](0060-a-workspace-states-its-size-and-jr2-reserves-all-of-it.md)): a budget is the pod's business, not
  the process's, so it puts nothing in the container. Env and ports are not forwarded, because every key jr2 forwarded
  into the process would be a crack in "jr2 puts nothing in it"; a routable port (the follow-up below) is the known
  candidate for the next key. In the pod it is the container named `user`: `jr2 workspace shell <ws> --user` is
  `kubectl exec -c user`, and `jr2 workspace forward <ws> <port> [--stdio]` reaches its sshd or any of its listeners by
  a relay through `kubectl exec` ([ADR-0009](0009-cli-and-instance-interface.md)). It runs its **own entrypoint,
  untouched**: jr2 injects nothing into its process — no env, no command, no probe — and overrides nothing; it mounts
  only what the checkouts need to be checkouts (below). The zero-contract seat, which is exactly why it exists. Two jobs
  no other seat can do:
  - **Unattended services.** A container's one command belongs to the Harness in the primary seat (ADR-0037), so an
    image's own services — an sshd for managed access, an IDE server, a metrics agent — need a container whose command
    jr2 deliberately does not own. A system built _on_ jr2 that hands people access to their Sandboxes automates through
    this seat.
  - **Credential visibility.** A session's secrets — a forwarded ssh agent socket above all — live in this container's
    private mount namespace, where the Agent executes nothing. The human sshs in with agent forwarding, works, and the
    socket is gone on disconnect; at no point does it share a filesystem with code the Agent runs. The exception is a
    Sandbox with rootful Docker access
    ([ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)): there, Workspace
    code can reach the files and processes of each container of the pod, this one and its forwarded ssh agent among
    them.
- **Sandbox Effector** — a jr2-composed container, added at provision only when an Effect below the `workspace()` is
  placed there — a `push`, an `http` whose body is a Worktree file, or a credentialed `command`
  ([ADR-0067](0067-an-effect-is-an-actor-slot-and-runs-at-most-once-unless-marked-idempotent.md),
  [ADR-0068](0068-an-effector-holds-an-effects-secrets-and-signs-its-wire.md)), which `jr2 up` reads off the Machines
  and declares in the pod's manifest beside its Held one. In the pod it is the container named `effector`. Its image is
  the Sandbox Image unless the `workspace()` names `effector: { image }` — a `file:` context or a registry ref, resolved
  like the User Container's — for the tools and the credentials kept out of the Agent's image. Its command is jr2's
  binary on the runtime volume (`/opt/jr2/bin/effector`); it runs as its image's own `USER` (ADR-0037's 1000 fallback
  included), hardened like the Harness. The Agent executes nothing in it, except in a Sandbox with rootful Docker access
  (ADR-0085): it holds the secrets its Effects name — for a bearer, Basic or header secret, the Stand-in of a value that
  the Custodian holds (ADR-0068) — and the credentials its pushes spend, which the Agent never reads outside that
  exception. With the default image it runs as the Agent's uid, and that is the rule, not a gap: the containers share no
  mount namespace and no `/proc`, so the barrier is the container and the read-only mount, not the uid. Inside it, a
  credentialed command's child — the author's argv, often running the Agent's code — shares the Effector's uid, so the
  Effector confines it with Landlock to the image's system paths, its own scratch (its `TMPDIR` included; never `/tmp`)
  and the secret files it names, and ends every process it left before its Effect settles (ADR-0068). No `harness.env`,
  and no env beyond where its mounts are and its pod's name, address and node.
- **Docker daemon** — a jr2-composed container, added only when the `workspace()` has Docker access, rootless or
  rootful, which only a Sandbox on a kernel of its own can have
  ([ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)). In the pod it is the
  container named `dockerd`, from the Kit image `jr2-dockerd`. It runs the Docker daemon, which listens on
  `127.0.0.1:2375`; the Harness container's env has `DOCKER_HOST=tcp://127.0.0.1:2375`, so Workspace code reaches it. It
  is privileged in the guest and starts as root. Its one argument is the Docker access: with rootless Docker access the
  daemon runs as a uid of jr2's own with the work group as its primary group; with rootful Docker access it runs as root
  in the guest. The Agent executes nothing in it, but each container that Workspace code asks the daemon for runs in it,
  so it holds no credential. The Sandbox Image brings the `docker` CLI.

The Harness and User containers mount `/work` read-write, **`/repos` read-only** — the node's Repo cache, one bare
checkout per Repo the Sandbox names (ADR-0004, ADR-0051) — **and `/opt/jr2` read-only**, the runtime volume — so human
and agent see identical files. Neither `/repos` nor `/opt/jr2` is a second exception; each is half of the first. The
worktrees are `--shared` clones whose alternates resolve objects from `/repos/<key>`, so a seat holding `/work` alone
holds checkouts whose every borrowed object is missing — git in the User Container dies on "unable to normalize
alternate object path". And their `origin` fetches through a program on `/opt/jr2` (ADR-0053), so a seat without that
volume holds checkouts whose `git fetch` dies.

What each container mounts of the credentials, stated once:

| Container  | Mounts                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `harness`  | the trust bundles at `/etc/jr2/ca`: `ca.crt` from `jr2-ca`, and the pod's own `extra.crt` and `bundle.crt` (ADR-0020, ADR-0059); the Stand-ins — the control one and each held secret's — as files under `/run/jr2/` that only the Harness process reads and no process it confines can (ADR-0059, ADR-0076); no Stand-in is in its env.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `user`     | the checkouts' three volumes, and nothing else.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `effector` | `/work`, `/repos/<key>` and `/opt/jr2` read-only; at `/run/jr2/secrets` (0400) the secrets its Effects name, or the Stand-in of each that the Custodian holds — its pod's `jr2-effector-<pod>` literals, each user `secretKeyRef` by reference — and at `@git/<name>/` each `git.credentials` entry's push Secret that the Sandbox's pushes spend, which the Orchestrator projects from that entry's Secret by reference into this container alone, in the pod template (`@` is no character of a secret's name, so no secret's file takes that directory), where a push token's file holds its Stand-in, because the Custodian holds the token; at `/run/jr2/effector` its key (its own `<sandbox>-effector`) and `effector.json`; an emptyDir at `/run/jr2/scratch` as `$HOME`; at `/etc/jr2/effector-ca`, read-only, the instance's caBundle ConfigMap when the instance ships one, and the CA of its Sandbox (ADR-0020, ADR-0068). |
| `dockerd`  | `/work` read-write and each `/repos/<key>` of the Sandbox read-only, at the paths where the Harness container has them, and an emptyDir of its own for Docker's data; no Stand-in, nothing of `/run/jr2`, no trust bundle and no `/opt/jr2` (ADR-0085).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

One git wall stays the image's own: git's dubious-ownership guard fires in the User Container whenever its uid differs
from the Harness's (the attach created the trees), and `safe.directory` is honored only from system/global config —
files jr2 does not own in this seat. Env-form config (`GIT_CONFIG_*` on the sidecar) was considered and rejected: it
would crack "jr2 puts nothing in it", and it does not even cover the seat's flagship access path — ssh login sessions
scrub container env — so the image would still owe a line for sshd while carrying jr2's env for exec sessions, two
mechanisms where one honest one serves. A User Container image whose sessions run git carries its own
`git config --global --add safe.directory '*'` (or ships it in `/etc/gitconfig`).

The worktrees' remotes encode which hop each seat can make: `git fetch origin` asks the node cache, and the cache asks
the remote with the cluster's credential (ADR-0053 — the hop the pod can make, from any seat, with no credential of its
own), while origin's **push url** is the real remote in the Binding's own spelling — the attach sets it from the slot
the Machine bound (ADR-0051), so a Machine that bound over ssh pushes over ssh even when the cache was cloned over
https, and nothing else plumbs it. A push from the Harness or the User Container therefore succeeds exactly when a
caller supplies the credential — a human's forwarded agent in the User Container — and never for the Agent, because no
container it executes in holds one (the credential-visibility story above). With rootful Docker access that does not
hold: Workspace code can reach the files and processes of each container of the pod, and so a forwarded agent in the
User Container and the push credential of the Sandbox Effector
([ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)). An UNATTENDED publish
is the Machine's `push()` Effect (ADR-0067): it runs in the Sandbox Effector, which holds the push credential of the
`git.credentials` entry the Repo Slot's url falls under — the provision projects that entry's Secret into it in the
Sandbox CR's pod template (ADR-0051) — and pushes to that url, never to origin's push url from the Agent's config. A
`git.credentials` entry's credentials never enter the Orchestrator: `jr2 up` writes the push credential — a
`push: { token }` or `push: { sshKey }`, or the clone credential where the entry has no `push` field — into that entry's
own push Secret (`jr2-git-push-<hash of match>`), which only the Effector is given, and the clone token into the clone
Secret `jr2-git-<hash of match>`, which only the cache agent reads (ADR-0051, ADR-0068). The Orchestrator names both and
holds neither. Opening a pull request is an `http` Effect the author writes; jr2 has no forge client.

## Sharing `/work` across uids

jr2 sets `runAsUser` nowhere — each image's own `USER` decides its seat's uid — so the two writing seats may disagree,
and plain POSIX modes would then make the other seat's files read-only. jr2 closes that with two mechanisms it happens
to own, unconditionally (both are inert when the uids already match):

- **The pod carries `fsGroup` — the work group, default `2000`.** The default is convention; the one override is an
  option of `workspace()` (`workspace(body, { workGroup: 2000 })`, beside `image` and `user` — pod composition is the
  wrapper's business, ADR-0037), for the image whose session users already hold a gid of their own. Never a config key.
  Any value is safe for the jr2 seats: Kubernetes grants the fsGroup as a supplemental group to every container process,
  so the Harness writes `/work` whatever the number, and no image's `/etc/group` needs to know it. fsGroup puts a setgid
  group on `/work`'s root, and setgid propagates down, so everything either seat creates is group-_owned_ by the work
  group.
- **The attach stamps a default ACL on every repo root it creates** — `u::rwx,g::rwx,o::r-x`, set by `work-acl`, a
  static helper on the runtime volume (part of ADR-0037's published `/opt/jr2` surface, static for the same reason `rg`
  is: it executes on a libc jr2 does not control). A default ACL is inherited by everything created beneath it, and
  POSIX ignores the process umask where one is present — so every file either seat writes under a repo tree lands
  group-writable (664/775), with **zero lines in any image**: no umask in a login shell, no jr2 knowledge in a brought
  User Container. Ownership without writability was the trap — fsGroup alone leaves the other seat group-_read_. On a
  filesystem without POSIX ACL support the helper warns and changes nothing, and sharing degrades to the umask fallback
  below.

A container that the Docker daemon starts (ADR-0085) writes through a bind mount of `/work` as a third writer. With
rootless Docker access it writes as the daemon's uid, whose primary group is the work group, so its files under a Repo
Slot's folder are group-writable and the Harness changes them. With rootful Docker access it writes as root in the
guest; under a Repo Slot's folder its files still get the work group and the default ACL, so the Harness changes them
too (measured), and elsewhere the Harness cannot change a file that root made with no group write.

Group _membership_ is the one thing an image can still owe. `kubectl exec` sessions and a non-root sshd's logins hold
the work group automatically — both inherit the container's supplemental groups, where Kubernetes put the fsGroup. A
**root** sshd is the exception: the logins it setuids rebuild their groups from `/etc/group`, so that image puts its
session user in the work group itself (`groupadd -g 2000 work && usermod -aG work <user>`) — or the `workspace()` points
`workGroup` at a gid its users already hold.

**The promise is scoped to repo trees.** An ad-hoc path at `/work`'s top level — either seat's `mkdir /work/scratch` —
carries no default ACL, so files there fall back to the writer's umask. The Harness runs at `umask 002` (itself and
every tool child) and the attach script opens with the same line, so jr2's own writes are group-writable even there;
what a User Container session writes outside a repo tree is its own business. A Workspace with no Repo Slot (ADR-0051)
has no repo tree: its steps share `/work` itself, every Agent and `command` of it at the one uid in the one Harness
container, so they need no ACL; a User Container's writes there have this paragraph's limit, until a user of that seat
needs more.

## Constraints on the seat

The seat is zero-_contract_, not zero-_physics_. What an image brought here must live with:

- **The entrypoint must block.** The pod's restart policy restarts an exited container, so a `CMD` that finishes
  crash-loops. Run a long-lived process — an sshd, an IDE server, `sleep infinity` at minimum.
- **The ports of jr2's seats are taken** — one network namespace: `:8080` (the Harness), `:8082` (the Sandbox Effector,
  in a pod that has one) and `127.0.0.1:2375` (the Docker daemon, in a pod with Docker access, ADR-0085). Everything
  else is the image's. A process that binds `:8082` while the Sandbox Effector is down gets signed requests it can
  neither forge nor answer (ADR-0068): the Effect fails closed.
- **Root is allowed.** The hardened security context (non-root, all capabilities dropped, no escalation) applies to the
  seats jr2 owns — Harness and Sandbox Effector, per container, but not the Docker daemon's container (ADR-0085) — and
  deliberately not here: the seat's identity is "what jr2 does not own", and hardening it is an opinion. A root sshd
  that binds `:22` and setuids sessions down to its login user — the standard shape for managed access — runs
  unmodified; a platform that wants this seat hardened hardens its own image or its namespace's Pod Security profile.
  The credential-visibility boundary never depended on this seat being unprivileged, only on the Agent executing nothing
  in it.

## Why separate containers, not one image

- **Image ownership** — the Sandbox Image is the user's (ADR-0037), and the User Container is whatever its owner wants,
  contract-free because jr2 puts nothing in it. None bloats or constrains the others.
- **Independent resource limits** — the Workspace's Size is one ceiling for the pod, and a Machine may split it so the
  User Container gets a limit of its own (ADR-0060); then a runaway build there can't starve the agent (and vice-versa).
  Without a split the User Container shares the pod budget. Where the Sandbox runs on a kernel of its own, it then has
  the whole Size as its own limit in the guest, so a program there can use the memory that the Agent's processes need,
  and the guest's kernel then kills an Agent's process (ADR-0060, ADR-0061).
- **Lifecycle independence** — a Harness crash restarts only the Harness; an interactive session in the User Container
  survives, and vice-versa.

## What the split is — and is not — a security boundary

The **pod** is the isolation unit (one per Workspace, the k8s north-star): its containers share a kernel (the guest
kernel of its Kata VM where the Sandbox runs on a kernel of its own, else the node's —
[ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)), network namespace, node,
and the worktree volume, and are one trust domain in every isolation sense. The one property a container edge does
provide is **credential visibility** — the asymmetry ADR-0013 builds on: the Agent executes code in the Harness
container and none in the others, so a secret that exists only in another container's mount namespace is out of its
reach. That is why the Sandbox Effector holds the secrets of its Effects, and it is what the User Container offers a
human session. The Orchestrator credential and the model keys are in no container of the pod: the Custodian holds them,
outside every Sandbox (ADR-0059, [ADR-0084](0084-a-sandboxs-only-network-leads-to-the-custodian.md)). Inside the Harness
container, a second edge holds the one credential the Harness keeps itself, the control Stand-in: the Harness process is
jr2's code, and each process it starts in `/work` is confined from that Stand-in by Landlock (ADR-0076,
[ADR-0077](0077-jr2-requires-landlock-in-the-kernel-that-runs-workspace-code.md)). The edges, stated plainly:

- It does not hold in a Sandbox with rootful Docker access: there Workspace code can be root in the guest with each
  capability, which reaches each container's files (ADR-0085). Rootless Docker access keeps it: the daemon's containers
  run as a uid of their own, in the daemon's container, which holds no credential.
- It holds only for what stays in the private filesystem or session. Anything on `/work` or listening on `localhost` is
  shared with the Agent — the pod has one network namespace. What the Custodian hands out, across the Fence, is a key's
  USE toward its bound host, never the key (ADR-0059).
- A live forwarded agent socket is usable by anything that executes as that session's user in that namespace — so a
  session holding one should not blindly execute what it finds on `/work` (the worktree is agent-authored; sourcing its
  `direnv`, running its scripts, or trusting its `justfile` volunteers the boundary away).
- **It is not port isolation.** The User Container's sshd and the Agent's dev server contend for the same ports.
- **It is not a seat for parallel authorship.** Two writers on one checkout collide as files, whatever the container
  layout; parallel work belongs on a second checkout — fetch the branch out
  (`git fetch "ext::kubectl exec -i <pod> -c harness -- git upload-pack /work/<slot>/default"` needs no credential in
  the pod at all) and push from where the keys already live.

## Considered options

- **No User Container; start services by hand** (`kubectl exec -c harness -- sshd`). Works for a person, rejected as the
  mechanism: a service a managed system relies on cannot depend on a human's exec, and it plants the session's
  credentials in the Agent's own mount namespace.
- **Ephemeral containers as the attach path.** Right for one-off, creds-free debugging (`kubectl debug --target=harness`
  with a plain image), rejected as the standing mechanism: they cannot run from pod birth, accumulate per attach, and
  are spent on exit.
- **A truly minimal Harness** (agent loop only, tools executed in a sibling container) — would need a cross-container
  execution transport jr2 does not have. Not blocking: the agent toolchain lives in the Sandbox Image; revisit only if
  that ever becomes a real cost (ADR-0037 records the same rejection from the image side).
- **umask discipline as the sharing mechanism** (fsGroup + `umask 002` in every writer). Rejected as what the promise
  rests on: the Harness's half is one startup line jr2 controls, but the User Container's half is a line every image
  must remember (`[ -d /work ] && umask 002` in a login shell) — a gotcha, and a silent one: forgetting it costs nothing
  until the Agent cannot edit a human's file, and the failure reads as the Agent's. It also cuts the other way — a
  session's deliberate `umask 077` under a repo tree would break the sharing the pod exists for; under a default ACL,
  `/work`'s repo trees are definitionally shared. The umask survives as defence in depth, not contract.
- **A root init container stamping the ACL on `/work`'s own root** — complete coverage (no repo-tree scoping), owner
  rights with every capability dropped, kit code only, the standard volume-permissions idiom. Rejected: it puts a
  `runAsNonRoot: false` container in _every_ pod, so no jr2 pod could satisfy the Pod Security "restricted" profile —
  today that is forfeited only by a User Container that chooses root, or by Docker access, whose daemon's container is
  privileged, and each choice belongs to the Workspace's author, not to the composition. The attach already owns the
  only place repo roots are born, so the narrower stamp costs one script line.
- **Unifying uids across seats** (document "make both images run the same `USER`"). Rejected: it makes the uid a
  cross-image contract — every pairing of Sandbox Image and User Container must agree forever, which is exactly the
  coupling the zero-contract seat exists to remove.

## Consequences

- The Orchestrator's `kubeSandbox` composes all of this into the pod template of the Sandbox CR, and agent-sandbox makes
  the pod from it and understands none of it
  ([ADR-0001](0001-agent-sandbox-runs-a-sandboxs-pod-the-orchestrator-composes-the-pod-and-judges-it.md)). The pod runs
  one container, plus `user` when the `workspace()` names one, `effector` when an Effect is placed there, and `dockerd`
  when the `workspace()` has Docker access. Its one network is the Fence (ADR-0084): all that its containers send
  arrives at the Custodian, and the kubelet's probes of its containers are exec probes. In the Kata case the pod names
  jr2's RuntimeClass `kata-jr2` (ADR-0085): it is one VM, each of its emptyDirs on disk, `/work` among them, is an ext4
  block device in the guest (the memory-backed `/dev/shm` is a tmpfs there), the `fsGroup` below holds on it, and the
  `RuntimeDefault` seccomp profile of jr2's containers holds in the guest, in each container but `dockerd`, which is
  privileged and so gets no profile.
- The Harness container's own folders are folders of one emptyDir, the Harness folder at `/run/jr2/harness`: its
  conversations (ADR-0031), the socket of a person's shell and the whole output of a long `bash` call (ADR-0076). The
  Harness makes them at its start. One volume, not one for each folder, because in the Kata case each emptyDir on disk
  costs ext4 metadata on the node's disk (ADR-0085), and no container mounts a folder of it with `subPath`. So a Sandbox
  has two volumes on disk, `/work` and the Harness folder, and one more for each of the fallback seat's HOME (ADR-0037),
  the Sandbox Effector's scratch and Docker's data.
- Every container but the Sandbox Effector carries a limit from the Workspace's Size (ADR-0060): the User Container and
  the Docker daemon each its split if stated, the Harness the rest. With no split, the Docker daemon's container, and
  each container that the daemon starts in it, shares the pod budget as a User Container with no split does. The Sandbox
  Effector carries no limit of its own: like a User Container with no split, it shares the pod's Size ceiling — the
  whole Size, as pod-level resources — with the containers beside it, and what share of the Size it gets is not decided.
  The Harness container alone mounts a memory-backed `/dev/shm` (`sizeLimit` 25% of its share); the User Container keeps
  the pod's default.
- The pod is Ready only when the Docker daemon answers, in a pod that has one (ADR-0085), so the first Turn finds it.
- jr2 does not gate readiness on the User Container and never restarts the pod for it; it lives and dies by the pod's
  own policy.
- **Pod template**: `runAsNonRoot` is on the jr2-owned containers — the Harness and the Sandbox Effector — not at the
  pod level; the `user` container gets no hardened default; the `dockerd` container states its own privileged
  `securityContext`, because the daemon needs it (ADR-0085), and the template keeps it as it is written; the pod has
  `fsGroup` (the `workGroup` option, or 2000). **Orchestrator**: the attach script stamps the default ACL on each repo
  root _before_ the clone that fills it — inheritance happens at creation, never retroactively. **Harness image**:
  vendors the static `work-acl` into `/opt/jr2/bin` (ADR-0037's surface). **Harness**: sets `umask 002` at startup.
  `shareProcessNamespace` stays off — ever — because the credential-visibility boundary depends on it.
- The Harness container's `/work` writes being group-writable widens nothing: every process that could abuse group
  access already runs in the same trust domain, and the work group exists only inside this pod.
- **Routable access is a follow-up, deliberately untaken**: a Sandbox has no Service and no address on the cluster's
  network (ADR-0084), so a managed system that wants cluster-routed ssh to the User Container has no route to it. A
  person reaches the User Container through the kube API: `jr2 workspace shell --user` by exec, and
  `jr2 workspace forward` by a relay through `kubectl exec`, which reaches any listener in the pod with no Service, in
  each Isolation case. `forward --stdio` is an ssh `ProxyCommand`, so `ssh <sandbox>.jr2` with agent forwarding reaches
  the User Container's sshd (ADR-0009).
- **GLOSSARY.md**: **User Container** is a glossary term.
