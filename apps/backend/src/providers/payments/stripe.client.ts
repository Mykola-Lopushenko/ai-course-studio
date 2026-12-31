import Stripe from "stripe";
import { env } from "../../config/env";
import { HttpError } from "../../middleware/errorHandler";

/**
 * TASK 13B (Credit Packages + Stripe Checkout).
 *
 * Uses the official `stripe` Node SDK (already listed in package.json's
 * dependencies) for both Checkout Session creation and webhook signature
 * verification - no custom REST calls or custom cryptographic signature
 * checking. See https://github.com/stripe/stripe-node and
 * https://stripe.com/docs/api.
 */

let cachedClient: Stripe | undefined;

function getStripeClient(): Stripe {
  if (!env.STRIPE_SECRET_KEY) {
    throw new HttpError(503, "Stripe is not configured on this server (missing STRIPE_SECRET_KEY).");
  }
  if (!cachedClient) {
    // apiVersion pinned explicitly (Stripe's own recommended practice) so a
    // Dashboard-side API version change can never silently alter this
    // integration's request/response shapes. Pinned to "2025-02-24.acacia"
    // because that is the literal the installed `stripe` SDK's own
    // TypeScript types require (confirmed via a real local `npx tsc
    // --noEmit` once the package was actually installed) - the SDK's types
    // constrain this to a fixed set of version strings tied to the
    // installed package version, so this must be kept in sync with
    // whatever `stripe` version package.json actually resolves to; a
    // `stripe` upgrade that changes the expected literal will fail
    // typecheck here rather than silently drifting.
    cachedClient = new Stripe(env.STRIPE_SECRET_KEY, { apiVersion: "2025-02-24.acacia" });
  }
  return cachedClient;
}

export function getStripeWebhookSecret(): string {
  if (!env.STRIPE_WEBHOOK_SECRET) {
    throw new HttpError(503, "Stripe is not configured on this server (missing STRIPE_WEBHOOK_SECRET).");
  }
  return env.STRIPE_WEBHOOK_SECRET;
}

/** True only when both Stripe env vars are present - used by callers that
 * want to report "not configured" without actually trying a request. */
export function isStripeConfigured(): boolean {
  return Boolean(env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET);
}

export interface CreateCheckoutSessionParams {
  customerEmail: string;
  successUrl: string;
  cancelUrl: string;
  currency: "usd";
  productName: string;
  productDescription: string;
  unitAmountCents: number;
  /** Trusted metadata echoed back on the webhook event for reconciliation
   * (TASK 13B §6: "attach trusted metadata ... for webhook reconciliation") -
   * never used as the source of truth for granting credits (the Purchase
   * row looked up by Checkout Session id is), only as a cross-check /
   * diagnostic aid. */
  metadata: Record<string, string>;
}

export interface StripeCheckoutSession {
  id: string;
  url: string;
}

/**
 * Creates a Stripe-hosted Checkout Session in `mode: "payment"` (one-time
 * payment, never "subscription": no
 * recurring purchases for the current MVP). Uses inline `price_data`
 * (amount/currency/name resolved from the server-controlled catalog by the
 * caller, never from the client) rather than a pre-created Stripe Price id,
 * since no Price ids are configured (see env.ts's doc comment on
 * STRIPE_SECRET_KEY/STRIPE_WEBHOOK_SECRET).
 */
export async function createCheckoutSession(params: CreateCheckoutSessionParams): Promise<StripeCheckoutSession> {
  const stripe = getStripeClient();

  const session = await stripe.checkout.sessions.create({
    mode: "payment",
    customer_email: params.customerEmail,
    success_url: params.successUrl,
    cancel_url: params.cancelUrl,
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: params.currency,
          unit_amount: params.unitAmountCents,
          product_data: {
            name: params.productName,
            description: params.productDescription,
          },
        },
      },
    ],
    metadata: params.metadata,
  });

  if (!session.url) {
    // Stripe always returns a url for a Checkout Session created this way;
    // this is a defensive check, not an expected path.
    throw new HttpError(502, "Stripe did not return a checkout URL.");
  }
  return { id: session.id, url: session.url };
}

/**
 * Narrowed view of Stripe's real event shape, limited to exactly the
 * fields billing.controller.ts's webhook handler reads. Not a general
 * Stripe type emulation - `verifyAndConstructEvent` returns the real
 * `Stripe.Event` object underneath (see below); this interface exists only
 * so callers don't need to import Stripe's full type surface.
 */
export interface StripeEvent {
  id: string;
  type: string;
  data: {
    object: {
      id: string;
      payment_intent?: string | Stripe.PaymentIntent | null;
      payment_status?: string;
      metadata?: Record<string, string> | null;
    };
  };
}

/**
 * Verifies a Stripe webhook's `Stripe-Signature` header using the official
 * SDK's supported mechanism (`stripe.webhooks.constructEvent`) - never a
 * custom cryptographic implementation. This both verifies the signature
 * and parses the event in one step; on any failure (missing header,
 * invalid signature, timestamp outside tolerance, malformed body) it
 * throws, and the caller must reject the request (non-2xx) so Stripe
 * retries delivery instead of considering it handled.
 *
 * Must be called with the exact raw request body bytes Express's
 * `express.raw()` middleware captured (see app.ts) - re-serializing a
 * parsed JSON body would not reproduce the bytes Stripe signed and would
 * make every signature fail to verify.
 */
export function verifyAndConstructEvent(rawBody: Buffer, signatureHeader: string | undefined): StripeEvent {
  const webhookSecret = getStripeWebhookSecret();

  if (!signatureHeader) {
    throw new HttpError(400, "Missing Stripe-Signature header");
  }

  const stripe = getStripeClient();
  try {
    const event = stripe.webhooks.constructEvent(rawBody, signatureHeader, webhookSecret);
    return event as unknown as StripeEvent;
  } catch (err) {
    throw new HttpError(400, `Invalid Stripe webhook signature: ${(err as Error).message}`);
  }
}
