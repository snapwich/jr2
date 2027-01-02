// The Harness in a Custodian (ADR-0058, ADR-0076, ADR-0084): the composition that `main.ts` runs
// when `JR2_PLACEMENT` is set. The Harness is a container of the Sandbox's Custodian pod, outside
// the Sandbox. So:
//   - it runs no memory guard of its own: each program of an
//     Agent runs in the Sandbox, through the guest agent, and the guest agent's guard sends its
//     kills on the connection (ADR-0061);
//   - the Agents' env comes from the guest agent's `env` op, as data of the Sandbox;
//   - the Briefing's CPUs and Size are the Sandbox's, from `JR2_SANDBOX_CPUS` and
//     `JR2_SANDBOX_MEMORY`: the Harness's own cgroup is its Custodian's (ADR-0060);
//   - each wire to the Orchestrator is mutual TLS with the Harness's own key, which it makes at its
//     first start and keeps in `JR2_KEY_DIR` (`custodian-wire.ts`). No bearer and no control
//     Stand-in.
// The Instance Harness (`JR2_PLACEMENT=instance`, ADR-0031) has no Sandbox and no guest agent: it
// admits Menu-only Agents, on the same wire, with a key that `jr2 up` gives it.
//
// The order of the start: the key, then `GET :8080/keys` (the operator reads the key before it
// writes the Sandbox's template, so the guest agent can pin it), then the guest agent's
// connection, then the Orchestrator's listener on 8443. `/healthz` says 204 from then on.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { harnessServer } from "./app.ts";
import { attacher, CUSTODIAN_ATTACH_PATHS } from "../repo/attach.ts";
import { custodianCutPaths } from "../repo/cut.ts";
import {
  fetchesReaderOf,
  GRANTED_SECRETS_ENV,
  heldStandIns,
  proxyLoopbackOf,
  sandboxStandIns,
} from "../provider/proxy-reach.ts";
import {
  CONVERSATIONS_DIR,
  frameExistsIn,
  grantedOf,
  guestChildPolicy,
  makeOutputDir,
  isReservedEnv,
  useOutputDir,
  type ChildPolicy,
} from "../guest/children.ts";
import { syncer } from "../repo/sync.ts";
import { bundleHandoff } from "../handoff/handoff-bundle.ts";
import { landingOf } from "../handoff/handoff-land.ts";
import { sandboxSeatFacts, standingBriefing } from "../turn/briefing.ts";
import { admissionFault, modelsFor } from "../provider/provider.ts";
import { writeTitle } from "../provider/title.ts";
import { guestAdmissionFault } from "../claude-code/guest-admission.ts";
import { McpHost } from "../mcp/mcp.ts";
import { loadHarnessSpec, mcpAdmissionFault } from "../wire/spec.ts";
import { runSubmissionFor } from "../turn/turn.ts";
import { bySubmissionDefinition } from "../turn/conversation.ts";
import { runClaudeCodeSubmissionFor } from "../claude-code/claude-turn.ts";
import { guestTurnsAt, withdrawLeftTokens } from "../claude-code/guest-turns.ts";
import { refusalsReaderOf, WorkspaceReports } from "./workspace-report.ts";
import { contextScopeOf } from "../turn/project-context.ts";
import { OutputFolder } from "../tools/output-folder.ts";
import { keepSendOver } from "../turn/keep.ts";
import { ExecCalls } from "../guest/exec-calls.ts";
import { GuestListener, GuestTransport } from "../guest/guest-listener.ts";
import { logLine, type LogPair } from "@jr2/agent-protocol/log-line";
import {
  custodianEnvOf,
  custodianPortsOf,
  keptKey,
  orchestratorReach,
  serveHealth,
  serveKeys,
  serveOrchestrator,
  type CustodianEnv,
  type CustodianPorts,
} from "./custodian-wire.ts";
import type { KeyCert } from "@jr2/agent-protocol/key-cert";
import { INSTANCE_PLACEMENT, type TitleRequest } from "@jr2/agent-protocol/wire";

process.title = "jr2-harness";

const said = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** A start that cannot serve: said in the log (`jr2.harness action=refuse`, with `facts`, the
 * error and `msg`) and in the container's termination message (`what: error`; `what` is `msg`
 * unless given), then exit 1. */
function refuse(msg: string | undefined, err?: unknown, facts: readonly LogPair[] = [], what = msg): never {
  const error = err === undefined ? undefined : said(err);
  console.error(logLine("harness", [["action", "refuse"], ...facts, ["error", error], ["msg", msg]]));
  try {
    writeFileSync("/dev/termination-log", [what, error].filter((t) => t !== undefined).join(": "));
  } catch {
    // Not in a pod.
  }
  process.exit(1);
}

let cenv: CustodianEnv;
let ports: CustodianPorts;
try {
  cenv = custodianEnvOf(process.env)!;
  ports = custodianPortsOf(process.env);
} catch (err) {
  refuse(undefined, err);
}
const menuOnly = cenv.placement === INSTANCE_PLACEMENT;

// The key (ADR-0058): made at the first start and kept, or given (the Instance Harness).
let own: KeyCert;
try {
  own = keptKey(cenv.keyDir, { make: !menuOnly });
} catch (err) {
  refuse("the Harness has no key", err);
}
console.error(
  logLine("harness", [
    ["action", "start"],
    ["placement", cenv.placement],
    ["key", own.publicKey],
  ]),
);

let ready = false;
const keysServed = await serveKeys(own.publicKey, { port: ports.keys }).catch((err: unknown) =>
  refuse("cannot serve the public key", err, [["port", ports.keys]], `cannot serve the public key on :${ports.keys}`),
);
console.error(
  logLine("harness", [
    ["action", "serve"],
    ["listener", "keys"],
    ["route", "/keys"],
    ["port", keysServed.address.port],
  ]),
);
const healthServed = await serveHealth(() => ready, { port: ports.health }).catch((err: unknown) =>
  refuse("cannot serve /healthz on loopback", err),
);
console.error(
  logLine("harness", [
    ["action", "serve"],
    ["listener", "health"],
    ["route", "/healthz"],
    ["host", "127.0.0.1"],
    ["port", healthServed.address.port],
  ]),
);

const harness = loadHarnessSpec(process.env);
let loopback: string;
try {
  loopback = proxyLoopbackOf(process.env);
} catch (err) {
  refuse(undefined, err);
}
// Every held secret's Stand-in (ADR-0059): `jr2-held-<NAME>` for each name of JR2_HELD_SECRETS. A
// Stand-in is not a secret, so the Harness reads no file for it. The engine gets a model key's in
// this process; the Sandbox's own env holds the ones its `workspace()` grants.
let standIns: Map<string, string>;
try {
  standIns = heldStandIns(process.env);
} catch (err) {
  refuse(undefined, err);
}
for (const [name, value] of standIns) {
  if (isReservedEnv(name)) {
    refuse(
      `the held secret ${name} names a variable that is jr2's own (the Sandbox's env, the trust, the proxy, a loader such as LD_PRELOAD) — rename it (ADR-0059)`,
      undefined,
      [["secret", name]],
    );
  }
  process.env[name] = value;
}
// Each model call goes to `proxy` on the loopback, at its provider's target (ADR-0059).
const models = modelsFor(harness, process.env, { loopback });
const conversationsDir = process.env.JR2_CONVERSATIONS_DIR ?? CONVERSATIONS_DIR;

// The guest agent (ADR-0084): it dials this listener, pins the key above and gives its value. Its
// first connection answers the `env` op, so the domain waits for it.
let children: ChildPolicy | undefined;
let outputDir: string | undefined;
// `proxy`'s loopback route for the Turns of a guest harness (ADR-0086).
const guestTurns = guestTurnsAt(loopback);
if (!menuOnly) {
  // First, before the wait for the guest agent: `proxy` withdraws each token that it holds, so the
  // token of a Turn that a restart of this container cut does not stay live (W2b). Only a Sandbox's
  // Harness runs a guest harness.
  await withdrawLeftTokens(guestTurns, (line) => console.error(line));
  const listener = new GuestListener({
    keyPem: own.keyPem,
    certPem: own.certPem,
    value: cenv.guestValue!,
    host: "0.0.0.0",
    port: ports.guest,
    log: (line) => console.error(line),
  });
  const guestAt = await listener.listening.catch((err: unknown) =>
    refuse(
      "cannot listen for the guest agent",
      err,
      [["port", ports.guest]],
      `cannot listen for the guest agent on :${ports.guest}`,
    ),
  );
  console.error(
    logLine("harness", [
      ["action", "wait"],
      ["listener", "guest-agent"],
      ["port", guestAt.port],
      ["msg", "waiting for the guest agent (ADR-0084)"],
    ]),
  );
  try {
    children = await guestChildPolicy({
      transport: new GuestTransport(listener),
      standIns: sandboxStandIns(process.env),
      granted: grantedOf(process.env[GRANTED_SECRETS_ENV]),
      log: (line) => console.error(line),
    });
  } catch (err) {
    refuse("the guest agent did not give its env", err);
  }
  // pi's `bash` writes a long output in this process's TMPDIR before jr2 copies it into the
  // Sandbox's TMPDIR: a folder of this container alone.
  outputDir = join(mkdtempSync(join(tmpdir(), "jr2-harness-")), "output");
  try {
    makeOutputDir(outputDir);
    useOutputDir(outputDir);
  } catch (err) {
    refuse(undefined, err);
  }
}

// git's default identity for the Agents is not the Harness's to set (ADR-0037): the guest agent
// sets `GIT_CONFIG_SYSTEM` to `/opt/jr2/etc/gitconfig` for each program that it starts, by its own
// rules, so the Harness writes no gitconfig and adds no variable for it.

// The guest agent's guard is the one guard (ADR-0061); the Instance Harness has none.
const guard = children?.memoryKills;
// The Briefing's standing part: the Sandbox's CPUs and Size, from the env, never this cgroup.
const standing = standingBriefing(menuOnly ? {} : sandboxSeatFacts(process.env));
const output = outputDir !== undefined ? new OutputFolder(outputDir) : undefined;
const projectContext = { scope: contextScopeOf(process.env.JR2_PROJECT_CONTEXT) };

// The Harness's calls for an Agent go to the Orchestrator's listener for Harnesses, with this key.
const menu = orchestratorReach({
  own,
  orchestratorKey: cenv.orchestratorKey,
  orchestratorAddr: cenv.orchestratorAddr,
  placement: cenv.placement,
});

const mcpHost = new McpHost({ servers: harness.mcp ?? {}, standIns, loopback, ...(children ? { children } : {}) });
const conversationKey = (agentName: string, instanceId: string) =>
  `${encodeURIComponent(agentName)}/${encodeURIComponent(instanceId)}`;
// `proxy` on the pod's loopback (ADR-0053, ADR-0059): a cut reads there what the Instance's cache
// said of its fetch. The attach and the cut clone and fetch over the Sandbox's network, with no
// program of jr2's in the Sandbox.
const landing = children ? landingOf(children, "/work", custodianCutPaths(fetchesReaderOf(loopback))) : undefined;
// The Workspace's figures (ADR-0087): the guard's peak and `proxy`'s counts. The Instance Harness
// holds no Workspace, so it has none.
const reports = menuOnly
  ? undefined
  : new WorkspaceReports({
      peak: () => guard?.peak(),
      refusals: refusalsReaderOf(loopback),
      log: (line) => console.error(line),
    });
const harnessWire = harnessServer({
  // Each Submission runs on the Turn that its definition names (ADR-0086): pi's in this Harness, or
  // a guest harness's in the Sandbox. The Instance Harness admits no guest harness (`checkAdmission`).
  runSubmissionFor: (seat) => {
    const mcp = {
      conversation: mcpHost.conversation(conversationKey(seat.agentName, seat.instanceId), seat.mcpTools),
      servers: harness,
    };
    return bySubmissionDefinition({
      inHarness: () =>
        runSubmissionFor({
          models,
          menu,
          ...(guard ? { guard } : {}),
          standing,
          ...(children && output ? { children, output } : {}),
          projectContext,
          mcp,
          ...seat,
        }),
      guestHarness: () => {
        if (!children) throw new Error("the Instance Harness has no Sandbox, so it runs no guest harness (ADR-0086)");
        return runClaudeCodeSubmissionFor({ models, menu, children, guestTurns, standing, mcp, ...seat });
      },
    });
  },
  conversationFreed: (agentName, instanceId) => void mcpHost.end(conversationKey(agentName, instanceId)),
  ...(guard ? { memoryKills: (listener) => guard.onKill(listener), memoryTold: (teller) => guard.onTold(teller) } : {}),
  ...(reports ? { report: reports } : {}),
  ...(children && landing
    ? {
        attach: attacher({
          children,
          paths: { ...CUSTODIAN_ATTACH_PATHS, fetches: fetchesReaderOf(loopback) },
          log: (line) => console.error(line),
        }),
        sync: syncer({ children }),
        handoff: (req) => bundleHandoff(children!, req),
        land: (id, body) => landing.land(id, body),
        execs: landing.execs,
        calls: new ExecCalls({ children }),
      }
    : {}),
  checkAdmission: (resolved) =>
    admissionFault(models, resolved) ??
    guestAdmissionFault(models, resolved, children !== undefined) ??
    mcpAdmissionFault(resolved, harness, children !== undefined),
  frameExists: frameExistsIn(children),
  ...(menuOnly
    ? {
        menuOnly: true,
        checkTitle: (model: string) => admissionFault(models, { model }),
        // The cost of a title is in no run's Usage (ADR-0087), so this line says it. The title is the
        // run's data, and is not in the log.
        title: async (ask: TitleRequest) => {
          const { title, answer } = await writeTitle(models, ask);
          console.error(
            logLine("harness", [
              ["action", "title"],
              ["workflow", ask.workflow],
              ["model", ask.model],
              ["input", answer.usage.input + answer.usage.cacheRead + answer.usage.cacheWrite],
              ["output", answer.usage.output],
              ["cost", answer.usage.cost.total],
            ]),
          );
          return title;
        },
      }
    : {}),
  // The gate is the TLS of 8443 (ADR-0058): a request reaches this app only on a connection that
  // proved the Orchestrator's key.
  keepSend: keepSendOver(menu),
  ...(conversationsDir !== "" ? { conversationsDir } : {}),
});

const served = await serveOrchestrator({
  own,
  orchestratorKey: cenv.orchestratorKey,
  port: ports.orchestrator,
  fetch: (request) => harnessWire.app.fetch(request),
}).catch((err: unknown) =>
  refuse(
    "cannot serve the Orchestrator",
    err,
    [["port", ports.orchestrator]],
    `cannot serve the Orchestrator on :${ports.orchestrator}`,
  ),
);
ready = true;
console.log(
  logLine("harness", [
    ["action", "ready"],
    ["listener", "orchestrator"],
    ["port", served.address.port],
    ["tls", "mutual"],
  ]),
);

// A rollout drains Turns (ADR-0031): the first signal stops admitting and exits 0 once every
// admitted Submission has settled. A second is someone who will not wait.
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (stopping) process.exit(0);
    stopping = true;
    ready = false;
    console.log(
      logLine("harness", [
        ["action", "drain"],
        ["signal", signal],
        ["msg", "admitting nothing, settling what it holds"],
      ]),
    );
    children?.spawner.drain();
    void harnessWire
      .drain()
      .then(() => served.close())
      .then(() => process.exit(0));
  });
}
