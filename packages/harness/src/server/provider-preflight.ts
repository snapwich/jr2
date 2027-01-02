// The provider preflight's check (ADR-0019, ADR-0059): `jr2 up` runs this file in the stock
// Harness image, in the check pod beside a Custodian, with the Harness container's env — the
// harness config, `harness.env` and `harness.envFrom`, a Stand-in for each held model key, and
// `proxy`'s loopback. So each model resolves and is called as a Turn calls it: pi's catalog and
// its api, the `harness.catalog` gateway, and the Custodian that swaps the key in toward the bound
// host. The key itself never reaches this process.
//
// The argv is the model specifiers to check, each one in turn, then `--level` and the thinking levels
// that the Agents' definitions have, each one `<level>:<specifier>`, then `--guest` and the guest
// harnesses to resolve (ADR-0086), then `--mcp` and the remote MCP servers to list (ADR-0079), each
// one in turn. A guest harness is `{"model":…,"extraModels":…}`: the check resolves its models with
// `guestModelsFor`, against this Harness's catalog, as a Turn does, and checks each model that the
// argv did not name. Its refusal is a `fault`, and the converge fails. A model whose own check does not
// fail is then called at each of its levels: an endpoint can refuse one level and take the others.
// Two lines per model, per level and per server on stdout (`preflight-line.ts`): a start, then a verdict, which `jr2 up` reads as they come. A server's
// verdict is its tool list: `jr2 up` holds the allowlists, and compares. The server's url and the
// name of its secret come from the harness config's `mcp`, as a Turn's do; the bearer is the
// Stand-in of that secret, in env, which the Custodian swaps for the value. The exit is 1 when any
// model's or server's verdict is `fault`.

import { guestCatalogOf, guestModelsFor } from "../claude-code/guest-models.ts";
import { listMcpTools, mcpListTarget } from "../mcp/mcp-list.ts";
import {
  guestPreflightLine,
  mcpPreflightLine,
  mcpPreflightStart,
  PREFLIGHT_GUEST_ARG,
  PREFLIGHT_LEVEL_ARG,
  PREFLIGHT_MCP_ARG,
  PREFLIGHT_MCP_BUDGET_SECONDS,
  PREFLIGHT_MODEL_BUDGET_SECONDS,
  preflightLine,
  preflightStart,
  type GuestPreflightVerdict,
  type McpPreflightVerdict,
  type PreflightVerdict,
} from "../provider/preflight-line.ts";
import { modelsFor, checkModel, resolveModel } from "../provider/provider.ts";
import { PROXY_LOOPBACK_ENV, proxyLoopbackOf } from "../provider/proxy-reach.ts";
import { definitionFault, loadHarnessSpec, type HarnessSpec } from "../wire/spec.ts";
import type { GuestHarnessSpec, ThinkingLevel } from "@jr2/agent-protocol/wire";

/** Each model's whole budget (`PREFLIGHT_MODEL_BUDGET_SECONDS`): past it the model is a fault, and
 * the next model has its own budget, so one slow model never uses the time of the others. */
const MODEL_BUDGET_MS = PREFLIGHT_MODEL_BUDGET_SECONDS * 1000;

const argv = process.argv.slice(2);
const cut = argv.indexOf(PREFLIGHT_MCP_ARG);
const before = cut < 0 ? argv : argv.slice(0, cut);
const servers = cut < 0 ? [] : argv.slice(cut + 1);
const guestCut = before.indexOf(PREFLIGHT_GUEST_ARG);
const named = guestCut < 0 ? before : before.slice(0, guestCut);
const levelCut = named.indexOf(PREFLIGHT_LEVEL_ARG);
const specifiers = levelCut < 0 ? named : named.slice(0, levelCut);
// A level has no `:`, and a specifier can have one (`ollama/qwen3:8b`): the first one is the cut.
const levels = (levelCut < 0 ? [] : named.slice(levelCut + 1)).map((word) => {
  const at = word.indexOf(":");
  return { level: word.slice(0, at) as ThinkingLevel, specifier: word.slice(at + 1) };
});
const guests = guestCut < 0 ? [] : before.slice(guestCut + 1);
const said = (err: unknown) => (err instanceof Error ? err.message : String(err));

// The registry is built from the harness config before any check: a config this Harness cannot
// run (an api it does not speak, a catalog id pi does not have) is each model's fault, in words,
// not a stack trace that the reader cannot tell from a crash.
let spec: HarnessSpec | undefined;
let models: ReturnType<typeof modelsFor> | undefined;
let refused: string | undefined;
try {
  spec = loadHarnessSpec(process.env);
  // A check pod made as a Custodian is made names `proxy`'s loopback: each model is then called
  // there, at its provider's target, as a Harness in a Custodian calls it (ADR-0059).
  models = modelsFor(
    spec,
    process.env,
    process.env[PROXY_LOOPBACK_ENV] ? { loopback: proxyLoopbackOf(process.env) } : {},
  );
} catch (err) {
  refused = `the Harness cannot run this config: ${said(err)}`;
}
let failed = false;
// Each guest harness first (ADR-0086): its models come from pi's catalog, as a Turn's do, and each
// model that the argv did not name joins the models to check, once.
const toCheck = [...specifiers];
for (const [i, word] of guests.entries()) {
  const verdict = models ? guestVerdict(models, word) : ({ kind: "fault", reason: refused! } as const);
  console.log(guestPreflightLine(i + 1, verdict));
  if (verdict.kind === "fault") {
    failed = true;
    continue;
  }
  for (const model of verdict.models) if (!toCheck.includes(model)) toCheck.push(model);
}
for (const specifier of toCheck) {
  // A level of a model that fails with none would fail for the same cause, and say it again.
  if (!(await checkOne(specifier))) continue;
  for (const l of levels) if (l.specifier === specifier) await checkOne(specifier, l.level);
}
for (const name of servers) {
  console.log(mcpPreflightStart(name));
  const verdict = await checkMcpServer(name);
  console.log(mcpPreflightLine(name, verdict));
  if (verdict.kind === "fault") failed = true;
}
process.exitCode = failed ? 1 : 0;

/** One model's check, at `level` when there is one, with its two lines. False when it is a fault. */
async function checkOne(specifier: string, level?: ThinkingLevel): Promise<boolean> {
  console.log(preflightStart(specifier, level));
  let verdict: PreflightVerdict;
  if (!models) {
    verdict = { kind: "fault", reason: refused! };
  } else {
    const budget = AbortSignal.timeout(MODEL_BUDGET_MS);
    verdict = await checkModel(models, specifier, {
      signal: budget,
      ...(level !== undefined ? { thinkingLevel: level } : {}),
    }).catch((err: unknown): PreflightVerdict => ({ kind: "fault", reason: said(err) }));
    if (budget.aborted && verdict.kind === "fault") {
      verdict = { kind: "fault", reason: `no verdict in ${MODEL_BUDGET_MS / 1000} s, the model's whole time` };
    }
  }
  console.log(preflightLine(specifier, verdict, level));
  if (verdict.kind === "fault") failed = true;
  return verdict.kind !== "fault";
}

/** One server's listing, with the Stand-in of its secret, as a Turn calls it: through `proxy`'s
 * loopback in a check pod made as a Custodian is made (ADR-0059), else through this pod's proxy. */
async function checkMcpServer(name: string): Promise<McpPreflightVerdict> {
  if (!spec) return { kind: "fault", reason: refused! };
  const server = Object.hasOwn(spec.mcp ?? {}, name) ? spec.mcp![name]! : undefined;
  if (server === undefined || !("url" in server)) {
    return { kind: "fault", reason: `the harness config has no remote MCP server "${name}" — a jr2 defect` };
  }
  let target: ReturnType<typeof mcpListTarget>;
  try {
    target = mcpListTarget(name, server, process.env);
  } catch (err) {
    return { kind: "fault", reason: said(err) };
  }
  if (typeof target === "string") return { kind: "fault", reason: target };
  const budget = AbortSignal.timeout(PREFLIGHT_MCP_BUDGET_SECONDS * 1000);
  const listing = await listMcpTools(target.url, target.bearer, { signal: budget });
  if (listing.kind === "listed") return listing;
  if (listing.kind === "refused") return { kind: "refused", reason: String(listing.status) };
  const why = budget.aborted ? `no answer in ${PREFLIGHT_MCP_BUDGET_SECONDS} s, the server's whole time` : listing.why;
  return { kind: "warn", reason: why };
}

/** One guest harness's models (ADR-0086), from the argv word `{"model":…,"extraModels":…}`: what a
 * Turn of the Agent would use, resolved against this Harness's catalog, or why it cannot run. */
function guestVerdict(registry: NonNullable<typeof models>, word: string): GuestPreflightVerdict {
  let sent: { model?: unknown; extraModels?: unknown };
  try {
    sent = JSON.parse(word) as typeof sent;
  } catch {
    return { kind: "fault", reason: `the guest harness ${word} is not JSON — a jr2 defect` };
  }
  if (typeof sent.model !== "string") {
    return { kind: "fault", reason: `the guest harness ${word} names no model — a jr2 defect` };
  }
  const guestHarness = { name: "claude-code", extraModels: sent.extraModels };
  const shape = definitionFault("guest", { model: sent.model, instructions: "-", guestHarness });
  if (shape !== undefined) return { kind: "fault", reason: `${shape} — a jr2 defect` };
  try {
    const turnModel = resolveModel(registry, sent.model);
    const resolved = guestModelsFor(
      turnModel,
      (guestHarness as GuestHarnessSpec).extraModels,
      guestCatalogOf(registry),
    );
    if ("refusal" in resolved) return { kind: "fault", reason: resolved.refusal };
    // Each model once, main first, as `<provider>/<modelId>`: the specifier that `checkModel` takes.
    const { main, haiku, sonnet, opus, fable } = resolved;
    const refs = [main, haiku, sonnet, opus, fable].map((m) => `${m.provider}/${m.id}`);
    return { kind: "models", models: [...new Set(refs)] };
  } catch (err) {
    return { kind: "fault", reason: said(err) };
  }
}
