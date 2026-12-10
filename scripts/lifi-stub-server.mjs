// A stand-in for LI.FI's GET /v1/quote on the local anvil, for the web demo only. Real LI.FI cannot quote
// chain 31337. The answer has the same shape and rules as quoteFor() in test/swap.spec.ts: 1 token in gives
// 2 out, the minimum exactly at the slippage asked for, and calldata for the fake router.
//
//   node scripts/lifi-stub-server.mjs        (after scripts/demo-chain.mjs, which writes the router address)
//
// Listens on 127.0.0.1 only. LIFI_STUB_PORT changes the port (default 58600).

import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeFunctionData, getAddress, isAddress } from "viem";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.LIFI_STUB_PORT ?? 58600);
const ROUTER_ABI = [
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
];

let demo;
try {
  demo = JSON.parse(readFileSync(join(ROOT, "web/public/demo-tokens.json"), "utf8"));
} catch (err) {
  console.error(`lifi-stub: cannot read web/public/demo-tokens.json (${err.code ?? err.name}). Run node scripts/demo-chain.mjs first.`);
  process.exit(1);
}
const router = getAddress(demo.router);
const symbols = new Map(demo.tokens.map((t) => [getAddress(t.address), t.symbol]));

class BadRequest extends Error {}

function param(q, name) {
  const value = q.get(name);
  if (value === null || value === "") throw new BadRequest(`missing ${name}`);
  return value;
}

function address(q, name) {
  const value = param(q, name);
  if (!isAddress(value)) throw new BadRequest(`${name} is not an address`);
  return getAddress(value);
}

function quote(q) {
  const fromChain = Number(param(q, "fromChain"));
  const toChain = Number(param(q, "toChain"));
  if (!Number.isSafeInteger(fromChain) || fromChain !== toChain) throw new BadRequest("only same-chain quotes");
  if (fromChain !== demo.chainId) throw new BadRequest(`only chain ${demo.chainId}`);
  const amountText = param(q, "fromAmount");
  if (!/^[1-9]\d{0,77}$/.test(amountText)) throw new BadRequest("fromAmount must be a positive integer");
  const slippage = Number(param(q, "slippage"));
  if (!(slippage > 0 && slippage < 1)) throw new BadRequest("slippage must be between 0 and 1");
  const fromToken = address(q, "fromToken");
  const toToken = address(q, "toToken");
  const owner = address(q, "fromAddress");
  if (!symbols.has(fromToken) || !symbols.has(toToken)) return null; // LI.FI answers 404 for an unknown route

  const fromAmount = BigInt(amountText);
  const bps = BigInt(Math.round(slippage * 10_000));
  const toAmount = fromAmount * 2n;
  const toAmountMin = (toAmount * (10_000n - bps) + 9_999n) / 10_000n; // rounded up, as the gateway checks
  return {
    id: "demo-stub-quote",
    type: "lifi",
    tool: "demoswap",
    action: {
      fromChainId: fromChain,
      toChainId: toChain,
      fromToken: { address: fromToken.toLowerCase(), symbol: symbols.get(fromToken), decimals: 18 },
      toToken: { address: toToken.toLowerCase(), symbol: symbols.get(toToken), decimals: 18 },
      fromAmount: fromAmount.toString(),
      slippage,
      fromAddress: owner,
      toAddress: owner,
    },
    estimate: {
      tool: "demoswap",
      fromAmount: fromAmount.toString(),
      toAmount: toAmount.toString(),
      toAmountMin: toAmountMin.toString(),
      approvalAddress: router.toLowerCase(),
      executionDuration: 30,
    },
    transactionRequest: {
      from: owner,
      to: router,
      chainId: fromChain,
      value: "0x0",
      gasLimit: "0x30d40",
      data: encodeFunctionData({
        abi: ROUTER_ABI,
        functionName: "swap",
        args: [fromToken, toToken, fromAmount, toAmount, owner],
      }),
    },
  };
}

function send(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (req.method !== "GET" || url.pathname !== "/v1/quote") return send(res, 404, { message: "not found" });
  try {
    const body = quote(url.searchParams);
    if (!body) {
      console.log("lifi-stub: 404 (token not in demo-tokens.json)");
      return send(res, 404, { message: "No available quotes for the requested transfer" });
    }
    console.log(`lifi-stub: quote ${body.action.fromToken.symbol} -> ${body.action.toToken.symbol}, amount ${body.estimate.fromAmount}`);
    send(res, 200, body);
  } catch (err) {
    if (err instanceof BadRequest) {
      console.log(`lifi-stub: 400 (${err.message})`);
      return send(res, 400, { message: err.message });
    }
    console.error(`lifi-stub: 500 (${err?.name ?? "error"})`);
    send(res, 500, { message: "stub error" });
  }
});
server.on("error", (err) => {
  console.error(`lifi-stub: cannot listen on 127.0.0.1:${PORT} (${err.code ?? err.name})`);
  process.exit(1);
});
server.listen(PORT, "127.0.0.1", () => console.log(`lifi-stub: listening on http://127.0.0.1:${PORT} (router ${router})`));
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => server.close(() => process.exit(0)));
