import mongoose from "mongoose";
import Match from "../models/Match.js";
import Ball from "../models/Ball.js";
import Prediction, { PREDICTION_BUCKETS } from "../models/Prediction.js";
import { normalizeCycle, buildCycleFilter } from "../utils/cycle.js";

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

      // Compute inline (do not import matchLifecycleService.js to avoid circular dependency)
      const totalOvers =
        Number.isInteger(match.totalOvers) && match.totalOvers >= 1
          ? match.totalOvers
          : 20;

      if (over >= totalOvers) {
        throw createServiceError(
          "INVALID_OVER",
          `Over ${over} exceeds this match's configured limit (${totalOvers} overs, valid range 0-${totalOvers - 1}).`,
          400
        );
      }

      const cycle = normalizeCycle(match);

      const [prediction] = await Prediction.create(
        [
          {
            matchId,
            cycle,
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
 * Pure settlement evaluator for a single over's ball totals.
 * - Normal mode (allowIncomplete = false): requires >= 6 legal deliveries.
 * - Final-over mode (allowIncomplete = true, used strictly after an innings ends):
 *   settles a started partial over (ballCount > 0) using actual total runs scored.
 *   Unbowled overs (ballCount === 0) are never assigned a fake bucket.
 */
export const evaluateOverSettlement = ({
  ballCount,
  legalBallCount,
  totalRuns,
  allowIncomplete = false,
}) => {
  if (ballCount === 0) {
    return {
      canSettle: false,
      reason: "OVER_NOT_BOWLED",
      actualBucket: null,
      partialOver: false,
    };
  }

  if (legalBallCount < 6 && !allowIncomplete) {
    return {
      canSettle: false,
      reason: "OVER_INCOMPLETE",
      actualBucket: null,
      partialOver: false,
    };
  }

  return {
    canSettle: true,
    reason: null,
    actualBucket: getBucketForRuns(totalRuns),
    partialOver: legalBallCount < 6,
  };
};

/**
 * Settles all unsettled predictions for an over inside an ACID transaction.
 * Idempotent: conditional `{ isSettled: false }` update prevents double awards.
 */
export const settleOver = async (
  matchId,
  innings,
  over,
  cycle = 1,
  options = {}
) => {
  await ensurePredictionIndexes();

  const allowIncomplete = Boolean(options.allowIncomplete);
  const normalizedCycle = normalizeCycle(cycle);
  const cycleQuery = buildCycleFilter(normalizedCycle);
  const session = await mongoose.startSession();
  let result = null;

  try {
    await session.withTransaction(async () => {
      result = null;

      const rows = await Ball.aggregate([
        { $match: { matchId, ...cycleQuery, innings, over } },
        {
          $group: {
            _id: null,
            ballCount: { $sum: 1 },
            legalBallCount: { $sum: { $cond: ["$isLegalDelivery", 1, 0] } },
            totalRuns: { $sum: "$totalRuns" },
          },
        },
      ]).session(session);

      const ballCount = rows.length > 0 ? rows[0].ballCount : 0;
      const legalBallCount = rows.length > 0 ? rows[0].legalBallCount : 0;
      const totalRuns = rows.length > 0 ? rows[0].totalRuns : 0;

      const decision = evaluateOverSettlement({
        ballCount,
        legalBallCount,
        totalRuns,
        allowIncomplete,
      });

      if (!decision.canSettle) {
        result = {
          settled: false,
          reason: decision.reason,
          legalBallCount,
          totalRuns,
          actualBucket: null,
          partialOver: false,
          settledCount: 0,
        };
        return;
      }

      const actualBucket = decision.actualBucket;

      const unsettledPredictions = await Prediction.find({
        matchId,
        ...cycleQuery,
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
          partialOver: decision.partialOver,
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
        partialOver: decision.partialOver,
        settledCount,
      };
    }, TRANSACTION_OPTIONS);

    return result;
  } finally {
    await session.endSession();
  }
};

/**
 * Session-scoped helper that settles all remaining unsettled predictions for a
 * finished innings inside the caller's MongoDB transaction session.
 * - Any over with >= 1 persisted delivery (including an incomplete final over)
 *   is settled using actual total runs scored (`0-5`/`6-10`/`11+`, `10/3/0` pts).
 * - Any unbowled future over (0 deliveries) is voided cleanly with
 *   `{ actualBucket: null, points: 0, isSettled: true }`.
 * - Conditional `{ _id, isSettled: false }` update prevents double awards.
 */
export const settleRemainingInningsPredictionsInSession = async (
  matchId,
  innings,
  cycle,
  session,
  models = {}
) => {
  const predictionModel = models.Prediction ?? Prediction;
  const ballModel = models.Ball ?? Ball;
  const normalizedCycle = normalizeCycle(cycle);
  const cycleQuery = buildCycleFilter(normalizedCycle);

  const unsettled = await predictionModel
    .find({
      matchId,
      ...cycleQuery,
      innings,
      isSettled: false,
    })
    .session(session);

  if (unsettled.length === 0) {
    return { settledCount: 0, voidedCount: 0, oversProcessed: 0 };
  }

  const targetOvers = Array.from(new Set(unsettled.map((p) => p.over)));

  const ballStatsRows = await ballModel
    .aggregate([
      {
        $match: {
          matchId,
          ...cycleQuery,
          innings,
          over: { $in: targetOvers },
        },
      },
      {
        $group: {
          _id: "$over",
          ballCount: { $sum: 1 },
          legalBallCount: { $sum: { $cond: ["$isLegalDelivery", 1, 0] } },
          totalRuns: { $sum: "$totalRuns" },
        },
      },
    ])
    .session(session);

  const statsByOver = new Map(ballStatsRows.map((row) => [row._id, row]));

  let settledCount = 0;
  let voidedCount = 0;

  for (const prediction of unsettled) {
    const stats = statsByOver.get(prediction.over);
    const decision = evaluateOverSettlement({
      ballCount: stats?.ballCount ?? 0,
      legalBallCount: stats?.legalBallCount ?? 0,
      totalRuns: stats?.totalRuns ?? 0,
      allowIncomplete: true,
    });

    const updateFields = decision.canSettle
      ? {
          actualBucket: decision.actualBucket,
          points: calculatePredictionPoints(
            prediction.bucket,
            decision.actualBucket
          ),
          isSettled: true,
        }
      : {
          actualBucket: null,
          points: 0,
          isSettled: true,
        };

    const updateResult = await predictionModel.updateOne(
      { _id: prediction._id, isSettled: false },
      { $set: updateFields },
      { session }
    );

    if (updateResult.modifiedCount > 0) {
      if (decision.canSettle) {
        settledCount += 1;
      } else {
        voidedCount += 1;
      }
    }
  }

  return {
    settledCount,
    voidedCount,
    oversProcessed: targetOvers.length,
  };
};

/**
 * Resolves ALL remaining unsettled predictions once an innings has definitively
 * finished (all out, max overs, or target chased) in its own ACID transaction.
 */
export const settleRemainingInningsPredictions = async (
  matchId,
  innings,
  cycle = 1
) => {
  await ensurePredictionIndexes();

  const session = await mongoose.startSession();
  let result = null;

  try {
    await session.withTransaction(async () => {
      result = null;
      result = await settleRemainingInningsPredictionsInSession(
        matchId,
        innings,
        cycle,
        session
      );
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
export const getLeaderboard = async (matchId, options = {}) => {
  const match = await Match.findOne({ matchId }).select("cycle").lean();
  if (!match) {
    throw createServiceError("MATCH_NOT_FOUND", "Match not found.", 404);
  }

  const targetCycle =
    options.cycle !== undefined
      ? normalizeCycle(options.cycle)
      : normalizeCycle(match);

  const rows = await Prediction.aggregate([
    {
      $match: {
        matchId,
        ...buildCycleFilter(targetCycle),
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
