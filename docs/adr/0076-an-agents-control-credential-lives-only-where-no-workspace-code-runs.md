# An Agent's control credential lives only where no Workspace code runs

Several Agents in one Sandbox are normal: concurrent coders in one clone, or a coder beside a reviewer in a quick loop
([ADR-0028](0028-what-an-agent-may-do-to-the-workspace-is-part-of-its-definition.md),
[ADR-0075](0075-a-machine-cuts-a-worktree-and-the-workspace-only-clones.md)). A credential that is scoped to the Sandbox
is then not sufficient. If a coder's `bash`, driven by a prompt injection, can read what delivers a pick, it can deliver
the reviewer's pick and approve its own review. The reviewer did nothing.

The attack does not need the coder's own `bash`. The Agents of one Workspace share a writable `/work`. Code that one
Agent writes there, a test file, a git hook, `core.fsmonitor`, a smudge filter, runs when another process runs on
`/work`: the reviewer's `bash`, its `node --test` or `git diff`, or a `command` Effect. That code then has whatever
credential its process can read. So the question is which processes run code from `/work`, and the answer is: each
process of the Sandbox.

The Sandbox is the security boundary (ADR-0028). Inside it the Agents have free rein over the files, and jr2 does not
keep one Agent's files from another. jr2 separates their identities. This decision is that separation: no Agent can act
as another, whatever it writes.

## Decision

- **The boundary.** A credential that lets a request act for an Agent lives only where no Workspace code runs.
  **Workspace code** is each process whose program or input comes from `/work`: the Working tools, tests, builds, git
  (its hooks, its filters, fsmonitor, textconv and each repository-local config), a `command` Effect, each program that
  a Script starts, a stdio MCP server, and each container that a Docker daemon of the Sandbox starts for them. All of it
  runs in the Sandbox, or in a Command pod
  ([ADR-0068](0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md)).
- **The function of a Script or of a Query is not Workspace code, and each program that a Script starts is.** The
  function is the author's code, from the Assembly, and it runs in a script pod or a query pod
  ([ADR-0090](0090-a-workflows-logic-runs-as-a-script-or-a-query-and-a-write-is-a-state.md)). A Script reads what a
  program printed and what a file holds, as the Harness does: that is the Sandbox's word, and it does not make the
  function Workspace code. No credential that acts for an Agent is in a script pod or a query pod.
- **The Harness is not in the Sandbox.** It is a container of the Sandbox's Custodian, which is a pod of its own
  ([ADR-0001](0001-agent-sandbox-runs-a-sandboxs-pod-the-operator-composes-it-and-the-orchestrator-only-asks.md)). One
  Harness serves every workspace-ful Agent below the `workspace()`. A Menu-only Agent has no Sandbox, and it runs on the
  Instance Harness ([ADR-0031](0031-menu-only-agents-run-on-the-instance-harness.md)). The Harness's image is the kit's:
  nothing of the Sandbox Image is in it, and no file that Workspace code can write.
- **The control credential is the Harness's own key.** The Harness proves, on each connection that it opens to the
  Orchestrator for an Agent, a key pair that it makes at its first start and keeps in a memory volume of its container
  ([ADR-0058](0058-a-harness-answers-the-orchestrator-alone.md)). No token and no Stand-in carries an Agent's control:
  the Sandbox holds nothing that delivers a pick, in an env, in a file or in the memory of a process. Only the Harness
  delivers a pick, for the conversation whose model called the pick. A guest harness is the one exception (below).
- **The engine's loop runs in the Harness, and each program that a model drives runs in the Sandbox.** The Harness asks
  the Sandbox's guest agent for each of these, and runs none of them itself:
  - each `bash` call, and so each test, build, git hook and planted program that it runs;
  - each process of a search tool (`rg`, `grep`), and the I/O of the file tools (read, write, edit);
  - jr2's own git for the attach, the cut, the sync and the bundle of a Handoff
    ([ADR-0067](0067-an-effect-is-an-actor-slot-and-runs-at-most-once-unless-marked-idempotent.md), ADR-0075,
    [ADR-0080](0080-a-nested-workspace-takes-a-handoff-at-its-cut.md)), because a smudge filter or a textconv in the
    shared `.git/config` runs in git's process;
  - each `command` Effect with no secret, no `pin` and no `files`;
  - each stdio MCP server of an Agent
    ([ADR-0079](0079-an-agent-holds-mcp-tools-a-machine-calls-them-as-an-effect-and-the-machine-is-the-approval.md)).

  - **jr2's own steps are code of the Harness, and only their commands run in the Sandbox.** The attach, the cut, the
    sync, the bundle of a Handoff and its landing are steps that the Harness runs: each git command is a process that
    the guest agent starts, and each file is read or written by the guest agent. No program of jr2's but the guest agent
    is in a Sandbox. So Workspace code cannot change the code of a step, and a Sandbox Image owes jr2 no runtime
    ([ADR-0037](0037-a-sandbox-image-is-built-or-brought-jr2-adds-only-the-guest-agent.md)). What a command prints and
    what a file holds are still the Sandbox's word.

- **The guest agent reads and writes one file as a stream, by a safe open.** It opens the file with `openat2` beneath a
  root that the call names, with `RESOLVE_BENEATH`, `RESOLVE_NO_SYMLINKS`, `RESOLVE_NO_MAGICLINKS` and
  `RESOLVE_NO_XDEV`, non-blocking, and then `fstat`: it reads only a regular file, so a link at any part of the path,
  `..`, a FIFO, a device and a folder are refused, and no open waits. It says the file's size and its count of links,
  and it sends the bytes in parts that the caller pauses and resumes. A write makes a new file in the same way, and says
  each count of bytes that it wrote. The file body of an `http` Effect
  ([ADR-0067](0067-an-effect-is-an-actor-slot-and-runs-at-most-once-unless-marked-idempotent.md)) and the files of a
  Handoff ([ADR-0080](0080-a-nested-workspace-takes-a-handoff-at-its-cut.md)) use this one read. A program in the
  Sandbox that copies a file (`cat`) is not used for them: it follows a link, and it waits at a FIFO.

  The tools that the model calls do not change: `bash` takes a command, and `read`, `write` and `edit` take a path. The
  guest agent's `read` and `write` of one whole file, which the file tools use, follow a link, as the tool's path does,
  but they too open only a regular file, so that no open waits and holds a thread of the guest agent. They read the kind
  first with an `O_PATH` open, which opens no FIFO and no device: a folder gives `EISDIR`, and a FIFO, a socket or a
  device gives `ENOTREG` with a reason that names its kind. Then they open the path non-blocking, and that open must be
  the same regular file.

- **The guest agent holds no secret and decides nothing.** It is jr2's one program in a Sandbox, and the first process
  of the container of the Sandbox Image ([ADR-0005](0005-sandbox-pod-composition.md)). It starts the programs that its
  Custodian asks for, does the I/O of the file tools, and sends back the output, the exit status, the file's bytes and
  the names in a folder. It answers its own Custodian alone (ADR-0058). It runs at the uid of the programs that it
  starts, so Workspace code can stop it, trace it or take its place. That gains nothing outside the Sandbox: the code
  can then give the Harness a false output or a false file, which it can also do when it changes the file. So all that
  the Harness reads from a Sandbox is untrusted data, and each answer has a bound of size and of time. The two values
  that the guest agent gives to its Custodian's listeners (ADR-0084) are in the container's env, as
  `JR2_GUEST_HARNESS_VALUE` and `JR2_GUEST_EFFECTOR_VALUE`, and Workspace code can read them. They tell a Custodian that
  a connection comes from its own Sandbox's pod. They do not tell the guest agent from Workspace code at the same uid,
  and nothing does: code that gives a value does what code that takes the guest agent's place does. So they are not
  secrets that the Sandbox keeps from its code, and a scan of a Sandbox for jr2's keys does not look for them.
- **A Sandbox is an ordinary Linux host to its programs.** No program there is confined by jr2: no path is hidden, and a
  program can do what the container's uid can do. Every program of every Agent of the Sandbox is in the one container.
  They see, signal and trace each other, as one user's processes do on a machine: a later `bash` call can `kill` or
  `lsof` a server that an earlier call started. The Fence limits the network for the whole Sandbox
  ([ADR-0084](0084-a-sandboxs-only-network-leads-to-the-custodian.md)), and a request reaches a Held secret only through
  the Custodian ([ADR-0059](0059-a-harness-holds-stand-ins-and-the-custodian-holds-the-keys.md)).
- **A person's shell is `kubectl exec` into that container.** `jr2 workspace shell`
  ([ADR-0009](0009-cli-and-instance-interface.md)) runs the guest agent's own program in the container of the Sandbox
  Image, which sets the env as it does for an Agent's program (below) and then becomes the shell, or the one command
  after `--`, in the Workspace's cwd. The shell sees, signals and traces the Agents' programs: a person can stop a dev
  server that an Agent left. The Sandbox holds no key of jr2's, so the shell needs no guard. The token of an open
  guest-harness Turn (below) is in reach of Workspace code too.
- **The env of a program is the container's own env.** The container of the Sandbox Image starts with the image's `ENV`,
  the Instance's `sandbox.env` and `sandbox.envFrom`, the trust variables (ADR-0059), and the Stand-ins of the secrets
  that the `workspace()` grants (its `secrets` list), each under its own name. A program that the guest agent starts
  gets that env, with jr2's additions to `PATH`, the umask and git's system level
  ([ADR-0037](0037-a-sandbox-image-is-built-or-brought-jr2-adds-only-the-guest-agent.md)), and with two changes:
  - The proxy variables (`HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, `NO_PROXY` and `NODE_USE_ENV_PROXY`, each in any
    ASCII case) are removed, and the Harness logs one line that names them: the Fence takes each connection to the
    Custodian, so such a variable could only send a program's requests to a host that is not permitted.
  - git gets `safe.bareRepository=explicit`, because a commit can hold a bare repository whose config runs a program on
    a `git status` inside its folder (ADR-0080). The entry goes after the env's own `GIT_CONFIG_KEY_<n>` entries, so an
    image's own entries stay. `jr2 up` warns when the `ENV` of a Sandbox Image that it builds sets `GIT_CONFIG_COUNT` or
    names `safe.bareRepository` in `GIT_CONFIG_PARAMETERS`, and says which entry then wins.

  `harness.env` and `harness.envFrom` are the env of the Harness container, and no program of the Sandbox gets them: the
  guest agent makes a program's env from the env that its own container started with, and the Harness sends it no name
  of its own env. `sandbox.env` and `sandbox.envFrom` are the env of the `sandbox` container, and no container of a
  Custodian and no check pod gets them. So a variable for the Agent's tools and builds is in `sandbox.env`, and a
  variable for the Harness process is in `harness.env`; ADR-0059 states the names that each refuses.

- **The file tools reach what `bash` reaches.** Their I/O is the guest agent's, at the container's uid. `~` in a path is
  the Sandbox's `HOME`, as it is for `bash`. The checks of a path that the engine's tools make (whether a name is there,
  where a link points) go through the guest agent too. The file that holds the full output of a `bash` call is a file of
  the Sandbox, in its `/tmp`, and the model reads it by the path in the result, with `read` or `bash`. It holds at most
  32 MiB: the first MiB of the output, a line that says how many bytes are not kept, and the last bytes. The Harness
  writes the output to its own `/tmp` while the call runs, a disk volume with a size limit, past which the kubelet
  evicts the Workspace's Custodian; so the Harness keeps no more than that bound there, at any time.
- **The project context is read from the Sandbox, as data.** The Harness reads an Agent's `AGENTS.md`, `CLAUDE.md` and
  skills, and the image user's context (`~/.pi/agent`), through the guest agent, as Workspace code left them
  ([ADR-0062](0062-jr2-briefs-the-agent-on-its-seat-never-on-its-task.md)). It reads at most 256 KiB, and it runs
  nothing from them: a Sandbox holds things that jr2 does not trust, and an Agent's context is one of them.
- **The Harness states the slot.** On each call for an Agent, the Harness states the Agent that the conversation belongs
  to: its slot. It takes the slot from its own record of the conversation, never from the URL. The slot is the Agent's
  full identity below the run: the actor path of its Machine and its agent name, which is a continued conversation's
  Instance ID without the run id ([ADR-0057](0057-a-turn-is-its-frame-its-dials-and-whether-it-continues.md)). So two
  Agents with one key in two child Machines are two slots. The Orchestrator checks that the stated slot is the slot of
  the target registration, on the surface read, the pick, the delivery poll and the acknowledgment of a notice. This
  check finds a routing fault. It is not the security boundary: the boundary is that only the Harness holds the key.
- **A Harness's key opens the agent routes of its own placement, and nothing else.** The Orchestrator accepts it on the
  five agent routes (ADR-0059) for a Turn that is placed on that Harness. A Gate accepts no key of a Harness: an Agent
  never reaches a Gate ([ADR-0013](0013-the-agent-reaches-its-machine-through-a-container-it-cannot-read.md)). No route
  gives a Sandbox a Handoff: the Orchestrator asks the source Harness for the bundle and puts it to the child's Harness
  before the cut that asks for it (ADR-0080).
- **A guest harness is the one exception, and jr2 says so.** A guest harness, such as Claude Code, has an engine of its
  own, and it runs in the Sandbox, where its tools are
  ([ADR-0086](0086-a-guest-harness-runs-in-the-sandbox-and-the-harness-drives-it-over-the-guest-agents-stream.md)). The
  Harness starts it through the guest agent, drives it for one conversation over the stream that the guest agent
  carries, and serves it the Menu's tools on that stream. The guest harness holds no key: the Harness still signs and
  delivers each pick. But Workspace code is beside it at the same uid. While a Turn of a guest harness is open, that
  code can write on its stream, so it can deliver a pick of that Turn's Allowed picks as that Agent, and it can call the
  model with the Turn's token (ADR-0059). It cannot act for an Agent with no open Turn, for an Agent whose engine is in
  the Harness, or outside the Allowed picks. `jr2 up` names each Agent with a guest harness and says this. An Agent
  whose pick must be its own, a reviewer above all, uses the engine in the Harness. The Instance Custodian has no
  Sandbox, so a Menu-only Agent has no guest harness.
- **Docker access does not change the boundary.** Workspace code that is root in the Sandbox's kernel reaches each file
  and each process of the Sandbox pod
  ([ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)). The control
  credential is in another pod.
- **No Sandbox reaches a cloud metadata address.** Where the metadata service of a node answers pods, it gives the
  node's cloud credential, which no `workspace()` grants. A Sandbox reaches no address but its Custodian (ADR-0084), and
  the Custodian's dial guard refuses each link-local address (ADR-0059). A Custodian is a pod on the cluster's network.
  So the shared-cluster guide tells the admin to give pods no node credential: Workload Identity, or IMDSv2 with a hop
  limit of 1.
- **Chart Agents and Pool workers need no provisioning.** The Agents that a Chart makes
  ([ADR-0070](0070-a-machine-lends-its-parts-to-a-chart.md)) and each Turn of a Pool worker run in the one Harness, and
  the Harness states their slot. The provision knows nothing of the Agents of the Sandbox.

## Considered options

- **The Harness in the Sandbox, with each program that a model drives in a Landlock domain.** The Harness process held a
  Stand-in of the control credential in a folder that the domain could not read, and a spawner started each program in
  the domain. Rejected. The trust boundary was then inside the container that runs Workspace code, and it needed a rule
  for each way from that code to the Harness process: the env that node reads, its `HOME`, the folders where it looks
  for a module, the file of a `bash` call's output, a signal, a core file, a person's shell. It made Landlock a
  requirement of each kernel that runs Workspace code. And it did not hold with Docker access as root, where Workspace
  code read the Harness's files from a privileged container. With the Harness in another pod, the kernel boundary and
  the Fence are the only boundary, and a Sandbox has no path that jr2 must hide.
- **The Harness in a second container of the Sandbox pod.** Rejected: on Kata the pod is one guest, and root in the
  guest reaches each container of it (ADR-0085).
- **A Landlock domain for each Agent, around a guest harness and its programs**, so that one Agent's code cannot drive
  another Agent's engine. Rejected: it puts jr2's boundary back inside the Sandbox, it needs Landlock in the kernel
  there, and the Agents still share `/work`, so the code that a guest harness runs for its own Agent is code that
  another Agent wrote.
- **A check that a Menu call of a guest harness matches a tool call of a model answer that `proxy` carried.** Not taken:
  Workspace code that has the Turn's token can ask the model itself, with a prompt of its choice, so the check shows
  only that some model call gave the pick.
- **Keep the Sandbox-scoped credential, and call the Agents of one Workspace mutually trusting.** Rejected: jr2
  separates the identities of the Agents of one Sandbox, also where it does not separate their files (ADR-0028). A coder
  whose code picks `pass` as its reviewer ends a review in which the reviewer said nothing.

## Consequences

- **No Workspace code can act as an Agent whose engine is in the Harness.** Planted code finds no control credential:
  not in its env, not in a file, not in a process of its pod, with or without Docker access. It cannot deliver a pick
  for any Agent, its own included.
- **What remains.**
  - An Agent can still try to persuade another Agent through what that Agent reads: a file, a commit message, the output
    of a test, its project context. It can also change those files, because the Agents of one Sandbox have free rein
    over the files (ADR-0028). That is an attack on content, not a forged pick. The other Agent's model chooses each
    pick, and the Orchestrator judges it against that Turn's Allowed picks
    ([ADR-0029](0029-a-menu-is-fixed-for-a-conversation-and-a-turn-is-told-its-allowed-picks.md)). A review that must
    see only the commit runs in a nested Workspace, which takes the commit as a Handoff (ADR-0080).
  - Workspace code can spend only a Held secret that its `workspace()` grants (ADR-0059).
  - Workspace code can stop the guest agent, or answer in its place. That stops or spoils the work of its own Sandbox,
    and it is no impersonation.
  - The exception of a guest harness (above).
- **Each tool call crosses from one pod to another.** In a trial on kind, a `sh -c` call through a guest agent took
  about 0.9 ms at the median. No run has measured a Turn's tools on this path, or a Sandbox and a Custodian on two
  nodes.
- **The Harness and an Agent's programs share no env.** A variable that an Agent's tools need is in `sandbox.env`, or in
  the Sandbox Image's `ENV`.
- **The Harness needs nothing from the Sandbox Image**: no C library, no node and no folder of its own there
  ([ADR-0037](0037-a-sandbox-image-is-built-or-brought-jr2-adds-only-the-guest-agent.md)).
- **Tests.** The Harness conformance suite runs the engine's tools through a guest agent
  ([ADR-0027](0027-the-harness-is-jr2s-own-server-flue-retires-the-wire-stays.md)). The `@kind` tier proves the boundary
  from the model's own `bash`: it finds no key and no token of jr2's in its env, in a file or in a process of the
  Sandbox; a test that the coder plants and the reviewer's own `node --test` runs cannot deliver a pick as the reviewer,
  and the run does not settle; a granted Held secret works, and no model key is in the env. It also proves that a
  Sandbox is an ordinary host: a server that one `bash` call starts is found and ended by a later call; a write to a
  folder of the image that the uid owns, outside `/work`, succeeds; `ls /` and `ls /run` succeed; and `read` reads the
  full output of a `bash` call. It proves the metadata block: kind has no metadata service, so the step gives
  `169.254.169.254` to each node, and the Agent's `bash` gets no answer from it.
- **The `@model` tier runs after the build.** The change alters where the Working tools run and what their results name,
  so it is a `@model`-tier change
  ([ADR-0066](0066-a-model-tier-runs-a-real-model-and-a-change-to-what-it-reads-runs-the-tier.md)).
