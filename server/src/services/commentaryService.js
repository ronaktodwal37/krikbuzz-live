import Ball from "../models/Ball.js";
import { generateBallCommentary } from "./geminiService.js";
import { broadcastCommentary } from "./websocketService.js";
import { normalizeCycle, buildCycleFilter } from "../utils/cycle.js";

const MAX_COMMENTARY_ATTEMPTS = 3;
const MAX_CONCURRENT_COMMENTARY = 3;
const RECOVERY_BATCH_LIMIT = 10;

// Single-process guards to prevent duplicate calls and Gemini request bursts
const inFlightBallIds = new Set();
let activeGenerations = 0;

/**
 * AI commentary is controlled by ENABLE_AI_COMMENTARY (default: false).
 * When enabled, EVERY persisted delivery is eligible for asynchronous one-line
 * AI commentary without ever blocking persistence or WebSocket ball broadcasts.
 *
 * QUOTA NOTE: At 1 delivery every 3 seconds (~20 req/min, ~28,800 req/day for
 * one always-live demo match), every-ball generation can exceed free-tier
 * Gemini daily quotas. Failures leave fallback commentary intact, mark the ball
 * retryable up to MAX_COMMENTARY_ATTEMPTS, and never halt the simulator.
 */
export const isAiCommentaryEnabled = () =>
  String(process.env.ENABLE_AI_COMMENTARY || "").toLowerCase() === "true";

const getSafeErrorLabel = (error) => {
  if (typeof error?.code === "string" && error.code.length > 0) {
    return error.code;
  }
  if (typeof error?.status === "number") {
    return `HTTP_${error.status}`;
  }
  if (typeof error?.name === "string" && error.name.length > 0) {
    return error.name;
  }
  return "AI_ERROR";
};

const runCommentaryGeneration = async (matchId, ball, match, deps = {}) => {
  const ballModel = deps.Ball ?? Ball;
  const generate = deps.generateBallCommentary ?? generateBallCommentary;
  const broadcast = deps.broadcastCommentary ?? broadcastCommentary;

  const ballKey = ball._id ? String(ball._id) : `${matchId}:${ball.seq}`;
  if (
    inFlightBallIds.has(ballKey) ||
    activeGenerations >= MAX_CONCURRENT_COMMENTARY
  ) {
    return false;
  }

  inFlightBallIds.add(ballKey);
  activeGenerations += 1;

  try {
    // Atomically claim the ball so retries or concurrent calls never duplicate Gemini work
    const claimed = await ballModel.findOneAndUpdate(
      {
        _id: ball._id,
        commentaryStatus: { $in: ["none", "pending", "failed", null] },
        $or: [
          { commentaryAttempts: { $lt: MAX_COMMENTARY_ATTEMPTS } },
          { commentaryAttempts: { $exists: false } },
        ],
      },
      {
        $set: { commentaryStatus: "pending" },
        $inc: { commentaryAttempts: 1 },
      },
      { returnDocument: "after" }
    );

    if (!claimed) {
      return false;
    }

    const commentary = await generate({ match, ball: claimed });

    // Persist commentary and completion status on this exact committed Ball document
    await ballModel.updateOne(
      { _id: ball._id },
      { $set: { commentary, commentaryStatus: "completed" } }
    );

    broadcast(matchId, {
      seq: ball.seq,
      commentary,
    });
    return true;
  } catch (error) {
    // Mark as failed (retryable up to MAX_COMMENTARY_ATTEMPTS) without overwriting
    // existing fallback commentary, exposing raw provider errors, or disrupting live scoring
    try {
      await ballModel.updateOne(
        { _id: ball._id, commentaryStatus: "pending" },
        { $set: { commentaryStatus: "failed" } }
      );
    } catch {
      // Best-effort status update only
    }
    console.error(
      `[Commentary] Async generation skipped for ${matchId} seq=${ball.seq}: ${getSafeErrorLabel(error)}`
    );
    return false;
  } finally {
    inFlightBallIds.delete(ballKey);
    activeGenerations = Math.max(0, activeGenerations - 1);
  }
};

/**
 * Fire-and-forget scheduler. Always returns immediately without awaiting Gemini.
 * Every successfully persisted ball is eligible when ENABLE_AI_COMMENTARY=true.
 */
export const queueBallCommentary = (matchId, ball, match, deps = {}) => {
  if (!isAiCommentaryEnabled() || !ball || ball._id === undefined || ball._id === null) {
    return false;
  }

  const ballKey = String(ball._id);
  if (
    inFlightBallIds.has(ballKey) ||
    activeGenerations >= MAX_CONCURRENT_COMMENTARY
  ) {
    return false;
  }

  void runCommentaryGeneration(matchId, ball, match, deps);
  return true;
};

/**
 * Recovers a bounded batch of eligible balls (missing/none/pending/failed) for
 * the active cycle after a server restart. Never blocks the simulator or throws.
 */
export const recoverPendingCommentary = async (matchId, match, deps = {}) => {
  if (!isAiCommentaryEnabled() || !match) {
    return 0;
  }

  const ballModel = deps.Ball ?? Ball;
  const cycle = normalizeCycle(match);

  try {
    const eligibleBalls = await ballModel
      .find({
        matchId,
        ...buildCycleFilter(cycle),
        $or: [
          { commentaryStatus: { $in: ["none", "pending", "failed"] } },
          { commentaryStatus: { $exists: false } },
        ],
        $and: [
          {
            $or: [
              { commentaryAttempts: { $lt: MAX_COMMENTARY_ATTEMPTS } },
              { commentaryAttempts: { $exists: false } },
            ],
          },
        ],
      })
      .sort({ seq: -1 })
      .limit(RECOVERY_BATCH_LIMIT)
      .lean();

    let queued = 0;
    for (const ball of eligibleBalls) {
      if (activeGenerations >= MAX_CONCURRENT_COMMENTARY) {
        break;
      }
      if (queueBallCommentary(matchId, ball, match, deps)) {
        queued += 1;
      }
    }
    return queued;
  } catch (error) {
    console.error(
      `[Commentary] Pending recovery skipped for ${matchId}: ${getSafeErrorLabel(error)}`
    );
    return 0;
  }
};

export const getCommentaryRuntimeState = () => ({
  activeGenerations,
  inFlightCount: inFlightBallIds.size,
  maxConcurrent: MAX_CONCURRENT_COMMENTARY,
  maxAttempts: MAX_COMMENTARY_ATTEMPTS,
});

export const resetCommentaryState = () => {
  inFlightBallIds.clear();
  activeGenerations = 0;
};
