import { describe, expect, it } from "vitest";
import { FEED_LIMIT, applyEvent, closeReason, controlMessage, parseTransfer, type TransferEvent } from "./feed";

const event = (over: Partial<TransferEvent> = {}): TransferEvent => ({
  type: "transfer",
  status: "seen",
  id: "31337:0xabc:0xtoken:0",
  chainId: 31337,
  token: "0xtoken",
  from: "0xfrom",
  to: "0xto",
  value: "1000",
  txHash: "0xabc",
  blockNumber: "5",
  blockHash: "0xblock",
  ...over,
});

describe("applyEvent", () => {
  it("adds a new event at the top", () => {
    const feed = applyEvent([], event(), 1);
    const next = applyEvent(feed, event({ id: "other" }), 2);
    expect(next.map((e) => e.id)).toEqual(["other", event().id]);
  });

  it("ignores a repeat of the same status", () => {
    const feed = applyEvent([], event(), 1);
    expect(applyEvent(feed, event(), 2)).toBe(feed);
  });

  it("moves seen to confirmed in place, keeping when it first arrived", () => {
    const feed = applyEvent([], event(), 1);
    const next = applyEvent(feed, event({ status: "confirmed" }), 9);
    expect(next).toHaveLength(1);
    expect(next[0].status).toBe("confirmed");
    expect(next[0].receivedAt).toBe(1);
  });

  it("drops a late seen after confirmed", () => {
    const feed = applyEvent([], event({ status: "confirmed" }), 1);
    expect(applyEvent(feed, event({ status: "seen" }), 2)).toBe(feed);
  });

  it("marks a seen transfer removed, and a confirmed for the same block does not undo it", () => {
    const removed = applyEvent(applyEvent([], event(), 1), event({ status: "removed" }), 2);
    expect(removed[0].status).toBe("removed");
    expect(applyEvent(removed, event({ status: "confirmed" }), 3)).toBe(removed);
  });

  // A re-org moves the transfer from block B1 to B2 under the same id. The gateway sends "seen" for B2,
  // then settles "removed" for B1 and "confirmed" for B2 in either order (src/watcher.ts).
  const b1 = { blockHash: "0xB1", blockNumber: "5" };
  const b2 = { blockHash: "0xB2", blockNumber: "6" };
  it.each([
    ["removed B1 before confirmed B2", [event({ ...b1 }), event({ ...b2 }), event({ ...b1, status: "removed" }), event({ ...b2, status: "confirmed" })]],
    ["confirmed B2 before removed B1", [event({ ...b1 }), event({ ...b2 }), event({ ...b2, status: "confirmed" }), event({ ...b1, status: "removed" })]],
    ["removed B1 before seen B2", [event({ ...b1 }), event({ ...b1, status: "removed" }), event({ ...b2 }), event({ ...b2, status: "confirmed" })]],
    // Late events for the old block (for example from the previous leader) must not roll the entry back.
    ["a late seen B1 after B2 confirmed", [event({ ...b1 }), event({ ...b2 }), event({ ...b1, status: "removed" }), event({ ...b2, status: "confirmed" }), event({ ...b1 })]],
    ["a late removed B1 after a repeated seen B1", [event({ ...b1 }), event({ ...b2 }), event({ ...b2, status: "confirmed" }), event({ ...b1 }), event({ ...b1, status: "removed" })]],
    ["B1's first seen arriving after B2 confirmed", [event({ ...b2 }), event({ ...b2, status: "confirmed" }), event({ ...b1 }), event({ ...b1, status: "removed" })]],
  ])("follows a transfer a re-org moved to another block: %s", (_name, events) => {
    let feed: ReturnType<typeof applyEvent> = [];
    events.forEach((e, i) => (feed = applyEvent(feed, e, i)));
    expect(feed).toHaveLength(1);
    expect(feed[0]).toMatchObject({ status: "confirmed", blockHash: "0xB2", blockNumber: "6", receivedAt: 0 });
  });

  it("shows the newer block while both are only seen, and removed once every block is removed", () => {
    let feed = applyEvent([], event({ ...b1 }), 0);
    feed = applyEvent(feed, event({ ...b2 }), 1);
    expect(feed[0]).toMatchObject({ status: "seen", blockHash: "0xB2" });
    feed = applyEvent(feed, event({ ...b2, status: "removed" }), 2);
    expect(feed[0]).toMatchObject({ status: "seen", blockHash: "0xB1" });
    feed = applyEvent(feed, event({ ...b1, status: "removed" }), 3);
    expect(feed[0]).toMatchObject({ status: "removed", blockHash: "0xB1" });
  });

  it("keeps at most FEED_LIMIT entries", () => {
    let feed = applyEvent([], event({ id: "first" }), 0);
    for (let i = 0; i < FEED_LIMIT; i++) feed = applyEvent(feed, event({ id: `e${i}` }), i + 1);
    expect(feed).toHaveLength(FEED_LIMIT);
    expect(feed.some((e) => e.id === "first")).toBe(false);
  });
});

describe("parseTransfer", () => {
  it("accepts a well-formed transfer event", () => {
    expect(parseTransfer(JSON.stringify(event()))).toEqual(event());
  });

  it.each([
    ["not JSON", "nope"],
    ["the ready message", JSON.stringify({ type: "ready", address: "0x1", expiresAt: "x" })],
    ["an unknown status", JSON.stringify(event({ status: "pending" as never }))],
    ["a numeric value", JSON.stringify({ ...event(), value: 1000 })],
    ["a missing txHash", JSON.stringify({ ...event(), txHash: undefined })],
    ["a string chainId", JSON.stringify({ ...event(), chainId: "31337" })],
  ])("refuses %s", (_name, data) => {
    expect(parseTransfer(data)).toBeNull();
  });

  it("refuses binary data", () => {
    expect(parseTransfer(new ArrayBuffer(4))).toBeNull();
  });
});

describe("controlMessage", () => {
  it("names ready and resync (both make the page read the balances again)", () => {
    expect(controlMessage(JSON.stringify({ type: "ready", address: "0x1", expiresAt: "x" }))).toBe("ready");
    expect(controlMessage(JSON.stringify({ type: "resync" }))).toBe("resync");
  });

  it.each([
    ["a transfer event", JSON.stringify(event())],
    ["an unknown type", JSON.stringify({ type: "hello" })],
    ["not JSON", "nope"],
    ["JSON null", "null"],
    ["binary data", new ArrayBuffer(4)],
  ])("ignores %s", (_name, data) => {
    expect(controlMessage(data)).toBeNull();
  });
});

describe("closeReason", () => {
  it("names the gateway's close codes", () => {
    expect(closeReason(4401)).toMatch(/token/);
    expect(closeReason(4408)).toMatch(/in time/);
    expect(closeReason(1001)).toMatch(/shutting down/);
    expect(closeReason(4000)).toBe("closed (4000)");
  });
});
