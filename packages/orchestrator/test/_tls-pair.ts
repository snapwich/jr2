// A socket-free stand-in for one TCP connection (ADR-0010): two streams, where what one end writes
// the other reads, and where the close of one end ends the other, as a FIN or a RST does.

import { duplexPair, type Duplex } from "node:stream";

export function linkedPair(): [Duplex, Duplex] {
  const [a, b] = duplexPair();
  a.on("close", () => b.destroy());
  b.on("close", () => a.destroy());
  a.on("error", () => {});
  b.on("error", () => {});
  return [a, b];
}
