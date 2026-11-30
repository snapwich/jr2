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
  4.3.1, the Rust runtime with QEMU), with a guest kernel of its own. Its containers, the Harness, the User Container,
  the Sandbox Effector and the Docker daemon, run in the guest ([ADR-0005](0005-sandbox-pod-composition.md)). The
  Harness stays in the Sandbox. Kata is the one mechanism for the kernel boundary.
- **The Isolation case is a fact of the Instance, and `jr2 up` prints it at each converge.** It has two values. **A
  kernel of its own** (the Kata case): at least one Sandbox node has Kata with jr2's handler. **The node's kernel**: no
  Sandbox node has KVM, and each Sandbox is a pod of regular containers that share the node's kernel. `jr2 up` finds the
  case once at each converge of an Instance whose Machines have a Workspace, and prints it each time; in the
  node's-kernel case the line is a warning that says that a Sandbox there has no kernel boundary. A converge that does
  not find the case, because no Machine has a Workspace or because no Sandbox node is there now, keeps the case that the
  Orchestrator has from an earlier converge, and when a Machine has a Workspace it says so in one line. A held run
  ([ADR-0069](0069-the-orchestrator-is-a-kit-image-and-an-instance-publishes-its-assembly.md)) can make a Sandbox after
  a converge whose Machines have none, and a Sandbox that waits for a node can land on a node that no converge read; so
  neither gets a lower case in silence. A case that a converge finds replaces the kept one. It is not a fact of one
  Sandbox, and no Sandbox chooses it. No setting of the admin refuses the node's-kernel case. A read of a node's KVM or
  of its Kata that fails stops the converge, with the node and the cause: a fact that jr2 cannot read is never taken for
  "no KVM" or "no Kata" (as ADR-0084 holds for the Fence's parts), so a failed read never gives the node's-kernel case.
  A Sandbox keeps the kernel that it started on: when the case turns to the Kata case (a node with KVM joins, or a Kit
  brings Kata), a live Sandbox of the node's-kernel case keeps running on the node's kernel until it ends. So in the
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
  cause and the fix. A node with KVM that has no label of jr2's Kata after the install is such a node. At each converge,
  before it applies the Instance's pods, it runs a short pod on jr2's RuntimeClass on each node with jr2's Kata, with no
  privilege, the trial pod: it must start, run on a kernel other than the node's (a node that reports no kernel version
  fails it), have the seccomp mode 2 and Landlock ABI 3 or later
  ([ADR-0077](0077-jr2-requires-landlock-in-the-kernel-that-runs-workspace-code.md)), and see its emptyDir as a block
  device of the guest. A wrong section of the handler's configuration fails open, with no error, so the trial checks
  what the guest does, not the file. When it cannot start, the cause is the runtime's event for it, from the runtime's
  second failure: the kubelet makes the pod again after one, and one can be a guest that started late (below). The
  Fence's probe pod counts the same way, and only the events of its own pod, by the pod's uid: its name is the same at
  each converge, and the events of an earlier pod of that name stay for the API server's event TTL. The node's-kernel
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
  configuration, and its drop-in sets `emptydir_mode = "block-plain"`, `disable_guest_seccomp = false`, a measured
  `overhead_memory` and a measured `reconnect_timeout_ms` (below). Its RuntimeClass `kata-jr2` has a measured
  `overhead.podFixed` and the scheduling `nodeSelector` above. kata-deploy writes the handler on each node and its own
  cleanup removes it, so no DaemonSet of jr2 carries it. Only Sandboxes, the Fence's probe pod and `jr2 up`'s trial pod
  run on this RuntimeClass. The Instance Harness, the check pod and the kit's own pods run no Workspace code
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
  fallback seat's HOME, the Sandbox Effector's scratch and Docker's data.
- **The pod's seccomp profile holds in the guest.** jr2's pods state `RuntimeDefault`. Kata's default handler does not
  apply a pod's profile in the guest; jr2's handler does (`disable_guest_seccomp = false`), so the statement is true in
  each case, for each container but the Docker daemon's, which is privileged and gets no profile (below).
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
  at its build into a manifest that the CLI ships, as it ships Multus, with kubectl alone. The render pins each image of
  the chart to its digest. It keeps the digest that the shipped manifest pins for an image whose repository and tag did
  not change, and reads each digest from its registry again only when the person who renders asks for it, so a render
  for a new value does not change an image that no tier ran (the chart names `kubectl:latest`). It uses kata-deploy's
  job mode, with the node list set at each converge to the Sandbox nodes that have KVM, and only the `qemu-runtime-rs`
  shim and jr2's custom runtime. Each object of the manifest has the annotation `jr2.dev/kata`, which names its version,
  so that jr2 knows that it installed them, and jr2 changes only a Kata that has it, after it asks. On the RuntimeClass,
  the annotation names a version only after an install of that version ended: an install that changes the version
  applies the RuntimeClass with the value `installing <token>`, a token of that install, and puts the version on it
  after its dispatcher Job ended Complete, on the condition that the RuntimeClass still has that value and the
  resourceVersion that it read. Each install applies its own token, so the apply of a later install always changes the
  RuntimeClass, and the write of the version fails. The dispatcher Job lists its nodes and its token in its annotations
  `jr2.dev/kata-nodes` and `jr2.dev/kata-install`. It stays after it ends, until the next install or `jr2 down --all`:
  jr2 removes the chart's `ttlSecondsAfterFinished` of 600 seconds from it, because the Job is the record that the
  install ended Complete on its nodes. A converge that finds a dispatcher of its version that ended Complete does not
  install on those nodes again. When the RuntimeClass still has that dispatcher's token (its converge stopped before the
  write) and the dispatcher lists each Sandbox node with kata-deploy's label, the converge asks nothing and writes the
  version. An install that fails is asked for again at the next converge, on each Sandbox node of jr2's Kata and not
  only on the nodes where it failed: jr2 cannot tell which version a node with the label has, so that converge restarts
  containerd on each such node once more. Before it applies, it lists each part under the first-contact confirmation: in
  the namespace `kube-system`, the dispatcher Job and its objects, and the node Jobs; `/opt/kata`, the `imports` line
  and the drop-in in containerd's configuration, the files in `/etc/modules-load.d` and the kernel modules `vhost`,
  `vhost_net` and `vhost_vsock` that the install loads, an empty `/etc/crio` and an empty `/run/lock` on a node that has
  none, the empty lock file `/run/lock/kata-deploy.lock`, the folders `/run/kata` and `/run/kata-containers` that Kata's
  runtime makes at the first pod on jr2's RuntimeClass (the trial pod), the folder that Kata's runtime keeps in
  `/run/kata-containers/shared/direct-volumes` for each block-plain emptyDir of each pod on jr2's RuntimeClass while the
  node runs (below), the node labels, the node annotation `kata-deploy-job-dispatcher/finished-at`, the RuntimeClass,
  the cluster RBAC, and a Role and a RoleBinding in the namespace `default` (the dispatcher writes node Events there),
  and that kata-deploy restarts containerd on each node where it installs. A converge that finds each part asks nothing,
  restarts nothing and writes one line. A node with kata-deploy's label of jr2's Kata, whose status lists the runtime
  handlers of its container runtime and not `kata-jr2`, has lost kata-deploy's `imports` line (a new run of the node's
  provisioning wrote containerd's configuration again): the converge lists the install again for that node in its
  question, and installs there again. The dispatcher Job is the claim of an install between converges that run at once:
  a converge deletes only the finished dispatcher that it read, on the condition of its uid and version, and creates its
  own, so that a second converge waits for the first and does not install on a node again.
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
  there again. A Sandbox node with KVM and no label of that Kata is left out while another Sandbox node has that Kata.
  When no Sandbox node has it, such a node is a refusal, because the node's-kernel case is only for a node with no KVM:
  its owner installs that Kata there, or the node leaves the Sandbox nodes.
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
- **Docker access is a static option of `workspace()`: `docker?: "none" | "rootless" | "rootful"`.** `"none"` is the
  default: the Sandbox has no Docker daemon. An author who asks for Docker writes `"rootless"`. `"rootful"` is given
  only to an author who writes that name. Like the Sandbox Image and the Size, it is a fact of the Machine, never of a
  run, and `jr2 up` reads it on its walk ([ADR-0049](0049-a-machine-carries-its-parts-and-composes-by-invoke.md)). The
  value widens, as the User Container's does, to `{ access, resources?: { limits: { memory?, cpu? } } }`, whose other
  key is the daemon's share of the Size (below). A customization can lower the value, and it can raise `"none"` to
  `"rootless"`. It can never set `"rootful"`: its type refuses it, and so does `customize()` at run time. A composer
  then cannot give Workspace code root in the guest that the Machine's author did not ask for.
- **Only a Sandbox on a kernel of its own can have Docker access.** In the node's-kernel case, `jr2 up` refuses each
  registered Machine whose `workspace()` asks for Docker access, and names the Machine, the Workspace and the case. The
  provision refuses it too, with the same reason, as a second guard, as the admission policy below is: the Orchestrator
  provisions in the case that the last converge found, so this refusal fails a Workspace with Docker access that a
  defect of jr2 lets past the converge's refusal, with its cause and before it has a pod. jr2 never gives such a
  Workspace less in silence: a Docker daemon needs a privileged container (below), which on the node's kernel is root on
  the node, and a Workspace that got no Docker would fail later for a reason that it cannot see.
- **The daemon is a container of the Sandbox pod, `dockerd`, from a Kit image of jr2's, `jr2-dockerd`.** The image is
  built from Docker's own rootless image at a version that jr2 pins (Docker 29.9.3 in the measured runs), with
  `newuidmap` and `newgidmap` set to run as their owner, root, because the rootless daemon needs them to map its uids.
  The container is privileged in the guest and starts as root. Its one argument is the Docker access, so one image
  serves both values. With rootless Docker access it makes the device `/dev/net/tun`, which the rootless network
  (`slirp4netns`) needs, and the rootless daemon's own process namespace (`--pidns`) needs the whole `/proc`, which only
  a privileged container gets on Kata. With rootful Docker access it starts the daemon of the same image as root in the
  guest, with Docker's data in a folder of the same emptyDir. The privilege is privilege in the guest: the node is held
  by the guest's kernel boundary (above). A privileged container gets no seccomp profile, so the daemon's container runs
  with the seccomp mode 0 also where guest seccomp is on (measured: `Seccomp: 0` in it, `Seccomp: 2` in the Harness
  container of the same pod). The daemon's container holds no credential: no Stand-in, nothing of `/run/jr2`, and no
  ServiceAccount token (the pod mounts none). It mounts:
  - `/work` at `/work`, so a bind mount of a path in `/work` names the same files on both sides;
  - each `/repos/<key>` of the Sandbox, read-only, at the same path, from the read-only view of the Repo cache (above),
    so its privilege in the guest cannot write the node's cache. A Worktree borrows its objects from the Repo cache
    (`git clone --shared`, [ADR-0051](0051-a-repo-is-a-slot-on-the-workspace-and-a-cache-on-the-node.md)), so git in a
    container that Docker starts, on a Worktree that it mounts from `/work`, needs the cache at the same path. Without
    it, git fails (measured: `unable to normalize alternate object path: /repos/<key>/objects`). Such a container mounts
    `/repos` beside `/work`;
  - its own emptyDir for Docker's data, which is a block device of the guest (above). Docker's default storage (the
    kernel's overlay, through containerd's snapshotter) works on it, with no setting. On virtio-fs it does not.
- **The daemon listens on TCP on the pod's loopback, `127.0.0.1:2375`, with no TLS, rootless and rootful alike.** The
  Harness container has `DOCKER_HOST=tcp://127.0.0.1:2375` in its env, and the Landlock domain gets it, because it is
  not a name of jr2's own ([ADR-0076](0076-an-agents-control-credential-lives-only-where-no-workspace-code-runs.md)).
  Neither Landlock nor the seccomp profile stops a connect to it (measured from an Agent's `bash`). Only the processes
  of the pod reach a loopback listener. The daemon's Unix socket stays in a folder of its own container that no other
  container mounts, so a tool that only knows `/var/run/docker.sock` does not find the daemon; a tool that reads
  `DOCKER_HOST` does. Docker 29 logs, also for a loopback address, that a TCP listener with no TLS becomes a refusal at
  the daemon's start in a future version: the pin holds the version, and a move of the pin checks that the daemon still
  starts. The port 2375 is a port of jr2's seats in such a pod ([ADR-0005](0005-sandbox-pod-composition.md)).
- **Rootless Docker access keeps ADR-0076's guarantee.** The daemon runs as a uid of jr2's own, 2375, which no seat of
  jr2 uses, in a user namespace of its own. It is not 1000, the uid of Docker's own rootless image, because 1000 is the
  uid of the fallback seat ([ADR-0037](0037-an-instance-builds-its-sandbox-images-jr2-injects-the-harness.md)). Its
  primary group is the pod's work group (`fsGroup`, ADR-0005). Root in a container that the daemon starts is the
  daemon's uid in the guest: a file that such a container writes under a Repo Slot's folder on `/work` belongs to that
  uid and the work group, the folder's default ACL makes it group-writable, and the Harness can change and remove it
  (measured). Measured on jr2's own Sandbox pod, from the Agent's shell: a `--privileged` container that Workspace code
  started could not write `core_pattern`, could not mount the guest's shared folder, saw only the daemon's processes
  with `--pid=host`, and `-v /:/host` gave it the daemon container's files, where no credential is; the Agent's own
  shell could not read the control Stand-in's file either. Workspace code that runs in such a container is outside the
  Landlock domain, but in a container that holds no credential and shares no mount or process namespace with the
  Harness. So no Workspace code reaches the control Stand-in, and the boundary of ADR-0076 holds. The uids of the daemon
  are its own, 2375, and its subordinate range, 100000 to 165535, which its start writes in `/etc/subuid` and
  `/etc/subgid`: uid `n` in a container of the daemon is the guest's uid `99999 + n`, and root in such a container holds
  each capability over a file of each of them. No other container of the pod may run as a uid of the daemon: with one
  uid, root in a container of the daemon is that container's uid in the guest, and a test of the design read a file of
  the Harness through a volume that the two shared; with two uids it could not. A container at uid 100000 is the same
  case: root in a container of the daemon read its file of mode 0600 on `/work` (measured). That holds for the Harness,
  a Sandbox Effector with an image of its own, and a User Container alike. The numbers are in one module of the
  Orchestrator, beside the start script that holds them too, and a unit test compares the two. A registry image's `USER`
  is not one that jr2 reads (ADR-0037), and nor is the uid of a `USER` by name, so the Orchestrator's Pod watch reads
  the uid of each container from the pod's status (`status.containerStatuses[].user.linux.uid`, which the kubelet
  reports for a pod on jr2's RuntimeClass), by the container's name, as it reads each fact of the pod
  ([ADR-0063](0063-the-orchestrator-watches-the-cluster.md)). The provision fails a Workspace with rootless Docker
  access in which a container other than the daemon's has a uid of the daemon, with the container's name and uid, before
  any Turn. A Ready pod whose status has no uid for such a container fails it too: a fact that jr2 cannot read is never
  taken for a different uid. `jr2 up` refuses before that each built image of such a Workspace whose `USER` is a uid of
  the daemon by number: the Sandbox Image, the User Container's image, and the Sandbox Effector's own image. The group
  of a container is not judged: a gid in the daemon's range gives a container of the daemon only what that container's
  files give to their group, and a file of mode 0600 stays its owner's. It also refuses each Machine with rootless
  Docker access, by name, when the trial pod on jr2's RuntimeClass (above) reports no uid for its container: a kubelet
  or a container runtime that does not report the field would fail each provision of such a Workspace, so the converge
  names the cause once. With rootful Docker access the daemon runs as root, so the other uids change nothing, and none
  of these checks applies.
- **Rootful Docker access does not promise ADR-0076's guarantee, and `jr2 up` says so.** The daemon runs as root in the
  guest, and root in a container that it starts is root in the guest. A container that Workspace code starts with
  `--privileged` has each capability in the guest, and nothing that jr2 holds keeps it from the files and processes of
  the pod's other containers: a test of the design read each secret of the Harness container that way. So, in such a
  Sandbox, Workspace code can act as each Agent of the Sandbox, because it can read the control Stand-in; it can spend
  each Stand-in of the Sandbox at the host that its secret is bound to; it can change the Harness's record of the
  conversations; and it can read each file of the Sandbox Effector, its key, its Effect secrets and the push and signing
  keys ([ADR-0068](0068-an-effector-holds-an-effects-secrets-and-signs-its-wire.md)); and it can reach the files and
  processes of the User Container, so a session's credentials there, a forwarded ssh agent among them, which jr2 never
  sees ([ADR-0005](0005-sandbox-pod-composition.md)). `--network=host` is the pod's network namespace, so a container
  reaches each loopback listener of the pod, the Harness's port among them (measured); the Agent's own programs reach
  that port in each Sandbox too (measured), so rootful adds no reach there. What rootful adds is the control Stand-in.
  What still holds: the real value of each Held secret and of each Sandbox token stays in the Custodian, outside the
  Sandbox ([ADR-0059](0059-a-harness-holds-stand-ins-and-the-custodian-holds-the-keys.md)); no Workspace code acts for
  an Agent of another Sandbox; the Orchestrator judges each pick against its Turn's Allowed picks; a Gate stays with its
  Caller; the guest's kernel boundary holds the node; and the Fence holds the network. Measured on jr2's own Sandbox
  pod, from the Agent's shell: a `--privileged` container wrote the guest's `core_pattern`, its handler ran as root of
  the guest and read the control Stand-in from the Harness container's files, and the node's `core_pattern` did not
  change; from a `--privileged` container with `--network=host`, each dial to a public address, to the node's kubelet
  and to the API server got the Custodian's refusal, also from a second address and after a change of the interface's
  hardware address, and only the Custodian's uplink answered an ARP request. At each converge, `jr2 up` prints a warning
  for each Workspace with rootful Docker access, from the placements of the Held secrets and Effect secrets that the
  converge reads: that the token protection is off there, and what its Workspace code can do there. It can read and
  change each file of the pod's other containers and stop their processes; act as each Agent of the Sandbox with the
  Stand-in of the control token, that is, read each Agent's Menu, deliver its picks, and mark its notices heard, so that
  the Agent never gets them; change the Harness's record of the conversations, and send entries to the record of each
  Agent's conversation that the Orchestrator keeps; and spend the Stand-in of each Held secret of the Sandbox, which the
  warning names. When the Workspace has a Sandbox Effector, the warning also names each Effect secret whose Stand-in it
  holds, each Effect secret that it holds as a value, its key, and the `git.credentials` entry of each push. With the
  key, the code can start each Effect of the Effector, or stop the Effector and give the Orchestrator an outcome of its
  choice in its place. The Effector holds the whole push Secret of each entry that one of its pushes matches
  ([ADR-0051](0051-a-repo-is-a-slot-on-the-workspace-and-a-cache-on-the-node.md)), so the warning names the signing key
  of such an entry, which the code can read and sign with, for each push under it, signed or not; for a push whose url
  the provision matches, it says that the entry may carry one. When the Workspace has a User Container, the warning says
  that the code can reach it, and so the credentials of a person's session there, which jr2 does not see. A converge
  that finds no plan of the Sandbox's Held secrets, which is a defect of jr2, says that jr2 cannot name them, never that
  there are none. It does not refuse. A file that root in a container writes under a Repo Slot's folder on `/work` is
  root's, with the work group, and the folder's default ACL makes it group-writable, so the Harness can change it
  (measured); elsewhere it has the mode that the container gives it.
- **The daemon's containers use memory of the daemon's container, and the daemon has no share of the Size unless the
  author states one.** Each container that Docker starts runs in the cgroup of the daemon's container (measured,
  rootless and rootful). With no share, that container has no limit of its own and can use the pod's whole Size, as a
  User Container with no split ([ADR-0060](0060-a-workspace-states-its-size-and-jr2-reserves-all-of-it.md)). An author
  can state a share, `docker: { access, resources }`, and the Harness then gets the rest; `jr2 up` and the provision
  refuse a share that leaves the Harness container below its floor, as they refuse such a split of the User Container. A
  customization that names `docker` replaces the whole value, the share included. No record tells an author to state
  one: an Agent's processes are what a memory kill must not take in silence, and a kernel kill of an Agent's process for
  the guest's memory reaches the Agent with its cause
  ([ADR-0061](0061-a-memory-kill-ends-the-agents-processes-not-the-harness.md)). Measured with no share at a Size of 3
  GiB: a container that Docker started reached the daemon container's limit and the kernel killed it there, alone; the
  Agent's `docker run` exited 137, `docker inspect` gave `OOMKilled=true`, and no notice followed, because it was not an
  Agent's process. When the same container grew while an Agent's process held 1.4 GiB, the guest ran out of memory, the
  kernel killed the Agent's process, which has the highest mark, and the Agent's next step boundary got the notice that
  the Sandbox ran out of memory. Measured with a share of 512 MiB and rootless Docker access, at a Size of 2 GiB (seven
  runs, each with the same result): the kubelet and Kata accepted the limit of the daemon's container (`memory.max` of
  its cgroup in the guest was 512 MiB, and the Harness container's limit the rest, 1,536 MiB); a container that Docker
  started and that asked for 900 MiB was killed at the daemon's limit, alone (`docker run` exited 137, `docker inspect`
  gave `OOMKilled=true`, and the daemon container's cgroup counted the kill); the daemon answered after it, and neither
  the daemon's container nor the Harness restarted. With rootless Docker access, `docker run --memory` and the other
  resource flags do nothing: the rootless daemon in the guest has no cgroup driver (`Cgroup Driver: none`). With rootful
  Docker access they hold. An idle rootless daemon used about 36 MiB of anonymous memory, and 223 MiB with its page
  cache.
- **An image pull goes through the Fence, and a registry is a Tunneled host.** jr2 adds no entry to the Egress list for
  Docker: the author lists each name of each registry that the Workspace pulls from, for Docker Hub
  `registry-1.docker.io`, `auth.docker.io` and its blob host `production.cloudfront.docker.com` (a pull with no entry
  for that name failed at the blob host). A registry that is an Intercepted host cannot serve a pull, also of a public
  image: the Custodian removes each credential header that is not the product of a swap (ADR-0059), so the registry's
  own bearer token, which an anonymous pull also sends, never arrives, and the registry answers 401 (measured on
  `ghcr.io`). A Held secret bound to a registry is not part of this decision. In a container that Docker starts, the
  names of the list resolve as they do in the Landlock domain, a name that the list does not permit is refused, and the
  list holds for an address (measured rootless and rootful). A container that Docker starts does not trust the Sandbox's
  CA, which is in the Harness container: Workspace code that needs an Intercepted host from such a container copies the
  bundle into `/work` and mounts it into the container.
- **`docker run -p` publishes a port on each address of the pod**, also on the Fence's interface, unless the author
  writes `127.0.0.1:` before the port. On the Fence only the Custodian's uplink reaches the pod's address
  ([ADR-0084](0084-a-sandboxs-only-network-leads-to-the-custodian.md)). With rootless Docker access, `--network=host` is
  the daemon's own network namespace, which reaches the daemon and not the Harness's loopback port.
- **The pod is Ready only when the daemon answers.** The daemon's container has an exec probe that asks the daemon, so
  the first Turn finds Docker. With jr2's daemon container, a rootless daemon answered 6 to 15 s after its container
  started (eighteen Sandboxes; 15 s in a run of the whole `@kind` tier at four workers), and a rootful daemon 5 to 10 s
  after it (eleven Sandboxes); in one run with five Sandboxes on one node, the pod was Ready 18 s after its creation. On
  pods that agent-sandbox made, in six runs of the `@docker` scenarios at four workers (two inside a run of the whole
  tier), a rootless daemon answered 6 to 7 s and a rootful one 5 to 6 s after the start in five runs, and 28 s and 27 s
  in one: the first run on a cluster that had not run them before, while the host was loaded (2026-11-30). The
  Orchestrator's Pod watch reads the daemon's container's restarts and last end off the pod's status, as it reads the
  Harness's and the Sandbox Effector's ([ADR-0063](0063-the-orchestrator-watches-the-cluster.md)), and the provision
  fails on a daemon that ended before the pod was Ready, with its last terminated reason and its termination message,
  which falls back to its last log lines, before any Turn. So a daemon that cannot start, such as a Docker that refuses
  a TCP listener with no TLS (above), is named, and the provision does not wait with no cause.
- **The Sandbox Image brings the `docker` CLI; jr2 vendors none.** With Docker access, the preflight of the Sandbox
  Image (ADR-0037) also proves that `docker` is on the PATH, and fails the pod with the fix when it is not.
- **A privileged container of a Sandbox runs only on jr2's RuntimeClass, and the Instance's namespace must permit it.**
  jr2 applies a ValidatingAdmissionPolicy, `jr2-sandbox-privileged`, with its binding, `failurePolicy: Fail` and the
  action `Deny`: it refuses a pod in a namespace with the label `jr2.dev/instance` that has the label of a Sandbox's pod
  and a privileged container, and that does not name the RuntimeClass `kata-jr2`. The label is `sandbox.jr2.dev/name`:
  the Orchestrator writes it in the Sandbox's pod template, and agent-sandbox gives it to the pod that it makes
  ([ADR-0001](0001-agent-sandbox-runs-a-sandboxs-pod-the-orchestrator-composes-the-pod-and-judges-it.md)). The
  Orchestrator never composes such a pod in the node's-kernel case; the policy holds if a defect of jr2 ever does. It
  judges a Sandbox's pods and not each pod of the namespace, because the init container of the cache agent that makes
  the Repo cache's view (above) is privileged in the same namespace and runs on the node's kernel. `jr2 up` applies the
  policy at each converge of an Instance whose Machines have a Workspace with Docker access, right after the Instance's
  namespace, with the Fence's policies, and before the first pod of the Instance, so a newer Kit applies its version. A
  converge whose apply the cluster refuses stops there. The first converge that applies it lists the policy and its
  binding under the first-contact confirmation, as cluster-wide objects, with what they refuse, and says that a later
  converge of a newer Kit changes them with no question and that `jr2 down --all` removes them; a converge that finds
  them asks nothing. The policy stays after a converge of an Instance with no Docker access, and it judges the namespace
  of each Instance. Pod Security permits a privileged container only at the level `privileged`. So, in the Kata case,
  after the Kata install and before it applies the Custodian, as for the dry runs of the Fence's guard
  ([ADR-0084](0084-a-sandboxs-only-network-leads-to-the-custodian.md)), `jr2 up` makes two server-side dry runs in the
  Instance's namespace, which make nothing. First, a pod with a privileged container on jr2's RuntimeClass must be
  admitted; when the cluster refuses it, `jr2 up` refuses with the cluster's reason and the label to set. Then a pod
  with the label of a Sandbox's pod and a privileged container, which names no RuntimeClass, must be denied by
  `jr2-sandbox-privileged`, and the denial must name it. That pod has no controller owner, so jr2's policy that refuses
  a second pod for a Sandbox ([ADR-0021](0021-workspace-continuity-is-a-lease-that-answers-back.md)) does not judge it,
  and the policy that limits the cache agent judges only a write through `pods/status`
  ([ADR-0051](0051-a-repo-is-a-slot-on-the-workspace-and-a-cache-on-the-node.md)): the dry run is denied by
  `jr2-sandbox-privileged` or by nothing of jr2's. A new policy can take some seconds to be in force, so an admitted dry
  run of the policy is tried again for 30 s. Then a dry run of the policy that is admitted, or that something else
  refuses, stops the converge. The policy judges a CREATE, so a pod made while it was absent was not judged, and jr2
  does not audit such pods as it audits the objects of the Fence's policies (ADR-0084). Only a Sandbox CR that the
  Orchestrator wrote gives a pod the label of a Sandbox's pod, through agent-sandbox, and before agent-sandbox only
  jr2's own controller made such a pod; jr2 gives a Sandbox pod a privileged container only for Docker access, in this
  Kit and in each Kit before it; and a person who can create pods or Sandbox CRs in the Instance's namespace is one whom
  jr2 trusts (ADR-0084). So such a pod comes only from a defect of jr2, which the provision's refusal above already
  stops, or from a person whom jr2 trusts.
- **The Briefing does not tell an Agent its Docker access**
  ([ADR-0062](0062-jr2-briefs-the-agent-on-its-seat-never-on-its-task.md)): an Agent finds `DOCKER_HOST` in its env, and
  `docker info` tells it the rest.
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
  also stays loaded until the node restarts. A Kata of another owner stays as it is. A step of the removal that fails (a
  read of the API after its tries, the cleanup, or a delete) is a warning that names the step, the cause and what stays,
  and `jr2 down --all` goes on with its other removals. When the cleanup does not end Complete, the objects of the
  install stay, so that the cluster still reads as jr2's Kata and a later `jr2 down --all` runs the cleanup again: with
  the RuntimeClass gone and a node's label kept, a later `jr2 up` would refuse that node's Kata as a Kata of another
  owner.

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
- **Rootful as what an author gets who asks for Docker.** Rejected: rootless did the work that a Workspace usually needs
  (a run, a multi-stage build, a bind mount of `/work`, a published port, a pull through the Fence) and keeps ADR-0076's
  guarantee; rootful gives that guarantee up.
- **A customization that can set `"rootful"`.** Rejected: a composer would then give Workspace code root in the guest,
  and the Machine's author, who knows what its code runs, did not ask for it.
- **Docker in a VM of its own, beside the Sandbox.** Rejected: a bind mount and a published port then name another
  machine's files and addresses, not the Sandbox's.
- **A filter in front of the daemon's API.** Rejected: it is a list of what to refuse, not a boundary, and the next
  field of the API that it does not know goes through.
- **Landlock on Workspace code as the guard of a Sandbox with Docker.** Rejected: the daemon starts its containers
  outside the Landlock domain, so the domain keeps nothing from Workspace code that can reach the daemon.
- **Docker's data on virtio-fs, with `fuse-overlayfs`.** Rejected: the kernel's overlay fails on virtio-fs, and the
  fallbacks broke multi-stage builds.
- **A pod user namespace in place of a privileged daemon container.** Rejected: Kata refuses a pod user namespace.
- **The daemon at the uid of Docker's rootless image, 1000.** Rejected: it is the fallback seat's uid, so the Harness of
  a Sandbox Image with no `USER` would have the daemon's uid.
- **The Harness reports its own uid when the Orchestrator attaches it.** Rejected: the kubelet reports the uid of each
  container in the pod's status, so jr2 needs no change of the Harness to read it.
- **A share of the Size for the daemon that jr2 chooses, such as half.** Rejected: each Workspace with Docker would then
  have a Harness with less memory than the author stated for its Agents, and a kernel kill of an Agent's process for the
  guest's memory already reaches the Agent with its cause (ADR-0061). An author who wants a limit states the share.
- **An Intercepted registry, with the Custodian keeping the credential header of a host that no secret is bound to.**
  Rejected: it changes ADR-0059's rule for each Intercepted host, and the header then reaches each such host from each
  process of the Sandbox.
- **TLS on the daemon's listener, with a client certificate in the Harness container.** Rejected: Workspace code reads
  that certificate, so it keeps out nothing that the loopback does not.

## Consequences

- **The vsock hole stays open, and it is a known limit.** A Sandbox can reach each vsock listener on its node. On a node
  with none, it reaches nothing. Guest seccomp narrows the hole for a Workspace with no Docker access, but a 32-bit
  `socketcall` goes around the filter. The filter does not hold for a Workspace with Docker access, rootless or rootful,
  because Workspace code can ask the daemon for a container with no filter: measured, `socket(AF_VSOCK)` gives `EPERM`
  in the Landlock domain and in a container with Docker's default profile, and gives a socket in a container with
  `--security-opt seccomp=unconfined` or `--privileged`, with rootless and with rootful Docker access. So the vsock line
  of `jr2 up` matters most for an Instance with Docker access. A node check that refuses a listener, and a vsock
  namespace, are the candidates to close it.
- **Docker access gives Workspace code more of the guest's kernel.** With rootless Docker access, the guest permits user
  namespaces with no privilege, so a container that Docker starts reaches parts of the guest's kernel that the Landlock
  domain's seccomp profile keeps from it. A bug there gives root in the guest, which is the rootful case: the node stays
  held by the guest's kernel boundary. A container can also stop the rootless daemon, so Workspace code can restart its
  own Docker; it gains nothing by that.
- **A Workspace with Docker access costs one more block device and one more container.** Docker's data is one more
  block-plain emptyDir (below), and the pod's Ready waits for the daemon, which answers 5 to 15 s after its container
  starts.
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
  disk. Kata has no option to bound it. A Sandbox with two such volumes costs about 1.6 GiB on a disk of 1 TB, one with
  four (a fallback seat and a Sandbox Effector) about 3.3 GiB, and one with five (and Docker access) about 4.1 GiB.
- **Kata's runtime keeps a folder on the node for each block-plain emptyDir of each pod, until the node restarts.** For
  each such volume of each pod on jr2's RuntimeClass, Kata 4.3.1's runtime writes a folder with the volume's mount
  information in `/run/kata-containers/shared/direct-volumes` on the node, and it does not remove the folder when the
  pod ends. That is two to five folders for each Sandbox (`work` and `harness`; `home` for the fallback seat;
  `effector-scratch` for a Sandbox Effector; one for Docker's data) and one for the trial pod on each node of jr2's Kata
  at each converge. Each folder costs about 4 KiB of the node's `/run`, which is a tmpfs, so memory. One `@kind` tier
  run on Kata (232 pods) left 483 folders, 1.9 MiB, and they stayed after `jr2 down --all`. They go when the node
  restarts. So the count grows with each Sandbox for as long as the node runs: 10,000 Sandboxes leave about 120 MiB.
  Kata's source removes the folder when it deletes its sandbox, and the cause that the folder stays is not known; the
  source of Kata 4.4.0 is the same there. jr2 does not delete files that Kata owns.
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
- **A guest can start late on a busy node.** Kata's runtime dials the agent of a new guest for `reconnect_timeout_ms`,
  and at least 10 s, and fails the pod's start when the agent has not answered by then. The kubelet then makes the pod
  again, and the next try starts it. In the `@kind` runs on Kata at four workers, the Fence's probe pod failed so once
  (10 s), and `jr2 up` refused on that one failure. Measured on kind x86-64 with ten pods of three disk volumes started
  at a time, two guests that keep a vCPU busy and a busy node: at 10 s, 8 of 729 starts failed at the dial, all in one
  round of ten, and each pod started at the kubelet's next try, 20 to 25 s after its create; at 30 s, none of 543 failed
  there, and 9 guests answered the dial after more than 10 s, the slowest after 14 s. So jr2's drop-in sets 30 s, and
  the trial pod and the probe pod count the runtime's reason from its second failure (above). A guest that never starts
  still fails: the kubelet's second try fails too, about 45 s after the first (the kubelet waits 11 to 14 s before it
  tries again, and the dial waits 30 s). A second kind of failure stays: in 2 of about 3,700 starts on Kata (one in the
  tier runs, one in the measure above), Kata 4.3.1's runtime stopped in its setup of the pod's network, before the guest
  started, with no bound of its own. The kubelet ended the call after 4 minutes and made the pod again, and a later try
  started it. A Sandbox's provision has its own bound of 2 minutes, so its run fails there: the Orchestrator's Pod watch
  reads the pod's `PodReadyToStartContainers` condition, and a provision whose pod the kubelet has no sandbox for says
  so, names both causes that the condition covers (a wait on a volume of the pod, or a runtime that failed to make the
  sandbox), names the pod whose events tell which, and does not blame the image
  ([ADR-0063](0063-the-orchestrator-watches-the-cluster.md)). The cause of that stop in Kata's runtime is not known. A
  third kind, a race in Kata's runtime that fails at once with `prepare vm: File exists`, came in 2 of those starts; the
  kubelet's next try started each.
- **A Sandbox starts slower.** For a minimal pod with a cached image, the VM adds about 1 to 2 s on kind: Ready in about
  1.7 to 2.7 s, against 0.6 to 0.7 s for a regular container. jr2's own Sandbox pod, measured across the `@kind` tier,
  went from its creation to Ready in 10 s at the median (6 to 22 s, 90 pods) on Kata, against 4 s (0 to 7 s, 62 pods) as
  regular containers. Each exec probe through the guest's agent costs about 58 ms of CPU, and an idle Sandbox about 2 %
  of one CPU. On a host of 16 CPUs that ran nothing else, the whole `@kind` tier at four workers took 44 minutes on Kata
  on one node (116 scenarios) and 47 minutes on Kata on two Sandbox nodes of a three-node cluster, against 33 minutes on
  the node's kernel (113 scenarios). With other clusters at work on the same host (a load average of 13 to 45), the same
  three runs took 69, 57 and 37 minutes.
