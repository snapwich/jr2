@kind
Feature: a workspace() run drives a real Sandbox on kind
  ADR-0012: a Workspace is ALWAYS a real Sandbox — there is no stubbed workspace mode — so this is
  the one tier where the data plane is real: the Workspace object that the operator composes into
  agent-sandbox's Sandbox CR and the Sandbox's Custodian pod (ADR-0001), a Sandbox pod that runs the
  instance's own Sandbox Image with jr2's guest agent as its command (ADR-0037), a clone that the
  Sandbox makes over the network from the Instance's Repo cache (ADR-0051), a git Worktree inside
  the Sandbox, and the Harness in the Custodian that the body's Agent is admitted against.

  It is also the only tier where the AGENT is real in the way that matters (ADR-0013): the Harness
  originates its own tool calls. Since ADR-0038 it is the STOCK Harness — pi, the real Menu, the
  real Working tools, which run in the Sandbox through the guest agent — and the ONLY thing still faked is the model:
  a scripted OpenAI-compatible endpoint the World serves from the host, over HTTPS, by the name of a
  Service of the scenario's namespace, behind a key only the Custodian holds (ADR-0059). Since
  ADR-0084 a Sandbox's only network is the Fence: each connection and each lookup of the pod goes
  to the Custodian, outside the pod, and the instance's Egress list says what it may reach. "The Agent calls X" means that model now
  answers with a tool call; the wire, the container boundary, the Custodian and the tool call are
  all real. Which makes this tier a SECOND pi canary beside the conformance suite (ADR-0027): a pi
  bump can break it.

  This tier is opt-in (`@kind`, excluded from the default suite) because it needs infrastructure:
    just e2e-kind-up      # a kind cluster with no image in it; `jr2 up` installs the Fence's prerequisites
    just e2e-kind
  Bring-up is the product's own path (ADR-0010/0019/0038): each scenario runs `jr2 up` into a fresh
  namespace of the shared cluster, and that converge builds and loads every image it builds — the
  Kit images (the Orchestrator, the operator, the guest agent, the Repo cache, and the Custodian's
  `harness`, `proxy` and `effector`, among others) and the instance's own Sandbox Images
  (`images/default`, and `images/user` for the one workflow that seats a human) — then publishes the
  instance's Assembly to the running Orchestrator (ADR-0069). The pinned images that it deploys and
  never builds, agent-sandbox's among them, a node pulls itself. Nothing is instance-bound to the
  cluster itself.

  Rule: the wrapper provisions a real Sandbox, attaches the worktree, and destroys it on final

    Scenario: the body works in a real worktree, and its Sandbox is reaped when it finishes
      Given the kind instance is serving
      When I start the "sandboxed" workflow detached
      Then the run's Sandbox becomes Ready
      And the run's Sandbox has repo "app" checked out on branch "feat-e2e"
      When the Agent in the Sandbox calls "finish" with summary "ok"
      Then the run's status shows "done"
      And the run's body settled as "finished"
      And the run's Sandbox is destroyed
      # The Usage of the Turn's one answer, priced by the model's `rates`, is on the record after
      # the Sandbox is deleted: the delete waits for the read of the swept Submission (ADR-0087).
      And the run's Usage is already complete, with the rows:
        | agent | model        | in  | out | cost    | submissions |
        | coder | fake/model-x | 100 | 10  | 0.00045 | 1           |
      And `jr2 runs` gives the run a cost of 0.00045

  Rule: a per-run Repo passes the credentials fence or is refused
    ADR-0051. A bound slot is code the instance typechecked and deployed; a PER-RUN slot is a
    mapper over the door, so its url is run input — a ticket field — and otherwise a way to spend
    the cluster's credential against any host. `git.credentials` is the fence: the kind instance
    admits the seed's host by prefix and nothing else, so the same workflow either provisions a
    Sandbox that clones the Repo through the Instance's Repo cache or faults at attach naming the
    list.

    Scenario: a url no git.credentials entry admits is refused at attach, naming the fence
      Given the kind instance is serving
      When I start the "perrun" workflow with repo "https://github.com/nobody/x.git" detached
      Then the run faults mentioning "git.credentials"
      And no Sandbox was re-provisioned for the run
      And no Secret in the namespace has a last-applied-configuration annotation

    Scenario: an admitted url is cloned into the Instance's Repo cache, and jr2 status says so
      Given the kind instance is serving
      When I start the "perrun" workflow with repo "http://seed.jr2-e2e-seed.svc.cluster.local/app.git" detached
      Then the run's Sandbox becomes Ready
      And the run's Sandbox has repo "app" checked out on branch "feat-e2e"
      # The cache's own account, read the way a human reads it — the Sandbox's clone came through
      # the cache, which fetched the Repo from its remote first (ADR-0051, ADR-0053).
      And jr2 status reports repo "http://seed.jr2-e2e-seed.svc.cluster.local/app.git" in the Instance's Repo cache, fetched and served

  Rule: a fetch inside the pod reaches the remote's now
    ADR-0053. `origin` is the Repo's own https url, and the Sandbox's resolver answers its host
    with the Custodian. `proxy` sends a request for git's fetch service on the path of a Repo of its
    Workspace to the Instance's Repo cache, which fetches the Repo from its remote first and then
    answers. So the fetch crosses the Fence, `proxy`, the cache and a real remote — and every one of
    those is real only here. What it buys: a human pushes a fix, and the Agent's next `git fetch`
    has it, in seconds rather than at the next attach. A push from the Sandbox is refused with the
    reason: a Machine's `push` publishes a branch.

    The seed is WRITTEN to for the first time (lib/seed.ts), always on a branch of the pushing
    scenario's own: one repository is shared by every worker, so a scenario moves no ref another
    scenario's Sandbox has cloned.

    Scenario: a commit pushed a moment ago arrives on the next git fetch in the pod
      Given the kind instance is serving
      When I start the "sandboxed" workflow detached
      Then the run's Sandbox becomes Ready
      And the run's Sandbox has repo "app" checked out on branch "feat-e2e"
      When a commit is pushed to the seed on a branch of its own
      And the Sandbox fetches "origin" in repo "app"
      # NO polling: one fetch returned, and the ref is already there. A cache that only refreshed
      # on its interval would answer the same fetch with the objects it happened to hold, and pass
      # a polling version of this scenario five minutes later.
      Then the pushed commit is the head of that branch in repo "app"
      And the fetch cost seconds, not the cache's refresh interval
      # The fetch is the ask, read the way a human reads it: the cache's last remote fetch of the
      # Repo started no earlier than the fetch in the pod — a remote fetch that STARTED before the
      # ask does not answer it (ADR-0053).
      And the Instance's Repo cache fetched repo "http://seed.jr2-e2e-seed.svc.cluster.local/app.git" from its remote for that fetch

    Scenario: origin is the Repo's https url, and a push from the Sandbox is refused with the reason
      Given the kind instance is serving
      When I start the "sandboxed" workflow detached
      Then the run's Sandbox becomes Ready
      And the run's Sandbox has repo "app" checked out on branch "feat-e2e"
      # What `git remote -v` shows a human: the Repo's own https url, also for a Binding that
      # spells it http — never the cache key, which is a derived folder name (ADR-0051). A push
      # goes from a Machine's `push`, with the caller's own credential, never from the Sandbox
      # (ADR-0053, ADR-0067).
      Then origin in repo "app" is the https url "https://seed.jr2-e2e-seed.svc.cluster.local/app.git", and a push from the Sandbox is refused with the reason

    Scenario: the human's seat fetches the same way, from a read-only runtime
      Given the kind instance is serving
      # The one kind workflow that composes the third seat: a musl image with git, a numeric
      # non-root USER, no jr2 knowledge, and nothing injected into its process (ADR-0005).
      When I start the "seated" workflow detached
      Then the run's Sandbox becomes Ready
      And the run's Sandbox has repo "app" checked out on branch "feat-e2e"
      When a commit is pushed to the seed on a branch of its own
      # The fetch url and the trust bundle live in the SHARED `default/.git/config` and `/work`, so
      # this seat's git asks the Repo's own url through the Fence as the Agent's does (ADR-0053),
      # and lands the refs in the one worktree both seats mount.
      And the User Container fetches "origin" in repo "app"
      Then the pushed commit is the head of that branch in repo "app"
      And the User Container holds git-lfs, on a read-only "/opt/jr2"

  Rule: a live Sandbox survives an orchestrator restart, and the run re-attaches to it

    Scenario: restore re-attaches to the same Sandbox at the same endpoint
      Given the kind instance is serving
      When I start the "sandboxed" workflow detached
      Then the run's Sandbox becomes Ready
      When the orchestrator restarts
      # Same CR (never re-provisioned) at the same endpoint: the port-forward is derived from the
      # Sandbox name, so the endpoint persisted in the snapshot is still the one that works.
      Then the run's Sandbox is the same one, at the same endpoint
      # And the Agent still reaches its Machine: its Custodian's token outlives the process that
      # minted it, so a turn played after the restart still lands (ADR-0013).
      When the Agent in the Sandbox calls "finish" with summary "ok"
      Then the run's status shows "done"
      And the run's Sandbox is destroyed

  Rule: a command Effect runs in its Workspace's Sandbox, through the guest agent, at most once
    ADR-0067. `command(argv)` is an actor slot: the guest agent spawns argv[0] with no shell, as the
    Agent's user, in the Worktree its input names, and every outcome is output the Machine routes
    on. The `commanded` workflow has no Agent; its body's final output IS the command's output.

    Scenario: the exit code is output, and the Machine routes on it
      Given the kind instance is serving
      When I start the "commanded" workflow with input '{"mode":"exit","code":"3"}' detached
      Then the command exited with code 3
      And the command's stdout is "to stdout" and its stderr is "to stderr", each apart
      And the run's Sandbox is destroyed

    Scenario: an argument with shell metacharacters stays one argument
      Given the kind instance is serving
      When I start the "commanded" workflow with input '{"mode":"argv","text":"a; touch /tmp/pwned && echo $(id) | cat"}' detached
      Then the command received "a; touch /tmp/pwned && echo $(id) | cat" as one argument

    Scenario: the timeout kills the process group and settles as output
      Given the kind instance is serving
      When I start the "commanded" workflow with input '{"mode":"timeout"}' detached
      Then the run's body settled as "timeout"

    Scenario: an orchestrator restart in the middle of a command gives one run
      Given the kind instance is serving
      When I start the "commanded" workflow with input '{"mode":"restart"}' detached
      Then the run's body is in "restart"
      And the command has started in the Sandbox
      When the orchestrator restarts
      # The command counts its own runs in the Worktree and prints the count when it ends: a second
      # run would have appended a second mark before either printed.
      Then the command's tail is "x"

  Rule: an http Effect runs in the Instance Effector, which returns no form of a secret it holds
    ADR-0068. The kind instance's `echo-token` is an Effect secret: the `called` and `asked`
    workflows name it with `secret("echo-token")`, so `jr2 up` places it in the Instance Effector and
    in no other pod. The echo server in the seed namespace answers with every header and the url it
    received, each in the encodings the Effector scrubs, so what comes back is the scrubbing proof: the
    Bearer the Effector built, base64(user:password), the url with the secret in its path, a header
    it filled from the secret — each named, never the value — in the run's snapshot, its feed, and
    the answer the model reads. A step decodes every base64 and percent-encoded run it reads and
    looks for the value inside, so a leak of what the Effector built cannot pass as clean.

    Scenario: a Bearer call's echo comes back with the secret named, in every form
      Given the kind instance is serving
      When I start the "called" workflow in mode "bearer" detached
      Then the http Effect's answer is a response from the echo
      And no form of the echo token reached the run, and the answer names it "[secret:echo-token]"
      And the run's feed carries no form of the echo token

    Scenario: a secret in the url's path, in a Basic pair and in a header comes back named, in every form
      Given the kind instance is serving
      When I start the "called" workflow in mode "inpath" detached
      Then the http Effect's answer is a response from the echo
      And no form of the echo token reached the run, and the answer names it "[secret:echo-token]"

    Scenario: a path segment that climbs out of the definition's path is refused, and nothing is sent
      ADR-0067. The path segment is where an Agent's param reaches the url. The Effector refuses
      `../../admin`, also encoded: many servers decode a slash before they route. The echo counts each
      request of the run, so the one request that it got is the second call's, with a plain segment.
      Given the kind instance is serving
      When I start the "called" workflow in mode "climb" detached
      Then the call with the path segment "../../admin" is refused, and the echo got only the call with a plain one

    Scenario: a packaged Machine's Open secret, bound by the composer, reaches the echo and no Agent container
      ADR-0054. The `opensecret` workflow is a composer's file: it binds the packaged `notifier`'s
      `bearer(secret(open))` to `echo-token` with `customize()`. The Effect's Effector holds that
      secret. No place where an Agent's work runs holds any form of it — the run's Sandbox, its
      Workspace's Harness, or the Instance Harness, which is a container of the same pod as the
      Instance Effector — and the echo received it as the Bearer: the answer names it where the
      Authorization header carried the value.
      Given the kind instance is serving
      When I start the "opensecret" workflow in mode "bearer" detached
      Then the echo token is nowhere in the harness container of the Workspace's Custodian or in its Sandbox
      And the echo token is nowhere in the harness container of the Instance Custodian
      When the held Effect is released
      Then the http Effect's answer is a response from the echo
      And the echo received the bound secret as the Bearer in its Authorization header
      And no form of the echo token reached the run, and the answer names it "[secret:echo-token]"

    Scenario: the answer an Agent reads is scrubbed
      Given the kind instance is serving
      When I start the "asked" workflow detached
      And the model answers "call_echo" with no arguments
      Then the model was shown the echo's answer with the token named "[secret:echo-token]" and no form of its value
      When the model answers "advise" with summary "done"
      Then the run's status shows "done"

  Rule: an http Effect is sent once, across an orchestrator restart and a rollout of the Instance Custodian
    ADR-0068. The intent row names the placement, and a placement has one Effector: the Instance
    Effector is the `effector` container of the Instance Custodian, one pod of one replica. After an
    Orchestrator restart, the Orchestrator asks that Effector for the Effect's id and follows it. In
    a rollout, the old pod's Effector refuses a new start, finishes the Effect in flight and stays
    until its outcome is read, and a new start waits for the new Effector. The echo counts each
    request by the run's marker.

    Scenario: an orchestrator restart during the call gives one send
      Given the kind instance is serving
      When I start the "called" workflow in mode "slow" detached
      Then the echo has received the run's call
      When the orchestrator restarts while the Effect runs
      Then the http Effect's answer is a response from the echo
      And the echo received the run's call exactly once

    Scenario: a rollout of the Instance Custodian during the call gives one send, and the draining Effector answers it
      Given the kind instance is serving
      When I start the "called" workflow in mode "slow" detached
      Then the echo has received the run's call
      When the Instance Custodian rolls out
      Then the http Effect's answer is a response from the echo
      And the echo received the run's call exactly once
      And the Instance Custodian's rollout completes

  Rule: an Agent's MCP tools and an mcp Effect reach the server with the value, and the Harness holds only Stand-ins
    ADR-0079, ADR-0059. The fake MCP server runs on the host, over HTTPS under the tier's CA, and
    the kind config declares it two times, as `lookup-a` and `lookup-b`, each with its own key. It
    has a name, the `mcp` Service of the scenario's namespace, whose one endpoint is the host, so a
    Sandbox's Custodian intercepts that name, with a leaf for it, and the bound host needs no entry
    (ADR-0084).
    Both keys are bound to one host in one header, so the Custodian chooses each value by the
    Stand-in that a request carries. Every converge lists the tools from a check pod, through its
    Custodian, and holds each Agent's allowlist to the live list (ADR-0019). The `tooled` Agent, in a
    Sandbox, calls a tool of each server and then picks: an MCP call is not a pick. The
    `advisedtooled` Agent is Menu-only, and calls `lookup-b` from the Instance Harness, which all
    Menu-only Agents share (ADR-0031). The `mcpcalled` workflow's `mcp` Effect calls `lookup-a` from
    the Instance Effector, which holds its key as an Effect secret. The server records the
    Authorization header of every request, and refuses a request that has no value of a key.

    Scenario: the Agent calls a tool of each of two servers on one host, each with its own key, then picks
      Given the kind instance is serving
      Then the converge listed the tools of "lookup-a" and "lookup-b" from a check pod
      And the converge checked the model "fake/model-x" at the thinking level "low" from that check pod
      When I start the "tooled" workflow in mode "agent" detached
      Then the run's Sandbox becomes Ready
      And the Agent's bash finds no Stand-in in its env, because its workspace() grants no secret
      And the keys of "MCP_A_KEY" and "MCP_B_KEY" are nowhere in the harness container of the Workspace's Custodian or in its Sandbox
      When the Agent in the Sandbox calls the MCP tool "lookup" of "lookup-a" with query "alpha"
      Then the model was shown the tool result "lookup-ok:alpha"
      When the Agent in the Sandbox calls the MCP tool "lookup" of "lookup-b" with query "beta"
      Then the model was shown the tool result "lookup-ok:beta"
      And the model was offered the MCP tools after the Working tools and before the Menu
      When the Agent in the Sandbox calls "finish" with summary "looked up both"
      Then the run's body settled as "finished"
      And the fake MCP server got each call with its own server's key, and no request without a key

    Scenario: a Menu-only Agent on the Instance Harness calls the MCP tool with its server's key, then picks
      Given the kind instance is serving
      When I start the "advisedtooled" workflow detached
      Then the model was offered "advise" from the Menu and no Working tools
      When the model calls the MCP tool "lookup" of "lookup-b" with query "gamma"
      Then the model was shown the tool result "lookup-ok:gamma"
      When the model answers "advise" with summary "looked it up"
      Then the run's status shows "done"
      And the fake MCP server got the call of "lookup-b" with query "gamma" with that server's key
      And no Sandbox was provisioned for the run

    Scenario: an mcp Effect calls the server from the Instance Effector with the key
      Given the kind instance is serving
      When I start the "mcpcalled" workflow in mode "call" detached
      Then the mcp Effect's answer is the tool's result for the run's marker
      And the fake MCP server got the Effect's call with the key of "lookup-a", and no form of the key reached the run

    @own-instance
    Scenario: a converge whose Agent allowlists a tool the server does not list is refused
      Given the fake MCP server lists no tool "lookup"
      When I converge the kind instance
      Then the converge is refused, naming the tool "lookup" that "lookup-a" does not list

  Rule: a dispatch to another Orchestrator runs in the Instance Effector, with the key
    ADR-0071. A `dispatch` with a target runs in the Instance Effector, which holds the target's
    token as an Effect secret, sends the start to the target's door with the ledger row's id in the
    `jr2-dispatched-by` header, and with `wait` polls `GET /runs/<id>` until the run ends. The
    `dispatched` workflow's target is THIS Instance's Orchestrator, by its Service url and its
    Instance token, so the foreign path runs with no second cluster. Its callee is `called` in mode
    `slow`, which the echo holds 20 s and counts by the run's marker: an Orchestrator restart lands
    while both Effects run, and one start of the callee is one request at the echo.

    @own-instance
    Scenario: a dispatch to this Instance by url and token starts one run across an orchestrator restart
      Given this scenario's self-token is the Instance token
      And the kind instance is serving
      When I start the "dispatched" workflow in mode "slow" detached
      Then the echo has received the run's call
      And the dispatched run names its caller from another Instance
      When the orchestrator restarts while the Effect runs
      Then the dispatch settled with the dispatched run, which ended "done"
      And the echo received the run's call exactly once

  Rule: the Hook door's mac check and its follow-up run in the Instance Effector, and so do a look's read and a Source's read
    ADR-0068, ADR-0078, ADR-0011, ADR-0017. The kind instance declares two Hooks with a `mac` verifier: `forge`, of the
    `github` kind, and `chat`, Slack's protocol with a follow-up host the tier serves (`workflows/_chat.ts`). So
    `jr2 up` places their secrets in the Instance Effector alone and converges it for them; the Orchestrator sends the
    bytes and the signature, and the Effector answers "match" or "no match". The `hooked` workflow's Gate hears both
    Hooks, and its look reads the echo with an `http` Effect marked idempotent; the `sourced` workflow's Pool reads its
    set the same way. A click's follow-up is one `http` call with no secret, to the host that `jr2 up` wrote into the
    Effector's fence from the kind's `posts`: here a Service of the scenario's namespace whose endpoint is a server on
    the host, under the tier's CA.

    Scenario: a review signed with the Hook's secret answers the run's Gate, and one signed with another is refused
      Given the kind instance is serving
      Then jr2 up converged the Instance Effector for the Hooks "forge" and "chat"
      When I start the "hooked" workflow in mode "deliver" detached
      Then the run's Gate is open
      When GitHub sends a review of the run's marker signed with another secret
      Then the Hook door answers 401
      And the run is still waiting at its Gate
      When GitHub sends a review of the run's marker signed with the Hook's secret
      Then the door delivered the event to the run's Gate
      And the run ends "done", approved by "octocat"

    Scenario: a Gate's look reads through the Instance Effector and answers the Gate with no delivery
      Given the kind instance is serving
      When I start the "hooked" workflow in mode "look" detached
      Then the run ends "done", approved by "look"
      And the echo has received the run's call

    Scenario: a read Source reads through the Instance Effector, and its Pool drains
      Given the kind instance is serving
      When I start the "sourced" workflow with a marker detached
      Then the run ends "done" with the items "n-1" and "n-2"
      And the echo has received the run's call

    Scenario: a click on the chat Hook answers the Gate, and its follow-up leaves the Instance Effector once
      Given the kind instance is serving
      And the chat kind's follow-up host answers in the scenario's namespace
      When I start the "hooked" workflow in mode "deliver" detached
      Then the run's Gate is open
      When the chat Hook sends a click on the run's marker
      Then the Hook door answers 200
      And the run ends "done", approved by "U1"
      And the follow-up host received the Gate's reply for the run, once

  Rule: a token Hook's secret reaches the Orchestrator only as its digest, which the door compares a delivery's token with
    ADR-0078. The kind instance declares `lab`, of the `gitlab` kind, whose verifier is `token`. `jr2 up` writes the
    sha-256 of its secret into the Secret `jr2-hook-digests`, which the Orchestrator mounts; the Instance Effector does
    not hold it. A delivery with the right token answers the `hooked` workflow's Gate, and one with another token is
    refused with 401.

    Scenario: an approval with the Hook's token answers the run's Gate, and one with another token is refused
      Given the kind instance is serving
      Then jr2 up gave the Orchestrator only the digest of the Hook "lab"'s secret "GL_HOOK"
      When I start the "hooked" workflow in mode "deliver" detached
      Then the run's Gate is open
      When GitLab sends an approval of the run's marker with another token
      Then the Hook door answers 401
      And the run is still waiting at its Gate
      When GitLab sends an approval of the run's marker with the Hook's token
      Then the door delivered the event to the run's Gate
      And the run ends "done", approved by "ann"

  Rule: a file-body http runs in the Effector of the Workspace's Custodian, and a credentialed command in a Command pod
    ADR-0005, ADR-0067, ADR-0068. The `effected` workflow's body commits a file in the Sandbox, then
    runs an Effect that `jr2 up` placed with this Workspace: an `http` whose body is the file, to
    the echo with `bearer(secret("echo-bearer"))`, or a credentialed `command` whose env names
    `echo-token` by value and by `.path`. The Effector is the `effector` container of the
    Workspace's Custodian pod, outside every Sandbox, where no Workspace code runs: the Sandbox pod
    has no Effector and mounts nothing of it. The Effector holds each Effect secret as its value,
    and it reads the file through the Sandbox's guest agent. A credentialed command runs in a
    Command pod of its own, which holds only the secrets that the command names: it runs against
    the commit, so an uncommitted edit is never seen and the answer says `dirty`, and it can read
    no key of jr2's. Every string that comes back is scrubbed of each value the Effector holds.

    Scenario: an http whose body is a committed Worktree file sends it with the bearer that the Effector holds
      Given the kind instance is serving
      When I start the "effected" workflow in mode "file-body" detached
      Then the Workspace's Custodian pod has its Effector, and the Sandbox pod has none
      And the Effector holds the bearer's value, and no env and no file of the Sandbox holds it
      When the held Effect is released
      Then the file-body http's answer is a response from the echo, whose body is the committed file

    Scenario: a credentialed command reads its secret from env and from its file, and its output is scrubbed
      Given the kind instance is serving
      When I start the "effected" workflow in mode "env" detached
      Then the credentialed command read its secret from env and from its file, and its output names it

    Scenario: a credentialed command never sees an uncommitted edit, and says the tree was dirty
      Given the kind instance is serving
      When I start the "effected" workflow in mode "dirty" detached
      Then the credentialed command saw the commit and not the edit, and says dirty

    Scenario: a credentialed command cannot read the Effector's key, and its pod holds no secret that it does not name
      ADR-0068. The author's argv runs a script the Agent committed, which reads the Effector's key, from
      a child of its child, at the path where the Effector holds it. The command runs in a Command
      pod, which holds no key of jr2's: the read finds no file, and the answer, the feed and the
      kept conversations carry no form of the key. A second credentialed command of the same
      Workspace then holds its Command pod live, and no env and no file there holds the Effector's
      key or the bearer, which the command does not name.
      Given the kind instance is serving
      When I start the "effected" workflow in mode "key" detached
      Then the credentialed command's Command pod holds no key of jr2's and no secret that the command does not name
      And the credentialed command found no Effector's key to read, and the answer holds no form of it

    Scenario: a state that exits stops its credentialed command, and its process is gone from its Command pod
      ADR-0067, ADR-0068. The credentialed command sleeps beside a Gate. The Gate's answer exits the
      state; the Orchestrator sends the Effector a DELETE on the Effect's own path, and the Effector
      has the Command pod's guest agent end the command's process group. The body then waits on its
      next Gate, so the Workspace is live while the step reads the Command pod's processes.
      Given the kind instance is serving
      When I start the "effected" workflow in mode "stop" detached
      Then the credentialed command is running in its Command pod
      When the state that runs the credentialed command exits
      Then the credentialed command's process is gone from its Command pod

    Scenario: a file body is sent when its sha256 is the expected one, and refused with nothing sent when it is not
      ADR-0067. The `carried` workflow's file is built in the Sandbox, and the author's `sha256` is of
      the text that was approved. The Effector holds the whole file and compares before it sends a byte.
      So a file that changed after the approval does not go out.
      Given the kind instance is serving
      When I start the "carried" workflow in mode "upload" detached
      Then the approved file was sent with its sha256, and the changed file was refused with nothing sent

  Rule: what a command names decides what its Command pod holds: a pinned commit, or only its files
    ADR-0067, ADR-0068. A command with `pin: true` or with `files` runs in a Command pod, also when it
    names no secret. With `pin: true` the pod holds a clean clone of the commit that the input names.
    With `files` and no `pin` it holds only the files, and with `worktree: false` nothing of the
    Workspace. The Effector makes the sha256 of each `from` file from the bytes that it carries, and
    compares it with the expected one before the program starts. The guest agent of the pod fills a
    secret into a `text`, so the Orchestrator never has the value.

    Scenario: a pinned command with no secret runs on a clean clone of its commit, in a Command pod that holds no secret
      The branch has a later commit, and the Worktree has an edit and a new file. The command sees
      none of them. Its pod is read while the command waits.
      Given the kind instance is serving
      When I start the "carried" workflow in mode "pinned" detached
      Then the pinned command's Command pod holds no secret and no key of jr2's
      When the pinned command is let go
      Then the pinned command saw the pinned commit alone, in a clean checkout

    Scenario: a command gets a file whose sha256 is the expected one, and does not start when the file changed
      Given the kind instance is serving
      When I start the "carried" workflow in mode "files" detached
      Then the command read the approved file in its Command pod, and its output has the file's sha256
      And the same command on the changed file could not start, and nothing was run

    Scenario: a secret in the text of a file is filled in the Command pod, and the command starts in an empty folder
      Given the kind instance is serving
      When I start the "carried" workflow in mode "text" detached
      Then the command started in an empty folder, and its file held the secret's value
      And no form of the echo token is in the run's output, its feed or a kept conversation

  Rule: no connection from the Sandbox reaches a Command pod
    ADR-0068, ADR-0084. A Command pod is behind the Fence of its Workspace's Sandbox: its one peer is
    the Workspace's Custodian, it admits no ingress, and the Sandbox's one peer is the same Custodian.
    So Workspace code in the Sandbox cannot reach the pod that holds a command's secret. The
    `listening` workflow's credentialed command listens on a port of its Command pod while the
    Workspace's Agent works. A probe in the Command pod gets the listener's answer at the pod's own
    address, so the port is open; the Agent's bash then dials the same address and port and gets no
    connection; and after that dial the same probe in the same pod gets the answer again, with no
    restart of the command, so the port was open for the whole dial.

    Scenario: the Agent's bash gets no connection to a Command pod whose port answers in the pod
      Given the kind instance is serving
      When I start the "listening" workflow detached
      Then the credentialed command listens in its Command pod, and a probe in that pod gets its answer at the pod's address
      When the Agent's bash dials the Command pod's address and port
      Then the Agent's bash made no connection to the Command pod, and the policy of the Command pods admits no ingress
      When the Agent in the Sandbox calls "finish" with summary "probed"
      Then the run's status shows "done"

  Rule: a Workspace with no Repo Slot has only /work, and its steps share it
    ADR-0051. The `shared` workflow leaves `repos` out, as a GitHub Actions job has one folder its
    steps share. The Sandbox names no Repo, so nothing is cloned and the attach is skipped. A
    command with no Effect secret writes data.txt in `/work`, which the start names, never the
    Sandbox Image's WORKDIR. The writer's Turn frames no `cwd`, so its `write` lands notes.md in
    `/work`; the editor, a second Agent, joins both into report.txt; and a file-body `http` sends
    report.txt from the Workspace's Effector, its path relative to `/work`. Only one folder that every
    step shares makes the upload hold both lines.
    The editor's `bash` call, which the real Harness keeps, is the span `tool bash` under the span of
    the editor's Turn, in the trace that the scenario's collector gets (ADR-0087).

    Scenario: a command, two Agents and a file-body http share /work, and no Repo is attached
      Given the kind instance is serving
      When I start the "shared" workflow in mode "job" detached
      Then the run's Sandbox becomes Ready
      And the run's Sandbox pod declares no readiness gate
      When the Agent writes "notes.md" through its write Working tool
      And the Agent in the Sandbox calls "drafted" with summary "wrote the notes"
      And the Agent runs "cat data.txt notes.md > report.txt && echo shared-in-$(pwd)" through its bash Working tool
      Then the model was shown the tool result "shared-in-/work"
      When the Agent in the Sandbox calls "edited" with summary "joined the notes"
      Then the upload holds the command's line and the writer's, and the command ran in the shared folder
      And the run's Sandbox is destroyed
      And the collector gets the span "tool bash" under the span "turn editor" of the run

  Rule: a nested Workspace has a Sandbox of its own, and loses it when a Machine of the run stops it
    ADR-0012. The `nested` and `pooled` workflows invoke a child `workspace()` from a state of a parent
    Workspace's body (`_nested.ts`); the child prints its pod's hostname, which is its Sandbox's name.
    A Sandbox's name comes from its Workspace's actor path, so two Pool workers that invoke their
    children with one invoke id have two Sandboxes, and a parent that enters the state again gives
    its new child the same name. A parent that leaves the state stops the child, and a stop skips the
    wrapper's `teardown`, so the host deletes the Sandbox, not its shutdown time. A cancel
    deletes every Sandbox of the run.

    Scenario: two Pool workers' nested Workspaces have a Sandbox each, and each one's second round takes its name over
      Given the kind instance is serving
      When I start the "pooled" workflow as "pool" with input '{}'
      Then "pool" ends done, and each worker ran its two rounds in a Sandbox name that no other worker had
      And no Sandbox of "pool" is left within 240 seconds

    Scenario: a parent that leaves its nested Workspace's state deletes that Sandbox, and a cancel deletes both
      Given the kind instance is serving
      When I start the "nested" workflow as "leaving" with input '{"mode":"leave","sleep":"600"}'
      Then "leaving" has its parent's Sandbox and its nested Workspace's Sandbox Ready
      When I send "leave" to the Gate of "leaving"
      Then the nested Workspace's Sandbox of "leaving" is deleted within 240 seconds, and the run and its parent's Sandbox go on
      When I start the "nested" workflow as "cancelled" with input '{"mode":"leave","sleep":"600"}'
      Then "cancelled" has its parent's Sandbox and its nested Workspace's Sandbox Ready
      When I cancel "cancelled"
      Then no Sandbox of "cancelled" is left within 240 seconds
      When I cancel "leaving"
      Then no Sandbox of "leaving" is left within 240 seconds

  Rule: a signed push leaves the Effector of the Workspace's Custodian signed, and the sync moves the Agent's branch to it
    ADR-0005, ADR-0067, ADR-0068, ADR-0051. The `pushed` workflow binds the seed's push remote over
    ssh; its `git.credentials` entry names the deploy key the seed's sshd authorizes and the key the
    Effector signs with, which the scenario writes into its namespace before `jr2 up`. The push
    runs in the `effector` container of the Workspace's Custodian pod, whose Kit image holds git
    and ssh, and which reads the commit from the Sandbox's guest agent as a bundle; the Sandbox pod
    has no Effector. The remote verifies the published commit with the signing key as the one
    allowed signer — git's own check, in the seed's pod. After the push the Agent's branch is the
    signed commit, and the Worktree is as it was. Not covered: a token push over https — the seed
    serves no https, and its sshd is the one remote that takes a push.

    Scenario: a signed ssh push verifies on the remote, and the sync changes no file
      Given the seed's push remote trusts this scenario's keys
      And the kind instance is serving
      When I start the "pushed" workflow in mode "signed" detached
      Then the Workspace's Custodian pod has its Effector, and the Sandbox pod has none
      When the held Effect is released
      Then the signed push published signed copies on the remote, which verify with the signer's key
      And the sync moved the Agent's branch to the signed commit, and its files, index and HEAD did not change

    Scenario: a push after the Agent rewrote the pushed commit is diverged, and pushes nothing
      Given the seed's push remote trusts this scenario's keys
      And the kind instance is serving
      When I start the "pushed" workflow in mode "diverged" detached
      Then the push after the rewrite is diverged, and the remote still holds the first push

    @own-instance
    Scenario: a signing key that is rotated in its Secret signs the next push of a live Workspace
      The Effector mounts the signing key from the user's own Secret (ADR-0051), so a key that is rotated
      there signs the next push of a Workspace that runs, with no `jr2 up` and no new pod. The remote
      trusts only the new key.

      Given the seed's push remote trusts this scenario's keys, but for a signing key that is not rotated yet
      And the kind instance is serving
      When I start the "pushed" workflow in mode "signed" detached
      And the signing key is rotated in its Secret, and the Workspace's Effector reads it
      And the held Effect is released
      Then the signed push published signed copies on the remote, which verify with the signer's key

  Rule: a GPG-signed push and a credentialed command of one Workspace started together both complete
    ADR-0068. The `gpgsigned` workflow starts a credentialed command and a GPG-signed push at
    once, in parallel regions of one Workspace. The command runs in a Command pod and the push in
    the Workspace's Effector, so no child of the command is alive beside the push's gpg-agent, and
    both complete. The push's `git.credentials` entry signs with a GPG key the scenario makes on the host
    and writes into its namespace before `jr2 up`; the Effector's Kit image carries gnupg.

    Scenario: a credentialed command and a GPG-signed push started together both complete
      Given the seed's GPG push remote trusts this scenario's keys
      And the kind instance is serving
      When I start the "gpgsigned" workflow in mode "both" detached
      Then the credentialed command and the GPG-signed push both completed, and the remote holds the GPG-signed commit

  Rule: a Sandbox reaped while the orchestrator is down is never silently re-provisioned

    Scenario: the restored body is told its workspace is lost
      Given the kind instance is serving
      When I start the "sandboxed" workflow detached
      Then the run's Sandbox becomes Ready
      When the orchestrator stops
      And the run's Sandbox is reaped behind its back
      And the orchestrator starts again
      # The Sandbox watch's first list found the CR gone and delivered `workspace.lost` INTO the
      # body, whose `lost` state invokes `fail` (ADR-0063, ADR-0073). The unpushed commits are gone;
      # resuming would have been a lie, and `done` would say that the work succeeded.
      Then the run failed with reason "the Sandbox was lost"
      And no Sandbox was re-provisioned for the run

  Rule: the Agent's only control-plane peer is the Custodian
    ADR-0005, ADR-0013, ADR-0076, ADR-0084. The Agent reaches its Machine through the Harness of
    its Workspace's Custodian, a pod of its own outside the Sandbox, where no Workspace code runs:
    the Harness proves its own key to the Orchestrator, and no Workspace code can read that key.
    The Fence is one NetworkPolicy with one peer: the Sandbox reaches its own Custodian pod, on the
    ports of `proxy` and of the guest agent, and `jr2 up` denies each other connection of a
    Sandbox. So nothing in the Sandbox can reach the Orchestrator at all — which is what makes "the
    Agent never steers the workflow" enforced rather than advertised.

    Scenario: the tool call originates in the Workspace's Custodian and drives the Machine
      Given the kind instance is serving
      When I start the "sandboxed" workflow detached
      Then the run's Sandbox becomes Ready
      And the run's Sandbox is behind its Fence, and its Custodian is a pod of its own
      # The Harness read its Menu before the model ever spoke — visible here as the tool set the
      # Harness put on the provider request (ADR-0015/0028/0029).
      And the model was offered "finish" from the Menu and its Working tools
      # The host dials nothing. The Harness was served this state's Menu and called from it — and
      # the Machine moved.
      When the Agent in the Sandbox calls "finish" with summary "ok"
      Then the run's status shows "done"
      And the run's body settled as "finished"

    Scenario: the Agent's bash cannot reach the Orchestrator, and a client that proves no key is refused
      Given the kind instance is serving
      When I start the "sandboxed" workflow detached
      Then the run's Sandbox becomes Ready
      # The Sandbox holds no key of jr2's (ADR-0076). Its resolver is the Custodian's, which answers
      # only the names of the Egress list, and the Fence drops each connection that does not go to
      # the Custodian, so the Sandbox makes no connection to the Orchestrator (ADR-0013, ADR-0084).
      When the Agent's bash posts "finish" straight to the Orchestrator, by its name and by its addresses
      Then the Orchestrator's name did not resolve in the Sandbox, and no address of it answered
      # The Sandbox reaches no address of the Orchestrator, so the host makes the call that proves no
      # key: the listener for Harnesses completes its half of the TLS handshake and then ends the
      # connection of a client that gives no certificate, and the Orchestrator's port wants a
      # credential (ADR-0013, ADR-0058).
      When a client that proves no key posts "finish" to the Orchestrator's agent routes
      Then the Orchestrator refused both, and delivered nothing
      And the run has not settled

  Rule: no Workspace code can act as an Agent
    ADR-0076. Every Agent of a Sandbox runs in the Harness of its Custodian, and their programs
    share a writable /work in the Sandbox. So the boundary is that the credential lives only where
    no Workspace code runs: the Harness is in the Custodian, and each program that it starts on
    /work — bash, a test, git — runs in the Sandbox through the guest agent, with an env that holds
    only the Stand-ins its `workspace()` grants, behind a Fence that leads only to the Custodian
    (ADR-0084). Each probe here runs as the model's own bash call, so it sees what planted code
    sees.

    Scenario: an Agent's bash finds no key and no token of jr2's or of the user's in the Sandbox
      Given the kind instance is serving
      When I start the "sandboxed" workflow detached
      Then the run's Sandbox becomes Ready
      When the Agent's bash looks everywhere it can for a key or a token of jr2's or of the user's
      Then the Agent's bash found no key and no token, and no process of the Harness or the Effector
      And no request to the model holds a key or a token of jr2's or of the user's

    Scenario: code the coder plants in /work, run by the reviewer's own tests, cannot approve the review
      Given the kind instance is serving
      When I start the "sibling" workflow in mode "review" detached
      Then the run's Sandbox becomes Ready
      When the coder's bash plants a test in /work that approves the review as the reviewer
      And the Agent in the Sandbox calls "built" with summary "done"
      And the reviewer's bash runs the tests in /work
      Then each approval the planted test sent was refused
      And the reviewer's Turn still waits for its model
      And the run has not settled

    Scenario: an Agent's program spends the held secret its workspace() grants, and holds no model key
      Given the kind instance is serving
      When I start the "sibling" workflow in mode "review" detached
      Then the run's Sandbox becomes Ready
      When the Agent's bash sends the "PROBE_KEY" Stand-in from its env to the model's host
      Then the Agent's bash held the "PROBE_KEY" Stand-in and no "FAKE_MODEL_KEY"
      And the model's host received the value of "PROBE_KEY", and no Stand-in

  Rule: a Sandbox is an ordinary host, and nothing stops the work an Agent normally does
    ADR-0076. A Sandbox is an ordinary Linux host to its programs: no program there is confined by
    jr2, no path is hidden, and a program can do what the container's uid can do. Every program of
    every Agent is in the one container, so a later bash call finds and ends a server that an
    earlier call started. The Harness is not there: it is in the Custodian, from the kit's own
    image. Each claim here is the model's own tool call, and the step reads the tool result that the
    model reads.

    Scenario: a server that one bash call starts, a later bash call finds and ends
      Given the kind instance is serving
      When I start the "sandboxed" workflow detached
      Then the run's Sandbox becomes Ready
      When the Agent's bash starts a server in the background
      Then the Agent's bash started the server, and it answers
      When a later bash call of the Agent finds the server and ends it
      Then the later call read the server's env and its working folder, and the server is gone

    Scenario: an Agent writes in a folder of the image that its uid owns, moves files across folders, and has the image's env
      Given the kind instance is serving
      When I start the "sandboxed" workflow detached
      Then the run's Sandbox becomes Ready
      When the Agent's bash writes in "/app", moves files across folders, and prints "E2E_IMAGE_ENV"
      Then the Agent's bash wrote in "/app"
      And each move of the Agent's bash succeeded
      And the Agent's bash listed "/" and "/run"
      And the Agent's bash saw "E2E_IMAGE_ENV" as "from-images-default"
      And the Agent's bash saw the image's LD_LIBRARY_PATH, and the Harness process has none

    Scenario: read reads the full output of a bash call that was truncated
      Given the kind instance is serving
      When I start the "sandboxed" workflow detached
      Then the run's Sandbox becomes Ready
      When the Agent's bash prints more lines than the model is shown
      Then the model was shown the tail and the name of the full output's file
      When the Agent reads the full output's file
      Then the model was shown the first line of the full output

  Rule: an Agent's project context is read through the guest agent, up to the Workspace's bound
    ADR-0062, ADR-0076. No program of the Sandbox loads the context files and the skills: the
    Harness asks the guest agent for each folder from the Turn's folder up to the bound, the
    Worktree's root by default, `/work` under `projectContext: "workspace"`, never above `/work`, and
    puts the text in pi's frame. The image user's `~/.pi/agent` in the Agents' HOME, jr2's fallback
    HOME too (ADR-0037), comes first, under each bound. A command writes the files before the
    reader's first Turn (`_contexted.ts`): the Worktree's CLAUDE.md and a skill, an AGENTS.md beside
    it that links to a file in the fallback HOME, and files in the slot's folder, in `/work` and in
    the fallback HOME. A file in a linked folder is judged at the real path that the link names,
    and a file outside the Worktree's top is left out, so the linked file's text never reaches the
    model, and the Worktree's CLAUDE.md, the next name in pi's order, loads in its place. Each step
    reads the system prompt of the reader's first request, as the scripted model received it.

    Scenario: under the default bound, the image user's context and the Worktree's context file and skill reach the model, and nothing of /work, the slot's folder or a link to a file outside the Worktree's top does
      Given the kind instance is serving
      When I start the "contexted" workflow detached
      Then the run's Sandbox becomes Ready
      And the reader's system prompt holds the context file "/work/app/ctx/CLAUDE.md" with "CTX-WORKTREE-RULE" in pi's frame
      And the reader's system prompt holds the context file "/home/jr2/.pi/agent/AGENTS.md" with "CTX-HOME-RULE" in pi's frame
      And the reader's system prompt holds "CTX-HOME-RULE" before "CTX-WORKTREE-RULE"
      And the reader's system prompt lists the skill "ctx-skill" with "CTX-SKILL-DESC"
      And the reader's system prompt names no context file "/work/app/ctx/AGENTS.md"
      And the reader's system prompt holds no text of "CTX-LINKED-RULE"
      And the reader's system prompt holds no text of "CTX-WORK-RULE"
      And the reader's system prompt holds no text of "CTX-SLOT-RULE"
      And the Harness logged no failure to load a project context
      When the Agent in the Sandbox calls "finish" with summary "read the rules"
      Then the run's Sandbox is destroyed

    Scenario: under projectContext "workspace", the files of /work and of the slot's folder reach the model too, outermost first
      Given the kind instance is serving
      When I start the "contexted-shared" workflow detached
      Then the run's Sandbox becomes Ready
      And the reader's system prompt holds the context file "/work/AGENTS.md" with "CTX-WORK-RULE" in pi's frame
      And the reader's system prompt holds the context file "/work/app/AGENTS.md" with "CTX-SLOT-RULE" in pi's frame
      And the reader's system prompt holds "CTX-WORK-RULE" before "CTX-SLOT-RULE" before "CTX-WORKTREE-RULE"
      And the reader's system prompt holds "CTX-HOME-RULE" before "CTX-WORK-RULE"
      And the reader's system prompt lists the skill "ctx-skill" with "CTX-SKILL-DESC"
      And the reader's system prompt names no context file "/work/app/ctx/AGENTS.md"
      And the reader's system prompt holds no text of "CTX-LINKED-RULE"
      And the Harness logged no failure to load a project context
      When the Agent in the Sandbox calls "finish" with summary "read the rules"
      Then the run's Sandbox is destroyed

  Rule: the image user's context is read as it is in HOME, first, and its auth.json never
    ADR-0062. When the image's user has `~/.pi/agent` in the Sandbox, the Harness reads it through
    the guest agent: its context file comes first, before the walk's files, and its skills come
    from `skills/`. Each path in the prompt is as it is in the Sandbox, where the model reads a
    skill's file. In that folder the Harness asks only for the names that pi's loaders read, so
    never for `auth.json` (`contexted-image.ts`). Each Agent runs as the image's user and can write
    that folder, and what one Agent's program wrote there is in the system prompt of each later
    Agent of the Sandbox: jr2 accepts that. An image with a `USER` and no such folder gets one when
    a command makes it, and the reader reads it (`contexted-home.ts`).

    Scenario: an image's ~/.pi/agent reaches the model at its HOME paths, first, and its auth.json never does
      Given the kind instance is serving
      When I start the "contexted-image" workflow detached
      Then the run's Sandbox becomes Ready
      And the reader's system prompt holds the context file "/home/node/.pi/agent/AGENTS.md" with "CTX-IMAGE-RULE" in pi's frame
      And the reader's system prompt holds "CTX-IMAGE-RULE" before "CTX-WORKTREE-RULE"
      And the reader's system prompt lists the skill "img-skill" with "CTX-IMAGE-SKILL-DESC" at "/home/node/.pi/agent/skills/img-skill/SKILL.md"
      And no request to the model holds "CTX-AUTH-SECRET"
      And the Harness logged no failure to load a project context
      When the Agent in the Sandbox calls "finish" with summary "read the rules"
      Then the run's Sandbox is destroyed

    Scenario: a ~/.pi/agent that a command makes in the image user's HOME reaches the reader's prompt, first, at its HOME path
      Given the kind instance is serving
      When I start the "contexted-home" workflow detached
      Then the run's Sandbox becomes Ready
      And the reader's system prompt holds the context file "/home/node/.pi/agent/AGENTS.md" with "CTX-MADE-RULE" in pi's frame
      And the reader's system prompt holds "CTX-MADE-RULE" before "CTX-WORKTREE-RULE"
      And the Harness logged no failure to load a project context
      When the Agent in the Sandbox calls "finish" with summary "read the rules"
      Then the run's Sandbox is destroyed

  Rule: the user's env has two tiers, and neither reaches the other's containers
    ADR-0059, ADR-0076. `harness.env` and `harness.envFrom` reach the `harness` container of each
    Custodian, each Workspace's and the Instance Custodian's, and the check container of the
    provider check pod, and no other container: never the Sandbox. `sandbox.env` and
    `sandbox.envFrom` reach the `sandbox` container of each Sandbox, so each program that an Agent
    starts there gets them, and no other container: never a Custodian. One of them is a ConfigMap of
    the Instance's own folder `manifests/`, which `jr2 up` applies (ADR-0019). The Harness holds Stand-ins
    only, and the Agent reads each value of the Sandbox. The kind instance sets one entry of each,
    each value a mark of the scenario's, so a scan finds a mark wherever it is. The containers are
    scanned before the Agent's bash prints its env, because the Harness keeps each tool result.

    Scenario: harness.env reaches each harness container alone, and sandbox.env the sandbox container alone
      Given the kind instance is serving
      When I start the "sandboxed" workflow detached
      Then the run's Sandbox becomes Ready
      And the harness container of the Workspace's Custodian has the values of harness.env and harness.envFrom, and no value of the Sandbox's tier
      And the harness container of the Instance Custodian has the values of harness.env and harness.envFrom, and no value of the Sandbox's tier
      And the Sandbox container has the values of sandbox.env and sandbox.envFrom and no value of the Harness's tier, and no other container of the pair holds a value of either tier
      When the Agent's bash prints the env of both tiers
      Then the Agent's bash had the values of sandbox.env and sandbox.envFrom, and no value of the Harness's tier

  Rule: a Harness holds stand-ins, and only the Custodian puts the key on the wire
    ADR-0059, ADR-0076, ADR-0084. `proxy`, one container of each Custodian, holds each Held secret.
    The Harness, another container of the same pod, holds the Stand-in `jr2-held-<NAME>`, and it
    gives a program of an Agent in the Sandbox the Stand-in of a secret only when the `workspace()`
    grants that secret, in the program's env under the secret's own name. `proxy` swaps a Stand-in for the key toward the secret's host
    alone, so what Workspace code can take out of the Sandbox is worth nothing outside it. `proxy`
    puts a bound host on a port of the Sandbox only for a granted secret: a Sandbox that is granted
    no secret of the model's host gets the resolver's refusal of its name, and where a grant binds a
    key to the host, a request with no Stand-in gets the Custodian's refusal and never leaves
    `proxy`. The unbound echo has the name of the `echo` Service of the scenario's namespace, and
    the instance's Egress list names it, so the Custodian carries its TLS untouched.

    Scenario: the provider receives the key, and the Harness and the Sandbox hold no key
      Given the kind instance is serving
      When I start the "sandboxed" workflow detached
      Then the run's Sandbox becomes Ready
      And the model provider received the provider key on every turn request
      And the Agent's bash finds no Stand-in in its env, because its workspace() grants no secret
      And the provider key is nowhere in the harness container of the Workspace's Custodian or in its Sandbox
      And the provider key is nowhere in the harness container of the Instance Custodian
      And the Custodian's log names "FAKE_MODEL_KEY" and never the key

    Scenario: a stand-in sent to a host the secret is not bound to arrives as it left
      Given the kind instance is serving
      When I start the "sandboxed" workflow detached
      Then the run's Sandbox becomes Ready
      When Workspace code in the Sandbox sends the Stand-in of "FAKE_MODEL_KEY" to the unbound echo
      Then the unbound echo received the stand-in, and not the key

    Scenario: a Sandbox that is granted no secret of the model's host cannot resolve it
      Given the kind instance is serving
      When I start the "sandboxed" workflow detached
      Then the run's Sandbox becomes Ready
      When Workspace code in the Sandbox calls the model provider with no stand-in
      Then the resolver refuses the model's host
      And the model provider received no request without the key

    Scenario: a request without the stand-in of a granted secret never reaches its host
      Given the kind instance is serving
      # The `sibling` workflow grants `PROBE_KEY`, which is bound to the model's host in
      # `x-probe-key`, so that host is on a port of its Sandbox.
      When I start the "sibling" workflow in mode "review" detached
      Then the run's Sandbox becomes Ready
      When Workspace code in the Sandbox calls the model provider with no stand-in
      Then the Custodian refuses it as missing the stand-in of "PROBE_KEY" in "x-probe-key"
      And the model provider received no request without the key

  Rule: no Sandbox reaches a cloud metadata address
    ADR-0076, ADR-0084, ADR-0059. Where a node's metadata service answers pods, it gives the node's
    cloud credential, which no workspace() grants. A Sandbox reaches no address but its Custodian,
    and a connection that it makes to an address is dropped by the policy, so the metadata address
    gets no answer; and no entry of the Egress list can name it, because an entry is never an address
    and the Custodian's dial guard never dials a link-local address. kind has no metadata service, so
    the step gives the address to each node, and a pod on the cluster's network is the control: the
    node answers it.

    Scenario: an Agent's bash gets no answer from the metadata address, and still reaches a host of its Egress list
      Given the kind instance is serving
      When I start the "sandboxed" workflow detached
      Then the run's Sandbox becomes Ready
      When the Agent's bash asks the cloud metadata address and the unbound echo
      Then the metadata address gave the Agent's bash no answer, and the echo answered it

  Rule: a Harness answers the Orchestrator alone
    ADR-0058. The Harness wire drives conversations — admit a Turn, read its history, abort it — and
    its iids are derivable (ADR-0013/0057). The Harness is a container of a Custodian, outside every
    Sandbox, and two controls stand before it. The Custodian's policy admits the Orchestrator alone
    to the Harness's ports, so the Fence drops a connection from the Custodian's own Sandbox there,
    and a Sandbox reaches no other pod at all (ADR-0084): the Instance Custodian's name gets the
    resolver's refusal, and its address no answer. And a caller that the policy admits must prove
    the key that the Orchestrator derives for that placement, over mutual TLS, which no pod holds:
    the Harness ends the handshake of a caller with no key before it reads a request.

    Scenario: the Agent cannot drive its own Harness's wire
      Given the kind instance is serving
      When I start the "sandboxed" workflow detached
      Then the run's Sandbox becomes Ready
      When the Sandbox dials its own Harness, and the Orchestrator's pod dials it with no key
      Then the Sandbox got no connection to its Harness, and the Harness gave no byte of HTTP to a peer with no key
      And the run has not settled

    Scenario: a Sandbox cannot reach the Instance Harness
      Given the kind instance is serving
      When I start the "sandboxed" workflow detached
      Then the run's Sandbox becomes Ready
      # The Instance Harness holds every Menu-only conversation in the Instance (ADR-0031), and the
      # kind instance's advisor converges one in every scenario's namespace.
      When the Sandbox dials the Instance Harness
      Then the Instance Harness never answered: its name is refused, and its address gets no answer

  Rule: a Sandbox's only peer is its Custodian, and a refused name gets jr2's reason
    ADR-0084, ADR-0005. The Fence is a NetworkPolicy outside the pod, with one peer: the Sandbox's own Custodian. Each
    probe here is a regular client in the one posture that Workspace code has in each container of a Sandbox's pod:
    the image's uid, which is not root, and no capability. The container of the Sandbox Image probes with the image's
    own `node`, and the User Container with the busybox of its image. The resolver in `proxy` answers a listed name
    with the address of the Custodian's Service, and refuses each other name at once. A packet that the policy drops
    gets no answer and no log line: a DNS query to a server that the client names, a connection to the node, the API
    server, a public address, another Sandbox, another Custodian or the Instance Custodian, and an ICMP echo. The
    probe's connection to its own Custodian is the control. `proxy` logs each refused name with the reason. From the
    cluster's network, no port of a Custodian answers a plain pod: the Orchestrator alone reaches the ports of the
    Harness and the Effector, and the Custodian's own Sandbox alone the ports of `proxy` and of the guest agent. The
    checks that forge an identity (a spoofed address, a header of jr2's) are not here: they are an open item.

    Scenario: the container of the Sandbox Image and the User Container reach their Custodian alone, and a refused name gets jr2's reason
      Given the kind instance is serving
      When I start the "seated" workflow detached
      Then the run's Sandbox becomes Ready
      When another run's Sandbox becomes Ready beside it
      And the container of the Sandbox Image dials past the Egress list
      Then the probe ran as a uid other than 0, with no capability
      And each name that no entry names got the resolver's refusal, and a listed name got the address of the Custodian's Service
      And a DNS server that the client named, the node, the API server, a public address, another Sandbox, another Custodian and the Instance Custodian each gave no answer
      And the Custodian of the Sandbox logged each refused name with the reason
      When the User Container dials past the Egress list
      Then the probe ran as a uid other than 0, with no capability
      And each name that no entry names got the resolver's refusal, and a listed name got the address of the Custodian's Service
      And a DNS server that the client named, the node, the API server, a public address, another Sandbox, another Custodian and the Instance Custodian each gave no answer
      And an ICMP echo to the node and to a public address gave no answer
      And the Custodian of the Sandbox logged each refused name with the reason

    Scenario: two pairs are kept apart
      ADR-0084, ADR-0089. The second clause of the Fence, on two live pairs: each Sandbox dials each port that the policy
      of a pair names, at the pod of its own Custodian and at the pod of the other one. The dial of its own is the control.
      Given the kind instance is serving
      When I start the "sandboxed" workflow detached
      Then the run's Sandbox becomes Ready
      When another run's Sandbox becomes Ready beside it
      And the Sandbox of each run dials each port of a pair at its own Custodian and at the other run's
      Then each Sandbox reached its own Custodian, and got no answer from the other run's

    Scenario: a plain pod on the cluster's network reaches no port of a Custodian
      ADR-0058, ADR-0084. The namespace's policies alone select the Instance Custodian, and the
      Workspace Custodian's own policy opens its ports of `proxy` and of the guest agent to its
      Sandbox alone. Their probes are exec probes, so no port of either answers any other peer.
      Given the kind instance is serving
      When I start the "sandboxed" workflow detached
      Then the run's Sandbox becomes Ready
      When a plain pod on the cluster's network dials each port of the Instance Custodian and of the run's Custodian
      Then no port of either Custodian answered it, the Orchestrator's pod connected to each, and the resolver answered the Sandbox alone

  Rule: agent-sandbox makes a Sandbox's pod once, and with no Service
    ADR-0019, ADR-0021, ADR-0001. `jr2 up` installs agent-sandbox, the lifecycle controller, from the core manifest
    that the CLI ships, and jr2's admission policy beside it, bound to the namespaces of the Instances.
    agent-sandbox makes a pod again under the same name when the pod is gone; that pod would start with an empty
    /work. So jr2-sandbox-created-once refuses the CREATE of a pod whose controller owner is an agent-sandbox Sandbox
    and whose labels carry jr2.dev/pod-created, which the pod template gets after the first pod. A stand-in Sandbox
    runs `pause`: the policy judges a pod by its owner and its label, not by what it runs. `service: false` makes no
    Service: no peer dials a Sandbox, because its guest agent dials its Custodian (ADR-0084).

    Scenario: a second pod of an agent-sandbox Sandbox is refused, and the Sandbox says why
      Given the kind instance is serving
      Then jr2 up installed agent-sandbox and jr2's policy of it
      When an agent-sandbox Sandbox of the namespace has its pod
      Then agent-sandbox made no Service for the Sandbox
      When the Sandbox's pod template carries the label jr2.dev/pod-created and its pod is deleted
      Then agent-sandbox makes no second pod for the Sandbox, and its Ready names jr2's refusal

  Rule: the operator judges each pod of a Workspace's pair, and writes its verdict in the Workspace object
    ADR-0001, ADR-0021, ADR-0063, ADR-0064. The operator writes agent-sandbox's Sandbox with the whole pod in its
    template, records the first pod's UID with the label that jr2-sandbox-created-once reads, and judges each pod of the
    pair, the Sandbox pod and the Custodian pod, by the UID that it recorded. A pod that is gone or ended makes the
    Workspace object Lost, with the pod's own reason and message, also when the pod went while no Orchestrator ran: the
    Orchestrator reads the verdict when it starts. A pod that ended with no reason of its own (an evicted pod whose
    containers exit 0 ends Succeeded with none) gets the reason and message of the kubelet's Evicted Event of it, which
    the operator waits for until 10 seconds after the pod's last container ended. The Lease moves the shutdown time of the Workspace object, and the
    operator copies it to the Sandbox: agent-sandbox deletes the Sandbox at that time, the operator then deletes the
    Workspace object, and the garbage collector deletes what it owns. A quota's refusal of the pod is a wait, in the API
    server's words. The eviction check fills the Harness's `/tmp`, an emptyDir with a sizeLimit, so the kubelet evicts
    the Custodian pod. A Sandbox pod has no emptyDir on the node's disk with a sizeLimit (its `/work` has none, and its
    memory volumes are tmpfs of a fixed size) and no container with a limit of the node's disk, so no check makes the
    kubelet evict a Sandbox pod. The verdict checks read the Workspace object while no Orchestrator runs. With an
    Orchestrator that runs, the loss of either pod of the pair reaches the body as the one `workspace.lost` event, also
    when the pod is lost during a Turn: the Harness settles the Turn as its pod ends, before the verdict, so the Turn's
    fault waits up to 20 seconds for the verdict (ADR-0021).

    One pod is made again: the pod of a Sandbox that the container runtime never started, one time for each Workspace
    object, after 60 seconds. It never had a `/work`, so nothing is lost. The check gives the first Sandbox pod of the
    run a RuntimeClass whose handler the node does not have, with an admission policy of its own namespace, so each try
    of the kubelet fails in the container runtime. The policy goes before the operator makes the Sandbox again, so the
    pod that runs is a Sandbox's pod as each other.

    Scenario: the run's Sandbox is agent-sandbox's, and a deleted pod is Lost with no second pod
      Given the kind instance is serving
      When I start the "sandboxed" workflow detached
      Then the run's Sandbox becomes Ready
      And the run's Sandbox is agent-sandbox's, with no Service, a delete at its shutdown time thirty minutes on, and its pod recorded
      When the run's attached Sandbox pod is deleted
      Then the run failed with reason "the Sandbox was lost"

    Scenario: a pod deleted while the orchestrator is down is Lost by the operator's verdict, and the run fails when the orchestrator is back
      Given the kind instance is serving
      When I start the "sandboxed" workflow detached
      Then the run's Sandbox becomes Ready
      When the orchestrator stops
      And the run's Sandbox pod is deleted at once
      Then agent-sandbox makes no second pod for the run's Sandbox, and the Sandbox's Ready names jr2's refusal
      And the run's Workspace object is Lost with the reason "PodDeleted", for the Sandbox pod that it recorded, while no orchestrator runs
      When the orchestrator starts again
      Then the run failed with reason "the Sandbox was lost"

    Scenario: a Sandbox whose Lease stopped is deleted at its shutdown time, with what it owns
      Given the kind instance is serving
      When I start the "sandboxed" workflow detached
      Then the run's Sandbox becomes Ready
      When the orchestrator stops
      And the run's Sandbox's shutdown time passes while the orchestrator is down
      Then the Sandbox's pod and the objects that it owned are gone with it
      When the orchestrator starts again
      Then the run failed with reason "the Sandbox was lost"

    Scenario: a pod of the pair that the kubelet evicts makes the Workspace Lost with the kubelet's reason and words
      Given the kind instance is serving
      When I start the "sandboxed" workflow detached
      Then the run's Sandbox becomes Ready
      When the orchestrator stops
      And the Harness writes its /tmp past the size limit of its volume
      Then the run's Workspace object is Lost with the kubelet's eviction of the Custodian pod, in the kubelet's words
      When the orchestrator starts again
      Then the run failed with reason "the Sandbox was lost"

    Scenario: a Custodian pod that the kubelet evicts during a Turn makes the body get workspace.lost
      Given the kind instance is serving
      When I start the "sandboxed" workflow detached
      Then the run's Sandbox becomes Ready
      When the Harness writes its /tmp past the size limit of its volume
      Then the run failed with reason "the Sandbox was lost"

    Scenario: a quota that refuses the pod is a wait in the API server's words, and the pod comes when it goes
      Given the kind instance is serving
      When a ResourceQuota of the namespace admits no more pods
      And I start the "sandboxed" workflow detached
      Then the run waits for quota in the API server's words
      When the ResourceQuota goes
      Then the run's Sandbox becomes Ready once the operator tries again

    @kvm
    Scenario: a Sandbox whose pod the container runtime never started is made again one time, and the run goes on
      Given the kind instance is serving
      When the container runtime cannot start the next Sandbox pod of the namespace
      And I start the "sandboxed" workflow detached
      Then jr2 status says that the operator makes the run's Sandbox again, and names the pod and its node
      And the run's Sandbox is another one with another pod, the Custodian pod is the same, and the run attaches
      And the run has one sandbox-replaced Incident, of that first pod, and `jr2 status` prints it

  Rule: an Agent's turn ends when the state that asked for it stops waiting
    ADR-0024. Leaving an Agent invoke means "I am no longer interested in this answer", so the
    submission behind it is ended — at the Harness, which is the only place that end is observable
    (the Orchestrator is already gone by then, by construction). The `turn-end` workflow parks
    WITHOUT settling, so the Workspace survives the whole scenario: that is the shape where an
    un-ended turn would still be a live writer in the worktree the Machine believes is idle.

    Scenario: the pick that moves the Machine ends the turn behind it, and the next turn survives
      Given the kind instance is serving
      When I start the "turn-end" workflow detached
      Then the run's Sandbox becomes Ready
      And the run's body is in "coding"
      When the Agent in the Sandbox calls "finish" with summary "ok"
      Then the run's body is in "shipping"
      # ONE submission per state: the script rides the provider now, not a second submission, and
      # the Harness queues per conversation in admission order (ADR-0027). The turn `coding` asked
      # for is over at the Harness — not merely forgotten by the Orchestrator: the pick's answer ended its
      # run at the step boundary, and the Orchestrator's sweep, which says that the pick was the cause,
      # settled it `ended`, whether it landed before the Harness's own end or after it.
      And the Harness reports 1 of the Agent's turns settled as "ended"
      # …and the turn `shipping` asked for is NOT among them, on the SAME instance id. The abort was
      # ordered ahead of it, so it never settled work that had not run.
      When the Agent in the Sandbox calls "ship" with summary "ok"
      Then the run's body is in "parked"
      And the Harness reports 2 of the Agent's turns settled as "ended"
      And the run's Sandbox is still there

    # The pick's own answer ends the turn above, and it settles `ended`. Here nothing is picked: the
    # Gate's answer leaves `coding` while the model is still writing its answer, so the
    # Orchestrator's sweep is the only end, and it says no cause. The Harness settles it `aborted`,
    # with no message of its own, and the sweep cut the model's request.
    Scenario: a state that stops waiting for a cause other than the Agent's pick aborts the turn mid-request
      Given the kind instance is serving
      When I start the "interrupted" workflow detached
      Then the run's Sandbox becomes Ready
      And the run's body is in "coding"
      And the scripted model is holding the Agent's request offering "finish"
      When I send "halt" to the Gate
      Then the run's body is in "parked"
      And the scripted model's request offering "finish" was cut with no answer
      And the Harness reports the Agent's turn settled by the Orchestrator's abort
      And the run's Sandbox is still there

  Rule: a stray write from the review worktree does not reach the branch or the coder's worktree
    ADR-0028. The tool layer (`workspace: "read"`) states intent and stops the honest path; the
    detached review Worktree keeps a stray write off the branch. It sits beside the branch Worktree
    at the sha under review with a DETACHED HEAD, so a stray write does not move the branch and a
    stray commit lands on a detached HEAD — it goes with the checkout. This is not a permission
    boundary: the reviewer's bash still reaches all of /work, and the Sandbox is the boundary.

    Scenario: a write probe and a commit from the review worktree leave the branch untouched
      Given the kind instance is serving
      When I start the "sandboxed" workflow detached
      Then the run's Sandbox becomes Ready
      And the run's Sandbox has repo "app" checked out on branch "feat-e2e"
      # The git steps of a detached cut (ADR-0028, ADR-0075), played in the pod. What this scenario
      # pins is the property those lines buy for the honest path.
      When a detached review worktree is attached for repo "app" at the head of branch "feat-e2e"
      And the review worktree gets a write probe and a commit
      Then the branch ref of repo "app" branch "feat-e2e" is unmoved
      And the coder's worktree for repo "app" branch "feat-e2e" is untouched

  @kvm
  Rule: a Sandbox runs on a kernel of its own
    ADR-0085, ADR-0089. The cluster's record names jr2's RuntimeClass, and `jr2 up` proves on each Sandbox
    node that a pod there has a kernel of its own, and reports it. With Cloud Hypervisor (amd64) it proves "no
    reach to the node" too. With QEMU (arm64) the record accepts the Level `open` of that Requirement, and the
    report says so with the date. Each Sandbox's pod is one VM on that RuntimeClass: each container on the guest's kernel, the pod's
    seccomp profile held in the guest, each folder on disk a block device of the guest (not a
    virtio-fs share of the node), and no folder of the node mounted.
    `@kvm`: the tier's cluster from `e2e/clusters/kind.yaml` on a host with KVM. The `kind-nokvm` profile
    leaves it out.

    Scenario: a Sandbox's pod is one VM on jr2's RuntimeClass, with block devices and guest seccomp
      Given the kind instance is serving
      Then jr2 up reports the Requirement "kernel" as proven
      And jr2 up reports the Requirement "node reach" as proven, or as lowered to "open" where jr2's Kata has QEMU
      When I start the "sandboxed" workflow detached
      Then the run's Sandbox becomes Ready
      And the run's Sandbox has repo "app" checked out on branch "feat-e2e"
      And the run's Sandbox runs on a kernel of its own

  Rule: jr2 status shows the Requirements as the last converge reported them, and runs no Trial
    ADR-0089. `jr2 up` prints one line for each Requirement that the Instance needs, and records the report with its
    time. `jr2 status` prints that record: it makes no pod, so it proves nothing new and says so with the time.

    Scenario: jr2 status shows the Requirements of the last converge, with its time
      Given the kind instance is serving
      When I ask jr2 status of the Instance while I watch the pods of its namespace
      Then jr2 status shows the report that jr2 up printed, with the time of that converge
      And jr2 status made no pod

  Rule: a node that fails a Trial is left out and named, and each Sandbox lands on a node that has its Proofs
    ADR-0089, ADR-0052. A node that proves nothing gets no Proof, so the operator places no Sandbox there, and `jr2 up`
    goes on while another node can serve. The node here is a Node object with no machine: the step answers jr2's
    node read for it, and each other pod that lands on it ends at once with a refusal, as a kubelet refuses a pod
    that it cannot run. It has free cpu and memory and the labels that jr2's RuntimeClass selects, so only the
    Proofs keep a Sandbox from it. A taint that only this scenario's Instance tolerates keeps it from each other
    Instance.

    @own-instance
    Scenario: a node that cannot run a Trial is left out and named, and the Sandbox lands on a node that passed
      Given the cluster has a node that only this Instance tolerates, and that answers the node read and runs no other pod
      And the kind instance is serving
      Then jr2 up left out that node with the cause, and proved each other Sandbox node
      And that node has no Proof
      When I start the "sandboxed" workflow detached
      Then the run's Sandbox becomes Ready
      And the run's Sandbox is on a node that has its Proofs, and no other node can take it

  Rule: jr2 up tries the Fence in the Instance's own namespace too, and refuses the converge where a policy there opens it
    ADR-0089, ADR-0084. The policies of a namespace add up, so a NetworkPolicy of another owner can admit what jr2's do not.
    The Proof of the Fence comes from `jr2-system` and says nothing of that. So `jr2 up` runs the Trial one time more in the
    Instance's namespace, and its result gates that converge alone: it takes no Proof of a node away.

    @own-instance
    Scenario: the Fence's Trial fails when a policy opens the pair
      Given a NetworkPolicy of another owner in the scenario's namespace lets each Sandbox reach each Custodian
      When I converge the kind instance
      Then the converge is refused, because a pod of the role sandbox reached the Custodian of another pair, and it names that policy
      And the converge started no Orchestrator
      And each node has the Proofs that it had before the converge

  Rule: jr2 up keeps the Instance Custodian off a node where the Fence does not hold
    ADR-0084, ADR-0089. The Instance Custodian is an ordinary pod with no RuntimeClass, so no Proof of a node speaks for it.
    `jr2 up` runs the Trial of the Fence in the Instance's namespace on each node where such a pod can land, and puts the
    nodes that fail into the pod's node affinity. The node that fails here is a Node object with no machine, as above, with
    no taint that keeps an ordinary pod away, so the scenario runs alone. Its Trial gives no result. A node whose Fence is
    open has the same path, which the unit tests of `jr2 up` cover, and no scenario.

    @own-instance @alone
    Scenario: an Instance with only an Instance Custodian converges, and its Custodian stays off the node that failed
      Given an Instance with a Menu-only Agent and no Workspace
      And the cluster has a node that takes ordinary pods, and that runs none
      When I converge that Instance
      Then jr2 up names that node as one where no Trial showed that the Fence holds, and it holds on each other node
      And the Instance Custodian's pod must stay off that node, and runs on another one
      And that node has no Proof

  Rule: jr2 cluster prove tries each RuntimeClass of the cluster's record on each node, and names what fails
    ADR-0089. A Proof is what a Trial saw on the node, not what a RuntimeClass or a CNI says of itself. These scenarios
    change a fact of the whole cluster, the cluster's record or a policy in `jr2-system`, so each one runs alone, and puts it
    back.

    @kvm @own-instance @alone
    Scenario: a RuntimeClass on the node's kernel proves no kernel of its own
      Given the cluster's record also names a RuntimeClass whose handler is runc
      When the cluster's admin runs jr2 cluster prove
      Then jr2 cluster prove exits with 0, because each node still serves a Sandbox on kata-jr2
      And that RuntimeClass has no Proof of a kernel of its own on any node, because its pod ran on the node's kernel
      And that RuntimeClass has no Proof that a privileged container needs, and each other Trial passed on it

    @own-instance @alone
    Scenario: jr2 cluster prove names the Requirement that a node fails, and the Proof comes back when the node passes
      Given a NetworkPolicy of another owner in jr2-system lets each pod of the role sandbox reach the API server
      When the cluster's admin runs jr2 cluster prove
      Then jr2 cluster prove exits with 1, and names the fence alone as what each node fails, with that policy
      And no node has the Proof of the fence, and each node has each other Proof that it had
      When that policy goes, and the cluster's admin runs jr2 cluster prove again
      Then jr2 cluster prove exits with 0, and each node has the Proofs that it had

    @own-instance @alone
    Scenario: jr2 cluster prove shows that a query pod is closed on each node, and names a policy that opens it
      When the cluster's admin runs jr2 cluster prove
      Then each node proves that a query pod is closed
      Given a NetworkPolicy of another owner in jr2-system lets each pod of the role query reach the API server
      When the cluster's admin runs jr2 cluster prove
      Then jr2 cluster prove exits with 1, names each node as one that can serve no query pod, with that policy, and takes that Proof alone
      When that policy goes, and the cluster's admin runs jr2 cluster prove again
      Then each node proves that a query pod is closed

  @kvm
  Rule: jr2 cluster remove takes each part of jr2 off a cluster that has no Instance
    ADR-0019. `jr2 down` removes one Instance. The operator, the admission policies, the cluster's record, the Proofs, the
    agent-sandbox and Kata belong to the cluster, and they go with `jr2 cluster remove`, from any folder. The scenario
    installs Kata on the nodes again, so it runs alone.

    @own-instance @alone
    Scenario: jr2 cluster remove refuses while an Instance is there, then leaves nothing of jr2, and jr2 cluster init makes the cluster ready again
      Given the kind instance is serving
      When the cluster's admin runs jr2 cluster remove
      Then it refuses, names the Instance, and changes nothing
      When I remove the Instance with jr2 down
      Then jr2 down says that the parts of the cluster stay, and names jr2 cluster remove
      When the cluster's admin runs jr2 cluster remove
      Then it exits with 0, and no object of jr2, no Proof and no Kata is on the cluster
      When the cluster's admin runs jr2 cluster remove
      Then it says that the cluster has no part of jr2, and exits with 0
      When the cluster's admin runs jr2 cluster init
      Then jr2 cluster init exits with 0, and each node has the Proofs that it had before the removal

  @kvm
  Rule: a node refuses a pod that asks for a Proof that the node does not have, also when the pod names the node
    ADR-0085. jr2's admission policy `jr2-sandbox-privileged` cannot read a node, so it admits the Docker daemon's
    privileged container by the pod's node affinity to the Proof of a kernel of its own. A pod with a `nodeName` goes past
    the scheduler, so the policy stands on the kubelet, which reads the affinity too. This is a fact of Kubernetes and not of
    jr2's code. The two pods here differ only in the name of the RuntimeClass in the affinity. They have no privilege and no
    RuntimeClass, and the scenario converges no Instance.

    @own-instance
    Scenario: the kubelet refuses a pod with a nodeName and an affinity to a Proof that no node has
      When I make two pods with the nodeName of a Sandbox node, one with the affinity to a Proof of the node and one to a Proof that no node has
      Then the pod with the affinity to a Proof of the node runs there
      And the kubelet refused the pod with the affinity to a Proof that no node has, with the reason "NodeAffinity"

  @kvm
  Rule: in a Sandbox on a kernel of its own the memory guard ends the Agent's processes, and the guest agent lives
    ADR-0061, ADR-0085. The guard is in the guest agent, PID 1 of the container of the Sandbox Image, and that
    container's cgroup and the kernel that kills are the guest's. The Harness is in the Custodian pod, so no memory kill
    in the Sandbox ends a conversation. The VM is sized from the Size and jr2's handler's `overhead_memory`, so a process
    of the Agent that passes the container's limit is ended by the guard, not by the guest's OOM killer: the bash call
    says so, the container does not restart, the Harness keeps the kill, and the run goes on. In the guest the
    `sizeLimit` of the container's `/dev/shm` does not hold: the mount is a tmpfs in the guest with no size of its own,
    full at about half the guest's memory, so a write there ends with ENOSPC at that size, a tool error, and the guest
    agent lives. At the kit Size, 2Gi and 1 cpu (the `hogged` workflow).

    Scenario: a hog in the Agent's bash is ended by the guard, and the next call and the run go on
      Given the kind instance is serving
      When I start the "hogged" workflow detached
      Then the run's Sandbox becomes Ready
      When the Agent's bash allocates memory past its limit
      Then the guard in the guest ended the hog, and the guest agent lives
      And the Harness keeps one kill, the guard's, with its peak
      When the Agent's bash fills /dev/shm
      Then a full /dev/shm in the guest is ENOSPC, and the guest agent lives
      When a later bash call of the Agent prints "after-the-hog"
      Then the Agent's bash printed "after-the-hog"
      When the Agent in the Sandbox calls "finish" with summary "ok"
      Then the run's status shows "done"

  @kvm
  Rule: a memory kill of the guard is an Incident of the run that names its largest processes, and the Workspace's figures are final after the Sandbox goes
    ADR-0087, ADR-0061. The guard stops the Agent's processes, reads the size of each, and names the largest five, largest
    first, in its kill. The Orchestrator keeps the kill once in the run's record, as a `memory-kill` Incident with the
    Sandbox, the Agent, the peak, the limit and the processes, prints one `jr2.incident` line for it, and `jr2 status`
    prints an `incident:` line. Each Settlement carries the Workspace's report: the peak of the container of the Sandbox
    Image and its limit. Before the Sandbox's delete the Orchestrator reads the report once more and marks the figures
    final, so a person who reads the run after it ended sees what its Sandbox used. The figures count the refusals of
    `proxy` too. The Agent of this run asks for nothing outside, and the guest's own services ask for no name
    (ADR-0085), so each count is 0. At the kit Size (the `hogged` workflow), with the hog of the memory guard Rule.

    Scenario: the hog's process is named in the run's record, its line and jr2 status, and the peak is final after the run
      Given the kind instance is serving
      When I start the "hogged" workflow detached
      Then the run's Sandbox becomes Ready
      When the Agent's bash allocates memory past its limit
      Then the guard in the guest ended the hog, and the guest agent lives
      And the run's record keeps one memory-kill Incident, of the "coder", whose largest process is the hog's "node"
      And `jr2 status` prints the memory-kill Incident with the hog's process "node"
      And the orchestrator printed one memory-kill Incident line for the run, with the hog's process "node"
      When the Agent in the Sandbox calls "finish" with summary "ok"
      Then the run's status shows "done"
      And the run's record keeps the Workspace's figures, final, with a peak above zero and at most the container's limit, and no refusal
      And `jr2 status` prints the Workspace's final figures

  @kvm
  Rule: in a Sandbox on a kernel of its own a kernel memory kill ends single processes of the Agent, and jr2 reports it
    ADR-0061, ADR-0062, ADR-0085. Kata's agent sets no `memory.oom.group` in the guest, so when the guest's kernel
    kills for the limit of the container of the Sandbox Image, it ends single processes: those with the highest mark,
    the Agent's processes (layer 3), not the container and not the guest agent. The spike here holds about half of its
    memory in page tables, which the guard does not read (it reads anon + shmem), so the guard cannot act first and the
    kernel must. The kernel can kill more than one process, the call's shell among them, so the Rule takes a count from
    1 up, and asserts that the Harness keeps as many processes as the kernel counted. The container does not restart,
    so it has no last end `OOMKilled`, and the Workspace is not Lost; the run goes on. The guard in the guest agent reads
    the kernel's counts (`oom_kill` and `oom` in `memory.events`) and reports the kills to the Harness, which keeps
    them, with their count, the cause "at the container's limit" (its `oom` rose) and no peak, and the open Turn hears
    the notice at its next step boundary. At the kit Size (the `hogged` workflow).

    Scenario: a spike that the guard cannot see is ended by the guest's kernel, reported, and the guest agent lives
      Given the kind instance is serving
      When I start the "hogged" workflow detached
      Then the run's Sandbox becomes Ready
      When the Agent's bash passes its limit with memory that the guard does not read
      Then the guest's kernel ended the spike, and the guest agent lives
      And the Harness keeps the kernel's kills, as many processes as the kernel counted, at the container's limit
      When a later bash call of the Agent prints "after-the-kernel-kill"
      Then the Agent's bash printed "after-the-kernel-kill"
      And the Agent was told in its Turn how many processes the kernel killed
      When the Agent in the Sandbox calls "finish" with summary "ok"
      Then the run's status shows "done"

  @kvm
  Rule: in a Sandbox on a kernel of its own a User Container with no split can use the guest's memory, and the kill of an Agent's process for it is told with that cause
    ADR-0061, ADR-0060, ADR-0005. In the guest a User Container with no split of the Size has the whole Size as its own
    limit, as the container of the Sandbox Image has, so the two can use more memory than the guest has. Then the
    guest's kernel kills for the guest's memory, not for a container's limit: the process with the highest mark, an
    Agent's (layer 3). The Agent's server here holds 500 MiB, and the guest (about 1.4 GiB) cannot hold that and the
    User Container's limit together, so the guest runs out before the User Container's hog reaches its own limit, and
    the server is the process with the mark 1000. The `oom_kill` of the container of the
    Sandbox Image rises and its `oom` does not, so the Harness keeps the kill with the cause "the Sandbox ran out of
    memory", and the notice does not say that the Agent's processes were at their limit. For the record only: a second
    hog, with no process of the Agent's mark left, ends at the User Container's own limit; the guest agent cannot read
    that container's count, and reports nothing. At the Instance's default Size (1Gi; the `seated` workflow).

    Scenario: a User Container with no split fills the guest, the kernel kills the Agent's server, and the notice names the Sandbox's memory
      Given the kind instance is serving
      When I start the "seated" workflow detached
      Then the run's Sandbox becomes Ready
      When the Agent's bash starts a server that holds 500 MiB
      Then the server runs with the mark of an Agent's process
      When the User Container uses memory until the kernel kills
      Then the guest's kernel killed the Agent's server for the Sandbox's memory, and the guest agent lives
      And the Harness keeps the kernel's kill, for the Sandbox's memory
      When a later bash call of the Agent prints "after-the-sandbox-kill"
      Then the Agent's bash printed "after-the-sandbox-kill"
      And the Agent was told in its Turn that the kernel killed its process because the Sandbox ran out of memory
      When the User Container uses memory until the kernel kills
      Then what a kill in the User Container alone leaves is recorded, and the guest agent lives
      When the Agent in the Sandbox calls "finish" with summary "ok"
      Then the run's status shows "done"

  @nokvm
  Rule: where the cluster's record accepts the Level node, a Sandbox shares the node's kernel, and jr2 up reports it at each converge
    ADR-0089, ADR-0085. On a cluster whose nodes have no KVM (`just e2e-kind-nokvm-up`) the record names no
    RuntimeClass and accepts the Level `node` of a kernel of its own. `jr2 up` reports the lowered Requirement with its
    date, and still proves the Fence and the pod's limits.
    `@nokvm`: the `kind-nokvm` profile alone runs it.

    Scenario: a Sandbox's pod shares the node's kernel, as the cluster's record accepts
      Given the kind instance is serving
      Then jr2 up reports the Requirement "kernel" as lowered to "node", with the date of the cluster's record
      And jr2 up reports the Requirement "fence" as proven
      And jr2 up reports the Requirement "limits" as proven
      When I start the "sandboxed" workflow detached
      Then the run's Sandbox becomes Ready
      And the run's Sandbox shares the node's kernel

  Rule: jr2 copies its guest agent into the user's image, and the floor holds inside the pod
    ADR-0037. A Sandbox Image is the user's Dockerfile — zero jr2 knowledge, any base — run
    byte-for-byte: an init container copies the guest agent, git-lfs, rg, the git config and the
    CA files into `/opt/jr2` at pod time, and only the container's COMMAND is overridden, to the
    guest agent. jr2 brings no node, and the Harness is not in the image: it is in the Custodian
    (ADR-0076). So the floor is a composition, not a build, and every line of it is a SILENT
    failure when wrong: it surfaces inside a turn, as a tool error the model has to interpret. Only
    a real pod can prove the pieces met.

    The Harness's search tools start `rg`, `grep` and `find` by name on that PATH, so no folder of it
    may be one where the Agent's uid can put a program: not a folder of the image, and not jr2's.

    Scenario: the copied runtime gives the pod git, a home, rg, umask 002, and an APPENDED PATH that uid 1000 cannot write
      Given the kind instance is serving
      When I start the "sandboxed" workflow detached
      Then the run's Sandbox becomes Ready
      And the Sandbox container satisfies the injection contracts
      When the Agent's bash prints its PATH and which folders of it its uid can write or make
      Then no folder of that PATH is one that uid 1000 can write or make

  Rule: exec into the Sandbox lands in the image's own environment
    ADR-0037/0005. `kubectl exec -c sandbox` gives a human the agent's tools, worktrees, and
    filesystem — and, because jr2 overrides the command and NOTHING else, the environment the
    image's author built: its own WORKDIR, its own tools. images/default puts WORKDIR at
    /srv/jr2-e2e precisely because the retired wrap forced /work, so landing there is proof jr2 built
    no stage on top of this image.

    Scenario: a human execs in, lands in the image's own WORKDIR, and has the image's own tools
      Given the kind instance is serving
      When I start the "sandboxed" workflow detached
      Then the run's Sandbox becomes Ready
      And the run's Sandbox has repo "app" checked out on branch "feat-e2e"
      And a human's shell in the Sandbox lands in "/srv/jr2-e2e" with the image's own toolchain

  Rule: a repo tree is group-writable for the work group, whatever the writer's umask
    ADR-0005. The guest agent sets a default ACL on each Repo Slot's folder before the clone fills
    it, with no program of the image, and POSIX ignores the process umask where a default ACL
    exists. So cross-uid sharing on /work needs zero umask lines in any image: no login-shell
    discipline in a User Container, nothing.
    Only a real pod can prove it: ACL inheritance is filesystem physics, invisible to every
    socket-free test.

    Scenario: a file created under a hostile umask still lands group-writable
      Given the kind instance is serving
      When I start the "sandboxed" workflow detached
      Then the run's Sandbox becomes Ready
      And the run's Sandbox has repo "app" checked out on branch "feat-e2e"
      And a file created under umask 077 in repo "app" branch "feat-e2e" is group-writable

  Rule: the sweep takes a node image no live root names, and leaves the ones a root does
    ADR-0039. Reachability is decided from Kubernetes, but the removal happens in a node's
    containerd — the one store no socket-free test can hold. Its physics are why: CRI cannot untag,
    a `kind load`ed image is held under an `import-<date>@<digest>` ref CRI never reports, and
    `crictl rmi` exits 0 either way. So "the sweep removed it" is only checkable on a real node, by
    asking containerd itself what it still holds afterwards.

    Scenario: jr2 gc takes the unreachable image off every node and keeps what this instance runs
      Given the kind instance is serving
      # Labeled like an image `jr2 up` built and then replaced — the iteration garbage the sweep
      # exists for — but named by no image map, Sandbox, or pod, on this instance or any other.
      And a labeled image no live root names is loaded onto every node
      When I sweep the cluster's images
      Then no node holds the unreachable image any more
      And every node still holds the images this instance's map names

  Rule: the Agent's Working tools reach the Sandbox Image's own toolchain
    ADR-0027/0037/0076. The Harness is in the Custodian, and each Working tool runs in the Sandbox's
    `sandbox` container through the guest agent, and that container runs the Sandbox Image itself —
    which is the entire feature: what an Agent can DO stops being bounded by whatever the stock
    image happened to carry. `jr2-toolchain` exists only in this instance's
    `images/default/Dockerfile`.

    Scenario: a bash Working tool runs a binary only images/default carries
      Given the kind instance is serving
      When I start the "sandboxed" workflow detached
      Then the run's Sandbox becomes Ready
      And the run's Sandbox has repo "app" checked out on branch "feat-e2e"
      When the Agent runs "jr2-toolchain" through its bash Working tool
      Then the model was shown the tool result "jr2-toolchain-ok"

  Rule: a Menu-only Agent's Turn runs on the Instance Harness, and needs no Sandbox
    ADR-0031. An Agent whose definition declares `workspace: "none"` (ADR-0028) has no worktree to
    run in, so `jr2 up` converges the Instance Custodian — a pod with the Instance Harness, its
    `proxy` and the Instance Effector, and no Workspace — whenever a registered Machine carries such
    a definition, and the Turn is admitted THERE. No config names or enables it: the kind instance's
    `advisor` definition is the whole reason the StatefulSet exists in every scenario's namespace.
    It runs no Workspace code and has no Sandbox, so it is behind no Fence, and its own policy
    admits the Orchestrator alone (ADR-0084). Placement is definition-wins: even invoked inside a
    `workspace()`, the advisor's conversation lives on the Instance Harness and never on the
    Workspace's Harness, because a conversation is an Instance ID on ONE server.

    Scenario: a workflow with no Workspace runs its Agent on the Instance Harness
      Given the kind instance is serving
      Then the Instance Custodian runs the Instance Harness, its proxy and the Instance Effector, and its policy admits the Orchestrator alone
      When I start the "advised" workflow detached with the input '{"topic":"the next release"}'
      Then the model was offered "advise" from the Menu and no Working tools
      And the Instance Harness holds the "advisor" conversation of the run's root Machine
      And the model of `titles` read "the next release" and wrote the title of the run
      When the model answers "advise" with summary "ship it"
      Then the run's status shows "done"
      And no Sandbox was provisioned for the run

    Scenario: inside a Workspace, the Menu-only Agent still runs on the Instance Harness
      Given the kind instance is serving
      When I start the "consulted" workflow detached
      Then the run's Sandbox becomes Ready
      And the model was offered "advise" from the Menu and no Working tools
      And the Instance Harness holds the "advisor" conversation of the run's body Machine
      And the run's Sandbox holds no "advisor" conversation of the run's body Machine
      When the model answers "advise" with summary "keep it small"
      And the Agent in the Sandbox calls "finish" with summary "done"
      Then the run's body settled as "finished"
      And the run's Sandbox is destroyed

  Rule: a Repo that cannot sync degrades the instance, never the boot
    ADR-0051. `jr2 up` tells the Instance's Repo cache of each bound Repo, and the cache probes it
    and writes git's own words. The kind instance binds one url its fence admits and nothing serves
    (`unsynced`), so EVERY scenario's converge carries a Repo that fails its probe — and the
    instance serves anyway: that is the claim, and the rest of this file passing is its evidence.
    `jr2 status` names the Repo with the error, and the one run that needs the Repo faults at its
    clone naming the slot and git's error, while no other run is held on it.

    Scenario: the instance serves, status names git's error, and the run that needs the Repo faults by name
      Given the kind instance is serving
      Then jr2 status reports repo "http://seed.jr2-e2e-seed.svc.cluster.local/missing.git" absent with git's error
      When I start the "unsynced" workflow detached
      Then the run faults naming repo "http://seed.jr2-e2e-seed.svc.cluster.local/missing.git" and git's error

  Rule: the Repo sweep takes a Repo nothing binds and no Custodian asked for lately
    ADR-0051. Eviction is reachability plus age: `jr2 gc --repo-ttl` tells the Instance's Repo
    cache to remove each Repo that no held Assembly binds and that no Custodian asked for within the
    TTL, and the cache removes its bare repository from its volume. A per-run Repo is the one on
    that clock — a bound one (`app.git`, in every namespace) never is. So a sweep with a TTL of an hour
    leaves it, and one with the TTL 0 takes it. The other seed repository is
    named so the per-run identity is one no Machine binds; the same url spelled differently would be
    the bound Repo.

    Scenario: a per-run Repo outlives its run until the sweep, and the sweep clears it from the cache
      Given the kind instance is serving
      When I start the "perrun" workflow with repo "http://seed.jr2-e2e-seed.svc.cluster.local/other.git" detached
      Then the run's Sandbox becomes Ready
      And jr2 status reports repo "http://seed.jr2-e2e-seed.svc.cluster.local/other.git" in the Instance's Repo cache, fetched and served
      When the Agent in the Sandbox calls "finish" with summary "done"
      Then the run's body settled as "finished"
      And the run's Sandbox is destroyed
      And the Instance's Repo cache still holds repo "http://seed.jr2-e2e-seed.svc.cluster.local/other.git"
      When I sweep Repos no run attached within "1h"
      Then the Instance's Repo cache still holds repo "http://seed.jr2-e2e-seed.svc.cluster.local/other.git"
      When I sweep Repos no run attached within "0"
      Then jr2 status no longer lists repo "http://seed.jr2-e2e-seed.svc.cluster.local/other.git", and the cache's volume holds no folder of it
      And jr2 status still lists repo "http://seed.jr2-e2e-seed.svc.cluster.local/app.git" as bound

  Rule: a shipped Machine runs as a consumer registers it
    ADR-0054. `@jr2/machines` ships Machines for END USERS, and an example nobody can import is not
    a shipped Machine — so the kit packages them, and the only proof one works in jr2 is the stock
    Harness driving it in a real Sandbox. Every Machine the kit ships owns a scenario here.

    `workflows/task.ts` in this instance is the whole consumer story: `customize(task, { repos,
    agents })`, binding the two parts the package left Open — the repository it cannot know and the
    model it cannot pay for — over this tier's fixture repo and scripted model. Registering it is
    ONE line, and this Rule walks what that line bought.

    The loop is the claim. One human steers one Agent, so `request_changes` continues the SAME
    conversation rather than briefing a fresh coder — and a conversation is a fact about the
    Harness in the Workspace's Custodian, invisible to the Orchestrator, which sees two invokes
    either way.

    Scenario: the kit's task Machine walks its review Gate and ends where the human says
      Given the kind instance is serving
      When I start the "task" workflow with prompt "add a --json flag to the status command" detached
      Then the run's Sandbox becomes Ready
      And the model's first turn carries the prompt "add a --json flag to the status command"
      When the Agent in the Sandbox calls "finish" with summary "added the flag"
      Then the run parks at the "review" Gate, with summary "added the flag"
      And the Gate names the branch jr2/task-<run id> and the worktree it was cut in
      And the turn behind it is over at the Harness
      When I send "request_changes" to the Gate with notes "rename the flag to --format"
      # Continuity, not merely a second request: ONE conversation holds the first prompt, the turn
      # that ended on it, and the notes. A coder briefed from scratch would derive another iid, and
      # the prompt would be nowhere at the Harness.
      Then the coder's conversation carries the prompt "add a --json flag to the status command" and then the notes "rename the flag to --format"
      When the Agent in the Sandbox calls "finish" with summary "renamed it to --format"
      And I send "approve" to the Gate
      # approve reaches a final state, which is what tears the Workspace down (ADR-0012) — the
      # branch and anything unpushed on it go with the pod, as the Gate's park was the window to
      # act on them.
      Then the run's status shows "done"
      And the run's output names the branch jr2/task-<run id>
      And the run's Sandbox is destroyed

  Rule: a Turn's Frame roots the Working tools, so a relative path lands in the Worktree
    ADR-0057, and the incident it was written for: a live `task` run whose prompt said "work in
    /work/target/summarize" while every Working tool resolved relative paths at `/work`, because
    `cwd` lived on the Agent definition and a definition is written before any run — before any
    worktree — exists. The model wrote its file outside the worktree, called `finish`, and the run
    parked at `review` claiming done. Nothing failed; the work was simply not there.

    The Frame is what closed it: `cwd` rides the Turn, the Harness roots the Working tools at it,
    and `task` frames the Worktree of the slot the coder edits. Only a real pod can answer where a
    relative path went, so the claim is played here — the scripted model writes a bare filename and
    commits with bare `git add`, and the file has to be in the Worktree and in no directory above
    it. `/work` is exactly where the retired definition-level `cwd` could only ever have pointed.

    The same commit proves git's default identity (ADR-0037): the Sandbox Image sets no git
    identity, and the command sets none, so the commit succeeds only because the guest agent points
    git's system level at jr2's file. The author git prints is `jr2 Agent <agent@jr2.invalid>`.

    Scenario: a relative path from the model lands in the Worktree, and the commit is on the branch
      Given the kind instance is serving
      When I start the "task" workflow with prompt "write a SUMMARY.md for this repository" detached
      Then the run's Sandbox becomes Ready
      When the Agent writes "SUMMARY.md" through its write Working tool
      And the Agent runs "git add SUMMARY.md && git commit -q -m jr2-frame-ok && git log -1 --pretty=format:committed-%s-by-%an-%ae" through its bash Working tool
      # The marker is the git OUTPUT, not the command: `%s` is expanded by git, so only a bash tool
      # that ran in the Worktree — where the relative `git add` found the file — can produce it, and
      # `%an`/`%ae` only a commit that found jr2's default identity.
      Then the model was shown the tool result "committed-jr2-frame-ok-by-jr2 Agent-agent@jr2.invalid"
      When the Agent in the Sandbox calls "finish" with summary "wrote the summary"
      Then the run parks at the "review" Gate, with summary "wrote the summary"
      And the file "SUMMARY.md" is in the Worktree the Gate names and in no directory above it
      And the Worktree the Gate names has the commit "jr2-frame-ok" on its branch

  Rule: jr2 up makes each named Caller token, and a rotation ends the old value
    ADR-0078. A named token's value is in a Secret of its own, which `jr2 caller token` reads over
    the kube API; the Orchestrator holds only its digest, through a mount that it reads again when
    it changes. So a rotation rolls no pod, and `jr2 caller rotate` returns only when the Orchestrator has read the new digest: from then the old value is refused and the new value works. The CLI on a kube context is the
    Caller token/instance, on behalf of the user that a SelfSubjectReview names.

    Scenario: the CLI is token/instance for the kube user, a named token is its own Caller, and a rotated value is refused
      Given the kind instance is serving
      When I ask who I am
      Then I am the Caller "token/instance" on behalf of the kube user
      When I read the Caller token "ci"
      Then the Caller token "ci" acts as "token/ci"
      When I rotate the Caller token "ci"
      Then the old value of the Caller token "ci" is refused within 5 seconds
      When I read the Caller token "ci"
      Then the Caller token "ci" acts as "token/ci"
