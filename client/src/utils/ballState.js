import { formatOvers, formatRunRate } from "./cricket.js";

/**
 * Normalizes a match or ball cycle number.
 * Legacy documents missing `cycle` default to cycle 1.
 */
export const normalizeMatchCycle = (docOrValue) => {
  const value =
    typeof docOrValue === "object" && docOrValue !== null
      ? docOrValue.cycle
      : docOrValue;

  return Number.isInteger(value) && value >= 1 ? value : 1;
};

/**
 * Returns true if a ball belongs strictly to `activeCycle`.
 * - Cycle 1 accepts legacy balls without `cycle` metadata (undefined/null).
 * - Cycle 2+ rejects balls without `cycle` metadata.
 * - Rejects previous-cycle, future-cycle, or invalid `cycle` values.
 */
export const isBallInCycle = (ball, activeCycle) => {
  if (!ball || typeof ball !== "object") {
    return false;
  }

  const normalizedActive = normalizeMatchCycle(activeCycle);
  const ballCycle = ball.cycle;

  if (ballCycle === undefined || ballCycle === null) {
    return normalizedActive === 1;
  }

  if (!Number.isInteger(ballCycle) || ballCycle < 1) {
    return false;
  }

  return ballCycle === normalizedActive;
};

/**
 * Filters a ball array to deliveries belonging strictly to `activeCycle`.
 */
export const filterBallsForCycle = (balls, activeCycle) => {
  if (!Array.isArray(balls) || balls.length === 0) {
    return [];
  }
  return balls.filter((ball) => isBallInCycle(ball, activeCycle));
};

/**
 * Builds a cycle-scoped prediction identity key for session-local deduplication.
 * Legacy matches without `cycle` normalize to cycle 1.
 */
export const makePredictionKey = (userId, matchId, cycle, innings, over) =>
  `${userId}:${matchId}:${normalizeMatchCycle(cycle)}:${innings}:${over}`;

/**
 * Returns the highest ball sequence number present in a list of balls (0 if empty).
 */
export const getLastSeq = (balls) => {
  if (!Array.isArray(balls) || balls.length === 0) {
    return 0;
  }

  let maxSeq = 0;
  for (const ball of balls) {
    if (typeof ball?.seq === "number" && ball.seq > maxSeq) {
      maxSeq = ball.seq;
    }
  }
  return maxSeq;
};

/**
 * Inserts or updates a single ball keyed by `seq`, preserving ascending chronological order.
 * Prevents duplicates when REST history overlaps with WebSocket replay.
 */
export const mergeBall = (existingBalls, incomingBall) => {
  if (!incomingBall || typeof incomingBall.seq !== "number") {
    return existingBalls;
  }

  const index = existingBalls.findIndex((b) => b.seq === incomingBall.seq);
  if (index !== -1) {
    const existing = existingBalls[index];
    // Preserve newer non-empty commentary if the incoming duplicate has none
    const commentary =
      incomingBall.commentary && incomingBall.commentary.length > 0
        ? incomingBall.commentary
        : existing.commentary;

    if (
      existing.commentary === commentary &&
      existing.updatedAt === incomingBall.updatedAt &&
      existing.totalRuns === incomingBall.totalRuns &&
      existing.isWicket === incomingBall.isWicket
    ) {
      return existingBalls;
    }

    const updated = existingBalls.slice();
    updated[index] = { ...existing, ...incomingBall, commentary };
    return updated;
  }

  // Fast path: append when strictly newer than the last element
  if (
    existingBalls.length === 0 ||
    incomingBall.seq > existingBalls[existingBalls.length - 1].seq
  ) {
    return [...existingBalls, incomingBall];
  }

  return [...existingBalls, incomingBall].sort((a, b) => a.seq - b.seq);
};

/**
 * Merges a batch of balls with sequence-based deduplication and ascending sorting.
 */
export const mergeBalls = (existingBalls, incomingBalls) => {
  if (!Array.isArray(incomingBalls) || incomingBalls.length === 0) {
    return existingBalls;
  }

  const bySeq = new Map();
  for (const ball of existingBalls) {
    if (ball && typeof ball.seq === "number") {
      bySeq.set(ball.seq, ball);
    }
  }

  for (const incoming of incomingBalls) {
    if (!incoming || typeof incoming.seq !== "number") continue;
    const prev = bySeq.get(incoming.seq);
    if (prev) {
      const commentary =
        incoming.commentary && incoming.commentary.length > 0
          ? incoming.commentary
          : prev.commentary;
      bySeq.set(incoming.seq, { ...prev, ...incoming, commentary });
    } else {
      bySeq.set(incoming.seq, incoming);
    }
  }

  return Array.from(bySeq.values()).sort((a, b) => a.seq - b.seq);
};

/**
 * Updates commentary text in-place on the ball with the matching sequence number.
 */
export const applyCommentaryUpdate = (balls, seq, commentary) => {
  if (typeof seq !== "number" || typeof commentary !== "string") {
    return balls;
  }

  const index = balls.findIndex((b) => b.seq === seq);
  if (index === -1) {
    return balls;
  }

  if (balls[index].commentary === commentary) {
    return balls;
  }

  const next = balls.slice();
  next[index] = { ...next[index], commentary };
  return next;
};

/**
 * Computes per-innings summary statistics strictly from persisted balls and match metadata.
 */
export const computeInningsSummaries = (balls, match) => {
  if (!match) {
    return [];
  }

  const inningsNumbers = new Set([1]);
  if (match.currentInnings >= 2) {
    inningsNumbers.add(2);
  }
  for (const ball of balls) {
    if (Number.isInteger(ball?.innings) && ball.innings >= 1) {
      inningsNumbers.add(ball.innings);
    }
  }

  const sortedInnings = Array.from(inningsNumbers).sort((a, b) => a - b);

  return sortedInnings.map((innings) => {
    const inningsBalls = balls.filter((b) => b.innings === innings);
    let runs = 0;
    let wickets = 0;
    let legalBalls = 0;
    let fours = 0;
    let sixes = 0;
    let extras = 0;

    for (const b of inningsBalls) {
      runs += b.totalRuns ?? 0;
      if (b.isWicket) wickets += 1;
      if (b.isLegalDelivery) legalBalls += 1;
      if (b.batterRuns === 4) fours += 1;
      if (b.batterRuns === 6) sixes += 1;
      extras += b.extras ?? 0;
    }

    // Determine batting team cleanly from match metadata
    let teamName = match.teamA;
    if (match.currentInnings === innings) {
      teamName = match.battingTeam || (innings === 1 ? match.teamA : match.teamB);
    } else if (match.currentInnings > innings) {
      teamName = match.bowlingTeam || (innings === 1 ? match.teamA : match.teamB);
    }

    const hasBallData = inningsBalls.length > 0;
    const isCurrentInnings = match.currentInnings === innings;

    // Fall back to authoritative match totals if balls haven't finished loading yet.
    // Avoid fabricating "/0 (0.0 ov)" for a completed prior innings whose balls are still loading.
    const displayRuns = hasBallData
      ? runs
      : innings === 1 && Number.isInteger(match.firstInningsScore)
        ? match.firstInningsScore
        : isCurrentInnings
          ? match.totalRuns
          : 0;
    const displayWickets = hasBallData
      ? wickets
      : isCurrentInnings
        ? match.wickets
        : null;
    const displayLegalBalls = hasBallData
      ? legalBalls
      : isCurrentInnings
        ? match.legalBalls
        : null;

    return {
      innings,
      teamName,
      runs: displayRuns,
      wickets: displayWickets,
      legalBalls: displayLegalBalls,
      overs: displayLegalBalls === null ? null : formatOvers(displayLegalBalls),
      runRate:
        displayLegalBalls === null
          ? null
          : formatRunRate(displayRuns, displayLegalBalls),
      fours,
      sixes,
      extras,
      totalDeliveries: inningsBalls.length,
      hasBallData,
    };
  });
};

/**
 * Derives authoritative live scoreboard totals for `match.currentInnings`
 * strictly from deduplicated persisted balls (ignoring previous innings balls).
 * Falls back to `match` totals when no balls exist yet for the current innings.
 */
export const deriveLiveScoreboardTotals = (match, balls) => {
  if (!match) {
    return { totalRuns: 0, wickets: 0, legalBalls: 0, hasBallData: false };
  }

  const currentInnings = match.currentInnings ?? 1;
  const inningsBalls = Array.isArray(balls)
    ? balls.filter((b) => b && b.innings === currentInnings)
    : [];

  if (inningsBalls.length === 0) {
    return {
      totalRuns: match.totalRuns ?? 0,
      wickets: match.wickets ?? 0,
      legalBalls: match.legalBalls ?? 0,
      hasBallData: false,
    };
  }

  let totalRuns = 0;
  let wickets = 0;
  let legalBalls = 0;

  for (const ball of inningsBalls) {
    totalRuns += ball.totalRuns ?? 0;
    if (ball.isWicket) wickets += 1;
    if (ball.isLegalDelivery) legalBalls += 1;
  }

  return { totalRuns, wickets, legalBalls, hasBallData: true };
};
