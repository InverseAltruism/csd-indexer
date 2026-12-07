// Not a suite (the runner globs test/*.test.ts). Where a test opens an HTTP server: on 127.0.0.1 at a free port, with
// keepAliveTimeout 0, so an idle connection is never closed by the server. After a long synchronous stretch (SQLite
// work on a loaded host) a client otherwise reuses a kept socket the server is closing and the request fails with
// ECONNRESET.
import { createServer, type RequestListener, type Server } from "node:http";

/** `handler` (an Express app or a plain request listener) served on 127.0.0.1 at a free port, once it listens. */
export async function listenLocal(handler: RequestListener): Promise<Server> {
  const server = createServer(handler);
  server.keepAliveTimeout = 0;
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return server;
}
