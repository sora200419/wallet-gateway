// Sign-In with Ethereum through RainbowKit, against the gateway's module A:
//   getNonce      -> GET  /auth/nonce        (one-time nonce, 5 minutes, consumed with GETDEL)
//   createMessage -> an EIP-4361 message bound to this page's host (the gateway's SIWE_DOMAIN), chain and nonce
//   wallet signs  -> personal_sign (RainbowKit asks the wallet)
//   verify        -> POST /auth/verify       (returns a 15-minute JWT)
// The JWT lives in React state only (not localStorage): a reload signs out. It is dropped on expiry, on a
// 401, when the wallet switches account or chain, and when the wallet disconnects.
import {
  RainbowKitAuthenticationProvider,
  createAuthenticationAdapter,
  type AuthenticationStatus,
} from "@rainbow-me/rainbowkit";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { createSiweMessage } from "viem/siwe";
import { useAccount } from "wagmi";
import { ApiError, api, explain } from "./api";
import { EXPIRED, sessionProblem } from "./session";
import { anvilChain } from "./wagmi";

export type Session = { token: string; address: string; expiresAt: string };

type SessionContextValue = { session: Session | null; signOut: (reason?: string) => void; notice: string | null };
const SessionContext = createContext<SessionContextValue>({ session: null, signOut: () => {}, notice: null });
export const useSession = () => useContext(SessionContext);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const { address, chainId, isConnected } = useAccount();

  const signOut = useCallback((reason?: string) => {
    setSession(null);
    setNotice(reason ?? null);
  }, []);

  // A session belongs to one address on one chain (rules in session.ts, tested).
  useEffect(() => {
    if (!session) return;
    const problem = sessionProblem(session, { isConnected, address, chainId }, Date.now(), anvilChain.id);
    if (problem) signOut(problem);
  }, [session, address, chainId, isConnected, signOut]);

  // A JWT cannot be revoked; it is simply not used after it expires.
  useEffect(() => {
    if (!session) return;
    const ms = Math.max(0, Date.parse(session.expiresAt) - Date.now());
    const timer = setTimeout(() => signOut(EXPIRED), ms);
    return () => clearTimeout(timer);
  }, [session, signOut]);

  const adapter = useMemo(
    () =>
      createAuthenticationAdapter<string>({
        getNonce: async () => (await api<{ nonce: string }>("/auth/nonce")).nonce,
        createMessage: ({ nonce, address, chainId }) =>
          createSiweMessage({
            domain: window.location.host,
            uri: window.location.origin,
            address,
            chainId,
            nonce,
            version: "1",
            statement: "Sign in to the wallet-gateway local demo. This does not move any funds.",
            issuedAt: new Date(),
            expirationTime: new Date(Date.now() + 5 * 60_000),
          }),
        verify: async ({ message, signature }) => {
          try {
            const result = await api<Session>("/auth/verify", { method: "POST", body: { message, signature } });
            setSession(result);
            setNotice(null);
            return true;
          } catch (err) {
            // A 401 here is the gateway refusing the signed message, not an expired session.
            const why =
              err instanceof ApiError && err.status === 401
                ? `the gateway refused the signed message (domain, chain, nonce, expiry or signature). Open the page at http://localhost:5173 and try again.`
                : explain(err);
            setNotice(`Sign-in refused: ${why}`);
            return false;
          }
        },
        signOut: async () => signOut(),
      }),
    [signOut],
  );

  const status: AuthenticationStatus = session ? "authenticated" : "unauthenticated";
  const value = useMemo(() => ({ session, signOut, notice }), [session, signOut, notice]);
  return (
    <RainbowKitAuthenticationProvider adapter={adapter} status={status}>
      <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
    </RainbowKitAuthenticationProvider>
  );
}
