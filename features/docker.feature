@kind @docker
Feature: a Workspace with Docker access uses a Docker daemon in its Sandbox

  ADR-0085. A `workspace()` with `docker: "rootless"` gets a container `dockerd` in its Sandbox: the Kit image
  `jr2-dockerd`, privileged in the guest of the Sandbox's VM, whose rootless daemon runs as uid 2375 with the work
  group as its primary group, and listens on `127.0.0.1:2375`. With `docker: "rootful"` the same container runs the
  daemon as root in the guest. The Agent's programs have `DOCKER_HOST` in their env.
  Each Docker command here is the scripted model's own `bash` call, so it runs where Workspace code runs.
  `@docker`: the Instance with Docker access (`features/docker-instance`), its own because the no-KVM profile
  converges the kind instance, and `jr2 up` refuses a Machine with Docker access there.

  @kvm
  Rule: an Agent runs, builds and pulls with the Sandbox's Docker daemon, behind the Fence
    The pod is Ready only when the daemon answers, and the pod's status reports the Harness's uid, which is not the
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

  @kvm
  Rule: rootful Docker access runs the daemon as root in the Sandbox's kernel, and each converge says what it gives up
    Only the name "rootful" on a `workspace()` gives it. Root in a container of the daemon is root in the guest, so its
    file in a Worktree is root's; it has the work group and the default ACL of the Repo Slot's folder, so the Agent
    changes it. A memory limit of `docker run` holds, because the daemon has a cgroup driver. Such
    a container can read each file of the pod's other containers, so each converge warns, for each Workspace with
    rootful Docker access, that the token protection is off there, with what its Workspace code can do. A Workspace
    with rootless Docker access gets no such warning.

    Scenario: a container runs as root in the guest with its memory limit, and the converge warned of the rootful Workspace alone
      Given the kind instance is serving
      Then the converge warned that the token protection is off for workflow "dockered-rootful", and not for "dockered"
      When I start the "dockered-rootful" workflow detached
      Then the run's Sandbox becomes Ready
      And the run's Sandbox has a rootful Docker daemon that answered
      When the Agent's bash runs a container with a memory limit that writes into its Worktree
      Then the container ran as root in the guest with its memory limit, and the Agent changed its root-owned file in the Worktree
      When the Agent in the Sandbox calls "finish" with summary "ok"
      Then the run's status shows "done"

  @kvm
  Rule: a share of the Size for the daemon is the limit of the containers that Docker starts
    With `docker: { access, resources }` the daemon's container gets the share as its own limit, and the Harness
    container the rest of the Size. Each container that Docker starts runs in the cgroup of the daemon's container, so
    a container that grows past the share is killed there by the guest's kernel, and the daemon and the Harness live.

    Scenario: a container that grows past the daemon's share is killed at it, and the daemon and the Harness live
      Given the kind instance is serving
      When I start the "dockered-share" workflow detached
      Then the run's Sandbox becomes Ready
      And the daemon's container of the run's Sandbox has a memory limit of 512 MiB in the pod and in the guest
      When the Agent's bash runs a container that grows past the daemon's memory limit
      Then the container was killed at the daemon's limit, and the daemon and the Harness live
      When the Agent in the Sandbox calls "finish" with summary "ok"
      Then the run's status shows "done"

  @kvm
  Rule: the namespace of an Instance with Docker access admits the daemon, and jr2's policy holds the rest of `restricted`
    Pod Security permits a privileged container only at the level `privileged`, and it cannot judge one container. So
    `jr2 up` sets `privileged` on the namespace of an Instance with Docker access, also over a level that the namespace
    had, and its admission policy `jr2-sandbox-privileged` refuses each pod there that does not meet `restricted`, but
    for the daemon's container of a Sandbox's pod on jr2's RuntimeClass. Two server-side dry runs prove both.

    Scenario: the converge sets the level privileged over baseline, and the policy is in force
      Given the scenario's namespace enforces the Pod Security level "baseline"
      When I converge the kind instance
      Then the scenario's namespace enforces the Pod Security level "privileged", and the converge proved the policy

  @nokvm
  Rule: with no KVM, jr2 up refuses a Machine with Docker access
    A Docker daemon's privileged container on the node's kernel is root on the node, so in the node's-kernel case
    `jr2 up` refuses each Machine whose `workspace()` asks for Docker access, by name, and never gives it less.

    Scenario: the converge names the Workflow with Docker access and the Isolation case
      When I converge the kind instance
      Then the converge is refused for Docker access in the node's-kernel case
