Feature: The Orchestrator sends its spans to a trace endpoint
  ADR-0087. With `traces.endpoint` set, the Orchestrator sends the spans of each run to that URL as
  OTLP JSON. A run is one trace, whose id is the run id with no dashes: its root span, the span of
  each Turn under it, a tool call's span under its Turn, and the span of each Gate and Effect. A
  span holds ids that jr2 made, names of the Machine, outcome words and Usage: never a text of a
  conversation, a tool's arguments or a Caller's name. A send never holds a run.

  There is no model and no pod here. The collector is an HTTP server in the test process, and the
  steps write its URL into the instance's `jr2.config.ts` before the publish. The `review` run's Turn
  admits against the stub Harness, and the steps play the Harness of its pod as it sends the
  conversation, so the kept entries give the tool calls. A real Harness gives them in the `@kind`
  tier.

  Rule: a run sends its root span, the spans of its Turn, its tool calls and its Gate
    A Gate's span is named by the Gate's label of the metrics: the `review` fixture's Gate has no
    literal `gate` input, so its label is the state's invoke id, `humanReview`, and never the name
    `review-1` that the run computed.

    Background:
      Given a fresh instance
      And the instance also has the "review" workflow
      And the instance sends its traces to a collector of this scenario
      And the orchestrator signs its tokens with a key that this scenario holds
      And the orchestrator is serving
      And the stub harness settles each swept Turn with 100 in, 10 out and a cost of 0.00045
      And I start the "review" workflow against the stub harness in the pod "ws-review-0"

    Scenario: the root span has the run's status and Usage, and the Turn's span is under it
      When the agent calls "request_review" with summary "PR up"
      And I deliver "approve" to gate "review-1"
      Then the run's status shows "done"
      And the collector gets the root span "run review" of the run, with the attributes:
        | attribute               | value  |
        | jr2.workflow            | review |
        | jr2.run.status          | done   |
        | jr2.run.incidents       | 0      |
        | jr2.run.starter         | caller |
        | jr2.usage.input_tokens  | 100    |
        | jr2.usage.output_tokens | 10     |
        | jr2.usage.complete      | true   |
      And the collector gets the span "turn coder" under the run's root span, with the attributes:
        | attribute               | value        |
        | jr2.agent.name          | coder        |
        | jr2.model               | stub/model   |
        | jr2.usage.input_tokens  | 100          |
        | jr2.usage.output_tokens | 10           |
        | jr2.usage.complete      | true         |
        | gen_ai.operation.name   | invoke_agent |
        | gen_ai.provider.name    | stub         |
        | gen_ai.request.model    | model        |
      And the run's trace id is the run id with no dashes

    Scenario: the kept entries give a tool's span and a pick's span under the Turn, with no text of an entry
      When the Harness of pod "ws-review-0" sends the coder's entries:
        | kind           | text                                   |
        | prompt         | Do the work, then call request_review. |
        | text           | I will add the greeting secret-plan-7. |
        | bash           | $ ls secret-dir-7                      |
        | request_review | {"summary":"secret-summary-7"}         |
      And the agent calls "request_review" with summary "secret-summary-7"
      And the Harness of pod "ws-review-0" sends the coder's entries:
        | kind                  | text                         |
        | request_review answer | Delivered: the turn is over. |
      And I deliver "approve" to gate "review-1"
      Then the run's status shows "done"
      And the collector gets the span "tool bash" under the span "turn coder" of the run
      And the collector gets the span "pick request_review" under the span "turn coder" of the run
      And no span of the run holds the text "secret-"
      And no span of the run holds the text "Delivered"

    Scenario: a Gate that a Caller answered has its span, with the answer and how the Caller proved who it is
      When the agent calls "request_review" with summary "PR up"
      And I deliver "approve" to gate "review-1"
      Then the run's status shows "done"
      And the collector gets the span "gate humanReview" under the run's root span, with the attributes:
        | attribute       | value       |
        | jr2.gate.name   | humanReview |
        | jr2.gate.answer | approve     |
        | jr2.gate.via    | token       |
      And no span of the run holds the text "instance"

  Rule: a dispatch has its Effect's span, and the run that it started links to it

    Scenario: the dispatched run's root span links to the dispatcher's Effect
      Given a fresh instance
      And the instance also has the "intake" workflow
      And the instance also has the "dispatcher" workflow
      And the instance sends its traces to a collector of this scenario
      And the orchestrator is serving
      When the dispatcher starts with '{"target":"wait","subject":"ticket-9"}'
      And the dispatched run's "finish" Gate takes the note "shipped"
      Then the dispatcher settles "done" with the outcome "settled"
      And the collector gets the span "effect dispatch" of the dispatcher, under its root span
      And the root span of the dispatched run links to the dispatcher's span "effect dispatch"

  Rule: a bucket line of a histogram names the trace of its last value

    Scenario: the scrape's exemplar names the run's trace
      Given a fresh instance
      And the instance sends its traces to a collector of this scenario
      And the orchestrator is serving
      When I run "ping" with message "hi"
      Then the collector gets the root span "run ping" of the run, with the attributes:
        | attribute      | value |
        | jr2.run.status | done  |
      And a scrape of the metrics port has a "jr2_run_duration_seconds" bucket line of "ping" whose exemplar names the run's trace

  Rule: a send never holds a run

    Scenario: an endpoint that never answers does not hold a run
      Given a fresh instance
      And the instance sends its traces to a collector of this scenario that never answers
      And the orchestrator is serving
      When I run "ping" with message "hi"
      Then the collector holds a send that it does not answer
      When I run "ping" with message "hi" and time it
      Then the timed run ended "done" in less than 5 seconds

  Rule: a publish that removes the endpoint stops the spans

    Scenario: after a publish with no endpoint, a new run sends nothing
      Given a fresh instance
      And the instance sends its traces to a collector of this scenario
      And the orchestrator is serving
      When I run "ping" with message "hi"
      Then the collector gets the root span "run ping" of the run, with the attributes:
        | attribute      | value |
        | jr2.run.status | done  |
      When I publish the instance's config with no traces endpoint
      And I run "ping" with message "hi"
      Then the collector gets no span of the run
