import { env } from "../../config/env";
import { googleAuthProvider } from "./google.provider";
import { mockAuthProvider } from "./mock.provider";
import type { AuthProviderHandlers } from "./types";

/**
 * The mock provider signs anyone in without credentials, so it needs two
 * independent conditions and is never available in production:
 *  - NODE_ENV=test (automated tests), or
 *  - NODE_ENV=development AND DEV_MOCK_AUTH_ENABLED=true.
 * config/env.ts refuses to start when NODE_ENV is missing, or when the flag is
 * enabled in production. Routes answer 404 for any provider not registered here.
 */
function mockAuthAllowed(): boolean {
  if (env.NODE_ENV === "test") return true;
  return env.NODE_ENV === "development" && env.DEV_MOCK_AUTH_ENABLED === "true";
}

function buildRegistry(): Record<string, AuthProviderHandlers> {
  const registry: Record<string, AuthProviderHandlers> = {
    google: googleAuthProvider,
  };

  if (mockAuthAllowed()) {
    registry.mock = mockAuthProvider;
  }

  return registry;
}

export const authProviders = buildRegistry();

export function listEnabledProviderNames(): string[] {
  return Object.keys(authProviders);
}
