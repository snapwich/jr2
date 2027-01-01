Feature: A Workflow has a Script and a Query, and a person sees what each one does before it runs
  ADR-0090. A Script starts programs in the Sandbox, and a Query makes calls that read. Each function runs in a pod of its
  own, so a run of one needs a cluster, and the @kind tier holds those claims. `jr2 check` prints the lines that `jr2 up`
  prints before it converges, and the server loads the same Machines.

  Rule: jr2 check prints where a Script starts its programs, and what a Query reaches

    Scenario: the hosts, the secrets, and a call that only the author says is a read
      Given a fresh instance
      And the instance's mcp block declares no server
      And the instance also has the "verified" workflow
      And the instance also has the "counted" workflow
      When I check the instance
      Then the check passes
      And the check prints the lines:
        | head: script — 3600s, in a script pod, its programs in the Sandbox of the Workspace of the Workflow, idempotent |
        | verify: script — 600s, in a script pod, its programs in a Command pod of the Workspace of the Workflow, pinned, no secret |
        | count: query — 600s, in a query pod, GET, POST to notes.test, search.test, secrets "NOTES_TOKEN" |
        | count.search: http POST to search.test, reads: true, no secret — the function chooses the body of this POST: give it a token that can only read |
        | functions: ready script pods: 1 for the Instance's own nodes (functions.readyScriptPods, ADR-0052) |

  Rule: an Orchestrator with no cluster runs no function, and the state hears why

    Scenario: the state of a Query takes onError
      Given a fresh instance
      And the instance's mcp block declares no server
      And the instance also has the "verified" workflow
      And the instance also has the "counted" workflow
      And the orchestrator is serving
      When I run "counted" to its end
      Then stdout is the terminal status "done" with output '{"said":"query \\"count\\": this Orchestrator has no cluster, and a function runs in a pod of its own (ADR-0090)"}'
      And the command exits 0
