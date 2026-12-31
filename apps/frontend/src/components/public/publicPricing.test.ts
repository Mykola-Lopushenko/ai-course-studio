import { describe, expect, it } from "vitest";
import { CREDIT_CATALOG, type CreditPackageDefinition } from "@ai-course-builder/shared";
import { buildPublicPricing, formatPublicUsd, PUBLIC_PRICING } from "./publicPricing";

/**
 * Independent pricing contract (UX-2G, D16). The literal values below are the
 * approved catalog, written out on purpose: they are test expectations, NOT
 * production data. If the shared catalog ever changes, this file fails and
 * forces a deliberate decision. Rendered parity is tested in LandingPage.test.tsx.
 */
const APPROVED_CATALOG = [
  { id: "starter", kind: "package", name: "Starter Pack", credits: 100, priceUsdCents: 100, currency: "usd" },
  { id: "short", kind: "package", name: "Short Course Pack", credits: 1000, priceUsdCents: 1000, currency: "usd" },
  { id: "medium", kind: "package", name: "Medium Course Pack", credits: 4000, priceUsdCents: 4000, currency: "usd" },
  { id: "topup_500", kind: "topup", name: "500 Additional Credits", credits: 500, priceUsdCents: 500, currency: "usd" },
  { id: "topup_1000", kind: "topup", name: "1,000 Additional Credits", credits: 1000, priceUsdCents: 1000, currency: "usd" },
  { id: "topup_2000", kind: "topup", name: "2,000 Additional Credits", credits: 2000, priceUsdCents: 2000, currency: "usd" },
] as const;

describe("approved shared credit catalog contract", () => {
  it("has exactly the six approved packages, in the approved order", () => {
    const actual = CREDIT_CATALOG.map(({ id, kind, name, credits, priceUsdCents, currency }) => ({
      id,
      kind,
      name,
      credits,
      priceUsdCents,
      currency,
    }));
    expect(actual).toEqual(APPROVED_CATALOG);
  });

  it("uses unique identifiers and USD only", () => {
    expect(new Set(CREDIT_CATALOG.map((pkg) => pkg.id)).size).toBe(CREDIT_CATALOG.length);
    expect(CREDIT_CATALOG.every((pkg) => pkg.currency === "usd")).toBe(true);
  });

  it("stores prices as non-negative integer cents", () => {
    for (const pkg of CREDIT_CATALOG) expect(Number.isInteger(pkg.priceUsdCents) && pkg.priceUsdCents >= 0).toBe(true);
  });
});

describe("public pricing view model", () => {
  it("separates the three course packages from the three top-ups, preserving catalog order", () => {
    expect(PUBLIC_PRICING.packages.map((pkg) => pkg.id)).toEqual(["starter", "short", "medium"]);
    expect(PUBLIC_PRICING.topups.map((pkg) => pkg.id)).toEqual(["topup_500", "topup_1000", "topup_2000"]);
  });

  it("carries the catalog's names, credits and cents unchanged", () => {
    const all = [...PUBLIC_PRICING.packages, ...PUBLIC_PRICING.topups];
    expect(all.map(({ id, name, credits, priceCents }) => ({ id, name, credits, priceCents }))).toEqual(
      APPROVED_CATALOG.map(({ id, name, credits, priceUsdCents }) => ({ id, name, credits, priceCents: priceUsdCents })),
    );
  });

  it("formats the approved prices and credit labels", () => {
    expect(PUBLIC_PRICING.packages.map((pkg) => [pkg.priceLabel, pkg.creditsLabel])).toEqual([
      ["$1", "100 credits"],
      ["$10", "1,000 credits"],
      ["$40", "4,000 credits"],
    ]);
    expect(PUBLIC_PRICING.topups.map((pkg) => [pkg.priceLabel, pkg.creditsLabel])).toEqual([
      ["$5", "500 credits"],
      ["$10", "1,000 credits"],
      ["$20", "2,000 credits"],
    ]);
  });

  it("is derived from whatever catalog it is given (nothing is hard-coded)", () => {
    const fixture: CreditPackageDefinition[] = [
      { id: "starter", kind: "package", name: "Fixture", description: "d", credits: 7, priceUsdCents: 1999, currency: "usd" },
      { id: "topup_500", kind: "topup", name: "Fixture top-up", description: "d", credits: 1234, priceUsdCents: 2050, currency: "usd" },
    ];
    const pricing = buildPublicPricing(fixture);
    expect(pricing.packages).toEqual([
      { id: "starter", name: "Fixture", credits: 7, creditsLabel: "7 credits", priceCents: 1999, priceLabel: "$19.99" },
    ]);
    expect(pricing.topups).toEqual([
      { id: "topup_500", name: "Fixture top-up", credits: 1234, creditsLabel: "1,234 credits", priceCents: 2050, priceLabel: "$20.50" },
    ]);
  });

  it("does not expose descriptions, per-credit rates or savings", () => {
    for (const pkg of [...PUBLIC_PRICING.packages, ...PUBLIC_PRICING.topups]) {
      expect(Object.keys(pkg).sort()).toEqual(["credits", "creditsLabel", "id", "name", "priceCents", "priceLabel"]);
    }
  });
});

describe("formatPublicUsd", () => {
  it.each<[number, string]>([
    [100, "$1"],
    [1000, "$10"],
    [4000, "$40"],
    [1999, "$19.99"],
    [2050, "$20.50"],
    [201, "$2.01"],
    [0, "$0"],
    [1, "$0.01"],
    [99, "$0.99"],
    [100, "$1"],
    [100000, "$1,000"],
    [123456, "$1,234.56"],
  ])("formats %i cents as %s", (cents, expected) => {
    expect(formatPublicUsd(cents)).toBe(expected);
  });

  it("never rounds a fractional price to whole dollars", () => {
    for (const cents of [101, 150, 199, 1999, 2001, 2050, 9999]) {
      expect(formatPublicUsd(cents)).toMatch(/\.\d{2}$/);
    }
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("rejects the invalid amount %s", (cents) => {
    expect(() => formatPublicUsd(cents)).toThrow(RangeError);
  });
});
