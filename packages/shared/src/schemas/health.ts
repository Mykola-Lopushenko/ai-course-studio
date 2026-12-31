import { z } from "zod";

/**
 * Contract for GET /api/health.
 * Frontend and backend both import this — one definition, no drift.
 */
export const healthResponseSchema = z.object({
  status: z.literal("ok"),
  service: z.literal("ai-agent-course-builder-backend"),
  timestamp: z.string().datetime(),
  database: z.enum(["connected", "unavailable"]),
});

export type HealthResponse = z.infer<typeof healthResponseSchema>;
