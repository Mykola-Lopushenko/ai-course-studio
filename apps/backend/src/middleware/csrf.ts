import type { NextFunction, Request, Response } from "express";
import { HttpError } from "./errorHandler";
import { CSRF_COOKIE_NAME, CSRF_HEADER_NAME } from "../modules/identity/session.service";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Double-submit cookie CSRF check for state-changing requests. Must run
 * after requireAuth (only authenticated requests carry a session worth
 * protecting) and after cookie-parser. GET/HEAD/OPTIONS are exempt since
 * they must not have side effects to begin with.
 */
export function csrfProtection(req: Request, _res: Response, next: NextFunction) {
  if (SAFE_METHODS.has(req.method)) {
    return next();
  }

  const cookieToken = req.cookies?.[CSRF_COOKIE_NAME];
  const headerToken = req.get(CSRF_HEADER_NAME);

  if (!cookieToken || !headerToken || cookieToken !== headerToken) {
    return next(new HttpError(403, "Invalid or missing CSRF token"));
  }

  next();
}
