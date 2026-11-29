# A Sandbox runs on a kernel of its own, and only such a Sandbox gets Docker

A Sandbox of regular containers shares the node's kernel. The Fence
([ADR-0084](0084-a-sandboxs-only-network-leads-to-the-custodian.md)) holds when Workspace code is root in the pod, but
the shared kernel does not: a process in a container that escapes through a bug of the node's kernel holds the node,
each pod on it and the node's credentials. Workspace code is code that jr2 does not trust, and an Agent runs it all day.
And a Workspace that needs Docker needs a daemon that is root in its kernel: on the node's kernel, that is root on the
node.

The requirement is a kernel boundary between each Sandbox and its node, with the Harness in the Sandbox, on the clusters
where jr2 runs, kind among them, and with Docker inside the Sandbox when a Workspace asks for it.

## Decision

- **A Sandbox runs on a kernel of its own where its node has KVM.** Each Sandbox pod is one Kata Containers VM (Kata
  4.3.1, the Rust runtime with QEMU), with a guest kernel of its own. Its containers, the Harness, the User Container
  and the Sandbox Effector, run in the guest ([ADR-0005](0005-sandbox-pod-composition.md)). The Harness stays in the
  Sandbox. Kata is the one mechanism for the kernel boundary.
- **The Isolation case is a fact of the Instance, and `jr2 up` prints it at each converge.** It has two values. **A
  kernel of its own** (the Kata case): at least one Sandbox node has Kata with jr2's handler. **The node's kernel**: no
  Sandbox node has KVM, and each Sandbox is a pod of regular containers that share the node's kernel. `jr2 up` finds the
  case once at each converge of an Instance whose Machines have a Workspace, and prints it each time; in the
  node's-kernel case the line is a warning that says that a Sandbox there has no kernel boundary. It is not a fact of
  one Sandbox, and no Sandbox chooses it. No setting of the admin refuses the node's-kernel case. A read of a node's KVM
  or of its Kata that fails stops the converge, with the node and the cause: a fact that jr2 cannot read is never taken
  for "no KVM" or "no Kata" (as ADR-0084 holds for the Fence's parts), so a failed read never gives the node's-kernel
  case. A Sandbox keeps the kernel that it started on: when the case turns to the Kata case (a node with KVM joins, or a
  Kit brings Kata), a live Sandbox of the node's-kernel case keeps running on the node's kernel until it ends. So in the
  Kata case the line also names each live Sandbox whose pod is not on jr2's RuntimeClass, and says that it has no kernel
  boundary.
- **In the Kata case, the Sandbox nodes are the nodes where jr2's Kata runs.** In a cluster with nodes that have KVM and
  nodes that do not, the Instance is in the Kata case when at least one Sandbox node has jr2's Kata, and its Sandboxes
  land only on such nodes. `jr2 up` names each node that it leaves out, and why. A node of jr2's Kata that is cordoned
  or tainted is not a Sandbox node: when it is the only one, the case is the node's kernel, and the warning of that case
  names it with the cordon or the taint, and says that the Kata case comes back at the next converge after the node is a
  Sandbox node again. jr2's RuntimeClass carries the `nodeSelector` that kata-deploy sets on each node where it installs
  (`katacontainers.io/kata-runtime`), so the scheduler keeps a Sandbox off a node with no Kata, and jr2 writes no node
  label of its own ([ADR-0052](0052-a-sandbox-lands-where-an-ordinary-pod-lands-and-the-cache-follows-it.md)).
- **A node that has KVM and cannot run jr2's Kata is a refusal.** `jr2 up` refuses to converge, and names the node, the
  cause and the fix. At each converge, before it applies the Instance's pods, it runs a short pod on jr2's RuntimeClass
  on each node with jr2's Kata, with no privilege, the trial pod: it must start, run on a kernel other than the node's
  (a node that reports no kernel version fails it), have the seccomp mode 2 and Landlock ABI 3 or later
  ([ADR-0077](0077-jr2-requires-landlock-in-the-kernel-that-runs-workspace-code.md)), and see its emptyDir as a block
  device of the guest. A wrong section of the handler's configuration fails open, with no error, so the trial checks
  what the guest does, not the file. When it cannot start, the cause is the runtime's event for it. The node's-kernel
  case is only for a node with no KVM: the case follows the hardware, not a setup step that a person can fix. No setting
  of Kata or of kata-deploy removes the node settings that Kata needs on a kind node, so a kind config file that jr2
  ships holds them, and the install page gives it (`kind create cluster --name jr2 --config <file>`). That file mounts
  no device of the host: a kind node is privileged and sees the host's `/dev/kvm`, and at its start the node's systemd
  gives each device at its `/dev/kvm`, `/dev/vhost-net` and `/dev/vhost-vsock` the node's own group and the mode 0660,
  so a device of the host mounted there changes on the host. jr2's Kata keeps the memory of each VM in a file in the
  node's `/dev/shm` (the pod's memory limit and the guest's own memory, `overhead_memory`). So a node with KVM whose
  `/dev/shm` is smaller than the VM of one Sandbox of the Instance's largest Size is a refusal before the install, with
  the size that the read saw and the size that the VM needs. A kind node's own `/dev/shm` is 64 MiB; the kind config
  file mounts the host's `/dev/shm` there, so on kind the host's `/dev/shm` holds the memory of each VM that runs at
  once. The check sees one VM, not the Sandboxes that run at once: a `/dev/shm` that holds one and not the next fails
  that Sandbox's start, and the install page tells how to see its size (`df -h /dev/shm`).
- **jr2's handler is a custom runtime of kata-deploy, named `kata-jr2`.** Its base is the `qemu-runtime-rs`
  configuration, and its drop-in sets `emptydir_mode = "block-plain"`, `disable_guest_seccomp = false` and a measured
  `overhead_memory`. Its RuntimeClass `kata-jr2` has a measured `overhead.podFixed` and the scheduling `nodeSelector`
  above. kata-deploy writes the handler on each node and its own cleanup removes it, so no DaemonSet of jr2 carries it.
  Only Sandboxes, the Fence's probe pod and `jr2 up`'s trial pod run on this RuntimeClass. The Instance Harness, the
  check pod and the kit's own pods run no Workspace code
  ([ADR-0031](0031-menu-only-agents-run-on-the-instance-harness.md)), and they stay regular containers. The pods behind
  the Fence that are regular containers (the Instance Harness and the check pod) and the Custodian's DaemonSet select
  the same nodes as the RuntimeClass, so each pod behind the Fence lands on a Sandbox node, where the probe ran
  (ADR-0052).
- **A Sandbox's folders on disk are block devices in the guest.** With `emptydir_mode = "block-plain"`, each emptyDir of
  a Sandbox on disk, `/work` among them, is an ext4 file system on a block device of the guest, not a virtio-fs share of
  the node. An emptyDir with `medium: Memory`, such as the Harness container's `/dev/shm`, is a tmpfs in the guest
  (ADR-0060). A checkout on virtio-fs is 15 to 20 times slower, and a default ACL fails there, which the sharing of
  `/work` needs (ADR-0005). The pod's `fsGroup` gives the work group to the block device's files, as it does for a
  regular container. No container of a pod on jr2's RuntimeClass mounts an emptyDir with `subPath`; a container that
  needs a part of a volume mounts the volume and uses a folder in it. The kubelet resolves a `subPath` on the node, so
  such a mount is a folder of the node that Kata shares on virtio-fs, not a folder of the guest's block device: the
  container sees another folder, and nothing reports an error. Because each such volume costs ext4 metadata on the
  node's disk (below), a Sandbox has as few as it can: `/work`, and one Harness folder for the Harness container's own
  folders (its conversations, the socket of a person's shell and its output, ADR-0005), and one more for each of the
  fallback seat's HOME and the Sandbox Effector's scratch.
- **The pod's seccomp profile holds in the guest.** jr2's pods state `RuntimeDefault`. Kata's default handler does not
  apply a pod's profile in the guest; jr2's handler does (`disable_guest_seccomp = false`), so the statement is true in
  each case.
- **The VM costs memory and CPU on top of the Size.** The node holds the VM's own processes (QEMU, the shim and
  virtiofsd), and the guest's kernel and agent use memory of the VM. The guest's kernel keeps a part of the VM's memory
  for itself, and that part grows with the VM, so a fixed `overhead_memory` serves Sizes up to a bound. jr2's drop-in
  sets 448 MiB. Measured on kind x86-64, a container then reaches its whole limit, and the cgroup's limit, not the
  guest's OOM killer, ends it, at a Size of 2, 8 and 12 GiB; with less, the guest killed a container of 2 GiB at 2000
  MiB (160 MiB) and one of 8 GiB at 8080 MiB (288 MiB), and at Kata's default of 32 MiB one of 1 GiB at about 880 MiB. A
  larger Size is not measured. So the Harness reaches its whole share
  ([ADR-0060](0060-a-workspace-states-its-size-and-jr2-reserves-all-of-it.md)) up to a Size of 12 GiB. The guest's
  memory is memory of QEMU on the node, in the pod's cgroup there, whose limit is the Size plus `overhead.podFixed`. So
  the RuntimeClass's `overhead.podFixed` states both: the guest's added memory (`overhead_memory`) and the VM's own
  processes. In a heavy Turn of jr2's Sandbox pod at the kit Size (3 GB written and read on `/work`, a clone, 1.6 GiB
  held in memory) the guest touched all of its memory, and the pod's cgroup held 489 MiB above the Size, apart from the
  page cache of its disks on the node, which the node can take back; jr2's RuntimeClass states that and 20 %, rounded
  up: 640 MiB, and 250m of CPU. A smaller value lets the node kill QEMU, and with it the whole Sandbox, when the guest
  uses its memory. The value is measured on x86-64 with no Docker work in the Sandbox, and it leaves about 150 MiB above
  what the guest and the VM's own processes held in that Turn. It is not measured with Docker work, which grows
  virtiofsd (257 MiB in an earlier measure), or on arm64. The scheduler and a ResourceQuota count it with no code of
  jr2's, and `jr2 up` adds it in its capacity lines.
- **The Fence's probe pod runs on jr2's RuntimeClass in the Kata case.** The probe runs on each node of a Custodian pod,
  and in the Kata case these are the Sandbox nodes, each with jr2's Kata (above). On each Sandbox node it proves,
  together, Kata, jr2's handler, Multus on a Kata pod and the Fence (ADR-0084), for a pod in a VM as a Sandbox is. The
  trial pod (above) reports the facts of the guest; `jr2 up` refuses a node whose guest gives Landlock below ABI 3, a
  seccomp mode other than 2, or an emptyDir that is not a block device, and names the node and the fact.
- **The Repo cache's source on the node is a read-only view.** A privileged container in a Kata guest can remount a
  read-only hostPath read-write and write the node's folder; a read-only bind mount on the node stops it. So an init
  container of the cache agent's DaemonSet, one for each Instance
  ([ADR-0051](0051-a-repo-is-a-slot-on-the-workspace-and-a-cache-on-the-node.md)), makes a read-only bind of that
  Instance's folder `/var/lib/jr2/<namespace>/repos` at `/var/lib/jr2/<namespace>/view` on the node, and exits. The init
  container is privileged, with `mountPropagation: Bidirectional`; the cache agent's own container keeps the rights that
  it has without it. A remount that makes a bind read-only does not reach the node through the propagation; a new mount
  does, with the flags of its source. So the init container binds the folder to a private stage, makes the stage
  read-only, and binds the stage to the view. A second start finds the read-only view and makes no second mount on top
  of it; a view that is not read-only is unmounted and made again. The first converge that applies this init container
  for an Instance lists it under the first-contact confirmation, with its privilege and the bind mount that it leaves on
  each Sandbox node until the Instance is removed. A Sandbox mounts its Repo's leaf from the view, with the hostPath
  type `Directory`: on a read-only view the kubelet cannot make a leaf, so the cache agent makes the leaf in the
  writable folder as soon as it sees a pod on its node that names the key, and the pod's mount waits for it and fails
  closed. The removal of the Instance by `jr2 down` removes the view: before the namespace goes, the cache agent's
  DaemonSet gets a removal form, with no node label, that unmounts the view on each node where it is, also on a node
  that left the Sandbox nodes. The removal form lands on each node that the Instance's tolerations admit, and on a node
  where the Instance never ran it leaves the empty folder `/var/lib/jr2/<namespace>` (its hostPath is
  `DirectoryOrCreate`): jr2 does not record the nodes where a view was made, and a removal that missed one would leave a
  mount. Only `jr2 down` removes the view. A namespace deleted in another way (`kubectl delete namespace`) takes the
  DaemonSet with it, and the read-only bind mount stays on each node until the node restarts; then no command of jr2's
  can find it. As root on the node, `umount /var/lib/jr2/<namespace>/view`, then `rmdir` it, removes it. The e2e tiers,
  which delete the namespace of each scenario, remove the view first with the same removal form. This holds in each
  Isolation case, so the cache has one shape.
- **The cache agent replaces no file that a fetch in a Sandbox opens by name, unless its content must change.** A Kata
  guest reads the Repo cache over virtio-fs. A file that the node replaces by a rename can give a reader in the guest
  `ESTALE` (`Stale file handle`) when the reader opens the name during the rename. A regular container reads the same
  folder through a bind mount on the node's kernel, where a rename leaves no such window. Each fetch in a Sandbox runs
  `git upload-pack` on the cache
  ([ADR-0053](0053-a-fetch-inside-the-pod-asks-the-node-cache-and-the-cache-asks-the-remote.md)), which opens two such
  files by name and dies when the open fails:
  - `config`. `git config` replaces it by a lock file and a rename also when the value does not change. When the agent
    wrote its pins and its remote at each reconcile, 3 of 2,787 fetches of the Worktree load failed on Kata ("unknown
    error occurred while reading the configuration files"), and 0 of 5,005 as regular containers; scratch pods that
    rewrote a `config` on the node gave 133 failed reads of 1,361 in a guest, and 0 of 64,640 in a regular container. So
    the agent reads each key first and writes it only when its value differs.
  - `packed-refs`. `git pack-refs` replaces it by a rename, and the agent's consolidation ran it while the Sandboxes of
    the node fetch (ADR-0004). Scratch pods in which a regular container moved a ref and ran `git pack-refs --all` in a
    loop gave "couldn't read ./packed-refs: Stale file handle" in 30 of 512 and 32 of 372 reads in a guest, and in 0 of
    18,225 and 0 of 13,727 in a regular container; no read in the guest lacked a ref and exited 0. At one rename a
    second, 0 of 551 reads failed in the guest. So the consolidation does not pack the refs, and a unit test holds
    `packed-refs` open through a consolidation and asserts that the name still gives the same file. A fetch of the node
    does not replace `packed-refs`: it writes each ref that it moves as a loose file, and a loose ref that the node
    moves by rename gave no failed read and no old value in the guest (0 of 484 and 0 of 400 reads in scratch pods).
  - What stays: two writes of `config` whose content must change, a pin that drifted and the remote's url when the
    Repo's url changed. Each is rare, and a fetch in a guest that opens `config` during that rename fails loudly. The
    Worktree load asserts that no fetch fails. After the change of `config`, in four runs in a row of the Worktree load
    on Kata, 0 of 1,335 fetches failed, and each cache's `config` was last written about 2 s after the cache was made,
    while the agent fetched into it for about 100 s more. The load runs no consolidation, so the unit test, not the
    load, holds the case of `packed-refs`.
  - What also stays: the repack of the consolidation. `git repack -a -d -k` deletes the old packs and the loose objects
    that the new pack holds, and a fetch in a guest that runs at that moment can fail to find an object
    (`upload-pack: not our ref`) or a pack (`git-pack-objects died with error`). With a ref moved and the consolidation
    run in a loop, about 37 times a second, 5 of 408 fetches in guests failed in three runs of scratch pods, and 0 of
    5,777 in a regular container; with the ref unchanged and the repack in a loop, 0 of 1,141 in guests. The agent
    consolidates a cache only when its packs or loose objects pass a count (ADR-0004), not on each fetch, so the rate of
    a real cache is far lower. No object is lost: the next fetch finds it. A retry by jr2 cannot hide the failure: with
    protocol v2, which the cache pins, `git upload-pack` has written to the connection before the error, so
    `jr2-upload-pack` cannot run it again after its `exec`.
- **`jr2 up` installs Kata itself, after it asks.** At a converge of an Instance whose Machines have a Workspace, when a
  Sandbox node with KVM has no Kata with jr2's handler, `jr2 up` applies the kata-deploy 4.3.1 chart, which jr2 renders
  at its build into a manifest that the CLI ships, as it ships Multus, with kubectl alone. It uses kata-deploy's job
  mode, with the node list set at each converge to the Sandbox nodes that have KVM, and only the `qemu-runtime-rs` shim
  and jr2's custom runtime. Each object of the manifest has the annotation `jr2.dev/kata`, which names its version, so
  that jr2 knows that it installed them, and jr2 changes only a Kata that has it, after it asks. Before it applies, it
  lists each part under the first-contact confirmation: in the namespace `kube-system`, the dispatcher Job and its
  objects, and the node Jobs; `/opt/kata`, the `imports` line and the drop-in in containerd's configuration, the files
  in `/etc/modules-load.d` and the kernel modules `vhost`, `vhost_net` and `vhost_vsock` that the install loads, an
  empty `/etc/crio` and an empty `/run/lock` on a node that has none, the empty lock file `/run/lock/kata-deploy.lock`,
  the folders `/run/kata` and `/run/kata-containers` that Kata's runtime makes at the first pod on jr2's RuntimeClass
  (the trial pod), the folder that Kata's runtime keeps in `/run/kata-containers/shared/direct-volumes` for each
  block-plain emptyDir of each pod on jr2's RuntimeClass while the node runs (below), the node labels, the node
  annotation `kata-deploy-job-dispatcher/finished-at`, the RuntimeClass, the cluster RBAC, and a Role and a RoleBinding
  in the namespace `default` (the dispatcher writes node Events there), and that kata-deploy restarts containerd on each
  node where it installs. A converge that finds each part asks nothing, restarts nothing and writes one line. A node
  with kata-deploy's label of jr2's Kata, whose status lists the runtime handlers of its container runtime and not
  `kata-jr2`, has lost kata-deploy's `imports` line (a new run of the node's provisioning wrote containerd's
  configuration again): the converge lists the install again for that node in its question, and installs there again.
  The dispatcher Job is the claim of an install between converges that run at once: a converge deletes only the finished
  dispatcher that it read, on the condition of its uid and version, and creates its own, so that a second converge waits
  for the first and does not install on a node again.
- **`jr2 up` reads a node with a short pod that has no privilege.** At each converge, after the question, `jr2 up` runs
  one pod of the operator image on each Sandbox node, in `jr2-system`, on the node's network, with the node's `/dev`
  read-only (and each mount under it, where the container runtime can make a recursive read-only mount). It reads
  whether `/dev/kvm` is the KVM device (a character device 10:232), the size of the node's `/dev/shm`, and the vsock
  listeners of the node's network namespace from the kernel's socket diagnostics, which need no capability. On a node
  whose kernel has vsock and not the kernel module `vsock_diag`, that request makes the kernel load `vsock_diag`, as
  `ss -A vsock` does; it stays loaded until the node restarts, and the question names it. The pod ends after the read,
  and `jr2 up` deletes it. The question comes before the read, so it cannot know which nodes have KVM: it lists the
  install for each Sandbox node that has no Kata, unless jr2 recorded the node as a node with no KVM. jr2 records each
  such node, by its uid, in the ConfigMap `jr2-system/jr2-kata-nodes`, so that a later converge does not ask again for
  it. A recorded node that has KVM later gets Kata only at a converge that asks for it.
- **A Kata of another owner is used as it is and never changed.** When a cluster has a Kata that jr2 did not install,
  `jr2 up` looks for the RuntimeClass `kata-jr2` and judges it by what the trial pod and the probe pod see (above). When
  it has none, `jr2 up` refuses, and prints the kata-deploy `customRuntimes` values that the owner of that Kata adds to
  their release: jr2 needs block-plain emptyDirs and guest seccomp, and the default handler has neither. A Sandbox node
  with that Kata's label and no KVM is a refusal that names the cause, because the RuntimeClass would place Sandboxes
  where they cannot start: its owner removes Kata there, or the node leaves the Sandbox nodes. A node with that label
  whose containerd lists no handler `kata-jr2` is a refusal that names that cause, and its owner installs that Kata
  there again.
- **A Sandbox can reach the node's vsock listeners, and `jr2 up` says so at each converge.** A process in a Kata guest
  can connect to each vsock listener of its node with no privilege, and no rule of the Fence sees vsock. At each
  converge, `jr2 up` prints, for each Sandbox node with Kata, the port of each vsock listener in the node's network
  namespace, and that a Sandbox can reach each vsock listener of the node's kernel. It does not refuse. The kernel's
  socket diagnostics give only the sockets of the reader's network namespace, and a guest reaches a listener in any
  network namespace of its node's kernel. So the line also says that the listeners in the network namespace of each pod
  and container on the node are unknown, and it never says that a node has no listener. A read of a node's vsock
  listeners that fails prints that node's listeners as unknown, with the cause. A kind node is a container on the host's
  kernel, so on a kind node the line says that the listeners of the host and of each other container are unknown. The
  seccomp profile that jr2's handler enforces in the guest (containerd's default) refuses `socket(AF_VSOCK)`, which
  narrows the hole for Workspace code with no Docker; it does not close it (below).
- **Only a Sandbox on a kernel of its own can have Docker.** A Workspace that asks for Docker in the node's-kernel case
  is refused with the reason, at `jr2 up` and at provision, and never gets less in silence: a Docker daemon on the
  node's kernel needs root on the node.
- **`jr2 down --all` removes what jr2 installed.** It applies kata-deploy's cleanup, waits for it, and deletes the
  objects of the manifest: the files in `/opt/kata`, kata-deploy's entry in containerd's configuration and its drop-in,
  the module files, the node labels and the node annotation, the RuntimeClass and the RBAC go, and containerd restarts
  once more on each such node. The cleanup of kata-deploy 4.3.1 leaves these things on each such node: an empty
  `imports = []` line in containerd's `config.toml` (an empty list imports nothing), the empty folder `/opt/kata`, the
  modules `vhost`, `vhost_net` and `vhost_vsock`, which stay loaded until the node restarts, the empty `/etc/crio` and
  `/run/lock` that the install made where they were absent, and the empty lock file `/run/lock/kata-deploy.lock` that
  the install wrote. The empty folder `/run/kata` that Kata's runtime made also stays, and so does
  `/run/kata-containers`, with the folders that Kata's runtime keeps for the block-plain emptyDirs (below). On kind,
  `/run` is a tmpfs, so the parts in `/run` go when the node restarts. The module `vsock_diag`, which the read loads,
  also stays loaded until the node restarts. A Kata of another owner stays as it is.

## Considered options

- **gVisor.** Rejected: its file metadata is 10 to 35 times slower than a regular container's in a measured run, and it
  has no memory guard of the kind that ADR-0061 needs.
- **Agent Substrate and OpenShell.** Rejected: neither runs Docker inside a Sandbox. Substrate also has no exec and no
  hostPath, and it has an API of its own. The Egress list keeps a shape that is close to Substrate's policy, at low
  cost, so the door to it stays open.
- **Firecracker as Kata's VMM.** Rejected: it has no shared file system, and jr2 mounts its runtime and the Repo cache
  into each Sandbox from the node.
- **Cloud Hypervisor as Kata's VMM.** Rejected: kata-deploy 4.3.1 has no arm64 build of it. It might close the vsock
  hole; no run checked it.
- **Dragonball as Kata's VMM.** Rejected: it had two escapes from the guest to the host in 2026.
- **The Harness outside the Sandbox.** Rejected by the requirement: the Harness runs the Working tools on the Sandbox's
  own files and processes, and a Harness outside would need a way into each Sandbox, which is a second boundary to hold.
- **kata-deploy in its DaemonSet mode.** Rejected: it keeps a privileged pod on each node, and it reverts Kata on a node
  each time that pod stops. The job mode runs its privileged Jobs once at install and once at removal.
- **Kata and its node settings as a step of the cluster's owner, which `jr2 up` probes.** Rejected: a user who installed
  jr2 from npm then has an install of Kata to do and to forget, and the owner of a shared cluster gets a different path
  than a kind user. `jr2 up` installs Kata as it installs the Fence (ADR-0084).
- **A Kata of jr2's beside a Kata of another owner.** Rejected: kata-deploy can install a second Kata on a node, but it
  then adds a drop-in to the node's containerd and restarts it, for an owner who did not ask.
- **The default handler of a Kata of another owner, with `/work` in guest memory.** Rejected: `/work` is then bound by
  memory, and disk becomes part of the Size, against ADR-0060.
- **The node's-kernel case for a node with KVM where Kata cannot run, with a warning.** Rejected: one cluster then
  changes its case when its setup changes, and a Workspace with Docker fails for a reason that one step fixes.
- **The weakest node decides: one Sandbox node with no KVM makes the Instance the node's-kernel case.** Rejected: it
  drops the boundary for each Sandbox because of one node.
- **Each Sandbox runs on a kernel of its own or on the node's kernel by the node where it lands.** Rejected: the
  Isolation case is a fact of the Instance, so that a person reads it once and an Agent's work does not depend on where
  its pod lands.
- **A read of the vsock listeners in each network namespace of the node.** Rejected: the short pod must then enter the
  network namespace of each process of the node, which needs the node's process namespace and `CAP_SYS_ADMIN`, so the
  read would become a privileged pod at each converge. The line says what the read cannot see.
- **A refusal while a Sandbox node has a vsock listener.** Rejected: it stops each developer on WSL2, whose host has
  such listeners, and the person can judge the risk from the line that `jr2 up` prints.
- **A DaemonSet of jr2's that makes the read-only view, and reads KVM and vsock on each node.** Rejected: it keeps a
  privileged pod on each node for work that an init container does once.
- **A third init container in `jr2-fence-node` that makes the view.** Rejected: the Fence's DaemonSet then holds a
  privilege that its statement does not have (`NET_ADMIN` alone, ADR-0084).
- **A privileged cache agent.** Rejected: it runs git on data from remotes.

## Consequences

- **The vsock hole stays open, and it is a known limit.** A Sandbox can reach each vsock listener on its node. On a node
  with none, it reaches nothing. Guest seccomp narrows the hole for a Workspace with no Docker, but a 32-bit
  `socketcall` goes around the filter. The filter does not hold for a Workspace with Docker, in each mode, because
  Workspace code can ask the daemon for a container with no filter. A node check that refuses a listener, and a vsock
  namespace, are the candidates to close it.
- **The node's-kernel case has no kernel boundary.** A bug of the node's kernel gives a process in a Sandbox the node.
  The Fence still holds, and `jr2 up` says so at each converge.
- **kata-deploy restarts containerd on each node where it installs or removes Kata.** jr2 accepts this cost, and the
  confirmation says it.
- **A node that joins later has no Kata until the next `jr2 up`.** The RuntimeClass keeps Sandboxes off it, so they wait
  in Placing ([ADR-0064](0064-a-workspace-waits-for-capacity.md)). A new run of the node's provisioning that writes
  containerd's configuration again drops kata-deploy's `imports` line, and the node keeps kata-deploy's label; a Kata
  pod there then fails until the next `jr2 up`, which asks and installs there again, because the node's status lists no
  runtime handler `kata-jr2`. A container runtime that lists no runtime handlers in the node's status hides the cause:
  the trial pod then refuses the node, and the fix is to remove kata-deploy's label from the node, so that the next
  `jr2 up` asks to install there again.
- **Each block-plain emptyDir costs ext4 metadata on the node's disk** in proportion to the size of that disk: 834 MiB,
  0.081 % of the node's disk, for one almost empty volume in a measured run on kind. The guest writes it in the first 3
  to 12 minutes after the pod starts (measured twice), so each such volume also adds that much writing to the node's
  disk. Kata has no option to bound it. A Sandbox with two such volumes costs about 1.6 GiB on a disk of 1 TB, and one
  with four (a fallback seat and a Sandbox Effector) about 3.3 GiB.
- **Kata's runtime keeps a folder on the node for each block-plain emptyDir of each pod, until the node restarts.** For
  each such volume of each pod on jr2's RuntimeClass, Kata 4.3.1's runtime writes a folder with the volume's mount
  information in `/run/kata-containers/shared/direct-volumes` on the node, and it does not remove the folder when the
  pod ends. That is two to four folders for each Sandbox (`work` and `harness`; `home` for the fallback seat;
  `effector-scratch` for a Sandbox Effector) and one for the trial pod on each node of jr2's Kata at each converge. Each
  folder costs about 4 KiB of the node's `/run`, which is a tmpfs, so memory. One `@kind` tier run on Kata (232 pods)
  left 483 folders, 1.9 MiB, and they stayed after `jr2 down --all`. They go when the node restarts. So the count grows
  with each Sandbox for as long as the node runs: 10,000 Sandboxes leave about 120 MiB. Kata's source removes the folder
  when it deletes its sandbox, and the cause that the folder stays is not known; the source of Kata 4.4.0 is the same
  there. jr2 does not delete files that Kata owns.
- **Small writes on `/work` are slower in the guest.** In the `@kind` tier's Worktree load (four and eight coders for 90
  s), a `git commit` took 380 to 405 ms at the median on Kata, against 75 to 88 ms as regular containers, and the coders
  made about half as many commits. A checkout on virtio-fs would be slower still (above).
- **`kubectl exec` and `kubectl logs` work; a kubelet port-forward does not reach the guest.** `jr2 workspace forward`
  is a relay through `kubectl exec` ([ADR-0009](0009-cli-and-instance-interface.md)).
- **A cluster needs nodes with KVM for the kernel boundary**: metal nodes, or nodes with nested virtualization. A kind
  node sees the host's `/dev/kvm`, so a Linux host with KVM serves.
- **The memory guard runs in the guest** ([ADR-0061](0061-a-memory-kill-ends-the-agents-processes-not-the-harness.md)).
  A kernel kill there ends one process, not the container, so no last end of the Harness tells it: the guard reports it
  from the kernel's count, for the Harness container alone.
- **A Sandbox starts slower.** For a minimal pod with a cached image, the VM adds about 1 to 2 s on kind: Ready in about
  1.7 to 2.7 s, against 0.6 to 0.7 s for a regular container. jr2's own Sandbox pod, measured across the `@kind` tier,
  went from its creation to Ready in 10 s at the median (6 to 22 s, 90 pods) on Kata, against 4 s (0 to 7 s, 62 pods) as
  regular containers. Each exec probe through the guest's agent costs about 58 ms of CPU, and an idle Sandbox about 2 %
  of one CPU. On a host of 16 CPUs that ran nothing else, the whole `@kind` tier at four workers took 44 minutes on Kata
  on one node (116 scenarios) and 47 minutes on Kata on two Sandbox nodes of a three-node cluster, against 33 minutes on
  the node's kernel (113 scenarios). With other clusters at work on the same host (a load average of 13 to 45), the same
  three runs took 69, 57 and 37 minutes.
