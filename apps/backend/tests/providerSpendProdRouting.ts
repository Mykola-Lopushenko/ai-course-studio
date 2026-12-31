/**
 * A4-R3-4C.2.4. Pure, offline-testable helpers that route the PRODUCTION Prisma singleton (`src/lib/prisma.ts`) to the dedicated
 * disposable test database.
 *
 * `src/lib/prisma.ts` evaluates `globalThis.prisma ?? new PrismaClient()` ONCE, when the module is first evaluated, and
 * `new PrismaClient()` connects to the DEFAULT `DATABASE_URL` (the application database). Setting `SLIDE_PLAN_DB_TEST_URL` does
 * not redirect it. The only supported redirect is to put the dedicated client on `globalThis.prisma` BEFORE the first
 * evaluation of that module, i.e. before any (transitive, static) import of it. These helpers make that precondition explicit
 * and make a violation fail the suite BEFORE any query is issued through the wrong client. No URL or credential is ever echoed.
 */
export interface PrismaRegistry {
  prisma?: unknown;
}

/** Registers the dedicated client as the production singleton. Refuses if ANY other client is already registered. */
export function registerProductionPrismaClient(registry: PrismaRegistry, dedicated: unknown): void {
  if (dedicated === null || dedicated === undefined || typeof dedicated !== "object")
    throw new Error("the dedicated Prisma client is missing; refusing to route the production singleton");
  if (registry.prisma !== undefined && registry.prisma !== dedicated)
    throw new Error(
      "a different Prisma client is already registered as the production singleton (src/lib/prisma was evaluated before the dedicated " +
        "client was registered, probably through a static import). Import every service dynamically AFTER registering the dedicated client. " +
        "No query was issued.",
    );
  registry.prisma = dedicated;
}

/** After `src/lib/prisma` has been imported, its exported singleton MUST be the dedicated client (identity, not equality of URLs). */
export function assertProductionSingletonIsDedicated(singleton: unknown, dedicated: unknown): void {
  if (singleton !== dedicated)
    throw new Error("the production Prisma singleton is not the dedicated test client; refusing to run any service call against it");
}
