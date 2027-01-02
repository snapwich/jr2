// The command table (ADR-0009, ADR-0072): every verb of the CLI as plain data — its arguments, its
// flags, the env vars it reads, what it prints, what it does — plus the sections `jr2 --help` closes
// with. One source, three readers:
//
//   - `jr2 --help` / `help` / `-h` render the whole table, and `jr2 <verb> --help` one entry;
//   - each verb's `parseArgs` options are DERIVED from its entry (`parseCommand`), and the values it
//     returns are typed by the entry's flag names, so a verb that reads a flag its entry does not
//     declare fails `pnpm typecheck`; `command-table.test.ts` holds every verb to reading each flag
//     its entry declares, so a flag cannot be accepted and undocumented, or documented and not read;
//   - the docs' CLI Reference is generated from it, so the help and the site cannot disagree.
//
// The shared addressing flags (`-n`, `--context`, `--url`) and env vars (`JR2_URL`, `JR2_TOKEN`) are
// single objects that each entry lists BY REFERENCE: the global section's "taken by" lists and the
// output section's verb lists are computed from the entries, never written, so they cannot go stale.
// Text is data and layout is the renderer's: no entry holds a line break, a column or an ADR number
// in its prose.
//
// Builtins and the Kit version only, and no other kit code: the docs generator reads this module
// without an Instance.

import { parseArgs, type ParseArgsOptionDescriptor } from "node:util";
import { KIT_VERSION } from "@jr2/orchestrator/internal";

/** One flag. A `value` placeholder makes it a string option; without one it is a boolean. */
export type Flag = {
  /** The long name, without `--`. */
  readonly name: string;
  /** The one-letter alias, without `-`. */
  readonly short?: string;
  /** The value placeholder, without `<>`; absent for a boolean flag. */
  readonly value?: string;
  /** The flag can be there more than one time, each with a value; the parse gives a list. */
  readonly multiple?: true;
  /** Rendered without brackets in the synopsis. The verb itself refuses its absence. */
  readonly required?: boolean;
  readonly description: string;
};

/** One positional argument, in order. */
export type Arg = { readonly name: string; readonly optional?: boolean; readonly description: string };

/** One env var the verb reads. */
export type EnvVar = { readonly name: string; readonly description: string };

/** The ADR-0009 output classes: one JSON result on stdout, a report (a table or lines) on stdout,
 * activity alone, or one value alone on stdout (a credential, for `$(…)`). */
export type OutputKind = "result" | "report" | "activity" | "value";

/** What a verb prints. `form` names the spelling that prints it, when that is not the whole verb. */
export type Output = { readonly kind: OutputKind; readonly form?: string };

/** One way to call a verb that takes only some of its flags together, shown as its own overview row. */
export type Form = {
  /** The entry's flags this form takes, in order. */
  readonly flags: readonly string[];
  /** Flags that are optional in the entry and required in this form. */
  readonly required?: readonly string[];
  /** A fixed value this form gives a flag, in place of its placeholder. */
  readonly values?: Readonly<Record<string, string>>;
  readonly summary: string;
};

export type Command = {
  readonly verb: string;
  /** The sub-verb, as in `kit push`. */
  readonly sub?: string;
  /** Other spellings of the verb that dispatch to it, as `--version` for `version`. */
  readonly aliases?: readonly string[];
  readonly args: readonly Arg[];
  /** Every flag the verb accepts — its own and the shared addressing ones it takes. */
  readonly flags: readonly Flag[];
  readonly env: readonly EnvVar[];
  /** One line: what the verb does. */
  readonly summary: string;
  /** Further paragraphs, shown under the summary. */
  readonly lines: readonly string[];
  /** The ways to call it, when one synopsis would permit combinations the verb refuses. */
  readonly forms?: readonly Form[];
  readonly output: readonly Output[];
  /** ADR numbers, as `"0019"`. */
  readonly adrs: readonly string[];
};

// --- the CLI as a whole ------------------------------------------------------------------------

/** `--help` / `-h` after a verb: the dispatcher's flag, which no entry may declare. */
export const HELP_FLAG = {
  name: "help",
  short: "h",
  description: "print this command's entry, and run nothing",
} as const satisfies Flag;

/** The CLI's own header: what it is, the spellings that print the whole table, and the addressing
 * section's lead. */
export const GLOBAL = {
  summary: "orchestrate agentic workflows",
  adrs: ["0009"],
  /** The verbs that print this help. */
  help: ["help", "--help", "-h"],
  addressing: { summary: "address the deployment; each lists the verbs that take it", adrs: ["0019"] },
} as const;

// --- the shared addressing (ADR-0019) ---------------------------------------------------------

export const NAMESPACE_FLAG = {
  name: "namespace",
  short: "n",
  value: "ns",
  description: "the deployment's namespace (default: the config's `name`, then the Instance folder's name)",
} as const satisfies Flag;
export const CONTEXT_FLAG = {
  name: "context",
  value: "ctx",
  description: "the kube context (default: kubectl's current context)",
} as const satisfies Flag;
export const URL_FLAG = {
  name: "url",
  value: "u",
  description: "attach to a specific orchestrator (skips kube entirely)",
} as const satisfies Flag;
export const JR2_URL = {
  name: "JR2_URL",
  description: "the orchestrator to attach to, when `--url` is not given",
} as const satisfies EnvVar;
export const JR2_TOKEN = {
  name: "JR2_TOKEN",
  description:
    "the Caller's credential to send, which makes the CLI that Caller: with `--url` / `JR2_URL` the only one, and otherwise used in place of the Instance token read from the cluster",
} as const satisfies EnvVar;

/** The addressing every run verb takes: a deployment by kube, or an orchestrator by url. */
const TARGET_FLAGS = [URL_FLAG, NAMESPACE_FLAG, CONTEXT_FLAG] as const;
const TARGET_ENV = [JR2_URL, JR2_TOKEN] as const;

export type GlobalOption = { readonly flag?: Flag; readonly env?: EnvVar; readonly description: string };

/** The global options section. Which verbs take each one is computed from `COMMANDS`. */
export const GLOBAL_OPTIONS: readonly GlobalOption[] = [
  { flag: NAMESPACE_FLAG, description: NAMESPACE_FLAG.description },
  { flag: CONTEXT_FLAG, description: CONTEXT_FLAG.description },
  { flag: URL_FLAG, env: JR2_URL, description: URL_FLAG.description },
  { env: JR2_TOKEN, description: JR2_TOKEN.description },
];

// --- the verbs ---------------------------------------------------------------------------------

const RUN_ID = { name: "runId", description: "the run, or a unique prefix of its id" } as const satisfies Arg;
const JSON_REPORT = {
  name: "json",
  description: "print the one report object on stdout instead of the table",
} as const satisfies Flag;
/** The output of the Effects in the lines of a run's feed (effect-output.ts). */
const OUTPUT_FLAG = {
  name: "output",
  description: "also print what the run's Effects write while they run, each line as `<slot> │ <line>`",
} as const satisfies Flag;
/** The nodes of a `jr2 cluster` command, as `kubectl` selects them. */
const SELECTOR_FLAG = {
  name: "selector",
  short: "l",
  value: "label selector",
  description: "act only on the nodes that it selects, as `kubectl -l` does (default: each node)",
} as const satisfies Flag;
/** The images that a `jr2 cluster` command runs on a node. */
const KIT_REGISTRY_FLAG = {
  name: "kit-registry",
  value: "registry",
  description: "the registry of the kit images and of kata-deploy's images, as `kitRegistry` names it",
} as const satisfies Flag;
const RESULT = [{ kind: "result" }] as const;
const ACTIVITY = [{ kind: "activity" }] as const;

/** The table with its literal names, which `CommandName` and `FlagValues` are derived from. */
const TABLE = [
  {
    verb: "version",
    aliases: ["--version"],
    args: [],
    flags: [{ name: "local", description: "report what runs here and skip the cluster" }, JSON_REPORT, ...TARGET_FLAGS],
    env: [
      JR2_URL,
      {
        name: "JR2_HANDOFF_FROM",
        description: "set by the global `jr2` that forwarded to this one, which the report names",
      },
    ],
    summary: "what runs here (this jr2, the global that forwarded, the Instance's Kit) and what the cluster runs",
    lines: ["--local skips the cluster"],
    output: [{ kind: "report" }],
    adrs: ["0009", "0056"],
  },
  {
    verb: "init",
    args: [{ name: "dir", optional: true, description: "the folder to scaffold (default: the current directory)" }],
    flags: [{ name: "name", value: "n", description: "the package name in package.json (default: the folder's name)" }],
    env: [],
    summary: "scaffold a new instance folder",
    lines: [
      "writes AGENTS.md, with the jr2 docs index between its two jr2-docs markers (empty when this jr2 has no docs bundle)",
      "writes a CLAUDE.md that imports AGENTS.md only when a CLAUDE.md is in a folder above, or a .claude/CLAUDE.md is on the folder's path: Claude Code then reads AGENTS.md only through an import",
    ],
    output: ACTIVITY,
    adrs: ["0009", "0072"],
  },
  {
    verb: "check",
    args: [],
    flags: [],
    env: [],
    summary: "typecheck this instance and load its workflows, as `jr2 up` does first, with no cluster",
    lines: [
      "runs the check that `jr2 up` runs before it stages the Assembly, and exits 1 with its refusal: a type error, a module that refuses to load (`createMachine`, `defineEvent` or `workspace()`), an Open part, a Chart file, a dispatch, an Effect secret or a Size",
      "reads no kube context and writes no file, so an Assistant runs it before it gives a change to the user",
    ],
    output: ACTIVITY,
    adrs: ["0050"],
  },
  {
    verb: "agents-md",
    args: [],
    flags: [],
    env: [],
    summary: "set the jr2 docs index in this instance's AGENTS.md to the one of the installed Kit version",
    lines: [
      "the `postinstall` script that `jr2 init` writes in package.json runs it; run it after an install that ran no script",
      "changes only the text between the jr2-docs markers, and prints one line when it does; a folder with no markers is left alone, and so is a folder that uses the Kit of a kit checkout",
      "reads no config, no .env and no kube context, and exits 0 also when it cannot write the file, so that it fails no install",
    ],
    output: ACTIVITY,
    adrs: ["0072"],
  },
  {
    verb: "up",
    args: [],
    flags: [
      {
        name: "yes",
        description:
          "answer the questions non-interactively: confirm first-time setup, and take the recommended git ssh key source (for CI)",
      },
      { name: "force", description: "build every image again, even one already built or deployed" },
      {
        name: "skip-provider-preflight",
        description:
          "do not run the provider preflight: no check pod checks the models or reads an MCP server's tool list, so a check that fails while the model or server works does not stop the converge",
      },
      NAMESPACE_FLAG,
      CONTEXT_FLAG,
    ],
    env: [{ name: "NO_COLOR", description: "draws the git ssh key menu without highlight" }],
    summary: "converge the current kube context to this instance",
    lines: [
      "reads the env vars that `jr2.config.ts` names, after the Instance's .env",
      "before the cluster work, sets the text between the jr2-docs markers in AGENTS.md to the docs index of the Kit version, and nothing else; a folder with no markers is left alone",
    ],
    output: ACTIVITY,
    adrs: ["0019", "0051", "0069", "0072"],
  },
  {
    verb: "down",
    args: [],
    flags: [{ name: "yes", description: "do not ask for confirmation (for CI)" }, NAMESPACE_FLAG, CONTEXT_FLAG],
    env: [],
    summary: "remove the instance from the cluster",
    lines: [
      "removes nothing that Instances share, such as the operator: jr2 cluster remove does, when no Instance is left",
    ],
    output: ACTIVITY,
    adrs: ["0019"],
  },
  {
    verb: "gc",
    args: [],
    flags: [
      { name: "dry-run", description: "print what would be removed, and remove nothing" },
      {
        name: "repo-ttl",
        value: "ttl",
        description:
          "how long since a Custodian last asked the Repo cache for a Repo that no held Assembly binds before it is garbage (default: 7d)",
      },
      CONTEXT_FLAG,
    ],
    env: [],
    summary:
      "remove what no live thing holds: Workspace objects past their shutdown time, Command objects of no held Workspace, Function objects of no held Workspace or Assembly, converged ConfigMaps of Assemblies that nothing holds, the Repo cache's old Repos, and jr2's images that no live root names",
    lines: [
      "the held Assemblies are the Orchestrator's answer to GET /assembly; when it does not answer, every converged ConfigMap of that Instance is kept",
      "the Repo cache is swept by kubectl exec of instance-cache gc, with your kube credentials",
    ],
    output: ACTIVITY,
    adrs: ["0001", "0021", "0039", "0051", "0069"],
  },
  {
    verb: "cluster",
    sub: "init",
    args: [],
    flags: [
      SELECTOR_FLAG,
      {
        name: "runtime-class",
        value: "name",
        multiple: true,
        description:
          "use this RuntimeClass of the cluster for Sandboxes, and install no runtime; no_runtime_class is the cluster's default runtime; it can repeat, the preferred one first",
      },
      {
        name: "vmm",
        value: "vmm",
        description:
          "the virtual machine monitor of the Kata that jr2 installs, qemu or cloud-hypervisor, on each node; the default is what the install has, else Cloud Hypervisor on amd64 and QEMU on each other architecture",
      },
      { name: "yes", description: "run the plan and do not ask (for CI); it accepts no lower Level" },
      KIT_REGISTRY_FLAG,
      CONTEXT_FLAG,
    ],
    env: [],
    summary: "prepare a cluster for jr2: a runtime, jr2's cluster policies, the cluster's record and the Proofs",
    lines: [
      "prints its steps as a plan, and asks one time when it installs on a node; no other jr2 command installs on a node",
      "installs Kata Containers with jr2's handler on each node with KVM, and restarts containerd there; it reads no Instance, so a sandbox.nodeSelector does not limit it: -l does",
      "a node with the taint of the control plane gets no Kata, unless -l selects it; its Trials run in each case",
      "--vmm cloud-hypervisor refuses a node that is not amd64: no released Kata has Cloud Hypervisor there; a later run with no --vmm keeps what --vmm qemu set",
      "with --runtime-class it installs nothing: the Trials judge that runtime, also a Kata that jr2 did not install",
      "refuses when no node has KVM and the cluster's record accepts no other way to run a Sandbox",
      "applies jr2's admission policies: run it again after an upgrade when an Instance has operator.manage: false",
      "then does what jr2 cluster prove does, and, when no node can serve a Sandbox, asks for each lower Level that would let one",
      "a cordoned node is left out, and named; a node that jr2 cannot read gets no install and no Proof, and is named",
      "exits 0 when at least one node can serve a Sandbox, at least one can serve a query pod, and the operator's bound holds; else 1",
    ],
    forms: [
      {
        flags: ["selector", "vmm", "yes", "kit-registry"],
        summary: "prepare a cluster for jr2, with a Kata Containers that jr2 installs on each node with KVM",
      },
      {
        flags: ["runtime-class", "selector", "yes", "kit-registry"],
        required: ["runtime-class"],
        summary: "prepare a cluster for jr2, with a RuntimeClass that the cluster has; installs no runtime",
      },
    ],
    output: ACTIVITY,
    adrs: ["0089", "0085", "0019", "0010", "0001"],
  },
  {
    verb: "cluster",
    sub: "prove",
    args: [],
    flags: [SELECTOR_FLAG, KIT_REGISTRY_FLAG, CONTEXT_FLAG],
    env: [],
    summary: "try each Requirement of a Sandbox and of a query pod on each node, and write the Proofs",
    lines: [
      "one run for each RuntimeClass that the cluster's record names, and one for a query pod; it installs nothing and asks nothing",
      "a Trial that fails, or that gives no result two times, takes the Proof of the node away",
      "names each live Sandbox on a node that has no Proof that the Sandbox needs now",
      "with operator.manage: false, jr2 up writes no Proof: the cluster's admin runs this command",
      "names the nodes that can serve a Sandbox, and then the ones that are left out",
      "exits 0 when at least one node can serve a Sandbox, at least one can serve a query pod, and the operator's bound holds; else 1",
    ],
    output: ACTIVITY,
    adrs: ["0089", "0085"],
  },
  {
    verb: "cluster",
    sub: "accept",
    args: [
      { name: "requirement", description: "`kernel` or `node-reach`: each other Requirement has the full Level only" },
      {
        name: "level",
        description:
          "a lower one, `node` for `kernel`, `no-listeners` or `open` for `node-reach`; or the full one, `own` for " +
          "`kernel`, `isolated` for `node-reach`",
      },
    ],
    flags: [{ name: "yes", description: "do not ask for confirmation (for CI)" }, CONTEXT_FLAG],
    env: [],
    summary: "accept a lower Level of a Requirement for the whole cluster, in the cluster's record",
    lines: [
      "states what a Sandbox can then do, asks, and writes the Level with the date of today",
      "with the full Level, takes the lower one out of the record, and asks nothing",
    ],
    output: ACTIVITY,
    adrs: ["0089"],
  },
  {
    verb: "cluster",
    sub: "remove",
    args: [],
    flags: [
      SELECTOR_FLAG,
      {
        name: "runtime-class",
        value: "name",
        multiple: true,
        description:
          "take this RuntimeClass, or no_runtime_class, out of the cluster's record, and its Proofs off each node, and remove nothing else; it can repeat",
      },
      {
        name: "keep-kata",
        description:
          "keep the Kata Containers that jr2 installed, so that no containerd restarts; the next jr2 cluster init finds them",
      },
      { name: "yes", description: "do not ask for confirmation (for CI)" },
      {
        name: "kit-registry",
        value: "registry",
        description: "the registry of kata-deploy's images, as `kitRegistry` names it",
      },
      CONTEXT_FLAG,
    ],
    env: [],
    summary:
      "remove what Instances share on a cluster, Kata alone from some nodes, or a RuntimeClass from the cluster's record",
    lines: [
      "with no -l, removes the cluster's record, each Proof, jr2's admission policies, the operator with its CRDs and the namespace jr2-system, the PriorityClasses, and the agent-sandbox and the Kata Containers that jr2 installed; prints its plan, and asks one time",
      "with no -l, refuses while the cluster has an Instance, and names each one: remove it first with jr2 down",
      "keeps a part of another owner, and names it: an operator that the cluster's admin runs stays with its CRDs, its namespace and the policy that bounds it",
      "refuses when a part is of a newer jr2 than this one, and names the version to run",
      "a removal of Kata refuses while a pod uses the RuntimeClass kata-jr2 on one of its nodes, and names each pod",
      "runs kata-deploy's cleanup on each node that has jr2's Kata: containerd restarts once more there, and the output lists what stays",
      "with -l, the RuntimeClass, and its name in the cluster's record, stay while a node keeps Kata",
      "with --runtime-class it removes no runtime: it takes the name out of the record, then the Proofs off each node",
    ],
    forms: [
      {
        flags: ["keep-kata", "yes", "kit-registry"],
        summary: "remove each part of jr2 that belongs to the cluster, when no Instance is left",
      },
      {
        flags: ["selector", "yes", "kit-registry"],
        required: ["selector"],
        summary: "remove the Kata Containers that jr2 cluster init installed from the selected nodes, with its Proofs",
      },
      {
        flags: ["runtime-class", "yes"],
        required: ["runtime-class"],
        summary: "take a RuntimeClass out of the cluster's record, with its Proofs on each node; removes no runtime",
      },
    ],
    output: ACTIVITY,
    adrs: ["0085", "0089", "0019"],
  },
  {
    verb: "kit",
    sub: "push",
    args: [{ name: "registry", description: "the registry to mirror into, as `kitRegistry` names it" }],
    flags: [],
    env: [],
    summary: "mirror the published kit images into a registry",
    lines: [
      `the v${KIT_VERSION} kit images (orchestrator, operator, harness, proxy, effector, guest, sandbox, repo-cache, dockerd) and the pinned images of kata-deploy and agent-sandbox, each from its own home`,
    ],
    output: RESULT,
    adrs: ["0044", "0069", "0085"],
  },
  {
    verb: "run",
    args: [{ name: "workflow", description: "the workflow to start, or a named Chart as `<wrapper>/<name>`" }],
    flags: [
      { name: "input", value: "json", description: "the run's input, as a JSON object (default: {})" },
      {
        name: "title",
        value: "text",
        description:
          "the title of the run, one line of at most 120 characters (default: the model of `titles` in the config writes one, when the config has it)",
      },
      { name: "detach", description: "print the runId and return, and do not stream" },
      OUTPUT_FLAG,
      {
        name: "drop-held",
        description: "resume a paused standing Workflow with no held item: its held items are not carried",
      },
      ...TARGET_FLAGS,
    ],
    env: TARGET_ENV,
    summary: "start a run; stream activity, print terminal result",
    lines: [
      "--detach: just print the runId and return",
      "--output: a program of a Script is `<slot>[<number>]`, and an Effect of a child Machine is `<slot> in <child>`",
      "a Chart in `--input` is its TOML text, a JSON string; a Chart that the door refuses prints one line for each rule that it fails",
      "exits 0 only for a run that ended done, and 1 for every other end: failed, error, cancelled, lost, drifted, or parked before it settled; a failed run prints its reason",
      "a standing Workflow: jr2 starts its run, so `jr2 run` only resumes a paused one, prints the new run, and returns",
    ],
    output: RESULT,
    adrs: ["0009", "0017", "0070", "0073"],
  },
  {
    verb: "runs",
    args: [],
    flags: [
      {
        name: "status",
        value: "s",
        description: "live (the default), ended, all, or a comma list such as done,failed,drifted",
      },
      { name: "workflow", value: "name", description: "only the runs of this Workflow" },
      {
        name: "since",
        value: "when",
        description: "only the runs that started since: a duration (2h, 7d) or an ISO-8601 time",
      },
      ...TARGET_FLAGS,
    ],
    env: TARGET_ENV,
    summary:
      'list runs, newest first (live by default); "placing" names the Workspaces that wait for capacity, and "status <runId>" says why',
    lines: [
      "each run is a summary: runId, workflow, status, reason, startedBy, startedAt, endedAt, assembly, openGates; an ended run is listed while jr2 keeps it (runs.retain)",
      "a run that has counted a Submission carries its cost, in US dollars; costComplete: false says that the cost is a lower bound",
      "`jr2 workflows` lists the Workflows that a run can start",
    ],
    output: RESULT,
    adrs: ["0009", "0030", "0064", "0065", "0087"],
  },
  {
    verb: "workflows",
    args: [],
    flags: [
      { name: "json", description: "print the listing (GET /workflows) as the one report object instead of the tree" },
      ...TARGET_FLAGS,
    ],
    env: TARGET_ENV,
    summary: "list the Workflows that a run can start, each with its origin: machine, chart file or chart",
    lines: [
      "a Chart wrapper's named Charts indent under it; an unrunnable one says why",
      "a runtime Chart has no verb: PUT or DELETE /workflows/<wrapper>/charts/<name> with the Instance token (an MCP or curl), then `jr2 run <wrapper>/<name>` starts it",
    ],
    output: [{ kind: "report" }],
    adrs: ["0009", "0070"],
  },
  {
    verb: "gates",
    args: [],
    flags: [
      { name: "workflow", value: "name", description: "only the Gates of this Workflow's runs" },
      ...TARGET_FLAGS,
    ],
    env: TARGET_ENV,
    summary: "list the open Gates that this Caller may answer, across the live runs, oldest first",
    lines: [
      "each Gate is an entry: runId, workflow, gate, path, accepts, acceptsNow, meta, openedAt, and hook (the Hook kinds that it hears); never a run's context",
      "an entry of a Gate with a look has look: `last`, its last read (when, passed or failed, and the reason), and `failed`, how many reads in a row failed",
      "look.waits, with the reason and since when, is there while the read waits, for a query pod or for room in the Effector: it has not failed",
      "needs the answer scope; a scope that names single Gates ({ workflow, gates }) lists only those Gates",
      "`jr2 send <runId> --gate <gate> --event <name>` answers one",
    ],
    output: RESULT,
    adrs: ["0009", "0011", "0078"],
  },
  {
    verb: "status",
    args: [{ ...RUN_ID, optional: true, description: "the run to read; without one, the Instance" }],
    flags: [{ ...JSON_REPORT, description: `${JSON_REPORT.description} (without a runId)` }, ...TARGET_FLAGS],
    env: TARGET_ENV,
    summary:
      "print a run's current status (read-through), or, when given none, the Instance: its held Assemblies, the Requirements as the last converge reported them, the operator, the Instance Custodian and each Repo of its cache",
    lines: [
      "a failed run prints its reason beside the result: failed: <reason>",
      "a run prints on stderr one waiting: line for each Workspace and each Effect that waits, with the reason, and one script: or query: line for each Script and Query that runs and for the newest 20 that ended, with the Machine that invokes it, how it ended, the runs that it used and the programs of a Script",
      "a run prints on stderr one incident: line for each Incident on its record, an incidents dropped: line when the bound dropped some, and one workspace line for the figures of each Sandbox",
      "then a usage: line with the run's tokens and cost (at least, and why, while the Usage is not complete), and one usage: line for each Agent and model when there is more than one, or when the Usage has a rest (usage: other Agents:)",
      "bare status reads the cluster with your kube credentials, and the cache's Repos by kubectl exec of instance-cache status: kube RBAC is the gate",
    ],
    output: [
      { kind: "result", form: "status <runId>" },
      { kind: "report", form: "bare status" },
    ],
    adrs: ["0009", "0051", "0073", "0085", "0087"],
  },
  {
    verb: "watch",
    args: [RUN_ID],
    flags: [
      OUTPUT_FLAG,
      { name: "json", description: "print each status as one JSON line, and the other events on stderr" },
      ...TARGET_FLAGS,
    ],
    env: TARGET_ENV,
    summary: "follow a run's feed to its end, with the lines that `jr2 run` prints while it is attached",
    lines: [
      "on attach it prints where the run is now; an ended run prints its last status once",
      "--output: a program of a Script is `<slot>[<number>]`, and an Effect of a child Machine is `<slot> in <child>`; only what comes after the attach, and with --json on stderr",
    ],
    output: [{ kind: "report" }],
    adrs: ["0009", "0022"],
  },
  {
    verb: "logs",
    args: [
      RUN_ID,
      {
        name: "agent",
        optional: true,
        description: "one Agent slot, as `jr2 steer <runId>` lists it, or an Agent name (default: every Agent)",
      },
    ],
    flags: [
      {
        name: "follow",
        short: "f",
        description: "print each new entry as it is kept, until the run is not live and no conversation is open",
      },
      ...TARGET_FLAGS,
    ],
    env: TARGET_ENV,
    summary: "print a run's conversations as the Harness prints them, every Agent interleaved by time, or one Agent",
    lines: [
      "each line is `[<agent>] [<instance id>] [<label>] <text>`; Menu-only Agents too; a Working tool's result is never in it",
      "reads what the Orchestrator keeps of each conversation, so it works after the Sandbox is gone, while jr2 keeps the run (runs.retain); pod logs stay `kubectl logs`",
    ],
    output: [{ kind: "report" }],
    adrs: ["0009", "0023", "0065"],
  },
  {
    verb: "send",
    args: [RUN_ID],
    flags: [
      {
        name: "event",
        value: "name",
        required: true,
        description: "CANCEL (run control), or with --gate an event the gate accepts",
      },
      { name: "gate", value: "gate", description: "the open gate to deliver the event to" },
      { name: "input", value: "json", description: "the event's input, as a JSON object (with --gate)" },
      { name: "keep", description: "with --event CANCEL: keep the Workspaces to inspect until their shutdown time" },
      ...TARGET_FLAGS,
    ],
    env: TARGET_ENV,
    summary: "abandon a live run, or deliver a workflow event to an open gate",
    lines: [],
    forms: [
      {
        flags: ["event", "keep"],
        values: { event: "CANCEL" },
        summary:
          "abandon a live run and destroy its Workspaces; --keep keeps them for inspection until their shutdown time",
      },
      {
        flags: ["gate", "event", "input"],
        required: ["gate"],
        summary: "deliver a workflow event to an open gate",
      },
    ],
    output: ACTIVITY,
    adrs: ["0009", "0011", "0013", "0025"],
  },
  {
    verb: "steer",
    args: [
      RUN_ID,
      { name: "agent", optional: true, description: "the Agent slot, as the run's list names it" },
      { name: "text", optional: true, description: "the message, at most 16 KiB" },
    ],
    flags: [...TARGET_FLAGS],
    env: TARGET_ENV,
    summary: "send a Steering message to one Agent of a live run, or list the Agent slots that can hear one",
    lines: [
      "an open Turn of the slot hears it at its next step boundary; else, or when that Turn ends first, the slot's next Turn in its Machine instance hears it",
      "with a runId alone it prints the run's Agent slots, each with open and steerable; `jr2 status` prints the messages sent to the run, in `steering`",
      "needs the steer scope for the run's Workflow",
    ],
    output: [
      { kind: "activity", form: "steer <runId> <agent> <text>" },
      { kind: "result", form: "steer <runId>" },
    ],
    adrs: ["0002", "0062", "0078"],
  },
  {
    verb: "whoami",
    args: [],
    flags: [...TARGET_FLAGS],
    env: TARGET_ENV,
    summary: "print the Caller this credential is: how jr2 knows it, its name, what it may do, and whom it acts for",
    lines: [
      "on a kube context the Caller is token/instance, on behalf of the kube user; with --url and JR2_TOKEN it is that token's Caller",
      "needs no scope, so a credential that may do nothing still sees why",
    ],
    output: RESULT,
    adrs: ["0078"],
  },
  {
    verb: "hooks",
    args: [{ name: "name", description: "the Hook, as `hooks` in jr2.config.ts names it" }],
    flags: [
      { name: "limit", value: "n", description: "how many lines, newest first (default 50, at most 1000)" },
      ...TARGET_FLAGS,
    ],
    env: TARGET_ENV,
    summary:
      "print a Hook's log: each delivery that jr2 keeps (runs.retain), newest first, and what the door did with it",
    lines: [
      "a line is a handshake, a delivery and its outcome, a repeat (seen), a payload the parse refused (with zod's issues), a request the kind could not read, or a failed follow-up post",
      "needs the Instance token: no scope opens it",
    ],
    output: RESULT,
    adrs: ["0011", "0078"],
  },
  {
    verb: "caller",
    sub: "token",
    args: [{ name: "name", description: "the named Caller token, as `callers.tokens` declares it" }],
    flags: [NAMESPACE_FLAG, CONTEXT_FLAG],
    env: [],
    summary: "print a named Caller token's value, read from its Secret over the kube API",
    lines: ["`jr2 up` makes the value once, for each name that `callers.tokens` declares"],
    output: [{ kind: "value" }],
    adrs: ["0078"],
  },
  {
    verb: "caller",
    sub: "rotate",
    args: [{ name: "name", description: "the named Caller token, as `callers.tokens` declares it" }],
    flags: [NAMESPACE_FLAG, CONTEXT_FLAG],
    env: [],
    summary: "make a new value for a named Caller token; the old value stops working",
    lines: [
      "returns when the Orchestrator has loaded the new digest (about a minute), so the old value is then refused; after 150s it fails, and the old value works until the load",
      "prints no value: `jr2 caller token <name>` prints the new one",
    ],
    output: ACTIVITY,
    adrs: ["0078"],
  },
  {
    verb: "workspace",
    sub: "ls",
    args: [{ name: "run", optional: true, description: "only the Workspaces of this run, or of a prefix of its id" }],
    flags: [JSON_REPORT, NAMESPACE_FLAG, CONTEXT_FLAG],
    env: [],
    summary: "list the Workspaces: handle, name, phase (Lost with its reason), age, and whether a run holds it",
    lines: [
      "reads the Workspace objects over the kube API, with no Orchestrator: kube RBAC is the gate",
      "a handle is <run-prefix>/<workspace path>, or the Workspace object's name",
      "held: the run's Lease marked it (a live run, or one that an Orchestrator crash left); released: its run is over; idle: its shutdown time passed",
    ],
    output: [{ kind: "report" }],
    adrs: ["0009", "0012", "0021"],
  },
  {
    verb: "workspace",
    sub: "shell",
    args: [
      { name: "ws", description: "the Workspace: <run-prefix>/<path>, or its object's name" },
      { name: "-- cmd", optional: true, description: "one command to run in place of a shell" },
    ],
    flags: [
      {
        name: "user",
        description: "a shell in the User Container (`kubectl exec -c user`), which needs a shell in its image",
      },
      NAMESPACE_FLAG,
      CONTEXT_FLAG,
    ],
    env: [],
    summary:
      "a shell in the Workspace as its Agents work: kubectl exec into the sandbox container, where the guest agent's own program sets the env of an Agent's program and becomes the shell, in the Workspace's cwd",
    lines: [
      "it reaches no credential: the Sandbox holds none of jr2's, and each Held secret there is a Stand-in",
      "`jr2 workspace shell <ws> -- git status` runs one command with no terminal: Ctrl-C ends jr2, and the command gets the end of its input but no signal, so one that ignores it (a dev server) runs on",
    ],
    output: ACTIVITY,
    adrs: ["0009", "0037", "0076"],
  },
  {
    verb: "workspace",
    sub: "forward",
    args: [
      { name: "ws", description: "the Workspace: <run-prefix>/<path>, its object's name, or <name>.jr2" },
      { name: "port", description: "the port in the Sandbox pod" },
    ],
    flags: [
      {
        name: "stdio",
        description: "carry one connection on stdin and stdout, for an ssh ProxyCommand",
      },
      NAMESPACE_FLAG,
      CONTEXT_FLAG,
    ],
    env: [],
    summary: "forward a local port to a port in the Workspace's pod; prints 127.0.0.1:<port> and holds it until Ctrl-C",
    lines: [
      "ssh: Host *.jr2 with ProxyCommand jr2 workspace forward %h 2222 --stdio -n <ns>, then ssh <object name>.jr2",
      "there is no Service for the User Container: the forward goes through the kube API",
      "each connection is one kubectl exec -i into the sandbox container, where the guest agent's relay connects to 127.0.0.1:<port>",
    ],
    output: [{ kind: "value" }],
    adrs: ["0005", "0009"],
  },
  {
    verb: "workspace",
    sub: "rm",
    args: [{ name: "ws", description: "the Workspace: <run-prefix>/<path>, or its object's name" }],
    flags: [NAMESPACE_FLAG, CONTEXT_FLAG],
    env: [],
    summary: "remove a Workspace that no run holds (released, or idle past the end its last Lease set), with both pods",
    lines: [
      "refuses the Workspace of a live run: cancel the run first; there is no --force",
      "the object's `shutdownTime` is read on the API server's clock",
    ],
    output: ACTIVITY,
    adrs: ["0009", "0021"],
  },
  {
    verb: "completion",
    args: [{ name: "shell", description: "bash, zsh or fish" }],
    flags: [],
    env: [],
    summary: "print the shell completion script",
    lines: [
      "the script asks this jr2 for each completion, so the verbs and flags are the command table's",
      "it completes Workspace handles, live run ids, Workflow names and a run's Agent slots too; a lookup that takes more than 2 s offers nothing",
      "bash: source <(jr2 completion bash); zsh: source <(jr2 completion zsh); fish: jr2 completion fish | source",
    ],
    output: [{ kind: "value" }],
    adrs: ["0009"],
  },
] as const satisfies readonly Command[];

/** Every verb, in help order. */
export const COMMANDS: readonly Command[] = TABLE;

type Entry = (typeof TABLE)[number];
type NameOf<C> = C extends { readonly verb: infer V extends string; readonly sub: infer S extends string }
  ? `${V} ${S}`
  : C extends { readonly verb: infer V extends string }
    ? V
    : never;
/** The names an entry is looked up by: the verb, or `verb sub` — derived from the table. */
export type CommandName = NameOf<Entry>;
type EntryNamed<C, N> = C extends unknown ? (NameOf<C> extends N ? C : never) : never;

/** The values bag of entry `N`: its flags' names and no other key. Each is `string | boolean`
 * whatever its kind: under `strict: false` a string option given no value is `true`. A flag that can be there more than
 * one time gives a list of those. */
export type FlagValues<N extends CommandName> = {
  [F in EntryNamed<Entry, N>["flags"][number] as F["name"]]?: F extends { multiple: true }
    ? Array<string | boolean>
    : string | boolean;
};

// --- the closing sections ----------------------------------------------------------------------

/** One prose section after the global options. `text` is one paragraph; the renderer wraps it. */
export type Section = { readonly title: string; readonly text: string };

/** The spellings of the verbs that print `kind`, in table order. */
export function printing(kind: OutputKind): string[] {
  return COMMANDS.flatMap((c) => c.output.filter((o) => o.kind === kind).map((o) => o.form ?? nameOf(c)));
}

/** The prose sections after the global options, in order. */
export const SECTIONS: readonly Section[] = [
  {
    title: "run ids",
    text: "any <runId> above may be abbreviated to a unique prefix (4+ chars, git-style); an ambiguous prefix lists the candidates and fails rather than guessing",
  },
  {
    title: "env",
    text: "the Instance's .env is loaded before any verb; a variable already set in the environment wins",
  },
  {
    title: "output",
    text:
      `result verbs (${printing("result").join(", ")}) print one JSON result on stdout and activity on stderr, ` +
      `so \`jr2 run … | jq\` yields the result; report verbs (${printing("report").join(", ")}) print a table or lines on ` +
      `stdout, or their JSON with --json (watch: one JSON line for each status; logs has no --json); activity verbs (${printing("activity").join(", ")}) print activity alone; ` +
      `value verbs (${printing("value").join(", ")}) print one value alone on stdout, for \`$(…)\`, and activity on stderr; ` +
      `a help that is asked for (${GLOBAL.help.map((h) => `jr2 ${h}`).join(", ")}, or --${HELP_FLAG.name} or -${HELP_FLAG.short} after a command) prints on stdout, ` +
      `so \`jr2 help | grep …\` reads it, and the help after a usage error prints on stderr`,
  },
];

export const EXIT_CODES: readonly { readonly code: number; readonly meaning: string }[] = [
  { code: 0, meaning: "ok" },
  { code: 1, meaning: "runtime error" },
  { code: 2, meaning: "usage" },
];

// --- lookup + parse ------------------------------------------------------------------------------

/** `verb` or `verb sub` — the key `CommandName` spells. */
export function nameOf(command: Command): string {
  return command.sub ? `${command.verb} ${command.sub}` : command.verb;
}

export function commandNamed(name: CommandName): Command {
  const found = COMMANDS.find((c) => nameOf(c) === name);
  if (!found) throw new Error(`no command-table entry "${name}"`);
  return found;
}

/** The entries a typed verb dispatches to — one, or every sub-verb of it (`kit`). */
export function commandsFor(verb: string): Command[] {
  return COMMANDS.filter((c) => c.verb === verb || c.aliases?.includes(verb));
}

/** The `parseArgs` options an entry's flags declare — the only options any verb parses with. */
export function optionsOf(command: Command): Record<string, ParseArgsOptionDescriptor> {
  return Object.fromEntries(
    command.flags.map((f) => [
      f.name,
      {
        type: f.value === undefined ? "boolean" : "string",
        ...(f.short ? { short: f.short } : {}),
        ...(f.multiple ? { multiple: true } : {}),
      },
    ]),
  );
}

/** Parse a verb's argv against its entry. `strict: false`, as every verb always has: an unknown flag
 * is ignored, and the verb refuses what it cannot run on. The values are typed by the entry, so a
 * read of a flag the entry does not declare is a type error. */
export function parseCommand<N extends CommandName>(
  name: N,
  args: string[],
): { values: FlagValues<N>; positionals: string[] } {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    strict: false,
    options: optionsOf(commandNamed(name)),
  });
  return { values: values as FlagValues<N>, positionals };
}

/** True when argv asks for a verb's help: `--help` or `-h` as a flag, not as a flag's value or past `--`. */
export function asksForHelp(commands: Command[], args: string[]): boolean {
  const options: Record<string, ParseArgsOptionDescriptor> = Object.assign({}, ...commands.map(optionsOf));
  options[HELP_FLAG.name] = { type: "boolean", short: HELP_FLAG.short };
  const { values } = parseArgs({ args, allowPositionals: true, strict: false, options });
  return values[HELP_FLAG.name] === true;
}

// --- render --------------------------------------------------------------------------------------

/** The help's line width; every line wraps to it. */
const WIDTH = 100;
/** Where the overview's text column starts. */
const COLUMN = 36;
/** Where the global options' and an entry's option text column starts. */
const NARROW = 28;

function flagSpelling(f: Flag, value = f.value === undefined ? undefined : `<${f.value}>`): string {
  const name = f.short ? `-${f.short}` : `--${f.name}`;
  return value === undefined ? name : `${name} ${value}`;
}

function shared(f: Flag): boolean {
  return GLOBAL_OPTIONS.some((g) => g.flag === f);
}

function head(command: Command, aliases: boolean): string {
  return aliases && command.aliases?.length ? [nameOf(command), ...command.aliases].join(" | ") : nameOf(command);
}

/** The synopsis tokens: `verb sub`, then `<arg>` / `[arg]`, then `[--flag <v>]`… — with the shared
 * addressing flags only when `all`, and only a form's flags when given one. */
function tokens(command: Command, opts: { all?: boolean; form?: Form; aliases?: boolean } = {}): string[] {
  const { all = false, form, aliases = false } = opts;
  const args = command.args.map((a) => (a.optional ? `[${a.name}]` : `<${a.name}>`));
  const own = form
    ? form.flags.map((name) => command.flags.find((f) => f.name === name)!)
    : command.flags.filter((f) => !shared(f));
  const flags = [...own, ...(all ? command.flags.filter(shared) : [])].map((f) => {
    const fixed = form?.values?.[f.name];
    const spelled = fixed === undefined ? flagSpelling(f) : flagSpelling(f, fixed);
    const required = f.required || fixed !== undefined || form?.required?.includes(f.name);
    return (required ? spelled : `[${spelled}]`) + (f.multiple ? "..." : "");
  });
  return [head(command, aliases), ...args, ...flags];
}

/** `verb sub <arg> [arg] [--flag <v>]…` — with the shared addressing flags only when `all`. */
export function synopsis(command: Command, all = false): string {
  return tokens(command, { all }).join(" ");
}

/** Lay `words` out after `prefix`, wrapped to `WIDTH`; each further line is indented by `indent`. */
function fill(prefix: string, words: string[], indent: number): string[] {
  const out: string[] = [];
  let line = prefix;
  let bare = true;
  for (const word of words) {
    if (!bare && line.length + 1 + word.length > WIDTH) {
      out.push(line);
      line = " ".repeat(indent) + word;
    } else {
      line = bare ? line + word : `${line} ${word}`;
    }
    bare = false;
  }
  out.push(line);
  return out;
}

/** Word-wrap `text` to `WIDTH`, each line indented by `indent` spaces. */
function wrap(text: string, indent: number): string[] {
  return fill(" ".repeat(indent), text.split(" "), indent);
}

/** `usage: jr2 <synopsis>` for each form of the entry (one when it has none), wrapped with a hanging
 * indent under the synopsis. */
function usageLines(command: Command): string[] {
  const forms: (Form | undefined)[] = command.forms?.length ? [...command.forms] : [undefined];
  return forms.flatMap((form, i) => {
    const prefix = i === 0 ? "usage: jr2 " : "       jr2 ";
    const [first, ...rest] = tokens(command, { all: true, form });
    return fill(prefix, [first!, ...rest], prefix.length + first!.length + 1);
  });
}

/** The usage a verb prints on a usage error. */
export function usageLine(name: CommandName): string {
  return usageLines(commandNamed(name)).join("\n");
}

function adrs(list: readonly string[]): string {
  return list.length ? ` (${list.map((n) => `ADR-${n}`).join(", ")})` : "";
}

/** Two columns: `left` at 2, the wrapped `text` paragraphs at `column` — on the same line when it fits. */
function row(left: string, texts: readonly string[], column: number): string[] {
  const body = texts.flatMap((t) => wrap(t, column));
  const first = `  ${left}`;
  if (first.length + 2 <= column && body.length) return [first.padEnd(column) + body[0]!.trimStart(), ...body.slice(1)];
  return [first, ...body];
}

/** The overview rows of one entry: one per form, or one with the summary and its paragraphs. */
function overview(command: Command): string[] {
  if (command.forms?.length) {
    return command.forms.flatMap((form, i) =>
      row(
        tokens(command, { form, aliases: true }).join(" "),
        [form.summary + (i === 0 ? adrs(command.adrs) : "")],
        COLUMN,
      ),
    );
  }
  return row(
    tokens(command, { aliases: true }).join(" "),
    [command.summary + adrs(command.adrs), ...command.lines],
    COLUMN,
  );
}

/** The verbs whose entries take `option` — the global section's computed "taken by". */
function takenBy(option: GlobalOption): string[] {
  return COMMANDS.filter(
    (c) => (option.flag && c.flags.includes(option.flag)) || (option.env && c.env.includes(option.env)),
  ).map(nameOf);
}

function globalSpelling(option: GlobalOption): string {
  const flag = option.flag
    ? `${option.flag.short ? `-${option.flag.short}/` : ""}--${option.flag.name} <${option.flag.value}>`
    : undefined;
  return [flag, option.env?.name].filter(Boolean).join(" / ");
}

/** `jr2 --help`: the whole table. */
export function renderHelp(): string {
  const lines = [
    `jr2 — ${GLOBAL.summary}${adrs(GLOBAL.adrs)}`,
    "",
    `usage: jr2 <command> [args]        (jr2 <command> --${HELP_FLAG.name} | -${HELP_FLAG.short}: that command alone;`,
    `                                    jr2 ${GLOBAL.help.join(" | ")}: this help)`,
    "",
    ...COMMANDS.flatMap(overview),
    "",
    `global — ${GLOBAL.addressing.summary}${adrs(GLOBAL.addressing.adrs)}:`,
    ...GLOBAL_OPTIONS.flatMap((g) => row(globalSpelling(g), [g.description, `(${takenBy(g).join(", ")})`], NARROW)),
  ];
  for (const s of SECTIONS) {
    const label = `${s.title}: `;
    lines.push("", ...fill(label, s.text.split(" "), label.length));
  }
  lines.push("", `exit codes: ${EXIT_CODES.map((e) => `${e.code} ${e.meaning}`).join(", ")}`);
  return lines.join("\n");
}

/** `jr2 <verb> --help`: one entry, every flag and env var named. */
export function renderCommand(command: Command): string {
  const lines = [...usageLines(command), "", ...wrap(command.summary + adrs(command.adrs), 2)];
  for (const l of command.lines) lines.push(...wrap(l, 2));
  for (const form of command.forms ?? [])
    lines.push(...wrap(`${tokens(command, { form }).join(" ")}: ${form.summary}`, 2));
  if (command.aliases?.length) lines.push(...wrap(`also: ${command.aliases.map((a) => `jr2 ${a}`).join(", ")}`, 2));
  if (command.args.length) {
    lines.push("", "arguments:");
    for (const a of command.args)
      lines.push(...row(a.optional ? `[${a.name}]` : `<${a.name}>`, [a.description], NARROW));
  }
  if (command.flags.length) {
    lines.push("", "options:");
    for (const f of command.flags) {
      const spelling = `${f.short ? `-${f.short}, ` : ""}--${f.name}${f.value === undefined ? "" : ` <${f.value}>`}`;
      lines.push(...row(spelling, [f.description], NARROW));
    }
  }
  if (command.env.length) {
    lines.push("", "env:");
    for (const e of command.env) lines.push(...row(e.name, [e.description], NARROW));
  }
  return lines.join("\n");
}
