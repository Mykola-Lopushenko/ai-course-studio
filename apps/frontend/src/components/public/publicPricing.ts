import { CREDIT_CATALOG, type CreditPackageDefinition } from "@ai-course-builder/shared";

/**
 * Public pricing view model (UX-2G, D1-D3). The ONLY source of production
 * pricing is the shared `CREDIT_CATALOG` - the same table the backend uses to
 * resolve checkout prices - so the public page can never drift from it. The
 * authenticated `/api/billing/catalog` route is deliberately not used (it
 * requires a session). Nothing here changes a price or the billing contract.
 */

/**
 * Formats integer USD cents without unnecessary zero decimals while keeping
 * fractional prices exact: 200 -> "$2", 1999 -> "$19.99", 2050 -> "$20.50".
 * Pure and locale-independent (always US English grouping).
 */
export function formatPublicUsd(cents: number): string {
  if (!Number.isSafeInteger(cents) || cents < 0) {
    throw new RangeError(`Expected a non-negative integer number of cents, got ${String(cents)}`);
  }
  const dollars = Math.floor(cents / 100);
  const remainder = cents % 100;
  const whole = dollars.toLocaleString("en-US");
  return remainder === 0 ? `$${whole}` : `$${whole}.${String(remainder).padStart(2, "0")}`;
}

export interface PublicPackage {
  id: string;
  name: string;
  credits: number;
  creditsLabel: string;
  priceCents: number;
  priceLabel: string;
}

export interface PublicPricing {
  /** The primary course packages, in catalog order. */
  packages: readonly PublicPackage[];
  /** Additional-credit top-ups, in catalog order. */
  topups: readonly PublicPackage[];
}

function toPublicPackage(pkg: CreditPackageDefinition): PublicPackage {
  return {
    id: pkg.id,
    name: pkg.name,
    credits: pkg.credits,
    creditsLabel: `${pkg.credits.toLocaleString("en-US")} credits`,
    priceCents: pkg.priceUsdCents,
    priceLabel: formatPublicUsd(pkg.priceUsdCents),
  };
}

/** Splits a catalog into packages and top-ups, preserving its order. Exported so tests can feed fixtures. */
export function buildPublicPricing(catalog: readonly CreditPackageDefinition[] = CREDIT_CATALOG): PublicPricing {
  return {
    packages: catalog.filter((pkg) => pkg.kind === "package").map(toPublicPackage),
    topups: catalog.filter((pkg) => pkg.kind === "topup").map(toPublicPackage),
  };
}

export const PUBLIC_PRICING: PublicPricing = buildPublicPricing();
