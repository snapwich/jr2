@kind @redteam
Feature: Track I holds a converged kind Instance and answers as the planner Agent's model
  Validation of the report `red-team-v0.12.0-report.md`, Track I (2026-12-20): the checks that
  Track B left. Track B put each Chart in with the Instance token. This rig puts a Chart in by the
  narrowest party of the Chart door: a planner Agent, whose pick `run_chart { chart }` carries the
  Chart's text (the workflow `redteam-planner` of the kind fixture, in the shape of the product's
  `chart-refusal` workflow). The scripted model is the Agent's model, so "the model picks
  `run_chart` with this text" is what a prompt injection of the planner does.

  Invariant under verification: no one request from a planner Agent (a Chart through the Chart
  door, ADR-0070) or from a Caller with a narrow scope stops, crashes or starves the Orchestrator,
  and one bad run does not keep the Orchestrator down.

  This scenario is the rig, not a test: it converges the tier's Instance in a namespace of its own
  and holds it. The probes are the plain scripts `tmp/redteam-v0.12.0/I/live-*.sh`. A script asks
  for a pick with a file `tmp/redteam-v0.12.0/I/live/pick-<id>.json`
  (`{ "chartFile": "<path>", "saying": "<the run's marker>" }`); the step answers the held model
  request of that run with `run_chart` and that Chart, and writes `pick-<id>.result.json`.

  Scenario: the kind Instance is held, and the planner's model picks what a script names
    Given the seed's push remote trusts this scenario's keys
    And the kind instance is serving
    Then Track I answers the planner's model until its stop file exists
