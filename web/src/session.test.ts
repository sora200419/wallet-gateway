import { describe, expect, it } from "vitest";
import { DISCONNECTED, EXPIRED, LEFT_CHAIN, REFUSED, SWITCHED_ACCOUNT, refusedReason, sessionProblem } from "./session";

const session = { address: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266", expiresAt: "2026-12-11T10:15:00.000Z" };
const end = Date.parse(session.expiresAt);
const wallet = { isConnected: true, address: session.address.toLowerCase(), chainId: 31337 };

describe("sessionProblem", () => {
  it("keeps a session for the same address (any case) on the same chain before expiry", () => {
    expect(sessionProblem(session, wallet, end - 1, 31337)).toBeNull();
  });
  it("drops it at expiry", () => {
    expect(sessionProblem(session, wallet, end, 31337)).toBe(EXPIRED);
  });
  it("drops it when the wallet disconnects", () => {
    expect(sessionProblem(session, { isConnected: false }, end - 1, 31337)).toBe(DISCONNECTED);
  });
  it("drops it when the wallet switches account", () => {
    expect(sessionProblem(session, { ...wallet, address: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" }, end - 1, 31337)).toBe(SWITCHED_ACCOUNT);
  });
  it("drops it when the wallet leaves the chain", () => {
    expect(sessionProblem(session, { ...wallet, chainId: 1 }, end - 1, 31337)).toBe(LEFT_CHAIN);
  });
  it("drops a session whose expiry cannot be read", () => {
    expect(sessionProblem({ ...session, expiresAt: "?" }, wallet, 0, 31337)).toBe(EXPIRED);
  });
});

describe("refusedReason", () => {
  it("says expired for a 401 or 4401 at the token's expiry", () => {
    expect(refusedReason(session, end)).toBe(EXPIRED);
  });
  it("says refused before the expiry", () => {
    expect(refusedReason(session, end - 1)).toBe(REFUSED);
    expect(refusedReason(null, end)).toBe(REFUSED);
  });
});
