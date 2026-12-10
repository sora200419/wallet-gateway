import { Injectable } from "@nestjs/common";

import { Database } from "./database";

export type AuditAction = "sign_in";
export type AuditResult = "ok" | "refused";

export interface AuditEntry {
  action: AuditAction;
  result: AuditResult;
  /** Why it was refused (a short code such as "wrong_domain"); null when it succeeded. */
  reason?: string;
  /** The address the request claimed or proved, if known. */
  address?: string;
  chainId?: number;
  ip?: string;
}

/**
 * Append-only record of security-relevant actions in PostgreSQL (`audit_log`, migrations/001).
 * Never JWTs, signatures or signed messages: only who, when, what, the result and where from.
 */
@Injectable()
export class Audit {
  constructor(private readonly db: Database) {}

  async record(entry: AuditEntry): Promise<void> {
    await this.db.query(
      "INSERT INTO audit_log (action, result, reason, address, chain_id, ip) VALUES ($1, $2, $3, $4, $5, $6)",
      [entry.action, entry.result, entry.reason ?? null, entry.address ?? null, entry.chainId ?? null, entry.ip ?? null],
    );
  }
}
