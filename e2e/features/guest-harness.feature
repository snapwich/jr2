@kind
Feature: an Agent whose guest harness is Claude Code works in a real Sandbox on kind
  ADR-0086. An Agent can name a guest harness, and Claude Code is the first. The REAL `claude`
  2.1.346 runs in the Sandbox, from the Sandbox Image (`kind-instance/images/claude-code`), in the
  Turn's Worktree. The stock Harness in the Workspace's Custodian drives it with the Agent SDK over
  the guest agent's stream: the Menu is an SDK MCP server in the Harness, and Claude Code asks the
  Harness before each call. `claude` calls its model at `model.jr2.internal`, where `proxy` takes a
  token of the Turn, puts the key on, and counts what the Turn spends.

  The ONLY thing faked is the model (ADR-0038): a scripted Anthropic Messages model that the World
  serves from the host, over HTTPS, by the name of the `anthropic` Service of the scenario's
  namespace (`lib/fake-anthropic.ts`). The kind instance moves pi's catalog provider `anthropic`
  there (`harness.catalog`, ADR-0059), so pi's catalog prices each Turn, and `ANTHROPIC_API_KEY` is a
  Held secret bound to that name. A request of the Turn's conversation offers the Menu, and the model
  holds it until a step answers it with a call: "the Claude Code Agent calls X" is that answer. The
  model answers each other request at once: `jr2 up`'s preflight of each converge, and each request
  of Claude Code's own beside the conversation (it sends none with the variables that the Harness
  sets, claude 2.1.346).

  The run of this file is part of `just e2e-kind`, in the `kind` profile. It has no `@kvm` or
  `@nokvm` tag, so the `kind-nokvm` profile runs it too: a guest harness works at each Level of a
  kernel of its own (ADR-0089).

  Rule: a Turn of Claude Code ends at its pick, and its Settlement has what proxy counted
    ADR-0086, ADR-0024, ADR-0059. The model's call of a Menu tool reaches the Machine, the
    PostToolBatch hook stops `claude` at the step boundary, and the Turn withdraws its token. The
    Settlement's usage is `proxy`'s count of each answer that came on the token, priced from pi's
    catalog, and not the count that the stream from the Sandbox gives.

    Scenario: the scripted model picks, the Machine moves, and the Settlement has the tokens of each answer
      Given the kind instance is serving
      When I start the "guest-claude" workflow detached
      Then the run's Sandbox becomes Ready
      And the scripted Anthropic model holds a request of the Agent's Turn that offers "finish"
      When the Claude Code Agent calls "finish" with summary "ok"
      Then the run's body is in "parked"
      And the Harness reports 1 of the Agent's turns settled as "ended"
      And the Settlement of the Agent's Turn has the tokens of each answer of the scripted Anthropic model
      And the Harness printed the Turn as one of claude-code "2.1.346" on "claude-sonnet-5-5"

  Rule: a run that ends at the pick of Claude Code does not wait on the claude of a Sandbox that is gone
    ADR-0086, ADR-0021, ADR-0084. The pick ends the run, so the Sandbox goes while `claude` still
    exits. The Harness knows that the guest agent's connection is over, waits for no exit of a process
    in it, and the Custodian's pod goes at once.

    Scenario: the scripted model picks, the run ends, and the Harness of the Custodian stops at once
      Given the kind instance is serving
      When I start the "guest-claude-ends" workflow detached
      Then the run's Sandbox becomes Ready
      And the scripted Anthropic model holds a request of the Agent's Turn that offers "finish"
      When the Claude Code Agent calls "finish" with summary "ok" while the Harness's log is followed
      Then the run is done
      And the Harness stopped within 5 s of its drain, and lost no process

  Rule: Claude Code's own tools run in the Sandbox, in the Turn's Worktree
    ADR-0086, ADR-0057. `claude` runs in the Turn's Worktree, so its `Bash` works there: a relative
    path names a file of the Worktree. The tool does not cross to the Custodian.

    Scenario: the scripted model runs Bash with a relative path, and the file is in the Worktree
      Given the kind instance is serving
      When I start the "guest-claude" workflow detached
      Then the run's Sandbox becomes Ready
      And the scripted Anthropic model holds a request of the Agent's Turn that offers "finish"
      When the Claude Code Agent runs "printf 'claude-bash-ok\n' > claude-bash.txt && pwd" with its Bash tool
      Then the next request of the Agent's Turn holds the result "/work/app/feat-e2e-guest"
      And the file "/work/app/feat-e2e-guest/claude-bash.txt" in the Sandbox holds "claude-bash-ok"
      When the Claude Code Agent calls "finish" with summary "ok"
      Then the run's body is in "parked"

  Rule: a Read of a large file does not fail the Turn
    ADR-0086. `claude` prints a tool result as one line of its stdout, and that line holds the result
    two times: a Read of a PDF of 13 MB is a line of about 35 MB. The Harness reads no tool result
    from the stream, so its filter keeps no string of more than 4 MiB, and the Turn goes on. The model
    gets the whole file: `claude` sends it through `proxy`.

    Scenario: the scripted model reads a PDF of 13 MB with Read, and the Turn ends at its pick
      Given the kind instance is serving
      When I start the "guest-claude" workflow detached
      Then the run's Sandbox becomes Ready
      And the scripted Anthropic model holds a request of the Agent's Turn that offers "finish"
      When the Claude Code Agent makes a PDF of 13 MB at "large.pdf" with its Bash tool
      Then the next request of the Agent's Turn holds the result "made-the-pdf"
      When the Claude Code Agent reads "/work/app/feat-e2e-guest/large.pdf" with its Read tool
      Then the next request of the Agent's Turn holds the result "PDF file read"
      And that request of the Agent's Turn has more than 17 MB
      When the Claude Code Agent calls "finish" with summary "ok"
      Then the run's body is in "parked"
      And the Harness reports 1 of the Agent's turns settled as "ended"

  Rule: the token of a Turn lets Workspace code spend only what the Turn admits, and only while the Turn is open
    ADR-0086's Consequences, ADR-0059. Workspace code can read the token from the env of `claude`,
    and spend it while the Turn is open. `proxy` refuses it for a model that the Turn did not admit,
    for each path but `/v1/messages` and `/v1/messages/count_tokens`, and for a server tool: one that
    reaches the network past the Egress list (the scenario sends `web_search`), or one that runs code
    on the provider's servers. When the Turn ended, it refuses the token for each call: the Turn
    withdrew it.

    Scenario: Workspace code with the token is refused past the Turn's models, paths and tools, and after the Turn
      Given the kind instance is serving
      When I start the "guest-claude" workflow detached
      Then the run's Sandbox becomes Ready
      And the scripted Anthropic model holds a request of the Agent's Turn that offers "finish"
      When Workspace code reads the Turn's token from the environment of claude, and calls the model with it
      Then the token is live for a model of the Turn
      And the Custodian refused the token for a model the Turn did not admit, for another path and for a server tool
      When the Claude Code Agent calls "finish" with summary "ok"
      Then the run's body is in "parked"
      And the Harness reports 1 of the Agent's turns settled as "ended"
      When Workspace code calls the model with the token of the Turn that ended
      Then the Custodian refused the token as not live
      And the scripted Anthropic model received no request that the Custodian refused

  Rule: a claude that ends in the middle of a Turn is resumed once, with the text that the machine restarted
    ADR-0086, ADR-0061, ADR-0016. The token stays for the resume. The resumed `claude` reads the
    restart text, and the Turn ends at its pick, as any Turn does.

    Scenario: claude is killed while the model writes its answer, and the resumed claude picks
      Given the kind instance is serving
      When I start the "guest-claude" workflow detached
      Then the run's Sandbox becomes Ready
      And the scripted Anthropic model holds a request of the Agent's Turn that offers "finish"
      When claude is killed in the Sandbox while its request is held
      Then the scripted Anthropic model holds a request of the resumed claude, with the text that the machine restarted
      And the Harness logged that claude ended in the middle of the Turn
      When the Claude Code Agent calls "finish" with summary "ok"
      Then the run's body is in "parked"
      And the Harness reports 1 of the Agent's turns settled as "ended"

  Rule: an Agent whose Sandbox Image has no claude faults before a token is made
    ADR-0086. The first Turn of a guest harness in a Sandbox runs `claude --version` through the
    guest agent. With no program, the Submission fails with a text that names the range, and the
    model gets no request.

    Scenario: the Claude Code Agent on the default Sandbox Image faults with the range of claude
      Given the kind instance is serving
      When I start the "guest-noclaude" workflow detached
      Then the run failed, and its fault says that the Sandbox Image has no claude
      And the scripted Anthropic model got no request after the converge

  Rule: the next Turn resumes the session from the Custodian's copy when its file is gone from the Sandbox
    ADR-0086, ADR-0061. Claude Code keeps its session in the Sandbox, under HOME, and the Harness
    copies the session's file into the Custodian at the end of each Turn, after `claude` exited. On
    this Sandbox Image, HOME is an emptyDir volume of the pod, so a new pod of the Sandbox loses the
    file; the step deletes it to cause that loss. The next Turn puts the copy back, and the model
    reads the earlier Turns.

    Scenario: the session file is deleted between two Turns, and the second Turn holds the first Turn's messages
      Given the kind instance is serving
      When I start the "guest-claude-twice" workflow detached
      Then the run's Sandbox becomes Ready
      And the scripted Anthropic model holds a request of the Agent's Turn that offers "finish"
      When the Claude Code Agent calls "finish" with summary "ok"
      Then the run's body is in "resting"
      And the Harness reports 1 of the Agent's turns settled as "ended"
      And the Harness copied the session of Claude Code into the Custodian
      When the session file of Claude Code is deleted in the Sandbox
      And I send "go" to the Gate
      Then the scripted Anthropic model holds a request that offers "ship" and holds the first Turn's messages
      When the Claude Code Agent calls "ship" with summary "shipped"
      Then the run's body is in "parked"
      And the Harness reports 2 of the Agent's turns settled as "ended"
