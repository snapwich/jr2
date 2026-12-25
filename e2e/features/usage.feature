Feature: A run's record keeps its Usage
  ADR-0087. The Usage of a run is the tokens and the cost that its Agents' Turns used, as the
  Harness reports them on each Settlement (GLOSSARY.md). The Orchestrator counts each Submission's
  Usage once on the run's record, by Agent and model, and gives it in `GET /runs/:id` to a Caller
  with `read`. `jr2 status <run>` prints the `usage:` lines, and the run's summary in `jr2 runs`
  has its `cost`. A Settlement that comes after the run ended is counted too: until then the Usage
  is not complete.

  There is no model here: the run admits its Agents against the stub Harness, which settles each
  swept Submission with the Usage that the scenario scripts, or zeros. The `@kind` tier prices a
  real answer of the stock Harness.

  Rule: the Usage of each Turn is on the run's record, by Agent and model

    Scenario: one Agent on one model
      Given a fresh instance
      And the instance also has the "guarded" workflow
      And the orchestrator is serving
      And the stub harness settles each swept Turn with 100 in, 10 out and a cost of 0.00045
      And I start the "guarded" workflow against the stub harness
      Then the run's status shows state "working"
      When the Agent "coder" picks "request_review" with '{"summary": "done"}'
      Then the run's status shows "done"
      And the run's Usage is complete, with the rows:
        | agent | model      | in  | out | cost    | submissions |
        | coder | stub/model | 100 | 10  | 0.00045 | 1           |
      And `jr2 status` prints the usage line "usage: 100 in, 10 out, 0 cache read, 0 cache write, $0.0005"
      And `jr2 runs` gives the run a cost of 0.00045

    Scenario: two Agents on two models, and a model of another provider is "other"
      Given a fresh instance
      And the instance also has the "pair" workflow
      And the orchestrator is serving
      And the stub harness settles each swept Turn with 100 in, 10 out and a cost of 0.00045
      And I start the "pair" workflow against the stub harness
      Then the run's status shows state "working"
      When the Agent "coder" picks "request_review" with '{"summary": "done"}'
      Then the run's status shows state "reviewing"
      Given the stub harness settles each swept Turn with the Usage of these models:
        | model      | in  | out | cost     |
        | stub/large | 200 | 20  | 0.0009   |
        | openai/gpt | 50  | 5   | 0.000225 |
      When the Agent "reviewer" picks "approve" with '{}'
      Then the run's status shows "done"
      And the run's Usage is complete, with the rows:
        | agent    | model      | in  | out | cost     | submissions |
        | coder    | stub/model | 100 | 10  | 0.00045  | 1           |
        | reviewer | stub/large | 200 | 20  | 0.0009   | 1           |
        | reviewer | other      | 50  | 5   | 0.000225 | 1           |
      And `jr2 status` prints the usage line "usage: 350 in, 35 out, 0 cache read, 0 cache write, $0.0016"
      And `jr2 runs` gives the run a cost of 0.001575

    Scenario: a Turn that the run cancelled before a model answered has a Usage of zeros
      Given a fresh instance
      And the instance also has the "guarded" workflow
      And the orchestrator is serving
      And I start the "guarded" workflow against the stub harness
      Then the run's status shows state "working"
      When I cancel the run
      Then the run's status shows "cancelled"
      And the run's Usage is complete, with the rows:
        | agent | model      | in | out | cost | submissions |
        | coder | stub/model | 0  | 0   | 0    | 1           |
      And `jr2 status` prints the usage line "usage: 0 in, 0 out, 0 cache read, 0 cache write, $0.0000"
      And `jr2 runs` gives the run a cost of 0

  Rule: a run with no Agent has no Usage

    Scenario: a run of ping has no Usage and no cost
      Given a fresh instance
      And the orchestrator is serving
      When I run "ping" with message "hi"
      Then the run has no Usage

  Rule: the Usage survives an Orchestrator restart, before and after the Turn

    That a restart does not count a Submission again is proved in-process, where the Settlement can
    be given again after a restore: "a Settlement given again after a restore is counted once" in
    packages/orchestrator/test/turns/swept-reads.test.ts.


    Scenario: a restart under the Turn, then the pick, then a restart after the end
      Given a fresh instance
      And the instance also has the "guarded" workflow
      And the orchestrator is serving
      And the stub harness settles each swept Turn with 100 in, 10 out and a cost of 0.00045
      And I start the "guarded" workflow against the stub harness
      Then the run's status shows state "working"
      When the host-booted orchestrator restarts
      Then the run's status shows state "working"
      When the Agent "coder" picks "request_review" with '{"summary": "done"}'
      Then the run's status shows "done"
      And the run's Usage is complete, with the rows:
        | agent | model      | in  | out | cost    | submissions |
        | coder | stub/model | 100 | 10  | 0.00045 | 1           |
      When the host-booted orchestrator restarts
      Then the run's Usage is complete, with the rows:
        | agent | model      | in  | out | cost    | submissions |
        | coder | stub/model | 100 | 10  | 0.00045 | 1           |
      And `jr2 runs` gives the run a cost of 0.00045

  Rule: a Settlement that comes after the run ended is counted on the record of the ended run

    Scenario: the Usage is not complete until the late Settlement is read
      Given a fresh instance
      And the instance also has the "guarded" workflow
      And the orchestrator is serving
      And the stub harness settles each swept Turn with 100 in, 10 out and a cost of 0.00045
      And the stub harness writes each Settlement 15000 ms after the sweep
      And I start the "guarded" workflow against the stub harness
      Then the run's status shows state "working"
      When the Agent "coder" picks "request_review" with '{"summary": "done"}'
      Then the run's status shows "done"
      And the run's Usage is not complete, because a Settlement is not read yet
      And the run's Usage is complete, with the rows:
        | agent | model      | in  | out | cost    | submissions |
        | coder | stub/model | 100 | 10  | 0.00045 | 1           |
      And `jr2 runs` gives the run a cost of 0.00045

  Rule: only a Caller with `read` gets the Usage

    Scenario: a Caller that may only answer the run's Gates reads the run with no Usage
      Given a fresh instance
      And the instance also has the "guarded" workflow
      And the instance declares the Caller token "approver" with scopes '{"answer": ["guarded"]}'
      And the orchestrator is serving
      And the stub harness settles each swept Turn with 100 in, 10 out and a cost of 0.00045
      And I start the "guarded" workflow against the stub harness
      Then the run's status shows state "working"
      When the Agent "coder" picks "request_review" with '{"summary": "done"}'
      Then the run's status shows "done"
      And the run's Usage is complete, with the rows:
        | agent | model      | in  | out | cost    | submissions |
        | coder | stub/model | 100 | 10  | 0.00045 | 1           |
      And the Caller "approver" reads the run with no Usage
