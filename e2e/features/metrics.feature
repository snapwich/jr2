Feature: The Orchestrator serves its counts on a metrics port
  ADR-0087. The Orchestrator counts what it does and serves the counts as OpenMetrics text at
  `GET /metrics`, on a port of its own, with no token. The boot announces the URL (`metrics` on the
  announce line). A label value is a name that an author wrote in code or config, or a fixed word of
  jr2's: never a run id, an Instance ID or another name made at run time. With
  `metrics.serviceMonitor`, `jr2 up` writes a ServiceMonitor for a Prometheus Operator.

  There is no model here: the run admits its Agent against the stub Harness, which settles each
  swept Submission with the Usage that the scenario scripts. The `@kind` Rule converges a real
  Instance with the ServiceMonitors.

  Rule: a run's counts and its Usage are on the metrics port, by the names that an author wrote

    Scenario: a run with a scripted Usage ends, and the scrape has its counts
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
      When I scrape the metrics port
      Then the scrape is OpenMetrics text that ends with # EOF
      And the scrape counts 1 run of "guarded" started and 1 ended "done"
      And the scrape counts the Usage of "coder" on "stub/model" in "guarded": 100 input, 10 output and a cost of 0.00045
      And the scrape gives 0 runs of "ping", a Workflow that has not run
      And the scrape gives the Kit's version
      And no label value of the scrape names the run

  Rule: a Gate that waits is open on the scrape, and its answer is counted

    The `gate` label is the Gate's name that the Machine gives as a literal: the `intake` Workflow's
    Gate has the `gate` input `finish`, the name that `jr2 gates` prints and that a delivery
    addresses. A Gate with no literal `gate` input counts under its invoke id.

    Scenario: a Gate is open until its answer, and then the answer is counted
      Given a fresh instance
      And the instance also has the "intake" workflow
      And the orchestrator is serving
      When I start the "intake" workflow with input '{"subject": "x"}' detached
      Then the scrape has 1 open Gate "finish" of "intake"
      And no label value of the scrape names the run
      When I answer the Gate "finish" with "finish" and input '{"note": "ok"}'
      Then the run's status shows "done"
      And the scrape counts 1 answer of the Gate "finish" of "intake"
      And the scrape has 0 open Gates "finish" of "intake"
      And no label value of the scrape names the run

  Rule: each delivery at the Hook door is counted, by the Hook's name in the config

    A delivery to a name that the config does not have counts under `unknown`, never under the
    name that the sender wrote.

    Scenario: a delivery to a Hook and a delivery to a name of no Hook are counted
      Given a fresh instance
      And the instance also has the "forge" workflow
      And the instance declares a Hook for each verifier
      And the orchestrator is serving
      And I start the "forge" workflow for the pull request "https://gitlab.example.com/pr/7"
      And the run's status shows state "inReview"
      When GitLab sends the delivery "gl-1" that "ann" approved "https://gitlab.example.com/pr/7" to the Hook "gitlab"
      Then the outcome delivered "approve" to the run
      When GitLab sends the delivery "gl-2" that "ann" approved "https://gitlab.example.com/pr/7" to the Hook "nope"
      Then the door answers 404
      And the scrape counts 1 delivery to the Hook "gitlab" with the result "delivered"
      And the scrape counts 1 delivery to the Hook "unknown" with the result "not-declared"
      And no label value of the scrape is "nope"

  Rule: the metrics port is a port of its own, and answers from the boot

    Scenario: the API port has no /metrics
      Given a fresh instance
      And the orchestrator is serving
      Then the API port answers 404 for /metrics

    Scenario: the metrics port answers before a Workflow is published
      Given a fresh instance
      And the orchestrator boots with no Assembly published
      When I scrape the metrics port
      Then the scrape is OpenMetrics text that ends with # EOF
      And the scrape gives the Kit's version
      And the scrape has no count of a Workflow

  @kind
  Rule: with metrics.serviceMonitor, jr2 up writes the ServiceMonitors, and a scrape of the Service answers

    The CRD is the real one of a pinned prometheus-operator release (`fixtures/servicemonitor-crd.yaml`),
    so the API server refuses a field that a ServiceMonitor does not have. Only this scenario sets
    the option: `jr2 up` refuses it on a cluster with no CRD.

    @own-instance
    Scenario: the converge writes both ServiceMonitors, and the Service's metrics port serves the text
      Given the cluster has the ServiceMonitor CRD of the Prometheus Operator
      And the kind instance asks for ServiceMonitors
      And the kind instance is serving
      Then the Orchestrator's ServiceMonitor selects its Service and scrapes the port "metrics" at /metrics
      And the operator's ServiceMonitor is in jr2-system, with no label of the Instance
      And a scrape through a port-forward of the Orchestrator Service's metrics port gives the Kit's version
