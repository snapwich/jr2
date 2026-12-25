// The route table is the app (ADR-0072). `HTTP_ROUTES` is the source of the HTTP API Reference, so
// it must say exactly what `createApp` registers: a route the table does not list is a route the
// Reference hides, and a row with no route is one it invents. Both directions fail here, and each
// row's band (ADR-0014) is checked on the wire with a control credential addressed to its own Sandbox:
// a row cannot say `guarded` or `instanceOnly` above a route that token can reach, nor
// `authenticated` above one that refuses it. A `guarded` row's scope is checked with two named
// Caller tokens (ADR-0078): one with every scope, which the route takes, and one with none, which
// it refuses unless the row says `any`. An `instanceOnly` row refuses the first too. A `hook` row
// (ADR-0011) takes no bearer at all: each token, the Instance token's among them, gets 401 from the
// Hook's own verifier.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { RunHost } from "../../src/runs/run-host.ts";
import { createApp } from "../../src/server/http.ts";
// The kit's specifier, not the root: the table is not on the Authoring surface (ADR-0015), and the
// Reference generator reads it from here.
import { HTTP_ROUTES, type HttpRoute } from "../../src/internal.ts";
import {
  callerTokenDigest,
  createAuthenticator,
  mintCallerToken,
  controlToken,
  mintInstanceToken,
} from "../../src/config/tokens.ts";
import { gitlab } from "../../src/hook-kinds/gitlab.ts";
import { hookDoor } from "../../src/server/hooks.ts";
import { secret } from "../../src/effects/http-effect.ts";
import { mkStore } from "../_fixtures.ts";

const KEY = Buffer.alloc(32, 7);

/** A named token with every scope for every Workflow, and one with no scope at all. */
const EVERY = mintCallerToken();
const NONE = mintCallerToken();

/** An app with an authenticator, so the bands are live. No workflow is registered: a band
 * answers before any lookup, which is the point of it being middleware. */
/** The Instance token of the app: a `hook` row must refuse it too. */
const INSTANCE = mintInstanceToken();

async function mkApp() {
  const store = await mkStore();
  const host = new RunHost({ store });
  const all = "all" as const;
  // A `token` Hook under the name each `:name` becomes, so a bearer reaches its verifier.
  const hooks = hookDoor({
    host,
    store,
    hooks: () => ({ [SANDBOX]: gitlab({ secret: secret("GL") }) }),
    digests: () => ({ GL: "0".repeat(64) }),
  });
  return createApp(
    host,
    createAuthenticator({
      instanceToken: INSTANCE,
      signingKey: KEY,
      namedTokens: () => [
        {
          name: "every",
          digest: callerTokenDigest(EVERY),
          may: { start: all, answer: all, cancel: all, read: all, steer: all },
        },
        { name: "none", digest: callerTokenDigest(NONE), may: {} },
      ],
    }),
    { hooks },
  );
}

const key = (r: { method: string; path: string }) => `${r.method} ${r.path}`;

test("every registered route has a row, and every row has a registered route", async () => {
  const app = await mkApp();
  // Hono lists a middleware and its handler as two entries for one route: one key each. The CORS
  // middleware (ADR-0078) is on every path, and is no route.
  const registered = new Set(app.routes.filter((r) => !(r.method === "ALL" && r.path === "/*")).map(key));
  const table = HTTP_ROUTES.map(key);

  assert.equal(new Set(table).size, table.length, "a route has two rows");
  assert.deepEqual(
    [...registered].filter((k) => !table.includes(k)),
    [],
    "registered, but not in HTTP_ROUTES",
  );
  assert.deepEqual(
    table.filter((k) => !registered.has(k)),
    [],
    "in HTTP_ROUTES, but not registered",
  );
});

test("every row names its decisions, and each one is an ADR that exists", async () => {
  const adrs = new Set((await readdir(new URL("../../../../docs/adr/", import.meta.url))).map((f) => f.slice(0, 4)));
  for (const row of HTTP_ROUTES) {
    assert.ok(row.adrs.length > 0, `${key(row)}: names no ADR`);
    for (const adr of row.adrs) {
      // The command table's form too, so one generator reads both.
      assert.match(adr, /^\d{4}$/, `${key(row)}: write an ADR as its bare number, as "0014"`);
      assert.ok(adrs.has(adr), `${key(row)}: no ADR-${adr} in docs/adr/`);
    }
  }
});

/** The pod the test's control token is minted for. */
const SANDBOX = "ws-1";

/** A concrete address for a row: each `:param{regex}` becomes a value it admits, and each plain
 * `:param` the token's own pod name. So a per-Sandbox scope check lets the token through, and a
 * 403 can come only from the band. */
function addressOf(row: HttpRoute): string {
  return row.path.replace(/:(\w+)(\{[^}]*\})?/g, (_, _name: string, pattern?: string) =>
    pattern ? "main.ts" : SANDBOX,
  );
}

/** Ask once, and drop the body: an open SSE feed never ends on its own. Each bearer states a slot,
 * as the Harness does: only a control token reads it (ADR-0076). */
async function statusOf(app: Awaited<ReturnType<typeof mkApp>>, row: HttpRoute, token?: string) {
  const res = await app.request(addressOf(row), {
    method: row.method,
    headers: token ? { authorization: `Bearer ${token}`, "x-jr2-slot": "root/coder" } : {},
    ...(row.method === "POST" || row.method === "PUT" ? { body: "{}" } : {}),
  });
  await res.body?.cancel();
  return res.status;
}

test("each row's band is the band the route enforces", async () => {
  const app = await mkApp();
  const control = controlToken(KEY, SANDBOX);
  for (const row of HTTP_ROUTES) {
    const noToken = await statusOf(app, row);
    if (row.band === "hook") {
      for (const token of [undefined, control, EVERY, INSTANCE]) {
        assert.equal(await statusOf(app, row, token), 401, `${key(row)} is a Hook's door, but a bearer opens it`);
      }
      continue;
    }
    if (row.band === "open") {
      assert.notEqual(noToken, 401, `${key(row)} is open, but refuses a caller with no token`);
      continue;
    }
    assert.equal(noToken, 401, `${key(row)} is ${row.band}, but takes a caller with no token`);
    const withControl = await statusOf(app, row, control);
    if (row.band === "guarded" || row.band === "instanceOnly" || row.band === "publishOnly") {
      // The publish door reads no slot, so a control token is no principal there at all (ADR-0076).
      assert.equal(
        withControl,
        row.band === "publishOnly" ? 401 : 403,
        `${key(row)} is ${row.band}, but takes a control token`,
      );
      const every = await statusOf(app, row, EVERY);
      const none = await statusOf(app, row, NONE);
      if (row.band === "guarded") {
        assert.ok(row.scope, `${key(row)} is guarded, but names no scope`);
        assert.ok(every !== 401 && every !== 403, `${key(row)} is guarded, but refuses every scope (${every})`);
        if (row.scope === "any")
          assert.ok(none !== 401 && none !== 403, `${key(row)} takes any Caller, but not one with no scope`);
        else assert.equal(none, 403, `${key(row)} needs ${String(row.scope)}, but takes a Caller with no scope`);
      } else {
        assert.equal(row.scope, undefined, `${key(row)} is ${row.band}, so no scope opens it`);
        assert.equal(every, 403, `${key(row)} is ${row.band}, but takes a named token`);
      }
    } else {
      assert.ok(
        withControl !== 401 && withControl !== 403,
        `${key(row)} is authenticated, but refuses a control token (${withControl})`,
      );
    }
  }
});
