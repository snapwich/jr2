@kind @docker
Feature: a Workspace with Docker access uses a Docker daemon in its Sandbox

  ADR-0085. A `workspace()` with `docker: true` gets a container `dockerd` in its Sandbox: the Kit image
  `jr2-dockerd`, privileged in the guest of the Sandbox's VM, whose daemon runs as root there and listens on Docker's
  own socket, `/var/run/docker.sock`, of the work group. No `DOCKER_HOST` is set, and the daemon has no TCP listener.
  Each Docker command here is the scripted model's own `bash` call, so it runs where Workspace code runs.
  `@docker`: the Instance with Docker access (`e2e/docker-instance`), its own because the no-KVM profile
  converges the kind instance, and `jr2 up` refuses a Machine with Docker access there.

  @kvm
  Rule: an Agent runs, builds and pulls with the Sandbox's Docker daemon, behind the Fence
    The pod is Ready only when the daemon answers. Root in a container of the daemon is root in the guest, so a file
    that it writes in a Worktree is root's, with the work group and the default ACL of the Repo Slot's folder, and the
    Agent changes it. A published port is reached at the loopback. The daemon has no TCP listener. A pull and each name a container resolves go through the Fence: a registry is a
    Tunneled host on the Egress list, and a name off the list is refused in a container as in the container of the Sandbox Image. A Sandbox's
    clone holds its own objects (ADR-0051), so git in a container with `/work` mounted reads the Worktree.

    Scenario: a container writes into the Worktree as root of the guest, the Agent changes the file, and a published port answers
      Given the kind instance is serving
      When I start the "dockered" workflow detached
      Then the run's Sandbox becomes Ready
      And the run's Sandbox has a Docker daemon that answered on Docker's socket
      When the Agent's bash runs a container that writes into its Worktree, and publishes a port
      Then the container ran as root on the guest's kernel, and the Agent changed and removed its file
      And the Agent reached the published port, and the daemon has no TCP listener
      When the Agent in the Sandbox calls "finish" with summary "ok"
      Then the run's status shows "done"

    Scenario: a pull through the Fence, a two-stage build, and a name off the Egress list refused in a container
      Given the kind instance is serving
      When I start the "dockered" workflow detached
      Then the run's Sandbox becomes Ready
      When the Agent's bash pulls an image through the Fence, builds an image in two stages from it, and asks a container for two names
      Then the pull and the two-stage build succeeded
      And in a container a name on the Egress list resolves, and a name off it does not

    Scenario: git in a container with /work mounted reads the Worktree's HEAD
      Given the kind instance is serving
      When I start the "dockered" workflow detached
      Then the run's Sandbox becomes Ready
      When the Agent's bash runs git in a container on its Worktree, with /work mounted
      Then git in the container read the Worktree's HEAD

  @kvm
  Rule: the resource flags of `docker run` hold, because the daemon is root in the Sandbox's kernel
    A memory limit of `docker run` holds, because the daemon has a cgroup driver there.

    Scenario: a container runs as root in the guest with its memory limit
      Given the kind instance is serving
      When I start the "dockered" workflow detached
      Then the run's Sandbox becomes Ready
      And the run's Sandbox has a Docker daemon that answered on Docker's socket
      When the Agent's bash runs a container with a memory limit that writes into its Worktree
      Then the container ran as root in the guest with its memory limit, and the Agent changed its root-owned file in the Worktree
      When the Agent in the Sandbox calls "finish" with summary "ok"
      Then the run's status shows "done"

  @kvm
  Rule: a share of the Size for the daemon is the limit of the containers that Docker starts
    With `docker: { enabled: true, resources }` the daemon's container gets the share as its own limit, and the
    container of the Sandbox Image the rest of the Size. Each container that Docker starts runs in the cgroup of the
    daemon's container, so a container that grows past the share is killed there by the guest's kernel, and the daemon
    and the Agent's container live.

    Scenario: a container that grows past the daemon's share is killed at it, and the daemon and the Agent's container live
      Given the kind instance is serving
      When I start the "dockered-share" workflow detached
      Then the run's Sandbox becomes Ready
      And the daemon's container of the run's Sandbox has a memory limit of 512 MiB in the pod and in the guest
      When the Agent's bash runs a container that grows past the daemon's memory limit
      Then the container was killed at the daemon's limit, and the daemon and the Agent's container live
      When the Agent in the Sandbox calls "finish" with summary "ok"
      Then the run's status shows "done"

  @kvm
  Rule: the namespace of an Instance with Docker access admits the daemon, and jr2's policy holds the rest of `restricted`
    Pod Security permits a privileged container only at the level `privileged`, and it cannot judge one container. So
    `jr2 up` sets `privileged` on the namespace of an Instance with Docker access, also over a level that the namespace
    had, and its admission policy `jr2-sandbox-privileged` refuses each pod there that does not meet `restricted`, but
    for the daemon's container of a Sandbox's pod that names a RuntimeClass and is held to the nodes with
    the Proof of a kernel of its own there. Three server-side dry runs prove both, and the report says that the Requirement
    `privilege` is proven (ADR-0089).

    @own-instance
    Scenario: the converge sets the level privileged over baseline, and the policy is in force
      Given the scenario's namespace enforces the Pod Security level "baseline"
      When I converge the kind instance
      Then the scenario's namespace enforces the Pod Security level "privileged", and the converge proved the policy
      And jr2 up reports the Requirement "privilege" as proven, needed by the workflow "dockered"

  @nokvm
  Rule: with no KVM, jr2 up refuses a Machine with Docker access
    A Docker daemon's privileged container on the node's kernel is root on the node, so Docker access has no
    lower Level (ADR-0089). The record of the no-KVM cluster accepts the Level `node` and names no RuntimeClass, so
    `jr2 up` refuses each Machine whose `workspace()` asks for Docker access, by name, and never gives it less.

    @own-instance
    Scenario: the converge names the Workflow with Docker access and what the cluster's record lacks
      When I converge the kind instance
      Then the converge is refused for Docker access, because the cluster's record names no RuntimeClass
