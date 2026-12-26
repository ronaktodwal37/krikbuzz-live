import { Router } from "express";
import { protect } from "../middleware/authMiddleware.js";
import {
  predictionUserLimiter,
  predictionIpLimiter,
  leaderboardIpLimiter,
} from "../middleware/rateLimitMiddleware.js";
import {
  submitPrediction,
  getMatchLeaderboard,
} from "../controllers/predictionController.js";

const router = Router();

router.post(
  "/:id/predictions",
  protect,
  predictionUserLimiter,
  predictionIpLimiter,
  submitPrediction
);
router.get("/:id/leaderboard", leaderboardIpLimiter, getMatchLeaderboard);

export default router;
