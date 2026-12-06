// A key and a certificate that only carries it (ADR-0058, "A certificate only carries a key"): an
// Ed25519 key pair, and a self-signed X.509 certificate for it, for the TLS of a wire whose peer
// compares the key with the one that it was given and reads no name, no date and no issuer. So the
// certificate's name and dates are fixed, and its dates are wide.
//
// Node has no API that makes a certificate, and the Harness takes no dependency for one: the DER is
// written here. For Ed25519 it is small (RFC 5280, RFC 8410): a tbsCertificate (version 3, a random
// serial, the algorithm, one name as issuer and subject, the dates, the public key), the algorithm
// again (1.3.101.112, no parameters), and the signature of the tbsCertificate as a BIT STRING.

import { generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";

/** A key pair and the certificate that carries its public key. */
export type KeyCert = {
  /** The private key, PEM (PKCS#8): for `tls.createServer`'s `key`. */
  readonly keyPem: string;
  /** The self-signed certificate, PEM: for `tls.createServer`'s `cert`. */
  readonly certPem: string;
  /** The raw 32-byte Ed25519 public key, base64: what a peer pins (`JR2_GUEST_HARNESS_KEY`). */
  readonly publicKey: string;
  readonly privateKey: KeyObject;
};

/** id-Ed25519 (RFC 8410): 1.3.101.112. */
const ED25519_OID = Buffer.from([0x06, 0x03, 0x2b, 0x65, 0x70]);
/** id-at-commonName: 2.5.4.3. */
const CN_OID = Buffer.from([0x06, 0x03, 0x55, 0x04, 0x03]);
/** The DER prefix of an Ed25519 SubjectPublicKeyInfo: the 32 key bytes follow it. */
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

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

/** Make a new Ed25519 key pair and a self-signed certificate for it. */
export function makeKeyCert(commonName = "jr2"): KeyCert {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ type: "spki", format: "der" });
  if (spki.length !== SPKI_PREFIX.length + 32 || !spki.subarray(0, SPKI_PREFIX.length).equals(SPKI_PREFIX)) {
    throw new Error("node gave an Ed25519 public key in a form that this file does not know");
  }
  const algorithm = seq(ED25519_OID);
  const name = seq(tlv(0x31, seq(CN_OID, tlv(0x0c, Buffer.from(commonName, "utf8")))));
  // A positive serial of 16 bytes with no leading zero byte.
  const serial = randomBytes(16);
  serial[0] = (serial[0]! & 0x7f) | 0x40;
  // The peer reads no date: from 1970 to the last second of 9999 (RFC 5280's "no expiry").
  const validity = seq(tlv(0x17, Buffer.from("700101000000Z")), tlv(0x18, Buffer.from("99991231235959Z")));
  const tbs = seq(
    tlv(0xa0, tlv(0x02, Buffer.from([0x02]))), // version: v3
    tlv(0x02, serial),
    algorithm,
    name, // issuer
    validity,
    name, // subject
    spki,
  );
  const signature = sign(null, tbs, privateKey);
  const der = seq(tbs, algorithm, tlv(0x03, Buffer.from([0x00]), signature));
  return {
    keyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    certPem: pem("CERTIFICATE", der),
    publicKey: spki.subarray(SPKI_PREFIX.length).toString("base64"),
    privateKey,
  };
}

function pem(label: string, der: Buffer): string {
  const lines = der.toString("base64").match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}
