import { prisma } from "../../lib/prisma";

export async function checkDatabaseConnection(): Promise<"connected" | "unavailable"> {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return "connected";
  } catch (err) {
    console.error("Database health check failed:", err);
    return "unavailable";
  }
}
