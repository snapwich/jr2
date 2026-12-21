// The bound on the connections of a listener whose probe shares its port (M-6, B-3).
//
// Node's own `server.maxConnections` closes each connection that comes past the bound. On the API
// listener that connection can be the kubelet's probe of `/healthz`: a client with no token that
// holds each place with an idle socket would then make the probe fail, and the kubelet would
// restart the Orchestrator. So this bound closes an old connection and keeps the new one. The one
// that goes is the oldest with no answer in progress: an idle socket, a request whose headers or
// body still come, or an answer that is written. An answer in progress is an event stream, which
// has a bound of its own that is below this one, so a place for the new connection is always there.

import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Socket } from "node:net";

/** Hold at most `max` connections of `server`: past it, the oldest with no answer in progress goes. */
export function boundConnections(server: Server, max: number): void {
  // A Map keeps the order of the first `set` of each key: the oldest connection is first.
  const open = new Map<Socket, ServerResponse | undefined>();
  const answering = (res: ServerResponse | undefined): boolean =>
    res !== undefined && res.headersSent && !res.writableEnded;
  server.on("connection", (socket: Socket) => {
    open.set(socket, undefined);
    socket.once("close", () => open.delete(socket));
    if (open.size <= max) return;
    for (const [old, res] of open) {
      if (old === socket || answering(res)) continue;
      open.delete(old);
      old.destroy();
      return;
    }
    // Each other connection has an answer in progress: the new one goes, as with Node's bound.
    open.delete(socket);
    socket.destroy();
  });
  server.on("request", (req: IncomingMessage, res: ServerResponse) => {
    if (open.has(req.socket)) open.set(req.socket, res);
  });
}
