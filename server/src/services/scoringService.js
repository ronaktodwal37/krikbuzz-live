import Ball from "../models/Ball.js";

/**
 * Pure cricket scoring service (no MongoDB reads/writes and no input mutation).
 *
 * NOTE (limitation):
 * The current Ball schema supports one primary `extraType` per delivery
 * ("none", "wide", "no-ball", "bye", "leg-bye"). It does not yet fully model
 * combined deliveries such as a no-ball plus bye/leg-bye extras.
 *
 * NOTE (async):
 * `calculateDelivery` is async because it calls `await new Ball(ballData).validate()`
 * to reuse the exact Ball model field validators and `pre("validate")` cross-field
 * rules. (Mongoose 9 deprecates `validateSync()` and skips `pre("validate")` hooks
 * during synchronous validation.)
 */

const ILLEGAL_EXTRA_TYPES = new Set(["wide", "no-ball"]);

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

const validateMatchInput = (match) => {
  if (!match || typeof match !== "object") {
    throw new Error("match must be an object");
  }

  if (typeof match.matchId !== "string" || match.matchId.trim().length === 0) {
    throw new Error("match.matchId must be a non-empty string");
  }

  if (!Number.isInteger(match.currentInnings) || match.currentInnings < 1) {
    throw new Error("match.currentInnings must be an integer >= 1");
  }

  if (!Number.isInteger(match.totalRuns) || match.totalRuns < 0) {
    throw new Error("match.totalRuns must be an integer >= 0");
  }

  if (!Number.isInteger(match.wickets) || match.wickets < 0 || match.wickets > 10) {
    throw new Error("match.wickets must be an integer between 0 and 10");
  }

  if (match.wickets >= 10) {
    throw new Error("Cannot record delivery: innings has already reached 10 wickets");
  }

  if (!Number.isInteger(match.legalBalls) || match.legalBalls < 0) {
    throw new Error("match.legalBalls must be an integer >= 0");
  }
};

export const calculateDelivery = async (match, delivery, seq) => {
  validateMatchInput(match);

  if (!delivery || typeof delivery !== "object") {
    throw new Error("delivery must be an object");
  }

  if (!Number.isInteger(seq) || seq < 1) {
    throw new Error("seq must be an integer >= 1");
  }

  const batterRuns = delivery.batterRuns === undefined ? 0 : delivery.batterRuns;
  const extras = delivery.extras === undefined ? 0 : delivery.extras;
  const extraType = delivery.extraType === undefined ? "none" : delivery.extraType;
  const isWicket = delivery.isWicket === undefined ? false : delivery.isWicket;
  const wicketType = delivery.wicketType === undefined ? null : delivery.wicketType;
  const commentary = delivery.commentary === undefined ? "" : delivery.commentary;

  if (typeof batterRuns !== "number" || !Number.isInteger(batterRuns)) {
    throw new Error("delivery.batterRuns must be an integer");
  }

  if (typeof extras !== "number" || !Number.isInteger(extras)) {
    throw new Error("delivery.extras must be an integer");
  }

  if (typeof extraType !== "string") {
    throw new Error("delivery.extraType must be a string");
  }

  if (typeof isWicket !== "boolean") {
    throw new Error("delivery.isWicket must be a boolean");
  }

  if (wicketType !== null && typeof wicketType !== "string") {
    throw new Error("delivery.wicketType must be a string or null");
  }

  if (typeof commentary !== "string") {
    throw new Error("delivery.commentary must be a string");
  }

  const isLegalDelivery = !ILLEGAL_EXTRA_TYPES.has(extraType);
  const deliveryTotalRuns = batterRuns + extras;
  const over = Math.floor(match.legalBalls / 6);
  const ballInOver = (match.legalBalls % 6) + 1;

  const ballData = {
    matchId: match.matchId.trim(),
    seq,
    innings: match.currentInnings,
    over,
    ballInOver,
    batterRuns,
    extras,
    extraType,
    totalRuns: deliveryTotalRuns,
    isWicket,
    wicketType: typeof wicketType === "string" ? wicketType.trim() : null,
    isLegalDelivery,
    commentary: commentary.trim(),
  };

  // Reuse the Ball model's schema and cross-field rules without writing to MongoDB
  const ballDoc = new Ball(ballData);
  await ballDoc.validate();

  const updatedTotalRuns = match.totalRuns + deliveryTotalRuns;
  const updatedWickets = isWicket ? match.wickets + 1 : match.wickets;

  if (updatedWickets > 10) {
    throw new Error("Cannot record delivery: wickets cannot exceed 10");
  }

  const updatedLegalBalls = isLegalDelivery
    ? match.legalBalls + 1
    : match.legalBalls;

  return {
    ballData,
    updatedMatch: {
      totalRuns: updatedTotalRuns,
      wickets: updatedWickets,
      legalBalls: updatedLegalBalls,
    },
    runRate: calculateRunRate(updatedTotalRuns, updatedLegalBalls),
    overs: formatOvers(updatedLegalBalls),
  };
};
