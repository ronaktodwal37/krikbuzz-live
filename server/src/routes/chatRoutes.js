import { Router } from "express";
import { protect } from "../middleware/authMiddleware.js";
import {
  chatAttemptUserLimiter,
  chatAttemptIpLimiter,
  askMatchUserLimiter,
  askMatchIpLimiter,
} from "../middleware/rateLimitMiddleware.js";
import {
  submitChatMessage,
  fetchChatMessages,
  submitAskMatch,
} from "../controllers/chatController.js";

const router = Router();

router.get("/:id/chat", fetchChatMessages);
router.post(
  "/:id/chat",
  protect,
  chatAttemptUserLimiter,
  chatAttemptIpLimiter,
  submitChatMessage
);
router.post(
  "/:id/ask",
  protect,
  askMatchUserLimiter,
  askMatchIpLimiter,
  submitAskMatch
);

export default router;
