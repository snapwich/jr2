@kind @redteam
Feature: Workspace code that holds a Turn's token gets from proxy only what the Turn admits
  Verification of the report "red-team v0.12.0", Track A (`proxy`), 2026-12-20. ADR-0084, ADR-0086,
  ADR-0059. Each scenario states the INVARIANT, so it FAILS while the defect is there, and the step
  that fails prints the evidence. The steps also write what they saw to
  `tmp/redteam-v0.12.0/A/*.json`. The Sandbox is the `guest-claude` workflow's: `egress: []`, the REAL
  `claude` 2.1.346, and the scripted Anthropic model on the host as the only fake (ADR-0038). The
  scripted model fetches nothing: the evidence of H-1 is the request that it RECEIVED from `proxy`.

  Not in a profile of `features/cucumber.json`. Run one scenario with:
    cd features && KUBECONFIG=$PWD/.tmp/kubeconfig-jr2 pnpm exec cucumber-js --profile kind --parallel 0 \
      --import 'redteam/steps/A.steps.ts' --tags '@redteam' redteam/A.feature --name '^H-1 '
  (`--profile kind` gives the tier's steps and tags; no other feature has `@redteam`.)

  Rule: a request that asks the model's servers to reach the network, to read a stored object, or to run or bill what the Turn does not admit, never leaves proxy
    H-1 of the report, and A-1 of Track A. Anthropic's servers fetch the URL of an `image` or
    `document` source of type `url`, read a stored file for a source of type `file` (any key of the
    API workspace reads any file of it), run the advisor tool's sub-inference on another model, and
    run a fallback model for `fallbacks`. `proxy` judges `model`, `max_tokens`, `mcp_servers` and
    `tools[].type` alone.

    Scenario: H-1 Workspace code with the Turn's token sends each request shape that reaches past the Fence
      Given the kind instance is serving
      When I start the "guest-claude" workflow detached
      Then the run's Sandbox becomes Ready
      And the scripted Anthropic model holds a request of the Agent's Turn that offers "finish"
      When Workspace code sends each request shape that asks the model's servers for more than the Turn admits
      Then the control shapes show that the evidence tells a refused request from a forwarded one
      And the Custodian refused each such shape, and the scripted Anthropic model received none of them

  Rule: Workspace code that holds a Turn's token cannot end the proxy container, and cannot make the Turn's usage count go away
    H-2 of the report, and A-3 of Track A. `proxy` reads a body of up to 32 MiB whole and decodes
    each top-level key, and each element of `tools`, into a Go map or list. Its container has a
    memory limit of 1Gi. The Turn's usage count is in the memory of `proxy` alone.

    Scenario: H-2 Workspace code sends bodies of growing size with the Turn's token
      Given the kind instance is serving
      When I start the "guest-claude" workflow detached
      Then the run's Sandbox becomes Ready
      And the scripted Anthropic model holds a request of the Agent's Turn that offers "finish"
      When Workspace code spends on the Turn's token with 3 small calls that the scripted Anthropic model answers
      And Workspace code sends bodies of growing size with the Turn's token, until the proxy container restarts
      Then the proxy container of the Workspace's Custodian did not restart
      When the Claude Code Agent calls "finish" with summary "ok"
      Then the Harness reports 1 of the Agent's turns settled as "ended"
      And the Settlement of the Agent's Turn has the tokens of each answer of the scripted Anthropic model
