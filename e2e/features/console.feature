@console
Feature: The Console in a real browser
  The browser tier (ADR-0010 as amended): a real Chromium, driven by playwright in library form,
  against the same per-scenario orchestrator fixture every other Rule uses — host-booted, no
  docker except for the login's issuer (@dex). Black-box like the rest of the suite, one band up:
  steps assert what a READER sees in the served page, never the page's internals. Tagged @console
  and excluded from the default profile exactly like @kind, because this tier needs a browser
  binary the everyday gate must not.

  Rule: tokenless, the Console is exactly today's observer
    ADR-0014/0032: the page as served is the open band — structure and observation, no credential
    in the bytes, and no control surface to even decline.

    Scenario: the shell loads, the diagram renders, and no control shows
      Given a fresh instance
      And the orchestrator is serving
      When I open the Console at "/workflows/ping"
      Then the diagram shows the state "responding"
      And the Console offers no start button
      And the Console offers no Attention tab

  Rule: the Instance token unlocks control, and a bad one does not
    ADR-0032: control is earned per tab. The token is validated with `GET /whoami`; "live"
    reveals what its scopes allow, anything else leaves the page exactly the observer it was.

    Background:
      Given a fresh instance
      And the orchestrator is serving

    Scenario: entering the Instance token reveals the control surface
      When I open the Console at "/"
      And I enter the Instance token
      Then the token badge reads "live"
      And the Console offers a start button for "ping"

    Scenario: a wrong token reads invalid and stays observer
      When I open the Console at "/"
      And I enter the token "not-the-token"
      Then the token badge reads "invalid"
      And the Console offers no start button

  Rule: a declared input schema becomes the start-run form
    ADR-0033: the machine declares what a run of it is started with; the Console renders that
    declaration as typed fields and the started run announces itself in the rail.

    Scenario: start a run from the schema-driven form
      Given a fresh instance
      And the instance also has the "intake" workflow
      And the orchestrator is serving
      When I open the Console at "/workflows/intake"
      And I enter the Instance token
      And I open the start form for "intake"
      Then the start form offers a typed "subject" field
      When I submit the start form with "subject" set to "triage the queue"
      Then the rail lists a run of "intake"

    Scenario: a run with a title shows it in the rail and above the graph, and the title finds it
      ADR-0009: who starts a run can give it a title. It needs `read`, as the run's input does.
      Given a fresh instance
      And the instance also has the "intake" workflow
      And the orchestrator is serving
      When I open the Console at "/workflows/intake"
      And I enter the Instance token
      And I open the start form for "intake"
      And I give the run the title "Triage the queue, 100%"
      And I submit the start form with "subject" set to "the queue"
      Then the rail shows the title "Triage the queue, 100%"
      And the title "Triage the queue, 100%" shows above the graph
      When I click "all runs of intake" in the rail
      And I find the runs with "QUEUE, 100%"
      Then the Runs page has 1 run
      When I find the runs with "no such title"
      Then the Runs page has 0 runs
      When I sign out
      Then no title shows

  Rule: an open gate gathers as a card, and delivering it moves the run
    ADR-0032: the gate inbox is frame-triggered — a card is a re-fetched fact, and its emptying
    is the SERVER's next answer, never bookkeeping the page did after a delivery.

    Scenario: approve a parked run through its gate card
      Given a fresh instance
      And the instance also has the "review" workflow
      And the orchestrator is serving
      And I start the "review" workflow against the stub harness
      And the agent calls "request_review" with summary "PR up"
      When I open the Console at "/workflows/review"
      And I enter the Instance token
      Then the Attention drawer shows a gate card for "review-1"
      When I send "approve" from the gate card
      Then the rail shows the run as "done"
      And the gate inbox reads empty

  Rule: the fold icon folds a child subgraph; the box body only selects
    The ⊞/⊟ icon owns folding; a click anywhere on the box body draws the selected outline and
    nothing else — a reader inspecting a subgraph never collapses it under their own cursor.

    Scenario: clicking the body selects; clicking the icon folds
      Given a fresh instance
      And the instance also has the "workspaced" workflow
      And the orchestrator is serving
      When I open the Console at "/workflows/workspaced"
      Then the diagram shows a child-machine subgraph with states inside
      When I fit the diagram to the page
      And I click the child-machine box body
      Then the child-machine box is selected and still unfolded
      When I click the child-machine fold icon
      Then the child-machine subgraph is folded shut

  Rule: the Machine's seats say who may send what, per state
    ADR-0015: the load walk computes each party's seat, the Machine's doc carries it, and the
    Console shows it beside the diagram — the same lines `jr2 up` prints. Structure, so tokenless.

    Scenario: the review workflow shows its Agent's seat and its Gate's
      Given a fresh instance
      And the instance also has the "review" workflow
      And the orchestrator is serving
      When I open the Console at "/workflows/review"
      And I open the Machine tab
      Then the seats show "review.working" as "agent:coder" sending "request_review"
      And the seats show "review.humanReview" as "gate" sending "approve"

  Rule: the Machine tab says what each state is for, and where it goes
    ADR-0032: the author's `description` of a state and of a transition is in the Machine's doc. The
    Machine tab lists each state with its description, and a click on a box of the graph shows that
    state: what it runs, and where each of its transitions goes and why. Structure, so tokenless.

    Scenario: a click on a state shows its description and its transitions
      Given a fresh instance
      And the instance also has the "review" workflow
      And the orchestrator is serving
      When I open the Console at "/workflows/review"
      And I open the Machine tab
      Then the Machine tab says of the state "humanReview" "A person reads the summary and decides."
      When I click the state "working"
      Then the Machine tab shows the state "working"
      And the Machine tab shows "The coder says that the work is complete."
      When I go to the state "humanReview" from the Machine tab
      Then the Machine tab shows the state "humanReview"
      And the Machine tab shows "A person reads the summary and decides."

    Scenario: an Effect that is no Script is a step of the run, and of its state
      Given a fresh instance
      And the instance also has the "intake" workflow
      And the instance also has the "dispatcher" workflow
      And the orchestrator is serving
      And the dispatcher starts with '{"target":"intake","subject":"from a watcher"}'
      When I open the Console at "/workflows/dispatcher"
      And I enter the Instance token
      And I select that run in the rail
      And I open the Activity tab
      Then the Activity tab has the step "intake" that ended "started"
      When I open the Machine tab
      And I go to the state "intake" from the list of the states
      Then the Machine tab has the step "intake" that ended "started"

    Scenario: a Query shows its calls to each reader, and its code to one with the token
      Given a fresh instance
      And the instance's mcp block declares no server
      And the instance also has the "counted" workflow
      And the orchestrator is serving
      When I open the Console at "/workflows/counted"
      And I open the Machine tab
      And I go to the state "counting" from the list of the states
      Then the Machine tab shows "search: POST https://search.test"
      And the Machine tab shows no code
      When I enter the Instance token
      Then the Machine tab has the code of "workflows/counted.ts", with the line "await calls.search({ text: "

  Rule: the page shows only what the Caller's scopes allow
    ADR-0032, ADR-0078: the page asks `GET /whoami` what its credential may do, and renders a
    control only where a scope opens it. A token that may answer one Workflow gets that Workflow's
    Gate cards and no start button. The nav names who the page acts as.

    Scenario: a token that may only answer sees the Gate card and no start button
      Given a fresh instance
      And the instance also has the "review" workflow
      And the instance declares the Caller token "approver" that may answer "review"
      And the orchestrator is serving
      And I start the "review" workflow against the stub harness
      And the agent calls "request_review" with summary "PR up"
      When I open the Console at "/workflows/review"
      And I enter the Caller token "approver"
      Then the Console acts as "token/approver"
      And the Attention drawer shows a gate card for "review-1"
      And the Console offers no start button

  Rule: a person logs in at the Instance's issuer
    ADR-0032, ADR-0078: the Console logs a person in with OIDC (the code flow with PKCE, as a
    public client) against an issuer the config offers a login at, and sends the JWT as it sends a
    typed token. The scopes come from the person's groups. Dex runs in a container, so this
    scenario also needs docker.

    @dex
    Scenario: a login gives the page the person's scopes, and signing out gives them back
      Given a fresh instance
      And a Dex issuer is running
      And the instance offers a login at that issuer, where the group "authors" may start, answer and read every Workflow
      And the orchestrator is serving
      When I open the Console at "/workflows/ping"
      And I log in at the issuer
      Then the Console acts as "kilgore@kilgore.trout"
      And the token badge reads "live"
      And the address is "/workflows/ping"
      And the Console offers a start button for "ping"
      When I sign out
      Then the Console offers no start button

  Rule: the inbox is the Gates that GET /gates gives this Caller, each with when it opened
    ADR-0011, ADR-0032, ADR-0078: the Gate cards come from the Gate inbox, so a Caller whose
    `answer` scope names one Gate of a Workflow sees that Gate's card and no other.

    Scenario: a token that may answer the legal Gate sees its card, and not the security Gate's
      Given a fresh instance
      And the instance also has the "signoff" workflow
      And the instance declares the Caller token "legal" with scopes '{"answer": [{"workflow": "signoff", "gates": ["legal"]}], "read": ["signoff"]}'
      And the orchestrator is serving
      And I start the "signoff" workflow detached
      When I open the Console at "/workflows/signoff"
      And I enter the Caller token "legal"
      Then the Attention drawer shows a gate card for "L-1"
      And the gate card for "L-1" says when it opened
      And the Attention drawer shows no gate card for "S-1"

  Rule: the rail lists a few runs of the selected Workflow, and the Runs page lists each one
    ADR-0032: with `read`, the rail shows the runs that matter now, live and ended, and a link to the
    Runs page. The Runs page finds a run by its state, its time and its ID, and its filter is in the
    address.

    Scenario: a run that ended is listed as ended, with its status
      Given a fresh instance
      And the orchestrator is serving
      And I run "ping" with message "hi"
      When I open the Console at "/workflows/ping"
      And I enter the Instance token
      Then the rail lists that ended run of "ping"
      And the rail shows the run as "done"

    Scenario: the rail's link opens the Runs page, which a filter makes shorter, and a run opens from it
      Given a fresh instance
      And the instance also has the "review" workflow
      And the orchestrator is serving
      And I start the "review" workflow against the stub harness
      And the agent calls "request_review" with summary "PR up"
      When I open the Console at "/workflows/review"
      And I enter the Instance token
      And I click "all runs of review" in the rail
      Then the address of the page is "/workflows/review/runs"
      And the Runs page lists that run under "live" as "waits"
      When I filter the runs by "Failed"
      Then the Runs page has 0 runs
      And the address of the page is "/workflows/review/runs?show=failed"
      When I filter the runs by "Waits for a person"
      And I find the runs that start with that run's ID
      Then the Runs page has 1 run
      When I open that run from the Runs page
      Then the address names that run
      When I go back
      Then the Runs page has 1 run

    Scenario: the Runs page of all the Workflows finds a run, and its Workflow is one of the filters
      Given a fresh instance
      And the instance also has the "review" workflow
      And the orchestrator is serving
      And I run "ping" with message "hi"
      And I start the "review" workflow against the stub harness
      When I open the Console at "/"
      And I enter the Instance token
      And I click "all runs ›" in the rail
      Then the address of the page is "/runs"
      And the Runs page has 2 runs
      When I select the runs of "ping"
      Then the address of the page is "/workflows/ping/runs"
      And the Runs page has 1 run
      When I select the runs of "all Workflows"
      Then the address of the page is "/runs"
      And the Runs page has 2 runs
      When I filter the runs by "Live"
      And I open that run from the Runs page
      Then the address names that run
      When I go back
      Then the address of the page is "/runs?show=live"
      And the Runs page has 1 run

    Scenario: Runs above the graph is the runs of all the Workflows, and Graph goes back
      Given a fresh instance
      And the instance also has the "review" workflow
      And the orchestrator is serving
      And I run "ping" with message "hi"
      And I start the "review" workflow against the stub harness
      When I open the Console at "/workflows/review"
      And I enter the Instance token
      And I click "Runs" above the graph
      Then the address of the page is "/runs"
      And the Runs page has 2 runs
      And the rail has no selected Workflow
      When I click "Graph" above the graph
      Then the address names that run

    Scenario: with no token, the rail links to the live runs only, and marks the link of the page that shows
      Given a fresh instance
      And the instance also has the "review" workflow
      And the orchestrator is serving
      And I start the "review" workflow against the stub harness
      When I open the Console at "/workflows/review"
      Then the rail lists a run of "review"
      And the rail has no link "all runs of review"
      When I click "all live runs" in the rail
      Then the address of the page is "/runs?show=live"
      And the Runs page has 1 run
      And the rail marks "all live runs" as the page that shows
      When I open the Console at "/workflows/review"
      And I enter the Instance token
      Then the rail has the link "all runs of review"

    Scenario: a link to the Runs page opens it on its filter, and a reader with no token sees the live runs
      Given a fresh instance
      And the orchestrator is serving
      And I run "ping" with message "hi"
      When I open the Console at "/workflows/ping/runs?show=incidents"
      Then the Console says "To see the runs that ended, and to filter, enter a token"
      When I enter the Instance token
      Then the Runs page has 0 runs
      When I filter the runs by "All"
      Then the Runs page lists that run under "today" as "done"

  Rule: the run page shows the run's record: its Usage, its Incidents and its Workspaces' figures
    ADR-0087: with `read`, the Run tab shows the Usage of the selected run: the sum, then each
    Agent with each model that it used. The stub Harness settles the swept Turn with the Usage
    that the scenario scripts. This tier has no Sandbox, so a Workspace's figures are proved in
    console-record.test.ts.

    Scenario: a run's Usage shows on the run page, by Agent and model
      Given a fresh instance
      And the instance also has the "review" workflow
      And the orchestrator is serving
      And the stub harness settles each swept Turn with 100 in, 10 out and a cost of 0.00045
      And I start the "review" workflow against the stub harness
      And the agent calls "request_review" with summary "PR up"
      When I open the Console at "/workflows/review"
      And I enter the Instance token
      And I select that run in the rail
      And I open the Run tab
      Then the Run tab shows the Usage:
        | Tokens     | 100 in, 10 out          |
        | Cache      | 0 read, 0 written       |
        | Cost       | $0.0005                 |
        | stub/model | 100 in, 10 out, $0.0005 |
      And the run bar shows "100 in, 10 out"

  Rule: the bottom drawer shows an Agent's conversation
    ADR-0023, ADR-0032: closed, the bottom drawer is a tab for each Agent slot of the selected run,
    with a dot while a Turn is open. Open, it shows the slot's kept conversation, and follows it.

    Scenario: the coder's tab opens its conversation, and a new entry appears in it
      Given a fresh instance
      And the instance also has the "review" workflow
      And the orchestrator signs its tokens with a key that this scenario holds
      And the orchestrator is serving
      And I start the "review" workflow against the stub harness in the pod "ws-review-0"
      And the Harness of pod "ws-review-0" sends the coder's entries:
        | kind   | text                     |
        | prompt | Do the work.             |
        | text   | I will add the greeting. |
      When I open the Console at "/workflows/review"
      And I enter the Instance token
      And I select that run in the rail
      Then the bottom drawer has a tab for "root/coder" with a live dot
      When I open the bottom drawer tab "root/coder"
      Then the conversation shows "I will add the greeting."
      When the Harness of pod "ws-review-0" sends the coder's entries:
        | kind | text           |
        | text | A second line. |
      Then the conversation shows "A second line."

  Rule: the address names what the page shows, and the graph opens an Agent's conversations
    ADR-0032: the address has the Workflow, the run and the conversation, so a person can send a
    link to it, and Back goes to what the page showed before. On the graph, the state that invokes
    an Agent has a mark with the number of conversations that the run has there, and a click on the
    mark opens them. A click on the rest of the box only selects the state.

    Background:
      Given a fresh instance
      And the instance also has the "review" workflow
      And the orchestrator signs its tokens with a key that this scenario holds
      And the orchestrator is serving
      And I start the "review" workflow against the stub harness in the pod "ws-review-0"
      And the Harness of pod "ws-review-0" sends the coder's entries:
        | kind   | text                     |
        | prompt | Do the work.             |
        | text   | I will add the greeting. |

    Scenario: a click on the mark of the Agent's state opens its conversation, and Back closes it
      When I open the Console at "/workflows/review"
      And I enter the Instance token
      And I select that run in the rail
      Then the address names that run
      When I click the state "working"
      Then the Machine tab shows the state "working"
      And the bottom drawer is closed
      When I click the "1 conversation" mark of the state "working"
      Then the conversation shows "I will add the greeting."
      And the address names that run and the conversation "root/coder"
      When I go back
      Then the bottom drawer is closed
      And the address names that run

    Scenario: a link to a conversation shows it when the reader has given a token
      When I open the Console at the address of that run and the conversation "root/coder"
      And I enter the Instance token
      Then the conversation shows "I will add the greeting."
      And the address names that run and the conversation "root/coder"

    Scenario: a link to a run that jr2 does not have says so
      When I open the Console at "/workflows/review/runs/no-such-run"
      And I enter the Instance token
      Then the Console says "jr2 has no run no-such-run of review"
