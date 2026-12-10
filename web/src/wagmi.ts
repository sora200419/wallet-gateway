// Wallet and chain setup for the local demo: one chain (anvil, 31337) and two kinds of wallet.
//  - "Browser wallet": MetaMask or any injected wallet, the real flow. The user adds the anvil network and
//    imports an anvil account in the wallet themselves.
//  - "Anvil test account #0 / #1" (dev server only): wagmi's mock connector, which forwards personal_sign
//    (as eth_sign) and eth_sendTransaction to anvil, and anvil signs for its own unlocked default accounts.
//    No private key is in this code or typed anywhere. It is left out of production builds, and it only
//    works against a local anvil.
import { connectorsForWallets, type Wallet, type WalletList } from "@rainbow-me/rainbowkit";
import { injectedWallet } from "@rainbow-me/rainbowkit/wallets";
import { createConfig, createConnector, http } from "wagmi";
import { mock } from "wagmi/connectors";
import { defineChain, type Address } from "viem";

export const ANVIL_RPC_URL = "http://127.0.0.1:58546";

export const anvilChain = defineChain({
  id: 31337,
  name: "Anvil (local)",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [ANVIL_RPC_URL] } },
  testnet: true,
});

// anvil's default accounts #0 and #1 (public test mnemonic; worthless outside a local chain).
export const ANVIL_ACCOUNTS: readonly Address[] = [
  "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
  "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
];

const ICON =
  "data:image/svg+xml;utf8," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 28 28"><rect width="28" height="28" rx="6" fill="#f59e0b"/><path d="M8 20 14 7l6 13h-3l-3-7-3 7z" fill="#111827"/></svg>',
  );

function anvilTestWallet(index: number): () => Wallet {
  return () => ({
    id: `anvil-test-${index}`,
    name: `Anvil test account #${index}`,
    iconUrl: ICON,
    iconBackground: "#f59e0b",
    createConnector: (details) =>
      createConnector((config) => ({
        ...mock({ accounts: [ANVIL_ACCOUNTS[index]], features: { reconnect: true } })(config),
        ...details,
      })),
  });
}

const groups: WalletList = [{ groupName: "Browser wallet", wallets: [injectedWallet] }];
if (import.meta.env.DEV) {
  groups.push({ groupName: "Local test accounts (dev only)", wallets: [anvilTestWallet(0), anvilTestWallet(1)] });
}

// No WalletConnect wallet is listed, so this id is never used to reach WalletConnect's servers.
const connectors = connectorsForWallets(groups, { appName: "wallet-gateway demo", projectId: "local-demo-no-walletconnect" });

export const wagmiConfig = createConfig({
  chains: [anvilChain],
  connectors,
  transports: { [anvilChain.id]: http(ANVIL_RPC_URL, { timeout: 10_000 }) },
});
