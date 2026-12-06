// The forger of the tests (ADR-0058): `forge-tls/main.go`, built once with Go, a TLS 1.3 peer on its
// stdin and stdout that shows a certificate with a private key that is not the certificate's. Node
// cannot make such a peer. A test hands its stdio to a server as a connection, or to a client as
// its socket.

import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";

const SOURCE = join(dirname(fileURLToPath(import.meta.url)), "forge-tls", "main.go");
let built: string | undefined;

function forgeBinary(): string {
  if (built !== undefined) return built;
  const dir = mkdtempSync(join(tmpdir(), "jr2-forge-"));
  const out = join(dir, "forge-tls");
  // Built from a folder outside each Go module: the file imports the standard library alone.
  execFileSync("go", ["build", "-o", out, SOURCE], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
  built = out;
  return out;
}

/**
 * A forged peer: `certPem` (a genuine certificate, for example) with `keyPem`, a key that is not
 * its own. `connection` is its wire; `said` resolves with what it said on stderr when it ends.
 */
export function forgedPeer(
  mode: "client" | "server",
  certPem: string,
  keyPem: string,
  servername?: string,
): { connection: Duplex; said: Promise<string> } {
  const dir = mkdtempSync(join(tmpdir(), "jr2-forged-"));
  writeFileSync(join(dir, "cert.pem"), certPem);
  writeFileSync(join(dir, "key.pem"), keyPem, { mode: 0o600 });
  const child = spawn(
    forgeBinary(),
    [mode, join(dir, "cert.pem"), join(dir, "key.pem"), ...(servername ? [servername] : [])],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  let said = "";
  child.stderr.setEncoding("utf8").on("data", (t: string) => (said += t));
  const ended = new Promise<string>((resolve) => child.on("close", () => resolve(said.trim())));
  // node takes a pair of node streams here; its types name only the web pair.
  const connection = Duplex.from({ readable: child.stdout, writable: child.stdin } as unknown as Parameters<
    typeof Duplex.from
  >[0]);
  // The forger ends at the end of its stdin; a forger that hangs is ended after 15 s.
  connection.on("error", () => child.kill("SIGKILL"));
  // A destroy of the connection destroys the child's pipes with an error: not the test's.
  child.stdin.on("error", () => {});
  child.stdout.on("error", () => {});
  setTimeout(() => child.kill("SIGKILL"), 15_000).unref();
  return { connection, said: ended };
}
