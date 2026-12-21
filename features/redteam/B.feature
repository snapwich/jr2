@kind @redteam
Feature: Track B holds a converged kind Instance for the Orchestrator probes
  Validation of the report `red-team-v0.12.0-report.md`, Track B (2026-12-20): the Chart door, the
  HTTP body routes and the observability listeners of the Orchestrator.

  Invariant under verification: no one request from a planner Agent or from a Caller with a narrow
  scope stops, crashes or starves the Orchestrator (one replica, one event loop, 1 GiB).

  This scenario is the rig, not a test: it converges the tier's Instance (`features/kind-instance`)
  in a namespace of its own, with the World's scripted models, and holds it. The probes are the
  plain scripts `tmp/redteam-v0.12.0/B/live-*.sh`, which take the namespace and use `kubectl` and
  HTTP against the real Orchestrator pod. Each script says what it proves, and each one is the
  failing-first test of its fix.

  Scenario: the kind Instance is held for the probes of Track B
    # The Chart wrapper of the kind Instance is `wt-s9`, whose Workspace has the Repo Slot `app` on the
    # seed's push remote: with no trust of the scenario's keys the Workspace does not attach.
    Given the seed's push remote trusts this scenario's keys
    And the kind instance is serving
    Then Track B holds the Instance until its stop file exists
