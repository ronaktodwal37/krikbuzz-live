import mongoose from "mongoose";
import Match from "../models/Match.js";
import Ball from "../models/Ball.js";
import MatchCycleArchive from "../models/MatchCycleArchive.js";
import { normalizeCycle, buildCycleFilter } from "../utils/cycle.js";
import { broadcastMatchUpdate } from "./websocketService.js";
import {
  settleRemainingInningsPredictionsInSession,
  ensurePredictionIndexes,
} from "./predictionService.js";

export const DEFAULT_TOTAL_OVERS = 20;
export const MAX_LEGAL_BALLS_PER_INNINGS = DEFAULT_TOTAL_OVERS * 6; // T20 default (120)

export const getMaxLegalBallsForMatch = (match) => {
  const totalOvers =
    Number.isInteger(match?.totalOvers) && match.totalOvers >= 1
      ? match.totalOvers
      : DEFAULT_TOTAL_OVERS;
  return totalOvers * 6;
};

const TRANSACTION_OPTIONS = {
  readConcern: { level: "snapshot" },
  writeConcern: { w: "majority" },
  readPreference: "primary",
};

const createServiceError = (code, message, statusCode) => {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
};

export const isInningsComplete = (match) => {
  if (!match) {
    return false;
  }

  const maxLegalBalls = getMaxLegalBallsForMatch(match);
  if (match.wickets >= 10 || match.legalBalls >= maxLegalBalls) {
    return true;
  }

  if (
    match.currentInnings >= 2 &&
    Number.isInteger(match.target) &&
    match.totalRuns >= match.target
  ) {
    return true;
  }

  return false;
};

const getInningsRuns = async (matchId, cycle, innings, session) => {
  const rows = await Ball.aggregate([
    { $match: { matchId, ...buildCycleFilter(cycle), innings } },
    {
      $group: {
        _id: null,
        totalRuns: { $sum: "$totalRuns" },
      },
    },
  ]).session(session);

  return rows.length > 0 ? rows[0].totalRuns : 0;
};

/**
 * Atomically and idempotently transitions a live match from innings 1 to innings 2.
 * Preserves ALL innings-1 Ball documents and keeps match-level Ball.seq continuous.
 */
export const transitionToNextInnings = async (matchId) => {
  const session = await mongoose.startSession();
  let result = null;

  try {
    await session.withTransaction(async () => {
      result = null;

      const match = await Match.findOne({ matchId }).session(session);
      if (!match) {
        throw createServiceError("MATCH_NOT_FOUND", `Match not found: ${matchId}`, 404);
      }

      // Idempotent under concurrent calls or retries
      if (match.currentInnings >= 2) {
        result = {
          transitioned: false,
          alreadyTransitioned: true,
          match,
        };
        return;
      }

      if (match.status !== "live") {
        throw createServiceError(
          "MATCH_NOT_LIVE",
          `Cannot transition innings: match "${matchId}" is ${match.status}.`,
          409
        );
      }

      if (!isInningsComplete(match)) {
        throw createServiceError(
          "INNINGS_NOT_COMPLETE",
          `Cannot transition innings: innings ${match.currentInnings} is not complete.`,
          409
        );
      }

      const cycle = normalizeCycle(match);
      const firstInningsScore = await getInningsRuns(matchId, cycle, 1, session);
      const target = firstInningsScore + 1;

      const nextBattingTeam =
        match.secondBattingTeam || match.bowlingTeam || match.teamB;
      const nextBowlingTeam =
        match.firstBattingTeam || match.battingTeam || match.teamA;

      const updated = await Match.findOneAndUpdate(
        {
          matchId,
          ...buildCycleFilter(cycle),
          status: "live",
          currentInnings: 1,
        },
        {
          $set: {
            currentInnings: 2,
            battingTeam: nextBattingTeam,
            bowlingTeam: nextBowlingTeam,
            firstInningsScore,
            target,
            totalRuns: 0,
            wickets: 0,
            legalBalls: 0,
          },
        },
        { returnDocument: "after", session }
      );

      if (!updated) {
        const latest = await Match.findOne({ matchId }).session(session);
        if (latest && latest.currentInnings >= 2) {
          result = {
            transitioned: false,
            alreadyTransitioned: true,
            match: latest,
          };
          return;
        }
        throw createServiceError(
          "TRANSITION_CONFLICT",
          `Unable to transition match "${matchId}" to innings 2.`,
          409
        );
      }

      result = {
        transitioned: true,
        alreadyTransitioned: false,
        match: updated,
      };
    }, TRANSACTION_OPTIONS);

    return result;
  } finally {
    await session.endSession();
  }
};

/**
 * Atomically and idempotently marks a finished innings-2 match as completed.
 * Completed matches are never reset or restarted.
 */
export const completeMatch = async (matchId) => {
  const session = await mongoose.startSession();
  let result = null;

  try {
    await session.withTransaction(async () => {
      result = null;

      const match = await Match.findOne({ matchId }).session(session);
      if (!match) {
        throw createServiceError("MATCH_NOT_FOUND", `Match not found: ${matchId}`, 404);
      }

      // Idempotent under concurrent calls or retries
      if (match.status === "completed") {
        result = {
          completed: false,
          alreadyCompleted: true,
          match,
        };
        return;
      }

      if (match.status !== "live") {
        throw createServiceError(
          "MATCH_NOT_LIVE",
          `Cannot complete match "${matchId}" from status "${match.status}".`,
          409
        );
      }

      if (match.currentInnings < 2 || !isInningsComplete(match)) {
        throw createServiceError(
          "MATCH_NOT_COMPLETE",
          `Cannot complete match "${matchId}": innings 2 is not complete.`,
          409
        );
      }

      const cycle = normalizeCycle(match);
      const updated = await Match.findOneAndUpdate(
        {
          matchId,
          ...buildCycleFilter(cycle),
          status: "live",
          currentInnings: match.currentInnings,
        },
        {
          $set: {
            status: "completed",
            completedAt: new Date(),
            pausedAt: null,
          },
        },
        { returnDocument: "after", session }
      );

      if (!updated) {
        const latest = await Match.findOne({ matchId }).session(session);
        if (latest && latest.status === "completed") {
          result = {
            completed: false,
            alreadyCompleted: true,
            match: latest,
          };
          return;
        }
        throw createServiceError(
          "COMPLETE_CONFLICT",
          `Unable to complete match "${matchId}".`,
          409
        );
      }

      result = {
        completed: true,
        alreadyCompleted: false,
        match: updated,
      };
    }, TRANSACTION_OPTIONS);

    return result;
  } finally {
    await session.endSession();
  }
};

/**
 * Atomically archives a completed match cycle into MatchCycleArchive and starts
 * the next live cycle under the same public `matchId` (e.g. "demo").
 *
 * - Never deletes or modifies historical Ball or Prediction documents.
 * - Ball.seq stays globally unique and monotonically increasing across cycles.
 * - Idempotent when `expectedCycle` is supplied.
 */
export const startNextCycle = async (matchId, options = {}) => {
  const session = await mongoose.startSession();
  let result = null;

  try {
    await session.withTransaction(async () => {
      result = null;

      const match = await Match.findOne({ matchId }).session(session);
      if (!match) {
        throw createServiceError("MATCH_NOT_FOUND", `Match not found: ${matchId}`, 404);
      }

      const currentCycle = normalizeCycle(match);

      if (
        options.expectedCycle !== undefined &&
        currentCycle > options.expectedCycle
      ) {
        result = {
          cycled: false,
          alreadyCycled: true,
          archivedCycle: options.expectedCycle,
          match,
        };
        return;
      }

      if (match.status !== "completed") {
        throw createServiceError(
          "MATCH_NOT_COMPLETED",
          `Cannot start next cycle: match "${matchId}" has status "${match.status}".`,
          409
        );
      }

      const nextCycle = currentCycle + 1;
      const completedAt = new Date();

      await MatchCycleArchive.findOneAndUpdate(
        { matchId, cycle: currentCycle },
        {
          $setOnInsert: {
            matchId,
            cycle: currentCycle,
            teamA: match.teamA,
            teamB: match.teamB,
            firstInningsScore: match.firstInningsScore ?? null,
            target: match.target ?? null,
            secondInningsRuns: match.totalRuns,
            secondInningsWickets: match.wickets,
            secondInningsLegalBalls: match.legalBalls,
            battingTeam: match.battingTeam,
            bowlingTeam: match.bowlingTeam,
            startedAt: match.createdAt ?? null,
            completedAt,
          },
        },
        { upsert: true, session }
      );

      const firstTeam = match.firstBattingTeam || match.teamA;
      const secondTeam = match.secondBattingTeam || match.teamB;
      const updated = await Match.findOneAndUpdate(
        {
          matchId,
          ...buildCycleFilter(currentCycle),
          status: "completed",
        },
        {
          $set: {
            cycle: nextCycle,
            status: "live",
            currentInnings: 1,
            battingTeam: firstTeam,
            bowlingTeam: secondTeam,
            totalRuns: 0,
            wickets: 0,
            legalBalls: 0,
            firstInningsScore: null,
            target: null,
            result: null,
            startedAt: completedAt,
            pausedAt: null,
            completedAt: null,
          },
        },
        { returnDocument: "after", session }
      );

      if (!updated) {
        const latest = await Match.findOne({ matchId }).session(session);
        if (latest && normalizeCycle(latest) >= nextCycle) {
          result = {
            cycled: false,
            alreadyCycled: true,
            archivedCycle: currentCycle,
            match: latest,
          };
          return;
        }
        throw createServiceError(
          "CYCLE_CONFLICT",
          `Unable to start next cycle for match "${matchId}".`,
          409
        );
      }

      result = {
        cycled: true,
        alreadyCycled: false,
        archivedCycle: currentCycle,
        match: updated,
      };
    }, TRANSACTION_OPTIONS);

    return result;
  } finally {
    await session.endSession();
  }
};

const emitMatchUpdateSafely = (broadcastFn, matchId, match) => {
  try {
    broadcastFn(matchId, match);
  } catch (error) {
    console.error(
      `[Lifecycle] Failed to broadcast match_update for "${matchId}":`,
      error.message
    );
  }
};

const transitionMatchStatus = async ({
  matchId,
  fromStatus,
  toStatus,
  setFields,
  actionVerb,
  deps = {},
}) => {
  if (typeof matchId !== "string" || matchId.trim().length === 0) {
    throw createServiceError("INVALID_MATCH_ID", "matchId is required.", 400);
  }

  const normalizedMatchId = matchId.trim();
  const matchModel = deps.Match ?? Match;
  const broadcastFn = deps.broadcastMatchUpdate ?? broadcastMatchUpdate;

  // Atomic conditional status transition prevents concurrent duplicate transitions
  // and never resets score, cycle, sequence, balls, or predictions.
  const updated = await matchModel.findOneAndUpdate(
    {
      matchId: normalizedMatchId,
      status: fromStatus,
    },
    {
      $set: {
        status: toStatus,
        ...setFields,
      },
    },
    { returnDocument: "after" }
  );

  if (!updated) {
    const existing = await matchModel
      .findOne({ matchId: normalizedMatchId })
      .select("matchId status")
      .lean();

    if (!existing) {
      throw createServiceError(
        "MATCH_NOT_FOUND",
        `Match not found: ${normalizedMatchId}`,
        404
      );
    }

    throw createServiceError(
      "INVALID_STATUS_TRANSITION",
      `Cannot ${actionVerb} match "${normalizedMatchId}" from status "${existing.status}". Required status: "${fromStatus}".`,
      409
    );
  }

  emitMatchUpdateSafely(broadcastFn, normalizedMatchId, updated);
  return {
    match: updated,
    previousStatus: fromStatus,
    status: toStatus,
  };
};

/**
 * Atomically transitions a match from "upcoming" -> "live".
 * Preserves existing score, cycle, balls, and predictions.
 */
export const startMatch = async (matchId, deps = {}) => {
  const now = (deps.nowFn ?? (() => new Date()))();
  return transitionMatchStatus({
    matchId,
    fromStatus: "upcoming",
    toStatus: "live",
    setFields: {
      startedAt: now,
      pausedAt: null,
    },
    actionVerb: "start",
    deps,
  });
};

/**
 * Atomically transitions a match from "live" -> "paused".
 * Preserves existing score, cycle, balls, and predictions.
 */
export const pauseMatch = async (matchId, deps = {}) => {
  const now = (deps.nowFn ?? (() => new Date()))();
  return transitionMatchStatus({
    matchId,
    fromStatus: "live",
    toStatus: "paused",
    setFields: {
      pausedAt: now,
    },
    actionVerb: "pause",
    deps,
  });
};

/**
 * Atomically transitions a match from "paused" -> "live".
 * Preserves existing startedAt, score, cycle, balls, and predictions.
 */
export const resumeMatch = async (matchId, deps = {}) =>
  transitionMatchStatus({
    matchId,
    fromStatus: "paused",
    toStatus: "live",
    setFields: {
      pausedAt: null,
    },
    actionVerb: "resume",
    deps,
  });

const deriveAdminCompletionResult = (match, reason = null) => {
  if (typeof match?.result === "string" && match.result.trim().length > 0) {
    return match.result.trim();
  }

  if (
    match?.currentInnings >= 2 &&
    Number.isInteger(match?.target) &&
    match.target > 0
  ) {
    const firstInningsTotal = match.target - 1;
    const battingTeam = match.battingTeam || match.teamB || "Batting team";
    const bowlingTeam = match.bowlingTeam || match.teamA || "Bowling team";

    if (match.totalRuns >= match.target) {
      const wicketsRemaining = Math.max(0, 10 - (match.wickets ?? 0));
      return `${battingTeam} won by ${wicketsRemaining} wicket${wicketsRemaining === 1 ? "" : "s"}`;
    }

    if (match.totalRuns === firstInningsTotal) {
      return "Match tied";
    }

    const runsMargin = firstInningsTotal - (match.totalRuns ?? 0);
    return `${bowlingTeam} won by ${runsMargin} run${runsMargin === 1 ? "" : "s"}`;
  }

  if (typeof reason === "string" && reason.trim().length > 0) {
    return reason.trim().slice(0, 200);
  }

  return "Match completed by admin";
};

/**
 * Atomically completes a "live" or "paused" match AND settles all remaining
 * predictions inside ONE single MongoDB ACID transaction (shared session):
 * - Rejects "upcoming" and already-"completed" matches (409).
 * - If prediction settlement fails, the entire transaction rolls back so the
 *   match is never left completed with unsettled predictions.
 * - Preserves all existing deliveries, final committed scoreboard, cycle,
 *   and already-settled predictions (idempotent `{ isSettled: false }` guard).
 * - Broadcasts `match_update` strictly AFTER the transaction commits.
 */
export const adminCompleteMatch = async (matchId, options = {}, deps = {}) => {
  if (typeof matchId !== "string" || matchId.trim().length === 0) {
    throw createServiceError("INVALID_MATCH_ID", "matchId is required.", 400);
  }

  const normalizedMatchId = matchId.trim();
  const matchModel = deps.Match ?? Match;
  const startSessionFn =
    deps.startSession ?? (() => mongoose.startSession());
  const ensureIndexesFn =
    deps.ensurePredictionIndexes ?? ensurePredictionIndexes;
  const settleInSession =
    deps.settleRemainingInningsPredictionsInSession ??
    settleRemainingInningsPredictionsInSession;
  const broadcastFn = deps.broadcastMatchUpdate ?? broadcastMatchUpdate;
  const now = (deps.nowFn ?? (() => new Date()))();

  // Ensure prediction indexes exist outside transaction (MongoDB forbids DDL inside txns)
  await ensureIndexesFn();

  const session = await startSessionFn();
  let committedResult = null;

  try {
    await session.withTransaction(async () => {
      committedResult = null;

      const existing = await matchModel
        .findOne({ matchId: normalizedMatchId })
        .session(session);

      if (!existing) {
        throw createServiceError(
          "MATCH_NOT_FOUND",
          `Match not found: ${normalizedMatchId}`,
          404
        );
      }

      if (existing.status !== "live" && existing.status !== "paused") {
        throw createServiceError(
          "INVALID_STATUS_TRANSITION",
          `Cannot complete match "${normalizedMatchId}" from status "${existing.status}". Only "live" or "paused" matches can be completed.`,
          409
        );
      }

      const resultText = deriveAdminCompletionResult(existing, options.reason);

      const updated = await matchModel.findOneAndUpdate(
        {
          matchId: normalizedMatchId,
          status: { $in: ["live", "paused"] },
        },
        {
          $set: {
            status: "completed",
            result: resultText,
            completedAt: now,
            pausedAt: null,
          },
        },
        { returnDocument: "after", session }
      );

      if (!updated) {
        throw createServiceError(
          "INVALID_STATUS_TRANSITION",
          `Match "${normalizedMatchId}" could not be completed due to a concurrent status change.`,
          409
        );
      }

      const cycle = normalizeCycle(updated);
      const settlement = await settleInSession(
        normalizedMatchId,
        updated.currentInnings,
        cycle,
        session
      );

      committedResult = {
        match: updated,
        previousStatus: existing.status,
        status: "completed",
        settledPredictions: settlement,
      };
    }, TRANSACTION_OPTIONS);
  } finally {
    await session.endSession();
  }

  // Publish strictly AFTER transaction commit
  emitMatchUpdateSafely(broadcastFn, normalizedMatchId, committedResult.match);
  return committedResult;
};
