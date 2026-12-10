// Demo setup on the local anvil (chain 31337), for the web demo only: never run against a real chain.
//
//   node scripts/demo-chain.mjs
//
// 1. Deploys two test tokens (TKA, TKB) and the fake router from test/fixtures/swap-contracts.json, sent
//    from anvil's default account #9. anvil holds its default accounts unlocked, so nothing here has a key.
//    On a fresh anvil the addresses are always the same; on a chain that already has them, they are reused.
// 2. Tops up TKA and TKB for anvil accounts #0 and #1 (the demo wallets).
// 3. Clears the watcher's cursor in Redis if its block is no longer on the chain (anvil restarted empty but
//    Redis kept the old cursor: the watcher would wait for that block and push nothing).
// 4. Writes web/public/demo-tokens.json and prints the .env lines the gateway needs for the demo.
//
// RPC_URL and REDIS_URL default to the docker compose ports.

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Redis from "ioredis";
import {
  createPublicClient,
  createWalletClient,
  erc20Abi,
  getAddress,
  getContractAddress,
  http,
  parseUnits,
} from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { foundry } from "viem/chains";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RPC_URL = process.env.RPC_URL ?? "http://127.0.0.1:58546";
const REDIS_URL = process.env.REDIS_URL ?? "redis://127.0.0.1:56380";
const SIM_RPC_URL = process.env.DEMO_SIM_RPC_URL ?? "http://127.0.0.1:58547";
const STUB_PORT = Number(process.env.LIFI_STUB_PORT ?? 58600);
const CHAIN_ID = 31337;
// anvil's default mnemonic is public: these accounts only mean something on a local chain.
const ANVIL_MNEMONIC = "test test test test test test test test test test test junk";
const accountAt = (i) => mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: i }).address;
const DEPLOYER = accountAt(9);
const WALLETS = [accountAt(0), accountAt(1)];
const TOP_UP = parseUnits("1000", 18);
const MINT_ABI = [
  {
    type: "function",
    name: "mint",
    stateMutability: "nonpayable",
    inputs: [
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
    ],
    outputs: [],
  },
];

const transport = http(RPC_URL, { timeout: 10_000, retryCount: 1 });
const chain = { ...foundry, id: CHAIN_ID };
const pub = createPublicClient({ chain, transport });
// A JSON-RPC account (an address, no key): anvil signs eth_sendTransaction for its unlocked accounts.
const wallet = createWalletClient({ account: DEPLOYER, chain, transport });

function fail(message) {
  console.error(`demo-chain: ${message}`);
  process.exit(1);
}

async function checkChain() {
  let id;
  try {
    id = await pub.getChainId();
  } catch (err) {
    fail(`cannot reach anvil at ${RPC_URL} (${err?.shortMessage ?? err?.name ?? "error"}). Is docker compose up?`);
  }
  if (id !== CHAIN_ID) fail(`chain id is ${id}, expected ${CHAIN_ID}: this script only runs on the local anvil`);
}

async function deployAll(contracts) {
  // On a fresh anvil, the deployer's nonces 0, 1, 2 give the same three addresses every time.
  const planned = [0, 1, 2].map((nonce) => getContractAddress({ from: DEPLOYER, nonce: BigInt(nonce) }));
  const codes = await Promise.all(planned.map((address) => pub.getCode({ address })));
  if (codes.every((code) => code && code !== "0x")) {
    console.log("demo-chain: contracts already deployed, reusing them");
    return planned.map((address) => getAddress(address)); // not .map(getAddress): the index would be read as a chain id
  }
  const nonce = await pub.getTransactionCount({ address: DEPLOYER });
  if (nonce !== 0) {
    fail(
      `account #9 has sent ${nonce} transactions but the demo contracts are not at their usual addresses. ` +
        "Restart anvil (docker compose restart anvil) and run this again.",
    );
  }
  const deployed = [];
  for (const name of ["ApprovableToken", "ApprovableToken", "FakeRouter"]) {
    const { abi, bytecode } = contracts[name];
    const hash = await wallet.deployContract({ abi, bytecode });
    const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 30_000 });
    if (receipt.status !== "success" || !receipt.contractAddress) fail(`deploying ${name} failed`);
    deployed.push(getAddress(receipt.contractAddress));
  }
  console.log("demo-chain: deployed TKA, TKB and FakeRouter");
  return deployed;
}

async function topUp(token, to) {
  const balance = await pub.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [to] });
  if (balance >= TOP_UP) return;
  const hash = await wallet.writeContract({ address: token, abi: MINT_ABI, functionName: "mint", args: [to, TOP_UP - balance] });
  const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 30_000 });
  if (receipt.status !== "success") fail(`minting to ${to} failed`);
}

async function clearStaleCursor() {
  const redis = new Redis(REDIS_URL, { lazyConnect: true, connectTimeout: 5_000, commandTimeout: 5_000, maxRetriesPerRequest: 1 });
  redis.on("error", () => {}); // reported through the rejected command below
  try {
    await redis.connect();
    const raw = await redis.get("watcher:cursor");
    if (!raw) return;
    let cursor;
    try {
      cursor = JSON.parse(raw);
    } catch {
      cursor = null;
    }
    let onChain = false;
    if (cursor?.number !== undefined && cursor?.hash) {
      // Only "anvil is behind the cursor" or "another block at that height" counts as stale. Any other RPC
      // error is unknown, not "not found": stop instead of deleting pending confirmations.
      const head = await pub.getBlockNumber();
      if (BigInt(cursor.number) <= head) {
        const block = await pub.getBlock({ blockNumber: BigInt(cursor.number) });
        onChain = block.hash === cursor.hash;
      }
    }
    if (onChain) return;
    await redis.del("watcher:cursor", "watcher:pending");
    console.log("demo-chain: the watcher's cursor pointed at a block anvil no longer has; cleared it (the watcher starts again from the head)");
  } catch (err) {
    fail(`cannot check the watcher cursor (Redis at ${REDIS_URL}, anvil at ${RPC_URL}): ${err?.shortMessage ?? err?.message ?? "error"}; nothing was deleted unless a line above says so`);
  } finally {
    redis.disconnect();
  }
}

process.on("unhandledRejection", (err) => fail(err?.shortMessage ?? err?.message ?? String(err)));

await checkChain();
const contracts = JSON.parse(readFileSync(join(ROOT, "test/fixtures/swap-contracts.json"), "utf8"));
const [tka, tkb, router] = await deployAll(contracts);
// The deployer needs ETH for gas; anvil gives its default accounts 10,000 ETH, so this only fails on a
// chain that is not a fresh anvil.
for (const token of [tka, tkb]) for (const to of WALLETS) await topUp(token, to);
await clearStaleCursor();

const demo = {
  chainId: CHAIN_ID,
  rpcUrl: RPC_URL,
  router,
  tokens: [
    { symbol: "TKA", address: tka, decimals: 18 },
    { symbol: "TKB", address: tkb, decimals: 18 },
  ],
  accounts: WALLETS,
};
const out = join(ROOT, "web/public/demo-tokens.json");
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(demo, null, 2) + "\n");
console.log(`demo-chain: wrote ${out}`);

console.log(`
Add or change these lines in .env, then restart the gateway (pnpm start):

SIWE_DOMAIN=localhost:5173
TRUST_PROXY_HOPS=0
CONFIRMATIONS=1
WATCH_TOKENS=${tka},${tkb}
SWAP_TOKENS=${tka},${tkb}
SWAP_ROUTER=${router}
SWAP_SPENDER=${router}
SIM_RPC_URL=${SIM_RPC_URL}
LIFI_API_URL=http://127.0.0.1:${STUB_PORT}

Then: docker compose --profile demo up -d --force-recreate anvil-sim   (the fork must start after this script)
      node scripts/lifi-stub-server.mjs
`);
