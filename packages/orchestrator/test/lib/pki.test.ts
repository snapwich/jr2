// The X.509 writer (`pki.ts`), read back with Node's own X.509 parser and with OpenSSL: jr2 WRITES
// a few fixed certificate shapes and Node VERIFIES them. Pinned: the CA's and the leaf's
// extensions, DNS and IP SANs, the chain, and the subject of an address leaf.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createPrivateKey, X509Certificate } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isIP } from "node:net";
import { issueCa, issueLeaf } from "../../src/lib/pki.ts";

const DAY = 86_400_000;
const ca = issueCa("myinst");

test("the CA: its own subject and issuer, a CA, ten years, its key its own", () => {
  const cert = new X509Certificate(ca.cert);
  assert.equal(cert.subject, "CN=jr2 held-secret CA (myinst)");
  assert.equal(cert.issuer, cert.subject);
  assert.equal(cert.ca, true);
  assert.ok(cert.verify(cert.publicKey), "self-signed");
  const years = (new Date(cert.validTo).getTime() - Date.now()) / (365 * DAY);
  assert.ok(years > 9.9 && years < 10.1, `ten years (got ${years})`);
  assert.ok(new Date(cert.validFrom).getTime() < Date.now() - 50 * 60_000, "an hour back, for clock skew");
  assert.equal(cert.serialNumber.length, 32, "16 random bytes");
  assert.ok(Number.parseInt(cert.serialNumber[0]!, 16) < 8, "top bit clear: a positive serial");
});

test("a leaf: one SAN, DNS or IP, chained to the CA, a server certificate, one year", () => {
  const caCert = new X509Certificate(ca.cert);
  for (const [host, san, check] of [
    ["litellm.corp.example", "DNS:litellm.corp.example", (c: X509Certificate) => c.checkHost("litellm.corp.example")],
    ["10.0.0.5", "IP Address:10.0.0.5", (c: X509Certificate) => c.checkIP("10.0.0.5")],
    ["fd00::1", "IP Address:FD00:0:0:0:0:0:0:1", (c: X509Certificate) => c.checkIP("fd00::1")],
  ] as const) {
    const leaf = issueLeaf(ca, host);
    const cert = new X509Certificate(leaf.cert);
    assert.equal(
      cert.subject || undefined,
      isIP(host) === 0 ? `CN=${host}` : undefined,
      "an address leaf has no subject",
    );
    assert.equal(cert.issuer, caCert.subject);
    assert.equal(cert.subjectAltName, san);
    assert.ok(check(cert), `${host} matches its own SAN`);
    assert.ok(cert.verify(caCert.publicKey), "signed by the CA");
    assert.equal(cert.ca, false);
    assert.deepEqual(cert.keyUsage, ["1.3.6.1.5.5.7.3.1"], "serverAuth, and nothing else");
    assert.ok(cert.checkPrivateKey(createPrivateKey(leaf.key)), "its key is its own");
    const days = (new Date(cert.validTo).getTime() - Date.now()) / DAY;
    assert.ok(days > 364 && days < 366, `one year (got ${days})`);
  }
  assert.equal(new X509Certificate(issueLeaf(ca, "a.example").cert).checkHost("b.example"), undefined);
});

test("the extensions, as OpenSSL reads them: pathLen 0 and critical key usage on the CA; AKI and SKI on the leaf", (t) => {
  let openssl = true;
  try {
    execFileSync("openssl", ["version"]);
  } catch {
    openssl = false;
  }
  if (!openssl) return t.skip("no openssl on this host");
  const text = (pem: string) => execFileSync("openssl", ["x509", "-noout", "-text"], { input: pem }).toString();
  const caText = text(ca.cert);
  assert.match(caText, /Basic Constraints: critical\s+CA:TRUE, pathlen:0/);
  assert.match(caText, /Key Usage: critical\s+Certificate Sign, CRL Sign/);
  assert.match(caText, /Subject Key Identifier/);
  const leafText = text(issueLeaf(ca, "litellm.corp.example").cert);
  assert.match(leafText, /Basic Constraints:\s+CA:FALSE/);
  assert.match(leafText, /Key Usage: critical\s+Digital Signature/);
  assert.match(leafText, /Extended Key Usage:\s+TLS Web Server Authentication/);
  assert.match(leafText, /Authority Key Identifier/);
  const caSki = /Subject Key Identifier:\s+([0-9A-F:]+)/.exec(caText)![1];
  assert.ok(leafText.includes(caSki!), "the leaf's AKI is the CA's SKI");
});

test("an issued chain verifies as OpenSSL verifies a server certificate", async (t) => {
  let openssl = true;
  try {
    execFileSync("openssl", ["version"]);
  } catch {
    openssl = false;
  }
  if (!openssl) return t.skip("no openssl on this host");
  const dir = await mkdtemp(join(tmpdir(), "jr2-pki-"));
  await writeFile(join(dir, "ca.pem"), ca.cert);
  await writeFile(join(dir, "leaf.pem"), issueLeaf(ca, "litellm.corp.example").cert);
  const out = execFileSync("openssl", [
    "verify",
    "-CAfile",
    join(dir, "ca.pem"),
    "-purpose",
    "sslserver",
    join(dir, "leaf.pem"),
  ]);
  assert.match(out.toString(), /leaf\.pem: OK/);
});

// ---- an address leaf ------------------------------------------------------------------------

/** One DER element: its tag, its content, and where the next element starts. */
function element(der: Buffer, at: number): { tag: number; content: Buffer; end: number } {
  const first = der[at + 1]!;
  let start = at + 2;
  let len = first;
  if (first >= 0x80) {
    len = 0;
    for (let i = 0; i < (first & 0x7f); i++) len = len * 256 + der[at + 2 + i]!;
    start = at + 2 + (first & 0x7f);
  }
  return { tag: der[at]!, content: der.subarray(start, start + len), end: start + len };
}

function elements(der: Buffer): Array<{ tag: number; content: Buffer }> {
  const out: Array<{ tag: number; content: Buffer }> = [];
  for (let at = 0; at < der.length; ) {
    const e = element(der, at);
    out.push(e);
    at = e.end;
  }
  return out;
}

/** The leaf's subject (the sixth field of the TBS) and whether its subjectAltName is critical. */
function subjectAndSan(certPem: string): { subject: Buffer; sanCritical: boolean } {
  const tbs = elements(element(new X509Certificate(certPem).raw, 0).content)[0]!.content;
  const fields = elements(tbs);
  const ext = fields.find((e) => e.tag === 0xa3)!;
  for (const one of elements(elements(ext.content)[0]!.content)) {
    const [id, ...rest] = elements(one.content);
    if (!id!.content.equals(Buffer.from([0x55, 0x1d, 0x11]))) continue;
    const sanCritical = rest.length === 2 && rest[0]!.tag === 0x01 && rest[0]!.content[0] === 0xff;
    return { subject: fields[5]!.content, sanCritical };
  }
  throw new Error("no subjectAltName");
}

test("an address leaf has an empty subject and a critical SAN, so no verifier checks a CN against a CA's DNS constraints", () => {
  // GnuTLS checks the CN of a leaf with no DNS SAN against a CA's DNS constraints, and refuses it.
  for (const host of ["10.0.0.5", "fd00::1"]) {
    const { subject, sanCritical } = subjectAndSan(issueLeaf(ca, host).cert);
    assert.equal(subject.length, 0, `${host}: the subject is an empty SEQUENCE`);
    assert.equal(sanCritical, true, `${host}: an empty subject needs a critical SAN (RFC 5280 §4.2.1.6)`);
  }
  const dns = subjectAndSan(issueLeaf(ca, "model.corp.example").cert);
  assert.ok(dns.subject.length > 0, "a DNS leaf keeps its CN");
  assert.equal(dns.sanCritical, false);
});
