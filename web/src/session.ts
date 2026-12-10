// When the page drops its JWT, as a pure function so the rules are tested. A session belongs to one address
// on one chain and lasts until the token's expiry; a JWT cannot be revoked, so the page simply stops using it.
export const EXPIRED = "The session expired (15 minutes): sign in again.";
export const DISCONNECTED = "The wallet disconnected.";
export const SWITCHED_ACCOUNT = "The wallet switched account: sign in again.";
export const LEFT_CHAIN = "The wallet left the anvil network: sign in again.";
export const REFUSED = "The gateway refused the token: sign in again.";

export type SessionLike = { address: string; expiresAt: string };
export type WalletState = { isConnected: boolean; address?: string; chainId?: number };

/** Why this session must be dropped now, or null to keep it. */
export function sessionProblem(session: SessionLike, wallet: WalletState, now: number, chainId: number): string | null {
  const end = Date.parse(session.expiresAt);
  if (!Number.isFinite(end) || now >= end) return EXPIRED;
  if (!wallet.isConnected) return DISCONNECTED;
  if (wallet.address?.toLowerCase() !== session.address.toLowerCase()) return SWITCHED_ACCOUNT;
  if (wallet.chainId !== chainId) return LEFT_CHAIN;
  return null;
}

/** The message for a 401 or a 4401 close: at the token's expiry that is just the expiry, not a refusal. */
export function refusedReason(session: SessionLike | null, now: number): string {
  if (session && now >= Date.parse(session.expiresAt)) return EXPIRED;
  return REFUSED;
}
