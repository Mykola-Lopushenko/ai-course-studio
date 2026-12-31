import type { Request, Response } from "express";
import { CREDIT_CATALOG, createCheckoutRequestSchema, getCreditPackage, listLedgerQuerySchema } from "@ai-course-builder/shared";
import { env } from "../../config/env";
import { HttpError } from "../../middleware/errorHandler";
import { getPrimaryWorkspaceId } from "../identity/identity.service";
import { createCheckoutSession, verifyAndConstructEvent } from "../../providers/payments/stripe.client";
import {
  createPendingPurchase,
  getBalance,
  listLedger,
  markPurchaseFailed,
  reconcilePurchaseCompletion,
} from "./billing.service";

function requireUserId(req: Request): string {
  if (!req.user) {
    throw new HttpError(401, "Not authenticated");
  }
  return req.user.id;
}

export async function getBalanceHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const balance = await getBalance(workspaceId);
  res.json({ balance });
}

export async function getLedgerHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const query = listLedgerQuerySchema.parse(req.query);
  const { entries, nextCursor } = await listLedger(workspaceId, query);
  res.json({ entries, nextCursor });
}

// TASK 13B (Credit Packages + Stripe Checkout) ------------------------------

/**
 * The server-controlled catalog. Public, read-only, no secrets - the exact
 * same data the frontend and createCheckoutHandler below both already
 * trust as the single source of truth for price/credits/currency.
 */
export async function getCatalogHandler(_req: Request, res: Response) {
  res.json({ packages: CREDIT_CATALOG });
}

/**
 * Creates a Stripe-hosted Checkout Session for one catalog package. The
 * client sends only `packageId` - price/credits/currency are always
 * resolved server-side from CREDIT_CATALOG (TASK 13B §4/§5: "never trust
 * client-submitted values"). A PENDING Purchase row is created in the same
 * request, before responding, so there is always a row to reconcile
 * against once the webhook arrives (and so a user who abandons checkout
 * leaves a PENDING, not a MISSING, record).
 */
export async function createCheckoutHandler(req: Request, res: Response) {
  const userId = requireUserId(req);
  const workspaceId = await getPrimaryWorkspaceId(userId);
  const { packageId } = createCheckoutRequestSchema.parse(req.body);
  const pkg = getCreditPackage(packageId);

  // CORS_ORIGIN is already the configured frontend origin for exactly this
  // purpose (see app.ts) - reused here rather than introducing a second env
  // var that would have to be kept in sync with it.
  const baseUrl = env.CORS_ORIGIN;
  const session = await createCheckoutSession({
    customerEmail: req.user!.email,
    successUrl: `${baseUrl}/app/billing?checkout=success`,
    cancelUrl: `${baseUrl}/app/billing?checkout=cancel`,
    currency: pkg.currency,
    productName: pkg.name,
    productDescription: pkg.description,
    unitAmountCents: pkg.priceUsdCents,
    metadata: { workspaceId, userId, packageId: pkg.id },
  });

  await createPendingPurchase({
    workspaceId,
    userId,
    packageId: pkg.id,
    credits: pkg.credits,
    amountUsdCents: pkg.priceUsdCents,
    currency: pkg.currency,
    providerCheckoutSessionId: session.id,
  });

  res.json({ checkoutUrl: session.url });
}

/**
 * The AUTHORITATIVE trigger for granting purchased credits - never the
 * frontend's success-page load (TASK 13B's top-level, non-negotiable
 * constraint). Mounted directly on `app` (see app.ts), not on billingRouter
 * - no session/CSRF: Stripe is the caller, authenticated instead by the
 * signature this handler verifies below, against the RAW request body
 * (see app.ts's express.raw() middleware for this one route).
 *
 * Only `checkout.session.completed` with `payment_status: "paid"` grants
 * credits. `checkout.session.async_payment_failed` and
 * `checkout.session.expired` mark the purchase FAILED. Every other event
 * type is acknowledged (200) and ignored (TASK 13B §7: "ignore unsupported
 * events safely" - a webhook endpoint must not reject/retry-loop on event
 * types it doesn't act on).
 */
/**
 * Stripe's Checkout Session `payment_intent` field is `string | PaymentIntent
 * | null | undefined` - a plain id normally, but the *expanded* object
 * (`{ id, ... }`) whenever the caller requested PaymentIntent expansion on
 * the session. reconcilePurchaseCompletion only ever needs the id (for a
 * support/reconciliation lookup, never for authorization - see that
 * function's doc comment), so this narrows either legitimate Stripe
 * representation down to `string | null` before calling it, instead of an
 * unsafe cast at the call site.
 */
function resolvePaymentIntentId(paymentIntent: string | { id: string } | null | undefined): string | null {
  if (!paymentIntent) return null;
  return typeof paymentIntent === "string" ? paymentIntent : paymentIntent.id;
}

export async function stripeWebhookHandler(req: Request, res: Response) {
  const rawBody = req.body as Buffer;
  const signature = req.get("Stripe-Signature");
  const event = verifyAndConstructEvent(rawBody, signature);

  switch (event.type) {
    case "checkout.session.completed": {
      const session = event.data.object;
      if (session.payment_status === "paid") {
        await reconcilePurchaseCompletion(session.id, resolvePaymentIntentId(session.payment_intent));
      }
      // A completed session with a payment_status other than "paid" (e.g.
      // "unpaid" for a delayed payment method) is deliberately NOT granted
      // here - a later async_payment_succeeded/failed event (not yet
      // implemented - no delayed payment methods are enabled for the
      // current MVP's Checkout Session config) would resolve it. Nothing
      // to do but acknowledge receipt.
      break;
    }
    case "checkout.session.async_payment_failed":
    case "checkout.session.expired": {
      await markPurchaseFailed(event.data.object.id);
      break;
    }
    default:
      // Unsupported/irrelevant event type - acknowledge, do nothing.
      break;
  }

  res.json({ received: true });
}
