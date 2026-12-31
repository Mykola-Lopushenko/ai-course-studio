import type { Request, Response } from "express";

/**
 * Normalized profile every provider adapter must resolve to, regardless of
 * how it talks to the actual identity provider. This is the one shape the
 * rest of the identity module (account resolution, linking safeguards,
 * session creation) depends on - adding a new provider means writing one
 * adapter that produces this shape, nothing downstream changes.
 */
export interface AuthProfile {
  provider: string;
  providerAccountId: string; // the provider's stable subject id ("sub")
  email: string;
  emailVerified: boolean;
  name?: string;
}

/**
 * A provider contributes a `start` handler (must end the HTTP response,
 * typically with a redirect) and, only if it involves an external
 * redirect-based handshake, a `callback` handler. The mock provider has no
 * external round trip, so it only implements `start`.
 */
export interface AuthProviderHandlers {
  start(req: Request, res: Response): Promise<void>;
  callback?(req: Request, res: Response): Promise<void>;
}
