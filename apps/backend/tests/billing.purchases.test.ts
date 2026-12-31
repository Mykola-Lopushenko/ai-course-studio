import { describe, expect, it, beforeEach, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import type { AuthedContext } from "./helpers/http";
import { HttpError } from "../src/middleware/errorHandler";

/**
 * TASK 13B (Credit Packages + Stripe Checkout). Covers the catalog,
 * checkout-session creation, and - the non-negotiable core of this task -
 * webhook-driven, idempotent credit granting. Follows the same HTTP-level
 * harness as billing.test.ts (signInAsMock + supertest against the real
 * app, fake-prisma underneath).
 *
 * Stripe itself is mocked entirely at the provider/SDK boundary
 * (`../src/providers/payments/stripe.client`), per the explicit instruction
 * to test against that boundary rather than constructing real HMAC-signed
 * webhook payloads. Neither `createCheckoutSession` nor
 * `verifyAndConstructEvent` ever calls the real Stripe SDK in this suite -
 * `verifyAndConstructEvent` is a `vi.fn()` each test configures directly
 * (to return a specific parsed event, or to throw an `HttpError` the same
 * way the real official-SDK-backed implementation would for a bad/missing
 * signature). This also means this suite exercises the controller's/
 * service's own logic correctly regardless of whether the real `stripe`
 * npm package can be installed in a given environment - see
 * stripe.client.ts's own doc comment for why that package cannot actually
 * be installed in the original build environment.
 */
vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

vi.mock("../src/providers/payments/stripe.client", () => ({
  isStripeConfigured: vi.fn(() => true),
  getStripeWebhookSecret: vi.fn(() => "whsec_fake_secret_for_tests"),
  createCheckoutSession: vi.fn(async () => ({
    id: `cs_test_${Math.random().toString(36).slice(2)}`,
    url: "https://checkout.stripe.com/c/pay/cs_test_fake",
  })),
  verifyAndConstructEvent: vi.fn(),
}));

const { createApp } = await import("../src/app");
const { resetFakeDb, db } = await import("./helpers/fake-prisma");
const { signInAsMock } = await import("./helpers/http");
const { createCheckoutSession, verifyAndConstructEvent } = await import("../src/providers/payments/stripe.client");

function workspaceIdFor(email: string): string {
  const user = db.users.find((u) => u.email === email);
  const workspace = db.workspaces.find((w) => w.ownerId === user?.id);
  if (!workspace) throw new Error(`No workspace found for ${email} - sign in first`);
  return workspace.id;
}

function getCatalog(app: Express, auth: AuthedContext) {
  return request(app).get("/api/billing/catalog").set("Cookie", auth.cookieHeader);
}

function createCheckout(app: Express, auth: AuthedContext, packageId: string, skipCsrf = false) {
  const req = request(app).post("/api/billing/checkout").set("Cookie", auth.cookieHeader).send({ packageId });
  return skipCsrf ? req : req.set("X-CSRF-Token", auth.csrfToken);
}

/**
 * Builds the parsed-event shape `verifyAndConstructEvent` returns on
 * success (i.e. what the real SDK's `stripe.webhooks.constructEvent` would
 * hand back after verifying a real signature) - this suite never
 * constructs or checks a real signature string, since that is Stripe
 * SDK's own responsibility, not this codebase's.
 */
function buildEvent(eventType: string, sessionId: string, extra: Record<string, unknown> = {}) {
  return {
    id: `evt_${Math.random().toString(36).slice(2)}`,
    type: eventType,
    data: {
      object: {
        id: sessionId,
        payment_status: "paid",
        payment_intent: "pi_test_123",
        ...extra,
      },
    },
  };
}

/** Posts a webhook request. The body content doesn't matter to this test
 * suite's logic (verifyAndConstructEvent is mocked and ignores it) - it
 * only needs to be present as the raw body express.raw() will hand the
 * (mocked) verifier, mirroring a real Stripe delivery's shape. */
function postWebhook(app: Express, signatureHeader?: string) {
  const req = request(app).post("/api/billing/webhook").set("Content-Type", "application/json");
  if (signatureHeader !== undefined) req.set("Stripe-Signature", signatureHeader);
  return req.send(JSON.stringify({ placeholder: true }));
}

describe("Credit catalog and checkout (Task 13B)", () => {
  beforeEach(() => {
    resetFakeDb();
    vi.clearAllMocks();
  });

  it("1: GET /api/billing/catalog returns the approved server-controlled catalog", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "catalog1@example.com");
    const res = await getCatalog(app, auth);
    expect(res.status).toBe(200);
    expect(res.body.packages.map((p: { id: string }) => p.id)).toEqual([
      "starter",
      "short",
      "medium",
      "topup_500",
      "topup_1000",
      "topup_2000",
    ]);
    const starter = res.body.packages.find((p: { id: string }) => p.id === "starter");
    expect(starter.credits).toBe(100);
    expect(starter.priceUsdCents).toBe(100);
  });

  it("2: POST /api/billing/checkout creates a PENDING purchase and returns a checkout URL", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "checkout1@example.com");

    const res = await createCheckout(app, auth, "short");
    expect(res.status).toBe(200);
    expect(res.body.checkoutUrl).toBe("https://checkout.stripe.com/c/pay/cs_test_fake");

    const workspaceId = workspaceIdFor("checkout1@example.com");
    const purchase = db.purchases.find((p) => p.workspaceId === workspaceId);
    expect(purchase).toBeDefined();
    expect(purchase?.status).toBe("PENDING");
    expect(purchase?.packageId).toBe("short");
    expect(purchase?.credits).toBe(1000);
    expect(purchase?.amountUsdCents).toBe(1000);

    // The price/credits actually sent to Stripe came from the server
    // catalog, not anywhere the client could influence.
    expect(createCheckoutSession).toHaveBeenCalledWith(
      expect.objectContaining({ unitAmountCents: 1000, productName: "Short Course Pack" }),
    );
  });

  it("3: POST /api/billing/checkout rejects an unknown packageId", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "checkout2@example.com");
    const res = await createCheckout(app, auth, "enterprise_tier_9000");
    expect(res.status).toBe(400);
    expect(createCheckoutSession).not.toHaveBeenCalled();
  });

  it("4: POST /api/billing/checkout requires a CSRF token", async () => {
    const app = createApp();
    const auth = await signInAsMock(app, "checkout3@example.com");
    const res = await createCheckout(app, auth, "starter", /* skipCsrf */ true);
    expect(res.status).toBe(403);
    expect(createCheckoutSession).not.toHaveBeenCalled();
  });

  it("5: POST /api/billing/checkout requires authentication", async () => {
    const app = createApp();
    const res = await request(app).post("/api/billing/checkout").send({ packageId: "starter" });
    expect(res.status).toBe(401);
  });
});

describe("Stripe webhook - the authoritative, idempotent credit grant (Task 13B)", () => {
  beforeEach(() => {
    resetFakeDb();
    vi.clearAllMocks();
  });

  async function setUpPendingPurchase(app: Express, email: string, packageId = "starter") {
    const auth = await signInAsMock(app, email);
    const checkoutRes = await createCheckout(app, auth, packageId);
    const workspaceId = workspaceIdFor(email);
    const purchase = db.purchases.find((p) => p.workspaceId === workspaceId && p.packageId === packageId)!;
    return { auth, workspaceId, purchase, checkoutUrl: checkoutRes.body.checkoutUrl as string };
  }

  it("6: checkout.session.completed with payment_status=paid grants exactly the catalog's credits, once, and leaves reservedCredits untouched", async () => {
    const app = createApp();
    const { workspaceId, purchase } = await setUpPendingPurchase(app, "webhook1@example.com", "starter");

    vi.mocked(verifyAndConstructEvent).mockReturnValue(
      buildEvent("checkout.session.completed", purchase.providerCheckoutSessionId),
    );
    const res = await postWebhook(app, "sig_doesnt_matter_mocked");

    expect(res.status).toBe(200);
    const balance = db.workspaceCreditBalances.find((b) => b.workspaceId === workspaceId);
    // Exact GRANT amount: the starter package's 100 credits, no more, no less.
    expect(balance?.availableCredits).toBe(100);
    // reservedCredits is untouched by a purchase grant - it is only ever
    // moved by the generation-reservation flow (Task 3A), never by billing.
    expect(balance?.reservedCredits ?? 0).toBe(0);

    const updated = db.purchases.find((p) => p.id === purchase.id);
    expect(updated?.status).toBe("COMPLETED");
    expect(updated?.providerPaymentIntentId).toBe("pi_test_123");

    const grantEntry = db.creditLedgerEntries.find((e) => e.workspaceId === workspaceId && e.type === "GRANT");
    expect(grantEntry).toBeDefined();
    expect(grantEntry?.amount).toBe(100);
    expect((grantEntry?.metadataJson as Record<string, unknown>)?.purchaseId).toBe(purchase.id);
  });

  it("7: a duplicate webhook delivery for the same Checkout Session does not grant credits twice", async () => {
    const app = createApp();
    const { workspaceId, purchase } = await setUpPendingPurchase(app, "webhook2@example.com", "starter");
    vi.mocked(verifyAndConstructEvent).mockReturnValue(
      buildEvent("checkout.session.completed", purchase.providerCheckoutSessionId),
    );

    const first = await postWebhook(app, "sig1");
    const second = await postWebhook(app, "sig2");

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);

    const balance = db.workspaceCreditBalances.find((b) => b.workspaceId === workspaceId);
    expect(balance?.availableCredits).toBe(100); // not 200

    const grantEntries = db.creditLedgerEntries.filter((e) => e.workspaceId === workspaceId && e.type === "GRANT");
    expect(grantEntries).toHaveLength(1);
  });

  it("8: concurrent webhook deliveries for the same Checkout Session grant credits exactly once", async () => {
    const app = createApp();
    const { workspaceId, purchase } = await setUpPendingPurchase(app, "webhook3@example.com", "short");
    vi.mocked(verifyAndConstructEvent).mockReturnValue(
      buildEvent("checkout.session.completed", purchase.providerCheckoutSessionId),
    );

    const [a, b] = await Promise.all([postWebhook(app, "sig1"), postWebhook(app, "sig2")]);

    expect([a.status, b.status]).toEqual([200, 200]);
    const balance = db.workspaceCreditBalances.find((bal) => bal.workspaceId === workspaceId);
    expect(balance?.availableCredits).toBe(1000); // short pack's credits, granted once, not 2000

    const grantEntries = db.creditLedgerEntries.filter((e) => e.workspaceId === workspaceId && e.type === "GRANT");
    expect(grantEntries).toHaveLength(1);
  });

  it("9: an invalid webhook signature is rejected and grants nothing", async () => {
    const app = createApp();
    const { workspaceId, purchase } = await setUpPendingPurchase(app, "webhook4@example.com", "starter");

    // Mirrors exactly what the real verifyAndConstructEvent (backed by
    // stripe.webhooks.constructEvent) does on a bad signature: throw an
    // HttpError(400), never return an event.
    vi.mocked(verifyAndConstructEvent).mockImplementation(() => {
      throw new HttpError(400, "Invalid Stripe webhook signature: no matching signature found");
    });
    const res = await postWebhook(app, "t=1,v1=not_a_real_signature");

    expect(res.status).toBe(400);
    const balance = db.workspaceCreditBalances.find((b) => b.workspaceId === workspaceId);
    expect(balance?.availableCredits ?? 0).toBe(0);
    const updated = db.purchases.find((p) => p.id === purchase.id);
    expect(updated?.status).toBe("PENDING");
  });

  it("10: a missing Stripe-Signature header is rejected", async () => {
    const app = createApp();
    await setUpPendingPurchase(app, "webhook5@example.com");

    // Mirrors verifyAndConstructEvent's own missing-header guard, which
    // runs before it ever calls into the Stripe SDK.
    vi.mocked(verifyAndConstructEvent).mockImplementation(() => {
      throw new HttpError(400, "Missing Stripe-Signature header");
    });
    const res = await postWebhook(app /* no signature header */);
    expect(res.status).toBe(400);
  });

  it("11: checkout.session.expired marks the purchase FAILED and grants nothing", async () => {
    const app = createApp();
    const { workspaceId, purchase } = await setUpPendingPurchase(app, "webhook6@example.com");
    vi.mocked(verifyAndConstructEvent).mockReturnValue(
      buildEvent("checkout.session.expired", purchase.providerCheckoutSessionId, { payment_status: "unpaid" }),
    );

    const res = await postWebhook(app, "sig");
    expect(res.status).toBe(200);

    const updated = db.purchases.find((p) => p.id === purchase.id);
    expect(updated?.status).toBe("FAILED");
    const balance = db.workspaceCreditBalances.find((b) => b.workspaceId === workspaceId);
    expect(balance?.availableCredits ?? 0).toBe(0);
    const grantEntries = db.creditLedgerEntries.filter((e) => e.workspaceId === workspaceId && e.type === "GRANT");
    expect(grantEntries).toHaveLength(0);
  });

  it("12: an unsupported event type is acknowledged (200) and ignored", async () => {
    const app = createApp();
    const { workspaceId, purchase } = await setUpPendingPurchase(app, "webhook7@example.com");
    vi.mocked(verifyAndConstructEvent).mockReturnValue(
      buildEvent("payment_intent.created", purchase.providerCheckoutSessionId),
    );

    const res = await postWebhook(app, "sig");
    expect(res.status).toBe(200);

    const updated = db.purchases.find((p) => p.id === purchase.id);
    expect(updated?.status).toBe("PENDING"); // untouched
    const balance = db.workspaceCreditBalances.find((b) => b.workspaceId === workspaceId);
    expect(balance?.availableCredits ?? 0).toBe(0);
  });

  it("13: a completed session with payment_status != paid is not granted", async () => {
    const app = createApp();
    const { workspaceId, purchase } = await setUpPendingPurchase(app, "webhook8@example.com");
    vi.mocked(verifyAndConstructEvent).mockReturnValue(
      buildEvent("checkout.session.completed", purchase.providerCheckoutSessionId, { payment_status: "unpaid" }),
    );

    const res = await postWebhook(app, "sig");
    expect(res.status).toBe(200);

    const updated = db.purchases.find((p) => p.id === purchase.id);
    expect(updated?.status).toBe("PENDING");
    const balance = db.workspaceCreditBalances.find((b) => b.workspaceId === workspaceId);
    expect(balance?.availableCredits ?? 0).toBe(0);
  });

  it("14: a webhook for a Checkout Session this app never created is a safe no-op", async () => {
    const app = createApp();
    // No setup - this session id was never created via POST /checkout.
    vi.mocked(verifyAndConstructEvent).mockReturnValue(
      buildEvent("checkout.session.completed", "cs_test_never_created"),
    );
    const res = await postWebhook(app, "sig");
    expect(res.status).toBe(200); // acknowledged, not rejected
    expect(db.creditLedgerEntries).toHaveLength(0);
  });

  it("15: malformed/missing metadata on the event does not break reconciliation - the Checkout Session id (not metadata) drives the grant", async () => {
    const app = createApp();
    const { workspaceId, purchase } = await setUpPendingPurchase(app, "webhook9@example.com", "medium");
    // No `metadata` field at all - the handler never reads
    // event.data.object.metadata for the grant decision at all, so this
    // must not change the outcome.
    vi.mocked(verifyAndConstructEvent).mockReturnValue({
      id: "evt_malformed_meta",
      type: "checkout.session.completed",
      data: {
        object: {
          id: purchase.providerCheckoutSessionId,
          payment_status: "paid",
          payment_intent: "pi_test_123",
          metadata: undefined,
        },
      },
    });

    const res = await postWebhook(app, "sig");
    expect(res.status).toBe(200);

    const balance = db.workspaceCreditBalances.find((b) => b.workspaceId === workspaceId);
    expect(balance?.availableCredits).toBe(4000); // medium package's credits, granted normally
    const updated = db.purchases.find((p) => p.id === purchase.id);
    expect(updated?.status).toBe("COMPLETED");
  });

  it("16: an expanded PaymentIntent object on the event (not just a string id) is handled correctly - the id is extracted via .id, never stored as the raw object", async () => {
    const app = createApp();
    const { workspaceId, purchase } = await setUpPendingPurchase(app, "webhook11@example.com", "starter");
    // Stripe returns `payment_intent` as a plain string id by default, but
    // as an *expanded* PaymentIntent object when the caller requested
    // expansion - both are legitimate representations of the same field
    // (see billing.controller.ts's resolvePaymentIntentId). This event uses
    // the expanded-object form.
    vi.mocked(verifyAndConstructEvent).mockReturnValue(
      buildEvent("checkout.session.completed", purchase.providerCheckoutSessionId, {
        payment_intent: { id: "pi_expanded_object_456", amount: 200, currency: "usd" },
      }),
    );

    const res = await postWebhook(app, "sig");
    expect(res.status).toBe(200);

    const balance = db.workspaceCreditBalances.find((b) => b.workspaceId === workspaceId);
    expect(balance?.availableCredits).toBe(100); // starter package's credits, granted normally
    const updated = db.purchases.find((p) => p.id === purchase.id);
    expect(updated?.status).toBe("COMPLETED");
    // The extracted *string* id, not the expanded object itself.
    expect(updated?.providerPaymentIntentId).toBe("pi_expanded_object_456");
  });

  it("17: a failure during the credit-grant step rolls back the whole transaction - Purchase stays PENDING (not permanently COMPLETED without its GRANT) and the balance is unchanged", async () => {
    const app = createApp();
    const { workspaceId, purchase } = await setUpPendingPurchase(app, "webhook10@example.com", "starter");
    vi.mocked(verifyAndConstructEvent).mockReturnValue(
      buildEvent("checkout.session.completed", purchase.providerCheckoutSessionId),
    );

    // Simulate an unexpected mid-transaction failure in the GRANT step
    // itself (e.g. a real transient DB error writing the ledger row) -
    // reconcilePurchaseCompletion's single prisma.$transaction(...) call
    // must make the Purchase-status flip and the ledger/balance write
    // all-or-nothing, so this must NOT leave the Purchase row flipped to
    // COMPLETED with no matching GRANT and no balance increase.
    const { prisma: fakePrisma } = await import("./helpers/fake-prisma");
    const originalLedgerCreate = fakePrisma.creditLedgerEntry.create;
    fakePrisma.creditLedgerEntry.create = vi.fn(async () => {
      throw new Error("simulated transient database failure while writing the GRANT ledger entry");
    });

    try {
      const res = await postWebhook(app, "sig");
      // errorHandler.ts's confirmed fallback for an unhandled thrown error.
      expect(res.status).toBe(500);
    } finally {
      fakePrisma.creditLedgerEntry.create = originalLedgerCreate;
    }

    const updated = db.purchases.find((p) => p.id === purchase.id);
    expect(updated?.status).toBe("PENDING"); // NOT left COMPLETED without its grant
    const balance = db.workspaceCreditBalances.find((b) => b.workspaceId === workspaceId);
    expect(balance?.availableCredits ?? 0).toBe(0); // unchanged
    const grantEntries = db.creditLedgerEntries.filter((e) => e.workspaceId === workspaceId && e.type === "GRANT");
    expect(grantEntries).toHaveLength(0);
  });
});
