import type { Request, Response } from "express";
import type { HealthResponse } from "@ai-course-builder/shared";
import { checkDatabaseConnection } from "./health.service";

export async function getHealth(_req: Request, res: Response<HealthResponse>) {
  const database = await checkDatabaseConnection();

  res.json({
    status: "ok",
    service: "ai-agent-course-builder-backend",
    timestamp: new Date().toISOString(),
    database,
  });
}
