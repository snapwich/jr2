# A Workflow's logic runs as a Script or a Query, and a write is a state

A `command` runs one program, and a Machine had no other place for logic that needs many programs or many calls. So an
Assistant put 218 lines of a Workflow's logic into a Sandbox Image, where no person reviews it with the Machine, no
typecheck reads it, and each change needs a new image. The other way out was one long `sh -c` line.

The requirement is a place for that logic that is in the Instance, that is ordinary TypeScript beside the Machine, that
never holds a secret, and that does not weaken the rule that an Effect with a right runs at most one time
([ADR-0067](0067-an-effect-is-an-actor-slot-and-runs-at-most-once-unless-marked-idempotent.md)).

## Decision

- **The Sandbox Image supplies tools, and holds no logic of a Workflow.** The logic of a Workflow is in the Instance.
  jr2 does not enforce this rule. It supplies two kinds of Effect that make the rule easy to keep: a Script and a Query.
- **The logic of a Workflow has three places, and one question decides the place of a call: does it change something
  outside?**

  | Place    | What it does                                                                                  | What it cannot do                                            | After a lost pod                                      |
  | -------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ----------------------------------------------------- |
  | A Script | It starts programs in the Sandbox, reads and writes files there, decides, and returns a value | Make a call with a right: a secret, a push, a start of a run | `unknown`; jr2 runs it again only if it is idempotent |
  | A Query  | It makes calls that read, combines the answers, and returns a value                           | Start a program, or write                                    | jr2 runs the whole function again                     |
  | A state  | Each write: a publish, a merge, a comment, a label, a post, a migration                       |                                                              | The durable row of its Effect (ADR-0067)              |

- **A write is a state of the Machine, also when it is safe to repeat.** A state is tracked: a person sees it in the
  run, and after a loss jr2 knows from its row if the call went out. jr2 repeats a whole function after a lost pod, with
  each decision in it, so a write that is safe to repeat alone is not safe with the decisions around it. The cost was
  measured: five Workflows written both ways have the same count of lines and states.
- **A Script and a Query are Effects.** A state invokes one as it invokes a `command`. Every outcome is output, and
  neither throws into the Machine: `returned` with the value, `threw` or `invalid` with a message, `timeout`, or
  `unknown` with a reason. The `output` schema is required, and the Orchestrator checks the value with it. A value above
  1 MiB as JSON is `invalid`. The default timeout of a Script is one hour, as for a `command`. That of a Query is 10
  minutes, because a Query holds one of the Instance's query pods, and a look reads with it. A timeout covers each run
  of the function together, and its clock starts when the function first starts in a pod. The wait for a pod, for a
  bound of the Instance on its pods, and for a place in the script pod of the Workspace does not count: if it did, a
  Query behind 16 that hang would end `timeout` and never run. The wait of a pinned Script for its Command pod does
  count, because its function runs by then (ADR-0001), and `jr2 status` shows it in the operator's words. The wait that
  does not count has no bound of its own. `jr2 status` and `jr2 gates` show it with its reason, as for a Workspace that
  waits for capacity ([ADR-0064](0064-a-workspace-waits-for-capacity.md)), and an author who wants a bound on the whole
  puts an `after` on the state. When the state of a Script or a Query exits, jr2 ends the function and each program that
  it started.
- **A defect is no outcome, and a wrong input is one.** The state takes `onError` for a defect of the Machine or of the
  Instance (ADR-0067): no Workspace around a Script, no Worktree in its input under Repo Slots, a `sha` that is no full
  commit id, a function with no address, a workflow file that does not load in the pod. A pod that says so after the
  function started is a lost run, as a pod that is gone is: it had the function. An input that the `input` schema
  refuses, and a `worktree` that names no Worktree of the Workspace, are `invalid`, and nothing runs: an Agent or a
  Chart can give such an input. So is an input that the schema takes and the function cannot get: above 1 MiB as JSON,
  above the depth or the count of a plain tree, or with a key `__proto__`, `constructor` or `prototype`. The input is a
  plain tree before the `input` schema reads it, because a `transform` in the schema runs in the Orchestrator. In a
  Chart, a `sha` that is no full commit id is `invalid` too: the Chart got it from a reference, so an Agent gave it.
- **The ledger says where a function is.** The row of a Script or a Query has the object of its pod, the number of the
  run and the part of the timeout that is used, and jr2 writes it before the function goes to the pod. So a restarted
  Orchestrator goes on with the function in that pod, but for the read of a look, which it ends and starts anew
  (ADR-0011). It gives the function at least 30 seconds, because the pod can hold a result from the time when no
  Orchestrator was there. When a run is lost and a next one follows, the row says so, with the time that is used, so the
  wait for the next pod does not count when the Orchestrator starts again in it. A run that is lost while no
  Orchestrator is there counts until the next one hears of it, because nobody knows when it ended. A defect is on the
  row with its message, and a restarted Orchestrator gives the same `onError` and runs nothing. Each run of a function
  has an id of its own, and a pod starts one id one time. A function can have its outcome while a program runs, so the
  row names the run until jr2 ended its programs, and a restarted Orchestrator ends them. When the state exited, the row
  says where the programs are until their end is done, and a restarted Orchestrator ends them one time (ADR-0067).

### A Script

- **`script(fn, options)` runs `fn($, input)`.** `$` starts a program in the Sandbox of the Workspace that encloses the
  state. A Script with no such Workspace is refused when the Machine loads. Under a body with Repo Slots the invoke
  gives the Worktree, which is the working directory. A Workspace with no Repo Slot has `/work`.
- **`$` is not a shell.** It is a tagged template that makes a list of arguments by the rules of execa: the fixed text
  splits at spaces, and each value is exactly one argument, or one for each entry of an array. So text from the Sandbox
  can never add an argument or a second command. jr2 refuses, with a message that shows the correct form: a shell word
  or a quote in the fixed text; fixed text that touches an array; and the result of an earlier call as a value. An
  author who wants a shell starts one as a program.
- **A program that fails makes `$` throw.** A program that did not exit with code 0, or whose output is above the bound,
  throws unless the call says `nothrow`. Its `stdout` and `stderr` are apart, each bound to 1 MiB (one call can raise it
  to 16 MiB), and the outputs in flight of one Script to 32 MiB together. A program counts there with the bound of both
  streams until it ends, so one with a bound of 16 MiB runs only when no other output is in flight. At most 8 programs
  of one Script run at one time. One run of a Script makes at most 10,000 calls, its programs and its file calls
  together. No option raises that, because one program can work on many files. A file that the function reads or writes
  in the Sandbox has the bound of a program's output.
- **The answers in one pod have 32 MiB together, across the functions of the pod.** One script pod serves each Script
  with no `pin` of its Workspace, and its memory (ADR-0060) does not hold 32 MiB for each of them. So the Orchestrator
  counts the bytes of each answer from the time when it sends them until the pod says that the process of the function
  has them. Each answer counts as at least 64 KiB, so a pod that never says that gets at most 512 answers. An answer
  above the bound waits in the Orchestrator, in the order of the answers. A program that runs holds nothing of this
  bound, so here a long program of one Script stops no other Script: the bound of the Harness below counts it. The
  function runs while its answer waits, so this wait counts in the timeout. `jr2 status` shows a wait of more than one
  second with its reason, as the wait for a pod. The Orchestrator cannot bound the bytes that Scripts of one pod write
  at one time. The count of a function starts again when its connection to the pod is lost, and after a restart of the
  Orchestrator, because the word of the pod can be lost too. So for that time the pod can hold more than the bound.
- **At most 4 Scripts with no `pin` of one Workspace run at one time.** They share one script pod, and each function
  there is a process with memory of its own. The number and the memory of the pod are one choice (ADR-0060). A Script
  above the bound waits, in the order of the asks, and it holds its place until its function ended in the pod. When the
  pod gives no word of that end, the Orchestrator sends the end again until the pod takes it or is gone. The pod holds
  the same bound: it counts the processes of its functions, and a function above the bound waits in the pod, for the
  same reason in `jr2 status`. The count of the Orchestrator is lost when it starts again, and then a Script that waited
  can come before those that run. A Script that went on while the Orchestrator started again never waits. The bound has
  no key in the config, because the operator gives the memory.
- **The outputs that the Harness holds have 64 MiB together, across the Effects of the Workspace.** The Harness has one
  memory for each Turn and each program of its Workspace, and the 32 MiB of one Script do not bound the Scripts
  together. The bound and the memory of the Harness are one choice, measured with a Turn beside 4 Scripts at the bound
  (ADR-0060). It is never less than the 32 MiB of one program, or that program could never start. A program or a read
  counts with its bound until it ends, and then with its bytes. An answer that the Orchestrator read goes when a start
  needs its room. One that nobody read never goes for that: the start waits, this wait counts in the timeout, and
  `jr2 status` shows it. An answer that nobody read in 10 minutes makes room. A `command` in the Sandbox waits in the
  same way. So two long programs with a bound of 16 MiB for each stream stop each other call with an output in that
  Workspace until one ends: an author raises `maxOutput` only for a program that is short.
- **A program starts at most one time.** When jr2 cannot know how a program ended, the Script ends `unknown`, and the
  function cannot catch that. `idempotent: true` is the author's claim that the whole Script is safe to run again, also
  for each of its programs. jr2 then ends each program of the lost run and runs the Script again, at most 3 times in
  all. When it cannot end them, the Script ends `unknown`. The row of the Script names each program before jr2 starts
  it. When an Orchestrator ended between the two, and the Harness does not know the program, jr2 cannot tell if the
  start arrived: it does not start the program, and its end is not known. The Effector takes one start for each number,
  so jr2 sends the start of a pinned Script again. A Command object that the API server does not take is a lost run of a
  pinned Script, and no defect. A run that is lost before its function started is made again for each Script, also with
  no mark, because no program of it started. It counts as one of the 3.
- **A Script holds no secret and makes no call with a right.** It has no list of Effects. A value in the `env` of a
  program is a plain value.
- **A Script is not Workspace code, and each program that it starts is.** Each value that a Script reads from the
  Sandbox is the word of the Sandbox.
- **The output has no list of the programs.** The status of the run, behind `read` (ADR-0014), has the command line of
  each program that a Script started, cut at 1000 characters, and how it ended: the newest 20 of its newest run, for the
  newest 20 Scripts of the run that ended and each one that still runs. The status has each Script and each Query that
  runs now and the newest 50 that ended, and it counts the older ones, because a look or a loop makes one with each
  pass. The command line is there because a person who validates a run asks first what it did, and the feed keeps
  nothing. So an author gives no token as an argument: a Script holds no secret of jr2's, but it can read a file of the
  Sandbox that has one. The `env`, the `stdin` and the output of a program are not in the status.
- **A person reads the code of a Script and of a Query in the Console**, behind `read` (ADR-0032). It is the text that
  the author wrote. Node keeps the place of each character when it takes the types off, so jr2 finds the function in the
  files of the Assembly and cuts the same place out of the file. It gives the text that Node has, with no types and no
  file, for a function of a package and for one that is in two places. Rejected: make the author name the file, which a
  move of the file makes false; and a build step that records it, because an Assembly has none (ADR-0069).
- **`pin: true` runs the programs on a commit.** The input then has `sha`, the full commit id, and `worktree`, which
  says the Repo Slot: a Worktree that a cut made, or the default Worktree of the slot, which needs no cut, because the
  Effector takes the commit by its id and reads no branch and no file of the Worktree (ADR-0068). The function gets
  `sha` and not `worktree`, and its working directory is the clone. So a pinned Script needs a Workspace with a Repo
  Slot. Each program and each file call of a pinned Script runs in one Command pod with no secret, on a clean clone of
  the commit that the input names
  ([ADR-0068](0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md)). It proves that these
  programs ran on a clean clone of this commit, on a clean machine, with no Effect secret. It does not prove that the
  tests of the commit are honest: after the first program of the commit runs, each answer of that pod is the commit's
  word. So the function reads each fact that matters before it starts a program of the commit, and the docs say so. The
  pod has the image of each Command pod of its Workspace (ADR-0068) and the Size and the Egress list of the Workspace.
  Neither a `command` nor a Script takes an image: the Workspace states one for its Command pods, so the types refuse a
  second one. jr2 puts no Stand-in into that pod, but a program there that has the Stand-in of a Held secret that the
  Workspace grants can spend it (ADR-0068). A file that the Script makes is gone when the Script ends. A pinned Script
  reads, writes and starts programs only in the clone, in the `TMPDIR` of its programs and in `/tmp`, and another path
  fails with `EACCES`; a Script with no `pin` has no such rule. A file that it writes has the mode 0644, also when it
  replaces a file with an execute bit (ADR-0068).

### A Query

- **`query(fn, options)` runs `fn(calls, input)`.** `calls.<name>(input)` makes the call of that name in `uses`, a
  record of static definitions. The definition fixes the host, the secret and the method. The function chooses when it
  calls, and the input. A Query needs no Workspace.
- **`uses` takes only calls that read.**

  | Effect                                                                                 | In `uses`                                                                                              |
  | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
  | `http` with GET or HEAD, marked `idempotent: true`                                     | Yes                                                                                                    |
  | `mcp.read` and `mcp.prompt`, marked `idempotent: true`                                 | Yes                                                                                                    |
  | `http` with POST, and `mcp.call`                                                       | Only with `reads: true`: the author's statement that the call changes nothing. It implies `idempotent` |
  | `http` with PUT, PATCH, DELETE or OPTIONS                                              | Refused, always                                                                                        |
  | `http` with a file as its body, `push`, `dispatch`, `command`, a Script, another Query | Refused                                                                                                |
  | A definition with an Open part                                                         | Refused                                                                                                |

  The check runs when the Machine loads, and the types refuse what they can show. Each refusal says that a write is a
  state, also when it is safe to repeat. `jr2 up` prints for each Query its hosts, its methods and its secrets, and each
  call with `reads: true` on a line of its own.

- **jr2 enforces the method and the marks, and promises "reads" of no Query.** It cannot know what a service does with a
  request. The bound of a Query whose function is subverted is each request that the definitions of its `uses` and their
  input schemas accept. With a POST marked `reads: true`, the function chooses the body, so `jr2 up` says on the line of
  that call that the function chooses the body, and it and the docs advise a token that can only read.
- **A call throws on a failure.** For `http` a failure is an outcome that is not `response`, a status that is not 200 to
  299, a body that was cut, or a body that the definition's `output` schema refuses. For `mcp` it is an outcome that is
  not a result, an error result, a result that was cut, or a result that the definition's `output` schema refuses. The
  error has the name of the call, the outcome, the status, the headers, the body and the reason. A call can name the
  statuses that it takes as data (`nothrow: [404]`). The function can catch the error and call again; jr2 does not try
  again by itself. So a call that the Effector had and lost is `unknown`, and jr2 does not send it again. A call that
  jr2 did not make also throws, with the outcome `refused`: its input is wrong, the Query is at its bound of calls, or
  the Effector refused the request as malformed, which a next run of the function would meet again. `retry()` is a
  helper for that loop, and it waits at most 60 seconds for a `retry-after` that a server gives. It does not repeat a
  `refused`.
- **jr2 runs the whole function again after a lost pod,** at most 3 times in all, then gives `unknown`. A call of a
  Query has no durable row, so after a restart of the Orchestrator, or a lost connection to the pod, jr2 can send the
  same call again. The Effector drops the outcome of a call as soon as the Orchestrator has it (ADR-0068).
- **The bounds:** 8 calls of one Query at one time; 1000 calls of one run of a Query, which an option raises; 4 MiB for
  the body of one call, which the definition raises to at most 16 MiB; 32 MiB for the bodies in flight of one Query.
- **A Query never sees a secret.** Each call runs in the Instance Effector, as that Effect does in a state.
- **A Query can be the read of a Gate's look and of a Source** ([ADR-0011](0011-workflow-defined-events.md),
  [ADR-0017](0017-pool-over-a-source-port.md)). A Script cannot: a look often waits when no Workspace is open. What the
  look or the Source gets is the output of the Query, as the `onDone` of a state gets it: `returnedOf(output)` is the
  value. The items of a Source are that value, when it is a list.
- **A Query with one call and no logic is wrong.** That is an `http` state with an `output` schema (ADR-0067).

### The function and its code

- **The function is in the workflow file or in `lib/`.** It imports files of the Instance and the npm packages of the
  Instance, and it can read a file of the Instance as text.
- **`script()` and `query()` refuse an option that they do not have.** For one that an author can expect (`uses`,
  `secrets`, `env` and `image` on a Script; `secrets`, `worktree` and `pin` on a Query) the refusal says what to write
  in its place. jr2 reads `worktree`, and `sha` with `pin`, itself, so the `input` schema of a Script cannot have them,
  and it is a `z.object`, because jr2 reads its keys. With no `input` schema, the input of a Script is `{}`, with `sha`
  for a pinned one, and a Query has none. jr2 drops each other key that the state gives, and the types refuse a
  parameter whose type no schema reads. The function gets its input as JSON, so a schema that gives a value with no
  plain JSON form is `invalid`. A function always returns a value: no value is `invalid`, and an `output` schema that
  accepts only that is refused.
- **A function has an address.** The Orchestrator names a Script or a Query to a pod by the workflow file and the path
  of its slot from the exported Machine. The pod imports the same file and walks the same path. A path goes through the
  keys of `actors`, into each child Machine, the worker of a Pool, the read of a Gate's look and the read of a Source; a
  slot that a Machine lends to a Chart has its key in `lends.effects`. So a function has no address when no key leads to
  it: when it, or the Machine around it, is written directly in an `invoke` or a `spawnChild`, or when it is the `next`
  of a Source. `jr2 check`, `jr2 up` and the publish refuse such a function. A Script or a Query that a function makes
  at run time has no address either, and no walk can see it, so its start is refused. Because the pod imports the file,
  the top of a workflow file runs in the Orchestrator and in each pod, and it must give the same result in both.
- **The pod gets the tree of the Assembly that the run holds, on the wire, without `images/` and `jr2.config.ts`.**
  There is no bundle ([ADR-0069](0069-the-orchestrator-is-a-kit-image-and-an-instance-publishes-its-assembly.md)). The
  pod's image has the packages of the Kit image at the Orchestrator's version. For an Instance with a Script or a Query,
  `jr2 up` prints the size of the tree, as the archive that goes to the pod, and refuses one above 32 MiB.
- **A Machine lends a Script or a Query to a Chart as each other Effect**
  ([ADR-0070](0070-a-machine-lends-its-parts-to-a-chart.md)). The function is the author's, its address is the slot in
  `lends.effects`, which `jr2 check` verifies too, and the Chart fills only the input. It routes on the outcome with the
  guard `jr2.returned`.
- **A function keeps nothing.** Each Script and each Query is a new process. There is no journal and no replay, and the
  clock and random numbers are ordinary. A function goes on when the Orchestrator restarts.

### Where a function runs

- **A function never runs in the Orchestrator's pod, or in a container beside jr2's own programs.** A container is not a
  sufficient boundary between the author's code and the Orchestrator's keys, its store and its main thread.
- **A Script runs in a script pod.** It is a pod of jr2 with Node and nothing else: no secret, no network, a read-only
  file system but for a private temporary folder, and a kernel of its own
  ([ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)), because the author's
  code and its npm packages read the output of Workspace code there. One script pod serves the Scripts with no `pin` of
  one Workspace of one run. It takes the selection of that Workspace (ADR-0052), and it is deleted when that Workspace
  closes, at the latest with the Workspace object (ADR-0001). A pinned Script gets a pod in which no function ran, a
  ready one or a new one, so that an earlier Script that read hostile text cannot forge its verdict. ADR-0001 bounds the
  script pods of one Workspace.
- **A Query runs in a query pod.** It is a pod of the same kind on the node's kernel, for one Query. jr2 deletes it when
  the Orchestrator has the result, and a retry gets a new pod. It lands where an ordinary pod lands, only on a node that
  has the Proof of its Requirement (ADR-0052, ADR-0089). The reason for the node's kernel: the code is the author's, it
  starts no program, the pod holds nothing, and the pod reaches nothing. A guard parses the same bodies in the
  Orchestrator's process today, so a query pod is a safer place for that parse than the one that jr2 accepts.
- **An Instance keeps a pool of ready script pods,** of a size that the config fixes for each selection that a Workspace
  with a Script has (default 1, and 0 is permitted), and none when no Workflow has a Script (ADR-0052). A rule for a
  Sandbox is not a rule for a script pod: a Sandbox lives for a long time, and a Script can be shorter than the start of
  a kernel. The pool holds only pods that ran no function and hold no Assembly, and a pod never goes back to it. A query
  pod has no pool.
- **An Instance has two bounds on its query pods:** how many exist at one time (default 16), and how many start in one
  second (default 2). A read above a bound waits, and `jr2 gates` shows that it waits.
- **The operator makes each pod and the Orchestrator only asks,** as for a Sandbox
  ([ADR-0001](0001-agent-sandbox-runs-a-sandboxs-pod-the-operator-composes-it-and-the-orchestrator-only-asks.md)). Each
  pod keeps the `restricted` baseline ([ADR-0005](0005-sandbox-pod-composition.md)) with one user.

### What holds for each pod of a function

- **A pod sends a name and an input, and nothing else that the Orchestrator takes as true.** For a call, a query pod
  sends the name of the call and an input. For a program or a file, a script pod sends the request of `$`: an argv, an
  env, a stdin, a path, a bound on the output. Each pod also sends feed lines, one result, and for each answer the word
  that the function has it. A pod that does not say that stops only the functions of that pod. The Orchestrator builds
  each request from its own definition of the run's Assembly, and runs the input schema itself. It takes no url, method,
  header, name of a secret, run, Workspace or id from a pod as true. The Instance Effector accepts each pair of host and
  secret of the Instance, so the Orchestrator is the only check.
- **The Orchestrator reads each frame of a pod as hostile.** It bounds the size, the depth, the count and the rate. The
  rate is one over time, and a pod can send at one time what the rate gives in 10 seconds, because the frames of an
  honest pod can wait in the network and then come together. It is the rate of the run, so a new connection gives a pod
  no more. A pod that breaks one of these rules is no loss: jr2 ends the function `unknown` and does not run it again.
  The count of the frames does not bound the work of the main thread, because a long argv costs much more than a short
  one. So the Orchestrator also reads at most 2 MiB of JSON of one function in one second: the heads of the frames, and
  the inputs of the calls of a Query. A pod that sends more breaks no rule: the Orchestrator reads it later, and an
  honest function only becomes slower. The Orchestrator makes each value of a frame a plain tree with no key
  `__proto__`, `constructor` or `prototype` before a schema reads it: a returned value before its `output` schema, and
  the input of a call or of a program before the Orchestrator uses it. No step after that check can throw on the main
  thread.
- **A pod reaches nothing.** It has no ServiceAccount token, no service links, no variable or volume of the
  Orchestrator, no egress, and ingress from the Orchestrator alone. A Trial proves this on each node for a pod on the
  node's kernel. Such a pod also has a seccomp filter of jr2's own, which `jr2-launch` puts on it before the function
  starts: it refuses a vsock socket and a new user namespace, whatever system call asks for one, and the same Trial
  proves it ([ADR-0089](0089-jr2-states-what-a-sandbox-requires-of-its-cluster-and-proves-it.md)). This is a closed
  network, and no hold against hostile code: a query pod still has the other system calls of the node's kernel.
- **The Orchestrator dials the pod, and the key of that wire names that one pod.** It is never the Instance token or a
  key of an Effector's wire. The pod gives the random value of its object before the Orchestrator sends anything, and
  the operator dials no such pod (ADR-0058).
- **The end of a function belongs to the Orchestrator.** After it, the Orchestrator accepts no program request, feed
  line or result of that function. It deletes a query pod and the pod of a pinned Script. A script pod gives a kept
  result to the Orchestrator alone, by an id that the Orchestrator made, until the function ends, and never after it. In
  the pod, the end kills the process group of the function. A process that the function started in a group of its own
  stays until the pod ends, which is one more reason that a pinned Script has a pod in which no other function ran.
- **A line that a function writes to the run's feed is marked as the function's,** bounded in length and rate, and has
  no control character, and no format character that hides a part of the text or turns its direction.

## Considered options

- **Logic in the Sandbox Image, or one `sh -c` line.** Rejected: this is the fault that the decision answers. The image
  is built and reviewed apart from the Machine, and a shell line has no types and no test.
- **A function in the Orchestrator's process, in a thread of it, or in a container of its pod.** Rejected: the
  Orchestrator makes no call out of the Instance for a run (ADR-0011), and the author's code would run on text of the
  Sandbox beside the store and the keys of each Effector's wire.
- **A Script that also makes calls with a right.** Rejected. Five Workflows were written this way: in each one a call
  whose output nobody read failed with no error, and each call needed a durable row, a count limit and a warning of its
  own to stay at most once. A function with `$` and a credentialed read can also write what the token reads into the
  Sandbox, where an Agent reads it.
- **A Script with no calls, and no Query.** Rejected: six Workflows were written this way, and three were hurt where
  reads could not be combined. A list with pages, a read that depends on another read and a try again after a 503 each
  became many states.
- **The `idempotent` mark as the rule for `uses`.** Rejected: the mark is about one call, and jr2 repeats the whole
  function. Six of six authors, as a test, marked a write and put it into a Query, and a lost pod then sent it 2 to 4
  times.
- **A journal of each call and a replay of the function.** Rejected: the function would have to be deterministic, which
  ordinary TypeScript is not, and the journal protected only a write in a function.
- **One helper with a limited `uses` in place of two.** Rejected: the pods differ, a Query needs no Workspace, and in
  ten Workflows no function wanted both programs and calls.
- **A user id for each function of a pod, or a second container that supervises the function.** Rejected: the first
  needs a capability that the `restricted` baseline does not give. The second would protect only the key of the wire,
  which gives no right, and it cannot give a sure end of the function. A fresh pod for a pinned Script, and the rules on
  the key and on the end of a function, do that work.
- **A kernel of its own for a query pod.** Rejected for now, and the pod holds nothing and reaches nothing. On a kind
  node with jr2's Kata, a Query started in 4.0 s at the median and not in 1.5 s, its pod used 440 MiB and not 139 MiB,
  and it cost 3.8 CPU seconds and not 1.3. It can become a choice of the Instance.
- **One query pod for each run, or a pool of query pods.** Rejected: the workers of a Pool would share a pod, and a pod
  that ran a function is not clean. The function of a Query starts about 1.5 s after the entry of its state. How much of
  that a warm pod saves is not measured.
- **A helper that takes a GraphQL document as a literal and refuses a mutation.** Not built now: it needs a parser, and
  no Workflow of ten used GraphQL. Until then, a subverted function chooses the body of a POST marked `reads: true`.
- **A type that marks each value of a Script as the word of the Sandbox.** Rejected: it would be in each field of each
  Machine's context, and it protects nothing at run time.

## Consequences

- **An author learns one rule and three places.** Four authors who were not told of the test put each of 13 writes into
  a state from their first draft. The one part that no author met unasked is the refusal that names `reads: true`.
- **A read of a look costs a pod.** On a kind node, the function of a Query started 1.5 s after the entry of its state,
  at the median and at the most of 32 runs, and its pod used about 1.3 CPU seconds and 139 MiB. So 200 open Gates that
  read each minute need 3.3 query pods in each second, and about 4.3 CPUs for the pods alone. The default bound of 2
  starts in one second (`functions.queryPodStartsPerSecond`) permits 120 reads in one minute, so the reads of 200 such
  Gates wait. A Hook that makes a look read again (ADR-0011) and the two bounds of the Instance are the answer, and a
  short `every` is the wrong tool.
- **A pinned Script costs two pods:** a fresh script pod and a Command pod of the Workspace's Size.
- **The docs must name where a false value becomes the input of a call with a right,** because the design has no
  mechanism there: a guard on the value of a Script in front of a write, the commit of a `pin`, the sha256 of a file,
  the input of a Query, the arguments of a write, the `until` of a look, and the items of a Source that reads with a
  Query. For each one the docs say: use a pinned Script, a pinned `command`, an `http` state or a Gate.
- **What jr2 tells of a Script, a Query and their pods** (the metrics, the spans and the log lines) is in
  [ADR-0087](0087-jr2-tells-what-it-does.md). The wait for a pod has a metric and a span of its own, because the timeout
  does not hold it.
- **A line that a Query writes to the run's feed can hold what a token read,** and it does not go through the Machine.
  The docs say so.
- **Each pod of a function holds the code of each Workflow of the Instance.** A subverted Script can copy it into its
  Sandbox. The docs say so. The function's user can also write that tree in its own pod, which is one more reason that a
  pod serves one unit and is never ready again.
- **A query pod can land on the node of the Orchestrator or of the Instance Custodian.** It shares the node's kernel
  with them, so a fault of that kernel that a response body can reach puts their secrets in reach. That is the price of
  the node's kernel for a Query, and the Requirement "A query pod is closed" bounds what such a pod can try.
- **What a start costs, measured with the build** on one kind node of 16 cpu with jr2's Kata, from the entry of the
  state to the first line of the function, at the median of 32: 0.60 s for a Script in the script pod that its Workspace
  has, 1.2 s for the first Script of a Workspace and 1.3 s for a pinned Script, each with a ready script pod, 4.3 s for
  a pinned Script with no ready pod, and 1.5 s for a Query. The time that jr2's own start of the function takes is in
  each number. A read of a look with one call had its value 1.5 s after its start. Not measured: a node of another kind,
  arm64, and the load of the wire on the Orchestrator's main thread.
