// The Harness in a Custodian (ADR-0058, ADR-0076, ADR-0084): the composition that `main.ts` runs
// when `JR2_PLACEMENT` is set. The Harness is a container of the Sandbox's Custodian pod, outside
// the Sandbox. So:
//   - it runs no Landlock probe, no confiner and no memory guard of its own: each program of an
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
import { attacher, CUSTODIAN_ATTACH_PATHS } from "./attach.ts";
import { custodianCutPaths } from "./cut.ts";
import { fetchesReaderOf, heldStandIns, proxyLoopbackOf } from "./proxy-reach.ts";
import {
  CONVERSATIONS_DIR,
  frameExistsIn,
  grantedOf,
  guestChildPolicy,
  makeOutputDir,
  RESERVED_ENV,
  runIn,
  useOutputDir,
  type ChildPolicy,
} from "./children.ts";
import { syncer } from "./sync.ts";
import { bundleHandoff } from "./handoff-bundle.ts";
import { landingOf } from "./handoff-land.ts";
import { sandboxSeatFacts, standingBriefing } from "./briefing.ts";
import { admissionFault, modelsFor } from "./provider.ts";
import { McpHost } from "./mcp.ts";
import { loadHarnessSpec, mcpAdmissionFault } from "./spec.ts";
import {
  DEFAULT_IDENTITY_TEXT,
  defaultGitIdentity,
  imageSystemGitConfigBy,
  oldGitWarningBy,
  WORK_GITCONFIG,
} from "./startup.ts";
import { runSubmissionFor } from "./turn.ts";
import { contextScopeOf } from "./project-context.ts";
import { OutputFolder } from "./output-folder.ts";
import { keepSendOver } from "./keep.ts";
import { GuestListener, GuestTransport } from "./guest-listener.ts";
import {
  custodianEnvOf,
  custodianPortsOf,
  INSTANCE_PLACEMENT,
  keptKey,
  orchestratorReach,
  serveHealth,
  serveKeys,
  serveOrchestrator,
  type CustodianEnv,
  type CustodianPorts,
} from "./custodian-wire.ts";
import type { KeyCert } from "./key-cert.ts";

process.title = "jr2-harness";

/** A start that cannot serve: said in the log and in the container's termination message, then
 * exit 1. */
function refuse(line: string): never {
  console.error(`jr2 harness: ${line}`);
  try {
    writeFileSync("/dev/termination-log", line);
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
  refuse(err instanceof Error ? err.message : String(err));
}
const menuOnly = cenv.placement === INSTANCE_PLACEMENT;

// The key (ADR-0058): made at the first start and kept, or given (the Instance Harness).
let own: KeyCert;
try {
  own = keptKey(cenv.keyDir, { make: !menuOnly });
} catch (err) {
  refuse(`the Harness has no key: ${err instanceof Error ? err.message : String(err)}`);
}
console.error(`jr2 harness: placement ${cenv.placement}, key ${own.publicKey} (ADR-0058)`);

let ready = false;
const keysServed = await serveKeys(own.publicKey, { port: ports.keys }).catch((err: unknown) =>
  refuse(`cannot serve the public key on :${ports.keys}: ${err instanceof Error ? err.message : String(err)}`),
);
console.error(`jr2 harness: GET /keys on :${keysServed.address.port}`);
const healthServed = await serveHealth(() => ready, { port: ports.health }).catch((err: unknown) =>
  refuse(`cannot serve /healthz on loopback: ${err instanceof Error ? err.message : String(err)}`),
);
console.error(`jr2 harness: /healthz on 127.0.0.1:${healthServed.address.port}`);

const harness = loadHarnessSpec(process.env);
let loopback: string;
try {
  loopback = proxyLoopbackOf(process.env);
} catch (err) {
  refuse(err instanceof Error ? err.message : String(err));
}
// Every held secret's Stand-in (ADR-0059): `jr2-held-<NAME>` for each name of JR2_HELD_SECRETS. A
// Stand-in is not a secret, so the Harness reads no file for it. The engine gets a model key's in
// this process; the Sandbox's own env holds the ones its `workspace()` grants.
let standIns: Map<string, string>;
try {
  standIns = heldStandIns(process.env);
} catch (err) {
  refuse(err instanceof Error ? err.message : String(err));
}
for (const [name, value] of standIns) {
  if (RESERVED_ENV.includes(name)) {
    refuse(
      `the held secret ${name} names a variable of the Harness's own env (PATH, HOME, the proxy) — rename it (ADR-0059)`,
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
if (!menuOnly) {
  const listener = new GuestListener({
    keyPem: own.keyPem,
    certPem: own.certPem,
    value: cenv.guestValue!,
    host: "0.0.0.0",
    port: ports.guest,
    log: (line) => console.error(line),
  });
  const guestAt = await listener.listening.catch((err: unknown) =>
    refuse(`cannot listen for the guest agent on :${ports.guest}: ${err instanceof Error ? err.message : String(err)}`),
  );
  console.error(`jr2 harness: waiting for the guest agent on :${guestAt.port} (ADR-0084)`);
  try {
    children = await guestChildPolicy({
      transport: new GuestTransport(listener),
      standIns,
      control: undefined,
      granted: grantedOf(process.env.JR2_GRANTED_SECRETS),
      log: (line) => console.error(line),
    });
  } catch (err) {
    refuse(`the guest agent did not give its env: ${err instanceof Error ? err.message : String(err)}`);
  }
  // pi's `bash` writes a long output in this process's TMPDIR before jr2 copies it into the
  // Sandbox's TMPDIR: a folder of this container alone.
  outputDir = join(mkdtempSync(join(tmpdir(), "jr2-harness-")), "output");
  try {
    makeOutputDir(outputDir);
    useOutputDir(outputDir);
  } catch (err) {
    refuse(err instanceof Error ? err.message : String(err));
  }
}

// git's default identity for the Agents (startup.ts): the Sandbox's git says which system file it
// reads. No gitconfig of jr2's is in the Sandbox's `/opt/jr2` (ADR-0037): when the identity is
// needed, the Harness writes its file in `/work/.jr2/` through the guest agent. Its answer sets
// only the Agents' env.
if (children) {
  const domain = children;
  const domainGit = async (args: string[]) => {
    const r = await runIn(domain, ["git", ...args], { cwd: "/", timeoutMs: 10_000 });
    return { code: r.code, stdout: r.stdout };
  };
  const systemFile = await imageSystemGitConfigBy(domainGit);
  const env: Record<string, string | undefined> = { ...domain.env };
  const identityFile = `/work/${WORK_GITCONFIG}`;
  const wrote = async (): Promise<boolean> => {
    try {
      await domain.spawner.mkdir("/work", WORK_GITCONFIG.split("/")[0]!);
      await domain.spawner.remove("/work", `${WORK_GITCONFIG}.tmp`).catch(() => {});
      await domain.spawner.writeFile("/work", `${WORK_GITCONFIG}.tmp`, DEFAULT_IDENTITY_TEXT, { mode: 0o644 });
      await domain.spawner.rename("/work", `${WORK_GITCONFIG}.tmp`, WORK_GITCONFIG);
      return true;
    } catch (err) {
      console.error(`jr2 harness: no default git identity: ${identityFile}: ${(err as Error).message}`);
      return false;
    }
  };
  const needed =
    env.GIT_CONFIG_SYSTEM === undefined && env.GIT_CONFIG_NOSYSTEM === undefined && systemFile !== undefined;
  const configThere = needed ? await wrote() : false;
  defaultGitIdentity(
    env,
    identityFile,
    () => systemFile,
    () => configThere,
  );
  const gitConfigSystem = env.GIT_CONFIG_SYSTEM;
  if (gitConfigSystem !== undefined && domain.env.GIT_CONFIG_SYSTEM === undefined) {
    children = { ...domain, env: { ...domain.env, GIT_CONFIG_SYSTEM: gitConfigSystem } };
  }
  const oldGit = await oldGitWarningBy(domainGit);
  if (oldGit !== undefined) console.error(`jr2 harness: warning: ${oldGit}`);
}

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
const harnessWire = harnessServer({
  runSubmissionFor: (seat) =>
    runSubmissionFor({
      models,
      menu,
      ...(guard ? { guard } : {}),
      standing,
      ...(children && output ? { children, output } : {}),
      projectContext,
      mcp: {
        conversation: mcpHost.conversation(conversationKey(seat.agentName, seat.instanceId), seat.mcpTools),
        servers: harness,
      },
      ...seat,
    }),
  conversationFreed: (agentName, instanceId) => void mcpHost.end(conversationKey(agentName, instanceId)),
  ...(guard ? { memoryKills: (listener) => guard.onKill(listener), memoryTold: (teller) => guard.onTold(teller) } : {}),
  ...(children && landing
    ? {
        attach: attacher({ children, paths: CUSTODIAN_ATTACH_PATHS, log: (line) => console.error(line) }),
        sync: syncer({ children }),
        handoff: (req) => bundleHandoff(children!, req),
        land: (id, body) => landing.land(id, body),
        execs: landing.execs,
      }
    : {}),
  checkAdmission: (resolved) =>
    admissionFault(models, resolved) ?? mcpAdmissionFault(resolved, harness, children !== undefined),
  frameExists: frameExistsIn(children),
  ...(menuOnly ? { menuOnly: true } : {}),
  // The gate is the TLS of 8443 (ADR-0058): a request reaches this app only on a connection that
  // proved the Orchestrator's key, so the app checks no bearer.
  checkBearer: () => true,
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
    `cannot serve the Orchestrator on :${ports.orchestrator}: ${err instanceof Error ? err.message : String(err)}`,
  ),
);
ready = true;
console.log(`jr2 harness serving the Orchestrator on :${served.address.port} (mutual TLS, ADR-0058)`);

// A rollout drains Turns (ADR-0031): the first signal stops admitting and exits 0 once every
// admitted Submission has settled. A second is someone who will not wait.
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (stopping) process.exit(0);
    stopping = true;
    ready = false;
    console.log(`jr2 harness draining on ${signal}: admitting nothing, settling what it holds`);
    void harnessWire
      .drain()
      .then(() => served.close())
      .then(() => process.exit(0));
  });
}
