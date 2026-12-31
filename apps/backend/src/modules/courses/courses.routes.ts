import { Router } from "express";
import { asyncHandler } from "../../lib/asyncHandler";
import { requireAuth } from "../../middleware/requireAuth";
import { csrfProtection } from "../../middleware/csrf";
import {
  list,
  createQuick,
  getById,
  updateIntake,
  saveCompletedIntakeHandler,
  completeIntake,
  archive,
  restore,
  remove,
} from "./courses.controller";

export const coursesRouter = Router();

// Every course route requires an authenticated session; mutating routes
// additionally require a matching double-submit CSRF token.
coursesRouter.use(requireAuth);

coursesRouter.get("/", asyncHandler(list));
coursesRouter.post("/", csrfProtection, asyncHandler(createQuick));
coursesRouter.get("/:id", asyncHandler(getById));
coursesRouter.patch("/:id/intake", csrfProtection, asyncHandler(updateIntake));
coursesRouter.put("/:id/intake/completed", csrfProtection, asyncHandler(saveCompletedIntakeHandler));
coursesRouter.post("/:id/intake/complete", csrfProtection, asyncHandler(completeIntake));
coursesRouter.post("/:id/archive", csrfProtection, asyncHandler(archive));
coursesRouter.post("/:id/restore", csrfProtection, asyncHandler(restore));
coursesRouter.delete("/:id", csrfProtection, asyncHandler(remove));
