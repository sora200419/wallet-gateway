import { ConnectButton } from "@rainbow-me/rainbowkit";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { WaitForTransactionReceiptTimeoutError, createTestClient, erc20Abi, formatUnits, http, isAddress, parseUnits, type Address, type Hash } from "viem";
import { useAccount, usePublicClient, useSendTransaction, useWriteContract } from "wagmi";
import { api, explain } from "./api";
import { useSession, type Session } from "./auth";
import type { FeedEntry } from "./feed";
import { refusedReason } from "./session";
import { SendStopped, isExpired, reviewBuild, sendInOrder, type Built, type Quote } from "./swapView";
import { useFeed, type SocketState } from "./useFeed";
import { ANVIL_RPC_URL, anvilChain } from "./wagmi";

type DemoToken = { symbol: string; address: Address; decimals: number };
type Demo = { chainId: number; router: Address; tokens: DemoToken[]; accounts: Address[] };
type Balances = { address: string; chainId: number; blockNumber: string; native: string; tokens: { token: string; balance: string }[] };

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const firstLine = (err: unknown) => (err instanceof Error ? err.message : String(err)).split("\n")[0];
const RECEIPT_TIMEOUT_MS = 30_000;

/**
 * A sent transaction whose receipt did not come in time has an unknown outcome: it may still be mined.
 * The page then says so with the hash and keeps the send button disabled, so a second click cannot send it
 * again; the user dismisses it after checking.
 */
function outcomeUnknown(hash: Hash) {
  return `No receipt within ${RECEIPT_TIMEOUT_MS / 1000} s for ${hash}. Outcome unknown: it may still be mined. Check the balance before sending again.`;
}

function useNow(intervalMs = 1_000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

function useDemo() {
  return useQuery({
    queryKey: ["demo-tokens"],
    queryFn: async (): Promise<Demo> => {
      const res = await fetch("/demo-tokens.json", { signal: AbortSignal.timeout(5_000) });
      if (!res.ok) throw new Error("web/public/demo-tokens.json is missing: run node scripts/demo-chain.mjs first.");
      return res.json();
    },
    staleTime: Infinity,
  });
}

export function App() {
  const { session, signOut, notice } = useSession();
  const { isConnected } = useAccount();
  const demo = useDemo();
  const queryClient = useQueryClient();

  // Balance refreshes are debounced: one GET per burst of socket events (the limit is 60 a minute).
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const refreshBalances = useCallback(() => {
    clearTimeout(refreshTimer.current);
    refreshTimer.current = setTimeout(() => queryClient.invalidateQueries({ queryKey: ["balances"] }), 400);
  }, [queryClient]);
  const onUnauthorized = useCallback(() => signOut(refusedReason(session, Date.now())), [signOut, session]);
  const { socket, feed } = useFeed(session?.token ?? null, onUnauthorized, refreshBalances);

  return (
    <div className="page">
      <header>
        <div>
          <h1>wallet-gateway</h1>
          <p className="muted">
            Non-custodial: the gateway never holds a key and never signs. Transactions are signed by your wallet (with the dev-only anvil test
            accounts, by the local anvil node).
          </p>
        </div>
        <ConnectButton chainStatus="name" showBalance={false} />
      </header>
      {notice && <p className="notice">{notice}</p>}
      {demo.error && <p className="error">{(demo.error as Error).message}</p>}
      {!isConnected && <p className="muted">Connect a wallet to start. Then sign the Sign-In with Ethereum message.</p>}
      {isConnected && !session && <p className="muted">Connected. Sign the message (RainbowKit asks) to get a session from the gateway.</p>}
      {session && demo.data && (
        <main>
          <AccountPanel session={session} demo={demo.data} socket={socket} onUnauthorized={onUnauthorized} />
          <FeedPanel feed={feed} demo={demo.data} socket={socket} />
          <SendPanel session={session} demo={demo.data} />
          <SwapPanel session={session} demo={demo.data} onUnauthorized={onUnauthorized} />
        </main>
      )}
    </div>
  );
}

function AccountPanel({ session, demo, socket, onUnauthorized }: { session: Session; demo: Demo; socket: SocketState; onUnauthorized: () => void }) {
  const now = useNow();
  const balances = useQuery({
    queryKey: ["balances", session.token],
    queryFn: () => api<Balances>("/account/balances", { token: session.token }),
  });
  useEffect(() => {
    if ((balances.error as { status?: number } | null)?.status === 401) onUnauthorized();
  }, [balances.error, onUnauthorized]);
  const left = Math.max(0, Math.round((Date.parse(session.expiresAt) - now) / 1000));
  const symbolOf = (address: string) => demo.tokens.find((t) => sameAddress(t.address, address))?.symbol ?? short(address);

  return (
    <section>
      <h2>Account</h2>
      <p>
        <code>{session.address}</code>
      </p>
      <p className="muted">
        Session: JWT, {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")} left · live updates: <SocketPill socket={socket} />
      </p>
      {balances.isPending && <p className="muted">Loading balances…</p>}
      {balances.error && <p className="error">{explain(balances.error)}</p>}
      {balances.data && (
        <>
          <table>
            <tbody>
              <tr>
                <td>ETH</td>
                <td className="num">{Number(formatUnits(BigInt(balances.data.native), 18)).toFixed(4)}</td>
              </tr>
              {balances.data.tokens.map((t) => (
                <tr key={t.token}>
                  <td>{symbolOf(t.token)}</td>
                  <td className="num">{formatUnits(BigInt(t.balance), 18)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="muted small">Read by the gateway at block {balances.data.blockNumber} (one block for every balance).</p>
        </>
      )}
      <button onClick={() => balances.refetch()} disabled={balances.isFetching}>
        Refresh
      </button>
    </section>
  );
}

function SocketPill({ socket }: { socket: SocketState }) {
  return (
    <span className={`pill ${socket.status}`}>
      {socket.status}
      {socket.detail ? ` (${socket.detail})` : ""}
    </span>
  );
}

function FeedPanel({ feed, demo, socket }: { feed: FeedEntry[]; demo: Demo; socket: SocketState }) {
  const [mining, setMining] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const symbolOf = (address: string) => demo.tokens.find((t) => sameAddress(t.address, address))?.symbol ?? short(address);

  // anvil mines a block only when a transaction arrives, and "confirmed" needs later blocks. A real chain
  // keeps producing blocks; here a button does it. Dev server only.
  const mine = async () => {
    setMining(true);
    setError(null);
    try {
      await createTestClient({ chain: anvilChain, mode: "anvil", transport: http(ANVIL_RPC_URL, { timeout: 10_000 }) }).mine({ blocks: 1 });
    } catch (err) {
      setError(`Mining failed: ${firstLine(err)}`);
    } finally {
      setMining(false);
    }
  };

  return (
    <section>
      <h2>Live transfers</h2>
      <p className="muted small">
        Pushed over /ws by the gateway's watcher (Redis Pub/Sub). <SocketPill socket={socket} /> "seen" = in a recent block (a re-org could still
        remove it); "confirmed" = the gateway's CONFIRMATIONS blocks sit on top (1 in this demo).
      </p>
      {import.meta.env.DEV && (
        <button onClick={mine} disabled={mining}>
          Mine 1 block (anvil)
        </button>
      )}
      {error && <p className="error">{error}</p>}
      {feed.length === 0 && <p className="muted">No transfers yet. Send some TKA below.</p>}
      <ul className="feed">
        {feed.map((e) => (
          <li key={e.id}>
            <span className={`pill ${e.status}`}>{e.status}</span> {formatUnits(BigInt(e.value), 18)} {symbolOf(e.token)} {short(e.from)} →{" "}
            {short(e.to)} <span className="muted small">block {e.blockNumber}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function SendPanel({ session, demo }: { session: Session; demo: Demo }) {
  const others = demo.accounts.filter((a) => !sameAddress(a, session.address));
  const [token, setToken] = useState<Address>(demo.tokens[0].address);
  const [to, setTo] = useState<string>(others[0] ?? "");
  const [amount, setAmount] = useState("1");
  const [state, setState] = useState<{ busy: boolean; message?: string; error?: string; unknown?: string }>({ busy: false });
  const { writeContractAsync } = useWriteContract();
  const client = usePublicClient();

  const send = async () => {
    if (!isAddress(to)) return setState({ busy: false, error: "The recipient is not an address." });
    let value: bigint;
    try {
      value = parseUnits(amount, 18);
    } catch {
      return setState({ busy: false, error: "The amount is not a number." });
    }
    if (value <= 0n) return setState({ busy: false, error: "The amount must be above 0." });
    setState({ busy: true, message: "Waiting for the wallet…" });
    let hash: Hash | undefined;
    try {
      hash = await writeContractAsync({ address: token, abi: erc20Abi, functionName: "transfer", args: [to, value] });
      setState({ busy: true, message: `Sent ${short(hash)}, waiting for the block…` });
      const receipt = await client!.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS });
      setState({ busy: false, message: receipt.status === "success" ? `Included in block ${receipt.blockNumber}.` : "The transfer reverted." });
    } catch (err) {
      if (hash && err instanceof WaitForTransactionReceiptTimeoutError) setState({ busy: false, unknown: outcomeUnknown(hash) });
      else setState({ busy: false, error: firstLine(err) });
    }
  };

  return (
    <section>
      <h2>Send</h2>
      <div className="row">
        <input value={amount} onChange={(e) => setAmount(e.target.value)} size={8} />
        <select value={token} onChange={(e) => setToken(e.target.value as Address)}>
          {demo.tokens.map((t) => (
            <option key={t.address} value={t.address}>
              {t.symbol}
            </option>
          ))}
        </select>
        <span>to</span>
        <input value={to} onChange={(e) => setTo(e.target.value)} size={44} />
      </div>
      <button onClick={send} disabled={state.busy || !!state.unknown}>
        Sign and send
      </button>
      {state.message && <p className="muted">{state.message}</p>}
      {state.error && <p className="error">{state.error}</p>}
      {state.unknown && (
        <p className="notice">
          {state.unknown} <button onClick={() => setState({ busy: false })}>Dismiss</button>
        </p>
      )}
    </section>
  );
}

function SwapPanel({ session, demo, onUnauthorized }: { session: Session; demo: Demo; onUnauthorized: () => void }) {
  const now = useNow();
  const { address } = useAccount();
  // The send loop runs across renders; it reads the account through a ref so it sees a switch mid-loop.
  const addressRef = useRef(address);
  addressRef.current = address;
  const client = usePublicClient();
  const { sendTransactionAsync } = useSendTransaction();
  const [fromToken, setFromToken] = useState<Address>(demo.tokens[0].address);
  const toToken = demo.tokens.find((t) => !sameAddress(t.address, fromToken))!.address;
  const [amount, setAmount] = useState("1");
  const [slippageBps, setSlippageBps] = useState(50);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [built, setBuilt] = useState<Built | null>(null);
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [unknown, setUnknown] = useState<string | null>(null);
  const symbolOf = (a: string) => demo.tokens.find((t) => sameAddress(t.address, a))?.symbol ?? short(a);

  const fail = (err: unknown) => {
    if ((err as { status?: number }).status === 401) onUnauthorized();
    setError(explain(err));
  };

  const askQuote = async () => {
    setError(null);
    setBuilt(null);
    setLog([]);
    let fromAmount: bigint;
    try {
      fromAmount = parseUnits(amount, 18);
    } catch {
      return setError("The amount is not a number.");
    }
    if (fromAmount <= 0n) return setError("The amount must be above 0.");
    setBusy(true);
    try {
      const body = { chainId: anvilChain.id, fromToken, toToken, fromAmount: fromAmount.toString(), slippageBps };
      setQuote(await api<Quote>("/swap/quotes", { method: "POST", body, token: session.token }));
    } catch (err) {
      setQuote(null);
      fail(err);
    } finally {
      setBusy(false);
    }
  };

  const build = async () => {
    if (!quote) return;
    setError(null);
    setBusy(true);
    try {
      // The gateway may take up to 10 s for the allowance and 30 s for the simulation.
      setBuilt(await api<Built>(`/swap/quotes/${quote.id}/transactions`, { method: "POST", token: session.token, timeoutMs: 45_000 }));
    } catch (err) {
      setBuilt(null);
      fail(err);
    } finally {
      setBusy(false);
    }
  };

  const review = built && quote && address ? reviewBuild(built, quote, { account: address, router: demo.router, chainId: anvilChain.id, symbolOf }) : null;
  const buildExpired = built ? isExpired(built.validUntil, now) : false;

  const signAndSend = async () => {
    if (!built || !review) return;
    setError(null);
    // Checked again at the click: every transaction against the quote. The quote's validity and the
    // account are checked before each transaction by sendInOrder.
    if (review.problems.length > 0) return setError(`Refused to sign: ${review.problems.join("; ")}`);
    setBusy(true);
    const lines: string[] = [];
    let hash: Hash | undefined;
    try {
      await sendInOrder(built.transactions, built.validUntil, {
        now: Date.now,
        account: () => addressRef.current,
        send: async (tx) => {
          hash = undefined;
          // account: wagmi refuses (ConnectorAccountNotFoundError) instead of using whatever account is current.
          hash = await sendTransactionAsync({ account: tx.from, to: tx.to, data: tx.data, value: BigInt(tx.value), chainId: tx.chainId });
          return hash;
        },
        wait: async (h) => (await client!.waitForTransactionReceipt({ hash: h, timeout: RECEIPT_TIMEOUT_MS })).status === "success",
        progress: (i, text) => {
          lines[i] = text;
          setLog([...lines]);
        },
      });
      setQuote(null);
      setBuilt(null);
    } catch (err) {
      if (hash && err instanceof WaitForTransactionReceiptTimeoutError) setUnknown(outcomeUnknown(hash));
      else if (err instanceof SendStopped) setError(err.message);
      else setError(firstLine(err));
      // Any stop needs a new build: this one may be half sent (the approve mined, the swap not), and sending
      // it again would start with the approve. A new build reads the allowance again and simulates again.
      setBuilt(null);
    } finally {
      setBusy(false);
    }
  };

  const secondsLeft = quote ? Math.max(0, Math.round((Date.parse(quote.validUntil) - now) / 1000)) : 0;

  return (
    <section>
      <h2>Swap (same chain)</h2>
      <p className="muted small">
        Quote from the aggregator (a local stand-in for LI.FI) → the gateway checks it, pins router and spender to its config, builds an
        exact-amount approve when one is needed and simulates the transactions on a fork → the page checks them against the quote → your wallet
        signs.
      </p>
      <div className="row">
        <input value={amount} onChange={(e) => setAmount(e.target.value)} size={8} />
        <select value={fromToken} onChange={(e) => setFromToken(e.target.value as Address)}>
          {demo.tokens.map((t) => (
            <option key={t.address} value={t.address}>
              {t.symbol}
            </option>
          ))}
        </select>
        <span>→ {symbolOf(toToken)}</span>
        <label>
          slippage{" "}
          <select value={slippageBps} onChange={(e) => setSlippageBps(Number(e.target.value))}>
            {[10, 50, 100].map((b) => (
              <option key={b} value={b}>
                {b / 100}%
              </option>
            ))}
          </select>
        </label>
      </div>
      <button onClick={askQuote} disabled={busy || !!unknown}>
        Get quote
      </button>
      {quote && (
        <div className="box">
          <p>
            {formatUnits(BigInt(quote.fromAmount), 18)} {symbolOf(quote.fromToken)} → {formatUnits(BigInt(quote.toAmount), 18)} {symbolOf(quote.toToken)}{" "}
            <span className="muted">(at least {formatUnits(BigInt(quote.toAmountMin), 18)}, via {quote.tool ?? "?"})</span>
          </p>
          <p className={secondsLeft === 0 ? "error" : "muted"}>{secondsLeft > 0 ? `Valid for ${secondsLeft} s` : "Expired: ask for a new quote."}</p>
          {!built && (
            <button onClick={build} disabled={busy || !!unknown}>
              Build transactions (checks + simulation)
            </button>
          )}
        </div>
      )}
      {built && review && (
        <div className="box">
          <p>Unsigned transactions (no nonce, no gas, no signature: the wallet adds those):</p>
          <ol>
            {review.steps.map((step, i) => (
              <li key={i}>
                {step.text}
                {step.problem && <span className="error"> ({step.problem})</span>}
              </li>
            ))}
          </ol>
          <p className="muted small">
            Simulated at block {built.simulation.blockNumber}: pays {formatUnits(BigInt(built.simulation.paid), 18)} {symbolOf(quote?.fromToken ?? fromToken)},
            receives {formatUnits(BigInt(built.simulation.received), 18)} {symbolOf(quote?.toToken ?? toToken)}.
          </p>
          {review.problems.length > 0 && <p className="error">Not signing: these transactions do not match the quote.</p>}
          <button onClick={signAndSend} disabled={busy || buildExpired || review.problems.length > 0 || !!unknown}>
            {buildExpired
              ? "Expired: ask for a new quote"
              : `Sign and send ${built.transactions.length} transaction${built.transactions.length > 1 ? "s" : ""}`}
          </button>
        </div>
      )}
      {log.length > 0 && (
        <ul className="small">
          {log.map((l, i) => (
            <li key={i}>{l}</li>
          ))}
        </ul>
      )}
      {error && <p className="error">{error}</p>}
      {unknown && (
        <p className="notice">
          {unknown} <button onClick={() => setUnknown(null)}>Dismiss</button>
        </p>
      )}
    </section>
  );
}
