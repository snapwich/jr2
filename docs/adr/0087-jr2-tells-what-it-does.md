# jr2 tells what it does

A person who reads a run after it ended wants to know what went wrong under it: why an Agent's processes ran out of
memory, why a Sandbox went away, why a Turn failed. Most of those facts are in the pod where they happen, and a
Custodian's log goes away with its pod. The memory guard acts on a kill
([ADR-0061](0061-a-memory-kill-ends-the-agents-processes-not-the-sandbox.md)), and a Notice tells an Agent what happened
to its machine ([ADR-0062](0062-jr2-briefs-the-agent-on-its-seat-never-on-its-task.md)), but a Notice is for the Agent,
and it says only what an Agent can use.

A cluster that keeps its pod logs in a log store keeps the rest. There a person finds the lines of each component of jr2
by their facts, and a store can read a line by its facts only when the line has a form that it knows.

The requirement: the run's record keeps each thing that went wrong under the run, once, with the facts that a person
needs to diagnose it, for as long as jr2 keeps the run. Each line that jr2 logs has one form, which a log store can read
and which a value cannot break. What an Agent or a model reads does not change.

## Decision

- **An Incident is on the run's record.** An Incident is something that went wrong under a run and that a person can
  want to diagnose, whether or not it ended the run (GLOSSARY.md). Its kind is one of seven: `memory-kill`,
  `kernel-kill`, `sandbox-lost`, `harness-restart`, `runaway`, `provider-error` and `orchestrator-restart`. Each
  Incident has `at`, its time. It has `workspace`, the name of the Sandbox, and `agent`, the Agent's name, when its
  witness can tell them. Then it has the facts of its kind:

  | Kind                   | What happened                                             | Facts                                                                                                                 |
  | ---------------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
  | `memory-kill`          | The guard killed the Agent's processes                    | `peak` and `limit`, the guard's own words; `top`, the processes that held the most memory                             |
  | `kernel-kill`          | The kernel killed for memory                              | `processes` and `cause` of a kill that the guard counted; `reason`, `exitCode` and `limit` of an end of the container |
  | `sandbox-lost`         | The Sandbox is gone                                       | `reason`, jr2's word for how; `message`                                                                               |
  | `harness-restart`      | A Harness started again under a Turn                      | `harness: "instance"` for the Instance Harness; else the Custodian's end, `reason` and `exitCode`                     |
  | `runaway`              | A Turn was a Runaway                                      | `reroll`: whether the Agent may try again; `message`                                                                  |
  | `provider-error`       | A Turn failed on its model provider                       | `limit`: whether it was provider pressure; `message`                                                                  |
  | `orchestrator-restart` | The Orchestrator started again and re-attached to the run | none                                                                                                                  |

- **An Incident has a key, made from what witnessed it, and a second witness adds nothing.** One Incident can reach the
  Orchestrator on more than one path, and a stream can come again after a re-attach. The keys are saved with the run, so
  a replay, a second witness or a restore adds nothing. A key names a pod by its UID, not by its name, so a Sandbox that
  is made again under the same name has keys of its own. When no witness gave the UID, the key uses the Sandbox's name.
  When a later witness of an Incident has a fact that the kept Incident does not have, the record adds that fact, and it
  changes no fact that it has.
  - **`memory-kill`:** `guard:<sandboxUid>:<killId>`. The witnesses are the kill on the stream of a Turn; the Harness's
    list of kills (`GET /memory-kills`), at each admission and each step boundary; and the read before the delete
    (below). Each witness gives the time of the kill, which the Harness sends: a stream can be read long after the kill,
    for example again after the Orchestrator restarts. A kill on a stream with no time (an older Harness) is left to the
    list. The kill on a stream names no Agent, because the guard kills the processes of each Agent in the Sandbox. From
    the list, `agent` is the first Agent in the kill's `told`.
  - **`kernel-kill`:** a kernel kill that the guard counted is `kernel:<sandboxUid>:<at>`, by the time of the kill. It
    comes from the list and from the read before the delete, with its count and its cause. An end of the Sandbox Image's
    container is `kernel:<sandboxUid>:<finishedAt>`, from the container's last end that the Workspace object's status
    keeps ([ADR-0063](0063-the-orchestrator-watches-the-cluster.md)). `OOMKilled` is the kernel at the container's
    limit: its cause is `limit`, with the limit where the Orchestrator knows it. `Error` with exit 137 has no cause and
    no limit: on Kata it is the end of the guest agent, which can come from Workspace code
    ([ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)). Another end is not
    an Incident of this kind.
  - **`sandbox-lost`:** `lost:<uid>`, by the Sandbox pod's UID, or by the Workspace object's UID when no pod was seen.
    The witnesses are the Lease's verdict while the Workspace runs and the continuity of its attach
    ([ADR-0021](0021-workspace-continuity-is-a-lease-that-answers-back.md)). A restore re-attaches each run, and the
    first verdict of a Lease finds a Sandbox that went away while the Orchestrator was down. The Orchestrator saw no UID
    of that Sandbox in this start, so the key is `lost:<name>@<bootId>`, by the Sandbox's name and the id of this start
    of the Orchestrator. A later Sandbox of the same name is seen, so it has its UID. When an Instance has a `reconcile`
    probe and the probe says that a run's live world is gone, the restore marks the run `lost`, and the run has the
    Incident `lost:gone-at-restore`, with the reason `gone-at-restore`, in the same save that marks it. The deployed
    Orchestrator has no such probe.
  - **`harness-restart` of a Sandbox's Custodian:** `restart:<custodianUid>:<n>`, one for each restart of its `harness`
    container, from 1 to the restart count of the pod, and at most the last 50. A new pod counts from 0 again. The
    witness is a watch that the Workspace holds while it is placed, provisioned, attached and running, so it also sees a
    restart between two Turns. After a `harness_restarted` Settlement, the Agent's Actor also reads the pod, for at most
    2 s, until the count is above the count at the Turn's start. Only the newest restart has the container's last end
    and its time: the status keeps only the last end. A watch tells the count again each time that it starts, so the
    record keeps the highest restart of each Custodian pod, and a restart at or below it adds nothing.
  - **`harness-restart` of the Instance Harness:** `restart:instance:<boot>`, by the `boot` of the new Harness, which a
    `harness_restarted` Settlement of a rebuild carries
    ([ADR-0027](0027-the-harness-is-jr2s-own-server-flue-retires-the-wire-stays.md)). The Instance Harness serves the
    Turns of many runs, so each run that it touched has the Incident. A Settlement with no `boot` (the cut of a drain)
    gives `restart:instance:<submissionId>`.
  - **`runaway`:** `runaway:<submissionId>`. `reroll` is the Actor's own decision
    ([ADR-0035](0035-a-runaway-turn-is-ended-rerolled-once-then-a-fault.md)).
  - **`provider-error`:** `provider:<submissionId>`, when the Settlement's error has `provider` (below).
  - **`orchestrator-restart`:** `restart:orchestrator:<bootId>`, where `bootId` is a random id of one start of the
    Orchestrator. A restore adds it when it re-attaches the run, and a second restore in the same process adds nothing.

  These records are not the Notice ledger. A Notice and an Incident can tell the same kill, and neither changes the
  other.

- **The guard names the processes of its kill, for a person.** Before it kills, the guard stops each process that it
  will kill (SIGSTOP), so that none grows while it reads them. Then it reads `/proc/<pid>/status` of at most 64 of them,
  for at most 5 ms, and keeps the 5 that held the most memory, largest first. Then it reports the kill and sends
  SIGKILL. The size of a process is `RssAnon` + `RssShmem`: the memory that the guard reads in its cgroup (anon +
  shmem), less the page cache. The name is the file name of the process's program (`/proc/<pid>/exe`), and the process's
  `comm` after a `:` when the two differ: `node:MainThread`, `bash:build.sh`. Each of the two alone can hide what ran: a
  runtime gives its main thread a `comm` of its own, and a script has its interpreter as its program. When the guard
  cannot read the program, the name is the `comm`. A process of the Sandbox sets its `comm` and names its program file
  itself. So the guard writes each control character as U+FFFD and sends at most 64 bytes of JSON text. A pid that the
  guard cannot read (it ended, or `hidepid` hides it) is left out, and the kill still happens. Measured on a 16-core
  development host (2026-12-14), the stop and the read take a median of 45 µs for 5 processes and 413 µs for 64, and at
  most 3.6 ms in 50 tries. A unit test fails when the median passes the bound of 5 ms by more than 1 ms. A kernel kill
  names no process: the kernel's count does not say which process it killed (ADR-0061). The list goes on the kill's
  frame, into the Harness's list and to the Orchestrator, as `top`. No Agent reads it: the Notice, the `bash` verdict
  and the Briefing do not change.

- **The guard keeps a running peak.** The peak is the most memory (anon + shmem) that the guard read since it started.
  It never goes down: not after a kill, and not when the limit changes. The guest agent sends it to the Harness as a
  `memory-peak` frame, with the last limit that the guard read: once at the start of each connection, then each time the
  peak passes the last peak sent by 1/64 of the limit, at most once a second. The Harness keeps the largest. These
  frames do not count against the bound of kill reports (ADR-0061).

- **The Harness of a Sandbox reports its Workspace's figures.** The report is `WorkspaceReport`:
  - `at`: when the Harness made the report.
  - `memory`: `peakBytes`, the guard's running peak, and `containerLimitBytes`, the limit of the Sandbox Image's
    container. Absent when the guard sent no peak.
  - `refusals`: the counts of `proxy` since its start, with `boot`, a random id of that start. Absent when `proxy` gave
    no count. `egress` counts the connections and the requests that the Egress list refused. `dns` counts the queries
    for a name that is not on the list, apart from `egress`, because one lookup can send several queries
    ([ADR-0084](0084-a-sandboxs-only-network-leads-to-the-custodian.md)). `dialGuard` counts the dials of `proxy` that
    the dial guard refused. The dial guard refusals of the Effector are not in it. Each refusal is counted, also one
    whose log line the limit of refusal lines held back.

  `proxy` serves its counts on the pod's loopback (`GET /_jr2/refusals`,
  [ADR-0059](0059-a-harness-holds-stand-ins-and-the-custodian-holds-the-keys.md)). The Harness reads them again at the
  end of each Submission, and does not wait for them. Each Settlement of a Sandbox's Harness carries the report that the
  Harness holds then, because a Settlement is made at once. `GET /report` answers the report after one read of the
  counts, bounded at 1 s. The Instance Harness holds no Workspace: its Settlements carry no report, and `GET /report`
  answers 403. The Orchestrator checks each report for its shape and uses it whole or not at all. A Settlement with a
  report that is out of its shape is kept without the report, and the Orchestrator says so once in its log.

- **The record folds the reports, and never counts a figure twice.** The run keeps one entry for each Sandbox, by its
  name and its pod's UID. The peak of an entry is the largest that a report gave. Within one `boot` of `proxy`, a count
  only goes up, so the entry keeps the largest count of each `boot`, and its figure is the sum over the boots. An entry
  keeps the counts of 8 boots apart. Past that, the oldest boot is added to the next one, and its id goes to a list of
  folded boots, of at most 64. A report of a folded boot is not counted, and nor is a report of a new boot that would
  fold one more past 64. So a figure can be too low, and it is never too high.

- **The Orchestrator reads each Sandbox once more before it deletes it.** Before each delete of a Sandbox (the end of
  its Workspace, a failure that goes up through it, a cancel, the delete of a stopped run), the Orchestrator reads
  `GET /report` and `GET /memory-kills` at the same time, over the placement's mutual TLS, and the container's last end
  from its watch. The whole read has a bound of 2 s, and a read that fails or takes longer gives what came. The report
  is folded in as `final`, and each kill and the last end are Incidents, so a kill after the run's last Settlement is on
  the record too. The read writes into the live run. When the run has ended, it writes into the run's saved blob with
  the store's `amend` ([ADR-0065](0065-a-persist-survives-a-crash-and-history-is-kept-for-a-set-time.md)). The `final`
  figures can thus come up to 2 s after `jr2 run` returns. A run that ends with a fault keeps its Sandboxes
  ([ADR-0012](0012-workspace-wrapper-machine.md)), so they get no such read.

- **The record has bounds.** A run keeps the last 50 Incidents that it recorded. Past that, the first recorded is
  dropped: its kind is counted in `incidentsDropped`, and its key is kept, with the last 200 such keys, so that a late
  witness of it adds nothing. It keeps the highest restart of the last 50 Custodian pods that restarted. A run keeps the
  figures of its newest 50 Sandboxes. A `reason` or a `message` is cut to 1024 bytes, at a code point. A kill names at
  most 5 processes. A standing Pool's run keeps only the newest of each, as any run does
  ([ADR-0017](0017-pool-over-a-source-port.md)). Measured at every bound, the record adds about 239 KB to a run's blob,
  and about 751 KB when each text is of control characters, which JSON writes in 6 bytes each.

- **The record is behind `read`.** `GET /runs/:id` gives a Caller with the `read` scope `incidents`, `incidentsDropped`
  and `workspaces` in the run's status, and its feed (`GET /runs/:id/events`) carries them. An `answer`-only Caller and
  the open observation get none of them: `observe()` does not carry them
  ([ADR-0014](0014-observation-is-open-run-state-is-not.md)). A process name, a reason and a message are data of a
  Sandbox, a provider or the cluster, as `context` can be. A blob with none of the fields shows none of them.

- **A provider error comes from a source that jr2 trusts.** A Settlement's error has `provider: { limit }` when the Turn
  failed on its model provider (ADR-0027). In jr2's engine, it is set when the last model answer ended in a provider
  error after the Harness's retries, and `limit` is true when that error is provider pressure
  ([ADR-0064](0064-a-workspace-waits-for-capacity.md)). In a guest harness
  ([ADR-0086](0086-a-guest-harness-runs-in-the-sandbox-and-the-harness-drives-it-over-the-guest-agents-stream.md)), the
  text of a failure comes from the Sandbox, so it is never the source. `proxy` counts the calls of the Turn that failed
  upstream, and gives the counts in its answer to the withdraw of the Turn's token, as `failed: { limit, other }`.
  `limit` counts an upstream answer of 429 or 529. `other` counts another upstream status of 500 or more, a call that
  got no answer (the dial guard refused the target, the upstream could not be reached, or it did not answer), and an
  answer that ended before its end while the token was live. A call that the withdraw ended, a call whose client went
  away first, and a call that `proxy` refused itself are not counted. The Harness sets `provider` only when a count is
  above 0, and `limit` is true when `failed.limit` is above 0.

- **The Orchestrator prints one `jr2.incident` line for each new Incident.** It prints the line on stderr, where its
  other lines of a run go, after the record holds the key. A crash between the print and the save can print a line
  twice, and the record keeps the Incident once. The line is:

  ```text
  jr2.incident kind=<kind> run=<run id> workflow=<workflow> at=<time> [workspace=] [agent=] <facts> [cut=] [msg=]
  ```

  | Kind                   | Facts                                      |
  | ---------------------- | ------------------------------------------ |
  | `memory-kill`          | `peak= limit= top1=<name>:<bytes> … top5=` |
  | `kernel-kill`          | `processes= cause= limit= reason= exit=`   |
  | `sandbox-lost`         | `reason= msg=`                             |
  | `harness-restart`      | `harness=instance`, or `reason= exit=`     |
  | `runaway`              | `reroll=1` or `reroll=0`, `msg=`           |
  | `provider-error`       | `limit=1` or `limit=0`, `msg=`             |
  | `orchestrator-restart` | none                                       |

  A fact that the Incident does not have is left out. `<bytes>` is a whole number of bytes. A name can hold `:`, so a
  reader splits `top<n>` at its last `:`.

- **Every log line of jr2 has one form, and a value cannot add a pair or a line.** A log line is a line that a component
  of jr2 writes to its container's own output (stdout or stderr: the pod log) to tell a person what it did. A text that
  an Agent, a model or a process in a Sandbox reads is not a log line, and nor is the output of a CLI verb for a person,
  the answer of a verb or an exec probe, or what a runtime prints when its process dies.
  1. A line starts `jr2.<family>`. A family matches `[a-z][a-z0-9-]*`.
  2. Then only `key=value` pairs, one space apart. No bare words and no date: the container runtime stamps each line.
  3. A key matches `[a-z][a-z0-9_]*` and comes once at most.
  4. The order: `action=` or `kind=` when the line has one, then `run=`, then the facts, then `cut=`, then `msg=`.
  5. A value is bare only if it is not empty and matches `[A-Za-z0-9._:/@+,*-]+`. Each other value goes in double
     quotes.
  6. In quotes: `\"`, `\\`, `\n`, `\r`, `\t`, and `\uXXXX`, in lower-case hex, for each other code point outside
     printable ASCII. A code point above U+FFFF is its UTF-16 pair, `\uXXXX\uXXXX`. Each byte that is not a part of
     valid UTF-8 becomes `\ufffd`, one for each byte.
  7. Each value is cut at 300 bytes, at a UTF-8 boundary, before the escape. Then `cut=<key>[,<key>]` names the cut
     keys.
  8. Every value goes through rules 5 to 7, so a value from a Sandbox, a provider, a remote or a person cannot add a
     pair or a line.

  A text that can be longer than 300 bytes and whose every byte matters (a program's last stderr, whose cause is at its
  end; a reason that `jr2 up` shows a person; a list of names in one value) is written in parts: `<key>=` with its first
  300 bytes, then `<key>2=`, `<key>3=` and on, each cut at a UTF-8 boundary. Rule 7 cuts no part, and a reader joins the
  parts in their order. `logParts` of `log-line.ts` and `Parts` of the package `logline` make them.

  The family and the keys are words of jr2's code, so a wrong one is an error of the code, and a value is never refused.
  Only a function of the form makes a line, never a join of strings: `logLine` of `log-line.ts`, in `@jr2/orchestrator`
  and `@jr2/harness`, and the package `logline` of Go, in the `effector` and the `operator` modules. Each pair of copies
  is the same byte for byte, and a test fails when two copies differ. The CLI reads the lines of a Check pod with a
  strict reader of the form (`log-line-read.ts`), which gives no result for a line that is not wholly in the form.
  `packages/orchestrator/test/log-line-vectors.json` holds the lines that each implementation must make, the lines that
  each must refuse, and the parts that each must split a long text into. A test of the Orchestrator fails when a print
  site of its source gives a literal text in place of a line of the form.

- **A line says what happened in fixed words, and each fact is its own key.** `action=` is a short word of jr2's code
  that names what happened (`ready`, `refuse`, `restore-failed`), never data. An Incident's line has `kind=` in its
  place. A fact has the key that jr2 already uses for it elsewhere: `run`, `workspace`, `agent`, `effect`, `target`,
  `reason`, `status`. The message of an error is `error=`. Prose for a person, where a line keeps some, is `msg=`, last.
  One event is one line. A start that cannot serve is `action=exit error=…`, with `step=` before `error=` when the
  program names the step that failed (`config`, `start`, `listen`, `serve` and others). The form is the promise, and the
  keys of each line are examples: a line can get a key, and a reader that reads a line by its keys keeps working.

- **Each component writes its own family.** The form does not choose the stream: each family is on the streams of the
  table, and a reader of one stream reads only that stream.

  | Family               | Who writes it                                                        | Stream                                                                         |
  | -------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
  | `jr2.orchestrator`   | the Orchestrator                                                     | stderr; stdout for the space guard, the sweep of Command objects and a collect |
  | `jr2.incident`       | the Orchestrator, one line for each new Incident                     | stderr                                                                         |
  | `jr2.harness`        | the Harness, of a Sandbox's Custodian or of the Instance Custodian   | stderr; stdout for `action=ready` and `action=drain`                           |
  | `jr2.preflight`      | the check container of a Check pod, which `jr2 up` reads             | stdout                                                                         |
  | `jr2.custodian`      | `proxy`, in a Custodian (ADR-0059)                                   | stdout for each decision; stderr for a start that fails                        |
  | `jr2.effector`       | the Effector, with its guest agents' listener (ADR-0068)             | stdout                                                                         |
  | `jr2.guest`          | the guest agent and its memory guard, in the Sandbox (ADR-0061)      | stderr                                                                         |
  | `jr2.install`        | `jr2-install`, the init container that puts the guest agent in place | stdout for the install; stderr for a failure                                   |
  | `jr2.instance-cache` | the Repo cache's server (ADR-0051)                                   | stderr                                                                         |
  | `jr2.connector`      | the connector that the Effector serves for git (ADR-0068)            | the logger that its caller gives; no caller gives one, so no pod writes it     |

  `jr2.preflight` has no `action=`: a line names what it checked (`model=`, `mcp=`, or `guest=<n>`, the place of the
  guest harness in the check's argv) and its `result=` (`start`, `ok`, `fault`, `listed`, `models` and others). A list
  (the tools of an MCP server, the models of a guest harness) is a count and numbered keys,
  `tools=<n> tool1=… tool<n>=…`, so that the bound of 300 bytes cuts no list. A reason is written in parts. A tool name
  of more than 300 bytes is cut; `jr2 up` reads it as a name that no allowlist can hold, because an MCP tool name has at
  most 128 characters.

- **`run=` is on a line whose component knows the run.** The Orchestrator puts it on each line about one run. The lines
  of a Custodian (`proxy`, the Effector, the Harness of a Sandbox) and of the guest agent have no `run=`: a Sandbox and
  its Custodian serve one run, and the label `jr2.dev/run` of each pod names it
  ([ADR-0012](0012-workspace-wrapper-machine.md)), so a log store that keeps a pod's labels with its lines has the run.
  Nothing is added to a pod or a Sandbox to put the run on a line. The Instance Harness serves the Turns of many runs.
  Some of its lines about one Turn name the Agent (`agent=`) or its Instance ID (`instance_id=`), which starts with the
  run's id; the others name no run.

- **A stack trace follows its line whole.** Where a component prints a stack, the line in the form comes first, with the
  error in `error=`, and the frames of the stack follow on the next lines in the runtime's own text. A message can hold
  a newline, and only a value of the form escapes it, so the message is never printed outside the line: the Harness,
  when it cannot handle a frame of a guest agent, writes the error's name and message in `error=` and the stack from its
  first frame (`at …`); the Repo cache, for the text of Go's HTTP server, writes the text up to the `goroutine` line of
  a panic's stack in `error=`, and the stack from that line.

- **Some lines keep a form of their own.** Each has a reader that the form would break:
  - **The conversation lines** of the Harness (`[<agent>] [<iid>] …`, the run's story `[run] …`), and what `jr2 logs`
    prints. They are prose for a person ([ADR-0023](0023-the-harness-prints-the-conversation.md)).
  - **The Orchestrator's JSON announce line**, and its lines of a collect and of a restore
    ([ADR-0030](0030-a-snapshot-names-the-machine-it-was-written-under.md)). A program reads each as one JSON document.
  - **The stdout of `instance-cache status`**, and of its `probe` and `gc`, with their failure text. It is the output of
    a verb that `jr2 up`, `jr2 status` and `jr2 gc` run in the Repo cache, and they put the failure text in a person's
    error.
  - **The person verbs of `jr2-guest`.** They run in the Sandbox, for the person who runs them there.
  - **`jr2.routability`** ([ADR-0042](0042-ready-is-not-routable-an-admission-retries-its-connection.md)). Its reader in
    the `@kind` tier splits the line at spaces and cannot unquote a value.
  - **The operator's own log.** The operator logs through controller-runtime's logger, whose structured JSON also holds
    the lines of the library itself.
  - **The result of a short pod that `jr2 up` reads**: `jr2.fence-check <JSON>` of the Fence check
    ([ADR-0084](0084-a-sandboxs-only-network-leads-to-the-custodian.md)), and `jr2.node-read <JSON>` and
    `jr2.guest-read <JSON>` of the node read
    ([ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)). `jr2 up` takes each
    from the pod's termination message and parses it as one JSON document (the Fence check's is about 1,000 bytes). It
    is the answer of a program to a program, not a line for a person. The failure text of these pods becomes a
    termination message that `jr2 up` gives to a person.
  - **The failure text of the Sandbox's `preflight` step** (`jr2 preflight: …`). The step is a shell script that the
    operator writes into the pod spec, and a script has no function of the form.
  - **What a runtime prints when its process dies**: an uncaught error of Node.js, a panic of Go.

- **`jr2 status` shows the record to a person.** After the lines that it prints already, `jr2 status <run>` prints on
  stderr one `incident:` line for each Incident, in the order that the record holds them, one `incidents dropped:` line
  when the bound dropped some, and one `workspace` line for each Sandbox's figures, with `not final` until the read
  before the delete came. Each name and text on these lines is data: it is cut at 300 characters, and each control
  character, line separator and direction override becomes U+FFFD. The JSON on stdout is the run's status, with the
  fields above.

- **What the record does not hold.**
  - A kernel kill names no process and has no peak.
  - A lost Sandbox and a Sandbox of a faulted run get no read before a delete, so their figures are not `final`.
  - A kernel kill that the guard counted after the last admission of a faulted run is missed: only the list and the read
    before the delete see it.
  - The Instance Custodian has no report.
  - The peak counts only the Sandbox Image's container. It leaves out the page cache, a User Container and a container
    that Docker starts (ADR-0061, ADR-0085).
  - `top` names the processes of the guard's first pass, of the first 64 pids. A process that the guard kills later (a
    guest harness that holds the memory after its wait, or a fork between the list and the kill) is not named.
  - A Sandbox that is lost or gone while it is placed or provisioned fails its Workspace, and is not an Incident.
  - One kernel kill that the guard counted and that also ended the container gives two Incidents: their keys are of two
    times.
  - One restart of the Instance Harness that cuts one Submission of a run and rebuilds another gives two Incidents.
  - When the Actor's read of the pod after a `harness_restarted` Settlement fails, and the run ends before the watch
    sees the restart, that restart is missed.
  - Of the restarts of a Custodian, only the newest has its end and its time. The time of each older one is when the
    Orchestrator saw it.
  - `proxy`'s `failed` does not count an `event: error` in a stream that began with 200, so such a failure of a guest
    harness is not a provider error.
  - A folded figure can be too low.
  - When no witness gave a pod's UID, a key has the Sandbox's name. Then a Sandbox that is made again under the same
    name, and of which no witness gives the UID either, shares the keys of the first, and its Incident of the same key
    is not recorded.
  - The record keeps the Incidents in the order that it records them, and `at` comes from the witness. So a witness that
    comes late (the list or the read before the delete) can put an older Incident after a newer one.
  - When the 200 kept keys of dropped Incidents are full, the oldest key is forgotten, and a late witness of that
    Incident can add it again.

## Considered options

- **A client of a log store in the Kit**, to which jr2 sends each Incident. Rejected: a container's own output (stdout
  and stderr, the pod log) is jr2's only log output. A cluster that keeps its logs collects them there, with tools that
  it chooses, and the record keeps each Incident for `runs.retain` with no store.
- **A structured mode for the conversation lines.** Rejected: a person reads a conversation as prose
  ([ADR-0023](0023-the-harness-prints-the-conversation.md)), and an Incident's facts are on its own line.
- **The top processes in the Notice.** Rejected: the Agent reads a Notice, and a Notice says only what an Agent can use
  (ADR-0062). A change to what the model reads runs the `@model` tier
  ([ADR-0066](0066-a-model-tier-runs-a-real-model-and-a-change-to-what-it-reads-runs-the-tier.md)), and the names are
  for a person who diagnoses after the fact.
- **Every line of the form on stdout.** Rejected: a log store reads both streams of a container, so it gains nothing,
  and each reader of one stream (the CLI, a test, a person's filter of `kubectl logs`) would read other lines.
- **A list in a `jr2.preflight` line as JSON in one value.** Rejected: the bound of 300 bytes cuts the tool list of an
  MCP server with many tools, and `jr2 up` would fail a converge whose server is good. A count and numbered keys are
  each cut alone.
- **The peak from the cgroup's `memory.peak`.** Rejected: it counts the page cache, which the kernel takes back before
  it kills, so it says more than the guard acts on. The guard already reads anon + shmem at each poll.
- **The size of a process from `/proc/<pid>/statm`.** It is shorter to read. Rejected: it cannot split shared memory
  from file pages, so a process that maps a large file reads as large.
- **A key by the Sandbox's name.** Rejected: a Workspace that is made again under the same name would give its second
  loss and its second restart the keys of the first, and they would be lost. The name is in a key only when no witness
  gave a UID.

## Consequences

- A person reads what went wrong under a run in `jr2 status` and `GET /runs/:id`, for as long as jr2 keeps the run.
- What an Agent and a model read does not change, so this decision runs no `@model` tier.
- Each new Incident of a live run is one more save of its blob.
- A restore prints a `jr2.incident kind=orchestrator-restart` line for each run that it re-attaches.
- A person or a log store reads each line of jr2 by its keys, with one parser. A reader of a line matches its keys, not
  its words.
- The guard stops the Agent's processes for at most the time of its read before it kills them. A stopped process can
  hold a lock that a spared process needs for that time.
