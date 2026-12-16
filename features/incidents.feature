Feature: A run's record keeps its Incidents
  ADR-0087. An Incident is something that went wrong under a run and that a person can want to
  diagnose, whether or not it ended the run (GLOSSARY.md): a memory kill, a lost Sandbox, a restart. The Orchestrator keeps each Incident once in the
  run's record, by its key, gives it in `GET /runs/:id` to a Caller with `read`, and prints one
  `jr2.incident` line when it keeps a new one. `jr2 status <run>` prints one `incident:` line for each.

  There is no pod here: the run admits its Agent against the stub Harness, so the one Incident that
  this tier can make is the Orchestrator's own restart. The `@kind` tier makes the Incidents of a
  Sandbox.

  Rule: an Orchestrator restart under a run that is not ended is an Incident of that run, one for each start

    Scenario: a restart under a live run is an Incident, and the Orchestrator prints its line once
      Given a fresh instance
      And the instance also has the "guarded" workflow
      And the orchestrator is serving
      And I start the "guarded" workflow against the stub harness with 0 attempts
      Then the run's status shows state "working"
      And the run has no Incident
      When the host-booted orchestrator restarts
      Then the run's status shows state "working"
      And the run has 1 "orchestrator-restart" Incident, and `jr2 status` prints it
      And the orchestrator printed 1 "orchestrator-restart" Incident line for the run
      When the host-booted orchestrator restarts
      Then the run has 2 "orchestrator-restart" Incidents, and `jr2 status` prints them
      And the orchestrator printed 2 "orchestrator-restart" Incident lines for the run

  Rule: a run that has no Incident shows none

    Scenario: a run that ended before the restart has no Incident
      Given a fresh instance
      And the instance also has the "guarded" workflow
      And the orchestrator is serving
      And I start the "guarded" workflow against the stub harness with 0 attempts
      Then the run's status shows state "working"
      When I cancel the run
      Then the run's status shows "cancelled"
      When the host-booted orchestrator restarts
      Then the run has no Incident
      And the orchestrator printed 0 "orchestrator-restart" Incident lines for the run
