// A TCP proxy for tests: the app connects to a dependency through it, and the test breaks it.
import net from "node:net";

export interface TcpProxy {
  port: number;
  /** Connections stay open but nothing passes any more; new ones are accepted and never answered. */
  blackhole(): void;
  /** Refuses new connections and cuts every open one, as if the dependency went away. */
  close(): Promise<void>;
}

export async function startProxy(targetPort: number, targetHost = "127.0.0.1"): Promise<TcpProxy> {
  const sockets = new Set<net.Socket>();
  let passing = true;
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
    client.on("data", (chunk) => passing && upstream.write(chunk));
    upstream.on("data", (chunk) => passing && client.write(chunk));
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  return {
    port: (server.address() as net.AddressInfo).port,
    blackhole() {
      passing = false;
    },
    close() {
      return new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      });
    },
  };
}
