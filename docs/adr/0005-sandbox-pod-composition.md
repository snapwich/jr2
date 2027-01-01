# The containers of a Sandbox pod and of its Custodian pod

A Workspace is two pods
([ADR-0001](0001-agent-sandbox-runs-a-sandboxs-pod-the-operator-composes-it-and-the-orchestrator-only-asks.md)). The
**Sandbox pod** runs Workspace code, and it has up to three containers around one shared volume, `/work`. The
**Custodian pod** runs jr2's own programs, in three containers, and it mounts nothing of the Sandbox. No Harness, no
Effector, no key and no secret of jr2's is in the Sandbox pod
([ADR-0076](0076-an-agents-control-credential-lives-only-where-no-workspace-code-runs.md)). While a Turn of a guest
harness is open, the pod holds that Turn's token, which `proxy` takes only for the Turn's models and replaces with the
model key
([ADR-0086](0086-a-guest-harness-runs-in-the-sandbox-and-the-harness-drives-it-over-the-guest-agents-stream.md)).

## The Sandbox pod

- **The container of the Sandbox Image**, named `sandbox`: the pod's primary container. It runs the Sandbox Image
  (user-built or user-brought, [ADR-0037](0037-a-sandbox-image-is-built-or-brought-jr2-adds-only-the-guest-agent.md)),
  with jr2's files at `/opt/jr2` and the guest agent as its command. The Agent's toolchain is here because the programs
  of the Working tools run here: the tools that the Agent can reach are this image's. Each program that the Harness asks
  for (a Working tool's shell, a test, git, a `command` Effect with no secret, no `pin` and no `files`, a stdio MCP
  server) is a child of the guest agent (ADR-0076). It is also where a person inspects a run with the Agent's exact
  tools, Worktrees and filesystem: `jr2 workspace shell` ([ADR-0009](0009-cli-and-instance-interface.md)). One such
  container serves every Agent of the Workspace.
- **User Container**: an opt-in seat, composed only when the `workspace()` names its image (a `file:` docker context the
  Machine ships or a registry ref, the same resolution as the Sandbox Image, no default,
  [ADR-0049](0049-a-machine-carries-its-parts-and-composes-by-invoke.md)). The authoring surface is that string,
  `user?: string` among `workspace()`'s options, beside `image`, or the object it widens to,
  `{ image, resources?: { limits: { memory?, cpu? } } }`, whose only other key is the seat's split of the Workspace's
  Size ([ADR-0060](0060-a-workspace-states-its-size-and-jr2-reserves-all-of-it.md)): a budget is the pod's business, not
  the process's, so it puts nothing in the container. Env and ports are not forwarded, because every key jr2 forwarded
  into the process would be a crack in "jr2 puts nothing in it". In the pod it is the container named `user`:
  `jr2 workspace shell <ws> --user` is `kubectl exec -c user`, and `jr2 workspace forward <ws> <port> [--stdio]` reaches
  its sshd or any of its listeners by a relay through `kubectl exec` (ADR-0009). It runs its **own entrypoint,
  untouched**: jr2 puts nothing into its process, no env, no command and no probe, and it mounts only what the checkouts
  need to be checkouts (below). It is the zero-contract seat, which is why it exists. Two jobs no other seat can do:
  - **Unattended services.** The one command of the container of the Sandbox Image is the guest agent (ADR-0037), so an
    image's own services, such as an sshd for managed access, an IDE server or a metrics agent, need a container whose
    command jr2 does not own. A system built on jr2 that hands people access to their Sandboxes automates through this
    seat.
  - **Credential visibility.** A session's secrets, a forwarded ssh agent socket above all, are in this container's
    private mount namespace, where the Agent executes nothing. The person connects with agent forwarding, works, and the
    socket is gone on disconnect; at no time does it share a filesystem with code the Agent runs. The exception is a
    Sandbox with Docker access
    ([ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)): there, Workspace
    code can reach the files and processes of each container of the pod, this one and its forwarded ssh agent among
    them.
- **Docker daemon**: a container that jr2 composes, added only when the `workspace()` has Docker access, which only a
  Sandbox on a kernel of its own can have (ADR-0085). In the pod it is the container named `dockerd`, from the Kit image
  `jr2-dockerd`. It is privileged in the guest, and the daemon runs as root there and listens on Docker's own socket.
  The Agent executes nothing in it, but each container that Workspace code asks the daemon for runs in it. The Sandbox
  Image brings the `docker` CLI.

What each container of the Sandbox pod mounts, stated once:

| Container | Mounts                                                                                                                                                                                                                                                                                                    |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sandbox` | `/work`; `/opt/jr2` read-only; the fallback HOME, for a built image that declares no user (ADR-0037); a memory-backed `/dev/shm`; its image's own system store with the Sandbox's CA, on `/etc/ssl/certs` (ADR-0059); the folder of Docker's socket, in a pod with Docker access. No Secret and no token. |
| `user`    | `/work`, `/opt/jr2` read-only, and jr2's bundle as the system store, on `/etc/ssl/certs` (ADR-0059), and nothing else.                                                                                                                                                                                    |
| `dockerd` | `/work`, at the same path; the folder of Docker's socket; an emptyDir of its own for Docker's data; jr2's bundle as the system store, on `/etc/ssl/certs` (ADR-0059). No `/opt/jr2` (ADR-0085).                                                                                                           |

`/opt/jr2` is a volume in memory that an init container fills before the guest agent starts (ADR-0037): the guest agent,
a static git-lfs and ripgrep, jr2's git config, and the trust files
([ADR-0059](0059-a-harness-holds-stand-ins-and-the-custodian-holds-the-keys.md)). The User Container mounts it because
the checkouts need it: a clone's config names that git-lfs as its filter
([ADR-0053](0053-a-fetch-inside-the-sandbox-asks-the-cache-and-the-cache-asks-the-remote.md)), so a seat with `/work`
alone holds checkouts whose `git checkout` of a large file fails. Each container mounts a system store that holds the
Sandbox's CA, so a program there reaches an Intercepted host with no variable of jr2's: that is a mount, and jr2 still
puts no env, no command and no probe into the User Container. The Stand-in of each Held secret that the Workspace grants
is in the env of the `sandbox` container alone (ADR-0059).

A clone's `origin` is the Repo's own https url, and the path of the CA bundle that git needs for it is in the clone's
own config and names a file of `/work`, `/work/.jr2/bundle.crt` (ADR-0053, ADR-0059). So `git fetch origin` works in
each seat, with no env and no credential: the Custodian receives it and asks the Instance's cache. A `git push` from a
seat gets a 403 from the Custodian, with the reason. An unattended publish is the Machine's `push()` Effect
([ADR-0067](0067-an-effect-is-an-actor-slot-and-runs-at-most-once-unless-marked-idempotent.md)): it runs in the
Effector, in the Custodian pod, which holds the push credential of the `git.credentials` entry that the Repo Slot's url
falls under ([ADR-0051](0051-a-repo-is-a-slot-on-the-workspace-and-a-cache-in-the-instance.md)). A person who pushes by
hand from the User Container, with a forwarded agent, names the remote's ssh url, and that host's ssh port must be on
the Workspace's Egress list ([ADR-0084](0084-a-sandboxs-only-network-leads-to-the-custodian.md)). Opening a pull request
is an `http` Effect that the author writes; jr2 has no forge client.

## The Custodian pod

Its three containers are Kit images, the same for each Workspace (ADR-0001), and each holds only what it needs:

| Container  | Runs                                                                                                                                                                                                | Mounts of secrets and keys                                                                                                                                                                                         |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `proxy`    | one static Go program: the resolver, each listener that the Sandbox reaches, the swap of a Stand-in (ADR-0059, ADR-0084)                                                                            | the Held secrets of this Workspace, and the leaves of the Sandbox's CA, in a memory volume of its own. No key of a wire, no Effect secret.                                                                         |
| `effector` | one static Go program, and `git`, `ssh` and `gpg` for a push (the program uploads its LFS objects itself) ([ADR-0068](0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md)) | the Effect secrets of this Workspace's Effects, the push credentials of each `git.credentials` entry that a Repo of the Workspace matches, and its own private key, in a memory volume of its own. No Held secret. |
| `harness`  | the Harness: Node, the engine, and each Turn of the Workspace's Agents (ADR-0076)                                                                                                                   | its own private key, in a memory volume of its own, and no secret: it holds Stand-ins, which `proxy` swaps on the pod's loopback (ADR-0059).                                                                       |

Each also reads its part of the converged ConfigMap of its Assembly, which holds names and no value, and the trust file
of `jr2-ca` ([ADR-0020](0020-private-ca-trust-is-a-named-concept.md)). The files of `proxy` and of the Effector also
hold the Repo cache's capability of the Workspace, and the file of `harness` does not
([ADR-0051](0051-a-repo-is-a-slot-on-the-workspace-and-a-cache-in-the-instance.md)). The Harness keeps its conversations
in an emptyDir of its own. No container of the Custodian mounts `/work` or a volume of the Sandbox pod: the Harness and
the Effector reach the Sandbox through the guest agent, which dials them
([ADR-0058](0058-a-harness-answers-the-orchestrator-alone.md)).

Why three containers and not one:

- **`proxy` reads the Sandbox's traffic, so it holds the least.** It is the one program that parses bytes from Workspace
  code at the network's edge. It has no dependency outside Go's standard library, no shell and no git, and it holds no
  key that signs for the Custodian and no Effect secret. A fault in it reaches the Held secrets of its own Workspace,
  which that Workspace's code can already spend when the Workspace grants them.
- **The Effector holds the keys that sign and push, so no traffic of the Sandbox reaches it.** It runs git on a bundle
  from the Sandbox, which is its one exposure (ADR-0068).
- **The Harness runs the largest program, so it holds no secret.** Node, the engine and its dependencies are in it, and
  it reads what the model and the Sandbox answer. A fault in it reaches Stand-ins, and its own key.

The containers share the pod's network, so the Harness reaches `proxy` on the loopback, and they share no volume and no
process namespace. All three meet the Pod Security level `restricted` (no root, no capability, no privilege escalation,
the `RuntimeDefault` seccomp profile), and each has a read-only root filesystem. The pod sets
`net.ipv4.ip_unprivileged_port_start: "0"`, so that `proxy` binds ports below 1024 with no capability (ADR-0084). A
Custodian pod runs on the node's own runtime, never on the Sandboxes' RuntimeClass: no Workspace code runs in it.

## The pod of a function

The function of a Script runs in a script pod, and the function of a Query in a query pod
([ADR-0090](0090-a-workflows-logic-runs-as-a-script-or-a-query-and-a-write-is-a-state.md)). They are not part of a
Workspace's two pods. Each has one container, whose image has Node and the packages of the Orchestrator's Kit image
([ADR-0069](0069-the-orchestrator-is-a-kit-image-and-an-instance-publishes-its-assembly.md)). It meets the Pod Security
level `restricted`, one user runs each function of the pod, and its root filesystem is read-only, but for a private
temporary folder. The pod's `fsGroup` is the group of that user, because on jr2's Kata an emptyDir is of root, and the
user could not write its folder. It has no probe, so its Ready does not say that it listens
([ADR-0058](0058-a-harness-answers-the-orchestrator-alone.md)). It gets 1 second from its delete to its kill: it has no
work to save, and a function must not run on after its end. It holds no secret, no ServiceAccount token and no service
links, and it has no variable and no volume of the Orchestrator. The two differ in the kernel, and in what follows from
it. A script pod names the RuntimeClass that the Proofs of its nodes name, as a Sandbox does. A query pod names none,
and its first program is `jr2-launch`, which the image of the Orchestrator has: it puts jr2's own seccomp filter on the
pod and then becomes the program that runs the function
([ADR-0089](0089-jr2-states-what-a-sandbox-requires-of-its-cluster-and-proves-it.md)).

## Sharing `/work` across uids

jr2 sets `runAsUser` nowhere in the Sandbox pod: each image's own `USER` decides its seat's uid. So the two writing
seats may disagree, and plain POSIX modes would then make the other seat's files read-only. jr2 closes that with two
mechanisms that it owns, without condition (both do nothing when the uids already match):

- **The pod carries `fsGroup`, the work group, default `2000`.** The default is convention; the one override is an
  option of `workspace()` (`workspace(body, { workGroup: 2000 })`, beside `image` and `user`: pod composition is the
  wrapper's business, ADR-0037), for the image whose session users already hold a gid of their own. Never a config key.
  Any value is safe for jr2's seat: Kubernetes grants the fsGroup as a supplemental group to every container process, so
  the Agent's programs write `/work` whatever the number, and no image's `/etc/group` needs to know it. fsGroup puts a
  setgid group on `/work`'s root, and setgid propagates down, so everything either seat creates is group-owned by the
  work group.
- **The attach stamps a default ACL on every repo root that it creates**: `u::rwx,g::rwx,o::r-x`, which the guest agent
  sets before the clone that fills the root, because inheritance happens at creation and never after. A default ACL is
  inherited by everything created beneath it, and POSIX ignores the process umask where one is present. So every file
  that either seat writes under a repo tree is group-writable (664/775), with no line in any image: no umask in a login
  shell, no jr2 knowledge in a brought User Container. Ownership without writability was the trap: fsGroup alone leaves
  the other seat with group read. On a filesystem without POSIX ACL support the guest agent warns and changes nothing,
  and sharing degrades to the umask fallback below.

A container that the Docker daemon starts (ADR-0085) writes through a bind mount of `/work` as a third writer, as root
in the guest. Under a Repo Slot's folder its files still get the work group and the default ACL, so the Agent's programs
change them too (measured), and elsewhere they cannot change a file that root made with no group write.

Group membership is the one thing an image can still owe. `kubectl exec` sessions and an sshd's logins hold the work
group automatically: both inherit the container's supplemental groups, where Kubernetes put the fsGroup.

**The promise is scoped to repo trees.** An ad-hoc path at `/work`'s top level, such as either seat's
`mkdir /work/scratch`, carries no default ACL, so files there fall back to the writer's umask. The guest agent gives
each program that it starts `umask 002` (ADR-0037), so what the Agent's programs write is group-writable even there;
what a User Container session writes outside a repo tree is its own business. A Workspace with no Repo Slot (ADR-0051)
has no repo tree: its steps share `/work` itself, every Agent and `command` of it at the one uid in the one container,
so they need no ACL, and a node where the group alone works can hold it (ADR-0089). A User Container's writes there have
this paragraph's limit, on each node, until a user of that seat needs more. When the attach gives that seat an ACL on
`/work`, the need of a node with default ACLs comes with it: the Workspace then needs `work` at `full` (ADR-0089).

One git wall stays the User Container's image's own: git's dubious-ownership guard fires there whenever its uid differs
from the uid of the `sandbox` container (the attach created the trees), and `safe.directory` is honored only from system
or global config, files that jr2 does not own in this seat. Env-form config (`GIT_CONFIG_*` on the container) was
considered and rejected: it would crack "jr2 puts nothing in it", and it does not cover the seat's main access path,
because ssh login sessions do not get the container's env. A User Container image whose sessions run git carries its own
`git config --global --add safe.directory '*'` (or ships it in `/etc/gitconfig`).

## Constraints on the User Container

The seat is zero-contract, not zero-physics. What an image brought here must live with:

- **The entrypoint must block.** The pod's restart policy restarts an exited container, so a `CMD` that finishes
  crash-loops. Run a long-lived process: an sshd, an IDE server, `sleep infinity` at minimum.
- **It does not run as root.** The Instance's namespace enforces the Pod Security level `restricted` (ADR-0085), so the
  operator states that level's `securityContext` on this container as on the `sandbox` container: no root, no
  capability, no privilege escalation, `RuntimeDefault` seccomp. That is the pod's business, as a budget is, and it puts
  nothing in the process. The image states a numeric `USER` above 0, and a numeric group above 0 when it states one
  (`USER 1000:1000`). `jr2 up` refuses a built image that states no `USER` (it runs as root), whose `USER` or group is
  `root` or `0`, whose `USER` or group is a name, whose uid or gid is above 2147483647 (the most that a pod spec takes),
  or whose `USER` is not `uid` or `uid:gid`. With `runAsNonRoot`, the kubelet starts no container whose user is a name,
  because it cannot prove that a name is not root; the kubelet cannot resolve a group name either; and a process in
  group 0 reads and writes each file that root's group can. A ref is not inspected, so one such fails at provision, with
  an error that names the line to add (`USER 1000`). So an sshd there runs as the image's user on a port above 1023, and
  each session is that user.
- **No port is taken.** jr2 listens on no port of the Sandbox pod: the guest agent dials out, and the Docker daemon has
  a socket and no port. The pod has one network namespace, so the image's listeners and the Agent's share the ports.

## Why separate containers in the Sandbox pod, not one image

- **Image ownership**: the Sandbox Image is the user's (ADR-0037), and the User Container is whatever its owner wants,
  contract-free because jr2 puts nothing in it. Neither bloats or constrains the other.
- **Independent resource limits**: a Machine may split the Workspace's Size so that the User Container gets a limit of
  its own (ADR-0060); then a runaway build there cannot starve the Agent, and the reverse.
- **Lifecycle independence**: an end of the guest agent restarts only its container; an interactive session in the User
  Container survives, and the reverse.

## What a container edge of the Sandbox pod is, and is not, as a security boundary

The **pod** is the isolation unit. Its containers share a kernel (on Kata the guest's, ADR-0085), a network namespace, a
node and the `/work` volume, and they are one trust domain in every isolation sense. jr2 puts nothing of its own behind
a container edge there: what must stay out of the Agent's reach is in the Custodian pod, behind the Fence (ADR-0084).
The one property that a container edge of the Sandbox pod gives is **credential visibility** for a person's session in
the User Container: the Agent executes code in the `sandbox` container and none in the `user` container, so a secret
that exists only in that container's mount namespace is out of its reach. The edges, stated plainly:

- It does not hold in a Sandbox with Docker access: there Workspace code can be root in the guest with each capability,
  which reaches each container's files (ADR-0085). `jr2 up` warns for a Workspace that has both.
- It holds only for what stays in the private filesystem or session. Anything on `/work` or listening on `localhost` is
  shared with the Agent: the pod has one network namespace.
- A live forwarded agent socket is usable by anything that executes as that session's user in that namespace. So a
  session that holds one should not execute what it finds on `/work` without a look: the Worktree is the Agent's work,
  and sourcing its `direnv`, running its scripts or trusting its `justfile` gives the boundary away.
- **It is not port isolation.** The User Container's sshd and the Agent's dev server contend for the same ports.
- **It is not a seat for parallel authorship.** Two writers on one checkout collide as files, whatever the container
  layout. Parallel work belongs on a second checkout: fetch the branch out
  (`git fetch "ext::kubectl exec -i <pod> -c sandbox -- git upload-pack /work/<slot>/default"` needs no credential in
  the pod at all) and push from where the keys already are.

## Considered options

- **No User Container; start services by hand** (`kubectl exec -c sandbox -- sshd`). Works for a person, rejected as the
  mechanism: a service that a managed system relies on cannot depend on a person's exec, and it puts the session's
  credentials in the Agent's own mount namespace.
- **Ephemeral containers as the attach path.** Right for one-off debugging with no credential
  (`kubectl debug --target=sandbox` with a plain image), rejected as the standing mechanism: they cannot run from pod
  birth, they accumulate per attach, and they are spent on exit.
- **One container for the Custodian's three programs.** Rejected: the program that parses the Sandbox's traffic would
  then hold the keys that sign for the Custodian and the push keys, and the largest program, with its dependencies,
  would hold each secret.
- **Root in the User Container**, for an sshd that binds port 22 and changes to its login user. Rejected: Pod Security
  judges a pod, not one container, so the namespace would leave the level `restricted` for each pod of the Instance. A
  Sandbox with Docker access is the one exception, and an admission policy of jr2's bounds it to the daemon's container
  of a Sandbox on a kernel of its own (ADR-0085).
- **umask discipline as the sharing mechanism** (fsGroup + `umask 002` in every writer). Rejected as what the promise
  rests on: the Agent's half is one line that jr2 controls, but the User Container's half is a line that every image
  must remember (`[ -d /work ] && umask 002` in a login shell), and to forget it costs nothing until the Agent cannot
  edit a person's file, and the failure reads as the Agent's. It also cuts the other way: a session's deliberate
  `umask 077` under a repo tree would break the sharing that the pod exists for. Under a default ACL, `/work`'s repo
  trees are shared by definition. The umask stays as defence in depth, not as the contract.
- **A root init container that stamps the ACL on `/work`'s own root**: complete coverage (no repo-tree scoping), kit
  code only, the standard volume-permissions idiom. Rejected: it puts a container that runs as root in every Sandbox
  pod, so no Sandbox pod meets the level `restricted`. The attach already owns the only place where repo roots are made,
  so the narrower stamp costs one call.
- **Unifying uids across seats** (document "make both images run the same `USER`"). Rejected: it makes the uid a
  contract between images. Every pairing of Sandbox Image and User Container must agree forever, which is the coupling
  that the zero-contract seat exists to remove.

## Consequences

- The operator composes both pods (ADR-0001): the Custodian pod itself, and the Sandbox pod as the template of the
  Sandbox CR, from which agent-sandbox makes the pod and understands none of it. The Sandbox pod runs one container,
  plus `user` when the `workspace()` names one and `dockerd` when the `workspace()` has Docker access. Its one network
  is the Fence (ADR-0084): all that its containers send arrives at the Custodian, and the kubelet's probes of its
  containers are exec probes ([ADR-0063](0063-the-orchestrator-watches-the-cluster.md)). The pod names the RuntimeClass
  that the Proofs of its Sandbox nodes name
  ([ADR-0089](0089-jr2-states-what-a-sandbox-requires-of-its-cluster-and-proves-it.md)). On jr2's, `kata-jr2`
  (ADR-0085), it is one VM, each of its emptyDirs on disk, `/work` among them, is an ext4 block device in the guest (a
  memory-backed volume is a tmpfs there), the `fsGroup` holds on it, and the `RuntimeDefault` seccomp profile holds in
  the guest, in each container but `dockerd`, which is privileged and so gets no profile.
- A Sandbox has as few volumes on disk as it can, because on jr2's Kata each one costs ext4 metadata on the node's disk
  (ADR-0085): `/work`, and one more for each of the fallback HOME and Docker's data. No container mounts a folder of a
  volume with `subPath`.
- Each container of the Sandbox pod carries a limit from the Workspace's Size (ADR-0060): the User Container and the
  Docker daemon each its split if stated, the `sandbox` container the rest. The `sandbox` container alone mounts a
  memory-backed `/dev/shm` (`sizeLimit` 25% of its share); the User Container keeps the pod's default. The Custodian
  pod's cost is on top of the Size (ADR-0060).
- The Sandbox pod is Ready only when the Docker daemon answers, in a pod that has one (ADR-0085), so the first Turn
  finds it.
- jr2 does not gate readiness on the User Container and never restarts the pod for it; it lives and dies by the pod's
  own policy.
- **Pod template**: the level `restricted` is stated on each container but `dockerd`, which states its own privileged
  `securityContext`, because the daemon needs it (ADR-0085); the pod has `fsGroup` (the `workGroup` option, or 2000), no
  ServiceAccount token and no Service. `shareProcessNamespace` stays off, for good: the credential-visibility boundary
  of the User Container depends on it.
- The group-writable files of `/work` widen nothing: every process that could abuse group access already runs in the
  same trust domain, and the work group exists only inside this pod.
- **Routable access is a follow-up, deliberately untaken**: a Sandbox has no Service, and its policy admits no ingress
  (ADR-0084), so a managed system that wants cluster-routed ssh to the User Container has no route to it. A person
  reaches the User Container through the kube API: `jr2 workspace shell --user` by exec, and `jr2 workspace forward` by
  a relay through `kubectl exec`, which reaches any listener in the pod with no Service, on the node's kernel and on a
  kernel of its own. `forward --stdio` is an ssh `ProxyCommand`, so `ssh <sandbox>.jr2` with agent forwarding reaches
  the User Container's sshd (ADR-0009).
- **GLOSSARY.md**: **User Container** is a glossary term.
