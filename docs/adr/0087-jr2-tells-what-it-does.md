# jr2 tells what it does

A person who reads a run after it ended wants to know what went wrong under it: why an Agent's processes ran out of
memory, why a Sandbox went away, why a Turn failed. Most of those facts are in the pod where they happen, and a
Custodian's log goes away with its pod. The memory guard acts on a kill
([ADR-0061](0061-a-memory-kill-ends-the-agents-processes-not-the-sandbox.md)), and a Notice tells an Agent what happened
to its machine ([ADR-0062](0062-jr2-briefs-the-agent-on-its-seat-never-on-its-task.md)), but a Notice is for the Agent,
and it says only what an Agent can use.

A person also wants to know what a run cost: the tokens of each model and their cost in US dollars. The Harness knows
the Usage of each Submission and sends it on the Submission's Settlement
([ADR-0027](0027-the-harness-is-jr2s-own-server-flue-retires-the-wire-stays.md)), and a Settlement goes away with the
Harness's conversation.

A cluster that keeps its pod logs in a log store keeps the rest. There a person finds the lines of each component of jr2
by their facts, and a store can read a line by its facts only when the line has a form that it knows.

A person who keeps an Instance running also wants to see it across runs and over time: how many runs start and how they
end, what each Workflow costs, which Gates wait, how often the guard kills for memory, whether jr2 itself is well. A
cluster that has a Prometheus reads such counts from each program that serves them, with no client of the program in the
cluster.

A count tells that runs are slow or costly, but not where the time of one run went: which Turn was long, which tool
calls it made, how long a Workspace waited for capacity, how long a Gate stayed open. A cluster that has a trace store
(Tempo, an OpenTelemetry Collector) shows the spans of one request as one tree in time, and it takes them over OTLP.

The requirement: the run's record keeps each thing that went wrong under the run, once, with the facts that a person
needs to diagnose it, for as long as jr2 keeps the run. It keeps the Usage of the run, by Agent and model, with each
Submission counted once, and it says when that Usage is not complete. Each line that jr2 logs has one form, which a log
store can read and which a value cannot break. The Orchestrator serves counts of what it does, which a cluster's
Prometheus reads with no credential of jr2. No label names a run or holds a value that an author did not write; a
histogram's bucket names the run of its last value, so that a person goes from a count to the run. When the config names
a trace store, the Orchestrator sends it the spans of each run, and a span holds no text of a conversation. What an
Agent or a model reads does not change, nothing is added to a Sandbox, and a slow trace store never holds a run.

## Decision

- **An Incident is on the run's record.** An Incident is something that went wrong under a run and that a person can
  want to diagnose, whether or not it ended the run (GLOSSARY.md). Its kind is one of eight: `memory-kill`,
  `kernel-kill`, `sandbox-lost`, `sandbox-replaced`, `harness-restart`, `runaway`, `provider-error` and
  `orchestrator-restart`. Each Incident has `at`, its time. It has `workspace`, the name of the Sandbox, and `agent`,
  the Agent's name, when its witness can tell them. Then it has the facts of its kind:

  | Kind                   | What happened                                                             | Facts                                                                                                                 |
  | ---------------------- | ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
  | `memory-kill`          | The guard killed the Agent's processes                                    | `peak` and `limit`, the guard's own words; `top`, the processes that held the most memory                             |
  | `kernel-kill`          | The kernel killed for memory                                              | `processes` and `cause` of a kill that the guard counted; `reason`, `exitCode` and `limit` of an end of the container |
  | `sandbox-lost`         | The Sandbox is gone                                                       | `reason`, jr2's word for how; `message`                                                                               |
  | `sandbox-replaced`     | The operator makes the Sandbox again, because its first pod never started | `message`, the operator's words, which name the pod and its node                                                      |
  | `harness-restart`      | A Harness started again under a Turn                                      | `harness: "instance"` for the Instance Harness; else the Custodian's end, `reason` and `exitCode`                     |
  | `runaway`              | A Turn was a Runaway                                                      | `reroll`: whether the Agent may try again; `message`                                                                  |
  | `provider-error`       | A Turn failed on its model provider                                       | `limit`: whether it was provider pressure; `message`                                                                  |
  | `orchestrator-restart` | The Orchestrator started again and re-attached to the run                 | none                                                                                                                  |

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
  - **`sandbox-replaced`:** `replaced:<uid>`, by the UID of the pod that never started. The witness is the status of the
    Workspace object while the Workspace is provisioned (`replaced`, ADR-0021), and its time is the operator's.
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
  `MemoryPeak` event, with the last limit that the guard read: once at the start of each connection, then each time the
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

- **The Harness prices, and the Orchestrator adds up.** The cost of each model call is the Harness's: jr2's engine
  prices at pi's catalog rates at the pin, or at the `rates` of a `harness.provider` model
  ([ADR-0018](0018-instance-agents-are-definitions-jr2-assembles-the-harness.md)), and a guest harness at the catalog
  rates of each model that `proxy` counted
  ([ADR-0086](0086-a-guest-harness-runs-in-the-sandbox-and-the-harness-drives-it-over-the-guest-agents-stream.md)). A
  model with no rates costs 0. The Orchestrator reads no rate. It adds the `usage` of each Settlement of the run's
  Agents to the run's record, as rows by Agent and model. The Agent of a row is its slot name, the name in its Machine:
  two Agents of one name in two Machines of a run share a row. The model of a row comes from the Settlement's
  `usage.byModel` when it has one, and then the record reads only `byModel`. A key of `byModel` is kept when its
  provider is the provider of the model that the Turn was admitted with, and each other key is counted under the model
  `other`. A model specifier has a `/`, so `other` is never a real model. A `usage` with no `byModel` counts under the
  admitted model, which the admission ledger keeps beside the Agent's name
  ([ADR-0016](0016-agent-turn-mechanics-are-internal.md)). The Orchestrator checks a `usage` as it comes off the wire:
  each number is finite and 0 or more, and `byModel` has at most 8 keys of at most 200 bytes. A `usage` out of its shape
  is dropped whole, counts as not known, and is named in the `fields=` of the `bad-settlement` line. A run counts only
  the Usage of its own Agents, not of the runs that it dispatched, and jr2 sets no ceiling on it.

- **Each Submission is counted once.** The count is where the Agent's Actor reads each Settlement. When the count is
  saved, the admission ledger's entry of the Submission gets a mark, `usageCounted`, in the same save as the sum. A
  replay of the stream after a restore reads the Settlement again and adds nothing. The mark holds only while the entry
  is of the counted Submission: a continued Turn replaces the entry, and its new Submission is counted on its own.

- **The Usage of a Submission is known or not known.** A Settlement with `usage` is known, also with zeros (a model that
  never answered, a Submission that never ran). One with no `usage` is not known: the Harness lost it (ADR-0027). A
  Submission is also not known when its Settlement was not read: a read that its bound ended, a conversation or a
  Harness that is gone (404), a refused key, a Harness restart that the watch saw cut the read, and a Sandbox with a
  loss verdict. The record counts each such Submission in `unknown`, and the run's Usage is then not complete: its sum
  is a lower bound.

- **The Settlement of a swept Submission is read after the sweep.** A Turn ends at the Agent's pick, a cancel, a timeout
  or a transition of the parent, and that stops the Agent's Actor, often before the Settlement of its last Submission
  comes (ADR-0024). So the Actor's sweep starts one more read of that Settlement, from the admission's offset, with the
  Actor's own client, bounded at 25 s (a guest harness's Settlement can wait 20 s). Its Settlement is counted, and its
  report and provider error are kept, as for each other Settlement. It never holds the Machine. The read is made only
  when the Submission is not counted yet, when the Actor admitted or re-attached it (a continued Turn that stops before
  its first admission finds its predecessor's entry, which its predecessor reads), when no read of the process holds it
  already, and not when the Orchestrator itself is stopping: then the restore re-attaches the Agent and reads it.
  - **An open read is on the record.** The record lists each read that is open (`open`, by the ledger's key and the
    Submission), and the save that counts the read removes it. The run's Usage is not complete while the list is not
    empty. A restore in another process counts each read that is still on the list as not known. A restore in the same
    process (a publish) keeps a read that the process still holds, and that read counts when it ends. At the first
    restore of a process, each run that was not live when the restore began and has an open read that the process does
    not hold gets those reads counted as not known, so an ended run is not left not complete. A read that starts after
    its run's last save (a Failure or a defect saves the end before it stops the Agents, and a run can end with two
    Agents in their Turns) goes on the open list of the saved blob with `amend`, and counts there.
  - **A restore that does not re-attach counts what no read will.** When a restore marks a run `lost` or `drifted`, the
    last Submission of each ledger entry that is not counted and not on the open list was in flight at the stop, and no
    read will count it. Each counts as not known, and its entry gets the mark, in the same write as the verdict. A read
    past the open list's bound also marks its entry, so that a Submission is never counted as not known twice.
  - **The delete of a Sandbox waits for its reads.** Before the read before the delete, the Orchestrator waits for the
    open reads of the Sandbox's swept Submissions, at most 25 s in all. So the end of a Workspace, the end of the run,
    the answer to a cancel and the delete of a stopped run can wait up to 25 s more. A Sandbox with a loss verdict does
    not wait: its open reads end, and a later read of it is not made. Each such Submission counts as not known. The
    Instance Harness is not deleted, and its reads end in their own time.
  - **A read can end after the run.** A run whose read is open is saved without that Submission, with its Usage not
    complete. When the read ends, the record writes its Usage into the run's saved blob with `amend`, which also writes
    the row's listing again ([ADR-0065](0065-a-persist-survives-a-crash-and-history-is-kept-for-a-set-time.md)).
    `jr2 run` does not wait for the reads: the status that it prints can show `complete: false`.

  A save of the Usage that fails prints `jr2.orchestrator action=usage-record-failed`, with `run=` and `error=`. A
  failed save of one run does not stop the saves of the other runs. At a restore, a failed read of the runs whose Usage
  is not complete prints the same line with `error=` only.

- **The record has bounds.** A run keeps the last 50 Incidents that it recorded. Past that, the first recorded is
  dropped: its kind is counted in `incidentsDropped`, and its key is kept, with the last 200 such keys, so that a late
  witness of it adds nothing. It keeps the highest restart of the last 50 Custodian pods that restarted. A run keeps the
  figures of its newest 50 Sandboxes. A `reason` or a `message` is cut to 1024 bytes, at a code point. A kill names at
  most 5 processes. A standing Pool's run keeps only the newest of each, as any run does
  ([ADR-0017](0017-pool-over-a-source-port.md)). Measured at every bound, the record adds about 239 KB to a run's blob,
  and about 751 KB when each text is of control characters, which JSON writes in 6 bytes each. The Usage keeps at most
  64 rows of Agent and model; the Usage of each row past the bound is added to `rest`, one sum for all of them. It keeps
  at most 64 open reads; a read past the bound counts as not known at once. An Agent's name and a model on a row are cut
  to 200 bytes. Measured at every bound, the Usage adds about 56 KB to a run's blob, and about 180 KB when each name is
  of control characters.

- **The record is behind `read`.** `GET /runs/:id` gives a Caller with the `read` scope `incidents`, `incidentsDropped`,
  `workspaces` and `usage` in the run's status, and its feed (`GET /runs/:id/events`) carries them. `usage` is the sum
  (`input`, `output`, `cacheRead`, `cacheWrite`, `cost`), `complete`, `unknown` when above 0, `by` (the rows, in the
  order that each was first counted) and `rest`. The call that writes a run's title is no Submission, so its cost is
  only in a line of the Instance Harness ([ADR-0031](0031-menu-only-agents-run-on-the-instance-harness.md)).
  `GET /runs`, which also needs `read`, gives each row `cost` when the run has a counted Submission, also at 0, and
  `costComplete: false` when its Usage is not complete. An `answer`-only Caller and the open observation get none of
  them: `observe()` does not carry them ([ADR-0014](0014-observation-is-open-run-state-is-not.md)). A process name, a
  reason and a message are data of a Sandbox, a provider or the cluster, as `context` can be. An Agent's name on a row
  of the Usage is the author's, or an Agent's in a Chart, and it is data too. The sums of the Usage and the counts of
  the Incidents, by names that an author wrote, are on the metrics port with no token (below): a sum has no Caller, no
  text and no name that an Agent made, and a run id is only in a bucket's exemplar. The trace store gets run ids and the
  Usage of each run and each Turn (Traces, below), and no message, process name or Agent name from a Chart; the state
  names of a Chart, which its planner wrote, are in the event `state` (Traces, below). A blob with none of the fields
  shows none of them. A cost is a sum of floats: a reader compares it with a tolerance. With `read`, the Console's Run
  tab shows the selected run's record: the Usage total, with each Agent, its models and `rest`; the Incidents, the same
  ones together with the time of each and a link to the conversation that it happened in, and the line of the dropped
  ones; and each Workspace's figures. Each name and text is a text node, with the same U+FFFD replacement as
  `jr2 status`. An ended run sends no frame when its record changes
  ([ADR-0032](0032-the-console-unlocks-with-a-callers-credential.md)). So while the selected run is not live and its
  Usage is not complete or a Workspace's figures are not final, the page reads the run again at each snapshot of the
  fleet (10 s), at most 12 times.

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
  jr2.incident level=warn kind=<kind> run=<run id> trace_id=<trace id> workflow=<workflow> at=<time> [workspace=] [agent=] <facts> [cut=] [msg=]
  ```

  | Kind                   | Facts                                      |
  | ---------------------- | ------------------------------------------ |
  | `memory-kill`          | `peak= limit= top1=<name>:<bytes> … top5=` |
  | `kernel-kill`          | `processes= cause= limit= reason= exit=`   |
  | `sandbox-lost`         | `reason= msg=`                             |
  | `sandbox-replaced`     | `msg=`                                     |
  | `harness-restart`      | `harness=instance`, or `reason= exit=`     |
  | `runaway`              | `reroll=1` or `reroll=0`, `msg=`           |
  | `provider-error`       | `limit=1` or `limit=0`, `msg=`             |
  | `orchestrator-restart` | none                                       |

  A fact that the Incident does not have is left out. `<bytes>` is a whole number of bytes. A name can hold `:`, so a
  reader splits `top<n>` at its last `:`. `trace_id=` is the run's trace id (Traces, below), so that a log store links
  the line to the run's trace; it has the name of the exemplar's label. `trace_id=` is always there, because it is a
  function of the run id; with no `traces` endpoint, or for a standing run, no trace has it.

  `level=warn` is on the Incident line only. A log store's reader takes the level of a line that has no `level=` from a
  search of the line for level words, and Grafana read the key `trace=` of this line as the level "trace". An Incident
  is a warning: a fact of the run's world that jr2 handled, not a fault of jr2.

- **Every log line of jr2 has one form, and a value cannot add a pair or a line.** A log line is a line that a component
  of jr2 writes to its container's own output (stdout or stderr: the pod log) to tell a person what it did. A text that
  an Agent, a model or a process in a Sandbox reads is not a log line, and nor is the output of a CLI verb for a person,
  the answer of a verb or an exec probe, or what a runtime prints when its process dies.
  1. A line starts `jr2.<family>`. A family matches `[a-z][a-z0-9-]*`.
  2. Then only `key=value` pairs, one space apart. No bare words and no date: the container runtime stamps each line.
  3. A key matches `[a-z][a-z0-9_]*` and comes once at most.
  4. The order: `level=` when the line has one, then `action=` or `kind=` when the line has one, then `run=`, then the
     facts, then `cut=`, then `msg=`.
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
  Only a function of the form makes a line, never a join of strings: `logLine` of `log-line.ts`, in
  `@jr2/agent-protocol`, which the Orchestrator and the Harness share, and the package `logline` of Go, in the
  `custodian` and the `operator` modules. The two Go modules share no code, so each has a copy: the copies are the same
  byte for byte, and a test fails when they differ. The CLI reads the lines of a Check pod with a strict reader of the
  form (`log-line-read.ts`), which gives no result for a line that is not wholly in the form.
  `packages/agent-protocol/testdata/log-line-vectors.json` holds the lines that each implementation must make, the lines
  that each must refuse, and the parts that each must split a long text into. A test of the Orchestrator fails when a
  print site of its source gives a literal text in place of a line of the form.

- **A line says what happened in fixed words, and each fact is its own key.** `action=` is a short word of jr2's code
  that names what happened (`ready`, `refuse`, `restore-failed`), never data. An Incident's line has `kind=` in its
  place, after `level=warn`. A fact has the key that jr2 already uses for it elsewhere: `run`, `workspace`, `agent`,
  `effect`, `target`, `reason`, `status`. The message of an error is `error=`. Prose for a person, where a line keeps
  some, is `msg=`, last. One event is one line. A start that cannot serve is `action=exit error=…`, with `step=` before
  `error=` when the program names the step that failed (`config`, `start`, `listen`, `serve` and others). The form is
  the promise, and the keys of each line are examples: a line can get a key, and a reader that reads a line by its keys
  keeps working.

- **Each component writes its own family.** The form does not choose the stream: each family is on the streams of the
  table, and a reader of one stream reads only that stream.

  | Family               | Who writes it                                                                                                                               | Stream                                                                         |
  | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
  | `jr2.orchestrator`   | the Orchestrator                                                                                                                            | stderr; stdout for the space guard, the sweep of Command objects and a collect |
  | `jr2.incident`       | the Orchestrator, one line for each new Incident                                                                                            | stderr                                                                         |
  | `jr2.harness`        | the Harness, of a Sandbox's Custodian or of the Instance Custodian                                                                          | stderr; stdout for `action=ready` and `action=drain`                           |
  | `jr2.preflight`      | the check container of a Check pod, which `jr2 up` reads                                                                                    | stdout                                                                         |
  | `jr2.custodian`      | `proxy`, in a Custodian (ADR-0059)                                                                                                          | stdout for each decision; stderr for a start that fails                        |
  | `jr2.effector`       | the Effector, with its guest agents' listener (ADR-0068)                                                                                    | stdout                                                                         |
  | `jr2.guest`          | the guest agent and its memory guard, in the Sandbox (ADR-0061)                                                                             | stderr                                                                         |
  | `jr2.install`        | `jr2-install`, the init container that puts the guest agent in place                                                                        | stdout for the install; stderr for a failure                                   |
  | `jr2.instance-cache` | the Repo cache's server (ADR-0051)                                                                                                          | stderr                                                                         |
  | `jr2.function`       | the program of jr2 in a script pod or a query pod, which runs the function (ADR-0090), and `jr2-launch` before it in a query pod (ADR-0089) | stderr                                                                         |
  | `jr2.connector`      | the connector that the Effector serves for git (ADR-0068)                                                                                   | the logger that its caller gives; no caller gives one, so no pod writes it     |

  `jr2.function` has `kind=script` or `kind=query` as its head, and no `run=`: the pod is told no run. A line has one
  head, so there is no `action=` beside it, and the word for what happened is `event=`: `ready`, `refuse-dial` (a peer
  that did not prove the key), `refuse` (a connection that broke a rule of the wire), `listener-error`, and `exit`. So a
  start that cannot serve is `event=exit error=…` in this family, and it has no `kind=` when the kind itself is wrong.
  `jr2-launch` writes the same line with no `kind=`, and with `step=filter` or `step=launch`, when the program did not
  start. A line that a function writes with `console.log` or `$.log` is a line of the run's feed and no log line
  (ADR-0090). What a function writes straight to its stdout or stderr is on the pod's stderr, in no form.

  `jr2.preflight` has no `action=`: a line names what it checked (`model=`, with `thinking=` for a check at a thinking
  level, `mcp=`, or `guest=<n>`, the place of the guest harness in the check's argv) and its `result=` (`start`, `ok`,
  `fault`, `listed`, `models` and others). A list (the tools of an MCP server, the models of a guest harness) is a count
  and numbered keys, `tools=<n> tool1=… tool<n>=…`, so that the bound of 300 bytes cuts no list. A reason is written in
  parts. A tool name of more than 300 bytes is cut; `jr2 up` reads it as a name that no allowlist can hold, because an
  MCP tool name has at most 128 characters.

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
  - **The result of a short pod that `jr2 up` reads**: `jr2.fence-trial <JSON>` of the Fence's Trial
    ([ADR-0084](0084-a-sandboxs-only-network-leads-to-the-custodian.md)), and `jr2.node-read <JSON>` and
    `jr2.guest-read <JSON>` of the node read
    ([ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)). `jr2 up` takes each
    from the pod's termination message and parses it as one JSON document (that of the Fence's Trial is about 1,000
    bytes). It is the answer of a program to a program, not a line for a person. The failure text of these pods becomes
    a termination message that `jr2 up` gives to a person.
  - **The failure text of the Sandbox's `preflight` step** (`jr2 preflight: …`). The step is a shell script that the
    operator writes into the pod spec, and a script has no function of the form.
  - **What a runtime prints when its process dies**: an uncaught error of Node.js, a panic of Go.

- **`jr2 status` shows the record to a person.** After the lines that it prints already, `jr2 status <run>` prints on
  stderr one `incident:` line for each Incident, in the order that the record holds them, one `incidents dropped:` line
  when the bound dropped some, and one `workspace` line for each Sandbox's figures, with `not final` until the read
  before the delete came. Then it prints the run's Usage, when the run has one:

  ```text
  usage: <input> in, <output> out, <cache read> cache read, <cache write> cache write, $<cost>
  ```

  The cost has 4 decimals, a half rounded up; a cost above 0 that rounds to 0 is `<$0.0001`. When the Usage is not
  complete, the cost is `at least $<cost>` (`more than $0` for a cost that rounds to 0), followed by
  `(<n> Submission(s) not known)`, or by `(a Settlement is not read yet)` while only a read is open. When the run has
  more than one row, or a `rest`, one line follows for each row,
  `usage: <agent> on <model>: <parts>, <n> Submission(s)`, and one for the rest,
  `usage: other Agents: <parts>, <n> Submission(s)`. Each name and text on these lines is data: it is cut at 300
  characters, and each control character, line separator and direction override becomes U+FFFD. The JSON on stdout is
  the run's status, with the fields above.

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
  - A Sandbox that is lost or gone while it is placed or provisioned fails its Workspace, and is not an Incident. A
    Sandbox that the operator makes again there is one (`sandbox-replaced`), also when the provision then fails.
  - `sandbox-replaced` says that the operator started a replacement. In the moment between its record and the delete,
    the pod can start after all, and then the operator keeps the pod and the Incident stays.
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
  - The Usage of a Compaction summary that failed or that an abort ended is not counted, and the Usage stays complete
    ([ADR-0036](0036-a-turn-compacts-its-own-context-mid-flight.md)).
  - An answer that a sweep, a cut or a provider error ended (an error status, a dropped connection) counts only what the
    provider reported before the end. An `openai-completions` provider reports its usage in its last chunk, so such an
    answer adds nothing, and its Settlement (`failed`, with `usage`) reads as known. The engine keeps only the last
    attempt of a request that it retried, so the Usage of each earlier attempt is not counted. A guest call that a cut
    ended, and a guest call whose last usage `proxy` could not read, count their `max_tokens` as their output
    ([ADR-0059](0059-a-harness-holds-stand-ins-and-the-custodian-holds-the-keys.md)), so its output can be too high.
  - A Submission whose run ended and that waits for its sweep is kept by the Harness only by its id. When the Harness
    restarts in that wait, the Submission's Usage is lost and counts as not known.
  - When a swept run of jr2's engine does not end within 2 s, its Settlement has no `usage`, and it counts as not known.
  - A Submission that the Harness admitted while the Agent's Actor stopped (the admit was in flight, or its answer came
    after the stop) is not on the ledger. The sweep settles it, and no read counts it, also not as not known.
  - The Usage of the model calls of `jr2 up`'s provider check is in no run.

### Metrics

- **The Orchestrator serves its metrics on a port of its own, with no token.** The port is 9464. `GET /metrics` answers
  the metrics in OpenMetrics 1.0 text (`application/openmetrics-text; version=1.0.0; charset=utf-8`). Another path
  answers 404, and another method on `/metrics` answers 405. The env `JR2_METRICS_PORT` sets the port: the Deployment
  sets 9464, and with no env the port is 0, a free port, as in a test. The listener starts before the restore and before
  an Assembly is published, so a scrape answers while the Orchestrator has no Assembly. It closes with the Instance. The
  announce line gives its URL as `metrics`. `jr2 up` names the port `metrics` on the Orchestrator's container and on its
  Service `jr2-orchestrator`, beside `api` (4000) and `harnesses` (9443). The Service has the label
  `app: jr2-orchestrator`. The Orchestrator's NetworkPolicy admits TCP 9464 from each source, as it admits port 4000: a
  scraper is in a namespace that jr2 cannot know. A NetworkPolicy only admits, so a second policy cannot narrow what
  jr2's policy admits. A cluster that must narrow it does so with a rule of its CNI that denies.

  The port needs no token because what it serves needs none. A sum has no Caller and no text of a Sandbox, a provider or
  a model. Its labels are names that an author wrote, and jr2's fixed words. The only id on the port is in an exemplar:
  the run id, and the trace id, of the last value of a histogram's bucket (below). A run id is open already: the open
  observation of a Workflow names each live run by its id ([ADR-0014](0014-observation-is-open-run-state-is-not.md)). It
  opens nothing: a read of a run's record, its context or its conversation asks for `read`. The run's record, with its
  messages, its process names and an Agent's name from a Chart, stays behind `read` (above). Whoever can reach port 9464
  reads the sums of the Usage and the counts of the Incidents by Workflow, Agent and model, and the ids of the runs that
  gave the last value of each bucket. The port is not port 4000, so a route that a person makes to the API (an ingress,
  a port-forward) does not take the metrics with it.

  The listener shares the event loop of the API, so a flood of scrapes must not slow the API: one text of the metrics
  answers each scrape for 1 s, so the text is made at most once a second, whatever the count of scrapes. A scraper asks
  each 15 s or more, so a text of up to 1 s ago is as current as a new one. The listener holds at most 64 connections,
  and a request has 5 s for its headers and 10 s in all. No token is added and no source is refused: the bounds are for
  all clients together.

- **jr2 writes the text itself, from one table.** `METRICS` (`metrics.ts`) is the only source of each metric's name,
  type, unit, labels, fixed words, buckets, help text and reader. The registry, the writer and the Reference page
  "Metrics" read it, and the page lists each metric with the sample names that a query uses. A counter's sample is
  `<name>_total` and the info metric's is `<name>_info`. A histogram writes `_bucket` for each bound and `+Inf`, then
  `_count` and `_sum`. A number is in Prometheus's canonical form (`1.0`, `1e+06`), so that the `le` that Prometheus
  keeps is the text that a query writes. A metric with a unit has a name that ends in `_<unit>`. A run's duration has
  buckets up to 1 week (604800 s), because a run that waits at a Gate can last days; a Turn's duration stops at 4 hours.
  Each metric has its own list.

- **Each series of a counter and of a histogram tells when it was made.** After the last sample of each series, the
  writer writes `<name>_created`, with the series' labels and its time in seconds with 3 decimals: after `_total`, or
  after `_count` and `_sum`, one line for each series and not for each bucket. A gauge and the info metric have none. A
  series that the registry keeps is made at its first count or observation, so its `_created` is the time of that event,
  and a later event does not change it. A series that is not kept (a zero of a registered Workflow, below, and a count
  that a module of the process gives at the scrape) and a series that is kept from the start have the time that the
  registry was made: their counts began then. When a count makes a kept series of a zero, its `_created` becomes the
  time of that count. The time is the series' own, not the start of the process: Prometheus reads `_created` as the
  start of the series and stores a sample of 0 at that time, so `increase()` counts the first value of a new series. A 0
  at the start of the process would be outside a short window. Prometheus reads `_created` so only with its feature
  `created-timestamp-zero-ingestion`. Without it, Prometheus stores each `_created` line as one more series (one for
  each series of a counter and of a histogram), and `increase()` loses the first value of each new series. Remote write
  1.0 does not carry a start time (2.0 does): a collector that scrapes jr2 and sends by remote write 1.0 loses it, and a
  Prometheus that scrapes jr2 itself keeps it. Measured on Prometheus 3.17 at a 30 s scrape: with the feature,
  `increase()` read 2.02 for 2 events in a new series; without it, 1.02.

- **A histogram's bucket names the run of its last value.** The registry keeps, for each bucket of each series, the
  exemplar of the last value that fell in it: the run id, the value and its time. The writer puts it on that bucket's
  `_bucket` line, in the OpenMetrics form `# {trace_id="…",run_id="…"} <value> <time>`, with the time in seconds and 3
  decimals. A `_count` or a `_sum` line has no exemplar, and a counter has none. `run_id` is always there. `trace_id` is
  the run's trace id (Traces, below), only while jr2 sends spans and the run is not a standing run, so that an exemplar
  names a trace that jr2 sends; a span that is lost (`jr2_dropped_spans`) leaves its exemplar with no trace. The trace
  id comes from the run id alone, so the metrics listener needs no state of the span builder. An exemplar whose label
  names and values have more than 128 code points is left out, as OpenMetrics asks. A Prometheus keeps exemplars only
  with its feature `exemplar-storage`; a Grafana data source links an exemplar to its trace by the label `trace_id`.

- **No metric without a reader.** Each metric names, in the table, the panel of a shipped dashboard
  (`<Dashboard>: <panel title>`) or the example alert (`alert: <name>`) that reads it (Dashboards and alerts, below). A
  test holds the rule: the panel or the alert exists and its query uses the metric, and each metric is on a panel. A
  metric with no such reader is not added.

- **The label rule.** The value of a label is a name that an author wrote in code or in the config, or one of jr2's
  fixed words. It is never an id, a host, a Caller's name, a path or a name made while a run runs. A label is a name
  label or it has fixed words:
  - `workflow`: the registered Workflow. A run of a Chart from a file counts under the Chart's name, `<wrapper>/<name>`:
    an author wrote the file. A run of a runtime Chart counts under its Chart wrapper's name: an Agent or a Caller wrote
    the Chart. Where only the run's saved name is at hand (an amend, a restore), the full name counts when the registry
    holds it as a Chart from a file or a plain Workflow, and the wrapper's name counts otherwise. A run with no blob
    counts as `unknown`.
  - `agent`: the Agent's name in its Machine (its slot name), never its slot path or its Instance ID. An Agent that a
    Chart made counts as `chart`, also in a Chart from a file. An Agent that a Chart lends, and a Pool's worker, keep
    their names. The name counts only when it is the slot key that the invoking Machine starts the Agent by: a plain
    `setup()` Machine can pass an `agentName` that the run computes, and that Agent counts as `other`.
  - `gate`: the Gate's name in its Machine: the `gate` of its invoke's input when the Machine gives it as a literal
    string (the name that `jr2 gates` prints), else its invoke id (ADR-0078's name). A Gate that the Machine does not
    invoke by a literal id, such as a Gate that `spawnChild` starts with an id that the run computes, counts as `other`.
    A Gate in a Chart's Open body counts as `chart`. A Gate with no event of its own (a Pool's Source Gate) is not
    counted as open or as answered.
  - `model`: a model of the current Assembly: a model that an Agent of a registered Workflow names, a model of a guest
    harness's `extraModels`, or a model of `harness.provider`. The set is made again at each publish. Another model
    counts as `other`.
  - `hook`: a name of the config's `hooks`. A delivery to another name counts as `unknown`.
  - `version`: the Kit version. It is the one value that comes from the Kit and not from an author.
  - Each other label (`kind`, `status`, `outcome`, `reason`, `cause`, `error`, `state`, `class`, `result`) has a list of
    fixed words on its metric. A list comes from the constant of jr2's code that holds the words, where one exists (the
    ended statuses, the Incident kinds, the Effect kinds), so the list and the code cannot drift. A value that is not in
    the list counts as `other`.

  A name label with no name counts as `unknown`. The fixed words `chart`, `other`, `unknown` and `none` are plain words.
  jr2 refuses no name, so an author's name that is the same as a fixed word counts in the series of that word. The
  Reference page says so. A metric keeps at most 1000 series. Past that, a new series is not kept, and the Orchestrator
  prints `jr2.orchestrator action=metrics-series-bound metric=<name>` once for that metric: the bound guards against a
  defect of the rule.

- **A count starts at 0 in each process, and a level is read at the scrape.** A count is kept in memory. Nothing is read
  from the run store to fill it, so after a restart a total is the total since that start, and `rate()` reads it right.
  A series starts at its first count, and its `_created` (above) lets a Prometheus that reads it count that first count
  in `increase()`. These series are 0 from the start: each counter with no label, and each label set of a counter whose
  labels all have fixed words. For each Workflow that is registered now, each counter whose labels are `workflow` alone
  or `workflow` and one label of fixed words is 0 until it counts: `jr2_runs_started`, `jr2_runs_ended` (each status),
  `jr2_usage_unknown_submissions`, `jr2_incidents` (each kind) and `jr2_custodian_refusals` (each reason), 19 series for
  each Workflow. `jr2_effects_ended` has two labels of fixed words, a pair for each kind and each outcome, and most
  pairs never happen, so it has no zeros. A counter with a name label besides `workflow` (`agent`, `model`, `gate`)
  cannot know its values before they count. These zeros are written at the scrape and not kept: a Workflow that a
  publish drops loses them, and they do not count toward the bound of 1000 series. A level is read from what the
  Orchestrator holds when a scrape comes, and a scrape never awaits the store: `jr2_standing_workflows` counts the
  standing Workflows that the run host holds in memory. The lag of the event loop is the mean of the last full window of
  15 s, which the Orchestrator's own timer starts, so two scrapers read the same value.

- **The metrics read jr2's events through one tap.** The tap is made with the Instance. A part of the Orchestrator emits
  an event of a closed set on it. The metrics are one listener that maps each event to its metrics, and the span builder
  is the other (Traces, below). Each member of the set feeds a metric or a span. An emit is synchronous and never throws
  to its caller. A listener that throws prints `jr2.orchestrator action=tap-listener-failed` once. The run id rides the
  event for the exemplar, and is never a label. Three counts of the process are kept in their own modules and read at
  the scrape: the re-lists of the watches of the Kubernetes API, the retries of a dial to a Harness (of the Agent's wire
  and of the attach; a retry of an exec is not counted), and the spans that the exporter lost (`jr2_dropped_spans`,
  below). The answers of the HTTP API are counted in one wrapper of the API listener, and an answer that throws counts
  as `5xx`. A count never changes what jr2 does: it never throws, never awaits and never changes the order of the code
  around it.

- **A fact of the run's record is counted after the write holds it.** A count of the Usage, a Settlement, a Submission
  that is not known, an Incident or a refusal is taken after the save holds it on the live path, and after the `amend`
  wrote on the path of an ended run, never inside the change. So an amend that rolls back counts nothing, and a replay
  that the record refuses counts nothing. The Usage counters count the parts that the record counted, with the labels of
  the Settlement's Agent and model, so a part past the bound of 64 rows keeps its labels. A Settlement counts once,
  where its Usage counts. A Submission that is not known counts as the growth of the record's `unknown`, by `workflow`
  alone: on some paths the record has no Agent. A refusal counts as the growth of each `boot` of each Sandbox, against
  the largest count of that boot that the run holds. A run's end counts once, at its save, and also when a restore marks
  it `lost` or `drifted`.

- **A Turn is counted from its open to its end.** A nudge, a wake, a reroll and a new admission are in the same Turn. A
  Turn that the Orchestrator's stop parks has not ended: a restore re-attaches it, with its true start. A Turn ends by
  `pick`, `aborted` (something else ended it) or `fault`.

- **A Script and a Query count as each other Effect, and what waits for them and runs in them has counts of its own**
  ([ADR-0090](0090-a-workflows-logic-runs-as-a-script-or-a-query-and-a-write-is-a-state.md)). `jr2_effects_ended` and
  `jr2_effect_duration_seconds` have the kinds `script` and `query`. That duration starts at the intent, so it holds the
  wait for a pod, which the timeout of a function does not hold. So the wait has a metric of its own, and so have the
  pods, the reads and the parts of a function:

  | Metric                       | Type      | Labels                                 | What it counts                                                                                                    |
  | ---------------------------- | --------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
  | `jr2_function_ready_seconds` | histogram | `workflow`, `kind`                     | The time from the intent of a Script or a Query to the first start of its function in a pod.                      |
  | `jr2_functions_waiting`      | gauge     | `kind`                                 | The Scripts and Queries that wait now: each one that `on: "function"` names in the status of its run (ADR-0064).  |
  | `jr2_function_pods`          | gauge     | `kind`, `state`                        | The script pods and query pods of the Instance now: `ready` in the pool, or `serving`.                            |
  | `jr2_script_pods_taken`      | counter   | `result`                               | A Workspace's first Script, or a pinned Script, took a pod of the pool (`ready`) or waited for a new one (`new`). |
  | `jr2_reads_ended`            | counter   | `workflow`, `kind`, `cause`, `outcome` | The reads of a look (`look`) and of a Source (`source`), each `passed` or `failed` (ADR-0011, ADR-0017).          |
  | `jr2_pools_ended`            | counter   | `workflow`, `status`                   | The Pools that ended, by the status of the end, `unread` included (ADR-0017).                                     |
  | `jr2_script_programs_ended`  | counter   | `workflow`, `outcome`                  | The programs that Scripts started, by the outcome of each.                                                        |
  | `jr2_query_calls_ended`      | counter   | `workflow`, `kind`, `outcome`          | The calls of Queries (`http`, `mcp`), by the outcome of each. A call that `retry()` sends again counts.           |

  The `kind` of the first three is `script` or `query`. The `cause` of a read says what started it: `timer` (the `every`
  of a look, the `pollEvery` of a Source, or its wait after a failed read), `relook` (a Hook's `relook()` or `reread()`,
  or the `wake` of a Source), `start` (the Gate opened, also at a restore, or the Pool started) or `settled` (a worker
  of the Pool ended). A read that its Gate or its run stopped did not end, and the `next` of a pull Source is no read.
  The outcome `aborted` of a program or of a call says that its function ended first. Each label here has fixed words,
  but for `workflow`. The counters here with the label `workflow` have no zeros, as `jr2_effects_ended`: most Workflows
  have no Pool, no Script and no Query. The rule of a reader holds for each one: the build puts each on a panel of a
  shipped dashboard. This decision states the data, and not the panels.

- **The Orchestrator counts what it refuses of a pod of a function.** `jr2_function_refusals` is a counter with the
  labels `kind` (`script`, `query`) and `reason`: `value` (the pod did not give the random value of its object,
  ADR-0058; a value of the function that its schema refuses is the outcome `invalid`, and no refusal), `frame` (a frame
  past a bound, or one that is no plain tree), `request` (a name, an input or a count of calls that the run's Assembly
  does not accept) and `late` (a frame after the end of the function). The Orchestrator writes a line
  `action=function-refused` for each of the first 10 refusals of one function with one `reason`, and at the end of the
  function one line with the count of the others in `more=`. The counter has each one. `jr2_script_pods_taken` counts a
  take as `ready` when the operator accepted it. A Script whose take the operator refused waits for a new pod, and it
  counts as `new` alone. A pod that refuses a dial prints a `jr2.function` line, and no metric counts it, because the
  Orchestrator alone serves metrics. A function runs as the user of that line's writer, so it can write such a line
  itself: a `jr2.function` line is the word of its pod, and no part of jr2 reads one.

- **`jr2 up` writes a ServiceMonitor only when the config asks.** `metrics.serviceMonitor` is `true`, or `{ labels }`:
  the labels by which the cluster's Prometheus selects a ServiceMonitor (a default kube-prometheus-stack selects by
  `release`).
  - With it on, the preflight of `up` reads the CRD `servicemonitors.monitoring.coreos.com` before the first apply. With
    no such CRD, `up` refuses and applies nothing. A read that fails is an error that names the right that `up` needs.
    `up` writes the ServiceMonitor `jr2-orchestrator` in the Instance's namespace: it selects the Service by
    `app: jr2-orchestrator` and `jr2.dev/instance`, with the port `metrics`, the path `/metrics` and `scheme: http`. The
    ServiceMonitors are applied as a List of their own, after the Instance's List and after the publish of the Assembly,
    so a refusal of their apply leaves the Instance and its Assembly in place.
  - When this converge manages the operator, `up` also writes the ServiceMonitor `jr2-operator` in `jr2-system`, for the
    operator's stock metrics endpoint: the port `https`, `scheme: https`, the scraper's own `bearerTokenFile` and
    `tlsConfig.insecureSkipVerify: true`, with the stock selector. Its labels are `app.kubernetes.io/managed-by: jr2`
    and the config's `labels`, never `jr2.dev/instance`: one operator serves each Instance of the cluster, so the labels
    of the last converge are on it. A converge never deletes it; `jr2 cluster remove` deletes it with the namespace
    `jr2-system`. The operator answers a scraper whose identity may `get` the URL `/metrics` that is not a resource, and
    refuses (403) any other: bind the Prometheus ServiceAccount to the ClusterRole `jr2-metrics-reader`, which the
    operator's manifest has, or give it that right in a role of its own. With `operator.manage: false`, `up` writes no
    object in `jr2-system`, and one line says that the operator's ServiceMonitor is the cluster admin's.
  - With it off, `up` reads no CRD. It reads the ServiceMonitor `jr2-orchestrator` of the namespace, and deletes it when
    it finds one, so that the option removed takes away what it wrote.
  - `jr2 down` deletes the Instance's namespace, and the ServiceMonitor `jr2-orchestrator` with it.

### Traces

- **With an endpoint in the config, the Orchestrator sends the spans of each run to a trace store.** The config is
  `traces: { endpoint }`, a URL. jr2 posts the spans as OTLP over HTTP in JSON to `<endpoint>/v1/traces`, or to the URL
  as it is when its path ends in `/v1/traces`. With no `traces`, jr2 makes no span and sends nothing. jr2 samples no
  trace. The resource of each span has `service.name` `jr2`, `service.namespace`, the Instance's namespace, and
  `service.version`, the Kit version.

- **A run is one trace, and each id comes from the run id.** The trace id of a run is its run id with no dashes (a run
  id is a UUID), so a person finds a run's trace from its run id with no search. An id that is not a UUID (the opaque
  run id of a foreign starter) gives the first 16 bytes of its SHA-256. The id of a span is the first 8 bytes of the
  SHA-256 of `<run id> <kind> <key>`, where the key is fixed by the kind: a Turn's Turn ID, a tool call's kept entry, an
  Effect's id, a Gate's id and the time it opened, a Workspace's name and the start of its placement. So a span has the
  same id before and after a restart, and a child names its parent with no saved id.

- **The spans are of a run, a Turn, a tool call, a pick, an Incident, a Gate, an Effect and a Workspace's start, and
  under a Script or a Query, of the wait for its pod, each program and each call.**

  | Span              | Parent                                     | From, to                                                                                    |
  | ----------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------- |
  | `run <workflow>`  | none: the root of the trace                | the run's start; its end                                                                    |
  | `turn <agent>`    | the run                                    | the Turn's start; its end                                                                   |
  | `tool <name>`     | the Turn                                   | the call's kept entry; the first later entry that is not of its answer, else the Turn's end |
  | `pick <event>`    | the Turn                                   | the pick's kept entry; the entry of its answer                                              |
  | `incident <kind>` | the Turn at its time, or the run           | the Incident's time, with no length                                                         |
  | `gate <gate>`     | the run                                    | the Gate opens; it closes                                                                   |
  | `effect <kind>`   | the run                                    | the Effect's first intent; its settle or its abort                                          |
  | `workspace start` | the run                                    | the start of the placement; the start of the body                                           |
  | `placing`         | the span `workspace start`                 | the Sandbox waits for capacity; it is placed                                                |
  | `function wait`   | the span `effect script` or `effect query` | the Effect's intent; the first start of the function in a pod                               |
  | `program`         | the span `effect script`                   | the Script asks for the program, so a wait for room is in it; its end                       |
  | `call <kind>`     | the span `effect query`                    | the Query asks for the call, so a wait for room is in it; its answer or its end             |

  `SPANS` (`trace.ts`) is the only source of each span's name, parent, times, attributes, events, links and status. The
  span builder and the Reference page "Spans" read it, and a test checks each span that the builder makes against it.
  Every span is INTERNAL. Its status is not set, or it is ERROR, with no message and with `error.type`, a fixed word: a
  run that ends `failed`, `error`, `lost` or `drifted` (the status word); a Turn that ends with the cause `fault`; an
  Effect whose outcome is a failure word (the word); a Workspace that did not start (`failed`, `aborted`); and each
  Incident (its kind). An aborted Effect is not an error: its state exited, which a cancel or another branch of the
  Machine does. A Machine's state is not a span: each change of the Machine's state is the event `state` on the root,
  with the new leaf paths in `jr2.state`. A Turn's span has the events `nudge`, `wake`, `reroll`, `notice` (with the
  Notice's kind only, never a Steering message) and `compaction` (jr2's engine only: a guest harness prints no
  Compaction). A span keeps at most 128 events and counts the others in its dropped events.

- **A span holds what a log line of jr2 holds, and no text of a conversation.** A span's name holds a label value of a
  metric (above) or a fixed word, so a trace store has few names. An attribute holds an id that jr2 made (a run id, a
  Turn ID, an Instance ID, an Effect's id, a Workspace's name), a name of the Machine as its label gives it, an outcome
  word, or Usage. Two values are not of these kinds: `jr2.dispatch.key`, the id of a Pool's item, which the author's
  `itemId` gives from the item; and `jr2.state`, which holds the state names of a Chart as its planner wrote them. A
  text value is cut to 256 characters. A span never holds the text of a conversation, a tool's arguments, a Steering
  message, an event's payload or a Caller's name. A Gate's span has `jr2.gate.via` (`token`, `jwt`, `hook`: how the
  Caller that answered first proved who it is) and `jr2.gate.answer` (the type of that answer, only when the Gate's
  label is not `chart` or `other`). A Gate that its look or the Machine closed has neither.

- **A tool call's span comes from the kept conversation, and it does not measure the call.** The Orchestrator keeps the
  entries that each Harness sends of its conversation ([ADR-0023](0023-the-harness-prints-the-conversation.md)). An
  entry whose kind is not a text, a prompt, a thought, a Compaction or a line of jr2's own, and is not a pick's answer,
  is a call. Its span's name comes from the names that the Turn knows at its start: a Working tool gives `tool <name>`,
  a tool of a known MCP server gives `tool <server>/<tool>`, an event of the Agent's Menu gives `pick <event>` (a pick
  is not a tool; `pick chart` for an Agent that a Chart made), and each other call gives `tool other`, so a name that a
  model made up is never a span's name. For a guest harness, jr2 holds one fixed list of the tool names of the pinned
  `claude` (Claude Code), and gives it as the Turn's Working tools; a name outside that list is `tool other`. The span
  starts at the entry's time, which is when the model's answer asked for the call. A pick ends at the entry of its
  answer. Another call ends at the first later entry of its conversation that is not of its own answer, else at the
  Turn's end, and both times are put inside the Turn's. Entries that the Harness printed at most 50 ms after one another
  are of one answer, so the calls of one answer end together: at the answer of a pick of that answer, or at the model's
  next answer. The span holds the run of the answer's calls and, most times, the model's next answer. A tool call's true
  run time is not known: the Harness would have to send the end of each call, and the Harness does not change for
  traces. The span has no `gen_ai.*` name, because its time is not the tool's run time. An entry that comes more than 60
  s after its Turn's end makes no span.

- **A Turn's span and a run's root wait for their Usage.** The Usage of a Turn's last Submission is often counted after
  the Turn ends, by the read after a sweep (above), and a run's after the run ends. The span of a Turn goes when the
  Turn has ended, no read of its Submissions is open, and 5 s have passed, at most 30 s after the end. The root goes
  when no read of Usage is open on the run's record, at most 30 s after the end. A span that goes at the bound has
  `jr2.usage.complete` false, and so has a root whose run's end carried no Usage (a run that a restore ended lost or
  drifted). A Turn that a restore attached again has `jr2.usage.complete` false too: its Usage before the restart is on
  the run's record, not on its span. The root has the Usage of the run's record and its status, so a trace store lists
  the runs with their cost.

- **The root counts the run's Incidents, and its status does not change for them.** `jr2.run.incidents` is the count of
  the Incidents of the run's record at its end, and of those that the record adds while the root waits. A Machine can
  recover from a fault, or go on without the work of the Turn that failed, so a run with Incidents can end `done`, and
  its root is then not ERROR. The count keeps such a run from a list of runs that looks well: "Recent runs" of the
  Overview dashboard shows it beside the status.

- **An Incident is a span of its own, with no length.** Its parent is the Turn of its Agent and Workspace whose time
  holds the Incident's time, else that Agent's newest Turn in that Workspace, else the root. A Turn on the Instance
  Harness has no Workspace, and an Incident can have none: then the match is on the Agent's label alone. An Incident
  whose Agent opened no Turn in this process (a memory kill that a read after a restart finds, for example) names no
  Agent, and its parent is the root. It goes at once.

- **Gates, Effects and Workspaces.** A Gate's span goes when the Gate closes, with the time that it opened, which the
  run's record keeps. A Gate that hears only Hooks has no span. An Effect's span starts at its first intent row: a
  `push` and a `command` in a Command pod keep the time of their first intent when the row is written again with the
  commit, and when jr2 starts the Effect again after a loss (a `push` with its pinned commit; a command only when it is
  marked `idempotent`, which needs fixed bytes, ADR-0067), so `jr2_effect_duration_seconds` of those kinds also starts
  there. An Effect that ends with no intent row has a span with no length. The start of a Workspace's placement is saved
  in its wrapper's context, so a span that ends after a restart has its true start. The span of a Script has the count
  of its programs, and that of a Query the count of its calls. A call has no row in the ledger, so a restart can lose
  some calls from that count, and a call that it interrupts is a new call when the pod asks for it again. One function
  gives at most 128 spans of programs or calls; a later one is only in the count. A `program` span has its outcome word
  and its exit code, and never its argv. A `call` span has the name of the call in the Query's `uses`, the outcome word
  and the status, and never the url or a body. The `kind` of a call is `http` or `mcp`.

- **A standing run sends no span.** It sends no root, no Gate, no Effect and no event: a standing run lives for as long
  as its Pool, and one trace of it would grow with no end. Each worker of its Pool is a trace of its own. A run that a
  `dispatch` Effect started has a link to the span of that Effect in the starter's trace, with `jr2.starter.run` and,
  for a Pool's worker, `jr2.dispatch.key`. So the link of a worker of a standing Pool names a trace with no span, and
  `jr2.starter.run` finds the workers of one standing run. A foreign dispatch gives the same link from the starter's
  opaque run id.

- **Each span comes from the event of its end.** The end event of a span carries its start and its keys, so the builder
  holds no span that has not ended, except a run's events, a Turn's events and its open tool calls. It listens only
  while an endpoint is set. A publish that sets the endpoint gets each span that ends after it; a Turn that was open
  then has a span with no model, with the Instance ID of its invocation and with `jr2.usage.complete` false, and it has
  no tool spans, no pick spans and no `compaction` events: the builder did not hear its start, so it does not know the
  names that the Turn can call. A restore tells no span again. A restart loses the events that an open span held, and a
  span that waited for its Usage at a crash is lost. At the Instance's close, the builder sends each span that waits,
  with what it knows.

- **The sends never hold a run.** The exporter keeps a buffer of 2048 spans. A batch of at most 256 goes every 2 s, or
  when 256 wait, one POST at a time, with a bound of 10 s. A POST that answers 429, 502, 503 or 504, or that fails on
  the network or at its bound, is tried again with a backoff of up to 30 s; every other answer drops its batch, because
  it would fail each time. The exporter follows no redirect: a 3xx answer drops its batch as a refusal, so the spans go
  to the URL of the config and to no other, and the line names the status. It reads at most 64 KiB of an answer (an OTLP
  answer is a short `partialSuccess`); beyond that it cancels the body and counts no span rejected. A span that comes to
  a full buffer is dropped. `jr2_dropped_spans` counts every span that is lost: at a full buffer, in a dropped batch, in
  the `rejectedSpans` of a partial success, when a publish removes the endpoint, and at a close that cannot send. One
  line, `jr2.orchestrator action=spans-dropped`, says when a streak of drops starts, and one, `action=spans-resumed`,
  says when the sends work again. A defect in the span builder, in its send or in the exporter prints
  `trace-builder-failed`, `trace-send-failed` or `spans-failed` once each, as `tap-listener-failed` is printed. Nothing
  of a run waits for the builder or for a send, and a tap site never throws or awaits. A publish that changes the
  endpoint sends the later spans to the new one. At the Instance's close, after the run host closes, the exporter ends
  the POST in flight and sends what waits in batches, one at a time, within 2 s; what is left at 2 s is dropped and
  counted. In a backoff, a span that comes does not move the retry.

- **The endpoint has no credential, and the trace store is as trusted as the cluster's log store.** jr2 sends no header
  but the content type, and no key. The trace store gets run ids, Turn IDs, Instance IDs, state names, the names of the
  Machine and the Usage of each run and Turn, with no token of jr2's. That is right: the log lines of jr2 already hold
  ids and names of these kinds, and the cluster's log store also holds each Agent's conversation
  ([ADR-0014](0014-observation-is-open-run-state-is-not.md)), which a span never holds. So the trace store needs no
  guard that the log store does not have. The endpoint is a literal in `jr2.config.ts`: the Orchestrator reads the
  config in its pod, where no `.env` is. With `traces` set, the config refuses an endpoint that is absent, empty, not an
  `http:` or `https:` URL, or a URL with a user, a password, a query or a fragment. It also refuses a port that the
  Fetch standard calls bad, because `fetch` refuses it. An `https:` endpoint needs a certificate that the Orchestrator
  trusts: one of a public CA, or of the cluster's own CA; no `caBundle` of the config applies. In the cluster, `http:`
  to a Service is the usual form. The Orchestrator's egress is open (its NetworkPolicy admits only), so it reaches a
  collector in each namespace.

- **The `gen_ai.*` names follow OpenTelemetry, and `jr2.*` is the promise.** A Turn's span also has the names of
  OpenTelemetry's GenAI conventions that fit it: `gen_ai.operation.name` (`invoke_agent`), `gen_ai.agent.name`,
  `gen_ai.provider.name` and `gen_ai.request.model` (the two parts of the model specifier), `gen_ai.conversation.id`
  (the Instance ID), and the token counts. `gen_ai.usage.input_tokens` is input, cache read and cache write together, as
  the conventions ask. These conventions are in development and can change, and jr2 follows them. The `jr2.*` names are
  the names that jr2 keeps. No other span has a `gen_ai.*` name.

### Dashboards and alerts

- **The Kit ships three Grafana dashboards as files, and `jr2 up` writes no object for them.** They are
  `jr2-overview.json`, `jr2-usage.json` and `jr2-reliability.json`, in the folder `dashboards/` of `@jr2/orchestrator`.
  Overview tells what runs now, what waits for a person, how runs end, how many Incidents they had and whether jr2
  itself is well. Usage tells what the runs use, by Workflow, Agent and model, and whether the count is complete.
  Reliability tells what went wrong under the runs and how long their parts take. A person loads the files into Grafana
  by the Grafana sidecar's ConfigMap label or by an import. The guide "See an Instance in Grafana" tells both.
- **The files are generated, and a test holds them to the metrics.** One module of TypeScript for each dashboard, in
  `src/dashboards/`, gives its panels as data, and `pnpm --filter @jr2/orchestrator dashboards` writes the JSON with a
  stable key order. The JSON files are committed, and a test fails when a file is not what its source gives. The test
  also reads each query and each expr of the example alerts: each `jr2_*` name is a sample of `METRICS` for its type,
  each sample of a counter or a histogram is read through `increase()` or `rate()`, each selector of a dashboard has
  `namespace="$namespace"` (and `workflow=~"$workflow"` where the metric has the label), each label and each fixed word
  is one of the metric's, an `le` is a bound of the metric's buckets, and each attribute of a TraceQL query is one that
  jr2 sets, in a query that selects the Instance. The checks are regular expressions, not a parser. The test file says
  what they cannot see, and a test holds them to the defects that they must find.
- **A dashboard selects one Instance by `namespace`.** Each data source is a variable (`prometheus`, and `tempo` or
  `loki` on a dashboard that needs it), so a dashboard asks for no data source at its load. `namespace` lists the
  namespaces of `jr2_kit_info` and takes one value. `workflow` lists the Workflows of `jr2_runs_started_total`, with
  All. A link by the tag `jr2` joins the three dashboards and keeps the time range and the variables. A panel that needs
  a trace store or a log store is empty without it, and the others work.
- **A bar counts each interval exactly.** A bar and a cell of a heatmap read each series' value less its last value
  before the interval: `(S - last_over_time(S[1h] offset $__interval) >= 0) or S`. So a bar is a whole number, each
  event is in one bar, and the bars add up to the count of the time range. The form does not depend on the scrape
  interval. A series that is new in the interval, or that went down (a new process), counts its whole value. A time of
  more than 1 hour with no scrape shows a series' whole count in the first bar after it. A tile and a table read
  `increase()` over the whole time range, which the `_created` samples make right for a new series. A tile of a count
  gives 0 while the counter has no series.
- **Alerts are three examples, and `jr2 up` writes no PrometheusRule.** The guide gives one PrometheusRule file:
  `Jr2OrchestratorDown` (no target of the Orchestrator is up), `Jr2StateVolumeAlmostFull` (the state volume is more than
  80% full) and `Jr2GateOpenTooLong` (a Gate is open for more than one day). When to wake a person is the cluster's
  owner's choice.

### The log store

- **A log store reads the pod logs, and jr2 has no client of one.** The guide "Send the logs to a log store" gives a
  worked Alloy and Loki setup. The stream labels are the namespace, the container, `app` and the pod label
  `jr2.dev/role`. The run (`jr2.dev/run`, and `run=` of a line), the Workspace, the pair and the pod are structured
  metadata, never a label: a label that names a run would make a stream for each run.
- **jr2 writes no Kubernetes Event of its own.** The Events of the kubelet and the scheduler about jr2's pods are the
  cluster's, and the guide collects them for the namespace. An Incident is on the run's record and on its `jr2.incident`
  line.
- **The log store decides who reads a conversation, and for how long.** A conversation line can hold a person's words
  and what a Repo holds. The store's own access rules and retention apply to it, not `runs.retain`. The guide shows how
  to drop the conversation lines before the store.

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

- **The Orchestrator prices from the config.** The Orchestrator would read the rates of each model and price the tokens
  of each Settlement. Rejected: the Harness already prices each call (pi's catalog for jr2's engine and for a guest
  harness), and a second price list in the Orchestrator would have to agree with the catalog at the pin. With `rates` on
  a `harness.provider` model, one place prices: the Harness.
- **One sum for each Submission, with no split by model.** Rejected: a guest harness calls a second, cheaper model for
  its own small requests, and one sum would count those calls under the Turn's model. `byModel` puts each under its own
  model.
- **A run's Usage with the Usage of the runs that it dispatched.** Rejected: each dispatched run has its own record, and
  a sum over them would count one Submission in two runs. A reader who wants the sum adds the runs.
- **The run host reads a swept Submission's Settlement with a Harness client of its own.** Rejected: the Agent's Actor
  already reads each Settlement and keeps its report and its provider error. A second reader would need a second place
  that keeps them, and the Actor's own read after its stop keeps one place.

- **A `/metrics` on port 4000, or behind a scope.** Rejected: port 4000 is the API, and a person routes it to Callers
  with an ingress or a port-forward, so the metrics would go with each such route. Behind a scope, a Prometheus would
  need a Caller token that jr2 makes, gives and rotates, and a sum holds nothing that needs one.
- **A ServiceMonitor whenever the CRD exists.** Rejected: the CRD tells that the Prometheus Operator is installed, not
  that its Prometheus selects jr2's object, or that the cluster's owner wants jr2 to be scraped. `up` writes an object
  for a Prometheus only when the config asks, and refuses when it cannot write it.
- **Totals read from the run store.** A total over the runs that the store keeps would not start at 0 at a restart.
  Rejected: a scrape would read the store, which can be slow, and a scrape never waits. The store keeps only the runs of
  `runs.retain`, so such a total goes down when a run ages out, and a counter must never go down. A counter in memory
  that starts at 0 is what `rate()` expects.
- **A metrics library** (prom-client, the OpenTelemetry SDK), **or the OpenTelemetry SDK for the spans.** Rejected: a
  library keeps a registry of its own, with the names and the help of each metric, so the table would no longer be the
  one source of the Reference page. The SDK's tracer, processor and exporter would hold the spans' names, their batch
  and their retry in a config of their own, beside `SPANS`, and a span would be made where the code runs, not from the
  tap's events. Each would also be one more dependency of the Kit image, to write a text form of a few rules and an OTLP
  JSON body of one shape.
- **A `/metrics` on each Custodian.** Rejected: the Orchestrator alone serves an Instance's metrics. The facts of a
  Custodian that a person needs come to the Orchestrator on the report of each Settlement (above), or stay in its log. A
  scraper of each Custodian would need a policy that admits it to a Custodian, which admits the Orchestrator alone
  ([ADR-0084](0084-a-sandboxs-only-network-leads-to-the-custodian.md)), and the Harness and the Custodian would change.
- **Fixed words that an author cannot write** (`_chart`, `_unknown`), **or a refusal of a name that is a fixed word.**
  Rejected: a refusal breaks an author's Machine for a count, and a word with a mark is in each query that a person
  writes. A merge happens only when an author chooses the word as a name, and the Reference page says so.
- **A metric of the series that the bound dropped.** Rejected: nothing would read it, and a dropped series is a defect
  of the label rule, which one line in the log tells.

- **A span for each state of the Machine.** Rejected: a Machine with parallel states and child Machines would give many
  spans that overlap, with no Turn or Effect under them, and a state's time is the time between two events of the root.
  The event `state` holds the same fact as one line of the root.
- **The GenAI names as the promise.** Rejected: OpenTelemetry's GenAI conventions are in development, and their names
  changed while jr2 was written (`gen_ai.system` became `gen_ai.provider.name`). A query that a person writes must not
  break when a draft changes, so `jr2.*` is the promise and the GenAI names are added beside it.
- **A trace context on the wire** (a `traceparent` on each Turn, each admit and each Effect, so that the Harness, the
  Custodian and a guest harness make spans below a tool call). Rejected: the Harness, the Custodian and the images would
  change, and a header that a program in the Sandbox could see is a sign of mediation. The Orchestrator already has the
  events and the kept entries of each run. The cost is stated above: no span below a tool call, and no true run time of
  a call.
- **A key for the trace endpoint.** Rejected: a key would be a secret in the config, and it would guard the writes to
  the store, not who reads it. The trace store is as trusted as the cluster's log store (above).
- **Sampling in jr2.** Rejected: a collector between jr2 and the store can sample, with rules that the cluster's owner
  chooses, and jr2 would need a config of rules and a choice of what each kept trace holds.
- **An Incident as an event on its Turn's span.** Rejected: the read before the delete finds a memory kill after its
  Turn and its run ended, and a span that went cannot change. A span of its own goes at once, under the Turn of its
  time.
- **A timeline in the Console**, from timed events in jr2's store. Rejected: the trace store shows a run in time, and
  jr2's store would keep a timed event of each step of each run for `runs.retain`. The run's record keeps the facts that
  a person diagnoses, not the times.
- **A builder that always listens, or that is told the open spans again at a publish or a restore.** Rejected: each span
  but a tool call comes from its end event, which carries its start and its keys, so a builder that starts late loses
  only the tool calls of a Turn that was open. A builder that always listens would hold the state of each run with no
  reader, and a re-tell would add a path to the run host for each kind of span.

- **`jr2 up` writes the dashboards and the alerts** (a ConfigMap with the sidecar's label, a PrometheusRule). Rejected:
  how a cluster loads a dashboard (a sidecar and its label, an operator of Grafana, a GitOps repo) and when it wakes a
  person are the cluster owner's choices, and `up` would need the CRD or the label of each. A file that the person loads
  fits each way.
- **Dashboard JSON written by hand.** Rejected: a test could read the JSON, but one panel's form would be copied into
  each panel, and a change of the form would be a change of each copy. The source gives each kind of panel one form.
- **A bar that reads `increase()` over each interval, or over `$__rate_interval`.** Rejected: `increase()` extends the
  change in its window to the window's edges, so it loses a step between two windows and multiplies a step in a window.
  Measured at a 30 s scrape and bars of 2 minutes, 1 event in 4 was in no bar and each other read 1.33. The wider
  `$__rate_interval` makes the windows of two bars overlap, and it read each event as 1.25.
- **A zero at a series' first scrape**, in place of `_created`: the registry would write 0 for a new series at the first
  scrape after its first count, and the count at the next. Rejected: a scrape would change what the next scrape returns.
  A `curl` of the port, a second scraper or a scrape that failed takes the zero, and the count is false for one
  interval.
- **No `_created`.** Rejected: `increase()` loses the first value of each new series. A restore's counts (each
  `orchestrator-restart` Incident, each run that it marks `lost` or `drifted`) come before the first scrape of a new
  process, because `instance.ts` runs the restore at the boot, so each is the first value of a new series.

## Consequences

- A person reads what went wrong under a run in `jr2 status`, `GET /runs/:id` and the Console's run page, for as long as
  jr2 keeps the run.
- What an Agent and a model read does not change, so this decision runs no `@model` tier.
- Each new Incident of a live run is one more save of its blob, and so is each counted Submission and each read that
  opens after a sweep.
- The delete of a Sandbox, and so the end of a run with a Workspace and the answer to a cancel, can wait up to 25 s for
  the Settlements of its swept Submissions.
- A restore prints a `jr2.incident level=warn kind=orchestrator-restart` line for each run that it re-attaches.
- A person or a log store reads each line of jr2 by its keys, with one parser. A reader of a line matches its keys, not
  its words.
- Whoever can reach port 9464 of the Orchestrator reads the sums of the Usage and the counts of the Incidents, by the
  names of the Workflows, Agents and models, and the run id of the last value of each histogram's bucket. A Prometheus
  scrapes it with no credential of jr2.
- With `traces`, the trace store holds run ids, Instance IDs, state names and the Usage of each run and Turn, for as
  long as it keeps them, and whoever can read it reads them. jr2 does not guard it.
- A span is sent when it ends, so a Turn's span comes 5 s to 30 s after its end, and the root up to 30 s after the run.
  The span of the last tool call of an answer holds the model's next answer, not the call alone.
- A slow or absent trace store costs only spans: `jr2_dropped_spans` counts them.
- After a restart of the Orchestrator, each count starts at 0 again. A Prometheus with
  `created-timestamp-zero-ingestion` counts the first value of each new series; without it, `increase()` loses that
  value, and Prometheus stores one more series for each series of a counter and of a histogram.
- With `metrics.serviceMonitor`, `jr2 up` refuses a cluster that has no ServiceMonitor CRD.
- A new metric needs a panel in the same change (an example alert can read it too), and a change of a metric's name,
  labels or words changes the dashboards' source and their JSON.
- A person loads the dashboards and the alerts again after an update of the Kit: `jr2 up` does not change them.
- A count adds no save and no wait to what it counts.
- The guard stops the Agent's processes for at most the time of its read before it kills them. A stopped process can
  hold a lock that a spared process needs for that time.
