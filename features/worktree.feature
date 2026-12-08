@kind @worktree
Feature: Worktrees in a real pod

  Each way that a Machine uses a Worktree (ADR-0075), in a real Sandbox with the stock Harness in its
  Custodian, the real cut through the guest agent, the real fetch through `proxy` and the
  Instance's Repo cache (ADR-0053), and a real push remote. Only the model is scripted.

  Rule: each scenario runs to its end in a pod

    Scenario Outline: scenario <id>
      Given the seed's push remote trusts this scenario's keys
      And the kind instance is serving
      When the worktree scenario "<id>" runs
      Then the worktree scenario "<id>" held

      Examples:
        | id |
        | s1 |
        | s2 |
        | s3 |
        | s4 |
        | s5 |
        | s6 |
        | s7 |
        | s8 |
        | s8b |
        | s9 |
        | removed |

  Rule: a cut survives a kill and a dead remote

    A kill stops a cut in the middle: its folder and its admin entry exist, and the entry has no index yet.
    A kill of the cut's git in the Sandbox while it adds the Worktree and checks out its files makes the
    cut `refused`, and that refused cut changes nothing: no lock file of git stays in the Sandbox's clone,
    in the Repo cache's repository or in the remote, each of them passes `git fsck`, and a later cut of
    the same name is `ready` at the commit that the remote holds. A kill of the Harness in the Custodian
    sends the cut again under its id (ADR-0067, ADR-0075).
    A dead remote is a repository that is gone after the attach.

    Scenario Outline: <what>
      Given the kind instance is serving
      When the worktree scenario "<id>" runs
      Then the worktree scenario "<id>" held

      Examples:
        | id           | what                                                                                                      |
        | kill-cut     | a kill of the cut's git in its add, then the cut is refused and changes nothing, and a later cut is ready |
        | kill-harness | a kill of the Harness, then the cut goes again under its id                                               |
        | dead         | a dead remote, then a held name is cut `stale` and a new name is `refused`                                |
