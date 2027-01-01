@kind @gvisor
Feature: jr2 judges a RuntimeClass that it did not install by what its Trials show

  ADR-0089. A Requirement is a property of a running Sandbox, and the cluster gives it by the means that its admin chose.
  The cluster of these scenarios has two nodes and one RuntimeClass, `gvisor`, which the recipe put on one node by hand
  (`just e2e-kind-gvisor-up`). No code of jr2 knows that runtime. The record names it and accepts no lower Level.

  The runtime meets each Requirement of a Sandbox with no Docker access: a kernel of its own, no reach to the node, the
  pod's limits and the Fence. Of what a Sandbox needs to function it gives a part. The volume of a Sandbox is its work
  group's, so its Proof of `work` is `group`. But none of its file systems applies a default ACL to a new file, which a
  Workspace needs that has a Repo Slot (ADR-0005), and its kernel answers for no packet filter that Docker's network can
  use. No need has a lower Level that an admin can accept. So jr2 runs a Workspace with no Repo Slot there, also with a
  User Container, refuses each other one with the cause, and gives no Sandbox less.

  Rule: jr2 cluster prove gives a Proof for what a Trial showed on that runtime, and for nothing else
    @own-instance @alone
    Scenario: the Requirements are proven, `work` is proven for the group alone, what does not work is named with its cause, and the node with no such runtime is left out
      When the cluster's admin runs jr2 cluster prove
      Then the node with that runtime proves "fence, kernel, node reach, limits, privilege, work", and has those Proofs alone
      And its Proof of "work" is "group", and the report says that it is only for a Workspace with no Repo Slot, because no default ACL works there
      And it is left out for Docker access because the kernel answers for no packet filter
      And the node with no such runtime is left out, named with the handler that it lacks, and has the Proof of a query pod alone
      And jr2 cluster prove exits with 0, names what that node can serve, and offers no lower Level

    @own-instance @alone
    Scenario: with -l, jr2 cluster prove acts on the selected node alone
      When the cluster's admin runs jr2 cluster prove with -l for the node with no such runtime
      Then no Trial of a Sandbox ran, the Trial of a query pod passed, the command exits with 1 because no selected node can serve a Sandbox, and the Proofs of the other node are as they were, with their time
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
    Scenario: a Workspace with no Repo Slot runs on that runtime to its end
      Its steps share `/work`: a command, a Turn that writes a file and reads both, and a second command.
      Given an Instance whose Workspaces have no Repo Slot
      When I converge that Instance
      Then the converge says that the node with that runtime is only for such a Workspace
      When I start the "noted" workflow in mode "job" detached
      Then the run's Sandbox becomes Ready
      And the run's Sandbox is on the node with that runtime, and its pod asks for the Proof of "work" at "full" or "group"
      When the Agent writes "notes.md" through its write Working tool
      And the Agent runs "echo $(cat data.txt)+$(cat notes.md)+read-in-$(pwd)" through its bash Working tool
      Then the model was shown the tool result "from the command+written by the coder+read-in-/work"
      When the Agent in the Sandbox calls "drafted" with summary "wrote the notes"
      Then the run ends done, and its last command read the command's line and the Agent's
      And the run's Sandbox is destroyed

    @own-instance
    Scenario: a User Container of a Workspace with no Repo Slot runs there too, and shares /work with the Agent by the group
      The seat has the uid 1200, and the Agent's programs have another one. No default ACL is there for the two.
      Given an Instance whose Workspaces have no Repo Slot
      When I converge that Instance
      And I start the "attended" workflow in mode "job" detached
      Then the run's Sandbox becomes Ready
      And the run's Sandbox is on the node with that runtime, and its pod asks for the Proof of "work" at "full" or "group"
      When the Agent writes "notes.md" through its write Working tool
      And the Agent runs "echo wrote-$(stat -c %a-%g notes.md)" through its bash Working tool
      Then the model was shown the tool result "wrote-664-2000"
      When I run "cd /work && cat data.txt >/dev/null && echo by-the-person >> notes.md && echo own > person.txt && echo $(id -u)-$(stat -c %g person.txt)" in the run's User Container with jr2 workspace shell --user
      Then the shell's command exits 0 and prints "1200-2000"
      When the Agent runs "echo $(tail -n 1 notes.md)+$(cat person.txt)" through its bash Working tool
      Then the model was shown the tool result "by-the-person+own"

    @own-instance
    Scenario: an Instance whose Workspace has a Repo Slot is refused, with the cause on each node, and nothing runs
      When I converge the kind instance
      Then the converge is refused, because no Sandbox node proves "work" at "full", and it names both nodes
      And the refusal names the workflow "sandboxed", which has a Repo Slot, and not the workflow "shared", which has none
      And the converge started no Orchestrator
