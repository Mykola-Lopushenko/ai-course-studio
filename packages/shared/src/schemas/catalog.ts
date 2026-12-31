import { z } from "zod";

/**
 * Server-controlled credit catalog.
 *
 * EXAMPLE VALUES. The prices below are illustrative: every package costs a flat
 * USD 0.01 per credit, matching the default USD_PER_CREDIT in the backend
 * configuration. Replace them with your own prices before accepting payments.
 *
 * Each entry is its own catalog item with an explicit price. `priceUsdCents` is
 * an integer amount in minor units, which avoids floating-point drift and is the
 * unit the payment provider expects.
 *
 * `kind` separates the course packages from the additional-credit top-ups for
 * display only; it has no billing effect. Every entry is a one-time purchase:
 * there are no subscriptions, and purchased credits do not expire.
 */
export const creditPackageIdSchema = z.enum([
  "starter",
  "short",
  "medium",
  "topup_500",
  "topup_1000",
  "topup_2000",
]);
export type CreditPackageId = z.infer<typeof creditPackageIdSchema>;

export interface CreditPackageDefinition {
  id: CreditPackageId;
  kind: "package" | "topup";
  name: string;
  description: string;
  credits: number;
  priceUsdCents: number;
  currency: "usd";
}

/**
 * Server-controlled catalog. The client only ever sends a `packageId`
 * (creditPackageIdSchema) - price/credits/currency are always resolved from
 * this table server-side, never trusted from the client (TASK 13B §4/§5).
 */
export const CREDIT_CATALOG: readonly CreditPackageDefinition[] = [
  {
    id: "starter",
    kind: "package",
    name: "Starter Pack",
    description:
      "Course outline, one lesson script, one lesson presentation (up to 10 slides), optional market research.",
    credits: 100,
    priceUsdCents: 100,
    currency: "usd",
  },
  {
    id: "short",
    kind: "package",
    name: "Short Course Pack",
    description: "A complete short course, roughly 2 hours of finished content.",
    credits: 1000,
    priceUsdCents: 1000,
    currency: "usd",
  },
  {
    id: "medium",
    kind: "package",
    name: "Medium Course Pack",
    description: "A complete medium-length course, roughly 8 hours of finished content.",
    credits: 4000,
    priceUsdCents: 4000,
    currency: "usd",
  },
  {
    id: "topup_500",
    kind: "topup",
    name: "500 Additional Credits",
    description: "Top up your balance with 500 additional credits.",
    credits: 500,
    priceUsdCents: 500,
    currency: "usd",
  },
  {
    id: "topup_1000",
    kind: "topup",
    name: "1,000 Additional Credits",
    description: "Top up your balance with 1,000 additional credits.",
    credits: 1000,
    priceUsdCents: 1000,
    currency: "usd",
  },
  {
    id: "topup_2000",
    kind: "topup",
    name: "2,000 Additional Credits",
    description: "Top up your balance with 2,000 additional credits.",
    credits: 2000,
    priceUsdCents: 2000,
    currency: "usd",
  },
];

export function getCreditPackage(id: CreditPackageId): CreditPackageDefinition {
  const pkg = CREDIT_CATALOG.find((p) => p.id === id);
  if (!pkg) {
    // Unreachable if `id` was validated against creditPackageIdSchema first -
    // this is a defensive invariant check, not a user-facing error path.
    throw new Error(`Unknown credit package id: ${id}`);
  }
  return pkg;
}

export const creditPackageSchema = z.object({
  id: creditPackageIdSchema,
  kind: z.enum(["package", "topup"]),
  name: z.string(),
  description: z.string(),
  credits: z.number().int().positive(),
  priceUsdCents: z.number().int().positive(),
  currency: z.literal("usd"),
});
export type CreditPackage = z.infer<typeof creditPackageSchema>;

export const createCheckoutRequestSchema = z.object({
  packageId: creditPackageIdSchema,
});
export type CreateCheckoutRequest = z.infer<typeof createCheckoutRequestSchema>;

export const createCheckoutResponseSchema = z.object({
  checkoutUrl: z.string(),
});
export type CreateCheckoutResponse = z.infer<typeof createCheckoutResponseSchema>;

/**
 * Explicit purchase state machine (TASK 13B §17: "explicit states, not an
 * ambiguous boolean"). PENDING: Checkout Session created, payment not yet
 * confirmed. COMPLETED: webhook verified payment, credits granted exactly
 * once. FAILED: Stripe reported the payment did not succeed (e.g.
 * checkout.session.async_payment_failed, or an explicit cancellation we
 * chose to record - see billing.controller.ts). No subscription lifecycle
 * states (active/past_due/canceled/etc.) - out of scope: the
 * catalog contains one-time purchases only.
 */
export const purchaseStatusSchema = z.enum(["pending", "completed", "failed"]);
export type PurchaseStatus = z.infer<typeof purchaseStatusSchema>;

export const purchaseSchema = z.object({
  id: z.string(),
  packageId: creditPackageIdSchema,
  credits: z.number().int().positive(),
  amountUsdCents: z.number().int().positive(),
  currency: z.literal("usd"),
  status: purchaseStatusSchema,
  createdAt: z.string().datetime(),
  completedAt: z.string().datetime().nullable(),
});
export type Purchase = z.infer<typeof purchaseSchema>;
