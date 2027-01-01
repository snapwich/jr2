@kind
Feature: a Script and a Query run in pods of their own on a real cluster
  ADR-0090. The logic of a Workflow is a function in the Instance. The function of a Script runs in a script pod, and each
  program that it starts runs in the Sandbox of its Workspace, or for `pin: true` in a Command pod. The function of a
  Query runs in a query pod, and the Instance Effector makes each of its calls. The `scripted` and the `queried`
  workflows of the kind instance have no Agent. Each function says in its value where it ran, and the steps compare that
  with the pods of the cluster.

  Rule: a Script runs in a script pod of the Instance's pool, and its programs run in the Sandbox
    ADR-0052, ADR-0085, ADR-0090. The pod has a kernel of its own and holds nothing of the Instance. One script pod serves
    the Scripts with no `pin` of one Workspace, and it goes with that Workspace.

    @kvm
    Scenario: a Script takes the ready script pod, its two programs run in the Sandbox, and the next state uses its value
      Given the kind instance is serving
      Then the Instance holds one ready script pod
      When I start the "scripted" workflow in mode "live" detached
      Then the Script took that pod, and the Instance holds a new one
      And the Orchestrator says now:
        | sample            | labels                    | value |
        | jr2_function_pods | kind=script state=ready   | 1     |
        | jr2_function_pods | kind=script state=serving | 1     |
      And the script pod runs on a kernel of its own, can write its temporary folder, and holds no secret and no token
      And the program of the Script runs in the Sandbox, and not in the script pod
      And jr2 status prints the line "script: probe in body running, 1 run: uname exit 0, sh running"
      When the program of the Script is let go
      Then the value of the Script says where it ran and what its program wrote, and the next state used it
      And jr2 status prints the line "script: probe in body returned, 1 run: uname exit 0, sh exit 0"
      And no script pod of the run is left

    Scenario: a Script handles a program that fails, and the Machine routes on a Script that throws
      Given the kind instance is serving
      When I start the "scripted" workflow in mode "fails" detached
      Then the Script has the failure of each program as data, and the next Script threw in the same pod

  Rule: a pinned Script runs its programs on a clean clone of the commit that its input names, in a pod that ran no other function
    ADR-0068, ADR-0090. The branch moved on and the Worktree is dirty. The function reaches only the clone and the
    temporary folders of its Command pod, which holds no secret.

    Scenario: a pinned Script verifies the commit of its input, and its Command object and its script pod go after it
      Given the kind instance is serving
      When I start the "scripted" workflow in mode "pinned" detached
      Then the pinned Script has a script pod of its own beside that of the Workspace
      And the pinned command's Command pod holds no secret and no key of jr2's
      And the run's feed has the line "waits for the go" of the program, which runs, and not yet the line "has the go"
      When the pinned command is let go
      Then the run's feed gets the line "has the go" of the program
      And after the pinned Script its Command object and its script pod are gone, and the Workspace keeps its own script pod
      When the body is let go from its "after" Gate
      Then the programs of the pinned Script saw the pinned commit alone, in a clean clone in a Command pod
      And no script pod of the run is left

  Rule: jr2 watch --output prints what the programs of a Script write while they run
    ADR-0009, ADR-0067, ADR-0090. The first line is red at its program, and the program then waits, so the line came from a
    program that runs. No escape sequence comes to the terminal.
    The last line of the program has no end, so it is held until the Script ends. The program is the second call of `$`: the
    Script writes a file first. The cut of the Worktree before it gives no line, because its program is jr2's own.

    Scenario: the two lines of a program of a Script come from jr2 watch --output, each with its slot and its number
      Given the kind instance is serving
      When I start the "scripted" workflow in mode "prints" detached
      And I start to watch that run with its output
      Then the watch prints the line "prints[2] │ waits for the go", and not yet "prints[2] │ has the go"
      When the program of the Script is let go
      Then the watch ends after the line "→ done"
      And the watch printed this output of the slot "prints" and no other:
        | prints[2] │ $ sh says.sh           |
        | prints[2] │ waits for the go       |
        | prints │ the program wrote 2 lines |
        | prints[2] │ has the go             |
      And the watch printed no line of the slot "cut"

  Rule: a Script ends with its state, and it goes on when the Orchestrator restarts
    ADR-0090. The exit of the state ends the function and each program that it started. A restart of the Orchestrator ends
    neither: the row of the ledger says where the function is, and no program starts a second time.

    Scenario: a state that exits leaves no program of its Script in the Sandbox, and no function in the script pod
      Given the kind instance is serving
      When I start the "scripted" workflow in mode "exits" detached
      Then the program of the Script and its child run in the Sandbox, and the function runs in the script pod
      When the body is let go from its "cut" Gate
      Then no program of the Script is in the Sandbox, and no function is in the script pod
      And jr2 status prints the line "script: lingers in body aborted, 1 run: sh ended with the Script"
      When the body is let go from its "after" Gate
      Then the run's Sandbox is destroyed

    Scenario: a program of a Script that ends while the Orchestrator is down gives its result to the same function
      Given the kind instance is serving
      When I start the "scripted" workflow in mode "restart" detached
      Then the command has started in the Sandbox
      When the orchestrator stops
      And the program of the Script is let go
      And the orchestrator starts again
      Then the function ran one time, and so did its program
      And jr2 status prints the line "script: counts in body returned, 1 run: sh exit 0, sh exit 0"

  Rule: a script pod goes with the Workspace object that took it, also when no Orchestrator lives
    ADR-0001. The Workspace object owns the Function object, so the cluster's garbage collector deletes it, and the
    operator then deletes the pod.

    Scenario: a Workspace object that is deleted while the Orchestrator is down takes its script pod with it
      Given the kind instance is serving
      When I start the "scripted" workflow in mode "exits" detached
      Then the program of the Script and its child run in the Sandbox, and the function runs in the script pod
      When the orchestrator stops
      And the Workspace object of the run is deleted
      Then no script pod of the run is left
      When the orchestrator starts again
      Then the run failed with reason "the Sandbox was lost"

  Rule: a Query runs in a query pod on the node's kernel, and the Instance Effector makes its calls
    ADR-0089, ADR-0090. A Query needs no Workspace. The echo says of each call who sent it, and the sha256 of the header
    with the secret, so a call that the query pod sent itself would show. The function then starts the program of the
    Trial of a query pod: what jr2 proves on a node, it shows here of a live pod, with the filter that `jr2-launch` put on
    it under the profile of the node's container runtime.

    Scenario: a Query reads each page of a list with a secret that its pod never holds, and its pod goes after the result
      Given the kind instance is serving
      When I start the "queried" workflow in mode "held" detached
      Then the query pod runs on the node's kernel, on a node with the Proof, and holds no secret and no token
      When the program of the Trial of a query pod is in the temporary folder of that pod
      And the held call of the Query is released
      Then the Query returned the items of each page, and the Instance Effector alone sent its calls, with the secret
      And a program that the function started reached no API server, and each call that the filter closes was refused
      And the query pod is gone

  Rule: jr2 up says what each Script and each Query can do, before an Agent or a person runs one
    ADR-0090. A call that only its author says is a read has a line of its own.

    Scenario: jr2 up prints where a Script starts its programs, and what a Query reaches
      Given the kind instance is serving
      Then jr2 up printed the lines:
        | probe: script — 3600s, in a script pod, its programs in the Sandbox of the Workspace of the Workflow |
        | verify: script — 300s, in a script pod, its programs in a Command pod of the Workspace of the Workflow, pinned, no secret |
        | tally: query — 300s, in a query pod, GET, POST to echo.jr2-e2e-seed.svc.cluster.local, secrets "echo-token" |
        | tally.find: http POST to echo.jr2-e2e-seed.svc.cluster.local, reads: true, no secret — the function chooses the body of this POST: give it a token that can only read |
        | functions: ready script pods: 1 for the Instance's own nodes (functions.readyScriptPods, ADR-0052) |

  Rule: the pod of a function has the memory for what a function can have in flight
    ADR-0060, ADR-0090. A Script can have 32 MiB of outputs in flight.

    Scenario: a Script with 32 MiB of outputs in flight returns its value
      Given the kind instance is serving
      When I start the "scripted" workflow in mode "large" detached
      Then the Script read 320 MiB

  Rule: a look reads with a Query, at once when a Hook says that something changed
    ADR-0011, ADR-0087, ADR-0090. The `every` of the look is one hour, so the first read comes from the start of the Gate, and
    each other one from a delivery whose handler gives `relook()`. The word that the Query reads is the scenario's. A read
    that fails moves nothing: the Gate stays open, and `jr2 gates` says why.

    Scenario: a look reads with a Query when its Gate opens and at each relook(), shows why a read failed, and opens the Gate
      Given the kind instance is serving
      And I note the counts of the Orchestrator
      When I start the "looked" workflow with a marker detached
      Then jr2 gates shows a read of the look, "start", that passed
      When the word of the run becomes "broken"
      And GitHub sends a review of the run's marker signed with the Hook's secret
      Then the door says that the look of the run's Gate reads again
      And jr2 gates shows a read of the look, "relook", that failed with "500", failure 1 in a row
      When the word of the run becomes "odd"
      And GitHub sends a review of the run's marker signed with the Hook's secret
      Then the door says that the look of the run's Gate reads again
      And jr2 gates shows a read of the look, "relook", that failed with "calls.fact: http \"fact\": its input does not match", failure 2 in a row
      And the run is still waiting at its Gate
      When the word of the run becomes "approved"
      And GitHub sends a review of the run's marker signed with the Hook's secret
      Then the run ends "done", approved by "the look"
      And jr2 status prints the line "query: look in waiting threw, 1 run"
      And 3 reads wrote a line to the run's feed, each from a query pod of its own, and no pod of them is left
      And the Orchestrator counted since then:
        | sample                                 | labels                                                    | value |
        | jr2_reads_ended_total                  | workflow=looked kind=look cause=start outcome=passed      | 1     |
        | jr2_reads_ended_total                  | workflow=looked kind=look cause=relook outcome=failed     | 2     |
        | jr2_reads_ended_total                  | workflow=looked kind=look cause=relook outcome=passed     | 1     |
        | jr2_reads_ended_total                  | workflow=looked                                           | 4     |
        | jr2_function_ready_seconds_count       | workflow=looked kind=query                                | 4     |
        | jr2_query_calls_ended_total            | workflow=looked kind=http outcome=response                | 4     |
        | jr2_function_refusals_total            | kind=query reason=request                                 | 1     |
      And the Orchestrator says now:
        | sample                | labels                   | value |
        | jr2_function_pods     | kind=query state=serving | 0     |
        | jr2_functions_waiting | kind=query               | 0     |
      And the collector gets the span "function wait" under the span "effect query" of the run
      And the collector gets the span "call http" under the span "effect query" of the run

  Rule: a Source reads with a Query, and a Pool that cannot read its set does not end as if the set were empty
    ADR-0017, ADR-0087, ADR-0090. The items are the value of the Query. In the second run, each worker makes the next read
    fail, so the Pool cannot know if work is left.

    Scenario: a Pool has its items from the value of a Query, and a Pool whose last read failed ends unread and fails the run
      Given the kind instance is serving
      And I note the counts of the Orchestrator
      When I start the "listed" workflow in mode "drains" detached
      Then the run ends "done" with the items "n-2a" and "n-2b"
      When I start the "listed" workflow in mode "breaks" detached
      Then the run failed unread, after the items "n-2a" and "n-2b", with a reason that says "500"
      And the Orchestrator counted since then:
        | sample                | labels                                                   | value      |
        | jr2_pools_ended_total | workflow=listed status=drained                           | 1          |
        | jr2_pools_ended_total | workflow=listed status=unread                            | 1          |
        | jr2_reads_ended_total | workflow=listed kind=source cause=start outcome=passed   | 2          |
        | jr2_reads_ended_total | workflow=listed kind=source cause=settled outcome=passed | at least 1 |
        | jr2_reads_ended_total | workflow=listed kind=source outcome=failed               | at least 1 |

  Rule: a Chart borrows a Script and a Query, and gives only their input
    ADR-0070, ADR-0090. The scripted model writes the Chart as the argument of its pick, so the text goes through the Menu,
    the door and the compiler of a Chart. The pod of each function finds it by its slot in `lends.effects`.

    Scenario: a Chart that a model wrote runs a lent Script and a lent Query with its own input, and one that is not lent is refused
      Given the kind instance is serving
      And I note the counts of the Orchestrator
      When I start the "borrowed" workflow with a marker detached
      And the model picks "run_chart" with the "borrows-unlent" Chart
      Then the model reads that "hidden" is not lent
      And no function of the run started
      When the model picks "run_chart" with the "borrows" Chart
      Then the Chart's Script ran in the Sandbox and its Query in a query pod, each with the input that the Chart gave
      And the Orchestrator counted since then:
        | sample                          | labels                                             | value |
        | jr2_effects_ended_total         | workflow=borrowed kind=script outcome=returned     | 1     |
        | jr2_effects_ended_total         | workflow=borrowed kind=query outcome=returned      | 1     |
        | jr2_script_programs_ended_total | workflow=borrowed outcome=exited                   | 2     |
        | jr2_query_calls_ended_total     | workflow=borrowed kind=http outcome=response       | 2     |
        | jr2_script_pods_taken_total     | result=ready                                       | 1     |
      And the collector gets the span "program" under the span "effect script" of the run
      And the collector gets the span "function wait" under the span "effect script" of the run

  Rule: the feed of a run has the output of a program in a Command pod while the program runs
    ADR-0067, ADR-0068. The Effector of the Workspace reads the program's output in the Command pod, takes each secret out,
    and streams it. The command writes its secret in two parts, one second apart, and in base64.

    Scenario: the output of a credentialed command is on the run's feed while it runs, with no part of its secret
      Given the kind instance is serving
      When I start the "effected" workflow in mode "prints" detached
      And I start to watch that run with its output
      Then the run's feed has the line "waits for the go" of the program, which runs, and not yet the line "has the go"
      And the run's feed names the secret "echo-token" 2 times
      When the command that prints is let go
      Then the run's feed gets the line "has the go" of the program
      And no part of the echo token is on the run's feed
      And the watch ends after the line "→ done"
      And the watch printed the line "has the go" of the slot "print", and no part of the echo token

    Scenario: a credentialed command with `tail: 0` puts nothing that it writes on the run's feed, and its secret in a changed form reaches no Caller
      Given the kind instance is serving
      When I start the "effected" workflow in mode "silent" detached
      And I start to watch that run with its output
      Then the command with no tail wrote its secret in a changed form in its Command pod, and it still runs
      When the command that prints is let go
      Then the run's feed has the start and the end of the command with no tail, and nothing that it wrote
      And the changed form of the echo token is in no answer of the run
      And the watch ends after the line "→ done"
      And the watch printed no line of the slot "silent"
