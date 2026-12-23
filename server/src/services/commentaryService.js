import Ball from "../models/Ball.js";
import { generateBallCommentary } from "./geminiService.js";
import { broadcastCommentary } from "./websocketService.js";

/**
 * AI commentary is disabled by default (ENABLE_AI_COMMENTARY=false).
 * When enabled, commentary is generated asynchronously ONLY for boundaries
 * (4 and 6) and wickets so live scoring and ball broadcasts are never delayed.
 */
export const isAiCommentaryEnabled = () =>
  String(process.env.ENABLE_AI_COMMENTARY || "").toLowerCase() === "true";

export const isHighImpactBall = (ball) =>
  Boolean(
    ball &&
      (ball.isWicket === true || ball.batterRuns === 4 || ball.batterRuns === 6)
  );

const runCommentaryGeneration = async (matchId, ball, match) => {
  try {
    const commentary = await generateBallCommentary({ match, ball });

    // Update ONLY the commentary field on this exact committed Ball document
    await Ball.updateOne({ _id: ball._id }, { $set: { commentary } });

    broadcastCommentary(matchId, {
      seq: ball.seq,
      commentary,
    });
  } catch (error) {
    // Keep existing fallback commentary intact and never disrupt live scoring
    console.error(
      `[Commentary] Async generation skipped for ${matchId} seq=${ball.seq}:`,
      error.message
    );
  }
};

/**
 * Fire-and-forget scheduler. Always returns immediately without awaiting Gemini.
 */
export const queueBallCommentary = (matchId, ball, match) => {
  if (!isAiCommentaryEnabled() || !isHighImpactBall(ball)) {
    return false;
  }

  void runCommentaryGeneration(matchId, ball, match);
  return true;
};
