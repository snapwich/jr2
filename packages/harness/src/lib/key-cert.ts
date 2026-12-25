// A key and a certificate that only carries it (ADR-0058, "A certificate only carries a key"): an
// Ed25519 key pair, and an X.509 certificate for it, for the TLS of a wire whose peer compares the
// key with the one that it was given and reads no name, no date and no issuer. So the certificate's
// names and dates are fixed, and its dates are wide.
//
// ONE SOURCE, TWO COPIES. `@jr2/orchestrator` is published to npm and `@jr2/harness` is not (it is
// a Kit image), and neither has the other as a runtime dependency (`wire.ts` says why). So this
// file is in both packages, byte for byte: `packages/orchestrator/src/lib/key-cert.ts` and
// `packages/harness/src/lib/key-cert.ts`. `test/lib/shared-files.test.ts` in `@jr2/orchestrator` fails when
// the two differ. Change one, copy it to the other.
//
// Node has no API that makes a certificate, and jr2 takes no dependency for one: the DER is written
// here. For Ed25519 it is small (RFC 5280, RFC 8410): a tbsCertificate (version 3, a serial, the
// algorithm, the issuer, the dates, the subject, the public key), the algorithm again
// (1.3.101.112, no parameters), and the signature of the tbsCertificate as a BIT STRING.
//
// THE ANCHOR. A TLS server can only refuse a client's certificate IN the handshake through
// OpenSSL's own check, which wants a trusted certificate. A peer of jr2 is given a public key, not
// a certificate. So the side that checks makes a trust anchor from the key alone (`anchorFor`): a
// CA certificate whose subject is `CN=jr2 key` and whose key is the pinned key. Each leaf that
// `makeKeyCert` makes names `CN=jr2 key` as its issuer and is signed by its own key. So OpenSSL
// accepts a leaf only when the pinned key verifies the leaf's signature, and the handshake's
// CertificateVerify then proves that the peer holds the private key of that leaf. OpenSSL does not
// read the anchor's own signature (it is a trust anchor), so the anchor is signed by a fixed key of
// no worth. The names are a mechanism of OpenSSL's check, not something jr2 reads: the side that
// checks still compares the peer's key with the pinned key after the handshake
// (`pinned-tls.ts`), so a quirk in how OpenSSL builds a chain cannot let another key in.

import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  X509Certificate,
  type KeyObject,
} from "node:crypto";

/** A key pair and the certificate that carries its public key. */
export type KeyCert = {
  /** The private key, PEM (PKCS#8): for TLS's `key`. */
  readonly keyPem: string;
  /** The certificate, PEM: for TLS's `cert`. */
  readonly certPem: string;
  /** The raw 32-byte Ed25519 public key, base64: what a peer pins. */
  readonly publicKey: string;
  readonly privateKey: KeyObject;
};

/** The subject of a leaf. */
export const LEAF_NAME = "jr2";
/** The issuer that each leaf names, and the subject of each anchor. */
export const ANCHOR_NAME = "jr2 key";

/** id-Ed25519 (RFC 8410): 1.3.101.112. */
const ED25519_OID = Buffer.from([0x06, 0x03, 0x2b, 0x65, 0x70]);
/** id-at-commonName: 2.5.4.3. */
const CN_OID = Buffer.from([0x06, 0x03, 0x55, 0x04, 0x03]);
/** The DER prefix of an Ed25519 SubjectPublicKeyInfo: the 32 key bytes follow it. */
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
/** The DER prefix of an Ed25519 PKCS#8 private key: the 32 seed bytes follow it (RFC 8410). */
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
/** basicConstraints (2.5.29.19), critical, cA TRUE: the one extension of an anchor. */
const CA_EXTENSIONS = Buffer.from("a3133011300f0603551d130101ff040530030101ff", "hex");

/** One DER TLV. */
function tlv(tag: number, ...content: Buffer[]): Buffer {
  const body = Buffer.concat(content);
  const n = body.length;
  let len: Buffer;
  if (n < 0x80) len = Buffer.from([n]);
  else if (n < 0x100) len = Buffer.from([0x81, n]);
  else if (n < 0x10000) len = Buffer.from([0x82, n >> 8, n & 0xff]);
  else throw new Error("a DER value longer than this certificate needs");
  return Buffer.concat([Buffer.from([tag]), len, body]);
}

const seq = (...c: Buffer[]) => tlv(0x30, ...c);
const name = (cn: string) => seq(tlv(0x31, seq(CN_OID, tlv(0x0c, Buffer.from(cn, "utf8")))));

/** The Ed25519 private key whose seed is `seed` (32 bytes). */
export function keyFromSeed(seed: Buffer): KeyObject {
  if (seed.length !== 32) throw new Error(`an Ed25519 seed is 32 bytes, not ${seed.length}`);
  return createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, seed]), format: "der", type: "pkcs8" });
}

/** The raw 32-byte public key of an Ed25519 key (private or public), base64. */
export function rawPublicKey(key: KeyObject): string {
  const pub = key.type === "private" ? createPublicKey(key.export({ type: "pkcs8", format: "pem" }).toString()) : key;
  const spki = pub.export({ type: "spki", format: "der" });
  if (spki.length !== SPKI_PREFIX.length + 32 || !spki.subarray(0, SPKI_PREFIX.length).equals(SPKI_PREFIX)) {
    throw new Error("the key is not an Ed25519 key");
  }
  return spki.subarray(SPKI_PREFIX.length).toString("base64");
}

/**
 * A public key as a peer's env gives it: the raw 32 bytes, base64. Undefined for anything else, so
 * a caller can refuse to start with a clear line.
 */
export function parseRawKey(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!/^[A-Za-z0-9+/]{43}=$/.test(trimmed)) return undefined;
  const raw = Buffer.from(trimmed, "base64");
  return raw.length === 32 ? raw.toString("base64") : undefined;
}

/** The raw Ed25519 public key that a certificate carries, base64; undefined when it carries none. */
export function certKey(cert: X509Certificate | Buffer | undefined): string | undefined {
  if (cert === undefined) return undefined;
  try {
    const x = cert instanceof X509Certificate ? cert : new X509Certificate(cert);
    if (x.publicKey.asymmetricKeyType !== "ed25519") return undefined;
    return rawPublicKey(x.publicKey);
  } catch {
    return undefined;
  }
}

function certificate(opts: {
  publicKey: string;
  signer: KeyObject;
  issuer: string;
  subject: string;
  serial: Buffer;
  ca: boolean;
}): string {
  const spki = Buffer.concat([SPKI_PREFIX, Buffer.from(opts.publicKey, "base64")]);
  const algorithm = seq(ED25519_OID);
  // The peer reads no date: from 1970 to the last second of 9999 (RFC 5280's "no expiry").
  const validity = seq(tlv(0x17, Buffer.from("700101000000Z")), tlv(0x18, Buffer.from("99991231235959Z")));
  const tbs = seq(
    tlv(0xa0, tlv(0x02, Buffer.from([0x02]))), // version: v3
    tlv(0x02, opts.serial),
    algorithm,
    name(opts.issuer),
    validity,
    name(opts.subject),
    spki,
    ...(opts.ca ? [CA_EXTENSIONS] : []),
  );
  const signature = sign(null, tbs, opts.signer);
  return pem("CERTIFICATE", seq(tbs, algorithm, tlv(0x03, Buffer.from([0x00]), signature)));
}

/** A positive serial of 16 bytes with no leading zero byte. */
function randomSerial(): Buffer {
  const serial = randomBytes(16);
  serial[0] = (serial[0]! & 0x7f) | 0x40;
  return serial;
}

/** The certificate of a key pair that exists: for a kept key or a derived one. */
export function keyCertOf(privateKey: KeyObject): KeyCert {
  if (privateKey.asymmetricKeyType !== "ed25519" || privateKey.type !== "private") {
    throw new Error("a certificate of jr2's wires carries an Ed25519 key");
  }
  const publicKey = rawPublicKey(privateKey);
  return {
    keyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    certPem: certificate({
      publicKey,
      signer: privateKey,
      issuer: ANCHOR_NAME,
      subject: LEAF_NAME,
      serial: randomSerial(),
      ca: false,
    }),
    publicKey,
    privateKey,
  };
}

/** Make a new Ed25519 key pair and its certificate. */
export function makeKeyCert(): KeyCert {
  return keyCertOf(generateKeyPairSync("ed25519").privateKey);
}

/** The fixed key of no worth that signs each anchor: OpenSSL does not read an anchor's signature. */
const ANCHOR_SIGNER = keyFromSeed(Buffer.alloc(32));
/** One serial for each anchor: an anchor is the same bytes for the same key. */
const ANCHOR_SERIAL = Buffer.from("4a5232", "hex");
const anchors = new Map<string, string>();

/**
 * The trust anchor for a pinned key (see the file's head): a CA certificate that carries `publicKey`.
 * The same key gives the same bytes. Throws for a key that is not 32 raw bytes, base64.
 */
export function anchorFor(publicKey: string): string {
  const key = parseRawKey(publicKey);
  if (key === undefined) throw new Error("a pinned key is 32 raw bytes, base64");
  const known = anchors.get(key);
  if (known !== undefined) return known;
  const made = certificate({
    publicKey: key,
    signer: ANCHOR_SIGNER,
    issuer: ANCHOR_NAME,
    subject: ANCHOR_NAME,
    serial: ANCHOR_SERIAL,
    ca: true,
  });
  // Bounded: a process pins few keys, and a key a peer sent is never put here.
  if (anchors.size >= 4096) anchors.clear();
  anchors.set(key, made);
  return made;
}

function pem(label: string, der: Buffer): string {
  const lines = der.toString("base64").match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}
