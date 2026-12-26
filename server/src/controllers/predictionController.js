import { z } from "zod";
import { PREDICTION_BUCKETS } from "../models/Prediction.js";
import {
  createPrediction,
  getLeaderboard,
} from "../services/predictionService.js";

const MATCH_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

const predictionSchema = z.object({
  innings: z
    .number({ error: "innings must be a number" })
    .int("innings must be an integer")
    .min(1, "innings must be a positive integer"),
  over: z
    .number({ error: "over must be a number" })
    .int("over must be an integer")
    .min(0, "over must be a non-negative integer")
    .max(49, "over must be at most 49"),
  bucket: z.enum(PREDICTION_BUCKETS, {
    error: 'bucket must be one of "0-5", "6-10", or "11+"',
  }),
});

const formatValidationErrors = (issues) =>
  issues.map((issue) => ({
    field: issue.path.join("."),
    message: issue.message,
  }));

export const submitPrediction = async (req, res, next) => {
  try {
    const matchId = typeof req.params.id === "string" ? req.params.id.trim() : "";

    if (!MATCH_ID_PATTERN.test(matchId)) {
      return res.status(400).json({
        message: "Invalid match ID.",
      });
    }

    const parsed = predictionSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        message: "Validation failed",
        errors: formatValidationErrors(parsed.error.issues),
      });
    }

    // Always use authenticated user ID from protect middleware, never req.body
    const prediction = await createPrediction({
      matchId,
      userId: req.user._id,
      innings: parsed.data.innings,
      over: parsed.data.over,
      bucket: parsed.data.bucket,
    });

    return res.status(201).json({
      prediction: {
        id: prediction._id.toString(),
        matchId: prediction.matchId,
        innings: prediction.innings,
        over: prediction.over,
        bucket: prediction.bucket,
        actualBucket: prediction.actualBucket,
        points: prediction.points,
        isSettled: prediction.isSettled,
        createdAt: prediction.createdAt,
        updatedAt: prediction.updatedAt,
      },
    });
  } catch (error) {
    if (error?.statusCode) {
      return res.status(error.statusCode).json({
        message: error.message,
      });
    }
    return next(error);
  }
};

export const getMatchLeaderboard = async (req, res, next) => {
  try {
    const matchId = typeof req.params.id === "string" ? req.params.id.trim() : "";

    if (!MATCH_ID_PATTERN.test(matchId)) {
      return res.status(400).json({
        message: "Invalid match ID.",
      });
    }

    const leaderboard = await getLeaderboard(matchId);

    return res.status(200).json({ leaderboard });
  } catch (error) {
    if (error?.statusCode) {
      return res.status(error.statusCode).json({
        message: error.message,
      });
    }
    return next(error);
  }
};
