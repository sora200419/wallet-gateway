// A local stand-in for LI.FI's HTTP API: tests decide each answer, and every request is recorded.
import http from "node:http";
import net from "node:net";

export interface StubCall {
  path: string;
  query: URLSearchParams;
  headers: http.IncomingHttpHeaders;
}

export interface StubReply {
  status?: number;
  body?: unknown;
  /** Sent as it is instead of `body` (to answer something that is not JSON). */
  raw?: string;
  headers?: Record<string, string>;
  /** Wait this long before answering (to exceed the gateway's timeout, or to make requests overlap). */
  delayMs?: number;
}

/** Called for each request with its query and its number (1 for the first since the last reset). */
export type StubHandler = (query: URLSearchParams, n: number) => StubReply;

export interface LifiStub {
  url: string;
  calls: StubCall[];
  /** Sets the handler and clears the recorded calls. */
  reset(handler: StubHandler): void;
  close(): Promise<void>;
}

export async function startLifiStub(handler: StubHandler): Promise<LifiStub> {
  let current = handler;
  const calls: StubCall[] = [];
  const sockets = new Set<net.Socket>();
  const timers = new Set<NodeJS.Timeout>();

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://stub");
    calls.push({ path: url.pathname, query: url.searchParams, headers: req.headers });
    let reply: StubReply;
    try {
      reply = current(url.searchParams, calls.length);
    } catch (err) {
      // A handler that cannot build its answer (a request the test did not expect) is a 500 here, so the test
      // that made the request fails on its own assertions instead of crashing the whole suite.
      reply = { status: 500, body: { message: `stub handler threw: ${(err as Error).message}` } };
    }
    const send = () => {
      if (res.destroyed) return;
      res.writeHead(reply.status ?? 200, { "content-type": "application/json", ...reply.headers });
      res.end(reply.raw ?? (reply.body === undefined ? "" : JSON.stringify(reply.body)));
    };
    if (!reply.delayMs) return send();
    const timer = setTimeout(() => {
      timers.delete(timer);
      send();
    }, reply.delayMs);
    timers.add(timer);
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  return {
    url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
    calls,
    reset(next) {
      current = next;
      calls.length = 0;
    },
    close() {
      for (const timer of timers) clearTimeout(timer);
      return new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      });
    },
  };
}
