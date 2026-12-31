import crypto from "node:crypto";
import { prisma } from "../../lib/prisma";
import { env } from "../../config/env";

export const SESSION_COOKIE_NAME = "session_token";
export const CSRF_COOKIE_NAME = "csrf_token";
export const CSRF_HEADER_NAME = "x-csrf-token";

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const SESSION_RENEWAL_THRESHOLD_MS = SESSION_TTL_MS / 2; // renew once past halfway
export const SESSION_COOKIE_MAX_AGE_MS = SESSION_TTL_MS;

/**
 * HMAC-SHA256 keyed by SESSION_SECRET, rather than a bare SHA-256 of the
 * token. A bare hash of a 256-bit random token is already unguessable on
 * its own, so SESSION_SECRET is not load-bearing for that property.  Its
 * actual purpose: an incident-response lever. Rotating SESSION_SECRET
 * changes every stored tokenHash's expected value at once, which
 * instantly invalidates every existing session (a global "log everyone
 * out") - a bare hash of the token alone could not offer that without
 * deleting every Session row individually.
 */
function hashToken(rawToken: string): string {
  return crypto.createHmac("sha256", env.SESSION_SECRET).update(rawToken).digest("hex");
}

function generateRawToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

export interface SessionRecord {
  id: string;
  userId: string;
  expiresAt: Date;
}

/** Creates a brand-new session row and returns the raw token to set as a cookie. */
export async function createSession(userId: string): Promise<{ rawToken: string; expiresAt: Date }> {
  const rawToken = generateRawToken();
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);

  await prisma.session.create({
    data: {
      userId,
      tokenHash: hashToken(rawToken),
      expiresAt,
    },
  });

  return { rawToken, expiresAt };
}

/**
 * Login always calls this instead of reusing any pre-existing session
 * token, which is what actually prevents session fixation here: a session
 * id/token is never issued before authentication succeeds, so there is
 * nothing an attacker could have pre-set for the victim to inherit. This
 * additionally deletes the user's other existing sessions so a login
 * rotates out anything issued before it (e.g. a stale session from a
 * shared/public machine).
 */
export async function rotateSessionOnLogin(userId: string): Promise<{ rawToken: string; expiresAt: Date }> {
  await prisma.session.deleteMany({ where: { userId } });
  return createSession(userId);
}

export async function validateSessionToken(rawToken: string): Promise<SessionRecord | null> {
  const tokenHash = hashToken(rawToken);
  const session = await prisma.session.findUnique({ where: { tokenHash } });

  if (!session) return null;

  if (session.expiresAt.getTime() <= Date.now()) {
    // Expired - clean up lazily rather than requiring a cron job for Task 2.
    await prisma.session.delete({ where: { id: session.id } }).catch(() => {
      // Already gone (e.g. a concurrent request deleted it first) - fine.
    });
    return null;
  }

  return session;
}

/** Sliding expiration: extend expiresAt once the session is past the halfway point of its TTL. */
export async function maybeRenewSession(session: SessionRecord): Promise<Date> {
  const remaining = session.expiresAt.getTime() - Date.now();
  if (remaining > SESSION_RENEWAL_THRESHOLD_MS) {
    return session.expiresAt;
  }

  const newExpiresAt = new Date(Date.now() + SESSION_TTL_MS);
  await prisma.session.update({
    where: { id: session.id },
    data: { expiresAt: newExpiresAt },
  });
  return newExpiresAt;
}

export async function destroySessionByToken(rawToken: string): Promise<void> {
  const tokenHash = hashToken(rawToken);
  await prisma.session.deleteMany({ where: { tokenHash } });
}

export function generateCsrfToken(): string {
  return crypto.randomBytes(24).toString("base64url");
}
