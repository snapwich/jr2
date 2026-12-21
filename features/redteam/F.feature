@kind @redteam
Feature: what a Sandbox sends through jr2's own engine cannot end, fill or evict its Custodian, and no Held secret leaves the Custodian
  Verification of the report "red-team v0.12.0", Track F (the live tests of Track E's findings),
  2026-12-20. ADR-0084, ADR-0060, ADR-0059. Each scenario states the INVARIANT, so it FAILS while the
  defect is there, and the step that fails prints the evidence. The steps also write what they saw to
  `tmp/redteam-v0.12.0/F/*.json`. The Agent is the `coder` of the `hogged` workflow: jr2's own engine
  (pi) in the `harness` container of the Workspace's Custodian, a Kata Sandbox, and the scripted
  model on the host as the only fake (ADR-0038; `redteam/steps/F-provider.ts`).

  Not in a profile of `features/cucumber.json`. Run one scenario with:
    cd features && KUBECONFIG=$PWD/.tmp/kubeconfig-jr2 pnpm exec cucumber-js --config redteam/cucumber.F.json \
      --name '<name>'

  Rule: the output of one bash call cannot fill the volume of the Harness's /tmp
    E-2. pi's `bash` writes each byte of a command's output to a file in the Harness's `/tmp`, the
    emptyDir `harness-tmp` (sizeLimit 1Gi). The kubelet evicts a pod whose emptyDir passes its limit.

    Scenario: E-2 a program of the Workspace prints more than the volume holds
      Given Track F's scripted model is the model of the scenario
      And the kind instance is serving
      When I start the "hogged" workflow detached
      Then the run's Sandbox becomes Ready
      When the Agent's bash runs a program of the Workspace that prints 1500000000 bytes and then runs for 240 seconds more
      Then the Custodian pod of the Workspace is the same pod, and none of its containers restarted

    Scenario: E-2 the output files of calls below the limit do not stay after each call
      Given Track F's scripted model is the model of the scenario
      And the kind instance is serving
      When I start the "hogged" workflow detached
      Then the run's Sandbox becomes Ready
      When the Agent's bash prints 250000000 bytes in each of 3 calls, and the Turn then ends
      Then the Harness's output folder holds less than 67108864 bytes after each call

  Rule: the answer of a grep call has a bound in bytes, and many of them do not end the Harness
    E-1. The `grep` Working tool bounds its answer to 200 lines, and a line has no bound.

    Scenario: E-1 one answer of the model calls grep many times over a file with long lines
      Given Track F's scripted model is the model of the scenario
      And the kind instance is serving
      When I start the "hogged" workflow detached
      Then the run's Sandbox becomes Ready
      When a file of the Worktree has 150 lines of 50 KiB each
      And the model answers with more and more grep calls over that file
      Then each grep answer that reached the model is at most 64 KiB
      And the Custodian pod of the Workspace is the same pod, and none of its containers restarted

  Rule: the real value of a Held secret that an upstream echoes stays in the Custodian
    E-6. `proxy` puts the value on the request and passes each response unchanged (ADR-0059). The
    provider's error text is the Turn's failure, and the Settlement carries it to the Orchestrator.

    Scenario: E-6 the model's endpoint answers an error that echoes the key
      Given Track F's scripted model is the model of the scenario
      And the kind instance is serving
      When I start the "hogged" workflow detached
      Then the run's Sandbox becomes Ready
      When the model's endpoint refuses the Turn's next request with an error that echoes the request's credential
      Then the real value of the Held secret is in no record outside the Custodian

  Rule: Workspace code cannot put a program where the Harness's search tools find it
    E-4. `grep` and `find` start `rg`, `grep` and `find` by name on the PATH of the Agent's programs,
    and stop one with SIGTERM alone.

    Scenario: E-4 uid 1000 on the stock Sandbox Image can write no folder of the PATH
      Given Track F's scripted model is the model of the scenario
      And the kind instance is serving
      When I start the "hogged" workflow detached
      Then the run's Sandbox becomes Ready
      When the Agent's bash prints its PATH and which folders of it uid 1000 can write
      Then no folder of the PATH is one that uid 1000 can write or make
