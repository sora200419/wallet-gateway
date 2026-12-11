import { BeforeApplicationShutdown, Inject, Injectable, OnApplicationBootstrap } from "@nestjs/common";
import { HttpAdapterHost } from "@nestjs/core";
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { RawData, WebSocket, WebSocketServer } from "ws";
import { z } from "zod";

import { CLOCK, Clock } from "./common";
import { CONFIG, Config } from "./config";
import { Claims, Jwt } from "./jwt";
import { TransferBus, TransferEvent, TransferStatus } from "./transfers";

export const WS_PATH = "/ws";
/** Ample for an auth message carrying a JWT; anything larger is closed by the ws library with 1009. */
export const WS_MAX_MESSAGE_BYTES = 8 * 1024;
export const CLOSE_UNAUTHORIZED = 4401; // bad or expired token, or the first message was not a valid auth message
export const CLOSE_AUTH_TIMEOUT = 4408; // no auth message within WS_AUTH_TIMEOUT_MS
export const CLOSE_GOING_AWAY = 1001; // this instance is shutting down; reconnect (to any instance)

const AuthMessage = z.object({ type: z.literal("auth"), token: z.string().min(1).max(4_096) });

/** setTimeout fires at once for delays above 2^31 - 1 ms (about 24.8 days). */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Within one transfer and block, "seen" comes before "confirmed" or "removed". A message that is not
 * newer than what this instance already forwarded (a repeat, or a "seen" arriving after "confirmed") is
 * dropped. A transfer that a re-org moves to another block has a new block hash, so it starts again.
 */
const RANK: Record<TransferStatus, number> = { seen: 1, confirmed: 2, removed: 2 };
/** How many (transfer, block) pairs that order is remembered for; the oldest are forgotten first. */
const ORDER_MEMORY = 10_000;

interface Conn {
  alive: boolean; // answered the last ping
  address?: string; // lower case, set once the token is accepted
  authTimer?: NodeJS.Timeout;
  expiryTimer?: NodeJS.Timeout;
}

/**
 * WebSocket endpoint at /ws. A browser cannot set headers on a WebSocket, and a token in the URL ends up
 * in server and proxy logs, so the token comes as the first message: {"type":"auth","token":"<JWT>"}.
 * No valid token in time: closed (4408). Invalid first message: closed (4401). The connection is also
 * closed when the token expires (4401): an open socket is not a way to outlive the token.
 * A heartbeat pings every WS_HEARTBEAT_MS and drops a socket that did not answer the previous ping
 * (a phone that went offline leaves a connection the server would otherwise keep for hours).
 * Transfer events from Redis Pub/Sub go to the sockets of the sender and the recipient on this instance.
 * After every successful Redis subscription of this instance (after a lost connection, or the first one when it
 * started without Redis), signed-in sockets get {"type":"resync"}.
 */
@Injectable()
export class WsGateway implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_MESSAGE_BYTES });
  private readonly conns = new Map<WebSocket, Conn>();
  private readonly byAddress = new Map<string, Set<WebSocket>>();
  private readonly forwarded = new Map<string, number>();
  private heartbeat?: NodeJS.Timeout;
  private server?: Server;
  private readonly onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => this.upgrade(req, socket, head);

  constructor(
    private readonly adapterHost: HttpAdapterHost,
    private readonly jwt: Jwt,
    private readonly bus: TransferBus,
    @Inject(CONFIG) private readonly config: Config,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  onApplicationBootstrap(): void {
    this.server = this.adapterHost.httpAdapter.getHttpServer() as Server;
    this.server.on("upgrade", this.onUpgrade);
    this.bus.onTransfer((event) => this.deliver(event));
    this.bus.onResync(() => this.resync());
    this.heartbeat = setInterval(() => this.beat(), this.config.wsHeartbeatMs);
  }

  /** How many sockets this instance holds (signed in or not). */
  get connections(): number {
    return this.conns.size;
  }

  private upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on("error", () => socket.destroy());
    let path = "";
    try {
      path = new URL(req.url ?? "", "http://localhost").pathname;
    } catch {
      path = ""; // an unparseable target is refused below like any unknown path
    }
    if (path !== WS_PATH) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      socket.destroy();
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.connected(ws));
  }

  private connected(ws: WebSocket): void {
    const conn: Conn = { alive: true };
    this.conns.set(ws, conn);
    conn.authTimer = setTimeout(() => ws.close(CLOSE_AUTH_TIMEOUT, "No token received in time"), this.config.wsAuthTimeoutMs);
    ws.on("pong", () => (conn.alive = true));
    ws.on("message", (data, isBinary) => this.message(ws, conn, data, isBinary));
    ws.on("close", () => this.disconnected(ws, conn));
    // Protocol errors (a frame over the size limit, a bad frame): the ws library has already started
    // closing with the matching code (1009, 1002). The listener only keeps the error from being thrown;
    // a client's broken frames are not logged, since anyone could fill the log with them.
    ws.on("error", () => undefined);
  }

  private message(ws: WebSocket, conn: Conn, data: RawData, isBinary: boolean): void {
    if (conn.address) return; // signed in: clients only listen, anything they send is ignored
    clearTimeout(conn.authTimer);
    const claims = !isBinary && Buffer.isBuffer(data) ? this.claims(data.toString("utf8")) : undefined;
    if (!claims) {
      ws.close(CLOSE_UNAUTHORIZED, "Invalid or expired token");
      return;
    }
    conn.address = claims.sub.toLowerCase();
    let sockets = this.byAddress.get(conn.address);
    if (!sockets) this.byAddress.set(conn.address, (sockets = new Set()));
    sockets.add(ws);
    const msLeft = claims.exp * 1000 - this.clock.now().getTime();
    conn.expiryTimer = setTimeout(() => ws.close(CLOSE_UNAUTHORIZED, "Token expired"), Math.min(Math.max(msLeft, 0), MAX_TIMER_MS));
    ws.send(JSON.stringify({ type: "ready", address: claims.sub, expiresAt: new Date(claims.exp * 1000).toISOString() }));
  }

  private claims(text: string): Claims | undefined {
    try {
      const auth = AuthMessage.safeParse(JSON.parse(text));
      return auth.success ? this.jwt.verify(auth.data.token) : undefined;
    } catch {
      return undefined; // not JSON: refused like any other bad first message
    }
  }

  private disconnected(ws: WebSocket, conn: Conn): void {
    clearTimeout(conn.authTimer);
    clearTimeout(conn.expiryTimer);
    this.conns.delete(ws);
    if (!conn.address) return;
    const sockets = this.byAddress.get(conn.address);
    sockets?.delete(ws);
    if (sockets && sockets.size === 0) this.byAddress.delete(conn.address);
  }

  /** Drops sockets that did not answer the previous ping, then pings the rest. */
  private beat(): void {
    for (const [ws, conn] of this.conns) {
      if (!conn.alive) {
        ws.terminate();
        continue;
      }
      conn.alive = false;
      ws.ping();
    }
  }

  private deliver(event: TransferEvent): void {
    const key = `${event.id}|${event.blockHash}`;
    const rank = RANK[event.status];
    if ((this.forwarded.get(key) ?? 0) >= rank) return;
    this.forwarded.delete(key); // re-inserted so the map's order stays oldest first
    this.forwarded.set(key, rank);
    if (this.forwarded.size > ORDER_MEMORY) this.forwarded.delete(this.forwarded.keys().next().value!);

    const text = JSON.stringify(event);
    const targets = new Set([...(this.byAddress.get(event.from.toLowerCase()) ?? []), ...(this.byAddress.get(event.to.toLowerCase()) ?? [])]);
    for (const ws of targets) if (ws.readyState === WebSocket.OPEN) ws.send(text);
  }

  /**
   * This instance has just subscribed: before that (a lost connection, or a start without Redis) events for its
   * sockets may have been missed.
   * Each signed-in socket gets {"type":"resync"}: read the balances again, as after "ready".
   */
  private resync(): void {
    const text = JSON.stringify({ type: "resync" });
    for (const [ws, conn] of this.conns) if (conn.address && ws.readyState === WebSocket.OPEN) ws.send(text);
  }

  /** Runs before Nest closes the HTTP server: says goodbye (1001), waits up to 1 s, then cuts the rest. */
  async beforeApplicationShutdown(): Promise<void> {
    clearInterval(this.heartbeat);
    this.server?.off("upgrade", this.onUpgrade);
    for (const ws of this.conns.keys()) ws.close(CLOSE_GOING_AWAY, "Server shutting down");
    const deadline = Date.now() + 1_000;
    while (this.conns.size > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    for (const ws of this.conns.keys()) ws.terminate();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }
}
