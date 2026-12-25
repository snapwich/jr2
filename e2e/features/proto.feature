@kind @proto
Feature: the prototype of the v1 data plane, from end to end on kind
  ADR-0001, ADR-0005, ADR-0068, ADR-0084, ADR-0085. Six claims of the new design, each one time, on
  the tier's cluster (`just e2e-kind-up`, then `just e2e-proto`). Each step reads the Workspace
  object and the Command object that the Orchestrator writes, the tool results that the scripted
  model reads, and `jr2 status`. No step reads a Sandbox CR or a Repo object. The profile `proto`
  runs these scenarios serially; the `kind` profiles leave them out.

  Scenario: a Working tool runs in the Sandbox through the guest agent, and a program's Stand-in reaches the model's host as the value
    Given the kind instance is serving
    When I start the "sibling" workflow in mode "review" detached
    Then the run's Workspace object becomes Ready
    When the Agent's bash prints where it runs
    Then the bash call ran in the run's Sandbox pod, in the work folder
    And the model provider received the provider key on every turn request
    And no env of the Sandbox container and no field of its pod holds the provider key
    When the Agent's bash sends the "PROBE_KEY" Stand-in from its env to the model's host
    Then the Agent's bash held the "PROBE_KEY" Stand-in and no "JR2_PROVIDER_API_KEY"
    And the model's host received the value of "PROBE_KEY", and no Stand-in
    And a program of the Sandbox with an empty env reaches the model's host over TLS
    And the Sandbox's system store holds the image's own CA and the Sandbox's CA

  Scenario: the Egress list lets a Sandbox reach a host on it, and no other host, pod, API server, node, metadata address, cluster DNS or public address
    Given the kind instance is serving
    When I start the "sandboxed" workflow detached
    Then the run's Workspace object becomes Ready
    When the Agent's bash dials a host off the Egress list, the cluster's addresses, the public addresses and the echo
    Then the host off the Egress list did not resolve
    And no address of the cluster and no public address gave the Sandbox a byte of its own
    And the echo, a host on the Egress list, answered

  Scenario: a workspace() with a Repo clones from the Repo cache, and its worktree() cut is ready
    Given the kind instance is serving
    When I start the "sandboxed" workflow detached
    Then the run's Workspace object becomes Ready
    And the Agent's Turn started, which comes after a ready cut
    And the Worktree "/work/app/feat-e2e" in the Sandbox is on branch "feat-e2e"
    And jr2 status shows the seed Repo fetched and served by the Repo cache
    When the Agent in the Sandbox calls "finish" with summary "ok"
    Then the run's status shows "done"

  Scenario: a push Effect publishes to the seed's push remote through the Effector
    Given the seed's push remote trusts this scenario's keys
    And the kind instance is serving
    When I start the "pushed" workflow in mode "diverged" detached
    Then the push after the rewrite is diverged, and the remote still holds the first push

  Scenario: a credentialed command runs in a Command pod, the Sandbox cannot read its secret, and the Command object goes after
    Given the kind instance is serving
    When I start the "effected" workflow in mode "stop" detached
    Then a Command object of the run is Running, and its pod is not the Sandbox's
    And no env and no file of the Sandbox container holds the "echo-token" value
    And the Command pod's system store holds the Sandbox's CA
    When the state that runs the credentialed command exits
    Then the run has no Command object

  @docker @kvm
  Scenario: docker run works in a Sandbox on a kernel of its own
    Given the kind instance is serving
    When I start the "dockered" workflow detached
    Then the run's Workspace object becomes Ready
    When the Agent's bash runs a container with docker run
    Then the container's output reached the Agent's bash
    And the Docker daemon's system store holds the Sandbox's CA
