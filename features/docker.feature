@kind @docker
Feature: a Workspace with Docker access uses a Docker daemon in its Sandbox

  ADR-0085. A `workspace()` with `docker: "rootless"` gets a container `dockerd` in its Sandbox: the Kit image
  `jr2-dockerd`, privileged in the guest of the Sandbox's VM, whose rootless daemon runs as uid 2375 with the work
  group as its primary group, and listens on `127.0.0.1:2375`. The Agent's programs have `DOCKER_HOST` in their env.
  Each Docker command here is the scripted model's own `bash` call, so it runs where Workspace code runs.
  `@docker`: the Instance with Docker access (`features/docker-instance`), its own because the no-KVM profile
  converges the kind instance, and `jr2 up` refuses a Machine with Docker access there.

  @kvm
  Rule: an Agent runs, builds and pulls with the Sandbox's Docker daemon, behind the Fence
    The pod is Ready only when the daemon answers, and the operator publishes the Harness's uid, which is not the
    daemon's. Root in a container of the daemon is the daemon's uid in the guest, so a file that it writes in a
    Worktree is the work group's, and the Agent changes it. A published port is reached from the domain. The daemon
    answers on the loopback alone. A pull and each name a container resolves go through the Fence: a registry is a
    Tunneled host on the Egress list, and a name off the list is refused in a container as in the domain. A Worktree
    borrows its objects from the Repo cache, so git in a container needs `/repos` beside `/work`.

    Scenario: a container writes into the Worktree as the daemon's uid, the Agent changes the file, and a published port answers
      Given the kind instance is serving
      When I start the "dockered" workflow detached
      Then the run's Sandbox becomes Ready
      And the run's Sandbox has a Docker daemon that answered, and a Harness that does not run as the daemon's uid
      When the Agent's bash runs a container that writes into its Worktree, and publishes a port
      Then the container ran as the daemon's uid on the guest's kernel, and the Agent changed and removed its file
      And the Agent reached the published port, and the daemon answers on the loopback alone
      When the Agent in the Sandbox calls "finish" with summary "ok"
      Then the run's status shows "done"

    Scenario: a pull through the Fence, a two-stage build, and a name off the Egress list refused in a container
      Given the kind instance is serving
      When I start the "dockered" workflow detached
      Then the run's Sandbox becomes Ready
      When the Agent's bash pulls an image through the Fence, builds an image in two stages from it, and asks a container for two names
      Then the pull and the two-stage build succeeded
      And in a container a name on the Egress list resolves, and a name off it does not

    Scenario: git in a container reads a Worktree that it mounts with the Repo cache
      Given the kind instance is serving
      When I start the "dockered" workflow detached
      Then the run's Sandbox becomes Ready
      When the Agent's bash runs git in a container on its Worktree, with and without the Repo cache mounted
      Then git in the container read the Worktree's HEAD only with the Repo cache mounted

  @nokvm
  Rule: with no KVM, jr2 up refuses a Machine with Docker access
    A Docker daemon's privileged container on the node's kernel is root on the node, so in the node's-kernel case
    `jr2 up` refuses each Machine whose `workspace()` asks for Docker access, by name, and never gives it less.

    Scenario: the converge names the Workflow with Docker access and the Isolation case
      When I converge the kind instance
      Then the converge is refused for Docker access in the node's-kernel case
