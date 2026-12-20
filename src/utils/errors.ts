import type { Response } from "express";
import { Prisma } from "@prisma/client";
import { isDev } from "../config";

const DEFAULT_CODES: Record<number, string> = {
  400: "BAD_REQUEST",
  401: "UNAUTHORIZED",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  409: "CONFLICT",
  422: "UNPROCESSABLE",
  429: "RATE_LIMITED",
};

/**
 * An error the client is meant to see: it carries the HTTP status and a stable
 * `code` a frontend can branch on without matching message text. Services throw
 * these (or a module subclass); the global error handler turns them into a
 * response. Anything that is not an AppError is treated as a bug.
 */
export class AppError extends Error {
  public readonly code: string;

  constructor(
    message: string,
    public readonly status: number = 500,
    code?: string,
    /** More for the client to act on, sent as `details`: never private data. */
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = new.target.name;
    this.code =
      code ?? DEFAULT_CODES[status] ?? (status >= 500 ? "INTERNAL" : "ERROR");
  }
}

export const badRequest = (message: string, code?: string) =>
  new AppError(message, 400, code);
export const unauthorized = (message = "Unauthorized", code?: string) =>
  new AppError(message, 401, code);
export const forbidden = (message = "Forbidden", code?: string) =>
  new AppError(message, 403, code);
export const notFound = (what: string, code?: string) =>
  new AppError(`${what} not found`, 404, code);
export const conflict = (message: string, code?: string) =>
  new AppError(message, 409, code);

/**
 * Prisma errors a client can act on, as AppErrors with fixed messages: Prisma's
 * own text quotes the call, the model and its columns. Shared by the global
 * error handler and `sendServerError`, so a controller that answers its own
 * errors maps them the same way.
 */
export function fromPrisma(err: unknown): AppError | null {
  // A query Prisma refused to build (a wrong type, a missing field).
  if (err instanceof Prisma.PrismaClientValidationError) {
    return new AppError("The request was not valid.", 400);
  }
  if (!(err instanceof Prisma.PrismaClientKnownRequestError)) return null;
  switch (err.code) {
    case "P2000": // value too long for the column
      return new AppError("A value is too long.", 400);
    case "P2020": // value out of range for the column's type
      return new AppError("A value is too large or out of range.", 400);
    case "P2025": // record required for the operation does not exist
      return new AppError("Record not found", 404);
    case "P2002": // unique constraint
      return new AppError("This record already exists", 409);
    case "P2003": // foreign key constraint
      return new AppError(
        "This record is linked to, or refers to, another that does not allow it",
        409,
      );
    default:
      return null;
  }
}

/**
 * Any error thrown by Prisma Client. Its message quotes the call, the model and
 * its columns, so it must never reach a client as is: route it through
 * `sendServerError`, which maps the recognised ones and hides the rest.
 */
export function isPrismaError(err: unknown): boolean {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError ||
    err instanceof Prisma.PrismaClientUnknownRequestError ||
    err instanceof Prisma.PrismaClientValidationError ||
    err instanceof Prisma.PrismaClientInitializationError ||
    err instanceof Prisma.PrismaClientRustPanicError
  );
}

/**
 * Answers with an AppError's status, message and code. Controllers call this
 * first in a catch block, then fall back to their own handling for plain
 * Errors. `success` is for controllers whose responses carry that field.
 */
export function sendAppError(
  res: Response,
  err: AppError,
  opts: { success?: boolean } = {},
) {
  return res.status(err.status).json({
    ...(opts.success ? { success: false } : {}),
    message: err.message,
    code: err.code,
    ...(err.details ? { details: err.details } : {}),
  });
}

/**
 * The tail of a controller catch block. An AppError answers with its own status
 * and message, and so does a Prisma error `fromPrisma` recognises; anything
 * else is unexpected, so it is logged and answered with a generic 500 instead
 * of echoing an internal message to the client.
 */
export function sendServerError(
  res: Response,
  err: unknown,
  opts: { success?: boolean } = {},
) {
  if (err instanceof AppError) return sendAppError(res, err, opts);
  const mapped = fromPrisma(err);
  if (mapped) return sendAppError(res, mapped, opts);
  console.error("Unhandled controller error:", {
    message: (err as Error)?.message,
    stack: (err as Error)?.stack,
    err,
  });
  return res.status(500).json({
    ...(opts.success ? { success: false } : {}),
    message: isDev
      ? (err as Error)?.message || "Something went wrong"
      : "Something went wrong",
    code: "INTERNAL",
  });
}

/**
 * The tail of a catch block in a controller whose service still throws plain
 * Errors with a message meant for the person ("Request not found"). An
 * AppError, or a Prisma error `fromPrisma` recognises, is answered with its
 * safe message and status, never Prisma's own text; a plain Error keeps its
 * message and the `status` the route gave it (a function picks one from the
 * message).
 */
export function sendFailure(
  res: Response,
  err: unknown,
  status: number | ((message: string) => number),
  opts: { success?: boolean } = {},
) {
  const safe = err instanceof AppError ? err : fromPrisma(err);
  if (safe) return sendAppError(res, safe, opts);
  // A Prisma error `fromPrisma` does not know is unexpected, and its text
  // quotes the query: never the person's message (api#706).
  if (isPrismaError(err)) return sendServerError(res, err, opts);
  const message = (err as Error)?.message ?? "Something went wrong";
  return res
    .status(typeof status === "function" ? status(message) : status)
    .json({ ...(opts.success ? { success: false } : {}), message });
}

/**
 * The tail of a catch block that answers with a fixed client status (a 400 or
 * 404 the route has always sent). Only a Prisma error changes: its text quotes
 * the query, so it goes through `sendServerError` instead (api#706). Anything
 * else keeps the route's status and its message, exactly as before.
 */
export function sendClientError(
  res: Response,
  err: unknown,
  status: number,
  opts: { success?: boolean } = {},
) {
  if (isPrismaError(err)) return sendServerError(res, err, opts);
  const message = (err as Error)?.message ?? "Something went wrong";
  return res
    .status(status)
    .json({ ...(opts.success ? { success: false } : {}), message });
}
