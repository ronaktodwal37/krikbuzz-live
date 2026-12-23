import { Router } from "express";
import { protect } from "../middleware/authMiddleware.js";
import {
  submitPrediction,
  getMatchLeaderboard,
} from "../controllers/predictionController.js";

const router = Router();

router.post("/:id/predictions", protect, submitPrediction);
router.get("/:id/leaderboard", getMatchLeaderboard);

export default router;
