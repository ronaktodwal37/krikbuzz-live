import { Router } from "express";
import { protect } from "../middleware/authMiddleware.js";
import {
  submitChatMessage,
  fetchChatMessages,
  submitAskMatch,
} from "../controllers/chatController.js";

const router = Router();

router.get("/:id/chat", fetchChatMessages);
router.post("/:id/chat", protect, submitChatMessage);
router.post("/:id/ask", protect, submitAskMatch);

export default router;
