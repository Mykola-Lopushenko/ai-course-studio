import type { NextFunction, Request, Response } from "express";
import type { ZodError } from "zod";

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

/**
 * Structural check instead of `instanceof ZodError`. In this monorepo, Zod
 * schemas are constructed in packages/shared and consumed here as a
 * workspace package; under Vitest/Vite's module graph, a symlinked
 * workspace package and its consumer can each end up with their own
 * instantiation of a shared dependency's module (one externalized, one
 * transformed/inlined) even though only one copy of "zod" exists on disk.
 * When that happens, `err instanceof ZodError` silently returns false for a
 * genuine ZodError thrown from the "other" instance - the exact bug this
 * replaces. A structural check has no such failure mode: any ZodError,
 * from any module instance, has `name === "ZodError"` and an `issues`
 * array, so this is strictly more robust than the instanceof check with no
 * downside, not merely a workaround for this one endpoint.
 */
/**
 * A4-R3-4A. An HttpError that also carries a stable, machine-readable `errorCode`, returned as `error.code`.
 * Deliberately a SEPARATE class: plain HttpError (and every subclass that happens to have its own `code` field) keeps
 * its exact existing response body. Only instances of this class gain the extra field.
 */
export class CodedHttpError extends HttpError {
  constructor(
    status: number,
    public errorCode: string,
    message: string,
  ) {
    super(status, message);
    this.name = "CodedHttpError";
  }
}

function isZodError(err: unknown): err is ZodError {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { name?: unknown }).name === "ZodError" &&
    Array.isArray((err as { issues?: unknown }).issues)
  );
}

/**
 * Centralized error handler. Keeps route/controller code free of
 * try/catch-and-format boilerplate: throw an HttpError (or let an
 * unexpected error bubble, or let a Zod schema's .parse() throw) and this
 * formats the response consistently. Must be registered last, after all
 * routes - every Zod-validated endpoint in the app relies on this single
 * check, so fixing it here fixes all of them at once.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction) {
  if (err instanceof CodedHttpError) {
    return res.status(err.status).json({ error: { message: err.message, code: err.errorCode } });
  }
  if (err instanceof HttpError) {
    return res.status(err.status).json({ error: { message: err.message } });
  }

  if (isZodError(err)) {
    return res.status(400).json({
      error: {
        message: "Validation failed",
        issues: err.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      },
    });
  }

  console.error("Unhandled error:", err);
  return res.status(500).json({
    error: { message: "Internal server error" },
  });
}
