/**
 * Presentation helpers for the Billing page. They only format values the
 * server already provided (catalog cents/credits, balance integers); nothing
 * here computes a price, a rate or a balance.
 */

/** Catalog prices are integer USD cents (`priceUsdCents`, `currency: "usd"`). */
export function formatUsd(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

export function formatCredits(credits: number): string {
  return credits.toLocaleString();
}
