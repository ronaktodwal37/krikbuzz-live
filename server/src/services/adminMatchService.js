import crypto from "node:crypto";
import Match from "../models/Match.js";
import Ball from "../models/Ball.js";
import MatchCycleArchive from "../models/MatchCycleArchive.js";
import { resolveBattingOrder } from "../utils/matchToss.js";
import { normalizeCycle, buildCycleFilter } from "../utils/cycle.js";
import {
  startMatch,
  pauseMatch,
  resumeMatch,
  adminCompleteMatch,
  startNextCycle,
} from "./matchLifecycleService.js";
import { broadcastMatchUpdate } from "./websocketService.js";
import {
  startMatchSimulator,
  stopSimulator,
  waitForSimulatorIdle,
  getSimulatorStatus,
  getActiveSimulatorCount,
  getMaxActiveSimulators,
  stepMatchDelivery,
} from "./matchSimulator.js";

const createAdminError = (code, message, statusCode) => {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
};

const generateMatchId = () => `m-${crypto.randomBytes(6).toString("hex")}`;

const formatAdminMatch = (doc, simulatorStatus = null) => {
  const match = typeof doc?.toObject === "function" ? doc.toObject() : doc;
  if (!match) {
    return null;
  }

  return {
    id: match._id ? match._id.toString() : undefined,
    matchId: match.matchId,
    teamA: match.teamA,
    teamB: match.teamB,
    teamAShort: match.teamAShort ?? "",
    teamBShort: match.teamBShort ?? "",
    totalOvers: match.totalOvers ?? 20,
    tossWinner: match.tossWinner ?? null,
    tossDecision: match.tossDecision ?? null,
    firstBattingTeam: match.firstBattingTeam ?? match.teamA,
    secondBattingTeam: match.secondBattingTeam ?? match.teamB,
    status: match.status,
    currentInnings: match.currentInnings,
    cycle: normalizeCycle(match),
    battingTeam: match.battingTeam,
    bowlingTeam: match.bowlingTeam,
    totalRuns: match.totalRuns,
    wickets: match.wickets,
    legalBalls: match.legalBalls,
    firstInningsScore: match.firstInningsScore ?? null,
    target: match.target ?? null,
    result: match.result ?? null,
    createdBy: match.createdBy ? match.createdBy.toString() : null,
    startedAt: match.startedAt ?? null,
    pausedAt: match.pausedAt ?? null,
    completedAt: match.completedAt ?? null,
    createdAt: match.createdAt ?? null,
    updatedAt: match.updatedAt ?? null,
    simulator: simulatorStatus ?? undefined,
  };
};

const logAdminAction = (action, adminId, matchId, outcome) => {
  console.info(
    `[Admin] action=${action} admin=${adminId ?? "unknown"} match=${matchId ?? "-"} outcome=${outcome}`
  );
};

const resolveDeps = (overrides) => ({
  Match: overrides?.Match ?? Match,
  Ball: overrides?.Ball ?? Ball,
  MatchCycleArchive: overrides?.MatchCycleArchive ?? MatchCycleArchive,
  startMatch: overrides?.startMatch ?? startMatch,
  pauseMatch: overrides?.pauseMatch ?? pauseMatch,
  resumeMatch: overrides?.resumeMatch ?? resumeMatch,
  adminCompleteMatch: overrides?.adminCompleteMatch ?? adminCompleteMatch,
  startNextCycle: overrides?.startNextCycle ?? startNextCycle,
  broadcastMatchUpdate: overrides?.broadcastMatchUpdate ?? broadcastMatchUpdate,
  startMatchSimulator: overrides?.startMatchSimulator ?? startMatchSimulator,
  stopSimulator: overrides?.stopSimulator ?? stopSimulator,
  waitForSimulatorIdle: overrides?.waitForSimulatorIdle ?? waitForSimulatorIdle,
  getSimulatorStatus: overrides?.getSimulatorStatus ?? getSimulatorStatus,
  getActiveSimulatorCount:
    overrides?.getActiveSimulatorCount ?? getActiveSimulatorCount,
  getMaxActiveSimulators:
    overrides?.getMaxActiveSimulators ?? getMaxActiveSimulators,
  stepMatchDelivery: overrides?.stepMatchDelivery ?? stepMatchDelivery,
  generateMatchId: overrides?.generateMatchId ?? generateMatchId,
});

/**
 * Creates a new upcoming match with a server-generated ID (never "demo").
 * Never starts the simulator during creation.
 */
export const createAdminMatch = async (input, adminUserId, depsOverride) => {
  const deps = resolveDeps(depsOverride);

  let resolved;
  try {
    resolved = resolveBattingOrder({
      teamA: input.teamA,
      teamB: input.teamB,
      tossWinner: input.tossWinner,
      tossDecision: input.tossDecision,
    });
  } catch (error) {
    throw createAdminError("INVALID_TOSS", error.message, 400);
  }

  let matchId = deps.generateMatchId();
  if (matchId === "demo") {
    matchId = generateMatchId();
  }

  const totalOvers = input.totalOvers ?? 20;

  const doc = await deps.Match.create({
    matchId,
    teamA: input.teamA.trim(),
    teamB: input.teamB.trim(),
    teamAShort: (input.teamAShort ?? "").trim(),
    teamBShort: (input.teamBShort ?? "").trim(),
    totalOvers,
    tossWinner: resolved.tossWinner,
    tossDecision: resolved.tossDecision,
    firstBattingTeam: resolved.firstBattingTeam,
    secondBattingTeam: resolved.secondBattingTeam,
    status: "upcoming",
    currentInnings: 1,
    cycle: 1,
    battingTeam: resolved.firstBattingTeam,
    bowlingTeam: resolved.secondBattingTeam,
    totalRuns: 0,
    wickets: 0,
    legalBalls: 0,
    firstInningsScore: null,
    target: null,
    result: null,
    createdBy: adminUserId ?? null,
    startedAt: null,
    pausedAt: null,
    completedAt: null,
  });

  logAdminAction("create_match", adminUserId, doc.matchId, "created");
  return formatAdminMatch(doc, deps.getSimulatorStatus(doc.matchId));
};

export const listAdminMatches = async (options = {}, depsOverride) => {
  const deps = resolveDeps(depsOverride);
  const filter = {};
  if (options.status) {
    filter.status = options.status;
  }

  const page = Number.isInteger(options.page) && options.page >= 1 ? options.page : 1;
  const limit =
    Number.isInteger(options.limit) && options.limit >= 1 && options.limit <= 100
      ? options.limit
      : 50;
  const skip = (page - 1) * limit;

  const [docs, total] = await Promise.all([
    deps.Match.find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .select("-__v")
      .lean(),
    deps.Match.countDocuments(filter),
  ]);

  return {
    matches: docs.map((doc) =>
      formatAdminMatch(doc, deps.getSimulatorStatus(doc.matchId))
    ),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
    activeSimulators: deps.getActiveSimulatorCount(),
    maxActiveSimulators: deps.getMaxActiveSimulators(),
  };
};

export const getAdminMatchDetails = async (matchId, depsOverride) => {
  const deps = resolveDeps(depsOverride);
  const doc = await deps.Match.findOne({ matchId }).select("-__v").lean();

  if (!doc) {
    throw createAdminError("MATCH_NOT_FOUND", `Match not found: ${matchId}`, 404);
  }

  const archives = await deps.MatchCycleArchive.find({ matchId })
    .sort({ cycle: -1 })
    .select("-__v")
    .lean();

  const simulator = deps.getSimulatorStatus(matchId);
  return {
    match: formatAdminMatch(doc, simulator),
    archives,
    simulator,
  };
};

const formatOversSimple = (legalBalls) => {
  const safe =
    typeof legalBalls === "number" && Number.isFinite(legalBalls) && legalBalls > 0
      ? Math.floor(legalBalls)
      : 0;
  return `${Math.floor(safe / 6)}.${safe % 6}`;
};

const calculateRunRateSimple = (runs, legalBalls) => {
  if (
    typeof runs !== "number" ||
    !Number.isFinite(runs) ||
    typeof legalBalls !== "number" ||
    !Number.isFinite(legalBalls) ||
    legalBalls <= 0
  ) {
    return "0.00";
  }
  return (runs / (legalBalls / 6)).toFixed(2);
};

const deriveArchiveResult = ({
  firstInningsTeam,
  secondInningsTeam,
  firstInningsScore,
  target,
  secondInningsRuns,
  secondInningsWickets,
}) => {
  const effectiveTarget =
    Number.isInteger(target) && target > 0
      ? target
      : Number.isInteger(firstInningsScore)
        ? firstInningsScore + 1
        : null;

  if (effectiveTarget === null || !Number.isInteger(secondInningsRuns)) {
    return null;
  }

  const firstScore = effectiveTarget - 1;
  if (secondInningsRuns >= effectiveTarget) {
    const wicketsLeft = Math.max(0, 10 - (secondInningsWickets ?? 0));
    return `${secondInningsTeam} won by ${wicketsLeft} wicket${wicketsLeft === 1 ? "" : "s"}`;
  }
  if (secondInningsRuns === firstScore) {
    return "Match tied";
  }
  const margin = firstScore - secondInningsRuns;
  return `${firstInningsTeam} won by ${margin} run${margin === 1 ? "" : "s"}`;
};

/**
 * Pure reconstruction helper for an archived cycle using ONLY persisted
 * MatchCycleArchive summary fields and historical Ball documents.
 * Does NOT fabricate player-level batting or bowling scorecards.
 */
export const buildArchivedCycleScorecard = (archive, balls = []) => {
  const safeBalls = Array.isArray(balls) ? balls : [];
  const firstInningsTeam = archive.bowlingTeam || archive.teamA || "Team A";
  const secondInningsTeam = archive.battingTeam || archive.teamB || "Team B";

  const inningsSet = new Set([1, 2]);
  for (const ball of safeBalls) {
    if (Number.isInteger(ball?.innings) && ball.innings >= 1) {
      inningsSet.add(ball.innings);
    }
  }
  const sortedInnings = Array.from(inningsSet).sort((a, b) => a - b);

  const inningsSummaries = [];
  const overByOver = [];
  const fallOfWickets = [];

  for (const innings of sortedInnings) {
    const inningsBalls = safeBalls.filter((b) => b.innings === innings);
    const hasBallData = inningsBalls.length > 0;
    const teamName =
      innings === 1
        ? firstInningsTeam
        : innings === 2
          ? secondInningsTeam
          : `Innings ${innings}`;

    let runs = 0;
    let wickets = 0;
    let legalBalls = 0;
    let fours = 0;
    let sixes = 0;
    let dotBalls = 0;
    const extras = { total: 0, wides: 0, noBalls: 0, byes: 0, legByes: 0 };

    const overMap = new Map();

    for (const ball of inningsBalls) {
      const ballRuns = ball.totalRuns ?? 0;
      const ballExtras = ball.extras ?? 0;
      const isFour = ball.batterRuns === 4;
      const isSix = ball.batterRuns === 6;
      const isWicket = Boolean(ball.isWicket);
      const isLegal = Boolean(ball.isLegalDelivery);

      runs += ballRuns;
      if (isWicket) wickets += 1;
      if (isLegal) legalBalls += 1;
      if (isFour) fours += 1;
      if (isSix) sixes += 1;
      if (ballRuns === 0 && !isWicket) dotBalls += 1;

      extras.total += ballExtras;
      if (ball.extraType === "wide") extras.wides += ballExtras;
      else if (ball.extraType === "no-ball") extras.noBalls += ballExtras;
      else if (ball.extraType === "bye") extras.byes += ballExtras;
      else if (ball.extraType === "leg-bye") extras.legByes += ballExtras;

      if (isWicket) {
        fallOfWickets.push({
          innings,
          teamName,
          wicketNumber: wickets,
          score: runs,
          over: ball.over,
          ballInOver: ball.ballInOver,
          position: `${ball.over}.${ball.ballInOver}`,
          wicketType: ball.wicketType ?? null,
          seq: ball.seq,
        });
      }

      const overKey = Number.isInteger(ball.over) ? ball.over : 0;
      let overRow = overMap.get(overKey);
      if (!overRow) {
        overRow = {
          innings,
          over: overKey,
          overNumber: overKey + 1,
          runs: 0,
          wickets: 0,
          legalBalls: 0,
          extras: 0,
          fours: 0,
          sixes: 0,
          deliveries: 0,
          runningRuns: 0,
          runningWickets: 0,
        };
        overMap.set(overKey, overRow);
      }

      overRow.runs += ballRuns;
      if (isWicket) overRow.wickets += 1;
      if (isLegal) overRow.legalBalls += 1;
      overRow.extras += ballExtras;
      if (isFour) overRow.fours += 1;
      if (isSix) overRow.sixes += 1;
      overRow.deliveries += 1;
      overRow.runningRuns = runs;
      overRow.runningWickets = wickets;
    }

    const sortedOvers = Array.from(overMap.values()).sort((a, b) => a.over - b.over);
    overByOver.push(...sortedOvers);

    const displayRuns = hasBallData
      ? runs
      : innings === 1
        ? (archive.firstInningsScore ?? null)
        : innings === 2
          ? (archive.secondInningsRuns ?? 0)
          : 0;
    const displayWickets = hasBallData
      ? wickets
      : innings === 2
        ? (archive.secondInningsWickets ?? 0)
        : null;
    const displayLegalBalls = hasBallData
      ? legalBalls
      : innings === 2
        ? (archive.secondInningsLegalBalls ?? 0)
        : null;

    inningsSummaries.push({
      innings,
      teamName,
      runs: displayRuns,
      wickets: displayWickets,
      legalBalls: displayLegalBalls,
      overs:
        displayLegalBalls === null ? null : formatOversSimple(displayLegalBalls),
      runRate:
        displayRuns === null || displayLegalBalls === null
          ? null
          : calculateRunRateSimple(displayRuns, displayLegalBalls),
      fours,
      sixes,
      dotBalls,
      extras,
      totalDeliveries: inningsBalls.length,
      hasBallData,
    });
  }

  const inn1 = inningsSummaries.find((i) => i.innings === 1);
  const inn2 = inningsSummaries.find((i) => i.innings === 2);

  const result = deriveArchiveResult({
    firstInningsTeam,
    secondInningsTeam,
    firstInningsScore: Number.isInteger(archive.firstInningsScore)
      ? archive.firstInningsScore
      : (inn1?.runs ?? null),
    target: archive.target ?? null,
    secondInningsRuns: inn2?.runs ?? archive.secondInningsRuns ?? null,
    secondInningsWickets: inn2?.wickets ?? archive.secondInningsWickets ?? 0,
  });

  return {
    archive,
    result,
    playerStatsSupported: false,
    playerStatsNote:
      "Player-wise batting and bowling scorecards are not currently supported because the schema records team and delivery-level data only.",
    inningsSummaries,
    overByOver,
    fallOfWickets,
    balls: safeBalls,
  };
};

/**
 * Strictly read-only admin endpoint service returning a complete historical
 * scorecard reconstructed from MatchCycleArchive and cycle-scoped Ball records.
 */
export const getAdminArchivedCycle = async (matchId, cycle, depsOverride) => {
  const deps = resolveDeps(depsOverride);
  const normalizedMatchId = String(matchId ?? "").trim();

  if (!Number.isInteger(cycle) || cycle < 1) {
    throw createAdminError(
      "INVALID_CYCLE",
      "Cycle must be a positive integer.",
      400
    );
  }

  const archive = await deps.MatchCycleArchive.findOne({
    matchId: normalizedMatchId,
    cycle,
  })
    .select("-__v")
    .lean();

  if (!archive) {
    throw createAdminError(
      "ARCHIVE_NOT_FOUND",
      `Archived cycle ${cycle} not found for match "${normalizedMatchId}".`,
      404
    );
  }

  const balls = await deps.Ball.find({
    matchId: normalizedMatchId,
    ...buildCycleFilter(cycle),
  })
    .sort({ seq: 1 })
    .select("-__v -idempotencyKey")
    .lean();

  return buildArchivedCycleScorecard(archive, balls);
};

/**
 * Transitions upcoming -> live and starts the per-match simulator.
 * If simulator startup fails after DB transition, compensates by pausing
 * the match so it is not left unintentionally live without a simulator.
 */
export const startAdminMatch = async (matchId, adminUserId, options = {}, depsOverride) => {
  const deps = resolveDeps(depsOverride);
  const started = await deps.startMatch(matchId);

  let simulator;
  try {
    simulator = await deps.startMatchSimulator(matchId, {
      intervalMs: options.intervalMs,
      autoCycle: false,
    });
  } catch (simError) {
    // Safe compensation: revert live -> paused if simulator could not start
    try {
      await deps.pauseMatch(matchId);
    } catch (compError) {
      console.error(
        `[Admin] Compensation pause failed for "${matchId}":`,
        compError.message
      );
    }
    logAdminAction("start_match", adminUserId, matchId, "compensated_paused");
    throw simError;
  }

  logAdminAction("start_match", adminUserId, matchId, "live");
  return {
    match: formatAdminMatch(started.match, simulator),
    simulator,
  };
};

/**
 * Safely pauses a live match (DB-first atomic barrier):
 * 1. Atomically persist live -> paused via pauseMatch() FIRST so no concurrent
 *    step, simulator tick, or restart can commit a new delivery.
 * 2. Stop ONLY this match's simulator via the Phase 6C.2 registry.
 * 3. Await any in-flight tick/step via waitForSimulatorIdle().
 * 4. Return the final committed match snapshot.
 */
export const pauseAdminMatch = async (matchId, adminUserId, depsOverride) => {
  const deps = resolveDeps(depsOverride);

  // Atomic conditional DB barrier runs FIRST: rejects missing (404) & non-live/concurrent (409)
  const paused = await deps.pauseMatch(matchId);

  // Stop only this match's simulator (other matches remain untouched) and await idle
  deps.stopSimulator(matchId);
  await deps.waitForSimulatorIdle(matchId);

  const simulator = deps.getSimulatorStatus(matchId);
  logAdminAction("pause_match", adminUserId, matchId, "paused");
  return {
    match: formatAdminMatch(paused.match, simulator),
    simulator,
  };
};

/**
 * Resumes a paused match (paused -> live) and restarts its simulator.
 * If simulator startup fails, compensates back to paused.
 */
export const resumeAdminMatch = async (matchId, adminUserId, options = {}, depsOverride) => {
  const deps = resolveDeps(depsOverride);
  const resumed = await deps.resumeMatch(matchId);

  let simulator;
  try {
    simulator = await deps.startMatchSimulator(matchId, {
      intervalMs: options.intervalMs,
      autoCycle: false,
    });
  } catch (simError) {
    try {
      await deps.pauseMatch(matchId);
    } catch (compError) {
      console.error(
        `[Admin] Compensation pause failed after resume for "${matchId}":`,
        compError.message
      );
    }
    logAdminAction("resume_match", adminUserId, matchId, "compensated_paused");
    throw simError;
  }

  logAdminAction("resume_match", adminUserId, matchId, "live");
  return {
    match: formatAdminMatch(resumed.match, simulator),
    simulator,
  };
};

/**
 * Manually completes a live or paused match (DB-first atomic barrier):
 * 1. Atomically persist completed status, result, completedAt, AND settle
 *    remaining predictions inside ONE single ACID transaction via adminCompleteMatch().
 *    From this instant, no delivery/step/start/resume can commit.
 * 2. Stop ONLY this match's simulator and await any in-flight tick/step.
 * 3. Return the final committed match snapshot and settlement summary.
 */
export const completeAdminMatch = async (matchId, adminUserId, options = {}, depsOverride) => {
  const deps = resolveDeps(depsOverride);

  // Single atomic transaction completes match + settles predictions FIRST
  const completed = await deps.adminCompleteMatch(matchId, {
    reason: options.reason,
  });

  deps.stopSimulator(matchId);
  await deps.waitForSimulatorIdle(matchId);

  const simulator = deps.getSimulatorStatus(matchId);
  logAdminAction("complete_match", adminUserId, matchId, "completed");
  return {
    match: formatAdminMatch(completed.match, simulator),
    settledPredictions: completed.settledPredictions,
    simulator,
  };
};

/**
 * Controlled admin-only rollover for a completed non-demo match into its next cycle.
 * - Rejects the reserved "demo" match ID (403).
 * - Only allows persisted status "completed" (409 otherwise).
 * - Reuses existing transactional startNextCycle() with expectedCycle so concurrent
 *   requests cannot double-increment or create duplicate archives.
 * - Does NOT enable autoCycle or automatically start the simulator.
 * - Broadcasts match_update strictly after startNextCycle() commits.
 */
export const startNextCycleAdminMatch = async (
  matchId,
  adminUserId,
  depsOverride
) => {
  const deps = resolveDeps(depsOverride);
  const normalizedMatchId = String(matchId ?? "").trim();

  if (normalizedMatchId.toLowerCase() === "demo") {
    throw createAdminError(
      "DEMO_PROTECTED",
      'The reserved "demo" match cannot be rolled over via this endpoint.',
      403
    );
  }

  const existing = await deps.Match.findOne({
    matchId: normalizedMatchId,
  }).lean();

  if (!existing) {
    throw createAdminError(
      "MATCH_NOT_FOUND",
      `Match not found: ${normalizedMatchId}`,
      404
    );
  }

  if (existing.status !== "completed") {
    throw createAdminError(
      "MATCH_NOT_COMPLETED",
      `Cannot start next cycle: match "${normalizedMatchId}" has status "${existing.status}". Only "completed" matches can advance.`,
      409
    );
  }

  const expectedCycle = normalizeCycle(existing);
  const cycleResult = await deps.startNextCycle(normalizedMatchId, {
    expectedCycle,
  });

  if (!cycleResult?.cycled) {
    throw createAdminError(
      "CYCLE_CONFLICT",
      `Match "${normalizedMatchId}" was already advanced to cycle ${normalizeCycle(cycleResult?.match ?? existing)} by another request.`,
      409
    );
  }

  try {
    deps.broadcastMatchUpdate(normalizedMatchId, cycleResult.match);
  } catch (error) {
    console.error(
      `[Admin] Failed to broadcast next-cycle update for "${normalizedMatchId}":`,
      error.message
    );
  }

  const nextCycle = normalizeCycle(cycleResult.match);
  logAdminAction("next_cycle", adminUserId, normalizedMatchId, `cycle_${nextCycle}`);

  const simulator = deps.getSimulatorStatus(normalizedMatchId);
  return {
    match: formatAdminMatch(cycleResult.match, simulator),
    archivedCycle: cycleResult.archivedCycle,
    cycle: nextCycle,
    cycled: true,
    simulator,
  };
};

/**
 * Admin-only POST /api/matches/:id/simulate handler supporting:
 * - { action: "start" } -> starts continuous per-match simulator
 * - { action: "step" }  -> executes exactly one delivery (no recurring timer)
 */
export const simulateAdminMatch = async (matchId, adminUserId, payload = {}, depsOverride) => {
  const deps = resolveDeps(depsOverride);
  const action = payload.action;

  if (action === "start") {
    const simulator = await deps.startMatchSimulator(matchId, {
      intervalMs: payload.intervalMs,
      autoCycle: false,
    });
    logAdminAction("simulate_start", adminUserId, matchId, "running");
    return { action: "start", simulator };
  }

  if (action === "step") {
    const result = await deps.stepMatchDelivery(matchId);
    logAdminAction("simulate_step", adminUserId, matchId, "stepped");
    return {
      action: "step",
      ball: result.ball,
      match: formatAdminMatch(result.match, result.simulator),
      runRate: result.runRate,
      overs: result.overs,
      replayed: result.replayed,
      transitioned: result.transitioned,
      completed: result.completed,
      simulator: result.simulator,
    };
  }

  throw createAdminError(
    "INVALID_ACTION",
    'Invalid simulate action. Must be "start" or "step".',
    400
  );
};
