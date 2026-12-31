import { PrismaClient } from "@prisma/client";

// Singleton so dev-mode hot reload (tsx watch) doesn't open a new pool
// of DB connections on every file save.
const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

export const prisma = globalForPrisma.prisma ?? new PrismaClient();

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}
