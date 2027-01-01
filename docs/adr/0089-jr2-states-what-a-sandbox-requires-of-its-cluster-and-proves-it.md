# jr2 states what a Sandbox requires of its cluster, and proves it

A Sandbox is jr2's security boundary, and jr2 does not make all of it. The cluster's network enforces the Fence
([ADR-0084](0084-a-sandboxs-only-network-leads-to-the-custodian.md)), and a runtime of the cluster gives a Sandbox its
kernel ([ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)). jr2 does not run
a person's infrastructure. Its work is to make it simple to run Workflows on that infrastructure securely: to say what
must be true there, and to prove that it is.

The requirement is one set of statements that holds on a laptop and on a cloud cluster, that one repository can converge
on both with no change, that never gives a Sandbox less in silence, and that does not bind a cluster to the one runtime
that jr2 can install.

## Decision

- **A Requirement is a statement about a running Sandbox, or about another pod of jr2's that needs a boundary, and the
  cluster meets it by the means that its admin chose.** jr2 states each Requirement, proves it with a Trial, and names
  no mechanism in it. `jr2 cluster init` installs one mechanism, Kata Containers with jr2's handler (ADR-0085), as the
  easy way. A cluster whose admin meets a Requirement by another means gives the same Sandbox, and jr2 treats it the
  same.
- **The Kubernetes API is the only seam.** jr2 makes pods, names a RuntimeClass and writes a NetworkPolicy. It has no
  code that is for one platform, such as a call to a cloud's own API. A platform is in scope only as a Kubernetes
  cluster. When a platform enforces a Requirement through an object of its own, the admin supplies that object, and the
  Trial judges the result.
- **What jr2 writes is a contract that a controller of another owner can build on.** jr2 states what it wants in
  standard objects: for the Fence, one NetworkPolicy for each pair of a Sandbox and its Custodian, and the labels of
  their pods. The label keys of a pair and the form of its policy stay stable, and the Reference documents them. So the
  owner of a cluster can run a controller that reads those objects and makes the platform's own objects from them, with
  its own rights and its own credentials. jr2 has no interface of its own for such code: `jr2 up` runs only at a
  converge, and the operator's rights are held narrow. Each Trial uses the same keys and the same forms as a live pair,
  so it judges that controller as it judges a CNI. A controller that enforces late fails the Trial, as a CNI does.
- **There are seven Requirements.**

  | Requirement                    | The statement                                                                                                                                                                          | Needed by                               |
  | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
  | The Fence                      | A Sandbox sends to its own Custodian and to nothing else, from its first packet (ADR-0084).                                                                                            | each Sandbox, and an Instance Custodian |
  | A kernel of its own            | The kernel of a Sandbox is not the running kernel of its node.                                                                                                                         | each Sandbox                            |
  | No reach to the node           | A process in a Sandbox, with each right there, opens no connection to a process of its node outside the Fence.                                                                         | each Sandbox                            |
  | The pod's limits hold          | The seccomp profile of a Sandbox pod is in force in the Sandbox, and the cluster refuses a privileged pod on the node's kernel.                                                        | each Sandbox                            |
  | Privilege stays in the Sandbox | The cluster admits the privileged container of the Docker daemon only on a RuntimeClass that has the Proof of a kernel of its own.                                                     | Docker access                           |
  | The operator's bound           | The operator writes only in the namespaces of Instances ([ADR-0001](0001-agent-sandbox-runs-a-sandboxs-pod-the-operator-composes-it-and-the-orchestrator-only-asks.md)).               | each Instance                           |
  | A query pod is closed          | From its first packet, a query pod opens no connection and takes only the Orchestrator's, and by no system call does a process in it get an `AF_VSOCK` socket or a new user namespace. | each Query                              |

  "No reach to the node" names the property and not one hole. The channel that its Trial tries today is `AF_VSOCK`. A
  channel that someone finds later adds a clause to it, not a Requirement.

- **The Requirements of an Instance follow from what its Machines ask for.** An Instance with no Workspace needs the
  operator's bound, and the Fence when it has an Instance Custodian
  ([ADR-0031](0031-menu-only-agents-run-on-the-instance-harness.md)). A Workspace adds the Requirements of each Sandbox.
  Docker access adds one more, and so does a Query, with a Workspace or with none. `jr2 up` requires no more than that,
  so a cluster that cannot admit privilege serves an Instance with no Docker access. When an author adds Docker access
  to a Machine, a converge that passed before can refuse, and the refusal names the Machine and the Requirement.
- **A kernel of its own is a Requirement of each Sandbox, not of Docker access.** Workspace code is code that jr2 does
  not trust, with Docker or without it. Docker access adds only privilege in that kernel.
- **A script pod and a query pod are pods of jr2's that are not Sandboxes**
  ([ADR-0090](0090-a-workflows-logic-runs-as-a-script-or-a-query-and-a-write-is-a-state.md)). A script pod reads the
  output of Workspace code, so it runs on a kernel of its own, as a Sandbox does: it lands only on a node with the
  Proofs of the four Requirements of each Sandbox, each at the Level that the Sandbox of its Workspace needs, Docker
  access included. It has no Custodian, and its policy lets it open no connection. The Fence's Trial shows that the
  network of the node enforces such a policy. So a Script adds no Requirement to those of its Workspace. A query pod
  starts no program, holds nothing and reaches nothing, so it runs on the node's kernel, and its one Requirement is that
  it is closed. No NetworkPolicy sees vsock, so jr2 closes the pod to it with a seccomp filter of its own: the pod
  starts its function through `jr2-launch`, which puts the filter on and never starts the function without it (the next
  point). The Trial runs a pod with no RuntimeClass and with jr2's settings for a query pod, `jr2-launch` included. That
  pod tries to open a connection to each target of the Fence's Trial (ADR-0084) and to a pod of its own namespace, again
  and again from its first instant, and it makes each call that the filter refuses, and each must fail. A peer pod that
  is not the Orchestrator also dials that pod, from the moment that the cluster tells the pod's address, and must get no
  answer, while a pod in the place of the Orchestrator must get one. The Trial does not see a peer that is admitted only
  before that moment, and the key of the wire covers that time (ADR-0058). That pod has a label of the Trial's own, a
  policy of the Trial admits it to the Trial's pod alone, and no pod of a Trial has the labels of the Orchestrator. It
  admits each source on the port that is dialed, as the Orchestrator does. The Trial's pod also dials that pod, and must
  get no answer. A peer of another namespace and a process of the node are not tried: the key of the wire covers them
  (ADR-0058). A query pod lands only on a node with the Proof. That Proof is for no RuntimeClass of the cluster's
  record, so a change of the record takes none away (below).
- **jr2's own filter closes a query pod, and the profile of the node is not what the Requirement leans on.** The
  container runtime chooses the content of `RuntimeDefault`, and jr2 does not. On a stock amd64 node that profile
  refuses the 64-bit call for an `AF_VSOCK` socket and permits the 32-bit one (the table below). `jr2-launch` is the
  first program of the container of a query pod, and not of a script pod, which has a kernel of its own. It sets
  `no_new_privs`, puts the filter on the whole process, and becomes the program that runs the function, so each process
  of the pod has the filter and none can take it off. When it cannot put the filter on, it ends with an error. It needs
  no right, and nothing of the node but a kernel with seccomp filters. The pod keeps `RuntimeDefault` too. The filter
  refuses:
  - each system call that is not of the 64-bit ABI of the machine, such as the 32-bit calls and the x32 calls of amd64;
  - a socket of each family but Unix, IPv4, IPv6 and netlink, and of netlink each protocol but `route`, which gives a
    process the addresses of its own pod. It is a list of what is permitted, so a family that no one thought of is
    refused;
  - `io_uring`, because a ring can make a socket with no call that a filter sees;
  - a new user namespace. A filter cannot read the flags of `clone3`, so it refuses each `clone3` as a kernel that does
    not have it, and the C library then makes its threads and its processes with `clone`.
- **The Trial of a query pod makes each of these calls, and one that must work.** A call counts as refused when it got
  an answer that a filter gives (`EPERM`, `EACCES` or `ENOSYS`). A call that passed each filter and that the kernel then
  refused, because it has no vsock now for example, fails the Trial: a module that loads later takes that cause away.
  One call gets an answer that only jr2's filter gives, so the Trial fails on each node when the filter is not there,
  also where `RuntimeDefault` refuses each other call. A kernel that does not have a call, or that an admin set to
  refuse it, can give the answer of a filter itself, and an amd64 kernel with its 32-bit entry off gives a fault for the
  two 32-bit calls. Each of these counts as refused too, because that one call shows that jr2's filter is there, and the
  filter refuses the call on a kernel that has it. A call that the architecture of the node does not have is not tried,
  and the command prints it with the reason. On arm64 these are the two 32-bit calls and the x32 call of amd64. arm64
  has a 32-bit ABI too, which only a 32-bit program can use. The filter refuses it, and the Trial does not try it.
- **The filter does not hold hostile code.** A query pod runs on the node's kernel and still has the other system calls
  of that kernel, so a fault of the kernel in one of them is open to it. The promise of a query pod is a closed network,
  for a function of the author that outside data can subvert. Code that needs a stronger hold needs a kernel of its own.
- **A Trial tries to break one Requirement on one node, and judges what happens there.** A Trial is one or more short
  pods of jr2's, or a question to the API server that makes nothing (a server-side dry run). It reads no configuration
  file of a runtime or of a CNI, because a wrong section there can fail open with no error. Where a Trial reads a fact
  from an interface that a runtime does not have, the Trial may take a behaviour in the place of that fact, and it never
  gets weaker: the behaviour must show the same property. A Trial tests each clause of its Requirement, because jr2
  cannot reason from a mechanism that it does not choose: the Fence's Trial shows that a Sandbox reaches nothing, and
  also that it cannot reach the Custodian of another Sandbox. A clause that no Trial can test is in the trust that this
  ADR states (Consequences). A node whose kernel version jr2 cannot read fails each Trial.
- **A node that fails a Trial is left out and named, and `jr2 up` refuses only when no node can serve a Workspace, or
  the query pods of the Instance.** The node gets no Proof, so no Sandbox lands there, and the report names the node and
  the fact. The refusal names the Workspace, the Requirement and each node that failed. So a node that admits no
  privilege fails that one Trial and still serves each Sandbox with no Docker access. Each other fault of one node
  leaves that node out too, named with the cause: a node read that gives no result, a `/dev/shm` that is too small, a
  node with no handler for the RuntimeClass (ADR-0085).
- **Only `jr2 up` and `jr2 cluster prove` run Trials. The operator runs none.** `jr2 up` runs each Trial that the
  Instance needs on each node of each selection in use
  ([ADR-0052](0052-a-sandbox-lands-where-an-ordinary-pod-lands-and-its-custodian-is-an-ordinary-pod.md)), at each
  converge, unless `operator.manage: false`. A Trial of "no reach to the node" needs pods in `jr2-system` on the node's
  network, and jr2 holds the operator's writes to Instance namespaces.
- **A Proof comes only from a Trial whose pods ran where only the cluster's admin can make or change a pod.** That place
  is `jr2-system`, or a namespace that the command made for that Trial and deletes after it: a privileged pod needs a
  namespace with the label of an Instance, so that the policy `jr2-sandbox-privileged` judges it. `jr2 up` and
  `jr2 cluster prove` run the same Trials for the Proofs, in the same place. Such a namespace has the label
  `jr2.dev/trial`, and its label `jr2.dev/instance` has an empty value, so the operator's bound keeps the operator out
  of it (ADR-0001). A command that a signal stops deletes it, the next command deletes one that is older than 60
  minutes, and `jr2 cluster remove` deletes each one. jr2 writes no answer of a pod of an Instance's namespace on a
  node.
- **What is a fact of one Instance's namespace is no Proof.** `jr2 up` checks it at each converge, also with
  `operator.manage: false`, and its result gates that converge only. It runs one Trial of the Fence in the namespace, on
  one proven node of each selection, which finds a policy of another owner that opens a pair there (ADR-0084). For an
  Instance with a Query, also one with no Workspace, it runs the network part of the Trial of a query pod there too, on
  one node that has that Proof: such a policy can open a query pod as it can open a pair. It asks the Pod Security and
  the admission policies of the namespace with server-side dry runs, which the API server answers, so no pod of the
  namespace can give the answer (ADR-0085).
- **A Proof is the record on a node that a Trial passed there, for one RuntimeClass.** A Sandbox lands only on a node
  that has the Proof of each Requirement that its Workspace needs, on a RuntimeClass that those Proofs name. The
  operator gives the Sandbox that RuntimeClass and selects those nodes: it reads the nodes when it places a Sandbox, and
  it writes nothing on one. Of the RuntimeClasses of the cluster's record it takes the first one that has such a node.
  While none has one, it makes no Sandbox. The Workspace waits, its status names the Proof that no node has, or the
  proven node that `jr2 up` left out (ADR-0085), and the operator selects again each 30 s. A Sandbox keeps the
  RuntimeClass that it was made with, so one that is made too early could wait for ever while another RuntimeClass has a
  node. So a node that no Trial tried gets no Sandbox, whoever published the Assembly, and a node that joins between two
  converges waits for the next one. jr2 writes a Proof with the right to change a node, and a person who runs `jr2 up`
  with no such right gets a refusal. In a cluster where only some nodes can admit privilege, a Workspace with Docker
  access lands only on those. A Proof is a label of the node,
  `<requirement>.proof.jr2.dev.node-restriction.kubernetes.io/<RuntimeClass>`, whose value is the Level that the Trial
  proved, `full` for a Requirement with one Level, or the value of a function (below). The Proof of "A query pod is
  closed" has a key of its own, `query.proof.jr2.dev.node-restriction.kubernetes.io/query_pod`, with the value `full`.
  `query_pod` is no RuntimeClass and no entry of the cluster's record: a RuntimeClass cannot have a name with `_`, and
  no command takes `query_pod` as one. So neither `jr2 cluster remove --runtime-class no_runtime_class` nor a change of
  the record takes this Proof away. A Trial that fails and the `jr2 cluster remove` of the whole cluster do. No record
  tells a command that runs at the same time to take this Proof off again, so that command takes it off one more time
  when `jr2-system` is gone, where the pods of that Trial run. A command that had its result before that, and writes it
  after the removal ended, can still leave the label on a node. An annotation beside a Proof names the node's uid, its
  kernel version and the time of the Trial. A label counts only when the annotation agrees with it, so a node whose
  kernel changed has no Proof. The key is under `node-restriction.kubernetes.io`, because the NodeRestriction admission
  plugin refuses a kubelet that sets such a label on its own node (Consequences). The Trial of the kernel runs in each
  run, so a node where it proves no kernel of its own loses the Proofs of the kernel, of the privilege and of Docker's
  function, also where the record accepts the Level `node` and no Instance asks for them. When a later Trial fails on a
  node, jr2 takes its Proof away, the node gets no new Sandbox, each live Sandbox there continues until it ends, and the
  report names each one.
- **Each Requirement refuses by default, and only the cluster's admin can accept a lower Level.** An Instance always
  asks for the full Level of each Requirement that it needs. `jr2.config.ts` has no key that lowers one. Two
  Requirements have a lower Level:

  | Requirement          | Full Level | Lower Levels                                                                                                                               |
  | -------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
  | A kernel of its own  | `own`      | `node`: a Sandbox shares the kernel of its node                                                                                            |
  | No reach to the node | `isolated` | `no-listeners`: a read of the node found no listener that a Sandbox can reach, on a node that is the top of its kernel; `open`: not proven |

  The other five have the full Level only. Docker access needs `own` also where the admin accepted `node`: its daemon is
  root in the Sandbox's kernel, which on the node's kernel is root on the node. Such a Workspace lands only on a node
  that proves a kernel of its own and the privilege there. When no node does, it is refused, and never given less.

- **The cluster's record holds what is a fact of the cluster.** It is one ConfigMap in `jr2-system`, `jr2-cluster`,
  plain data that a command of jr2's writes or that the admin applies. It names each RuntimeClass that a Sandbox may
  use, the preferred one first, and each lower Level that the admin accepted, with the date. A cluster with no record
  names no RuntimeClass and accepts no lower Level: its Sandboxes use the cluster's default runtime, and they must prove
  each full Level there. "No RuntimeClass" is also a legal entry of a record, for a platform where each pod is a virtual
  machine. Its keys are `version`, `runtimeClasses` (one name on each line), `accepted.kernel` and `accepted.node-reach`
  (each a Level and its date). The entry "no RuntimeClass" is the line `no_runtime_class`, which `--runtime-class` of
  `jr2 cluster init` and of `jr2 cluster remove` takes as a name. Docker access needs a RuntimeClass with a name: jr2's
  admission policy admits a privileged container only in a pod that names a RuntimeClass and whose node affinity asks
  for the Proof of a kernel of its own on it (ADR-0085), and with no name it cannot tell one pod from another. The
  policy does not read the record: the Proof is its authority. So no Proof stays when its RuntimeClass leaves the
  record. A removal writes the record first and then the nodes: `jr2 cluster remove --runtime-class` takes the name out,
  `jr2 cluster remove` of the whole cluster deletes the record, and then each one takes the Proofs off each node. A
  command that writes Proofs writes the nodes first and then reads the record again, and it takes off what it wrote for
  a RuntimeClass that the record does not name now. Thus when two such commands run at the same time, one of the two
  sees the other in each order. A command that is killed before its last read can leave a Proof, which the next command
  that writes the Proofs of that node takes off. The repository of an Instance names no cluster
  ([ADR-0019](0019-one-converging-command-against-the-current-context.md)), so it names no RuntimeClass and no Level of
  one cluster.
- **No cluster has a rule of its own.** A kind cluster proves each Requirement as each other cluster does. One that
  cannot, such as a kind cluster on a machine with no KVM, has a record with the lower Level that its owner accepted.
- **Four commands act on a cluster.**
  - `jr2 cluster prove` runs each Trial on each node that it reads, for each RuntimeClass of the record, and the one of
    a query pod one time, also for a Requirement that no Instance needs now, and writes the Proofs. It installs nothing.
  - `jr2 cluster accept <requirement> <level>` writes a lower Level into the record, after it asks. With the full Level
    (`accept kernel own`, `accept node-reach isolated`) it removes the entry from the record, and asks nothing, because
    it lowers nothing.
  - `jr2 cluster init` prepares a cluster for jr2. It prints its steps as a plan, asks one time, and then runs them.
    Each choice of a step is also a flag, so that a script can run the command with no person:
    1. It reads the nodes: the ones that it acts on, and what each has.
    2. The runtime: it installs jr2's Kata (ADR-0085), or it uses a RuntimeClass that exists (`--runtime-class <name>`)
       and installs no runtime. The flag can repeat, and its order is the order of preference in the record. The command
       refuses a name that the cluster does not have, but not `no_runtime_class`, the cluster's default runtime. It does
       not judge such a RuntimeClass, also not the one of a Kata of another owner: the Trials do. For jr2's Kata,
       `--vmm` chooses the VMM (ADR-0085).
    3. It applies jr2's cluster policies: the operator's bound and the rule for privilege. With
       `operator.manage: false`, no other command applies the two.
    4. It names each RuntimeClass of step 2 in the cluster's record.
    5. It does what `prove` does.
    6. When no node can serve a Sandbox, it asks, for each Requirement that failed and has a lower Level, if the admin
       accepts that Level. While one node can serve, it does not ask: a lower Level is of the whole cluster, so it would
       lower the nodes that need none. With no person at the keyboard it accepts nothing and names the `accept` command.

       A runtime or a platform that jr2 supports later adds a choice to step 2 and changes no other step.

  - `jr2 cluster remove` removes each part of jr2 that belongs to the cluster (ADR-0019): the record and each Proof
    first. With `-l` it removes jr2's Kata alone (ADR-0085): it takes the Proofs of jr2's RuntimeClass off the selected
    nodes, so that no new Sandbox lands there, and removes the Kata there. Then it takes the name out of the record when
    no node keeps that Kata, and takes the Proofs off the nodes one more time, because another command can have written
    one back during the removal. When a node keeps Kata, by the selector or by a cleanup that failed, the name stays,
    and the Proofs go one more time from each node that lost Kata. A selected node that has no Kata loses its Proofs
    too, so a second run repairs a first one that could not write a node. With `--runtime-class <name>`, which can
    repeat, it takes that name out of the record, and then each Proof of that RuntimeClass off each node. It then
    removes no runtime and no RuntimeClass, and it takes no label selector, because the record is of the whole cluster.
    It refuses to take out `no_runtime_class` when the record would then name nothing, because a record that names
    nothing means the default runtime too.

    Each of `init`, `prove` and `remove` of jr2's Kata takes a label selector, `-l`, as `kubectl` does, and then acts
    only on the nodes that it selects. A run of `prove` or `init` that does not refuse or abort names first the nodes
    that can serve a Sandbox, and then the ones that are left out. It ends with the exit code 0 when at least one node
    that it acted on can serve a Sandbox on a RuntimeClass of the record, at least one can serve a query pod, and the
    operator's bound holds, and with 1 in each other case. A node that fails beside one that serves is no failure of the
    cluster: no Sandbox lands there, as `jr2 up` judges it too.

- **`jr2 up` prints one line for each Requirement that the Instance needs, and `jr2 status` shows the last record.**

  ```
  requirements: 2 Sandbox nodes, RuntimeClass kata-jr2
    fence       proven   2 of 2 nodes
    kernel      proven   2 of 2 nodes
    node reach  lowered  no-listeners, accepted by the cluster's record of 2026-12-20
    limits      proven   2 of 2 nodes
    privilege   proven   1 of 2 nodes (needed by workflow "build")
    work        proven   2 of 2 nodes
    docker      proven   1 of 2 nodes (needed by workflow "build")
    operator    proven
  ```

  `jr2 status` runs no Trial.

- **What a Sandbox needs to function is not a Requirement, and a Trial proves it too.** The runtime gives the volume of
  `/work` the pod's `fsGroup`, because that group is what the users of `/work` share, and a default ACL works there,
  because it gives the group its rights whatever the umask of a user is (ADR-0005). With Docker access, the kernel's
  overlay works on the folder of Docker's data, the kernel answers for a packet filter (`nf_tables`, or the table `nat`
  of `ip_tables`), which Docker's network uses and without which the daemon ends at its start, and a privileged
  container starts. The Trial of `docker` asks the kernel and does not start the daemon. Each one has a Proof on a node
  as a Requirement has, so a node where one fails is left out for the Sandboxes that need it: `work` for the group and
  the ACL, and `docker`, with the value `full`, for the other three, which Docker access needs. Speed is no condition: a
  slow file system is a fact for the table below. The other needs keep the refusals that they have: the Kubernetes
  version, the cluster's address ranges, pod-level resources and the Size
  ([ADR-0060](0060-a-workspace-states-its-size-and-jr2-reserves-all-of-it.md)).
- **The Proof of the function `work` has two values, and the Workspace says which one it needs.** `full`: the group and
  the default ACL work. `group`: the group works and the ACL does not. A node where the group does not work gets no
  Proof of `work`, also when an ACL works there. A Workspace with a Repo Slot needs `full`: the attach sets an ACL on
  the folder of each Repo Slot, and no other code sets one (ADR-0005). A Workspace with no Repo Slot takes `full` or
  `group`, also with a User Container or with Docker access, because an ACL that no code sets promises nothing to a
  second seat or to a container of the Docker daemon. `jr2 up` reads this from each `workspace()`, and the operator
  reads it from the facts of the Workspace and from its per-run Repos. `group` is no lower Level: it gives up nothing of
  the boundary, no admin accepts it, and no config key names it. So a node with `group` is no failure of
  `jr2 cluster prove`. The report says what such a node can take, with the cause from the Trial:

  ```
    work        proven       1 of 1 node (group on 1)
    only for a Workspace with no Repo Slot: <node>: work: <cause>
  ```

  The report has this line also for a node that another fault leaves out, and each offer of a lower Level names the
  nodes that then serve only such a Workspace. So an admin knows before the accept what it gives.

  `jr2 up` refuses a Workspace that needs `full` when no Sandbox node has it. Each refusal names each cause that keeps
  its Workflows off each node, and it offers a lower Level only when that Level lets a node serve them.

- **This table is the one record of each platform that jr2 judged.** "Measured" is a run of jr2's Trials or of the named
  test. "Documents" is the vendor's or the project's text at the date, with no run.

  | Platform                                             | Verdict                                                     | The facts                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Source                                                                 |
  | ---------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
  | Kata with QEMU, jr2's handler (amd64, arm64)         | Meets all but "no reach"                                    | A guest connects to an `AF_VSOCK` listener of its node. `net.vsock.child_ns_mode = local` on Linux 7.0 does not change that: Kata's shim stays in the node's network namespace and opens the vsock device there, also when the pod's namespace is in the mode `local`. Kata 4.3.1 and 4.5.0 gave the same result, with the Rust shim and with the Go shim. A process in a privileged container of the guest connects too. Such a cluster needs the Level `no-listeners` or `open`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Measured, 2026-12-25 and 2026-12-26                                    |
  | Kata with Cloud Hypervisor (amd64)                   | Meets the Requirements                                      | Its vsock is a Unix socket for each VM. `kata-jr2` on `clh-runtime-rs` (Kata 4.3.1) passed the Trial of the reach to the node in each run: four on a kind node (Linux 6.6, WSL2) and three on a node with Linux 7.0, with the listener alive at the control. A privileged container of the guest did not connect. The Fence and Docker access gave the same results as with QEMU. A pod was Ready about 1 s sooner. On the node with Linux 7.0, the node's kernel ended the VMM at the pod's memory limit in 2 of 14 writes of 3 GB, and the Sandbox's VM started again: the page cache of the disks filled the pod's cgroup. The handler now has direct access to the disks (ADR-0085), and 30 such writes on kind (Linux 6.6) and 30 on the node with Linux 7.0 reached no limit and ended no VMM. With that handler, each Requirement and each function of a Sandbox was proven on kind and on that node, also `isolated` for the reach to the node. In 1 of 1,120 pod starts, on a node with too much load, the VMM did not attach a disk, and that pod never started: a known fault of Cloud Hypervisor before v55.0 (ADR-0085). The operator makes such a Sandbox again one time (ADR-0021). Kata supports this VMM on amd64 only.                                        | Measured, 2026-12-26 and 2026-12-27                                    |
  | Kata with Cloud Hypervisor (arm64)                   | Not possible with a released Kata                           | Cloud Hypervisor itself names AArch64 as a main architecture and tests it. Kata 4.5.0 ships its binary for arm64 and no configuration for the Rust runtime (issue 13388), and its guest agent does not find a hot-plugged block device in such a guest (issues 12662 and 13888), so `/work` cannot reach the container. Kata took arm64 out of its chart for this shim because no job tests it (pull request 12895). Two pull requests that put it back are open (13389, 14599) and wait for test hardware.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Documents, 2026-12-26                                                  |
  | Kata with Firecracker                                | Not a mechanism that jr2 installs                           | Its vsock is a Unix socket for each VM, and it has no shared file system. Kata lists it as not maintained and runs no test of it. kata-deploy ships it on the Go runtime only. Each node needs a devmapper pool that the admin makes. A guest has 7 writable drive slots.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Documents, Kata 4.5.0                                                  |
  | Kata with Dragonball                                 | Not a mechanism that jr2 installs                           | It had two escapes from the guest to the host in 2026. Kata supports it on amd64 only, and its default arm64 guest does not start (issue 13768).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Documents, 2026-12-26                                                  |
  | Kata with QEMU and a vsock device in user space      | Not possible with a released Kata                           | QEMU has such a device (`vhost-user-vsock`). The Kata runtime gives QEMU the node's `vhost-vsock` only, has no option for the other device, and has no issue or pull request that asks for one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Documents, 2026-12-26                                                  |
  | gVisor                                               | Meets the Requirements; holds a Workspace with no Repo Slot | No mechanism that jr2 installs. Release 20261221.0 (the `systrap` platform, default settings) on one node of a kind cluster, named with `jr2 cluster init --runtime-class`, passed the Trials of the Fence, a kernel of its own, the reach to the node, the limits and the privilege. Its kernel has no `AF_VSOCK` and no call to load a module. Its Proof of `work` is `group`: an emptyDir has the pod's `fsGroup` and takes no default ACL, and its tmpfs stores one but does not apply it to a new file, also in release 20261226.0. A Workspace with no Repo Slot ran there to its end, with two commands and a Turn that shared files on `/work`. In a second one, a User Container with the uid 1200 changed a file of the Agent on `/work`, and the Agent read what it wrote. A Workspace with a Repo Slot is refused. It fails `docker`: its kernel answers for neither `nf_tables` nor `ip_tables`, so Docker's daemon ends at its start. 5,000 small files on `/work` took 2.14 to 2.20 s, against 0.13 s on jr2's Kata. A process that took 240 MiB at once in a pod of 128 MiB ended the whole container: `/work` stayed, and the files in `/tmp` and in the home folder were gone. From its documents: it supports arm64, with no test of its KVM platform there. | Measured, 2026-12-05, 2026-12-27 and 2026-12-28; documents, 2026-12-26 |
  | A cluster with no VM runtime                         | Needs the Level `node`                                      | A Sandbox shares the kernel of its node. No Docker access.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Measured                                                               |
  | containerd with runc, for a query pod                | Passed the Trial on amd64, with jr2's filter                | containerd 2.3.1 and runc 1.4.2 on one amd64 kind node with Cilium, a pod with the `restricted` baseline. `RuntimeDefault` alone does not close a query pod: it refused the 64-bit call for an `AF_VSOCK` socket and a new user namespace with `EPERM`, and the 32-bit `socketcall` got the socket. Docker 29.9.2 with its default profile gave the same results. With `jr2-launch` in Docker on amd64, each call of the Trial was refused, and Node 24 worked: `fetch`, a child process, a thread and the name lookup. On a kind node (amd64), the Trial passed with `jr2-launch` in its pod, and a live query pod was refused each call of the Trial. With `jr2-launch` taken out, the Trial failed on the 32-bit `socketcall`. No run on arm64. With a policy that denies all, the pod reached no API Service and no DNS; a control with no policy reached both. The hand run did not try the ingress; the Trial does.                                                                                                                                                                                                                                                                                                                                                       | Measured by hand, 2026-12-30 and 2026-12-31                            |
  | Amazon EKS on Fargate                                | Cannot hold a Sandbox                                       | It enforces no NetworkPolicy on its pods, so the Fence does not hold with what the platform gives. It can hold only with a controller of the cluster's owner that makes an object of AWS for each pair; no one tried that. A Fargate pod is alone on its node, so the Trials of a kernel of its own and of the reach to the node have nothing to compare with. It also admits no privileged container and has no arm64.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Documents, 2026-12-26                                                  |
  | Amazon EKS with a Nitro Sandbox (`isolated-sandbox`) | Candidate, not tested                                       | Each pod is a Firecracker virtual machine that AWS operates, with a kernel of its own. Privileged containers are permitted in it. Network policies are enforced outside it. No document says that Docker runs there, or names its seccomp or its support for arm64.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Documents, 2026-12-26                                                  |
  | libkrun with `crun`                                  | Not judged further                                          | It supports arm64. The root file system of a pod is virtio-fs. No document of the project covers a Kubernetes RuntimeClass, a privileged container or Docker in it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Documents, 2026-12-26                                                  |
  | Kuasar, Edera, firecracker-containerd                | Not candidates                                              | Kuasar releases and tests amd64 only, and needs a daemon and a containerd change on each node. Edera is a commercial product on Xen, and its open part is at 10 % on arm64. firecracker-containerd is archived since 2026-11-10.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Documents, 2026-12-26                                                  |
  | Amazon ECS, and each platform that is not Kubernetes | Out of scope                                                | The seam is the Kubernetes API.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | This ADR                                                               |
  | Agent Substrate, OpenShell                           | Out of scope                                                | Neither runs Docker in a Sandbox. Substrate has no exec and an API of its own. The Egress list keeps a shape that is close to Substrate's policy.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Documents                                                              |
  | AKS, GKE                                             | Not judged                                                  | AKS has a VM runtime of its own.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Not tested                                                             |

## Considered options

- **A driver for each platform**, which makes that platform's objects. Rejected: jr2 would run the infrastructure, and
  each platform would be code that jr2 must keep true.
- **A list of the runtimes that jr2 approves.** Rejected: it is a mechanism in a Requirement. A runtime that is not on
  the list fails also when it gives each property, and a runtime on the list passes also when its configuration is
  wrong.
- **jr2 writes a second form of the Fence where a platform enforces no NetworkPolicy**, such as a security group for
  each pair on Fargate. Rejected: it is code for one platform. If a platform or a controller of its admin starts to
  enforce NetworkPolicy there, the Fence's Trial passes and jr2 changes nothing.
- **A warning in place of a refusal for a Sandbox on the node's kernel.** Rejected: a warning at each converge is not
  read, and a Level that a person accepted one time is.
- **The Level follows what the cluster has**, so that a cluster with no VM runtime gives the lower one with no
  statement. Rejected: a Level that follows the cluster cannot refuse.
- **The seccomp profile of the node closes a query pod**, and a node whose profile permits a way fails the Trial.
  Rejected: a stock amd64 node then serves no Query, and the profile is a file of the container runtime that changes
  with its version.
- **A seccomp profile of jr2's on each node** (`Localhost`). Rejected: jr2 would write a file on each node, and a node
  that joins has none.
- **A lower Level as a key of `jr2.config.ts`**, with a condition on an environment variable for each cluster. Rejected:
  each lower Level is a statement about nodes, the admin owns the nodes and the risk, and a wrong variable would lower a
  production cluster.
- **An exception for kind nodes**, which jr2 knows by the `providerID` of the node. Rejected: it is a mechanism in the
  rule, and minikube or k3d would need the same.
- **`jr2 up` runs each Trial in the Instance's namespace and writes its result as a Proof.** Rejected: a party with
  rights in one namespace could give a result that counts for the whole cluster.
- **The operator runs the Trials**, so that a node that joins gets its Proofs at once. Rejected: it needs the right to
  make pods in `jr2-system` on a node's network. A node that waits for a Proof is safe.
- **One node that fails a Trial refuses the converge.** Rejected: one node then stops each Sandbox of the Instance, and
  a cluster where only some nodes admit privilege could serve no Instance.
- **A Level for each node**, so that a Sandbox gets the Level of the node where it lands. Rejected: a person must read
  the Level of a cluster one time, and the work of an Agent must not depend on where its pod lands.
- **No lower Level of "no reach to the node".** Rejected: it stops each developer on a host whose kernel always has
  vsock listeners, such as WSL2.
- **A Requirement only where a capability needs it**, with the node's kernel as a full Level for a Sandbox with no
  Docker access. Rejected: Workspace code is not trusted in each Sandbox.

## Consequences

- **jr2 proves that a boundary is there, not how strong it is.** The Trial of "a kernel of its own" shows that the
  Sandbox's kernel is not the running kernel of its node. It does not judge what separates the two: a hardware virtual
  machine and a kernel in user space both pass. The admin who chose the runtime owns that judgment, and the table above
  holds what jr2 knows.
- **A Proof is of the time of its Trial.** A change of a node between two converges that does not change its kernel
  version, such as a new CNI, is not seen until the next Trial. `jr2 up` tries only what its Instance needs, so a Proof
  that it did not try stays, with its time, and `jr2 cluster prove` tries all again. The operator judges a Proof when it
  composes a pod: when a node's kernel changes while the pod waits, the node keeps its labels until the next Trial, and
  the pod can land there. The admission policy and the kubelet read the label alone, so until that Trial they still take
  a privileged daemon's pod there that the operator would not compose. The Instance Custodian is held off the nodes
  where the last converge saw no Fence, and can stay off one where an earlier converge saw none (ADR-0084): a node that
  was cordoned then, or that joined later, had no Trial, so the pod can land there before the next `jr2 up`.
- **jr2 trusts each person who can write the cluster's record or a node's Proofs.** Such a person can accept a lower
  Level or state a Proof that no Trial gave. They are the people who can change a node.
- **A node cannot write itself a Proof where the cluster runs the NodeRestriction admission plugin.** Without that
  plugin it can, and jr2 trusts each node there. With it, some trust in a node stays: the annotation and the kernel
  version are what the node itself reports, so a node that an attacker holds can keep a Proof that it has. The answer of
  a Trial's pods comes from the kubelet of their node too, so a Trial does not judge a node that lies.
- **A clause that a Trial cannot test stays trust.** The Trial of a query pod judges the calls that it makes. "No reach
  to the node" is proven for the channels that its Trial tries, and the Level `no-listeners` for the listeners that one
  read of a node can see (ADR-0085).
- **A first converge can refuse where it warned before.** A cluster with no VM runtime refuses until its admin runs
  `jr2 cluster init` or accepts the Level `node`. The refusal prints the command.
- **With `operator.manage: false`, an admin runs `jr2 cluster prove`.** `jr2 up` then writes no Proof, and it refuses
  when no node has the Proofs that the Instance needs.
- **A pool that scales from zero can stay at zero.** A new node has no Proof until the next `jr2 up` or
  `jr2 cluster prove`, and a Workspace gets no Sandbox while no node has the Proofs, so no pod waits that a cluster
  autoscaler can see. A pool for Sandboxes keeps one proven node. A prover that runs in the cluster is not part of this
  decision: it would be a third runner of the same Trials, with rights on nodes, and the model does not change when it
  comes.
- **A Workspace that gets its first Repo Slot can lose nodes.** On a cluster where each node has `work` at `group`, the
  next `jr2 up` refuses it. No Level that an admin accepts changes that: the node needs a runtime that applies default
  ACLs.
- **`jr2 cluster remove` of the whole cluster deletes the cluster's record.** The next converge asks for each full Level
  again, until the admin accepts the lower Levels again or applies the record as data.
- **Each converge costs the pods of each Trial on each node of each selection**, and one more Trial of the Fence for
  each selection, in the Instance's namespace. An Instance with a Query adds the Trial of a query pod on each node where
  an ordinary pod of the Instance lands, and one more run of its network part in the Instance's namespace. An Instance
  with a Script adds one pod with the role of a script pod, on one proven node of each selection, to the run in that
  namespace.
- **No Trial tests the ingress of a script pod.** The key of the wire is the one control there (ADR-0058). For its
  egress the policy is the one control, so the run in the Instance's namespace tests the egress with the role of a
  script pod too (ADR-0084): a policy of another owner that selects that role would let a subverted script pod reach the
  cluster's network, which its Sandbox cannot, and the Orchestrator's ports.
