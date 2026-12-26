import { Router } from "express";
import { protect, adminOnly } from "../middleware/authMiddleware.js";
import {
  adminReadLimiter,
  adminActionLimiter,
  adminMatchCreateLimiter,
} from "../middleware/rateLimitMiddleware.js";
import {
  createMatch,
  listMatches,
  getMatchDetails,
  getArchivedCycleController,
  startMatchController,
  pauseMatchController,
  resumeMatchController,
  completeMatchController,
  nextCycleMatchController,
} from "../controllers/adminController.js";

const router = Router();

// Enforce authentication and live DB role check on every admin route
router.use(protect, adminOnly);

router.post("/matches", adminMatchCreateLimiter, createMatch);
router.get("/matches", adminReadLimiter, listMatches);
router.get("/matches/:id", adminReadLimiter, getMatchDetails);
router.get("/matches/:id/cycles/:cycle", adminReadLimiter, getArchivedCycleController);
router.post("/matches/:id/start", adminActionLimiter, startMatchController);
router.post("/matches/:id/pause", adminActionLimiter, pauseMatchController);
router.post("/matches/:id/resume", adminActionLimiter, resumeMatchController);
router.post("/matches/:id/complete", adminActionLimiter, completeMatchController);
router.post("/matches/:id/next-cycle", adminActionLimiter, nextCycleMatchController);

export default router;
