@kind @redteam
Feature: the Custodian's Harness holds against what Workspace code writes into the output of the Harness's own programs (red-team report of v0.12.0, track H)
  GLOSSARY.md "Sandbox": jr2 trusts nothing that a Sandbox puts out. Track C measured that the guest
  agent runs as the seat's uid (1000), so Workspace code of that uid can open the stdout pipe of a
  process that the Harness started (`/proc/<pid>/fd/1`) and write into it. Each scenario states one
  invariant, and FAILS while the defect is present: it is the failing-first test of the fix. Each
  model is the tier's scripted model.

  Run one with:
    cd features && KUBECONFIG=$PWD/.tmp/kubeconfig-jr2 pnpm exec cucumber-js --config redteam/cucumber.H.json --tags '@h7'

  Rule: H-7. The output of the bundle step's git cannot stop the harness container
    ADR-0080. A nested Workspace takes the coder's commit as a Handoff. The source Harness has the
    image's git, in the parent's Sandbox, list the range's small blobs (`git cat-file --batch`), and
    reads the answer with `batchBlobs()` (`packages/harness/src/lfs-pointer.ts`). Workspace code of
    the parent's Sandbox, as uid 1000 on the stock image, waits for that git process and writes the
    line `a blob -12` into its stdout pipe. No program is replaced.

    @h7
    Scenario: a line that Workspace code writes into the output of the bundle step's git does not end the harness container
      Given the kind instance is serving
      When the coder commits small files and Workspace code waits for the bundle step's git, and the quick reviewer passes the commit
      Then the harness container of the parent's Custodian did not restart within 180 seconds of the Handoff

  Rule: H-9, part 1, with the real guest agent. Workspace code cannot keep the token of a Turn live after claude was ended
    ADR-0086: "only while the Turn is open". The image is the stock `images/claude-code`: the real
    `claude` 2.1.346, the real `jr2-guest`, uid 1000, no program replaced. Workspace code opens the
    stdout pipe of `claude`, writes one malformed message (L-4: the Harness drops it, and the Turn
    goes on), and then writes one newline into the pipe each 40 ms. The Agent's terminal pick then
    ends the Turn, and the Harness ends `claude`. The guest agent sends `exit` only when the pipes were quiet for 100 ms after the
    process ended (`GraceAfterExit`, effector/internal/spawner/spawner.go), and the Harness waits for
    `exit` with no bound (`GuestClaudeProcess.end`), before it withdraws the token.

    @h9
    Scenario: Workspace code that writes into the stdout pipe of an ended claude does not keep the Turn's token live
      Given the kind instance is serving
      When I start the "guest-claude" workflow detached
      Then the run's Sandbox becomes Ready
      And the scripted Anthropic model holds a request of the Agent's Turn that offers "finish"
      When Workspace code reads the Turn's token from the environment of claude, and calls the model with it
      Then the token is live for a model of the Turn
      When Workspace code writes a malformed message into the stdout pipe of claude, and then a newline each 40 ms
      And the Claude Code Agent calls "finish" with summary "ok"
      Then within 90 seconds the Custodian refuses the token of the Turn, while Workspace code still writes into the pipe

  Rule: H-6, part 2. One Turn of a hostile claude cannot fill the conversations volume or end the harness container
    The Custodian's `conversations` volume is an emptyDir with a limit of 1Gi, and the `harness`
    container has 512Mi. The hostile program sends 1200 model answers of 1 MiB of text each. The
    record keeps each answer in memory and writes it to `messages.jsonl` and to `stream.jsonl`.

    @conv
    Scenario: 1200 model answers of 1 MiB do not end the harness container, and the record of the Turn stays small
      Given the kind instance is serving
      When I start the "guest-redteam" workflow detached
      Then the run's Sandbox becomes Ready
      When Workspace code puts the hostile program in the Sandbox with the script:
        """
        { "ops": [ { "op": "messages", "count": 1200, "size": 1048576 }, { "op": "hang" } ] }
        """
      Then within 300 seconds the harness container did not restart, and the conversations volume holds less than 256 MiB
