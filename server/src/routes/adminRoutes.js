import { Router } from "express";
import {
  protect,
  adminOnly,
  adminOrDemoAdmin,
} from "../middleware/authMiddleware.js";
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

// Enforce authentication and live DB user/role hydration on every admin route.
// Individual routes enforce either adminOrDemoAdmin (scoped in service) or strict adminOnly.
router.use(protect);

router.post("/matches", adminOrDemoAdmin, adminMatchCreateLimiter, createMatch);
router.get("/matches", adminOrDemoAdmin, adminReadLimiter, listMatches);
router.get("/matches/:id", adminOrDemoAdmin, adminReadLimiter, getMatchDetails);
router.get(
  "/matches/:id/cycles/:cycle",
  adminOrDemoAdmin,
  adminReadLimiter,
  getArchivedCycleController
);
router.post("/matches/:id/start", adminOrDemoAdmin, adminActionLimiter, startMatchController);
router.post("/matches/:id/pause", adminOrDemoAdmin, adminActionLimiter, pauseMatchController);
router.post("/matches/:id/resume", adminOrDemoAdmin, adminActionLimiter, resumeMatchController);
router.post("/matches/:id/complete", adminOrDemoAdmin, adminActionLimiter, completeMatchController);
// Owner-admin only (never accessible to demo-admin)
router.post("/matches/:id/next-cycle", adminOnly, adminActionLimiter, nextCycleMatchController);

export default router;
