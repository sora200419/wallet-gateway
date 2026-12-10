import { ArgumentsHost, Catch, ExceptionFilter, HttpException } from "@nestjs/common";
import type { Response } from "express";

import { describe } from "./common";

/** Every error code the API returns. Responses always look like { error: { code, message } }. */
export type ErrorCode =
  | "BAD_REQUEST"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "PAYLOAD_TOO_LARGE"
  | "UNSUPPORTED_MEDIA_TYPE"
  | "RATE_LIMITED"
  | "CLIENT_ERROR"
  // Module C (swap quotes)
  | "NO_ROUTE"
  | "QUOTE_REJECTED"
  | "QUOTE_EXPIRED"
  | "SIMULATION_FAILED"
  | "UNAVAILABLE"
  | "INTERNAL";

/** Thrown by our own code when the client should see a specific code and message. */
export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
    /** Sent as the Retry-After header when set. */
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "AppError";
  }
}

const CODE_BY_STATUS: Record<number, ErrorCode> = {
  400: "BAD_REQUEST",
  401: "UNAUTHORIZED",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  409: "CONFLICT",
  413: "PAYLOAD_TOO_LARGE",
  415: "UNSUPPORTED_MEDIA_TYPE",
  429: "RATE_LIMITED",
};

/**
 * The client's own mistake, if `err` is one: a Nest HttpException with a 4xx status, or an error from
 * Express's body parser (the http-errors package), which carries a 4xx `status` and `expose: true`
 * when its message is safe to show (body too large, unsupported charset, malformed JSON).
 */
function clientError(err: unknown): { status: number; message: string } | undefined {
  if (err instanceof HttpException) {
    const status = err.getStatus();
    return status >= 400 && status < 500 ? { status, message: err.message } : undefined;
  }
  if (typeof err !== "object" || err === null) return undefined;
  const e = err as { status?: unknown; statusCode?: unknown; expose?: unknown; message?: unknown };
  const status = typeof e.status === "number" ? e.status : e.statusCode;
  if (typeof status !== "number" || status < 400 || status >= 500 || e.expose !== true) return undefined;
  return { status, message: typeof e.message === "string" ? e.message : "Bad request" };
}

/**
 * The Exception Filter: the last stop for any error thrown while handling an HTTP request.
 * A client error keeps its 4xx status and is not logged (anyone could fill the log with them).
 * Anything else is logged (sanitised) and answered as a plain 500, so internal details such as SQL,
 * URLs or stack traces never reach the client.
 */
@Catch()
export class ErrorFilter implements ExceptionFilter {
  catch(err: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    if (err instanceof AppError) {
      if (err.retryAfterSeconds !== undefined) res.setHeader("Retry-After", String(err.retryAfterSeconds));
      res.status(err.status).json({ error: { code: err.code, message: err.message } });
      return;
    }
    const client = clientError(err);
    if (client) {
      const code = CODE_BY_STATUS[client.status] ?? "CLIENT_ERROR";
      res.status(client.status).json({ error: { code, message: client.message } });
      return;
    }
    console.error("unhandled error:", describe(err));
    res.status(500).json({ error: { code: "INTERNAL", message: "Internal error" } });
  }
}
