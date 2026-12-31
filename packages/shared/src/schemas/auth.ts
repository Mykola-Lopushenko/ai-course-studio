import { z } from "zod";

/**
 * Providers supported by the identity layer. A string enum (not a Prisma
 * enum) on both sides deliberately - adding Apple/Microsoft later is a new
 * literal here plus a new provider adapter, not a migration.
 */
export const oauthProviderSchema = z.enum(["google", "mock"]);
export type OAuthProvider = z.infer<typeof oauthProviderSchema>;

/** Providers currently enabled on the backend, as reported by GET /api/identity/providers. */
export const providersResponseSchema = z.object({
  providers: z.array(oauthProviderSchema),
});
export type ProvidersResponse = z.infer<typeof providersResponseSchema>;

/** Safe user shape returned to the client - never includes provider tokens. */
export const userSchema = z.object({
  id: z.string(),
  email: z.string().email(),
  name: z.string().nullable(),
  locale: z.string(),
  timezone: z.string(),
  emailVerified: z.boolean(),
  createdAt: z.string().datetime(),
});
export type PublicUser = z.infer<typeof userSchema>;

export const authResponseSchema = z.object({
  user: userSchema,
});
export type AuthResponse = z.infer<typeof authResponseSchema>;

/**
 * Error codes the OAuth callback redirect can carry as `?error=<code>` on
 * the frontend sign-in URL. state_mismatch/nonce_mismatch mean the OAuth
 * handshake cookies didn't match (expired, replayed, or CSRF'd);
 * email_collision means a different provider already owns an account with
 * this email and we deliberately did not auto-link it; provider_error
 * covers anything unexpected talking to the provider.
 */
export const oauthErrorCodeSchema = z.enum([
  "state_mismatch",
  "nonce_mismatch",
  "email_collision",
  "provider_error",
  "access_denied",
]);
export type OAuthErrorCode = z.infer<typeof oauthErrorCodeSchema>;
