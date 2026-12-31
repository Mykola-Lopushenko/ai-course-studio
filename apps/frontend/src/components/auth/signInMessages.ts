/**
 * Sign In copy and provider knowledge (UX-2G, D17). The five OAuth error
 * messages are the exact strings the page has always shown; only how they are
 * looked up and presented changed.
 */
export const OAUTH_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  state_mismatch: "Your sign-in attempt expired or could not be verified. Please try again.",
  nonce_mismatch: "Your sign-in attempt could not be verified. Please try again.",
  email_collision:
    "An account already exists with this email using a different sign-in method. Account linking isn't available yet - please use your original sign-in method.",
  provider_error: "Something went wrong talking to the sign-in provider. Please try again.",
  access_denied: "Sign-in was cancelled.",
};

/**
 * The message for a known OAuth error code, or `null` for a missing or unknown
 * one. Own-property lookup only, so a query string such as `?error=constructor`
 * can never resolve to an inherited member. Unknown codes are never echoed.
 */
export function oauthErrorMessage(code: string | null): string | null {
  if (code === null || !Object.prototype.hasOwnProperty.call(OAUTH_ERROR_MESSAGES, code)) return null;
  return OAUTH_ERROR_MESSAGES[code] ?? null;
}

/** The providers this page knows how to render. Anything else the backend lists is ignored. */
export const KNOWN_PROVIDERS = ["google", "mock"] as const;
export type KnownProvider = (typeof KNOWN_PROVIDERS)[number];

export const SIGN_IN_COPY = {
  heading: "Sign in to AI Course Builder",
  description: "Continue with an identity provider to access your courses.",
  checking: "Checking sign-in options…",
  discoveryFailed: "We couldn't check the available sign-in options. Please try again.",
  refreshFailed: "We couldn't refresh the sign-in options. The options shown may be out of date.",
  noProviders: "No sign-in providers are configured.",
  checkingSession: "Checking your session…",
  sessionNote: "We couldn't confirm whether you're already signed in.",
  signedInHeading: "You're signed in",
  signedInBody: "Continue to your workspace.",
} as const;
