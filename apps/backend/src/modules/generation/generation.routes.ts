import { Router } from "express";
import { asyncHandler } from "../../lib/asyncHandler";
import { requireAuth } from "../../middleware/requireAuth";
import { csrfProtection } from "../../middleware/csrf";
import { createQuote, createJob, getJob, cancelJob, listJobs } from "./generation.controller";

export const generationRouter = Router();

// Mounted at /api/generation (see app.ts) - kept as its own top-level
// prefix rather than nested under /api/courses to avoid any ambiguity with
// coursesRouter's own routing, since both would otherwise need to agree on
// Express's router-fallthrough order for overlapping path prefixes.
generationRouter.use(requireAuth);

generationRouter.post("/courses/:courseId/quotes", csrfProtection, asyncHandler(createQuote));
generationRouter.post("/courses/:courseId/jobs", csrfProtection, asyncHandler(createJob));
generationRouter.get("/courses/:courseId/jobs", asyncHandler(listJobs));
generationRouter.get("/jobs/:jobId", asyncHandler(getJob));
generationRouter.post("/jobs/:jobId/cancel", csrfProtection, asyncHandler(cancelJob));
