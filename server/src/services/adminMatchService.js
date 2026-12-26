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
  getAllSimulatorStatuses,
  getActiveSimulatorCount,
  getMaxActiveSimulators,
  getConfiguredIntervalMs,
  stepMatchDelivery,
} from "./matchSimulator.js";
import {
  assertCanManageMatch,
  buildAdminMatchFilter,
  getActorId,
  isDemoAdmin,
  isOwnerAdmin,
  isReservedDemoMatchId,
} from "../utils/adminAuth.js";

export const DEMO_MAX_MATCHES = 5;
export const DEMO_MAX_ACTIVE_SIMULATORS = 1;
export const DEMO_MAX_OVERS = 20;
export const DEMO_MIN_INTERVAL_MS = 3000;

// Single-process per-demo-admin mutex to serialize match-count & simulator-count quota checks
const demoQuotaLocks = new Map();

const runWithDemoQuotaLock = async (actorId, fn) => {
  const key = String(actorId || "");
  if (!key) {
    return fn();
  }

  const previous = demoQuotaLocks.get(key) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => current);
  demoQuotaLocks.set(key, chained);

  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (demoQuotaLocks.get(key) === chained) {
      demoQuotaLocks.delete(key);
    }
  }
};

const isObjectIdLike = (value) =>
  Boolean(
    value &&
      typeof value === "object" &&
      (value._bsontype === "ObjectId" || value._bsontype === "ObjectID") &&
      typeof value.toString === "function"
  );

/**
 * Accepts an authenticated actor object ({ _id, role }) from HTTP controllers.
 * Preserves compatibility with legacy direct unit-test calls passing raw admin IDs.
 * Missing/null actors or objects missing `role` fail closed via adminAuth helpers.
 */
const resolveActor = (actorOrId) => {
  if (typeof actorOrId === "string" || isObjectIdLike(actorOrId)) {
    return { _id: actorOrId, role: "admin" };
  }
  return actorOrId;
};

const getRawActorId = (actor) => actor?._id ?? actor?.id ?? null;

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
    isDemo: Boolean(match.isDemo),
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
  getAllSimulatorStatuses:
    overrides?.getAllSimulatorStatuses ?? getAllSimulatorStatuses,
  getActiveSimulatorCount:
    overrides?.getActiveSimulatorCount ?? getActiveSimulatorCount,
  getMaxActiveSimulators:
    overrides?.getMaxActiveSimulators ?? getMaxActiveSimulators,
  getConfiguredIntervalMs:
    overrides?.getConfiguredIntervalMs ?? getConfiguredIntervalMs,
  stepMatchDelivery: overrides?.stepMatchDelivery ?? stepMatchDelivery,
  generateMatchId: overrides?.generateMatchId ?? generateMatchId,
});

const assertDemoMatchAccess = async (actor, matchId, deps) => {
  if (!actor || typeof actor !== "object") {
    throw createAdminError("AUTHENTICATION_REQUIRED", "Authentication required.", 401);
  }

  if (isOwnerAdmin(actor)) {
    return null;
  }

  if (!isDemoAdmin(actor)) {
    throw createAdminError("FORBIDDEN_ADMIN_ACCESS", "Access denied. Admin only.", 403);
  }

  const normalizedMatchId = String(matchId ?? "").trim();
  if (isReservedDemoMatchId(normalizedMatchId)) {
    throw createAdminError("MATCH_NOT_FOUND", "Match not found.", 404);
  }

  const existing = await deps.Match.findOne({ matchId: normalizedMatchId }).lean();
  if (!existing) {
    throw createAdminError("MATCH_NOT_FOUND", "Match not found.", 404);
  }

  assertCanManageMatch(actor, existing, { notFoundOnDeny: true });
  return existing;
};

const normalizeDemoStartOptions = (actor, options = {}) => {
  if (!isDemoAdmin(actor)) {
    return options;
  }

  if (
    options.intervalMs !== undefined &&
    options.intervalMs < DEMO_MIN_INTERVAL_MS
  ) {
    throw createAdminError(
      "INVALID_DEMO_INTERVAL",
      `Demo match simulator interval must be at least ${DEMO_MIN_INTERVAL_MS} ms.`,
      400
    );
  }

  const safeDefault = Math.max(
    depsIntervalFallback(options),
    DEMO_MIN_INTERVAL_MS
  );
  return {
    ...options,
    intervalMs:
      options.intervalMs !== undefined ? options.intervalMs : safeDefault,
    autoCycle: false,
  };
};

const depsIntervalFallback = (options) =>
  typeof options?._defaultIntervalMs === "number"
    ? options._defaultIntervalMs
    : DEMO_MIN_INTERVAL_MS;

const countActiveDemoSimulators = async (actor, deps, excludeMatchId = null) => {
  const filter = buildAdminMatchFilter(actor);
  const ownedDocs = await deps.Match.find(filter).select("matchId").lean();
  const ownedIds = new Set(
    (ownedDocs || [])
      .map((doc) => doc?.matchId)
      .filter((id) => typeof id === "string" && id !== excludeMatchId)
  );

  if (ownedIds.size === 0) {
    return 0;
  }

  const allStatuses = deps.getAllSimulatorStatuses?.() || [];
  let count = 0;
  for (const status of allStatuses) {
    if (status?.isRunning && ownedIds.has(status.matchId)) {
      count += 1;
    }
  }
  return count;
};

const enforceDemoSimulatorQuota = async (actor, matchId, deps) => {
  if (!isDemoAdmin(actor)) {
    return;
  }

  const activeDemoSims = await countActiveDemoSimulators(actor, deps, matchId);
  if (activeDemoSims >= DEMO_MAX_ACTIVE_SIMULATORS) {
    throw createAdminError(
      "DEMO_MAX_SIMULATORS_REACHED",
      `Demo accounts may run at most ${DEMO_MAX_ACTIVE_SIMULATORS} active simulator at a time.`,
      429
    );
  }
};

/**
 * Creates a new upcoming match with a server-generated ID (never "demo").
 * Never starts the simulator during creation.
 * For demo-admin actors:
 * - Forces isDemo: true and createdBy: actor._id (ignoring any spoofed fields).
 * - Enforces DEMO_MAX_OVERS (20) and atomic DEMO_MAX_MATCHES (5) per actor.
 */
export const createAdminMatch = async (input, actorOrId, depsOverride) => {
  const deps = resolveDeps(depsOverride);
  const actor = resolveActor(actorOrId);

  if (!actor || typeof actor !== "object") {
    throw createAdminError("AUTHENTICATION_REQUIRED", "Authentication required.", 401);
  }
  if (!isOwnerAdmin(actor) && !isDemoAdmin(actor)) {
    throw createAdminError("FORBIDDEN_ADMIN_ACCESS", "Access denied. Admin only.", 403);
  }

  const demoActor = isDemoAdmin(actor);
  const actorId = getRawActorId(actor);
  if (demoActor && !getActorId(actor)) {
    throw createAdminError(
      "FORBIDDEN_DEMO_ACCESS",
      "Access denied. Demo admins can only manage their own demo matches.",
      403
    );
  }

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

  const totalOvers = input.totalOvers ?? 20;
  if (demoActor && totalOvers > DEMO_MAX_OVERS) {
    throw createAdminError(
      "DEMO_MAX_OVERS_EXCEEDED",
      `Demo matches cannot exceed ${DEMO_MAX_OVERS} overs.`,
      400
    );
  }

  const executeCreate = async () => {
    if (demoActor) {
      const existingCount = await deps.Match.countDocuments(
        buildAdminMatchFilter(actor)
      );
      if (existingCount >= DEMO_MAX_MATCHES) {
        throw createAdminError(
          "DEMO_MAX_MATCHES_REACHED",
          `Demo accounts may create at most ${DEMO_MAX_MATCHES} demo matches.`,
          429
        );
      }
    }

    let matchId = deps.generateMatchId();
    if (isReservedDemoMatchId(matchId)) {
      matchId = generateMatchId();
    }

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
      createdBy: actorId,
      isDemo: demoActor,
      startedAt: null,
      pausedAt: null,
      completedAt: null,
    });

    logAdminAction("create_match", getActorId(actor), doc.matchId, demoActor ? "demo_created" : "created");
    return formatAdminMatch(doc, deps.getSimulatorStatus(doc.matchId));
  };

  if (demoActor) {
    return runWithDemoQuotaLock(getActorId(actor), executeCreate);
  }
  return executeCreate();
};

export const listAdminMatches = async (options = {}, depsOverride) => {
  const deps = resolveDeps(depsOverride);
  const hasActor = Object.prototype.hasOwnProperty.call(options, "actor");
  const actor = hasActor ? resolveActor(options.actor) : { role: "admin" };
  const filter = { ...buildAdminMatchFilter(actor) };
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

  const demoActor = isDemoAdmin(actor);
  const activeSimulators = demoActor
    ? await countActiveDemoSimulators(actor, deps)
    : deps.getActiveSimulatorCount();
  const maxActiveSimulators = demoActor
    ? DEMO_MAX_ACTIVE_SIMULATORS
    : deps.getMaxActiveSimulators();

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
    activeSimulators,
    maxActiveSimulators,
  };
};

export const getAdminMatchDetails = async (matchId, depsOverride, actorParam) => {
  const deps = resolveDeps(depsOverride);
  const normalizedMatchId = String(matchId ?? "").trim();
  const enforceActor = actorParam !== undefined;
  const actor = enforceActor ? resolveActor(actorParam) : null;

  if (enforceActor) {
    if (!actor || typeof actor !== "object") {
      throw createAdminError("AUTHENTICATION_REQUIRED", "Authentication required.", 401);
    }
    if (!isOwnerAdmin(actor) && !isDemoAdmin(actor)) {
      throw createAdminError("FORBIDDEN_ADMIN_ACCESS", "Access denied. Admin only.", 403);
    }
    if (isDemoAdmin(actor) && isReservedDemoMatchId(normalizedMatchId)) {
      throw createAdminError("MATCH_NOT_FOUND", "Match not found.", 404);
    }
  }

  const doc = await deps.Match.findOne({ matchId: normalizedMatchId }).select("-__v").lean();

  if (!doc) {
    throw createAdminError("MATCH_NOT_FOUND", `Match not found: ${normalizedMatchId}`, 404);
  }

  if (enforceActor) {
    assertCanManageMatch(actor, doc, { notFoundOnDeny: true });
  }

  const archives = await deps.MatchCycleArchive.find({ matchId: normalizedMatchId })
    .sort({ cycle: -1 })
    .select("-__v")
    .lean();

  const simulator = deps.getSimulatorStatus(normalizedMatchId);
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
export const getAdminArchivedCycle = async (
  matchId,
  cycle,
  depsOverride,
  actorParam
) => {
  const deps = resolveDeps(depsOverride);
  const normalizedMatchId = String(matchId ?? "").trim();

  if (!Number.isInteger(cycle) || cycle < 1) {
    throw createAdminError(
      "INVALID_CYCLE",
      "Cycle must be a positive integer.",
      400
    );
  }

  if (actorParam !== undefined) {
    const actor = resolveActor(actorParam);
    await assertDemoMatchAccess(actor, normalizedMatchId, deps);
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
export const startAdminMatch = async (matchId, actorOrId, options = {}, depsOverride) => {
  const deps = resolveDeps(depsOverride);
  const actor = resolveActor(actorOrId);
  await assertDemoMatchAccess(actor, matchId, deps);

  const safeOptions = normalizeDemoStartOptions(actor, {
    ...options,
    _defaultIntervalMs: deps.getConfiguredIntervalMs(),
  });

  const executeStart = async () => {
    await enforceDemoSimulatorQuota(actor, matchId, deps);
    const started = await deps.startMatch(matchId);

    let simulator;
    try {
      simulator = await deps.startMatchSimulator(matchId, {
        intervalMs: safeOptions.intervalMs,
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
      logAdminAction("start_match", getActorId(actor), matchId, "compensated_paused");
      throw simError;
    }

    logAdminAction("start_match", getActorId(actor), matchId, "live");
    return {
      match: formatAdminMatch(started.match, simulator),
      simulator,
    };
  };

  if (isDemoAdmin(actor)) {
    return runWithDemoQuotaLock(getActorId(actor), executeStart);
  }
  return executeStart();
};

/**
 * Safely pauses a live match (DB-first atomic barrier):
 * 1. Verify ownership / demo scope FIRST (never touch owner or reserved demo matches).
 * 2. Atomically persist live -> paused via pauseMatch() so no concurrent
 *    step, simulator tick, or restart can commit a new delivery.
 * 3. Stop ONLY this match's simulator via the Phase 6C.2 registry.
 * 4. Await any in-flight tick/step via waitForSimulatorIdle().
 * 5. Return the final committed match snapshot.
 */
export const pauseAdminMatch = async (matchId, actorOrId, depsOverride) => {
  const deps = resolveDeps(depsOverride);
  const actor = resolveActor(actorOrId);
  await assertDemoMatchAccess(actor, matchId, deps);

  // Atomic conditional DB barrier runs FIRST: rejects missing (404) & non-live/concurrent (409)
  const paused = await deps.pauseMatch(matchId);

  // Stop only this match's simulator (other matches remain untouched) and await idle
  deps.stopSimulator(matchId);
  await deps.waitForSimulatorIdle(matchId);

  const simulator = deps.getSimulatorStatus(matchId);
  logAdminAction("pause_match", getActorId(actor), matchId, "paused");
  return {
    match: formatAdminMatch(paused.match, simulator),
    simulator,
  };
};

/**
 * Resumes a paused match (paused -> live) and restarts its simulator.
 * If simulator startup fails, compensates back to paused.
 */
export const resumeAdminMatch = async (matchId, actorOrId, options = {}, depsOverride) => {
  const deps = resolveDeps(depsOverride);
  const actor = resolveActor(actorOrId);
  await assertDemoMatchAccess(actor, matchId, deps);

  const safeOptions = normalizeDemoStartOptions(actor, {
    ...options,
    _defaultIntervalMs: deps.getConfiguredIntervalMs(),
  });

  const executeResume = async () => {
    await enforceDemoSimulatorQuota(actor, matchId, deps);
    const resumed = await deps.resumeMatch(matchId);

    let simulator;
    try {
      simulator = await deps.startMatchSimulator(matchId, {
        intervalMs: safeOptions.intervalMs,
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
      logAdminAction("resume_match", getActorId(actor), matchId, "compensated_paused");
      throw simError;
    }

    logAdminAction("resume_match", getActorId(actor), matchId, "live");
    return {
      match: formatAdminMatch(resumed.match, simulator),
      simulator,
    };
  };

  if (isDemoAdmin(actor)) {
    return runWithDemoQuotaLock(getActorId(actor), executeResume);
  }
  return executeResume();
};

/**
 * Manually completes a live or paused match (DB-first atomic barrier):
 * 1. Verify ownership / demo scope FIRST.
 * 2. Atomically persist completed status, result, completedAt, AND settle
 *    remaining predictions inside ONE single ACID transaction via adminCompleteMatch().
 * 3. Stop ONLY this match's simulator and await any in-flight tick/step.
 * 4. Return the final committed match snapshot and settlement summary.
 */
export const completeAdminMatch = async (matchId, actorOrId, options = {}, depsOverride) => {
  const deps = resolveDeps(depsOverride);
  const actor = resolveActor(actorOrId);
  await assertDemoMatchAccess(actor, matchId, deps);

  // Single atomic transaction completes match + settles predictions FIRST
  const completed = await deps.adminCompleteMatch(matchId, {
    reason: options.reason,
  });

  deps.stopSimulator(matchId);
  await deps.waitForSimulatorIdle(matchId);

  const simulator = deps.getSimulatorStatus(matchId);
  logAdminAction("complete_match", getActorId(actor), matchId, "completed");
  return {
    match: formatAdminMatch(completed.match, simulator),
    settledPredictions: completed.settledPredictions,
    simulator,
  };
};

/**
 * Controlled owner-admin-only rollover for a completed non-demo match into its next cycle.
 * - Rejects demo-admin and non-admin actors (403).
 * - Rejects the reserved "demo" match ID (403).
 * - Only allows persisted status "completed" (409 otherwise).
 */
export const startNextCycleAdminMatch = async (
  matchId,
  actorOrId,
  depsOverride
) => {
  const deps = resolveDeps(depsOverride);
  const actor = resolveActor(actorOrId);

  if (!actor || typeof actor !== "object") {
    throw createAdminError("AUTHENTICATION_REQUIRED", "Authentication required.", 401);
  }
  if (!isOwnerAdmin(actor)) {
    throw createAdminError("FORBIDDEN_ADMIN_ACCESS", "Access denied. Admin only.", 403);
  }

  const normalizedMatchId = String(matchId ?? "").trim();

  if (isReservedDemoMatchId(normalizedMatchId)) {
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
  logAdminAction("next_cycle", getActorId(actor), normalizedMatchId, `cycle_${nextCycle}`);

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
 * Admin / demo-admin POST /api/matches/:id/simulate handler supporting:
 * - { action: "start" } -> starts continuous per-match simulator
 * - { action: "step" }  -> executes exactly one delivery (no recurring timer)
 */
export const simulateAdminMatch = async (matchId, actorOrId, payload = {}, depsOverride) => {
  const deps = resolveDeps(depsOverride);
  const actor = resolveActor(actorOrId);
  await assertDemoMatchAccess(actor, matchId, deps);

  const action = payload.action;

  if (action === "start") {
    const safeOptions = normalizeDemoStartOptions(actor, {
      intervalMs: payload.intervalMs,
      _defaultIntervalMs: deps.getConfiguredIntervalMs(),
    });

    const executeSimStart = async () => {
      await enforceDemoSimulatorQuota(actor, matchId, deps);
      const simulator = await deps.startMatchSimulator(matchId, {
        intervalMs: safeOptions.intervalMs,
        autoCycle: false,
      });
      logAdminAction("simulate_start", getActorId(actor), matchId, "running");
      return { action: "start", simulator };
    };

    if (isDemoAdmin(actor)) {
      return runWithDemoQuotaLock(getActorId(actor), executeSimStart);
    }
    return executeSimStart();
  }

  if (action === "step") {
    const result = await deps.stepMatchDelivery(matchId);
    logAdminAction("simulate_step", getActorId(actor), matchId, "stepped");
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
