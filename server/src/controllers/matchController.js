import Match from "../models/Match.js";
import Ball from "../models/Ball.js";

const MATCH_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const NON_NEGATIVE_INT_PATTERN = /^\d+$/;

export const getMatches = async (req, res, next) => {
  try {
    const matches = await Match.find({})
      .sort({ createdAt: -1 })
      .select("-__v")
      .lean();

    return res.status(200).json({ matches });
  } catch (error) {
    return next(error);
  }
};

export const getMatchBalls = async (req, res, next) => {
  try {
    const matchId = typeof req.params.id === "string" ? req.params.id.trim() : "";

    if (!MATCH_ID_PATTERN.test(matchId)) {
      return res.status(400).json({
        message: "Invalid match ID.",
      });
    }

    const rawSince = req.query.since;
    let since = 0;

    if (rawSince !== undefined && rawSince !== "") {
      if (
        typeof rawSince !== "string" ||
        !NON_NEGATIVE_INT_PATTERN.test(rawSince)
      ) {
        return res.status(400).json({
          message: "Invalid since parameter. Must be a non-negative integer.",
        });
      }

      since = Number.parseInt(rawSince, 10);
      if (!Number.isSafeInteger(since) || since < 0) {
        return res.status(400).json({
          message: "Invalid since parameter. Must be a safe non-negative integer.",
        });
      }
    }

    const matchExists = await Match.exists({ matchId });
    if (!matchExists) {
      return res.status(404).json({
        message: "Match not found.",
      });
    }

    const balls = await Ball.find({
      matchId,
      seq: { $gt: since },
    })
      .sort({ seq: 1 })
      .select("-__v -idempotencyKey")
      .lean();

    return res.status(200).json({ balls });
  } catch (error) {
    return next(error);
  }
};
