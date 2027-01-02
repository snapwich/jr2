# A Sandbox runs on a kernel of its own, and only such a Sandbox gets Docker

A Sandbox of regular containers shares the node's kernel. The Fence
([ADR-0084](0084-a-sandboxs-only-network-leads-to-the-custodian.md)) holds when Workspace code is root in the pod, but
the shared kernel does not: a process in a container that escapes through a bug of the node's kernel holds the node,
each pod on it and the node's credentials. Workspace code is code that jr2 does not trust, and an Agent runs it all day.
And a Workspace that needs Docker needs a daemon that is root in its kernel: on the node's kernel, that is root on the
node.

[ADR-0089](0089-jr2-states-what-a-sandbox-requires-of-its-cluster-and-proves-it.md) states that a kernel of its own is a
Requirement of each Sandbox, and proves it with a Trial, whatever gives that kernel. This record decides two things: the
mechanism that jr2 can install to give it, on the clusters where a person may change the nodes, kind among them, and
what Docker access is on such a kernel.

## Decision

- **`jr2 cluster init` gives a Sandbox a kernel of its own with Kata Containers.** On jr2's Kata, each Sandbox pod is
  one Kata Containers VM (Kata 4.3.1, the Rust runtime), with a guest kernel of its own. Its containers, the container
  of the Sandbox Image with the guest agent, the User Container and the Docker daemon, run in the guest
  ([ADR-0005](0005-sandbox-pod-composition.md)). The Harness, the Effector and each secret are outside it, in the
  Sandbox's Custodian ([ADR-0076](0076-an-agents-control-credential-lives-only-where-no-workspace-code-runs.md)). A
  Command pod runs Workspace code too, so it runs as a Sandbox does.
- **A Sandbox on jr2's Kata lands only on a node that has it.** jr2's RuntimeClass carries the `nodeSelector` that
  kata-deploy sets on each node where it installs (`katacontainers.io/kata-runtime`), so the scheduler keeps a Sandbox
  off a node with no Kata. In a cluster with nodes that have it and nodes that do not, `jr2 up` names each node that it
  leaves out, and why. The label of kata-deploy says only that a Kata is installed there. That it works there is what a
  Proof says, so a node that joins with a Kata of another owner gets no Sandbox by that label alone. A person labels no
  node ([ADR-0052](0052-a-sandbox-lands-where-an-ordinary-pod-lands-and-its-custodian-is-an-ordinary-pod.md)).
- **jr2's Kata takes its VMM from the node's architecture:** Cloud Hypervisor (`clh-runtime-rs`) on amd64, and QEMU
  (`qemu-runtime-rs`) on arm64, where no released Kata has Cloud Hypervisor (ADR-0089, the table of the platforms). With
  Cloud Hypervisor a guest does not reach the vsock listeners of its node (below). Both have the one handler name and
  the one RuntimeClass `kata-jr2`, so the cluster's record has one name for them. `jr2 cluster init --vmm qemu` gives
  each node QEMU. `--vmm cloud-hypervisor` with an arm64 node is a refusal. The VMM that `--vmm qemu` forced is in the
  annotation `jr2.dev/kata-vmm` of jr2's RuntimeClass, and a later `jr2 cluster init` with no `--vmm` keeps it.
  `--vmm cloud-hypervisor` gives the choice by architecture back where each node is amd64; on a cluster with an arm64
  node, `jr2 cluster remove` and then `jr2 cluster init` do. What the install has is read from that RuntimeClass and
  never from the cluster's record. Cloud Hypervisor v54.0, which Kata 4.3.1 has, can fail to attach a disk when the
  guest moves the address range of the disk before it at the same moment (`Cannot register ioevent: File exists`, issue
  9618 of cloud-hypervisor). Each retry fails too, so that pod never starts, and a new pod does. Each try fails fast, so
  the operator's replacement of the Sandbox, one time, is for this fault
  ([ADR-0021](0021-workspace-continuity-is-a-lease-that-answers-back.md)). It occurred in 1 of 520 pod starts on a node
  with too much load, and in none of 600 with no such load. Cloud Hypervisor v55.0 has the correction, and no release of
  Kata has that version (Kata 4.5.0 has v54.1). A measurement in this record that names no VMM is of QEMU.
- **jr2's handler is a custom runtime of kata-deploy, named `kata-jr2`.** Its base is the configuration of the node's
  VMM, and its drop-in sets `emptydir_mode = "block-plain"`, `block_device_cache_direct = true`,
  `disable_guest_seccomp = false`, a measured `overhead_memory` and a measured `reconnect_timeout_ms` (below), and the
  kernel parameter `systemd.mask=chrony.service`. With `block_device_cache_direct = true` the VMM writes the disk of an
  emptyDir with `O_DIRECT`, so the kubelet's folder must be on a file system that has it. Without it, a large write in
  the guest fills the pod's cgroup on the node with dirty pages of the node's page cache, up to its limit (each of 8
  writes of 3 GB at a Size of 2 GiB, 3 with QEMU and 5 with Cloud Hypervisor, on kind with Linux 6.6), and on a node
  with Linux 7.0 the node's kernel then ended Cloud Hypervisor in 2 of 14 such writes. With it the disks have no page
  cache on the node, and the limit was not reached: in 30 such writes with Cloud Hypervisor and 5 with QEMU on kind, and
  in 30 such writes with Cloud Hypervisor on the node with Linux 7.0, where each write before had reached the limit
  1,500 to 14,000 times. The write is also faster: about 640 MB/s against 286 to 396 on kind, and 1.0 to 1.2 GB/s
  against 0.6 to 0.9 on that node. The guest image of Kata starts chrony with public NTP pools. In a Sandbox each DNS
  query of chrony gets the resolver's refusal, and jr2 would count it as a refusal of the Sandbox
  ([ADR-0087](0087-jr2-tells-what-it-does.md)): 10 at the start of a Sandbox whose Agent asked for no name, and more
  with time. With the parameter, chrony does not start, and the guest's clock source is kvm-clock with QEMU and the TSC
  with Cloud Hypervisor; nothing in the guest corrects it against a time server. Its RuntimeClass `kata-jr2` has one
  `overhead.podFixed`, the larger of the measured values of the two VMMs, and the scheduling `nodeSelector` above. Only
  Sandboxes, Command pods, script pods and the pods of a Trial that stand for a Sandbox run on this RuntimeClass. A
  script pod runs no Workspace code, but the author's code in it reads the output of Workspace code
  ([ADR-0090](0090-a-workflows-logic-runs-as-a-script-or-a-query-and-a-write-is-a-state.md)). A Custodian, the Instance
  Custodian ([ADR-0031](0031-menu-only-agents-run-on-the-instance-harness.md)), a query pod and the kit's other pods run
  no Workspace code, and they are regular containers.
- **A short pod of jr2's has a bound, and a start that fails one time is not a verdict.** These rules hold for the pods
  of a Trial on jr2's Kata. The pods of a Trial for a Proof, of `jr2 up` as of `jr2 cluster init` and
  `jr2 cluster prove`, run in `jr2-system`, or in a namespace that the command made for that Trial and deletes after it
  (ADR-0089). The Fence's Trial that `jr2 up` runs in the Instance's namespace (ADR-0084) has pods of that namespace,
  and they meet Pod Security `restricted`. The API refuses each pod of a new namespace until the cluster makes its
  ServiceAccount `default`, so a command applies its short pods again while the API gives that refusal, for at most 60
  s; it reads no ServiceAccount. Before it applies them, a command deletes each short pod of the same kind in that
  namespace that is older than 6 minutes, two times the 3 minutes that a command waits for its own pod (for the listener
  of the vsock Trial, two times its deadline): an interrupted command left it. `jr2 down` removes the Instance's
  namespace with the rest. When a pod cannot start, the cause is the runtime's event for it, from the runtime's second
  failure: the kubelet makes the pod again after one, and one can be a guest that started late (below). Only the events
  of the pod itself count, by the pod's uid. The pod of the Fence's Trial runs on the RuntimeClass of the Sandbox and
  counts the same way, so it proves the runtime and the Fence together (ADR-0084).
- **`jr2 cluster init` installs Kata, after it asks. `jr2 up` does not.** A person runs `jr2 cluster init` against a
  cluster whose nodes they may change ([ADR-0019](0019-one-converging-command-against-the-current-context.md)). It
  leaves out a node with the taint `node-role.kubernetes.io/control-plane`, and names it, unless `-l` selects it: the
  install restarts containerd under the cluster's API server, and a Sandbox lands there only when its Instance tolerates
  the taint. The rule is of the install alone: the Trials run on such a node, and one that has jr2's Kata keeps it and
  gets each update. A control-plane node with no such taint, as on kind, is a node as each other. On each other node
  with KVM that has no Kata with jr2's handler, it applies the kata-deploy 4.3.1 chart, which jr2 renders at its build
  into a manifest that the CLI ships, with kubectl alone. The render pins each image of the chart to its digest. It
  keeps the digest that the shipped manifest pins for an image whose repository and tag did not change, and reads each
  digest from its registry again only when the person who renders asks for it (the chart names `kubectl:latest`). It
  uses kata-deploy's job mode, with the node list set to the nodes that have KVM, and only the shim of each node's VMM
  and jr2's custom runtime. Each object of the manifest has the annotation `jr2.dev/kata`, which names its version, so
  that jr2 knows that it installed them, and jr2 changes only a Kata that has it, after it asks. On the RuntimeClass,
  the annotation names a version only after an install of that version ended: an install that changes the version
  applies the RuntimeClass with the value `installing <token>`, a token of that install, and puts the version on it
  after its dispatcher Job ended Complete, on the condition that the RuntimeClass still has that value and the
  resourceVersion that it read. The dispatcher Job lists its nodes and its token in its annotations `jr2.dev/kata-nodes`
  and `jr2.dev/kata-install`, and it stays after it ends, as the record that the install ended Complete on its nodes:
  jr2 removes the chart's `ttlSecondsAfterFinished` from it. A node with KVM that has no Kata after an install that
  ended Complete is named and left out, and the command goes on with the other nodes; it refuses when no node has Kata.
  A dispatcher Job that ends Failed is a refusal of `jr2 cluster init`, also when only one node failed: the RuntimeClass
  gets its version only after Complete, so jr2 does not know what such an install left. The dispatcher Job is also the
  claim of an install between two commands that run at once. Before it applies, the command lists each part under its
  confirmation: in the namespace `kube-system`, the dispatcher Job and its objects, and the node Jobs; `/opt/kata`, the
  `imports` line and the drop-in in containerd's configuration, the files in `/etc/modules-load.d` and the kernel
  modules `vhost`, `vhost_net` and `vhost_vsock` that the install loads, an empty `/etc/crio` and an empty `/run/lock`
  on a node that has none, the empty lock file `/run/lock/kata-deploy.lock`, the folders `/run/kata` and
  `/run/kata-containers` that Kata's runtime makes at the first pod on jr2's RuntimeClass, the node labels, the node
  annotation `kata-deploy-job-dispatcher/finished-at`, the RuntimeClass, the cluster RBAC, and a Role and a RoleBinding
  in the namespace `default` (the dispatcher writes node Events there), and that kata-deploy restarts containerd on each
  node where it installs. It reads whether a node's `/dev/kvm` is the KVM device (a character device 10:232) with a
  short pod that has no privilege. The command names the RuntimeClass `kata-jr2` in the cluster's record, and then it
  does what `jr2 cluster prove` does (ADR-0089).
- **A kind node needs settings that only its config file can give.** No setting of Kata or of kata-deploy removes the
  node settings that Kata needs on a kind node, so a kind config file that jr2 ships holds them, and the install page
  gives it (`kind create cluster --name jr2 --config <file>`). That file mounts no device of the host: a kind node is
  privileged and sees the host's `/dev/kvm`, and at its start the node's systemd gives each device at its `/dev/kvm`,
  `/dev/vhost-net` and `/dev/vhost-vsock` the node's own group and the mode 0660, so a device of the host mounted there
  changes on the host.
- **With QEMU, a node's `/dev/shm` must hold a VM.** With QEMU, jr2's Kata keeps the memory of each VM in a file in the
  node's `/dev/shm` (the pod's memory limit and the guest's own memory, `overhead_memory`). With Cloud Hypervisor that
  memory is in a `memfd`, which is not in `/dev/shm` (seen on kind x86-64, 2026-12-26), so this rule is not for such a
  node. `jr2 up` leaves out each Sandbox node of jr2's Kata with QEMU whose `/dev/shm` is smaller than the VM of one
  Sandbox of the largest Size that can land on that node, and names the node with the size that the read saw and the
  size that the VM needs. A size that the node read could not give leaves the node out too. The size is a fact of the
  Instance's Sizes, so no Proof tells it: `jr2 up` writes the nodes that it left out into `placement.leftOut` of the
  converged facts, by RuntimeClass, and the operator keeps each Sandbox of the Instance off them. A kind node's own
  `/dev/shm` is 64 MiB; the kind config file mounts the host's `/dev/shm` there, so on kind the host's `/dev/shm` holds
  the memory of each QEMU VM that runs at once. The check sees one VM, not the Sandboxes that run at once: a `/dev/shm`
  that holds one and not the next fails that Sandbox's start, and the install page tells how to see its size
  (`df -h /dev/shm`).
- **jr2 reads a node with a short pod that has no privilege, and records what it reads.** The node read is one pod on
  each node, in `jr2-system`, on the node's network, with the node's `/dev` read-only. The read makes that namespace
  when the cluster has none, so `jr2 up` reads the nodes of a cluster where no `jr2 cluster init` ran. It reads whether
  the node has KVM, the size of the node's `/dev/shm`, and the vsock listeners of the node's network namespace from the
  kernel's socket diagnostics, which need no capability. On a node whose kernel has vsock and not the kernel module
  `vsock_diag`, that request makes the kernel load `vsock_diag`, as `ss -A vsock` does; it stays loaded until the node
  restarts, and the first converge that makes the read says so under the first-contact confirmation. The pod ends after
  the read, and jr2 deletes it. A node whose read gives no result, or cannot tell whether the node has KVM, is left out
  and named with the cause, and jr2 records nothing of it: jr2 never takes a node that it cannot read for a node with no
  KVM. A node whose runtime jr2 cannot read is left out too, with the cause: a fact that jr2 cannot read is never taken
  for "no Kata". A command refuses only when no node can serve a Workspace (ADR-0089).
  - **The node record.** jr2 writes the facts of each node that a read answered into the ConfigMap `jr2-kata-nodes` of
    `jr2-system`, one entry for each node, by its name: the node's uid and kernel version, its KVM (`yes`, or `no` with
    the reason), its vsock facts (whether the read of the listeners succeeded, the listeners, and the reason when it did
    not), the size of its `/dev/shm` or the reason that it is not known, and the time of the read (RFC 3339). It holds
    what a read saw: what a Trial showed is a Proof, and what the admin chose is in the cluster's record (ADR-0089). A
    write keeps the entries of the other nodes: it names the `resourceVersion` of its read, and when another command
    wrote the record between the read and the write, it reads the record again and puts its entries on that one (eight
    tries at most, each after a random wait, because converges that run at once write at the same moment; then a refusal
    that names the record). An entry of another form names no node, and an entry with no uid or no kernel version, or
    whose uid or kernel version is not the node's, is of another node or of the node before a change of its kernel: in
    each case the node is not read. The entry is not bound to the node's boot: a restart on the same kernel keeps it.
    jr2 finds the entry of a node only under a key of the record that is the node's name. The install does not ask again
    for a node that the record names with no KVM.
  - **`jr2 cluster init` and `jr2 cluster prove` read each node of their list at each run that does not refuse or
    abort**, `init` also when it has nothing to install. A command asks nothing for the read: before a read that no
    question comes before, it prints one line that says what the read does on a node, the load of `vsock_diag` included.
    When the node record names a node with no KVM, `init` reads each node first and plans from that read, so a refusal
    and a node that it leaves out come from a fresh read: after a node gets KVM, the next run asks to install there.
  - **`jr2 up` reads each Sandbox node at each converge, unless `operator.manage: false`.** With
    `operator.manage: false`, `jr2 up` makes no pod and writes no object in `jr2-system`: the facts of each Sandbox node
    come from the node record alone ([ADR-0051](0051-a-repo-is-a-slot-on-the-workspace-and-a-cache-in-the-instance.md)),
    and their Proofs from the nodes. A Sandbox node with no entry of its own is not read. One line names each such node
    and says that the cluster's admin runs `jr2 cluster prove`, which reads it. jr2 never takes such a node for a node
    with no KVM, and it does not judge its `/dev/shm`. A read of the node record that the cluster refuses (Forbidden) is
    a refusal that names the ConfigMap and the right that the admin grants (`list` on ConfigMaps in `jr2-system`).
- **A Kata of another owner is used as it is and never changed.** jr2's Kata is one runtime among others. The admin
  names the RuntimeClass of another one with `jr2 cluster init --runtime-class <name>`, which installs no runtime, and
  jr2's Trials judge what it gives (ADR-0089). Kata's default handler does not pass them: it does not apply a pod's
  seccomp profile in the guest, and it shares `/work` on virtio-fs, where a default ACL fails (below). So on a cluster
  with such a Kata and no handler of jr2's, `jr2 cluster init` with no `--runtime-class` refuses, because jr2 installs
  no Kata beside it. It names the flag, and prints the kata-deploy `customRuntimes` values that the owner of that Kata
  adds to their release, which give it jr2's handler. A refusal of `jr2 up` names `jr2 cluster init`. For each
  RuntimeClass, jr2's or another, a Sandbox node whose container runtime lists its handlers and not the one of that
  RuntimeClass is left out and named with that cause, because a Sandbox cannot start there.
- **jr2's handler makes each folder of a Sandbox on disk a block device in the guest.** jr2 does not ask a runtime for a
  block device. It asks for what the folders must do: a default ACL works on `/work`, which the sharing of a Repo Slot's
  folder needs (ADR-0005), and the kernel's overlay works on Docker's data (ADR-0089). On virtio-fs, Kata's default,
  both fail (measured), and a checkout is 15 to 20 times slower. So with `emptydir_mode = "block-plain"`, each emptyDir
  of a Sandbox on disk, `/work` among them, is an ext4 file system on a block device of the guest, not a virtio-fs share
  of the node. An emptyDir with `medium: Memory` is a tmpfs in the guest
  ([ADR-0060](0060-a-workspace-states-its-size-and-jr2-reserves-all-of-it.md)). The pod's `fsGroup` gives the work group
  to the block device's files, as it does for a regular container. No container of a pod on jr2's RuntimeClass mounts an
  emptyDir with `subPath`; a container that needs a part of a volume mounts the volume and uses a folder in it. The
  kubelet resolves a `subPath` on the node, so such a mount is a folder of the node that Kata shares on virtio-fs, not a
  folder of the guest's block device: the container sees another folder, and nothing reports an error. Because each such
  volume costs ext4 metadata on the node's disk (below), a Sandbox has as few as it can: `/work`, and one more for each
  of the fallback seat's HOME and Docker's data. The folder that holds the guest agent is an emptyDir in memory, so it
  is no block device, and so is each folder of a system store
  ([ADR-0059](0059-a-harness-holds-stand-ins-and-the-custodian-holds-the-keys.md)): a file of the store cannot be a
  `subPath` of such a volume, because the container then gets an empty folder at its path (measured). A Sandbox mounts
  no folder of its node.
- **The pod's seccomp profile holds in the guest.** jr2's pods state `RuntimeDefault`. Kata's default handler does not
  apply a pod's profile in the guest; jr2's handler does (`disable_guest_seccomp = false`), so the statement is true in
  the guest too, for each container but the Docker daemon's, which is privileged and gets no profile (below).
- **The VM costs memory and CPU on top of the Size.** The node holds the VM's own processes (the VMM, the shim and
  virtiofsd), and the guest's kernel and agent use memory of the VM. The guest's kernel keeps a part of the VM's memory
  for itself, and that part grows with the VM, so a fixed `overhead_memory` serves Sizes up to a bound. jr2's drop-in
  sets 448 MiB. Measured on kind x86-64, a container then reaches its whole limit, and the cgroup's limit, not the
  guest's OOM killer, ends it, at a Size of 2, 8 and 12 GiB; with less, the guest killed a container of 2 GiB at 2000
  MiB (160 MiB) and one of 8 GiB at 8080 MiB (288 MiB), and at Kata's default of 32 MiB one of 1 GiB at about 880 MiB. A
  larger Size is not measured. The guest's memory is memory of the VMM on the node, in the pod's cgroup there, whose
  limit is the Size plus `overhead.podFixed`. So the RuntimeClass's `overhead.podFixed` states both: the guest's added
  memory (`overhead_memory`) and the VM's own processes. In a heavy Turn at the kit Size (3 GB written and read on
  `/work`, a clone, 1.6 GiB held in memory) the guest touched all of its memory, and the pod's cgroup held 489 MiB above
  the Size, apart from the page cache of its disks on the node, which the handler of that measurement still used; jr2's
  RuntimeClass states that and 20 %, rounded up: 640 MiB, and 250m of CPU. A smaller value lets the node kill the VMM,
  and with it the whole Sandbox, when the guest uses its memory. The value is measured on x86-64 with QEMU. Cloud
  Hypervisor held at most 472 MiB above the Size, at 2, 8 and 12 GiB, which with 20 % is 567 MiB, so the value of QEMU
  is the larger one. Its CPU part is not measured for Cloud Hypervisor. It is measured with no Docker work in the
  Sandbox and with a Harness in the guest, which a Sandbox does not have. It is not measured with Docker work, which
  grows virtiofsd (257 MiB in an earlier measure), or on arm64. The scheduler and a ResourceQuota count it with no code
  of jr2's, and `jr2 up` adds it in its capacity lines.
- **Kata with QEMU does not isolate vsock.** A process in a guest on the kernel's `vhost-vsock` can connect to each
  `AF_VSOCK` listener of its node with no privilege, and no rule of the Fence sees vsock. Kata's shim opens
  `/dev/vhost-vsock` before it enters the pod's network namespace, so the device belongs to the node's vsock namespace,
  and a guest connects to a listener of the node also on Linux 7.0 with `net.vsock.child_ns_mode = local` (measured with
  Kata 4.3.1 on Linux 7.0.0, 2026-12-25; the same on one kind node with Linux 6.6). With Cloud Hypervisor, the vsock of
  a guest is a Unix socket for each VM, and a guest reaches no such listener (ADR-0089, the table). So on jr2's Kata,
  the Levels of "no reach to the node" (ADR-0089) mean this:
  - **`isolated`**: the vsock Trial (below) passed. A node with Cloud Hypervisor meets it. A node with QEMU does not,
    because Kata with QEMU uses the node's `vhost-vsock` for its own guest agent. Each such node needs the Level
    `no-listeners` or `open`.
  - **`no-listeners`**: the vsock Trial passed, or the node read succeeded and found no vsock listener in the node's
    network namespace. A read that failed or is missing does not meet it. The read does not see a listener in the
    network namespace of another pod or container, or one that starts after the read. A node that is a container on
    another machine's kernel, such as a kind node, does not meet it by the read: the read sees the node's own namespaces
    and not the listeners of the kernel's host. The read knows such a node by its PID namespace, which is not the first
    one of its kernel, and it names no product. So the pod of the read is in the node's PID namespace (`hostPID`) and on
    the node's network, with no privilege and no capability.
  - **`open`**: nothing is proven. A Sandbox can connect to each vsock listener of the node's kernel. A host on WSL2
    always has such listeners.

  **The vsock Trial**, which is the Trial of "no reach to the node" for this channel, runs three short pods on each
  node. The listener and the control are non-root pods with no Linux capabilities in `jr2-system`, on the node's
  network. The listener (`/manager vsock-listen`, `seccompProfile: Unconfined`) binds an ephemeral unprivileged port
  (`>= 1024`) on `VMADDR_CID_ANY`, writes a token of that Trial on accept and counts each connection that it accepts,
  with its CID (or ends at once on `EAFNOSUPPORT`, `ENODEV` or `EPROTONOSUPPORT`: the node's kernel has no `AF_VSOCK`
  now). The dialer (`/manager vsock-dial`, `seccompProfile: Unconfined`) runs on the RuntimeClass that the Trial judges,
  verifies that its seccomp mode is `0`, and dials the listener's port. What the dialer is follows from the kernel that
  the kernel's Trial found for that RuntimeClass on the node. On a kernel of its own, a process of a Sandbox can have
  each right in that kernel, as the daemon of Docker access has. So the dialer is a privileged container in a namespace
  that the command made for the Trial (ADR-0089), it runs only after the dry runs showed that `jr2-sandbox-privileged`
  is in force (below), and it dials the host, CID 2. Each privileged pod of a Trial has the node affinity that this
  policy asks for, so jr2 writes the node's Proof of a kernel of its own before the first such pod there, and where no
  such Proof counted before, that write takes away each older Proof of the RuntimeClass, which was of another kernel.
  Where no privileged container can run, the dialer is a non-root pod with no capabilities in `jr2-system`, and that run
  takes the node's Proof of the privilege away. A Proof of the privilege that the node gets later takes such an
  `isolated` away in the same write, so the two are together on a node only when one Trial tried the reach with each
  right. On the node's kernel a Sandbox has no privilege, so the dialer has none, and it dials CID 2 and the kernel's
  own loopback, CID 1. After the dialer ended, the control (`/manager vsock-control`) asks the listener, on a TCP port
  of the node's loopback and with the token, whether its vsock socket still listens and what it accepted. The listener
  ends at the control. The node passes only when all three are true: the guest's dial was refused, or no process in the
  guest can get the family `AF_VSOCK` (below), the listener answered the control after the dial with its socket still
  listening on the port that the guest dialed, and it accepted nothing from a guest. The errno alone is never the proof:
  a host that isolates its guests and a port with no listener both answer a connect with a reset (seen on Linux 6.6 with
  QEMU). A connected socket, or a connection that the listener accepted from a guest's CID, proves that the guest
  reaches the node, and the node fails. Any other result (a dial that got no answer in its bound, `EPERM`, a pod that
  could not start, a listener that did not answer the control) leaves the answer unknown and is never taken as a pass.
  When `socket(AF_VSOCK)` gives `EAFNOSUPPORT` to the dialer, its kernel already tried to load the family for that call.
  That is enough for the dialer with no privilege, because a process with no capability cannot load a module. The
  privileged dialer must also show that its kernel takes no module and that the guest has no virtio-vsock device. It
  asks with `finit_module` and the file descriptor -1, which can load nothing. `ENOSYS` says that the kernel has no such
  call; the dialer then need not hold each capability, because no right changes that answer. `EPERM` says that the
  kernel takes no module only while the dialer holds each capability in the kernel's first user namespace (the full map
  in `/proc/self/uid_map`): in another user namespace the kernel gives `EPERM` and still takes modules (measured).
  `EBADF` says that the kernel went on to read the file, so a process with each right there can add a transport, and the
  answer is unknown. Each other answer leaves it unknown too. The dialer does not ask with a file that is no module: a
  kernel in lockdown can refuse that with `EPERM` and still load a signed module. A guest that has a virtio-vsock
  device, or whose device the dialer could not read, leaves the answer unknown, because a process with each right can
  use the device with no socket. That there is no device is not the proof by that fact alone. Each node's Trial goes on
  its own: its dialer starts when its own listener is ready, so a slow node holds back no other node. The listener
  serves for 12 minutes at most, four times the 3 minutes that a command waits for each short pod, so it outlives the
  largest number of pods that run while it serves: two privileged dialers, the plain dialer and the control. The control
  is on TCP, not vsock, because a connect to a vsock listener from the host's own side needs the module
  `vsock_loopback`, which jr2 does not load. A node whose kernel has no `AF_VSOCK` passes only when a second listener
  still finds none after a pod of the RuntimeClass ran there, because a virtual machine monitor can load `vhost_vsock`
  when its first guest starts. A listener of one command's Trial is a vsock listener of the node for the time that it
  serves, so the node read of another command that runs at the same time can see it, and that command then does not give
  the node the Level `no-listeners`.

- **Docker access is a static option of `workspace()`: `docker?: boolean | { enabled: true, resources? }`.** With no
  value, or `false`, the Sandbox has no Docker daemon. Like the Sandbox Image and the Size, it is a fact of the Machine,
  never of a run, and `jr2 up` reads it on its walk
  ([ADR-0049](0049-a-machine-carries-its-parts-and-composes-by-invoke.md)). The object form holds the daemon's share of
  the Size (below). A customization can change the value, as it can change the Size: Docker access gives Workspace code
  nothing of jr2's (below).
- **Only a Sandbox on a kernel of its own can have Docker access.** Such a Workspace lands only on a node that has the
  Proofs of a kernel of its own and of the privilege there, and the Proof `docker`: the kernel's overlay works on the
  folder of Docker's data, and a privileged container starts (ADR-0089). It needs them also where the cluster's admin
  accepted the Level `node`. When no node has them, `jr2 up` refuses each registered Machine whose `workspace()` asks
  for Docker access, and names the Machine, the Workspace and the Requirement. Where the admin accepted `node`, the
  operator refuses such a Workspace object too, with the same reason, as a second guard, as the admission policy below
  is a third. Elsewhere such an object waits for a node with those Proofs
  ([ADR-0064](0064-a-workspace-waits-for-capacity.md)). jr2 never gives such a Workspace less in silence: a Docker
  daemon needs a privileged container (below), which on the node's kernel is root on the node, and a Workspace that got
  no Docker would fail later for a reason that it cannot see.
- **The daemon is a container of the Sandbox pod, `dockerd`, from a Kit image of jr2's, `jr2-dockerd`.** The image holds
  Docker at a version that jr2 pins. The container is privileged in the guest, and the daemon runs as root there. The
  privilege is privilege in the guest: the node is held by the guest's kernel boundary (above). A privileged container
  gets no seccomp profile, so the daemon's container runs with the seccomp mode 0 also where guest seccomp is on
  (measured: `Seccomp: 0` in it, `Seccomp: 2` in another container of the same pod). The daemon's container holds no
  credential, and the pod mounts no ServiceAccount token. It mounts:
  - `/work` at `/work`, so a bind mount of a path in `/work` names the same files on both sides;
  - its own emptyDir for Docker's data, which is a block device of the guest (above). Docker's default storage (the
    kernel's overlay, through containerd's snapshotter) works on it, with no setting. On virtio-fs it does not.
- **The daemon listens on Docker's own socket, `/var/run/docker.sock`.** The socket is in a folder that the daemon's
  container and the container of the Sandbox Image both mount, and it belongs to the pod's work group (`fsGroup`,
  ADR-0005), so each tool finds the daemon where it looks for it, with no setting. No `DOCKER_HOST` is set, and the
  daemon has no TCP listener.
- **Docker access gives Workspace code root in the Sandbox's kernel, and nothing of jr2's.** Root in a container that
  the daemon starts is root in the guest. A container that Workspace code starts with `--privileged` has each capability
  in the guest, and it reaches the files and the processes of each container of the pod. What is there to reach is the
  Sandbox's own: `/work`, the guest agent, and the Stand-in of each secret that the Workspace grants, which Workspace
  code can read without Docker. No Harness, no Effector, no key and no other Stand-in is in the pod (ADR-0076). The
  token of an open Turn of a guest harness, which `proxy` takes only for the Turn's models, is in reach of Workspace
  code without Docker too (ADR-0086). Workspace code can stop or replace the guest agent, which ends its own Sandbox's
  work and gains nothing outside it ([ADR-0058](0058-a-harness-answers-the-orchestrator-alone.md)). Measured on a Kata
  guest: a `--privileged` container wrote the guest's `core_pattern`, its handler ran as root of the guest, and the
  node's `core_pattern` did not change. **One thing of a person's is in reach: the User Container.** With Docker access,
  Workspace code can reach its files and processes, so the credentials of a person's session there, a forwarded ssh
  agent among them, which jr2 never sees (ADR-0005). `jr2 up` prints a warning for each Workspace that has Docker access
  and a User Container, and it does not refuse. A file that root in a container writes under a Repo Slot's folder on
  `/work` is root's, with the work group, and the folder's default ACL makes it group-writable; elsewhere it has the
  mode that the container gives it.
- **The daemon's containers use memory of the daemon's container, and the daemon has no share of the Size unless the
  author states one.** Each container that Docker starts runs in the cgroup of the daemon's container (measured). With
  no share, that container has no limit of its own and can use the pod's whole Size, as a User Container with no split
  (ADR-0060). An author can state a share, `docker: { enabled: true, resources }`, and the container of the Sandbox
  Image then gets the rest; `jr2 up` and the operator refuse a share that leaves that container below its floor, as they
  refuse such a split of the User Container. A customization that names `docker` replaces the whole value, the share
  included. No record tells an author to state one: an Agent's processes are what a memory kill must not take in
  silence, and a kernel kill of an Agent's process for the guest's memory reaches the Agent with its cause (ADR-0061).
  Measured with no share at a Size of 3 GiB: a container that Docker started reached the daemon container's limit and
  the kernel killed it there, alone; the Agent's `docker run` exited 137, `docker inspect` gave `OOMKilled=true`, and no
  notice followed, because it was not an Agent's process. When the same container grew while an Agent's process held 1.4
  GiB, the guest ran out of memory, the kernel killed the Agent's process, which has the highest mark, and the Agent's
  next step boundary got the notice that the Sandbox ran out of memory. Measured with a share of 512 MiB at a Size of 2
  GiB (seven runs, each with the same result, with a daemon that did not run as root): the kubelet and Kata accepted the
  limit of the daemon's container (`memory.max` of its cgroup in the guest was 512 MiB); a container that Docker started
  and that asked for 900 MiB was killed at the daemon's limit, alone; the daemon answered after it, and no container of
  the pod restarted. `docker run --memory` and the other resource flags hold, because the daemon is root in the guest.
- **An image pull goes through the Fence, and a registry is a Tunneled host.** jr2 adds no entry to the Egress list for
  Docker: the author lists each name of each registry that the Workspace pulls from, for Docker Hub
  `registry-1.docker.io`, `auth.docker.io` and its blob host `production.cloudfront.docker.com` (a pull with no entry
  for that name failed at the blob host). A registry that is an Intercepted host cannot serve a pull, also of a public
  image: the Custodian removes each credential header that is not the product of a swap
  ([ADR-0059](0059-a-harness-holds-stand-ins-and-the-custodian-holds-the-keys.md)), so the registry's own bearer token,
  which an anonymous pull also sends, never arrives, and the registry answers 401 (measured on `ghcr.io`). A Held secret
  bound to a registry is not part of this decision. A container that Docker starts sends its lookups to the Sandbox's
  DNS server, and each packet of it leaves through the pod's one interface, where the policy of the Fence judges it
  (ADR-0084); no run has measured a pull behind this Fence yet. Such a container does not trust the Sandbox's CA:
  Workspace code that needs an Intercepted host from it mounts the bundle, which is a file in `/work`, into the
  container. The daemon itself does: its container mounts jr2's bundle as its system store (ADR-0059), so it verifies a
  registry whose certificate chains to the `caBundle`.
- **`docker run -p` publishes a port on each address of the pod**, unless the author writes `127.0.0.1:` before the
  port. The Fence admits no connection to a Sandbox (ADR-0084), so nothing outside the pod reaches such a port.
  `--network=host` is the pod's network namespace.
- **The pod is Ready only when the daemon answers.** The daemon's container has an exec probe that asks the daemon, so
  the first Turn finds Docker. A daemon as root answered 5 to 10 s after its container started (eleven Sandboxes), and 5
  to 6 s in five of six runs on pods that agent-sandbox made, 27 s in the sixth: the first run on a cluster that had not
  run them before, while the host was loaded (2026-11-30). The operator reports the daemon's container's restarts and
  last end from the pod's status ([ADR-0063](0063-the-orchestrator-watches-the-cluster.md)), and the provision fails on
  a daemon that ended before the pod was Ready, with its last terminated reason and its termination message, which falls
  back to its last log lines, before any Turn.
- **The Sandbox Image brings the `docker` CLI; jr2 vendors none.** With Docker access, the preflight of the Sandbox
  Image ([ADR-0037](0037-a-sandbox-image-is-built-or-brought-jr2-adds-only-the-guest-agent.md)) also proves that
  `docker` is on the PATH, and fails the pod with the fix when it is not.
- **An Instance's namespace enforces Pod Security `restricted`, but for the Docker daemon.** `jr2 up` sets the level
  `restricted` on the namespace of each Instance: each pod of jr2's there meets it. Pod Security permits a privileged
  container only at the level `privileged`, and it cannot judge one container. So for an Instance with Docker access,
  `jr2 up` sets the level that admits the daemon, and jr2's ValidatingAdmissionPolicy `jr2-sandbox-privileged`, with its
  binding, `failurePolicy: Fail` and the action `Deny`, holds the rest in that namespace: it refuses each pod that does
  not meet `restricted`, but for one container, the daemon's container of a Sandbox's pod for which both of these are
  true. The pod names a RuntimeClass, so Docker access needs a RuntimeClass with a name. And the pod has a required node
  affinity, each term of which asks for the Proof of a kernel of its own on that RuntimeClass (the key of the Proof for
  the name that the pod has, the operator `In` and the one value `own`): a policy cannot read a node, so the affinity
  holds the pod to the nodes with the Proof. The kubelet refuses such a pod on a node without the label, also when the
  pod has a `nodeName` (measured on kind, 2026-12-26; a `@kind` scenario holds it). The operator composes that affinity.
  The policy is one fixed text with no parameter, and it names no RuntimeClass. The Proof is the authority, not a list
  of names: only a Trial of a command gives it, for a RuntimeClass that the cluster's record names, a kubelet cannot
  write it, and it goes when its RuntimeClass leaves the record (ADR-0089). A denial names the Proof and
  `jr2 cluster prove`. The operator never composes such a pod on the node's kernel; the policy holds if a defect of jr2
  ever does. The policy judges a pod's create, each update of the pod, and each update of `pods/ephemeralcontainers`,
  the one way to add a container to a pod after its create; an ephemeral container is never the exempt daemon. An update
  of a pod changes no field that a check of `restricted` reads (it changes only its images, some tolerations and
  timeouts, its labels, and its annotations other than AppArmor's, which are immutable); the policy judges it so that
  the rule holds if a later Kubernetes makes such a field mutable. The exemption covers only what the VM holds: a
  `hostPort`, the host of a probe or of a lifecycle hook, `seLinuxOptions` and `windowsOptions.hostProcess` act on the
  node, outside the VM, so the policy judges them for each container, the daemon's too. `jr2 up` applies the policy at
  each converge of such an Instance, right after the Instance's namespace and before the first pod of the Instance, so a
  newer Kit applies its version. A converge whose apply the cluster refuses stops there. With `operator.manage: false`,
  `jr2 up` applies neither the policy nor its binding: `jr2 cluster init` applies both. `jr2 up` then reads them before
  its first write, as it reads `jr2-operator-boundary` (ADR-0001), and refuses a converge with Docker access while one
  is absent or is not the one that this Kit applies. The first converge that applies it lists the policy and its binding
  under the first-contact confirmation, as cluster-wide objects, with what they refuse. Before it applies the Instance's
  pods, `jr2 up` asks three questions for each RuntimeClass that the record names, with server-side dry runs in the
  Instance's namespace, which make nothing. The pod of a Sandbox with the daemon, with the RuntimeClass and the
  affinity, must be admitted; when the cluster admits it on no RuntimeClass, `jr2 up` refuses with the cluster's reason.
  The same pod with no affinity must be denied, and so must the same pod with no RuntimeClass, and each denial must name
  `jr2-sandbox-privileged`. The answers are of one namespace, so they gate the converge and give no Proof. The Trial of
  the privilege asks the same three questions in a namespace that the command made for it (ADR-0089), and there each
  other answer is a failure with its cause. A new policy can take some seconds to be in force, also one that takes the
  place of an older Kit's. So a dry run that the policy must deny and that is admitted is tried again for 30 s, and so
  is one that must be admitted and that the policy denies. Then such a dry run that is admitted, or that something else
  refuses, stops the converge. The namespace stays `restricted` until the policy is applied and the checks before the
  proof pass. Then `jr2 up` sets `privileged` just before the dry runs, and sets `restricted` again when they fail or
  throw. So no converge leaves the namespace at `privileged` without the policy in force. A pod made while the policy
  was absent was not judged. A person who can create pods in the Instance's namespace is one whom jr2 trusts (ADR-0084).
- **The Briefing does not tell an Agent its Docker access**
  ([ADR-0062](0062-jr2-briefs-the-agent-on-its-seat-never-on-its-task.md)): an Agent finds Docker's socket, and
  `docker info` tells it the rest.
- **`jr2 cluster remove` removes jr2's Kata** (ADR-0019), with the other parts of the cluster, or alone from the nodes
  of `-l`. It refuses while a pod uses the RuntimeClass `kata-jr2` on one of the nodes. It stops an install that did not
  end, so that no install runs after the cleanup. The removal applies kata-deploy's cleanup, waits for it, and deletes
  the objects of the manifest: the files in `/opt/kata`, kata-deploy's entry in containerd's configuration and its
  drop-in, the module files, the node labels and the node annotation, the RuntimeClass and the RBAC go, and with them
  the name `kata-jr2` in the cluster's record and its Proofs, and containerd restarts once more on each such node. The
  cleanup of kata-deploy 4.3.1 leaves these things on each such node: an empty `imports = []` line in containerd's
  `config.toml` (an empty list imports nothing), the empty folder `/opt/kata`, the modules `vhost`, `vhost_net` and
  `vhost_vsock`, which stay loaded until the node restarts, the empty `/etc/crio` and `/run/lock` that the install made
  where they were absent, and the empty lock file `/run/lock/kata-deploy.lock` that the install wrote. The folder
  `/run/kata` that Kata's runtime made also stays: with QEMU it is empty, and with Cloud Hypervisor it keeps at most one
  folder of about 12 KiB for each pod that ran, until the node restarts. So does `/run/kata-containers`, with the
  folders that Kata's runtime keeps for the block-plain emptyDirs (below). On kind, `/run` is a tmpfs, so the parts in
  `/run` go when the node restarts. A Kata of another owner stays as it is. A step of the removal that fails is a
  warning that names the step, the cause and what stays. When the cleanup does not end Complete, the objects of the
  install stay, so that the cluster still reads as jr2's Kata and a later removal runs the cleanup again. `jr2 down`
  removes no runtime from a node.

## Considered options

- **kata-deploy in its DaemonSet mode.** Rejected: it keeps a privileged pod on each node, and it reverts Kata on a node
  each time that pod stops. The job mode runs its privileged Jobs once at install and once at removal.
- **`jr2 up` installs Kata itself, after it asks.** Rejected: the install writes files on each node and restarts its
  containerd. `jr2 up` changes no node (ADR-0019), so that a person with rights in one namespace can run it (with
  `operator.manage: false`), and so that it runs on a managed cluster, which refuses the install.
- **The node read and the Trials get a namespace of their own**, where the user of `jr2 up` with
  `operator.manage: false` makes their pods. Rejected: a user who may make the node read's pod there, on the node's
  network with a hostPath of `/dev`, may make any such pod there, so a user who is not the cluster's admin gets a pod at
  the node's level, unless one more admission policy guards that namespace. The node record gives `jr2 up` the facts
  with no pod, and the Proofs give it the Trials.
- **A Kata of jr2's beside a Kata of another owner.** Rejected: kata-deploy can install a second Kata on a node, but it
  then adds a drop-in to the node's containerd and restarts it, for an owner who did not ask.
- **QEMU on each architecture.** Rejected: each node whose kernel has `AF_VSOCK` then needs a lower Level (above).
- **The default handler of a Kata of another owner, with `/work` in guest memory.** Rejected: `/work` is then bound by
  memory, and disk becomes part of the Size, against ADR-0060.
- **A read of the vsock listeners in each network namespace of the node.** Rejected: the short pod must then enter the
  network namespace of each process of the node, which needs the node's process namespace and `CAP_SYS_ADMIN`, so the
  read would become a privileged pod at each converge. This record says what the read cannot see (above).
- **An admission policy that names jr2's RuntimeClass alone.** Rejected: a runtime of the admin's that passes each Trial
  could then never have Docker access.
- **An admission policy that reads the RuntimeClasses from the cluster's record, as its parameter** (`paramKind`
  ConfigMap, `parameterNotFoundAction: Deny`). Rejected: the list adds nothing that the Proof does not give, because the
  pod must be held to a node with the Proof in each case. And it failed on Kubernetes 1.36.1 (measured on kind,
  2026-12-26). After the last binding of a policy with a ConfigMap parameter is deleted, as `jr2 cluster remove` does, a
  later binding reads the old content until the API server restarts. A record that a person deleted denies each pod of
  each Instance, and that denial is a text of the API server's that cannot name the record.
- **Rootless Docker access**, with the daemon in a user namespace of its own, as what an author gets who asks for
  Docker. Rejected: it kept Workspace code from the Harness's credentials in the same pod, and no credential is in the
  pod. It cost a rule for the uid of each other container of the pod, a TCP listener in place of Docker's socket, and
  resource flags that did nothing.
- **A TCP listener on the pod's loopback for the daemon.** Rejected: a tool that only knows `/var/run/docker.sock` does
  not find the daemon.
- **Docker in a VM of its own, beside the Sandbox.** Rejected: a bind mount and a published port then name another
  machine's files and addresses, not the Sandbox's.
- **A filter in front of the daemon's API.** Rejected: it is a list of what to refuse, not a boundary, and the next
  field of the API that it does not know goes through.
- **Docker's data on virtio-fs, with `fuse-overlayfs`.** Rejected: the kernel's overlay fails on virtio-fs, and the
  fallbacks broke multi-stage builds.
- **A pod user namespace in place of a privileged daemon container.** Rejected: Kata refuses a pod user namespace.
- **A share of the Size for the daemon that jr2 chooses, such as half.** Rejected: each Workspace with Docker would then
  have less memory for its Agents' programs than the author stated, and a kernel kill of an Agent's process for the
  guest's memory already reaches the Agent with its cause (ADR-0061). An author who wants a limit states the share.
- **An Intercepted registry, with the Custodian keeping the credential header of a host that no secret is bound to.**
  Rejected: it changes ADR-0059's rule for each Intercepted host, and the header then reaches each such host from each
  process of the Sandbox.

## Consequences

- **With QEMU, the vsock hole is open on jr2's Kata, and jr2 refuses it until the cluster's admin accepts a lower
  Level.** `jr2 cluster init` installs Kata, and then its own vsock Trial fails on each node with QEMU whose kernel has
  `AF_VSOCK`. On a node with no vsock listener, a Sandbox reaches nothing by this channel. Guest seccomp narrows the
  hole for a Workspace with no Docker access, blocking `socket(AF_VSOCK)` with `EPERM`, though on x86-64 a 32-bit
  `socketcall` goes around the filter (on arm64 there is no `socketcall` syscall). The filter does not hold for a
  Workspace with Docker access, because Workspace code can ask the daemon for a container with no filter: measured,
  `socket(AF_VSOCK)` gives `EPERM` from an Agent's shell and in a container with Docker's default profile, and gives a
  socket in a container with `--security-opt seccomp=unconfined` or `--privileged`.
- **Docker access gives Workspace code the whole guest kernel.** The node stays held by the guest's kernel boundary, and
  the Fence holds the network only as far as the CNI drops a forged source address (ADR-0084).
- **A Workspace with Docker access costs one more block device and one more container.** Docker's data is one more
  block-plain emptyDir (below), and the pod's Ready waits for the daemon, which answers 5 to 10 s after its container
  starts.
- **kata-deploy restarts containerd on each node where `jr2 cluster init` installs or removes Kata.** The confirmation
  says it.
- **A node that joins later has no Kata until the next `jr2 cluster init`.** The RuntimeClass keeps Sandboxes off it, so
  they wait in Placing ([ADR-0064](0064-a-workspace-waits-for-capacity.md)). With `operator.manage: false` it is also
  not read until then, so `jr2 up` names it as not read. A new run of the node's provisioning that writes containerd's
  configuration again drops kata-deploy's `imports` line, and the node keeps kata-deploy's label; a Kata pod there then
  fails, and so does the next Trial there, which leaves the node out and names the fix: `jr2 cluster init` installs
  there again.
- **Each block-plain emptyDir costs ext4 metadata on the node's disk** in proportion to the size of that disk: 834 MiB,
  0.081 % of the node's disk, for one almost empty volume in a measured run on kind. The guest writes it in the first 3
  to 12 minutes after the pod starts (measured twice), so each such volume also adds that much writing to the node's
  disk. Kata has no option to bound it. A Sandbox with one such volume costs about 0.8 GiB on a disk of 1 TB, one with
  two (a fallback seat, or Docker access) about 1.6 GiB, and one with three about 2.5 GiB.
- **Kata's runtime keeps a folder on the node for each block-plain emptyDir of each pod, until the node restarts.** For
  each such volume of each pod on jr2's RuntimeClass, Kata 4.3.1's runtime writes a folder with the volume's mount
  information in `/run/kata-containers/shared/direct-volumes` on the node, and it does not remove the folder when the
  pod ends. That is one to three folders for each Sandbox and those of the Trial pods on each node of jr2's Kata at each
  converge. Each folder costs about 4 KiB of the node's `/run`, which is a tmpfs, so memory. They go when the node
  restarts. Kata's source removes the folder when it deletes its sandbox, and the cause that the folder stays is not
  known; the source of Kata 4.4.0 is the same there. jr2 does not delete files that Kata owns.
- **Small writes on `/work` are slower in the guest under load.** In the `@kind` tier's Worktree load (four and eight
  coders for 90 s), a `git commit` took 380 to 405 ms at the median on Kata, against 75 to 88 ms as regular containers,
  and the coders made about half as many commits. One pod alone showed no such cost: on one kind node, a storm of 5,000
  small files (create, stat, read and unlink) on `/work` took 0.13 s on jr2's Kata and 0.14 s as a regular container
  (2026-12-05). A checkout on virtio-fs would be slower still (above).
- **`kubectl exec` and `kubectl logs` work; a kubelet port-forward does not reach the guest.** `jr2 workspace forward`
  is a relay through `kubectl exec` ([ADR-0009](0009-cli-and-instance-interface.md)).
- **jr2's Kata needs nodes with KVM**: metal nodes, or nodes with nested virtualization. A kind node sees the host's
  `/dev/kvm`, so a Linux host with KVM serves.
- **The memory guard is the guest agent's, in the guest** (ADR-0061). On jr2's Kata a kernel kill there ends one
  process, not the container, so no last end of a container tells it: the guard reports it from the kernel's count.
- **A guest can start late on a busy node.** Kata's runtime dials the agent of a new guest for `reconnect_timeout_ms`,
  and at least 10 s, and fails the pod's start when the agent has not answered by then. The kubelet then makes the pod
  again, and the next try starts it. Measured on kind x86-64 with ten pods of three disk volumes started at a time, two
  guests that keep a vCPU busy and a busy node: at 10 s, 8 of 729 starts failed at the dial, all in one round of ten,
  and each pod started at the kubelet's next try, 20 to 25 s after its create; at 30 s, none of 543 failed there, and 9
  guests answered the dial after more than 10 s, the slowest after 14 s. So jr2's drop-in sets 30 s, and the pods of the
  Trials count the runtime's reason from its second failure (above). A guest that never starts still fails: the
  kubelet's second try fails too, about 45 s after the first. A second kind of failure stays: in 2 of about 3,700 starts
  on Kata, Kata 4.3.1's runtime stopped in its setup of the pod's network, before the guest started, with no bound of
  its own. The kubelet ended the call after 4 minutes and made the pod again, and a later try started it. A Sandbox's
  provision has its own bound of 2 minutes. The operator's replacement of a Sandbox whose pod did not start in 60 s
  (ADR-0021) does not help this second kind: the kubelet does not end a call to the runtime because the pod is deleted,
  so the old pod stays until the 4 minutes end, and the run fails at the provision's bound before a new pod is made. For
  a guest that never starts, the kubelet's second try ends about 75 s after the schedule, so the new pod has about 45 s.
  For a run that fails there, the operator reports the pod's `PodReadyToStartContainers` condition (ADR-0063), and a
  provision whose pod the kubelet has no sandbox for says so, names the causes that the condition covers (a wait on a
  volume of the pod, a runtime that failed to make the sandbox, or, on a kubelet before 1.36, an image that is still
  pulled), names the pod whose events tell which, and does not blame the image. The cause of that stop in Kata's runtime
  is not known. A third kind, a race in Kata's runtime that fails at once with `prepare vm: File exists`, came in 2 of
  those starts; the kubelet's next try started each.
- **A Sandbox starts slower.** For a minimal pod with a cached image, the VM adds about 1 to 2 s on kind: Ready in about
  1.7 to 2.7 s, against 0.6 to 0.7 s for a regular container. Each exec probe through the guest's agent costs about 58
  ms of CPU, and an idle Sandbox about 2 % of one CPU. The start of a Sandbox also waits for its Custodian
  ([ADR-0001](0001-agent-sandbox-runs-a-sandboxs-pod-the-operator-composes-it-and-the-orchestrator-only-asks.md)); no
  run has measured the start of the pair.
