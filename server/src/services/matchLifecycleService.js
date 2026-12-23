import mongoose from "mongoose";
import Match from "../models/Match.js";
import Ball from "../models/Ball.js";

export const MAX_LEGAL_BALLS_PER_INNINGS = 120; // T20 default (20 overs)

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

  if (match.wickets >= 10 || match.legalBalls >= MAX_LEGAL_BALLS_PER_INNINGS) {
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

const getInningsRuns = async (matchId, innings, session) => {
  const rows = await Ball.aggregate([
    { $match: { matchId, innings } },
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

      const firstInningsScore = await getInningsRuns(matchId, 1, session);
      const target = firstInningsScore + 1;

      const nextBattingTeam = match.bowlingTeam || match.teamB;
      const nextBowlingTeam = match.battingTeam || match.teamA;

      const updated = await Match.findOneAndUpdate(
        {
          matchId,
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

      const updated = await Match.findOneAndUpdate(
        {
          matchId,
          status: "live",
          currentInnings: match.currentInnings,
        },
        {
          $set: {
            status: "completed",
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
