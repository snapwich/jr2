@kind @gvisor
Feature: jr2 judges a RuntimeClass that it did not install by what its Trials show

  ADR-0089. A Requirement is a property of a running Sandbox, and the cluster gives it by the means that its admin chose.
  The cluster of these scenarios has two nodes and one RuntimeClass, `gvisor`, which the recipe put on one node by hand
  (`just e2e-kind-gvisor-up`). No code of jr2 knows that runtime. The record names it and accepts no lower Level.

  The runtime meets each Requirement of a Sandbox with no Docker access: a kernel of its own, no reach to the node, the
  pod's limits and the Fence. It does not give what a Sandbox needs to function: none of its file systems applies a default
  ACL to a new file (ADR-0005), and its kernel answers for no packet filter that Docker's network can use. Neither need
  has a lower Level. So jr2 refuses there, with the cause, and gives no Sandbox less.

  Rule: jr2 cluster prove gives a Proof for what a Trial showed on that runtime, and for nothing else
    @own-instance @alone
    Scenario: the Requirements are proven, what does not work is named with its cause, and the node with no such runtime is left out
      When the cluster's admin runs jr2 cluster prove
      Then the node with that runtime proves "fence, kernel, node reach, limits, privilege", and has those Proofs alone
      And it is left out for a Sandbox because no default ACL works there, and for Docker access because the kernel answers for no packet filter
      And the node with no such runtime is left out, named with the handler that it lacks, and has no Proof
      And jr2 cluster prove exits with 1, and offers no lower Level

    @own-instance @alone
    Scenario: with -l, jr2 cluster prove acts on the selected node alone
      When the cluster's admin runs jr2 cluster prove with -l for the node with no such runtime
      Then no Trial ran, the command exits with 1, and the Proofs of the other node are as they were, with their time
      When the cluster's admin runs jr2 cluster prove with -l for the node with that runtime
      Then the report has that node alone, and its Proofs have a new time

  Rule: an Instance runs there when it needs only what the cluster proves
    An Instance with no Workspace needs the operator's bound and the Fence of its Instance Custodian, which is an ordinary
    pod, so both nodes count for it.

    @own-instance
    Scenario: an Instance with a Menu-only Agent converges, and the Fence holds for its Custodian on both nodes
      Given an Instance with a Menu-only Agent and no Workspace
      When I converge that Instance
      Then the Fence holds for the Instance Custodian on both nodes, and its pod is Ready

    @own-instance
    Scenario: an Instance with a Workspace is refused, with the cause on each node, and nothing runs
      When I converge the kind instance
      Then the converge is refused, because no Sandbox node proves "work", and it names both nodes
      And the converge started no Orchestrator
