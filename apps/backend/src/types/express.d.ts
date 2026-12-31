import type { User } from "@prisma/client";

// Augments Express's Request type so req.user / req.session are typed
// wherever requireAuth has run, instead of `any` scattered through
// controllers.
declare global {
  namespace Express {
    interface Request {
      user?: User;
      session?: { id: string; expiresAt: Date };
    }
  }
}

export {};
