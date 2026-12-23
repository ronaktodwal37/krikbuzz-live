import mongoose from "mongoose";
import Match from "../models/Match.js";
import Ball from "../models/Ball.js";
import Prediction, { PREDICTION_BUCKETS } from "../models/Prediction.js";

const TRANSACTION_OPTIONS = {
  readConcern: { level: "snapshot" },
  writeConcern: { w: "majority" },
  readPreference: "primary",
};

let indexesInitPromise = null;

const createServiceError = (code, message, statusCode) => {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
};

export const ensurePredictionIndexes = async () => {
  if (!indexesInitPromise) {
    indexesInitPromise = Prediction.init().catch((error) => {
      indexesInitPromise = null;
      throw error;
    });
  }
  await indexesInitPromise;
};

export const getBucketForRuns = (totalRuns) => {
  if (totalRuns <= 5) {
    return "0-5";
  }
  if (totalRuns <= 10) {
    return "6-10";
  }
  return "11+";
};

export const calculatePredictionPoints = (predictedBucket, actualBucket) => {
  const predictedIndex = PREDICTION_BUCKETS.indexOf(predictedBucket);
  const actualIndex = PREDICTION_BUCKETS.indexOf(actualBucket);

  if (predictedIndex === -1 || actualIndex === -1) {
    return 0;
  }

  const distance = Math.abs(predictedIndex - actualIndex);
  if (distance === 0) {
    return 10;
  }
  if (distance === 1) {
    return 3;
  }
  return 0;
};

/**
 * Submits a fan prediction for an over before its first legal delivery.
 * Uses zero-indexed over numbering: currentOver = Math.floor(match.legalBalls / 6).
 */
export const createPrediction = async ({
  matchId,
  userId,
  innings,
  over,
  bucket,
}) => {
  await ensurePredictionIndexes();

  const session = await mongoose.startSession();
  let createdPrediction = null;

  try {
    await session.withTransaction(async () => {
      createdPrediction = null;

      const match = await Match.findOne({ matchId }).session(session);
      if (!match) {
        throw createServiceError("MATCH_NOT_FOUND", "Match not found.", 404);
      }

      if (match.status !== "live") {
        throw createServiceError(
          "MATCH_NOT_LIVE",
          `Predictions are only accepted while the match is live (current status: ${match.status}).`,
          409
        );
      }

      if (innings !== match.currentInnings) {
        throw createServiceError(
          "INVALID_INNINGS",
          `Predictions are only allowed for the current innings (${match.currentInnings}).`,
          400
        );
      }

      // Zero-indexed over convention matching scoringService.js
      const currentOver = Math.floor(match.legalBalls / 6);
      const legalBallsInCurrentOver = match.legalBalls % 6;

      if (
        over < currentOver ||
        (over === currentOver && legalBallsInCurrentOver > 0)
      ) {
        throw createServiceError(
          "OVER_LOCKED",
          `Over ${over} has already started or completed and is locked for predictions.`,
          409
        );
      }

      const [prediction] = await Prediction.create(
        [
          {
            matchId,
            userId,
            innings,
            over,
            bucket,
          },
        ],
        { session }
      );

      createdPrediction = prediction;
    }, TRANSACTION_OPTIONS);

    return createdPrediction;
  } catch (error) {
    if (error?.code === 11000) {
      throw createServiceError(
        "DUPLICATE_PREDICTION",
        `You have already submitted a prediction for over ${over} of innings ${innings}.`,
        409
      );
    }
    throw error;
  } finally {
    await session.endSession();
  }
};

/**
 * Settles all unsettled predictions for a completed over (requires exactly 6 legal deliveries).
 * Idempotent and transaction-safe: never settles incomplete overs and never awards points twice.
 */
export const settleOver = async (matchId, innings, over) => {
  await ensurePredictionIndexes();

  const session = await mongoose.startSession();
  let result = null;

  try {
    await session.withTransaction(async () => {
      result = null;

      const rows = await Ball.aggregate([
        { $match: { matchId, innings, over } },
        {
          $group: {
            _id: null,
            legalBallCount: { $sum: { $cond: ["$isLegalDelivery", 1, 0] } },
            totalRuns: { $sum: "$totalRuns" },
          },
        },
      ]).session(session);

      const legalBallCount = rows.length > 0 ? rows[0].legalBallCount : 0;
      const totalRuns = rows.length > 0 ? rows[0].totalRuns : 0;

      // Never settle an over before all 6 legal deliveries are recorded
      if (legalBallCount < 6) {
        result = {
          settled: false,
          reason: "OVER_INCOMPLETE",
          legalBallCount,
          totalRuns,
          actualBucket: null,
          settledCount: 0,
        };
        return;
      }

      const actualBucket = getBucketForRuns(totalRuns);

      const unsettledPredictions = await Prediction.find({
        matchId,
        innings,
        over,
        isSettled: false,
      }).session(session);

      if (unsettledPredictions.length === 0) {
        result = {
          settled: true,
          alreadySettled: true,
          legalBallCount,
          totalRuns,
          actualBucket,
          settledCount: 0,
        };
        return;
      }

      let settledCount = 0;

      for (const prediction of unsettledPredictions) {
        const points = calculatePredictionPoints(
          prediction.bucket,
          actualBucket
        );

        // Conditional guard ensures points are never awarded twice
        const updateResult = await Prediction.updateOne(
          { _id: prediction._id, isSettled: false },
          {
            $set: {
              actualBucket,
              points,
              isSettled: true,
            },
          },
          { session }
        );

        settledCount += updateResult.modifiedCount;
      }

      result = {
        settled: true,
        alreadySettled: false,
        legalBallCount,
        totalRuns,
        actualBucket,
        settledCount,
      };
    }, TRANSACTION_OPTIONS);

    return result;
  } finally {
    await session.endSession();
  }
};

/**
 * Aggregates settled prediction points per user for a match.
 * Returns only rank, name, and points (never email, password, or JWT).
 * Users with zero settled points are omitted.
 */
export const getLeaderboard = async (matchId) => {
  const matchExists = await Match.exists({ matchId });
  if (!matchExists) {
    throw createServiceError("MATCH_NOT_FOUND", "Match not found.", 404);
  }

  const rows = await Prediction.aggregate([
    {
      $match: {
        matchId,
        isSettled: true,
      },
    },
    {
      $group: {
        _id: "$userId",
        points: { $sum: "$points" },
      },
    },
    {
      $match: {
        points: { $gt: 0 },
      },
    },
    {
      $lookup: {
        from: "users",
        localField: "_id",
        foreignField: "_id",
        as: "user",
      },
    },
    { $unwind: "$user" },
    {
      $project: {
        _id: 0,
        userId: "$_id",
        name: "$user.name",
        points: 1,
      },
    },
    {
      // Deterministic tie-breaking: points desc, name asc, userId asc
      $sort: {
        points: -1,
        name: 1,
        userId: 1,
      },
    },
  ]);

  return rows.map((row, index) => ({
    rank: index + 1,
    name: row.name,
    points: row.points,
  }));
};
