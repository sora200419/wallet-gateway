// A TCP proxy for tests: the app connects to a dependency through it, and the test breaks it.
import net from "node:net";

export interface TcpProxy {
  port: number;
  /** Connections stay open but nothing passes any more; new ones are accepted and never answered. */
  blackhole(): void;
  /**
   * Holds every chunk for `ms` in each direction (order kept). Widens the gap between two commands a
   * request sends, so a race between concurrent requests actually happens in a test.
   */
  delay(ms: number): void;
  /** Cuts every open connection but keeps accepting new ones, as if the dependency restarted. */
  cut(): void;
  /** Refuses new connections and cuts every open one, as if the dependency went away. */
  close(): Promise<void>;
}

export async function startProxy(targetPort: number, targetHost = "127.0.0.1"): Promise<TcpProxy> {
  const sockets = new Set<net.Socket>();
  let passing = true;
  let delayMs = 0;
  // Every chunk waits the same time, so chunks still arrive in the order they were sent.
  const forward = (to: net.Socket, chunk: Buffer) => {
    if (!delayMs) return passing && to.write(chunk);
    setTimeout(() => passing && !to.destroyed && to.write(chunk), delayMs);
  };
  const track = (socket: net.Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  };

  const server = net.createServer((client) => {
    track(client);
    // A broken socket only needs to go away; its peer is closed by the "close" handlers below.
    client.on("error", () => client.destroy());
    if (!passing) return; // black hole: accept, never answer
    const upstream = net.connect(targetPort, targetHost);
    track(upstream);
    upstream.on("error", () => upstream.destroy());
    client.on("data", (chunk) => forward(upstream, chunk));
    upstream.on("data", (chunk) => forward(client, chunk));
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  return {
    port: (server.address() as net.AddressInfo).port,
    blackhole() {
      passing = false;
    },
    delay(ms: number) {
      delayMs = ms;
    },
    cut() {
      for (const socket of sockets) socket.destroy();
    },
    close() {
      return new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      });
    },
  };
}
