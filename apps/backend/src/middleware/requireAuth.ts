import type { NextFunction, Request, Response } from "express";
import { prisma } from "../lib/prisma";
import { HttpError } from "./errorHandler";
import {
  validateSessionToken,
  maybeRenewSession,
  SESSION_COOKIE_NAME,
} from "../modules/identity/session.service";

/**
 * Reads the session cookie, validates it against the Session table, and
 * attaches req.user / req.session. Also applies sliding expiration
 * (extends the session once it's past the halfway point of its TTL) so an
 * active user is never logged out mid-session, while an abandoned session
 * still expires.
 */
export async function requireAuth(req: Request, _res: Response, next: NextFunction) {
  const rawToken = req.cookies?.[SESSION_COOKIE_NAME];

  if (!rawToken) {
    return next(new HttpError(401, "Not authenticated"));
  }

  const session = await validateSessionToken(rawToken);
  if (!session) {
    return next(new HttpError(401, "Session expired or invalid"));
  }

  const user = await prisma.user.findUnique({ where: { id: session.userId } });
  if (!user) {
    return next(new HttpError(401, "Not authenticated"));
  }

  const expiresAt = await maybeRenewSession(session);

  req.user = user;
  req.session = { id: session.id, expiresAt };
  next();
}
