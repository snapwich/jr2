// The World of the @model tier (ADR-0066): the e2e World, with a real endpoint profile behind the
// scenario's Custodian. The e2e World knows nothing of it. Cucumber keeps the last World that is set,
// and this file imports the e2e World's, so this one is set last.

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setWorldConstructor } from "@cucumber/cucumber";
import { orderLookupTool, startFakeMcp } from "../../e2e/lib/fake-mcp.ts";
import { guestHarnessOf, guestSkipLine, type GuestHarnessName } from "../lib/model-guest.ts";
import { suiteOf, takeProfileLock } from "../lib/model-lock.ts";
import { E2EWorld, kindHostAddress } from "../../e2e/steps/world.ts";

/** The name of the fake MCP server's Service in each scenario's namespace (`modelService`). */
const MCP_SERVICE = "mcp";

/**
 * The @model tier's instance (ADR-0066): the kind instance's shape with a REAL model endpoint
 * behind it. Shared as the kind instance is — scenarios isolate by namespace — and its `model-endpoint.json`
 * is materialized from the selected profile before every converge (`setupModel`).
 */
const MODEL_DIR = fileURLToPath(new URL("../model-instance/", import.meta.url));
/** Where the endpoint profiles live: `<name>.json`, selected by `JR2_MODEL_ENDPOINT`. */
const MODEL_ENDPOINTS_DIR = fileURLToPath(new URL("../model-endpoints/", import.meta.url));
/** The lock on MODEL_DIR's one profile copy (`lib/model-lock.ts`): one profile per checkout at a time. */
const MODEL_LOCK = fileURLToPath(new URL("../.tmp/model-endpoint.lock", import.meta.url));

/** An endpoint profile (`evals/model-endpoints/<name>.json`, ADR-0066), as the World and the
 * model steps read it. The instance reads the same file under its own name (`_profile.ts`). */
export type ModelEndpointProfile = {
  id: string;
  api: string;
  baseUrl: string;
  model: string;
  contextWindow?: number;
  maxTokens?: number;
  caBundle?: string;
  thinking?: Partial<Record<"off" | "on", string>>;
  trials?: number;
  parallel?: number;
  /** How many scenarios run at once: the recipe passes it to cucumber as `--parallel`. */
  workers?: number;
};

export class ModelWorld extends E2EWorld {
  /** @model: the payment status of each order that the tier's fake MCP server knows, by
   * order id: each trial's driver adds its own before it starts the run. */
  readonly mcpOrders = new Map<string, string>();
  /** @model: the endpoint profile this scenario's instance converged against (ADR-0066) — what
   * names the model id the scorecard is keyed by, and the trial counts the claim steps use. */
  modelProfile?: ModelEndpointProfile;
  /** @model: the guest harness of the tier's Sandbox seats (`JR2_MODEL_GUEST_HARNESS`, ADR-0086), or
   * absent for jr2's own engine. It keys the scorecard apart (`lib/model-guest.ts`). */
  modelGuestHarness?: GuestHarnessName;

  /**
   * @model (ADR-0066): the kind instance's shape, a real endpoint behind the Custodian. The
   * selected profile is COPIED into the instance folder as `model-endpoint.json` — a file, not
   * env, because the instance's config and definitions are evaluated in the pod too, where env
   * set here is not (the kind config says so of its own `apiKey`). The copy changes the Assembly's
   * hash only when the profile does (ADR-0069). The key alone stays on env, as a Held secret
   * (ADR-0059) the config reads at `jr2 up` and the Custodian alone receives.
   *
   * No scripted provider, no CA of the tier's own, no echo: what `@kind` fakes, this tier has.
   */
  async setupModel(): Promise<void> {
    this.dir = MODEL_DIR;
    const name = process.env.JR2_MODEL_ENDPOINT ?? "homelab";
    const source = join(MODEL_ENDPOINTS_DIR, `${name}.json`);
    const raw = await readFile(source, "utf8").catch(() => {
      throw new Error(`no endpoint profile at ${source} (JR2_MODEL_ENDPOINT=${name})`);
    });
    this.modelProfile = JSON.parse(raw) as ModelEndpointProfile;
    assert.ok(
      this.modelProfile.id && this.modelProfile.model && this.modelProfile.baseUrl,
      `the endpoint profile ${name} names id, model and baseUrl`,
    );
    // The guest harness axis (ADR-0086): the copy names it, so the instance's seats take it in the pod
    // too (`workflows/_guest.ts`). A profile off Anthropic Messages cannot run it: the recipe skips
    // before it starts anything, and a run by hand fails here with the same reason.
    this.modelGuestHarness = guestHarnessOf(process.env);
    const skip = guestSkipLine(this.modelProfile, name, this.modelGuestHarness);
    if (skip !== undefined) throw new Error(skip);
    // The namespace only now: a scenario that the axis refuses owns nothing on the cluster to delete.
    this.namespace = `jr2e2e-${randomBytes(3).toString("hex")}`;
    const copy =
      this.modelGuestHarness === undefined
        ? raw
        : `${JSON.stringify({ ...this.modelProfile, guestHarness: this.modelGuestHarness }, null, 2)}\n`;
    // The workers of one suite share the lock; any other live suite fails here, whatever its profile.
    // The axis is part of the profile's name in the lock: a suite on another axis is another profile.
    await mkdir(dirname(MODEL_LOCK), { recursive: true });
    const locked = this.modelGuestHarness === undefined ? name : `${name}+${this.modelGuestHarness}`;
    await takeProfileLock(MODEL_LOCK, { profile: locked, ...suiteOf(process.env, process) });
    // Replaced by rename, never rewritten in place: another scenario's `jr2 up` may be reading it.
    const tmp = join(MODEL_DIR, `model-endpoint.json.${randomBytes(6).toString("hex")}`);
    await writeFile(tmp, copy);
    await rename(tmp, join(MODEL_DIR, "model-endpoint.json"));
    const key = process.env.JR2_MODEL_API_KEY;
    if (key) this.setCliEnv("JR2_MODEL_API_KEY", key);
    // The fake MCP server of `mcp-then-pick` and `chart-borrow` (ADR-0079): every converge lists its tools from
    // the check pod, so it is served for every scenario. This tier has no CA of its own, so it is
    // plain HTTP with no secret. It has a name, as in @kind: the `mcp` Service of the scenario's
    // namespace, whose one endpoint is this host (`modelService`), because an Egress entry is a name
    // and never an address (ADR-0084).
    this.mcp = await startFakeMcp({ tools: [orderLookupTool(this.mcpOrders)] });
    this.modelEndpoint = {
      address: await kindHostAddress(),
      ports: { [MCP_SERVICE]: this.mcp.port },
      plain: [MCP_SERVICE],
    };
    this.setCliEnv("JR2_FAKE_MCP_URL", `http://${MCP_SERVICE}.${this.namespace}.svc.cluster.local${this.mcp.path}`);
  }
}

setWorldConstructor(ModelWorld);
