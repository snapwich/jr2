# A Sandbox runs on a kernel of its own, and only such a Sandbox gets Docker

A Sandbox of regular containers shares the node's kernel. The Fence
([ADR-0084](0084-a-sandboxs-only-network-leads-to-the-custodian.md)) holds when Workspace code is root in the pod, but
the shared kernel does not: a process in a container that escapes through a bug of the node's kernel holds the node,
each pod on it and the node's credentials. Workspace code is code that jr2 does not trust, and an Agent runs it all day.
And a Workspace that needs Docker needs a daemon that is root in its kernel: on the node's kernel, that is root on the
node.

The requirement is a kernel boundary between each Sandbox and its node, on the clusters where jr2 runs, kind among them,
with Docker inside the Sandbox when a Workspace asks for it, and with a Sandbox that still runs, with a warning, on a
cluster that cannot give that boundary.

## Decision

- **A Sandbox runs on a kernel of its own where its cluster gives one.** In the VM case, each Sandbox pod is one Kata
  Containers VM (Kata 4.3.1, the Rust runtime with QEMU), with a guest kernel of its own. Its containers, the container
  of the Sandbox Image with the guest agent, the User Container and the Docker daemon, run in the guest
  ([ADR-0005](0005-sandbox-pod-composition.md)). The Harness, the Effector and each secret are outside it, in the
  Sandbox's Custodian ([ADR-0076](0076-an-agents-control-credential-lives-only-where-no-workspace-code-runs.md)). A
  Command pod runs Workspace code too, so it runs as a Sandbox does, in each case.
- **The Isolation case is a fact of the Instance, and it has two values.** An Instance has the first one that its
  Sandbox nodes can give:
  1. **The VM case**: at least one Sandbox node has Kata with jr2's handler (below). Each Sandbox has a kernel of its
     own, in a virtual machine.
  2. **The node's-kernel case**: no Sandbox node gives the VM case. Each Sandbox is a pod of regular containers that
     share the node's kernel.

  The case follows what the cluster has, not what its hardware could give: `jr2 up` installs no runtime and changes no
  node ([ADR-0019](0019-one-converging-command-against-the-current-context.md)). It is not a fact of one Sandbox or of
  one Node class (ADR-0052), and no Sandbox chooses it. No setting of the admin refuses a case.

- **`jr2 up` finds the case at each converge and prints it.** It finds the case once at each converge of an Instance
  whose Machines have a Workspace, and prints it each time. In the node's-kernel case the line is a warning: it says
  that a Sandbox there has no kernel boundary, and that `jr2 cluster init` gives the VM case on a node with KVM. A
  converge that does not find the case, because no Machine has a Workspace or because no Sandbox node is there now,
  keeps the case that the last converge wrote, and when a Machine has a Workspace it says so in one line. A held run
  ([ADR-0069](0069-the-orchestrator-is-a-kit-image-and-an-instance-publishes-its-assembly.md)) can make a Sandbox after
  a converge whose Machines have none, and a Sandbox that waits for a node can land on a node that no converge read; so
  neither gets a lower case in silence. A read of a node's runtime that fails stops the converge, with the node and the
  cause: a fact that jr2 cannot read is never taken for "no Kata". A Sandbox keeps the kernel that it started on: when
  the case turns to a higher one, a live Sandbox keeps running where it is until it ends, and the line names each live
  Sandbox whose pod is not on the RuntimeClass of the Instance's case.
- **In the VM case, the Sandbox nodes are the nodes where jr2's Kata runs.** In a cluster with nodes that have it and
  nodes that do not, the Instance is in the VM case, and its Sandboxes land only on the nodes that have it. `jr2 up`
  names each node that it leaves out, and why. A Node class with no such node has no Sandbox node, and its Sandboxes
  wait. A node of jr2's Kata that is cordoned or tainted is not a Sandbox node: when it is the only one, the case is a
  lower one, and the warning of that case names the node with the cordon or the taint. jr2's RuntimeClass carries the
  `nodeSelector` that kata-deploy sets on each node where it installs (`katacontainers.io/kata-runtime`), so the
  scheduler keeps a Sandbox off a node with no Kata. A person labels no node
  ([ADR-0052](0052-a-sandbox-lands-where-an-ordinary-pod-lands-and-its-custodian-is-an-ordinary-pod.md)); jr2 labels the
  nodes that passed its trials (below).
- **A Sandbox is placed only on a node with jr2's label of its Instance's `sandbox.vsock`.** The label is
  `sandbox-vsock.jr2.dev/<value>` with the value `true`, one for each value of `sandbox.vsock` (`isolated`,
  `no-listeners`, `warn`). The key is the config key that it answers, in jr2's domain: a label of a fact that a trial
  proved, not an opt-in of a person. `jr2 up` (unless `operator.manage: false`) and `jr2 cluster init` put each label on
  each node of jr2's Kata that passed the trial of the runtime and what that value asks (below): `warn` asks nothing
  more, `no-listeners` the vsock-isolation trial or a read with no listener on a node that is not of kind, and
  `isolated` the vsock-isolation trial. A kind node that passed the trial of the runtime gets the label of each value,
  because jr2 does not hold `sandbox.vsock` on kind (below). They take each label off a node that no longer meets it,
  before a refusal: a node that fails a trial, and a Sandbox node with no Kata now. The Sandbox pod, Command pods and
  the Fence's check pod select the label of the Instance's value in the VM case, also when the Orchestrator keeps the
  case of an earlier converge. So a node that no trial of jr2's tried gets no Sandbox: a node that joins with a Kata of
  another owner that labels it, or a node whose proof a change of its kernel made void. With `operator.manage: false`,
  `jr2 up` writes no label: it leaves out and names each node of jr2's Kata with no label of the Instance's value, and
  refuses when none has it, with `jr2 cluster init` as the fix. A label that jr2 cannot write (no `patch` on nodes) is a
  refusal. `jr2 cluster remove` takes the labels off with jr2's Kata.
- **jr2's handler is a custom runtime of kata-deploy, named `kata-jr2`.** Its base is the `qemu-runtime-rs`
  configuration, and its drop-in sets `emptydir_mode = "block-plain"`, `disable_guest_seccomp = false`, a measured
  `overhead_memory` and a measured `reconnect_timeout_ms` (below), and the kernel parameter
  `systemd.mask=chrony.service`. The guest image of Kata starts chrony with public NTP pools. In a Sandbox each DNS
  query of chrony gets the resolver's refusal, and jr2 would count it as a refusal of the Sandbox
  ([ADR-0087](0087-jr2-tells-what-it-does.md)): 10 at the start of a Sandbox whose Agent asked for no name, and more
  with time. With the parameter, chrony does not start, and the guest's clock is kvm-clock, which follows the clock of
  the node. Its RuntimeClass `kata-jr2` has a measured `overhead.podFixed` and the scheduling `nodeSelector` above. Only
  Sandboxes, Command pods, the pod of the Fence's check and the trial pod of `jr2 up` and of `jr2 cluster init` run on
  this RuntimeClass. A Custodian, the Instance Custodian and the kit's own pods run no Workspace code
  ([ADR-0031](0031-menu-only-agents-run-on-the-instance-harness.md)), and they are regular containers.
- **Kata with jr2's handler is the one VM runtime that jr2 has measured, and the one that `jr2 up` selects.** The VM
  runtime of a managed cluster (EKS and AKS each have one) is not tested: jr2's trial needs a block device for each
  emptyDir and seccomp in the guest (below), and no run has shown that such a runtime gives them.
- **`jr2 up` judges the runtime by a trial pod, at each converge.** Before it applies the Instance's pods, it runs a
  short pod with no privilege on the case's RuntimeClass, on each Sandbox node that serves it. The pod is a pod of the
  Instance's namespace, and it meets Pod Security `restricted`, so the user of `jr2 up` needs no right in `jr2-system`
  for it; `jr2 cluster init`, which has no Instance, runs its trial pods in `jr2-system`. The API refuses each pod of a
  new namespace until the cluster makes its ServiceAccount `default`, so a command applies its short pods again while
  the API gives that refusal, for at most 60 s; it reads no ServiceAccount. Before it applies them, a command deletes
  each short pod of the same kind in that namespace that is older than 6 minutes, two times the 3 minutes that a command
  waits for its own pod (for the listener of the vsock-isolation trial, two times its deadline): an interrupted command
  left it. `jr2 down` removes the Instance's namespace with the rest. In the VM case the pod must start, run on a kernel
  other than the node's (a node that reports no kernel version fails it), have the seccomp mode 2, and see its emptyDir
  as a block device of the guest. A wrong section of a handler's configuration fails open, with no error, so the trial
  checks what the guest does, not the file. A node that fails the trial is a refusal, with the node and the fact. When
  the pod cannot start, the cause is the runtime's event for it, from the runtime's second failure: the kubelet makes
  the pod again after one, and one can be a guest that started late (below). The pod of the Fence's check counts the
  same way, and only the events of its own pod, by the pod's uid. The check of the Fence runs on the case's RuntimeClass
  too, so it proves the runtime and the Fence together (ADR-0084).
- **`jr2 cluster init` installs Kata, after it asks. `jr2 up` does not.** A person runs `jr2 cluster init` against a
  cluster whose nodes they may change (ADR-0019). On each node with KVM that has no Kata with jr2's handler, it applies
  the kata-deploy 4.3.1 chart, which jr2 renders at its build into a manifest that the CLI ships, with kubectl alone.
  The render pins each image of the chart to its digest. It keeps the digest that the shipped manifest pins for an image
  whose repository and tag did not change, and reads each digest from its registry again only when the person who
  renders asks for it (the chart names `kubectl:latest`). It uses kata-deploy's job mode, with the node list set to the
  nodes that have KVM, and only the `qemu-runtime-rs` shim and jr2's custom runtime. Each object of the manifest has the
  annotation `jr2.dev/kata`, which names its version, so that jr2 knows that it installed them, and jr2 changes only a
  Kata that has it, after it asks. On the RuntimeClass, the annotation names a version only after an install of that
  version ended: an install that changes the version applies the RuntimeClass with the value `installing <token>`, a
  token of that install, and puts the version on it after its dispatcher Job ended Complete, on the condition that the
  RuntimeClass still has that value and the resourceVersion that it read. The dispatcher Job lists its nodes and its
  token in its annotations `jr2.dev/kata-nodes` and `jr2.dev/kata-install`, and it stays after it ends, as the record
  that the install ended Complete on its nodes: jr2 removes the chart's `ttlSecondsAfterFinished` from it. The
  dispatcher Job is also the claim of an install between two commands that run at once. Before it applies, the command
  lists each part under its confirmation: in the namespace `kube-system`, the dispatcher Job and its objects, and the
  node Jobs; `/opt/kata`, the `imports` line and the drop-in in containerd's configuration, the files in
  `/etc/modules-load.d` and the kernel modules `vhost`, `vhost_net` and `vhost_vsock` that the install loads, an empty
  `/etc/crio` and an empty `/run/lock` on a node that has none, the empty lock file `/run/lock/kata-deploy.lock`, the
  folders `/run/kata` and `/run/kata-containers` that Kata's runtime makes at the first pod on jr2's RuntimeClass, the
  node labels, the node annotation `kata-deploy-job-dispatcher/finished-at`, the RuntimeClass, the cluster RBAC, and a
  Role and a RoleBinding in the namespace `default` (the dispatcher writes node Events there), and that kata-deploy
  restarts containerd on each node where it installs. It reads whether a node's `/dev/kvm` is the KVM device (a
  character device 10:232) with a short pod that has no privilege.
- **A kind node needs settings that only its config file can give.** No setting of Kata or of kata-deploy removes the
  node settings that Kata needs on a kind node, so a kind config file that jr2 ships holds them, and the install page
  gives it (`kind create cluster --name jr2 --config <file>`). That file mounts no device of the host: a kind node is
  privileged and sees the host's `/dev/kvm`, and at its start the node's systemd gives each device at its `/dev/kvm`,
  `/dev/vhost-net` and `/dev/vhost-vsock` the node's own group and the mode 0660, so a device of the host mounted there
  changes on the host.
- **A node's `/dev/shm` must hold a VM.** jr2's Kata keeps the memory of each VM in a file in the node's `/dev/shm` (the
  pod's memory limit and the guest's own memory, `overhead_memory`). So in the VM case a Sandbox node whose `/dev/shm`
  is smaller than the VM of one Sandbox of the largest Size that can land on that node is a refusal of `jr2 up`, with
  the size that the read saw and the size that the VM needs. A kind node's own `/dev/shm` is 64 MiB; the kind config
  file mounts the host's `/dev/shm` there, so on kind the host's `/dev/shm` holds the memory of each VM that runs at
  once. The check sees one VM, not the Sandboxes that run at once: a `/dev/shm` that holds one and not the next fails
  that Sandbox's start, and the install page tells how to see its size (`df -h /dev/shm`).
- **jr2 reads a node with a short pod that has no privilege, and records what it reads.** The node read is one pod on
  each node, in `jr2-system`, on the node's network, with the node's `/dev` read-only. The read makes that namespace
  when the cluster has none, so `jr2 up` reads the nodes of a cluster where no `jr2 cluster init` ran. It reads whether
  the node has KVM, the size of the node's `/dev/shm`, and the vsock listeners of the node's network namespace from the
  kernel's socket diagnostics, which need no capability. On a node whose kernel has vsock and not the kernel module
  `vsock_diag`, that request makes the kernel load `vsock_diag`, as `ss -A vsock` does; it stays loaded until the node
  restarts, and the first converge that makes the read says so under the first-contact confirmation. The pod ends after
  the read, and jr2 deletes it. A read that cannot tell whether a node has KVM is a refusal, and jr2 records nothing:
  jr2 never takes a node that it cannot read for a node with no KVM.
  - **The record.** jr2 writes the facts of each node that a read answered into the ConfigMap `jr2-kata-nodes` of
    `jr2-system`, one entry for each node, by its name: the node's uid and kernel version, its KVM (`yes`, or `no` with
    the reason), its vsock facts (whether the read of the listeners succeeded, the listeners, the reason when it did
    not, and whether the vsock-isolation trial proved that a guest on jr2's RuntimeClass cannot reach a host vsock
    listener, with the reason and the time of that trial), the size of its `/dev/shm` or the reason that it is not
    known, and the time of the read (RFC 3339). A write keeps the entries of the other nodes: it names the
    `resourceVersion` of its read, and when another command wrote the record between the read and the write, it reads
    the record again and puts its entries on that one (eight tries at most, each after a random wait, because converges
    that run at once write at the same moment; then a refusal that names the record). An entry of another form names no
    node, and an entry with no uid or no kernel version, or whose uid or kernel version is not the node's, is of another
    node or of the node before a change of its kernel: in each case the node is not read. The entry is not bound to the
    node's boot: a restart on the same kernel keeps it. A node read of `jr2 up` keeps the result of an earlier trial,
    with the time of that trial, only from the node's own entry (its uid and its kernel version), until a new trial
    replaces it. jr2 finds the entry of a node only under a key of the record that is the node's name. The install does
    not ask again for a node that the record names with no KVM.
  - **`jr2 cluster init` reads each node of its list at each run that does not refuse or abort**, also when it has
    nothing to install. It asks nothing for the read: before a read that no question comes before, it prints one line
    that says what the read does on a node, the load of `vsock_diag` included. When its record names a node with no KVM,
    it reads each node first and plans from that read, so a refusal and a node that it leaves out come from a fresh
    read: after a node gets KVM, the next run asks to install there.
  - **`jr2 up` reads each Sandbox node at each converge, unless `operator.manage: false`.** With
    `operator.manage: false`, `jr2 up` makes no pod and writes no object in `jr2-system`: the facts of each Sandbox node
    come from the record alone ([ADR-0051](0051-a-repo-is-a-slot-on-the-workspace-and-a-cache-in-the-instance.md)). A
    Sandbox node with no entry of its own is not read. One line names each such node and says that the cluster's admin
    runs `jr2 cluster init`, which reads it. jr2 never takes such a node for a node with no KVM: with Kata, it gets the
    trial pod, which is its proof, and its `/dev/shm` is not judged; with no Kata, it is left out of the case, and the
    line that leaves it out says that it is not read. When no Sandbox node is read (no `jr2 cluster init` read them, the
    record is absent, or each node has another uid or kernel version), `jr2 up` refuses before it applies anything of
    the Instance, names the nodes and `jr2 cluster init`, and never falls to the node's-kernel case. A read of the
    record that the cluster refuses (Forbidden) is a refusal that names the ConfigMap and the right that the admin
    grants (`list` on ConfigMaps in `jr2-system`).
- **A Kata of another owner is used as it is and never changed.** `jr2 up` takes a RuntimeClass `kata-jr2` as it finds
  it, whoever installed it, and judges it by what the trial pod sees. When a cluster has a Kata with no such
  RuntimeClass, the Instance is not in the VM case, and the warning prints the kata-deploy `customRuntimes` values that
  the owner of that Kata adds to their release: jr2 needs block-plain emptyDirs and guest seccomp, and the default
  handler has neither. A Sandbox node with that Kata's label whose containerd lists no handler `kata-jr2` is a refusal
  that names the cause, because the RuntimeClass would place Sandboxes where they cannot start.
- **A Sandbox's folders on disk are block devices in the guest.** With `emptydir_mode = "block-plain"`, each emptyDir of
  a Sandbox on disk, `/work` among them, is an ext4 file system on a block device of the guest, not a virtio-fs share of
  the node. An emptyDir with `medium: Memory` is a tmpfs in the guest
  ([ADR-0060](0060-a-workspace-states-its-size-and-jr2-reserves-all-of-it.md)). A checkout on virtio-fs is 15 to 20
  times slower, and a default ACL fails there, which the sharing of `/work` needs (ADR-0005). The pod's `fsGroup` gives
  the work group to the block device's files, as it does for a regular container. No container of a pod on jr2's
  RuntimeClass mounts an emptyDir with `subPath`; a container that needs a part of a volume mounts the volume and uses a
  folder in it. The kubelet resolves a `subPath` on the node, so such a mount is a folder of the node that Kata shares
  on virtio-fs, not a folder of the guest's block device: the container sees another folder, and nothing reports an
  error. Because each such volume costs ext4 metadata on the node's disk (below), a Sandbox has as few as it can:
  `/work`, and one more for each of the fallback seat's HOME and Docker's data. The folder that holds the guest agent is
  an emptyDir in memory, so it is no block device, and so is each folder of a system store
  ([ADR-0059](0059-a-harness-holds-stand-ins-and-the-custodian-holds-the-keys.md)): a file of the store cannot be a
  `subPath` of such a volume, because the container then gets an empty folder at its path (measured). A Sandbox mounts
  no folder of its node.
- **The pod's seccomp profile holds in the guest.** jr2's pods state `RuntimeDefault`. Kata's default handler does not
  apply a pod's profile in the guest; jr2's handler does (`disable_guest_seccomp = false`), so the statement is true in
  each case, for each container but the Docker daemon's, which is privileged and gets no profile (below).
- **The VM costs memory and CPU on top of the Size.** The node holds the VM's own processes (QEMU, the shim and
  virtiofsd), and the guest's kernel and agent use memory of the VM. The guest's kernel keeps a part of the VM's memory
  for itself, and that part grows with the VM, so a fixed `overhead_memory` serves Sizes up to a bound. jr2's drop-in
  sets 448 MiB. Measured on kind x86-64, a container then reaches its whole limit, and the cgroup's limit, not the
  guest's OOM killer, ends it, at a Size of 2, 8 and 12 GiB; with less, the guest killed a container of 2 GiB at 2000
  MiB (160 MiB) and one of 8 GiB at 8080 MiB (288 MiB), and at Kata's default of 32 MiB one of 1 GiB at about 880 MiB. A
  larger Size is not measured. The guest's memory is memory of QEMU on the node, in the pod's cgroup there, whose limit
  is the Size plus `overhead.podFixed`. So the RuntimeClass's `overhead.podFixed` states both: the guest's added memory
  (`overhead_memory`) and the VM's own processes. In a heavy Turn at the kit Size (3 GB written and read on `/work`, a
  clone, 1.6 GiB held in memory) the guest touched all of its memory, and the pod's cgroup held 489 MiB above the Size,
  apart from the page cache of its disks on the node, which the node can take back; jr2's RuntimeClass states that and
  20 %, rounded up: 640 MiB, and 250m of CPU. A smaller value lets the node kill QEMU, and with it the whole Sandbox,
  when the guest uses its memory. The value is measured on x86-64, with no Docker work in the Sandbox and with a Harness
  in the guest, which a Sandbox does not have. It is not measured with Docker work, which grows virtiofsd (257 MiB in an
  earlier measure), or on arm64. The scheduler and a ResourceQuota count it with no code of jr2's, and `jr2 up` adds it
  in its capacity lines.
- **`sandbox.vsock` decides how `jr2 up` judges host `AF_VSOCK` reachability in the VM case, and its default is
  `"isolated"`.** A process in a Kata guest on kernel `vhost-vsock` can connect to each vsock listener of its node with
  no privilege, and no rule of the Fence sees vsock. In the VM case, `jr2 up` enforces `sandbox.vsock` (in
  `jr2.config.ts`) across every Sandbox node with jr2's Kata:
  - **`"isolated"` (default):** every Sandbox node must pass the **vsock-isolation trial**, which proves that a guest on
    `kata-jr2` with no seccomp filter cannot connect to a host `AF_VSOCK` listener on that node. A Kata of another owner
    backed by a per-VM Unix-socket vsock VMM (Cloud Hypervisor or Firecracker), or QEMU on Linux 7.0+ with
    `net.vsock.child_ns_mode = local` (where Kata keeps `/dev/vhost-vsock` in the pod's isolated network namespace), or
    a node whose kernel has no `AF_VSOCK`, passes this trial. Stock QEMU on Linux 6.x fails it, so `jr2 up` refuses
    before applying the Instance, naming each node and how to fix it or lower `sandbox.vsock`. `net.vsock.child_ns_mode`
    can be written once for each boot, and it acts only on the network namespaces made after the write, so it must be
    set at each boot (a file in `/etc/sysctl.d`, or a systemd that ships it); the refusal and the docs say so. jr2
    writes no kernel setting on a node.
  - **`"no-listeners"`:** admits a Sandbox node if it passed the vsock-isolation trial **or** if it is not a kind node
    and the node read's root-network-namespace scan succeeded with no vsock listener. Refuses a failed or missing read,
    or any node with a root-network-namespace listener.
  - **`"warn"`:** prints the vsock line for each Sandbox node at each converge and never refuses.

  **jr2 does not hold `sandbox.vsock` on a kind node** (a node whose `spec.providerID` starts with `kind://`). Kind is a
  cluster for development, not for production. A kind node is a container on the host's kernel, so its host's listeners
  are unknown, and no value can be proven or held there. On a kind node that does not meet the Instance's value,
  `jr2 up` does not refuse: it prints one warning that names the value and the nodes, and says that on each other
  cluster it refuses such a node. Each other node of the same Instance is judged as before. So the first `jr2 up` of
  `jr2 init`'s config on kind converges, and the Get started tutorial runs as it is. The cost: on kind, the value in
  `jr2.config.ts` is not held. It takes effect when the Instance moves to a cluster that is not of kind.

  `jr2 init` writes `sandbox: { vsock: "isolated" }` into `jr2.config.ts` with a comment naming `"no-listeners"` and
  `"warn"`, saying that jr2 does not hold the value on kind, and explaining that without Docker access guest seccomp
  blocks `socket(AF_VSOCK)` (on x86-64 a 32-bit `socketcall` bypasses it), whereas Docker access bypasses guest seccomp
  completely.

  **The vsock-isolation trial** runs three short non-root pods with no Linux capabilities in `jr2-system` on each node:
  a host-network listener (`/manager vsock-listen`, `seccompProfile: Unconfined`) that binds an ephemeral unprivileged
  port (`>= 1024`) on `VMADDR_CID_ANY`, writes a per-trial token on accept and counts each connection that it accepts,
  with its CID (or exits immediately with `noVsock: true` on `EAFNOSUPPORT`/`ENODEV`/`EPROTONOSUPPORT`); a guest dialer
  (`/manager vsock-dial`, `seccompProfile: Unconfined`) on `RuntimeClass: kata-jr2` that verifies its kernel differs
  from the node's and its seccomp mode is `0`, then dials `(CID 2, port)`; and, after the dialer ended, a host-network
  control (`/manager vsock-control`) that asks the listener, on a TCP port of the node's loopback and with the token,
  whether its vsock socket still listens and what it accepted. The listener ends at the control. A node is
  `vsockIsolated: true` only when all three are true: the guest's dial was refused, the listener answered the control
  after the dial with its socket still listening on the port that the guest dialed, and it accepted nothing from a
  guest. The errno alone is never the proof: a host that isolates its guests and a port with no listener both answer a
  connect with a reset (seen on Linux 6.6 with QEMU). A connected socket, or a connection that the listener accepted
  from a guest's CID, proves `vsockIsolated: false`. Any other result (a dial that got no answer in its bound, `EPERM`,
  a pod that could not start, a listener that did not answer the control) leaves isolation unknown and is never taken as
  isolated. Each node's trial goes on its own: its dialer starts when its own listener is ready, so a slow node holds
  back no other node. The listener serves for 9 minutes at most, three times the 3 minutes that a command waits for each
  short pod, so it outlives the dialer and the control after it. The control is on TCP, not vsock, because a connect to
  a vsock listener from the host's own side needs the module `vsock_loopback`, which jr2 does not load.
  `jr2 cluster init` runs the trial on every Kata node (including a Kata of another owner) and records `vsockIsolated`
  in `jr2-system/jr2-kata-nodes`. `jr2 up` with `operator.manage: true` runs it when `sandbox.vsock` needs it and
  updates the record. On a kind node the result decides no refusal, only the vsock line and the warning, so `jr2 up`
  does not run the trial again where the node's own record entry already gives its result; with
  `operator.manage: false`, `jr2 up` makes no pod in `jr2-system` and reads `vsockIsolated` from the record alone.

  At each converge in the VM case, `jr2 up` still prints a vsock line for each Sandbox node: `isolated` when
  `vsockIsolated` is `true`, and otherwise the port of each vsock listener in the node's network namespace, stating that
  listeners in other pods and containers (and on the host for a kind node) are unknown and that a Sandbox can connect to
  each vsock listener of the node's kernel. A read that fails prints the node's listeners as unknown, with the cause.
  With `operator.manage: false` the line gives the facts of the record with the time of their read, and says that a node
  with no entry is not read. The seccomp profile that jr2's handler enforces in the guest (containerd's default) refuses
  `socket(AF_VSOCK)`, which narrows the hole for Workspace code with no Docker; it does not close it (below).

- **Docker access is a static option of `workspace()`: `docker?: boolean | { enabled: true, resources? }`.** With no
  value, or `false`, the Sandbox has no Docker daemon. Like the Sandbox Image and the Size, it is a fact of the Machine,
  never of a run, and `jr2 up` reads it on its walk
  ([ADR-0049](0049-a-machine-carries-its-parts-and-composes-by-invoke.md)). The object form holds the daemon's share of
  the Size (below). A customization can change the value, as it can change the Size: Docker access gives Workspace code
  nothing of jr2's (below).
- **Only a Sandbox in the VM case can have Docker access.** In the node's-kernel case, `jr2 up` refuses each registered
  Machine whose `workspace()` asks for Docker access, and names the Machine, the Workspace and the case. The operator
  refuses such a Workspace object too, with the same reason, as a second guard, as the admission policy below is a
  third. jr2 never gives such a Workspace less in silence: a Docker daemon needs a privileged container (below), which
  on the node's kernel is root on the node, and a Workspace that got no Docker would fail later for a reason that it
  cannot see.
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
  not meet `restricted`, but for one container, the daemon's container of a Sandbox's pod that names the RuntimeClass
  `kata-jr2`. The operator never composes such a pod outside the VM case; the policy holds if a defect of jr2 ever does.
  The policy judges a pod's create, each update of the pod, and each update of `pods/ephemeralcontainers`, the one way
  to add a container to a pod after its create; an ephemeral container is never the exempt daemon. An update of a pod
  changes no field that a check of `restricted` reads (it changes only its images, some tolerations and timeouts, its
  labels, and its annotations other than AppArmor's, which are immutable); the policy judges it so that the rule holds
  if a later Kubernetes makes such a field mutable. The exemption covers only what the VM holds: a `hostPort`, the host
  of a probe or of a lifecycle hook, `seLinuxOptions` and `windowsOptions.hostProcess` act on the node, outside the VM,
  so the policy judges them for each container, the daemon's too. `jr2 up` applies the policy at each converge of such
  an Instance, right after the Instance's namespace and before the first pod of the Instance, so a newer Kit applies its
  version. A converge whose apply the cluster refuses stops there. The first converge that applies it lists the policy
  and its binding under the first-contact confirmation, as cluster-wide objects, with what they refuse. Before it
  applies the Instance's pods, `jr2 up` makes two server-side dry runs in the Instance's namespace, which make nothing.
  First, a pod with a privileged container on jr2's RuntimeClass, as a Sandbox's pod with the daemon is, must be
  admitted; when the cluster refuses it, `jr2 up` refuses with the cluster's reason. Then a pod with the label of a
  Sandbox's pod and a privileged container, which names no RuntimeClass, must be denied by `jr2-sandbox-privileged`, and
  the denial must name it. A new policy can take some seconds to be in force, so an admitted dry run of the policy is
  tried again for 30 s. Then a dry run of the policy that is admitted, or that something else refuses, stops the
  converge. The namespace stays `restricted` until the policy is applied and the checks before the proof pass. Then, in
  the Kata case (found at this converge, or kept from an earlier one while no Sandbox node is there), `jr2 up` sets
  `privileged` just before the two dry runs, and sets `restricted` again when they fail or throw. So no converge leaves
  the namespace at `privileged` without the policy in force. A pod made while the policy was absent was not judged. A
  person who can create pods in the Instance's namespace is one whom jr2 trusts (ADR-0084).
- **The Briefing does not tell an Agent its Docker access**
  ([ADR-0062](0062-jr2-briefs-the-agent-on-its-seat-never-on-its-task.md)): an Agent finds Docker's socket, and
  `docker info` tells it the rest.
- **What `jr2 cluster init` installed, its own removal removes** (ADR-0019). The removal applies kata-deploy's cleanup,
  waits for it, and deletes the objects of the manifest: the files in `/opt/kata`, kata-deploy's entry in containerd's
  configuration and its drop-in, the module files, the node labels and the node annotation, the RuntimeClass and the
  RBAC go, and containerd restarts once more on each such node. The cleanup of kata-deploy 4.3.1 leaves these things on
  each such node: an empty `imports = []` line in containerd's `config.toml` (an empty list imports nothing), the empty
  folder `/opt/kata`, the modules `vhost`, `vhost_net` and `vhost_vsock`, which stay loaded until the node restarts, the
  empty `/etc/crio` and `/run/lock` that the install made where they were absent, and the empty lock file
  `/run/lock/kata-deploy.lock` that the install wrote. The empty folder `/run/kata` that Kata's runtime made also stays,
  and so does `/run/kata-containers`, with the folders that Kata's runtime keeps for the block-plain emptyDirs (below).
  On kind, `/run` is a tmpfs, so the parts in `/run` go when the node restarts. A Kata of another owner stays as it is.
  A step of the removal that fails is a warning that names the step, the cause and what stays. When the cleanup does not
  end Complete, the objects of the install stay, so that the cluster still reads as jr2's Kata and a later removal runs
  the cleanup again. `jr2 down` removes nothing from a node.

## Considered options

- **A gVisor case**, in which a Sandbox node that serves a RuntimeClass `gvisor` gives each Sandbox gVisor's kernel, a
  process on the node. Rejected as the first case, for the two costs below. Deferred as a case between the two, for a
  cluster with no VM runtime: v1 does not have it. Measured on one kind node (2026-12-05, gVisor's `systrap` platform
  with `directfs`), a storm of 5,000 small files (create, stat, read and unlink) on `/work` took 2.14 to 2.20 s on
  gVisor, 0.14 s as a regular container and 0.13 s on jr2's Kata; the `stat` part took 410 to 418 ms, against 7 ms and 4
  to 5 ms. The git part of that measure failed on gVisor in both runs and as a regular container in one, so it compares
  nothing. A sudden use of memory there ends the whole container, where a Kata guest loses one process (ADR-0061): a pod
  of 128 MiB and a process that took 240 MiB at once ended `OOMKilled` with exit 137 and started again in less than a
  second, a file in `/work` stayed, and the files in `/tmp` and in the home folder of the image were gone. No command of
  jr2's installs gVisor.
- **Agent Substrate and OpenShell.** Rejected: neither runs Docker inside a Sandbox. Substrate also has no exec, and it
  has an API of its own. The Egress list keeps a shape that is close to Substrate's policy, at low cost, so the door to
  it stays open.
- **Firecracker as Kata's VMM.** Not tried. It has no shared file system, which ruled it out while a Sandbox mounted
  folders of its node; a Sandbox mounts none now. It needs a block-device snapshotter on each node, and no run has tried
  it.
- **Cloud Hypervisor as Kata's VMM.** Rejected: kata-deploy 4.3.1 has no arm64 build of it. It might close the vsock
  hole; no run checked it.
- **Dragonball as Kata's VMM.** Rejected: it had two escapes from the guest to the host in 2026.
- **kata-deploy in its DaemonSet mode.** Rejected: it keeps a privileged pod on each node, and it reverts Kata on a node
  each time that pod stops. The job mode runs its privileged Jobs once at install and once at removal.
- **`jr2 up` installs Kata itself, after it asks.** Rejected: the install writes files on each node and restarts its
  containerd. `jr2 up` changes no node (ADR-0019), so that a person with rights in one namespace can run it (with
  `operator.manage: false`), and so that it runs on a managed cluster, which refuses the install.
- **A refusal for a node that has KVM and no Kata.** Rejected: the person who runs `jr2 up` may have no right to change
  the node, and could then run nothing. The lower case runs, and its warning names `jr2 cluster init`.
- **The node read and the trial get a namespace of their own**, where the user of `jr2 up` with `operator.manage: false`
  makes their pods. Rejected: a user who may make the node read's pod there, on the node's network with a hostPath of
  `/dev`, may make any such pod there, so a user who is not the cluster's admin gets a pod at the node's level, unless
  one more admission policy guards that namespace. The record of `jr2 cluster init` gives `jr2 up` the facts with no
  pod, and the trial pod meets `restricted` in the Instance's namespace.
- **A Kata of jr2's beside a Kata of another owner.** Rejected: kata-deploy can install a second Kata on a node, but it
  then adds a drop-in to the node's containerd and restarts it, for an owner who did not ask.
- **The default handler of a Kata of another owner, with `/work` in guest memory.** Rejected: `/work` is then bound by
  memory, and disk becomes part of the Size, against ADR-0060.
- **The weakest node decides: one Sandbox node with no Kata makes the Instance a lower case.** Rejected: it drops the
  boundary for each Sandbox because of one node.
- **Each Sandbox runs in the case of the node where it lands.** Rejected: the Isolation case is a fact of the Instance,
  so that a person reads it once and an Agent's work does not depend on where its pod lands.
- **A read of the vsock listeners in each network namespace of the node.** Rejected: the short pod must then enter the
  network namespace of each process of the node, which needs the node's process namespace and `CAP_SYS_ADMIN`, so the
  read would become a privileged pod at each converge. The line says what the read cannot see.
- **Always refusing when a Sandbox node has a vsock listener, with no opt-out.** Rejected: it stops each developer on
  WSL2, whose host always has vsock listeners, and on kind, whose host listeners are unknown. `sandbox.vsock` defaults
  to `"isolated"` (fail-closed by default) and lets an Instance explicitly choose `"no-listeners"` (for a dedicated
  Linux cluster on stock QEMU with no host listeners) or `"warn"` (for WSL2). On kind, jr2 does not hold the value.
- **On kind, the docs tell the reader to set `sandbox: { vsock: "warn" }`.** Rejected: the first `jr2 up` of the Get
  started tutorial then refuses until the reader edits a config that `jr2 init` wrote for them, and the tiers that run
  on kind would keep a value that no reader has.
- **`jr2 init` writes `"warn"` when the kubectl context is a kind cluster.** Rejected: the context at `jr2 init` is not
  the cluster of each later `jr2 up`, so the config would keep `"warn"` after the Instance leaves kind, with no word
  from jr2.
- **Defaulting `sandbox.vsock` to `"warn"` instead of `"isolated"`.** Rejected: an Instance would then converge with an
  open vsock channel silently. Defaulting to `"isolated"`, with `jr2 init` writing `sandbox: { vsock: "isolated" }` and
  a comment explaining `"no-listeners"` and `"warn"`, makes any lower setting an explicit, reviewable choice in
  `jr2.config.ts`.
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

- **The vsock hole stays open on stock QEMU + Linux 6.x, and `sandbox.vsock` defaults to refusing it.** A Sandbox on
  kernel `vhost-vsock` without kernel vsock namespace isolation can reach each vsock listener on its node. On a node
  with none, it reaches nothing. Guest seccomp narrows the hole for a Workspace with no Docker access, blocking
  `socket(AF_VSOCK)` with `EPERM`, though on x86-64 a 32-bit `socketcall` goes around the filter (on arm64 there is no
  `socketcall` syscall). The filter does not hold for a Workspace with Docker access, because Workspace code can ask the
  daemon for a container with no filter: measured, `socket(AF_VSOCK)` gives `EPERM` from an Agent's shell and in a
  container with Docker's default profile, and gives a socket in a container with `--security-opt seccomp=unconfined` or
  `--privileged`. Because `sandbox.vsock` defaults to `"isolated"`, a cluster using `jr2 cluster init`'s QEMU on Linux
  6.x is refused until the Instance explicitly sets `sandbox.vsock` to `"no-listeners"` (dedicated Linux nodes with no
  root-netns listeners; still blind to other pods' netnses and listeners started after converge) or `"warn"` (WSL2), or
  until the cluster runs a runtime that passes the vsock-isolation trial (Cloud Hypervisor, Firecracker, or Linux 7.0+
  with `net.vsock.child_ns_mode = local`). Measured on one kind node (Linux 6.6, WSL2): `kata-jr2` on `qemu-runtime-rs`
  connects to the host listener, and `kata-jr2` on `clh-runtime-rs` (Cloud Hypervisor) is isolated, with the listener
  alive at the control.
- **On kind, `sandbox.vsock` is not held.** A Sandbox on a kind node can reach each vsock listener of the host's kernel
  when the runtime does not isolate vsock, whatever the value in `jr2.config.ts`. `jr2 up` says so at each converge. The
  tiers that run on kind keep the default value, as a reader does.
- **With `operator.manage: false`, a hand-set `net.vsock.child_ns_mode` that a restart drops is not seen.** The record
  binds the trial's proof to the node's uid and kernel version, not to its boot, so that a restart does not ask for a
  new `jr2 cluster init`. When the admin set the value by hand and not at each boot, the node is not isolated after a
  restart, and the record still says that it is, until the next `jr2 cluster init`. With `operator.manage: true`, each
  converge of an Instance with `sandbox.vsock: "isolated"` runs the trial again on each node that is not of kind, and
  sees it. A converge with another value runs no trial where it needs none: it carries the earlier result from the
  node's own entry, and with it the label `sandbox-vsock.jr2.dev/isolated`, until a trial replaces it.
- **Docker access gives Workspace code the whole guest kernel.** The node stays held by the guest's kernel boundary, and
  the Fence holds the network only as far as the CNI drops a forged source address (ADR-0084).
- **A Workspace with Docker access costs one more block device and one more container.** Docker's data is one more
  block-plain emptyDir (below), and the pod's Ready waits for the daemon, which answers 5 to 10 s after its container
  starts.
- **The node's-kernel case has no kernel boundary.** A bug of the node's kernel gives a process in a Sandbox the node.
  The Fence still holds, and `jr2 up` says so at each converge.
- **The case of an Instance can change when its cluster's setup changes.** A node that gets Kata from `jr2 cluster init`
  turns the Instance to the VM case at the next converge, and a Workspace with Docker access that was refused is then
  admitted. The line of `jr2 up` is how a person sees the case.
- **kata-deploy restarts containerd on each node where `jr2 cluster init` installs or removes Kata.** The confirmation
  says it.
- **A node that joins later has no Kata until the next `jr2 cluster init`.** The RuntimeClass keeps Sandboxes off it, so
  they wait in Placing ([ADR-0064](0064-a-workspace-waits-for-capacity.md)). With `operator.manage: false` it is also
  not read until then, so `jr2 up` names it as not read. A node that joins with Kata (a Kata of another owner, or a pool
  whose image has it) gets no Sandbox until a converge tries it and puts jr2's label on it: the next `jr2 up`, or with
  `operator.manage: false` the next `jr2 cluster init`. A new run of the node's provisioning that writes containerd's
  configuration again drops kata-deploy's `imports` line, and the node keeps kata-deploy's label; a Kata pod there then
  fails, and the trial pod of the next `jr2 up` refuses the node, with the fix: `jr2 cluster init` installs there again.
- **Each block-plain emptyDir costs ext4 metadata on the node's disk** in proportion to the size of that disk: 834 MiB,
  0.081 % of the node's disk, for one almost empty volume in a measured run on kind. The guest writes it in the first 3
  to 12 minutes after the pod starts (measured twice), so each such volume also adds that much writing to the node's
  disk. Kata has no option to bound it. A Sandbox with one such volume costs about 0.8 GiB on a disk of 1 TB, one with
  two (a fallback seat, or Docker access) about 1.6 GiB, and one with three about 2.5 GiB.
- **Kata's runtime keeps a folder on the node for each block-plain emptyDir of each pod, until the node restarts.** For
  each such volume of each pod on jr2's RuntimeClass, Kata 4.3.1's runtime writes a folder with the volume's mount
  information in `/run/kata-containers/shared/direct-volumes` on the node, and it does not remove the folder when the
  pod ends. That is one to three folders for each Sandbox and one for the trial pod on each node of jr2's Kata at each
  converge. Each folder costs about 4 KiB of the node's `/run`, which is a tmpfs, so memory. They go when the node
  restarts. Kata's source removes the folder when it deletes its sandbox, and the cause that the folder stays is not
  known; the source of Kata 4.4.0 is the same there. jr2 does not delete files that Kata owns.
- **Small writes on `/work` are slower in the guest under load.** In the `@kind` tier's Worktree load (four and eight
  coders for 90 s), a `git commit` took 380 to 405 ms at the median on Kata, against 75 to 88 ms as regular containers,
  and the coders made about half as many commits. One pod alone showed no such cost in the measure of 2026-12-05
  (above). A checkout on virtio-fs would be slower still (above).
- **`kubectl exec` and `kubectl logs` work; a kubelet port-forward does not reach the guest.** `jr2 workspace forward`
  is a relay through `kubectl exec` ([ADR-0009](0009-cli-and-instance-interface.md)).
- **A cluster needs nodes with KVM for the VM case**: metal nodes, or nodes with nested virtualization. A kind node sees
  the host's `/dev/kvm`, so a Linux host with KVM serves.
- **The memory guard is the guest agent's, in the guest** (ADR-0061). In the VM case a kernel kill there ends one
  process, not the container, so no last end of a container tells it: the guard reports it from the kernel's count.
- **A guest can start late on a busy node.** Kata's runtime dials the agent of a new guest for `reconnect_timeout_ms`,
  and at least 10 s, and fails the pod's start when the agent has not answered by then. The kubelet then makes the pod
  again, and the next try starts it. Measured on kind x86-64 with ten pods of three disk volumes started at a time, two
  guests that keep a vCPU busy and a busy node: at 10 s, 8 of 729 starts failed at the dial, all in one round of ten,
  and each pod started at the kubelet's next try, 20 to 25 s after its create; at 30 s, none of 543 failed there, and 9
  guests answered the dial after more than 10 s, the slowest after 14 s. So jr2's drop-in sets 30 s, and the trial pod
  and the pod of the Fence's check count the runtime's reason from its second failure (above). A guest that never starts
  still fails: the kubelet's second try fails too, about 45 s after the first. A second kind of failure stays: in 2 of
  about 3,700 starts on Kata, Kata 4.3.1's runtime stopped in its setup of the pod's network, before the guest started,
  with no bound of its own. The kubelet ended the call after 4 minutes and made the pod again, and a later try started
  it. A Sandbox's provision has its own bound of 2 minutes, so its run fails there: the operator reports the pod's
  `PodReadyToStartContainers` condition (ADR-0063), and a provision whose pod the kubelet has no sandbox for says so,
  names both causes that the condition covers (a wait on a volume of the pod, or a runtime that failed to make the
  sandbox), names the pod whose events tell which, and does not blame the image. The cause of that stop in Kata's
  runtime is not known. A third kind, a race in Kata's runtime that fails at once with `prepare vm: File exists`, came
  in 2 of those starts; the kubelet's next try started each.
- **A Sandbox starts slower.** For a minimal pod with a cached image, the VM adds about 1 to 2 s on kind: Ready in about
  1.7 to 2.7 s, against 0.6 to 0.7 s for a regular container. Each exec probe through the guest's agent costs about 58
  ms of CPU, and an idle Sandbox about 2 % of one CPU. The start of a Sandbox also waits for its Custodian
  ([ADR-0001](0001-agent-sandbox-runs-a-sandboxs-pod-the-operator-composes-it-and-the-orchestrator-only-asks.md)); no
  run has measured the start of the pair.
