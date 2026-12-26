import { Router } from "express";
import { getMatches, getMatchBalls } from "../controllers/matchController.js";
import { protect, adminOrDemoAdmin } from "../middleware/authMiddleware.js";
import { adminActionLimiter } from "../middleware/rateLimitMiddleware.js";
import { simulateMatch } from "../controllers/adminController.js";

const router = Router();

router.get("/", getMatches);
router.get("/:id/balls", getMatchBalls);
router.post(
  "/:id/simulate",
  protect,
  adminOrDemoAdmin,
  adminActionLimiter,
  simulateMatch
);

export default router;
