import { describe, expect, it } from "vitest";
import { encodeFunctionData, erc20Abi, maxUint256, type Address, type Hex } from "viem";
import { ROUTER_ABI, SendStopped, isExpired, reviewBuild, sendInOrder, type Built, type Context, type Quote, type UnsignedTx } from "./swapView";

const ME = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as Address;
const OTHER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as Address;
const TKA = "0x700b6A60ce7EaaEA56F065753d8dcB9653dbAD35" as Address;
const TKB = "0xA15BB66138824a1c7167f5E85b957d04Dd34E468" as Address;
const ROUTER = "0xb19b36b1456E65E3A6D514D3F715f204BD59f431" as Address;
const ONE = 10n ** 18n;

const quote: Quote = {
  id: "q1",
  fromToken: TKA,
  toToken: TKB,
  fromAmount: ONE.toString(),
  toAmount: (2n * ONE).toString(),
  toAmountMin: ((2n * ONE * 9950n) / 10000n).toString(),
  slippageBps: 50,
  tool: "demoswap",
  validUntil: "2026-12-11T10:00:30.000Z",
};
const ctx: Context = { account: ME, router: ROUTER, chainId: 31337, symbolOf: (a) => (a.toLowerCase() === TKA.toLowerCase() ? "TKA" : "TKB") };

const tx = (to: Address, data: Hex, over: Partial<UnsignedTx> = {}): UnsignedTx => ({ from: ME, to, data, value: "0", chainId: 31337, ...over });
const approve = (spender: Address, value: bigint, token = TKA) =>
  tx(token, encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, value] }));
const swap = (over: { tokenIn?: Address; tokenOut?: Address; amountIn?: bigint; amountOut?: bigint; recipient?: Address; to?: Address } = {}) =>
  tx(
    over.to ?? ROUTER,
    encodeFunctionData({
      abi: ROUTER_ABI,
      functionName: "swap",
      args: [over.tokenIn ?? TKA, over.tokenOut ?? TKB, over.amountIn ?? ONE, over.amountOut ?? 2n * ONE, over.recipient ?? ME],
    }),
  );
const built = (transactions: UnsignedTx[]): Built => ({
  quoteId: "q1",
  validUntil: quote.validUntil,
  transactions,
  simulation: { blockNumber: "1", paid: ONE.toString(), received: (2n * ONE).toString() },
});

describe("reviewBuild", () => {
  it("passes an exact approve to the configured spender, then the swap, and says so", () => {
    const { steps, problems } = reviewBuild(built([approve(ROUTER, ONE), swap()]), quote, ctx);
    expect(problems).toEqual([]);
    expect(steps[0].text).toMatch(/exactly this swap's amount, not unlimited/);
    expect(steps[1].text).toMatch(/^router .*swap\(1 TKA → 2 TKB/);
  });

  it("passes a swap alone (the allowance already covers it)", () => {
    expect(reviewBuild(built([swap()]), quote, ctx).problems).toEqual([]);
  });

  it("labels approve(0) as a reset, not as the swap's amount", () => {
    const { steps, problems } = reviewBuild(built([approve(ROUTER, 0n), approve(ROUTER, ONE), swap()]), quote, ctx);
    expect(problems).toEqual([]);
    expect(steps[0].text).toMatch(/resets the allowance/);
    expect(steps[0].text).not.toMatch(/exactly/);
  });

  it.each([
    ["an unlimited approve", [approve(ROUTER, maxUint256), swap()], /not the quoted/],
    ["an approve for another amount", [approve(ROUTER, ONE + 1n), swap()], /not the quoted/],
    ["an approve to another spender", [approve(OTHER, ONE), swap()], /not the configured spender/],
    ["an approve on another token", [approve(ROUTER, ONE, TKB), swap()], /other than the one sold/],
    ["a swap sent to another contract", [swap({ to: OTHER })], /not the configured router/],
    ["a swap paying someone else", [swap({ recipient: OTHER })], /not you/],
    ["a swap selling more", [swap({ amountIn: 2n * ONE })], /another amount/],
    ["a swap below the minimum", [swap({ amountOut: 1n })], /less than the quoted minimum/],
    ["a swap selling another token", [swap({ tokenIn: TKB })], /other tokens/],
    ["a swap buying another token", [swap({ tokenOut: OTHER })], /other tokens/],
    ["a transaction from another account", [tx(ROUTER, swap().data, { from: OTHER })], /not from your account/],
    ["a transaction for another chain", [tx(ROUTER, swap().data, { chainId: 1 })], /chain 1/],
    ["ETH sent along", [tx(ROUTER, swap().data, { value: "1" })], /ETH/],
    ["a token transfer", [tx(TKA, encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [OTHER, ONE] })), swap()], /unexpected token call/],
    ["unknown calldata", [tx(ROUTER, "0xdeadbeef")], /not recognised/],
    ["no swap at all", [approve(ROUTER, ONE)], /exactly one swap/],
    ["the swap before the approve", [swap(), approve(ROUTER, ONE)], /exactly one swap, as the last/],
  ])("refuses %s", (_name, transactions, reason) => {
    const { problems } = reviewBuild(built(transactions as UnsignedTx[]), quote, ctx);
    expect(problems.join("\n")).toMatch(reason as RegExp);
  });

  it("does not call an unlimited approve 'not unlimited'", () => {
    const { steps } = reviewBuild(built([approve(ROUTER, maxUint256), swap()]), quote, ctx);
    expect(steps[0].text).not.toMatch(/not unlimited/);
    expect(steps[0].problem).toBeDefined();
  });
});

describe("sendInOrder", () => {
  const end = Date.parse(quote.validUntil);
  // A fake clock that the wallet "spends" time on: each send and each wait moves it forward.
  const harness = (start: number, step: number, mined = () => true, accountAfterFirst: Address = ME) => {
    let clock = start;
    const sent: UnsignedTx[] = [];
    const deps = {
      now: () => clock,
      // The wallet may switch account while the first transaction is pending.
      account: () => (sent.length === 0 ? ME : accountAfterFirst),
      send: async (t: UnsignedTx) => {
        clock += step;
        sent.push(t);
        return `0xhash${sent.length}`;
      },
      wait: async () => {
        clock += step;
        return mined();
      },
      progress: () => {},
    };
    return { deps, sent };
  };
  const txs = [approve(ROUTER, ONE), swap()];

  it("sends every transaction in order while the quote is valid", async () => {
    const { deps, sent } = harness(end - 10_000, 1_000);
    await sendInOrder(txs, quote.validUntil, deps);
    expect(sent).toEqual(txs);
  });

  it("sends nothing once the quote has expired", async () => {
    const { deps, sent } = harness(end, 1_000);
    await expect(sendInOrder(txs, quote.validUntil, deps)).rejects.toThrow(/This build has expired/);
    expect(sent).toHaveLength(0);
  });

  it("does not send the swap when the approve took past the quote's expiry", async () => {
    const { deps, sent } = harness(end - 1_000, 800); // approve sent at end-200, mined at end+600
    const result = sendInOrder(txs, quote.validUntil, deps);
    await expect(result).rejects.toBeInstanceOf(SendStopped);
    await expect(result).rejects.toThrow(/after transaction 1 of 2 was mined: transaction 2 was not sent/);
    expect(sent).toEqual([txs[0]]);
  });

  it("does not send the swap when the wallet switched account after the approve", async () => {
    const { deps, sent } = harness(end - 10_000, 1, () => true, OTHER);
    await expect(sendInOrder(txs, quote.validUntil, deps)).rejects.toThrow(/no longer on 0xf39F…2266: transaction 2 of 2 was not sent/);
    expect(sent).toEqual([txs[0]]);
  });

  it("sends nothing when no wallet account is connected", async () => {
    const { deps, sent } = harness(end - 10_000, 1);
    await expect(sendInOrder(txs, quote.validUntil, { ...deps, account: () => undefined })).rejects.toBeInstanceOf(SendStopped);
    expect(sent).toHaveLength(0);
  });

  it("stops after a reverted transaction", async () => {
    const { deps, sent } = harness(end - 10_000, 1, () => false);
    await expect(sendInOrder(txs, quote.validUntil, deps)).rejects.toThrow(/reverted; the rest were not sent/);
    expect(sent).toEqual([txs[0]]);
  });
});

describe("isExpired", () => {
  const end = Date.parse(quote.validUntil);
  it("is false 1 ms before validUntil and true from it on", () => {
    expect(isExpired(quote.validUntil, end - 1)).toBe(false);
    expect(isExpired(quote.validUntil, end)).toBe(true);
    expect(isExpired(quote.validUntil, end + 60_000)).toBe(true);
  });
  it("treats an unreadable date as expired", () => {
    expect(isExpired("not a date", 0)).toBe(true);
  });
});
