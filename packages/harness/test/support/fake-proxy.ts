// A stand-in for `proxy` and the Instance's cache together, on 127.0.0.1, for the tests of the
// attach and the cut of a Harness in a Custodian (ADR-0053, ADR-0059, ADR-0075). It serves:
//
//   - a Repo's fetch service, by `git http-backend` over the bare repositories in `root`, as the
//     cache serves it (`/<name>.git/info/refs?service=git-upload-pack`, `/<name>.git/git-upload-pack`),
//     and it keeps a result for each such answer, as `proxy` keeps the cache's `Jr2-Freshness`;
//   - git's push service with 403, as `proxy` refuses it;
//   - a Git LFS download (`/<name>.git/info/lfs/objects/batch`, `/<name>.git/info/lfs/objects/<oid>`)
//     of the objects in `lfs`;
//   - `GET /_jr2/fetches`, in `proxy`'s form (packages/custodian/internal/proxy, config.go).
//
// `mode` chooses what the cache says of the next fetches: `fresh`, `stale` (with `reason`), or
// `none` (no word: the cache did not ask the remote). The apart rig's guest agent shares this
// host's network, so git in the apart Sandbox reaches it.

import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export type FakeRepo = { slot: string; name: string };

type Result = {
  seq: number;
  at: string;
  freshness: "fresh" | "stale";
  lastFetched?: string;
  reason?: string;
  status: number;
};

export type FakeProxy = {
  /** `http://127.0.0.1:<port>`: the loopback listener and the "host" of the Repos. */
  url: string;
  /** The url of the Repo `name`, as a clone names it. */
  repoUrl(name: string): string;
  mode: "fresh" | "stale" | "none";
  reason: string;
  /** The LFS objects that the "cache" can give, by oid. */
  lfs: Map<string, Buffer>;
  /** The paths of the requests, in order. */
  requests: string[];
  /** The answer of `/_jr2/fetches`, when a test replaces it. */
  fetchesBody?: string;
  /** The answers of the next reads of `/_jr2/fetches`, one each, in order; `undefined` is the
   * record's own answer. */
  fetchesBodies?: Array<string | undefined>;
  close(): Promise<void>;
};

const LAST_FETCHED = "2026-12-05T09:30:00Z";

export async function fakeProxy(root: string, repos: readonly FakeRepo[]): Promise<FakeProxy> {
  const logs = new Map<string, { count: number; results: Result[] }>(
    repos.map((r) => [r.name, { count: 0, results: [] }]),
  );
  const state: FakeProxy = {
    url: "",
    repoUrl: (name) => `${state.url}/${name}.git`,
    mode: "fresh",
    reason: "fatal: unable to access 'https://example.test/': Could not resolve host",
    lfs: new Map(),
    requests: [],
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
  const note = (name: string) => {
    const log = logs.get(name);
    if (log === undefined || state.mode === "none") return;
    log.count++;
    log.results.push({
      seq: log.count,
      at: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
      freshness: state.mode,
      lastFetched: LAST_FETCHED,
      ...(state.mode === "stale" ? { reason: state.reason } : {}),
      status: 200,
    });
    if (log.results.length > 16) log.results.splice(0, log.results.length - 16);
  };
  const server: Server = createServer((req, res) => {
    void serve(req, res).catch((err: unknown) => {
      res.statusCode = 500;
      res.end(String(err));
    });
  });
  const serve = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const u = new URL(req.url ?? "/", "http://x");
    state.requests.push(`${req.method} ${u.pathname}${u.search}`);
    if (u.pathname === "/_jr2/fetches") {
      res.setHeader("content-type", "application/json");
      const once = state.fetchesBodies?.shift();
      res.end(
        once ??
          state.fetchesBody ??
          JSON.stringify({
            repos: repos.map((r) => ({
              slot: r.slot,
              url: state.repoUrl(r.name),
              identity: `example.test/${r.name}`,
              ...logs.get(r.name)!,
            })),
          }),
      );
      return;
    }
    const m = /^\/([A-Za-z0-9._-]+)\.git(\/.*)$/.exec(u.pathname);
    const name = m?.[1];
    const rest = m?.[2] ?? "";
    if (name === undefined || !logs.has(name)) {
      res.statusCode = 404;
      res.end("no such Repo");
      return;
    }
    if (rest === "/git-receive-pack" || u.searchParams.get("service") === "git-receive-pack") {
      res.statusCode = 403;
      res.end("jr2 custodian: a push from the Sandbox is refused: a Machine's push publishes a branch");
      return;
    }
    if (rest === "/info/lfs/objects/batch" && req.method === "POST") {
      const body = JSON.parse((await bodyOf(req)).toString("utf8")) as {
        objects: Array<{ oid: string; size: number }>;
      };
      res.setHeader("content-type", "application/vnd.git-lfs+json");
      res.end(
        JSON.stringify({
          transfer: "basic",
          objects: body.objects.map((o) =>
            state.lfs.has(o.oid)
              ? {
                  oid: o.oid,
                  size: o.size,
                  actions: { download: { href: `${state.repoUrl(name)}/info/lfs/objects/${o.oid}` } },
                }
              : { oid: o.oid, size: o.size, error: { code: 404, message: "jr2: the cache cannot get this object" } },
          ),
        }),
      );
      return;
    }
    const obj = /^\/info\/lfs\/objects\/([0-9a-f]{64})$/.exec(rest);
    if (obj !== null && req.method === "GET") {
      const data = state.lfs.get(obj[1]!);
      res.statusCode = data === undefined ? 404 : 200;
      res.end(data ?? "");
      return;
    }
    if ((rest === "/info/refs" && u.searchParams.get("service") === "git-upload-pack") || rest === "/git-upload-pack") {
      note(name);
      await backend(root, req, res, `/${name}.git${rest}`, u.search.slice(1));
      return;
    }
    res.statusCode = 403;
    res.end("not a route of the fake");
  };
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  state.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return state;
}

function bodyOf(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    req.on("data", (c: Buffer) => parts.push(c));
    req.on("end", () => resolve(Buffer.concat(parts)));
    req.on("error", reject);
  });
}

/** `git http-backend` as a CGI program, its answer read whole. */
async function backend(
  root: string,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  query: string,
): Promise<void> {
  const input = await bodyOf(req);
  const out = await new Promise<Buffer>((resolve, reject) => {
    const p = spawn("git", ["http-backend"], {
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: "1",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        REQUEST_METHOD: req.method ?? "GET",
        PATH_INFO: path,
        QUERY_STRING: query,
        CONTENT_TYPE: req.headers["content-type"] ?? "",
        CONTENT_LENGTH: String(input.length),
        ...(req.headers["content-encoding"] ? { HTTP_CONTENT_ENCODING: String(req.headers["content-encoding"]) } : {}),
        ...(req.headers["git-protocol"] ? { GIT_PROTOCOL: String(req.headers["git-protocol"]) } : {}),
      },
      stdio: ["pipe", "pipe", "ignore"],
    });
    const parts: Buffer[] = [];
    p.stdout.on("data", (c: Buffer) => parts.push(c));
    p.on("error", reject);
    p.on("close", () => resolve(Buffer.concat(parts)));
    // git may end before it reads its input (a refused request): no EPIPE of that is the test's.
    p.stdin.on("error", () => {});
    p.stdin.end(input);
  });
  const split = out.indexOf("\r\n\r\n");
  const head = out.subarray(0, split).toString("latin1");
  for (const line of head.split("\r\n")) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const k = line.slice(0, colon).trim();
    const v = line.slice(colon + 1).trim();
    if (k.toLowerCase() === "status") res.statusCode = Number(v.split(" ")[0]);
    else res.setHeader(k, v);
  }
  res.end(out.subarray(split + 4));
}
