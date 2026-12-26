import { z } from "zod";
import {
  postChatMessage,
  getChatMessages,
  askMatch,
} from "../services/chatService.js";

const MATCH_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

const chatSchema = z.object({
  text: z
    .string({ error: "text must be a string" })
    .trim()
    .min(1, "Message cannot be empty")
    .max(500, "Message must be at most 500 characters"),
});

const askSchema = z.object({
  question: z
    .string({ error: "question must be a string" })
    .trim()
    .min(3, "Question must be at least 3 characters")
    .max(300, "Question must be at most 300 characters"),
});

const formatValidationErrors = (issues) =>
  issues.map((issue) => ({
    field: issue.path.join("."),
    message: issue.message,
  }));

export const submitChatMessage = async (req, res, next) => {
  try {
    const matchId = typeof req.params.id === "string" ? req.params.id.trim() : "";
    if (!MATCH_ID_PATTERN.test(matchId)) {
      return res.status(400).json({ message: "Invalid match ID." });
    }

    const parsed = chatSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        message: "Validation failed",
        errors: formatValidationErrors(parsed.error.issues),
      });
    }

    const chatMessage = await postChatMessage({
      matchId,
      userId: req.user._id,
      userName: req.user.name,
      text: parsed.data.text,
    });

    return res.status(201).json({ message: chatMessage });
  } catch (error) {
    if (error?.code === "RATE_LIMITED") {
      res.set("Retry-After", String(error.retryAfterSeconds ?? 1));
      return res.status(429).json({ message: error.message });
    }

    if (error?.code === "RATE_LIMIT_CAPACITY_EXCEEDED") {
      res.set("Retry-After", String(error.retryAfterSeconds ?? 10));
      return res.status(503).json({ message: error.message });
    }

    if (error?.code === "MESSAGE_REJECTED") {
      return res.status(422).json({
        message: error.message,
        category: error.category,
        reason: error.reason,
      });
    }

    if (error?.statusCode) {
      return res.status(error.statusCode).json({ message: error.message });
    }

    return next(error);
  }
};

export const fetchChatMessages = async (req, res, next) => {
  try {
    const matchId = typeof req.params.id === "string" ? req.params.id.trim() : "";
    if (!MATCH_ID_PATTERN.test(matchId)) {
      return res.status(400).json({ message: "Invalid match ID." });
    }

    const messages = await getChatMessages(matchId);
    return res.status(200).json({ messages });
  } catch (error) {
    if (error?.statusCode) {
      return res.status(error.statusCode).json({ message: error.message });
    }
    return next(error);
  }
};

export const submitAskMatch = async (req, res, next) => {
  try {
    const matchId = typeof req.params.id === "string" ? req.params.id.trim() : "";
    if (!MATCH_ID_PATTERN.test(matchId)) {
      return res.status(400).json({ message: "Invalid match ID." });
    }

    const parsed = askSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        message: "Validation failed",
        errors: formatValidationErrors(parsed.error.issues),
      });
    }

    const result = await askMatch({
      matchId,
      question: parsed.data.question,
    });

    const payload = { answer: result.answer };
    if (result.fallback) {
      payload.fallback = true;
    }
    return res.status(200).json(payload);
  } catch (error) {
    if (error?.statusCode) {
      return res.status(error.statusCode).json({ message: error.message });
    }
    return next(error);
  }
};
