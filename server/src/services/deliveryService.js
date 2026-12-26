import mongoose from "mongoose";
import Match from "../models/Match.js";
import Ball from "../models/Ball.js";
import { calculateDelivery } from "./scoringService.js";
import { normalizeCycle, buildCycleFilter } from "../utils/cycle.js";

const MAX_TXN_RETRIES = 8;

const TRANSACTION_OPTIONS = {
  readConcern: { level: "snapshot" },
  writeConcern: { w: "majority" },
  readPreference: "primary",
};

let indexesInitPromise = null;

const createServiceError = (code, message, details = undefined) => {
  const error = new Error(message);
  error.code = code;
  if (details !== undefined) {
    error.details = details;
  }
  return error;
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const formatOvers = (legalBalls) => {
  const completedOvers = Math.floor(legalBalls / 6);
  const ballsInCurrentOver = legalBalls % 6;
  return `${completedOvers}.${ballsInCurrentOver}`;
};

const calculateRunRate = (totalRuns, legalBalls) => {
  if (legalBalls === 0) {
    return 0;
  }
  return Number((totalRuns / (legalBalls / 6)).toFixed(2));
};

/**
 * Ensures Ball indexes (including the partial unique idempotencyKey index)
 * exist in MongoDB before starting any delivery transaction.
 * Must run outside transactions (MongoDB disallows DDL inside transactions).
 */
export const ensureBallIndexes = async () => {
  if (!indexesInitPromise) {
    indexesInitPromise = Ball.init().catch((error) => {
      indexesInitPromise = null;
      throw error;
    });
  }
  await indexesInitPromise;
};

const normalizeDeliveryForComparison = (delivery) => {
  const wicketType =
    typeof delivery.wicketType === "string" ? delivery.wicketType.trim() : "";

  return {
    batterRuns: delivery.batterRuns === undefined ? 0 : delivery.batterRuns,
    extras: delivery.extras === undefined ? 0 : delivery.extras,
    extraType: delivery.extraType === undefined ? "none" : delivery.extraType,
    isWicket: delivery.isWicket === undefined ? false : delivery.isWicket,
    wicketType: wicketType.length > 0 ? wicketType : null,
    commentary:
      typeof delivery.commentary === "string" ? delivery.commentary.trim() : "",
  };
};

const deliveriesMatch = (existingBall, incomingDelivery) => {
  const existing = normalizeDeliveryForComparison(existingBall);
  const incoming = normalizeDeliveryForComparison(incomingDelivery);

  return (
    existing.batterRuns === incoming.batterRuns &&
    existing.extras === incoming.extras &&
    existing.extraType === incoming.extraType &&
    existing.isWicket === incoming.isWicket &&
    existing.wicketType === incoming.wicketType &&
    existing.commentary === incoming.commentary
  );
};

/**
 * Aggregates authoritative scoreboard totals from persisted Ball documents
 * for a given matchId and innings within the supplied transaction session.
 * Returns strictly 0/0/0 when ballCount is 0.
 */
const aggregateInningsState = async (matchId, cycle, innings, session) => {
  const rows = await Ball.aggregate([
    { $match: { matchId, ...buildCycleFilter(cycle), innings } },
    {
      $group: {
        _id: null,
        ballCount: { $sum: 1 },
        totalRuns: { $sum: "$totalRuns" },
        wickets: { $sum: { $cond: ["$isWicket", 1, 0] } },
        legalBalls: { $sum: { $cond: ["$isLegalDelivery", 1, 0] } },
      },
    },
  ]).session(session);

  if (rows.length === 0) {
    return {
      ballCount: 0,
      totalRuns: 0,
      wickets: 0,
      legalBalls: 0,
    };
  }

  return {
    ballCount: rows[0].ballCount,
    totalRuns: rows[0].totalRuns,
    wickets: rows[0].wickets,
    legalBalls: rows[0].legalBalls,
  };
};

/**
 * Compares Match scoreboard state against the aggregated Ball state independently
 * for each component: totalRuns, wickets, legalBalls.
 */
const compareScoreboards = (match, aggregate) => {
  const components = ["totalRuns", "wickets", "legalBalls"];
  const aheadComponents = [];
  const behindComponents = [];

  for (const key of components) {
    if (match[key] > aggregate[key]) {
      aheadComponents.push(key);
    } else if (match[key] < aggregate[key]) {
      behindComponents.push(key);
    }
  }

  return {
    aheadComponents,
    behindComponents,
    isEqual: aheadComponents.length === 0 && behindComponents.length === 0,
  };
};

const isDuplicateKeyError = (error) => error?.code === 11000;

const assertMatchIsLive = (match) => {
  if (match.status === "upcoming") {
    throw createServiceError(
      "MATCH_NOT_LIVE",
      `Cannot record delivery: match "${match.matchId}" has not started (status: upcoming).`
    );
  }

  if (match.status === "completed") {
    throw createServiceError(
      "MATCH_NOT_LIVE",
      `Cannot record delivery: match "${match.matchId}" is already completed.`
    );
  }

  if (match.status !== "live") {
    throw createServiceError(
      "MATCH_NOT_LIVE",
      `Cannot record delivery: match "${match.matchId}" is not live (status: ${match.status}).`
    );
  }
};

const buildInconsistentStateError = (matchId, innings, match, aggregate, comparison) =>
  createServiceError(
    "MATCH_STATE_INCONSISTENT",
    `Match scoreboard is ahead of Ball log for match "${matchId}" (innings ${innings}).`,
    {
      matchId,
      innings,
      matchState: {
        totalRuns: match.totalRuns,
        wickets: match.wickets,
        legalBalls: match.legalBalls,
      },
      ballAggregate: {
        ballCount: aggregate.ballCount,
        totalRuns: aggregate.totalRuns,
        wickets: aggregate.wickets,
        legalBalls: aggregate.legalBalls,
      },
      aheadComponents: comparison.aheadComponents,
      behindComponents: comparison.behindComponents,
    }
  );

/**
 * Reconciles Match scoreboard fields for `match.currentInnings` against the
 * persisted Ball log inside a snapshot-isolated ACID transaction.
 *
 * - Equal on all components: returns Match without any DB write.
 * - Ahead on ANY component: throws MATCH_STATE_INCONSISTENT without overwriting.
 * - Strictly behind: repairs Match atomically within the transaction.
 */
const reconcileMatchInSession = async (matchId, session) => {
  const match = await Match.findOne({ matchId }).session(session);
  if (!match) {
    throw createServiceError("MATCH_NOT_FOUND", `Match not found: ${matchId}`);
  }

  const cycle = normalizeCycle(match);
  const innings = match.currentInnings;
  const aggregate = await aggregateInningsState(matchId, cycle, innings, session);
  const comparison = compareScoreboards(match, aggregate);

  if (comparison.isEqual) {
    return match;
  }

  if (comparison.aheadComponents.length > 0) {
    throw buildInconsistentStateError(matchId, innings, match, aggregate, comparison);
  }

  const target = {
    totalRuns: aggregate.totalRuns,
    wickets: aggregate.wickets,
    legalBalls: aggregate.legalBalls,
  };

  const updated = await Match.findOneAndUpdate(
    {
      matchId,
      ...buildCycleFilter(cycle),
      currentInnings: innings,
      totalRuns: { $lte: target.totalRuns },
      wickets: { $lte: target.wickets },
      legalBalls: { $lte: target.legalBalls },
    },
    { $set: target },
    { returnDocument: "after", session }
  );

  if (!updated) {
    throw createServiceError(
      "MATCH_UPDATE_FAILED",
      `Failed to reconcile Match "${matchId}" inside transaction; transaction aborted.`
    );
  }

  return updated;
};

export const reconcileMatch = async (matchId) => {
  if (typeof matchId !== "string" || matchId.trim().length === 0) {
    throw createServiceError("INVALID_MATCH_ID", "matchId must be a non-empty string");
  }

  const normalizedMatchId = matchId.trim();
  const session = await mongoose.startSession();
  let result = null;

  try {
    await session.withTransaction(async () => {
      result = null;
      result = await reconcileMatchInSession(normalizedMatchId, session);
    }, TRANSACTION_OPTIONS);

    return result;
  } finally {
    await session.endSession();
  }
};

/**
 * Persists a single delivery atomically inside a MongoDB ACID transaction
 * (replica set required; readConcern: snapshot, writeConcern: majority, readPreference: primary):
 *
 * 1. Validates inputs and ensures Ball indexes exist (outside transaction).
 * 2. Checks idempotencyKey first inside the transaction (allows safe replay even after
 *    match completion) and verifies payload equality (throws IDEMPOTENCY_CONFLICT on mismatch).
 * 3. Verifies Match exists and status === "live".
 * 4. Reads & verifies current-innings scoreboard from Ball log (0/0/0 when empty).
 * 5. Calculates next sequence number and runs pure calculateDelivery.
 * 6. Inserts Ball and conditionally updates Match within the same transaction.
 *    If the Match update fails, throws to abort and roll back the Ball insert.
 * 7. Returns success only after the transaction commits.
 *
 * NOTE: Does NOT broadcast WebSocket events or perform external side effects inside
 * the transaction callback.
 */
export const recordDelivery = async (matchId, delivery, options = {}) => {
  if (typeof matchId !== "string" || matchId.trim().length === 0) {
    throw createServiceError("INVALID_MATCH_ID", "matchId must be a non-empty string");
  }

  const normalizedMatchId = matchId.trim();

  if (!delivery || typeof delivery !== "object") {
    throw createServiceError("INVALID_DELIVERY", "delivery must be an object");
  }

  const rawKey = options?.idempotencyKey;
  if (typeof rawKey !== "string" || rawKey.trim().length === 0) {
    throw createServiceError(
      "INVALID_IDEMPOTENCY_KEY",
      "options.idempotencyKey must be a non-empty string"
    );
  }
  const idempotencyKey = rawKey.trim();

  // Must run before any transaction starts
  await ensureBallIndexes();

  for (let attempt = 1; attempt <= MAX_TXN_RETRIES; attempt += 1) {
    const session = await mongoose.startSession();
    let txResult = null;

    try {
      await session.withTransaction(async () => {
        // Reset on every automatic withTransaction retry (e.g. WriteConflict)
        txResult = null;

        // 1. Check idempotency first (preserves replay after match completion)
        const existingBall = await Ball.findOne({
          matchId: normalizedMatchId,
          idempotencyKey,
        }).session(session);

        if (existingBall) {
          if (!deliveriesMatch(existingBall, delivery)) {
            throw createServiceError(
              "IDEMPOTENCY_CONFLICT",
              `Idempotency key "${idempotencyKey}" was already used with a different delivery payload.`,
              {
                matchId: normalizedMatchId,
                idempotencyKey,
                existingSeq: existingBall.seq,
              }
            );
          }

          const reconciledMatch = await reconcileMatchInSession(
            normalizedMatchId,
            session
          );

          txResult = {
            ball: existingBall,
            match: reconciledMatch,
            runRate: calculateRunRate(
              reconciledMatch.totalRuns,
              reconciledMatch.legalBalls
            ),
            overs: formatOvers(reconciledMatch.legalBalls),
            replayed: true,
            inningsChanged: existingBall.innings !== reconciledMatch.currentInnings,
          };
          return;
        }

        // 2. Verify match exists and is live
        const match = await Match.findOne({ matchId: normalizedMatchId }).session(
          session
        );
        if (!match) {
          throw createServiceError(
            "MATCH_NOT_FOUND",
            `Match not found: ${normalizedMatchId}`
          );
        }

        assertMatchIsLive(match);

        // 3. Read and verify current-innings scoreboard from Ball log (scoped to cycle)
        const cycle = normalizeCycle(match);
        const innings = match.currentInnings;
        const aggregate = await aggregateInningsState(
          normalizedMatchId,
          cycle,
          innings,
          session
        );
        const comparison = compareScoreboards(match, aggregate);

        if (comparison.aheadComponents.length > 0) {
          throw buildInconsistentStateError(
            normalizedMatchId,
            innings,
            match,
            aggregate,
            comparison
          );
        }

        // 4. Calculate next sequence number globally across the match (never reset on new cycle)
        const lastBall = await Ball.findOne({ matchId: normalizedMatchId })
          .sort({ seq: -1 })
          .select("seq")
          .session(session)
          .lean();
        const nextSeq = lastBall ? lastBall.seq + 1 : 1;

        // 5. Calculate delivery using pure scoringService (0/0/0 when empty)
        const authoritativeState = {
          matchId: normalizedMatchId,
          currentInnings: innings,
          totalRuns: aggregate.totalRuns,
          wickets: aggregate.wickets,
          legalBalls: aggregate.legalBalls,
        };

        const calculated = await calculateDelivery(
          authoritativeState,
          delivery,
          nextSeq
        );

        // 6. Insert Ball document inside the transaction (array form required for options)
        const [persistedBall] = await Ball.create(
          [
            {
              ...calculated.ballData,
              cycle,
              idempotencyKey,
            },
          ],
          { session }
        );

        // 7. Conditionally update Match scoreboard; throw to abort & roll back Ball if it fails
        const updatedMatch = await Match.findOneAndUpdate(
          {
            matchId: normalizedMatchId,
            ...buildCycleFilter(cycle),
            status: "live",
            currentInnings: innings,
            totalRuns: { $lte: calculated.updatedMatch.totalRuns },
            wickets: { $lte: calculated.updatedMatch.wickets },
            legalBalls: { $lte: calculated.updatedMatch.legalBalls },
          },
          {
            $set: {
              totalRuns: calculated.updatedMatch.totalRuns,
              wickets: calculated.updatedMatch.wickets,
              legalBalls: calculated.updatedMatch.legalBalls,
            },
          },
          { returnDocument: "after", session }
        );

        if (!updatedMatch) {
          throw createServiceError(
            "MATCH_UPDATE_FAILED",
            `Ball seq ${persistedBall.seq} aborted because Match "${normalizedMatchId}" could not be updated conditionally.`,
            {
              matchId: normalizedMatchId,
              innings,
              seq: persistedBall.seq,
              idempotencyKey,
            }
          );
        }

        txResult = {
          ball: persistedBall,
          match: updatedMatch,
          runRate: calculateRunRate(
            updatedMatch.totalRuns,
            updatedMatch.legalBalls
          ),
          overs: formatOvers(updatedMatch.legalBalls),
          replayed: false,
          inningsChanged: false,
        };
      }, TRANSACTION_OPTIONS);

      // Returned strictly after transaction commit
      return txResult;
    } catch (error) {
      // MongoDB does not tag DuplicateKey (11000) as TransientTransactionError,
      // so concurrent seq or idempotencyKey races abort and retry here.
      // Deterministic business/validation errors are NOT retried.
      if (isDuplicateKeyError(error) && attempt < MAX_TXN_RETRIES) {
        await sleep(Math.floor(Math.random() * 20) + 5);
        continue;
      }

      if (isDuplicateKeyError(error)) {
        throw createServiceError(
          "CONCURRENCY_CONFLICT",
          `Failed to persist delivery for match "${normalizedMatchId}" after ${MAX_TXN_RETRIES} retries due to duplicate key conflicts.`
        );
      }

      throw error;
    } finally {
      await session.endSession();
    }
  }

  throw createServiceError(
    "CONCURRENCY_CONFLICT",
    `Failed to record delivery for match "${normalizedMatchId}" after ${MAX_TXN_RETRIES} attempts.`
  );
};
