// What the page shows and checks about a built swap before the wallet signs it. Pure, so it is tested.
// The gateway already checks all of this; the page checks again because it is what the user is about to
// sign, and a label like "exact amount" must be true for the transaction it sits next to.
import { decodeFunctionData, erc20Abi, formatUnits, type Address, type Hex } from "viem";

export type Quote = {
  id: string;
  fromToken: Address;
  toToken: Address;
  fromAmount: string;
  toAmount: string;
  toAmountMin: string;
  slippageBps: number;
  tool: string | null;
  validUntil: string;
};
export type UnsignedTx = { from: Address; to: Address; data: Hex; value: string; chainId: number };
export type Built = {
  quoteId: string;
  validUntil: string;
  transactions: UnsignedTx[];
  simulation: { blockNumber: string; paid: string; received: string };
};

export const ROUTER_ABI = [
  {
    type: "function",
    name: "swap",
    stateMutability: "nonpayable",
    inputs: [
      { name: "tokenIn", type: "address" },
      { name: "tokenOut", type: "address" },
      { name: "amountIn", type: "uint256" },
      { name: "amountOut", type: "uint256" },
      { name: "recipient", type: "address" },
    ],
    outputs: [],
  },
] as const;

export type Context = {
  account: Address;
  /** The router and approval address the demo was deployed with (the gateway's SWAP_ROUTER / SWAP_SPENDER). */
  router: Address;
  chainId: number;
  symbolOf: (address: string) => string;
};
export type Step = { text: string; problem?: string };

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const amount = (v: bigint) => formatUnits(v, 18);

/** True from `validUntil` on: the gateway refuses to build then, and the page refuses to sign. */
export function isExpired(validUntil: string, now: number): boolean {
  const end = Date.parse(validUntil);
  return !Number.isFinite(end) || now >= end;
}

function reviewTx(tx: UnsignedTx, quote: Quote, ctx: Context): Step & { isSwap: boolean } {
  const problems: string[] = [];
  if (!same(tx.from, ctx.account)) problems.push("not from your account");
  if (tx.chainId !== ctx.chainId) problems.push(`for chain ${tx.chainId}, not ${ctx.chainId}`);
  if (BigInt(tx.value) !== 0n) problems.push("sends ETH along");

  let call: { functionName: string; args?: readonly unknown[] } | null = null;
  try {
    call = decodeFunctionData({ abi: erc20Abi, data: tx.data });
  } catch {
    call = null;
  }
  if (call) {
    if (call.functionName !== "approve") {
      return { text: `${ctx.symbolOf(tx.to)}.${call.functionName}(…)`, problem: "an unexpected token call", isSwap: false };
    }
    const [spender, value] = call.args as readonly [Address, bigint];
    if (!same(tx.to, quote.fromToken)) problems.push("approves a token other than the one sold");
    if (!same(spender, ctx.router)) problems.push(`approves ${short(spender)}, not the configured spender`);
    let text: string;
    if (value === 0n) text = `${ctx.symbolOf(tx.to)}.approve(${short(spender)}, 0): resets the allowance first (this token requires it)`;
    else if (value === BigInt(quote.fromAmount)) text = `${ctx.symbolOf(tx.to)}.approve(${short(spender)}, ${amount(value)}): exactly this swap's amount, not unlimited`;
    else {
      text = `${ctx.symbolOf(tx.to)}.approve(${short(spender)}, ${amount(value)})`;
      problems.push(`approves ${amount(value)}, not the quoted ${amount(BigInt(quote.fromAmount))}`);
    }
    return { text, problem: problems.join("; ") || undefined, isSwap: false };
  }

  try {
    const swap = decodeFunctionData({ abi: ROUTER_ABI, data: tx.data });
    const [tokenIn, tokenOut, amountIn, amountOut, recipient] = swap.args;
    if (!same(tx.to, ctx.router)) problems.push(`sent to ${short(tx.to)}, not the configured router`);
    if (!same(tokenIn, quote.fromToken) || !same(tokenOut, quote.toToken)) problems.push("swaps other tokens than quoted");
    if (amountIn !== BigInt(quote.fromAmount)) problems.push("sells another amount than quoted");
    if (amountOut < BigInt(quote.toAmountMin)) problems.push("delivers less than the quoted minimum");
    if (!same(recipient, ctx.account)) problems.push(`pays out to ${short(recipient)}, not you`);
    const text = `router ${short(tx.to)}.swap(${amount(amountIn)} ${ctx.symbolOf(tokenIn)} → ${amount(amountOut)} ${ctx.symbolOf(tokenOut)}, to ${short(recipient)})`;
    return { text, problem: problems.join("; ") || undefined, isSwap: true };
  } catch {
    return { text: `call to ${short(tx.to)}`, problem: "calldata not recognised", isSwap: false };
  }
}

/** Thrown when sending stops on purpose (expired, reverted); the message is for the user. */
export class SendStopped extends Error {}

export type SendDeps<H> = {
  now: () => number;
  /** The wallet's connected account right now (it can change while an earlier transaction is pending). */
  account: () => string | undefined;
  /** Asks the wallet to sign and send one transaction; gives its hash. */
  send: (tx: UnsignedTx) => Promise<H>;
  /** Waits for the receipt; true if it succeeded. */
  wait: (hash: H) => Promise<boolean>;
  progress: (index: number, text: string) => void;
};

/**
 * Sends the built transactions in order, each after the previous one is mined. Before the page asks the
 * wallet for each transaction, it checks again that the quote is still valid and that the wallet is still on
 * the account the transaction is from: a slow approve must not lead to a swap sent after the quote expired,
 * or from another account. Not covered: a wallet prompt that is left open past `validUntil` and then signed
 * (the wallet broadcasts it; the page cannot stop it). The real fix is an on-chain deadline in the router
 * call; until then the router's minimum output is the only protection.
 */
export async function sendInOrder<H>(transactions: UnsignedTx[], validUntil: string, deps: SendDeps<H>): Promise<void> {
  const n = transactions.length;
  for (const [i, tx] of transactions.entries()) {
    if (isExpired(validUntil, deps.now())) {
      throw new SendStopped(
        i === 0
          ? "This build has expired: ask for a new quote."
          : `The quote expired after transaction ${i} of ${n} was mined: transaction ${i + 1} was not sent. Ask for a new quote (an allowance set by an approve stays).`,
      );
    }
    const account = deps.account();
    if (!account || !same(account, tx.from)) {
      throw new SendStopped(
        `The wallet is no longer on ${short(tx.from)}: transaction ${i + 1} of ${n} was not sent${i > 0 ? " (the earlier ones were mined)" : ""}.`,
      );
    }
    deps.progress(i, `${i + 1}/${n}: waiting for the wallet…`);
    const hash = await deps.send(tx);
    deps.progress(i, `${i + 1}/${n}: ${String(hash).slice(0, 10)}… sent, waiting for the block…`);
    if (!(await deps.wait(hash))) {
      deps.progress(i, `${i + 1}/${n}: ${String(hash).slice(0, 10)}… REVERTED`);
      throw new SendStopped("A transaction reverted; the rest were not sent.");
    }
    deps.progress(i, `${i + 1}/${n}: ${String(hash).slice(0, 10)}… included`);
  }
}

/** Every transaction described, and what (if anything) is wrong. Signing is refused when `problems` is not empty. */
export function reviewBuild(built: Built, quote: Quote, ctx: Context): { steps: Step[]; problems: string[] } {
  const reviewed = built.transactions.map((tx) => reviewTx(tx, quote, ctx));
  const problems = reviewed.flatMap((s, i) => (s.problem ? [`transaction ${i + 1}: ${s.problem}`] : []));
  const swaps = reviewed.filter((s) => s.isSwap).length;
  if (swaps !== 1 || !reviewed.at(-1)?.isSwap) problems.push("expected exactly one swap, as the last transaction");
  return { steps: reviewed.map(({ text, problem }) => ({ text, problem })), problems };
}
