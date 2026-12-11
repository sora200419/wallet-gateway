// The live transfer feed as a pure reducer, so its rules can be tested without a socket.
// The gateway may send the same event twice (two instances, a reconnect) and a late "seen" after
// "confirmed"; "removed" means a re-org took the transfer out of that block. A transfer that a re-org moves
// to another block keeps its id: the gateway sends "removed" for the old block and "seen" / "confirmed"
// for the new one, in either order. So, as in the gateway (src/ws.ts), the order rules hold per
// (id, block hash); one difference: for the same block the gateway drops a "removed" after "confirmed",
// while the page shows it (stricter, and the gateway never sends it): each entry keeps every block it was reported in, and shows the block where it stands
// best (confirmed before seen; removed only when every block was removed). An event for an old block that
// arrives late can then never roll the entry back. The socket is only a hint: balances always come from
// GET /account/balances.

export type TransferStatus = "seen" | "confirmed" | "removed";

export type TransferEvent = {
  type: "transfer";
  status: TransferStatus;
  id: string;
  chainId: number;
  token: string;
  from: string;
  to: string;
  value: string;
  txHash: string;
  blockNumber: string;
  blockHash: string;
};

/** The transfer as last reported in one block; `order` is when that block's state last changed. */
type BlockState = { event: TransferEvent; order: number };
/** The displayed fields are those of the block where the transfer stands best. */
export type FeedEntry = TransferEvent & { receivedAt: number; blocks: Record<string, BlockState> };

const RANK: Record<TransferStatus, number> = { seen: 0, confirmed: 1, removed: 1 };
export const FEED_LIMIT = 50;

/** confirmed beats seen; among equals the most recent change wins; removed only if every block is removed. */
function best(blocks: Record<string, BlockState>): TransferEvent {
  const score = (b: BlockState) => (b.event.status === "confirmed" ? 2 : b.event.status === "seen" ? 1 : 0);
  return Object.values(blocks).reduce((a, b) => (score(b) > score(a) || (score(b) === score(a) && b.order > a.order) ? b : a)).event;
}

/**
 * Newest first, one entry per transfer id. Per (id, block hash), like the gateway: an event changes that
 * block's state only if it moves it forward (a repeat or a late "seen" is dropped; "removed" is final).
 */
export function applyEvent(feed: FeedEntry[], event: TransferEvent, now: number): FeedEntry[] {
  const existing = feed.find((e) => e.id === event.id);
  if (existing) {
    const previous = existing.blocks[event.blockHash]?.event.status;
    if (previous !== undefined) {
      if (previous === event.status) return feed; // repeat
      if (RANK[event.status] < RANK[previous]) return feed; // a late "seen"
      if (previous === "removed") return feed; // removed from this block stays removed
    }
    const order = Math.max(...Object.values(existing.blocks).map((b) => b.order)) + 1;
    const blocks = { ...existing.blocks, [event.blockHash]: { event, order } };
    const updated: FeedEntry = { ...best(blocks), receivedAt: existing.receivedAt, blocks };
    return feed.map((e) => (e.id === event.id ? updated : e));
  }
  return [{ ...event, receivedAt: now, blocks: { [event.blockHash]: { event, order: 0 } } }, ...feed].slice(0, FEED_LIMIT);
}

/** Parses one socket message; anything that is not a well-formed transfer event gives null. */
export function parseTransfer(data: unknown): TransferEvent | null {
  if (typeof data !== "string") return null;
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(data);
  } catch {
    return null;
  }
  if (msg?.type !== "transfer") return null;
  const strings = ["id", "token", "from", "to", "value", "txHash", "blockNumber", "blockHash"] as const;
  if (!strings.every((k) => typeof msg[k] === "string")) return null;
  if (msg.status !== "seen" && msg.status !== "confirmed" && msg.status !== "removed") return null;
  if (typeof msg.chainId !== "number") return null;
  return msg as unknown as TransferEvent;
}

/**
 * The gateway's other socket messages. "ready": signed in. "resync": the gateway lost its Redis subscription
 * for a while, so transfer events may have been missed. Either way the page reads the balances again.
 */
export function controlMessage(data: unknown): "ready" | "resync" | null {
  if (typeof data !== "string") return null;
  try {
    const type = JSON.parse(data)?.type;
    return type === "ready" || type === "resync" ? type : null;
  } catch {
    return null; // not JSON: ignored, as the gateway never sends that
  }
}

/** What a close code from the gateway's /ws means, for the status line. */
export function closeReason(code: number): string {
  switch (code) {
    case 4401:
      return "token refused or expired";
    case 4408:
      return "no token sent in time";
    case 1001:
      return "gateway shutting down";
    case 1009:
      return "message too large";
    case 1006:
      return "connection lost";
    default:
      return `closed (${code})`;
  }
}
