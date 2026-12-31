import type { User } from "@prisma/client";
import type { PublicUser } from "@ai-course-builder/shared";
import { prisma } from "../../lib/prisma";
import { HttpError } from "../../middleware/errorHandler";
import type { AuthProfile } from "../../providers/auth/types";

/**
 * Thrown when an incoming OAuth profile's email matches an existing user
 * that has no linked account for this provider. We deliberately do not
 * auto-link on a verified-email match (an explicit, authenticated linking
 * flow is the right way to do this - see the module README note below) -
 * the caller (oauth.service.ts) turns this into an explicit
 * ?error=email_collision redirect rather than silently merging accounts.
 */
export class OAuthEmailCollisionError extends Error {
  constructor(public email: string) {
    super(`An account already exists for ${email} via a different sign-in method`);
    this.name = "OAuthEmailCollisionError";
  }
}

export function toPublicUser(user: User): PublicUser {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    locale: user.locale,
    timezone: user.timezone,
    emailVerified: user.emailVerifiedAt !== null,
    createdAt: user.createdAt.toISOString(),
  };
}

/**
 * Resolves an OAuth profile to a User, in this order:
 *  1. An OAuthAccount already exists for (provider, providerAccountId) -
 *     the standard "returning user" path, identified purely by the
 *     provider's stable subject id, never by email.
 *  2. No OAuthAccount, but a User already exists with this email - this is
 *     a collision, not an implicit match: throw OAuthEmailCollisionError
 *     rather than linking. (Post-MVP: an authenticated "Connect Google/
 *     Apple/Microsoft" action in Account Settings can link explicitly,
 *     since at that point the request is already authenticated as the
 *     account the user wants to add a provider to - fundamentally
 *     different from an unauthenticated callback guessing at identity.)
 *  3. Neither - create a new User, a personal Workspace, and the
 *     OAuthAccount in one transaction.
 */
export async function resolveOrCreateUserForProfile(profile: AuthProfile): Promise<User> {
  const existingAccount = await prisma.oAuthAccount.findUnique({
    where: {
      provider_providerAccountId: {
        provider: profile.provider,
        providerAccountId: profile.providerAccountId,
      },
    },
    include: { user: true },
  });

  if (existingAccount) {
    return existingAccount.user;
  }

  const existingUserByEmail = await prisma.user.findUnique({ where: { email: profile.email } });
  if (existingUserByEmail) {
    throw new OAuthEmailCollisionError(profile.email);
  }

  const [user] = await prisma.$transaction(async (tx) => {
    const createdUser = await tx.user.create({
      data: {
        email: profile.email,
        name: profile.name,
        emailVerifiedAt: profile.emailVerified ? new Date() : null,
      },
    });

    await tx.oAuthAccount.create({
      data: {
        userId: createdUser.id,
        provider: profile.provider,
        providerAccountId: profile.providerAccountId,
        email: profile.email,
      },
    });

    // No team/invite flow yet, so first sign-in provisions a personal
    // workspace 1:1 with the user - the simplest thing that satisfies
    // Workspace.ownerId and gives courses somewhere to live.
    await tx.workspace.create({
      data: {
        ownerId: createdUser.id,
        name: createdUser.name ? `${createdUser.name}'s Workspace` : "My Workspace",
      },
    });

    return [createdUser];
  });

  return user;
}

export async function getPrimaryWorkspaceId(userId: string): Promise<string> {
  const workspace = await prisma.workspace.findFirst({ where: { ownerId: userId } });
  if (!workspace) {
    throw new HttpError(500, "No workspace found for this user");
  }
  return workspace.id;
}
