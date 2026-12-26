import crypto from "node:crypto";
import Match from "../models/Match.js";
import Ball from "../models/Ball.js";
import { recordDelivery } from "./deliveryService.js";
import {
  broadcastBall,
  broadcastMatchUpdate,
} from "./websocketService.js";
import {
  settleOver,
  settleRemainingInningsPredictions,
} from "./predictionService.js";
import {
  queueBallCommentary,
  recoverPendingCommentary,
} from "./commentaryService.js";
import {
  isInningsComplete,
  transitionToNextInnings,
  completeMatch,
  startNextCycle,
} from "./matchLifecycleService.js";
import { normalizeCycle } from "../utils/cycle.js";

const DEFAULT_INTERVAL_MS = 3000;
const MIN_INTERVAL_MS = 500;
const DEFAULT_CYCLE_COOLDOWN_MS = 5000;
const DEFAULT_MAX_ACTIVE_SIMULATORS = 5;
const WICKET_TYPES = ["bowled", "caught", "lbw", "run-out", "stumped"];

// Single-process per-match simulator registry: Map<matchId, SimulatorInstance>
const simulators = new Map();

const createSimulatorError = (code, message, statusCode = 409) => {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
};

const pickRandom = (items) => items[Math.floor(Math.random() * items.length)];

// Weighted outcomes for realistic T20-style simulation
const OUTCOMES = [
  { weight: 28, create: () => ({ batterRuns: 0, extras: 0, extraType: "none", isWicket: false, wicketType: null, commentary: "Good length delivery, defended solidly." }) },
  { weight: 24, create: () => ({ batterRuns: 1, extras: 0, extraType: "none", isWicket: false, wicketType: null, commentary: "Worked into the gap for a quick single." }) },
  { weight: 10, create: () => ({ batterRuns: 2, extras: 0, extraType: "none", isWicket: false, wicketType: null, commentary: "Driven through cover, they come back for two." }) },
  { weight: 3, create: () => ({ batterRuns: 3, extras: 0, extraType: "none", isWicket: false, wicketType: null, commentary: "Placed in the deep, comfortable three runs." }) },
  { weight: 11, create: () => ({ batterRuns: 4, extras: 0, extraType: "none", isWicket: false, wicketType: null, commentary: "Crisp shot to the boundary! Four runs." }) },
  { weight: 6, create: () => ({ batterRuns: 6, extras: 0, extraType: "none", isWicket: false, wicketType: null, commentary: "Launched high over the ropes for SIX!" }) },
  { weight: 5, create: () => ({ batterRuns: 0, extras: 1, extraType: "wide", isWicket: false, wicketType: null, commentary: "Wide ball signaled by the umpire." }) },
  { weight: 3, create: () => {
    const batterRuns = pickRandom([0, 1, 4]);
    return {
      batterRuns,
      extras: 1,
      extraType: "no-ball",
      isWicket: false,
      wicketType: null,
      commentary:
        batterRuns > 0
          ? `No-ball! Free hit coming up after ${batterRuns} batter run(s).`
          : "No-ball for overstepping! Free hit coming up.",
    };
  }},
  { weight: 3, create: () => {
    const extras = pickRandom([1, 2]);
    return {
      batterRuns: 0,
      extras,
      extraType: "bye",
      isWicket: false,
      wicketType: null,
      commentary: `${extras} bye run(s) taken as the ball slips past the keeper.`,
    };
  }},
  { weight: 3, create: () => {
    const extras = pickRandom([1, 2]);
    return {
      batterRuns: 0,
      extras,
      extraType: "leg-bye",
      isWicket: false,
      wicketType: null,
      commentary: `Off the pads for ${extras} leg-bye run(s).`,
    };
  }},
  { weight: 4, create: () => {
    const wicketType = pickRandom(WICKET_TYPES);
    return {
      batterRuns: 0,
      extras: 0,
      extraType: "none",
      isWicket: true,
      wicketType,
      commentary: `WICKET! Dismissed (${wicketType}).`,
    };
  }},
];

const TOTAL_WEIGHT = OUTCOMES.reduce((sum, entry) => sum + entry.weight, 0);

export const generateRandomDelivery = () => {
  let roll = Math.random() * TOTAL_WEIGHT;

  for (const outcome of OUTCOMES) {
    roll -= outcome.weight;
    if (roll <= 0) {
      return outcome.create();
    }
  }

  return OUTCOMES[0].create();
};

export const getConfiguredIntervalMs = () => {
  const raw = process.env.SIMULATOR_INTERVAL_MS;
  if (!raw || raw.trim().length === 0) {
    return DEFAULT_INTERVAL_MS;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < MIN_INTERVAL_MS) {
    return DEFAULT_INTERVAL_MS;
  }
  return parsed;
};

export const getMaxActiveSimulators = () => {
  const raw = process.env.MAX_ACTIVE_SIMULATORS;
  if (!raw || raw.trim().length === 0) {
    return DEFAULT_MAX_ACTIVE_SIMULATORS;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return DEFAULT_MAX_ACTIVE_SIMULATORS;
  }
  return parsed;
};

/**
 * Computes the safe initial delay on simulator start/restart:
 * - If the last persisted ball was created less than `intervalMs` ago, wait
 *   only the remaining time to avoid double-speed delivery.
 * - If the last ball is older than `intervalMs` (e.g. after server downtime),
 *   wait one normal `intervalMs` and emit a single delivery (never a burst).
 */
export const computeInitialDelayMs = (lastBallCreatedAt, intervalMs, now = Date.now()) => {
  if (!lastBallCreatedAt) {
    return intervalMs;
  }

  const lastTs = new Date(lastBallCreatedAt).getTime();
  if (!Number.isFinite(lastTs)) {
    return intervalMs;
  }

  const elapsed = now - lastTs;
  if (elapsed >= 0 && elapsed < intervalMs) {
    return Math.max(0, intervalMs - elapsed);
  }

  return intervalMs;
};

const resolveDeps = (overrides) => ({
  Match: overrides?.Match ?? Match,
  Ball: overrides?.Ball ?? Ball,
  recordDelivery: overrides?.recordDelivery ?? recordDelivery,
  broadcastBall: overrides?.broadcastBall ?? broadcastBall,
  broadcastMatchUpdate: overrides?.broadcastMatchUpdate ?? broadcastMatchUpdate,
  settleOver: overrides?.settleOver ?? settleOver,
  settleRemainingInningsPredictions:
    overrides?.settleRemainingInningsPredictions ??
    settleRemainingInningsPredictions,
  queueBallCommentary: overrides?.queueBallCommentary ?? queueBallCommentary,
  recoverPendingCommentary:
    overrides?.recoverPendingCommentary ?? recoverPendingCommentary,
  isInningsComplete: overrides?.isInningsComplete ?? isInningsComplete,
  transitionToNextInnings:
    overrides?.transitionToNextInnings ?? transitionToNextInnings,
  completeMatch: overrides?.completeMatch ?? completeMatch,
  startNextCycle: overrides?.startNextCycle ?? startNextCycle,
  generateDelivery: overrides?.generateDelivery ?? generateRandomDelivery,
  setTimeoutFn: overrides?.setTimeoutFn ?? setTimeout,
  clearTimeoutFn: overrides?.clearTimeoutFn ?? clearTimeout,
  nowFn: overrides?.nowFn ?? Date.now,
});

const getOrCreateInstance = (matchId) => {
  let instance = simulators.get(matchId);
  if (!instance) {
    instance = {
      matchId,
      isRunning: false,
      isTickInFlight: false,
      timerId: null,
      generation: 0,
      intervalMs: DEFAULT_INTERVAL_MS,
      cycleCooldownMs: DEFAULT_CYCLE_COOLDOWN_MS,
      autoCycle: false,
      deps: null,
      inFlightPromise: null,
    };
    simulators.set(matchId, instance);
  }
  return instance;
};

const cleanupInstanceIfIdle = (instance) => {
  if (!instance.isRunning && !instance.isTickInFlight && instance.timerId === null) {
    if (simulators.get(instance.matchId) === instance) {
      simulators.delete(instance.matchId);
    }
  }
};

const isActiveGeneration = (instance, runGen) =>
  instance.isRunning && instance.generation === runGen;

const scheduleNextTick = (instance, runGen, delayMs = instance.intervalMs) => {
  if (!isActiveGeneration(instance, runGen) || instance.timerId !== null) {
    return;
  }

  const safeDelay =
    Number.isFinite(delayMs) && delayMs >= 0 ? delayMs : instance.intervalMs;

  instance.timerId = instance.deps.setTimeoutFn(() => {
    const taskPromise = runTick(instance, runGen);
    instance.inFlightPromise = taskPromise;
    void taskPromise;
  }, safeDelay);
};

const stopInstance = (instance) => {
  const wasRunning = instance.isRunning || instance.timerId !== null;
  instance.isRunning = false;
  instance.generation += 1;

  if (instance.timerId !== null) {
    const clearFn = instance.deps?.clearTimeoutFn ?? clearTimeout;
    clearFn(instance.timerId);
    instance.timerId = null;
  }

  instance.autoCycle = false;

  // Never delete registry entry while an in-flight callback can still read it
  cleanupInstanceIfIdle(instance);

  if (wasRunning) {
    console.log(`[Simulator] Stopped "${instance.matchId}".`);
  }
  return wasRunning;
};

const shouldStopForError = (instance, error) => {
  if (error?.code === "MATCH_NOT_FOUND") {
    return true;
  }

  if (error?.code === "MATCH_NOT_LIVE" && !instance.autoCycle) {
    return true;
  }

  return false;
};

const settleFinalOverSafely = async (deps, matchId, match) => {
  if (!match) {
    return;
  }

  const currentCycle = normalizeCycle(match);
  try {
    // Resolves any partial final over on actual runs scored and voids unbowled future overs
    await deps.settleRemainingInningsPredictions(
      matchId,
      match.currentInnings,
      currentCycle
    );
  } catch (settlementError) {
    console.error(
      `[Simulator] Remaining prediction settlement failed for ${matchId} cycle=${currentCycle} inn=${match.currentInnings}:`,
      settlementError.message
    );
  }
};

const handleMatchLifecycle = async (instance, runGen, match) => {
  const { matchId, deps } = instance;

  if (!isActiveGeneration(instance, runGen)) {
    return { action: "stopped" };
  }

  if (!match) {
    console.log(
      `[Simulator] Match "${matchId}" is missing. Stopping simulator.`
    );
    stopInstance(instance);
    return { action: "stopped" };
  }

  if (match.status === "upcoming" || match.status === "paused") {
    console.log(
      `[Simulator] Match "${matchId}" has status "${match.status}". Stopping simulator.`
    );
    stopInstance(instance);
    return { action: "stopped" };
  }

  if (match.status === "completed") {
    if (!instance.autoCycle) {
      console.log(
        `[Simulator] Match "${matchId}" is completed and auto-cycle is disabled. Stopping simulator.`
      );
      stopInstance(instance);
      return { action: "stopped" };
    }

    await settleFinalOverSafely(deps, matchId, match);
    if (!isActiveGeneration(instance, runGen)) {
      return { action: "stopped" };
    }

    const currentCycle = normalizeCycle(match);
    const cycleRes = await deps.startNextCycle(matchId, {
      expectedCycle: currentCycle,
    });

    if (cycleRes?.cycled) {
      deps.broadcastMatchUpdate(matchId, cycleRes.match);
      console.log(
        `[Simulator] Match "${matchId}" archived cycle ${cycleRes.archivedCycle} and started cycle ${normalizeCycle(cycleRes.match)}.`
      );
    }

    return { action: "cycled", delayMs: instance.intervalMs };
  }

  if (!deps.isInningsComplete(match)) {
    return { action: "continue" };
  }

  await settleFinalOverSafely(deps, matchId, match);
  if (!isActiveGeneration(instance, runGen)) {
    return { action: "stopped" };
  }

  if (match.currentInnings === 1) {
    const res = await deps.transitionToNextInnings(matchId);
    if (res?.transitioned) {
      deps.broadcastMatchUpdate(matchId, res.match);
      console.log(
        `[Simulator] Match "${matchId}" cycle=${normalizeCycle(res.match)} transitioned to innings 2: ${res.match.battingTeam} chasing ${res.match.target}.`
      );
    }
    return { action: "transitioned", delayMs: instance.intervalMs };
  }

  const res = await deps.completeMatch(matchId);
  if (res?.completed) {
    deps.broadcastMatchUpdate(matchId, res.match);
    console.log(
      `[Simulator] Match "${matchId}" cycle=${normalizeCycle(res.match)} completed (score: ${res.match.totalRuns}/${res.match.wickets}, target: ${res.match.target ?? "n/a"}).`
    );
  }

  if (instance.autoCycle && isActiveGeneration(instance, runGen)) {
    console.log(
      `[Simulator] Scheduling next live cycle for "${matchId}" in ${instance.cycleCooldownMs}ms.`
    );
    return { action: "completed_cooldown", delayMs: instance.cycleCooldownMs };
  }

  stopInstance(instance);
  return { action: "completed" };
};

const runTick = async (instance, runGen) => {
  // Clear handle immediately so only one timer is ever tracked per match
  instance.timerId = null;

  if (!isActiveGeneration(instance, runGen) || instance.isTickInFlight) {
    cleanupInstanceIfIdle(instance);
    return;
  }

  instance.isTickInFlight = true;
  const { matchId, deps } = instance;
  let nextDelayMs = instance.intervalMs;

  try {
    // Always recheck persisted match existence and status before persisting a delivery
    const currentMatch = await deps.Match.findOne({ matchId }).lean();
    if (!isActiveGeneration(instance, runGen)) {
      return;
    }

    const preCheck = await handleMatchLifecycle(instance, runGen, currentMatch);
    if (preCheck.action === "stopped" || preCheck.action === "completed") {
      return;
    }

    if (
      preCheck.action === "transitioned" ||
      preCheck.action === "cycled" ||
      preCheck.action === "completed_cooldown"
    ) {
      nextDelayMs = preCheck.delayMs ?? instance.intervalMs;
      return;
    }

    // Re-check generation right before persistence so a paused/stopped callback never writes
    if (!isActiveGeneration(instance, runGen)) {
      return;
    }

    const delivery = deps.generateDelivery();
    const idempotencyKey = `sim-${matchId}-${crypto.randomUUID()}`;
    const result = await deps.recordDelivery(matchId, delivery, {
      idempotencyKey,
    });

    // Broadcast strictly after commit and never for replayed deliveries
    if (result.replayed === false) {
      deps.broadcastBall(matchId, result.ball);
      // Fire-and-forget async AI commentary (never delays persistence, broadcast, or next tick)
      deps.queueBallCommentary(matchId, result.ball, result.match);
      console.log(
        `[Simulator] ${matchId} cycle=${normalizeCycle(result.match)} inn=${result.ball.innings} seq=${result.ball.seq} over=${result.overs} score=${result.match.totalRuns}/${result.match.wickets} (${result.ball.extraType}, +${result.ball.totalRuns})`
      );

      // Settle predictions only after the 6th legal delivery commits (isolated by cycle & innings)
      if (result.ball.isLegalDelivery && result.ball.ballInOver === 6) {
        try {
          const settlement = await deps.settleOver(
            matchId,
            result.ball.innings,
            result.ball.over,
            normalizeCycle(result.ball)
          );
          if (settlement?.settledCount > 0) {
            console.log(
              `[Simulator] Settled ${matchId} cycle=${normalizeCycle(result.ball)} innings=${result.ball.innings} over=${result.ball.over}: ${settlement.settledCount} prediction(s), runs=${settlement.totalRuns}, bucket=${settlement.actualBucket}`
            );
          }
        } catch (settlementError) {
          // Never block live score updates/simulation; safe to retry later
          console.error(
            `[Simulator] Prediction settlement failed for ${matchId} over=${result.ball.over}:`,
            settlementError.message
          );
        }
      }
    }

    if (!isActiveGeneration(instance, runGen)) {
      return;
    }

    const postCheck = await handleMatchLifecycle(instance, runGen, result.match);
    if (postCheck.action === "stopped" || postCheck.action === "completed") {
      return;
    }

    if (postCheck.delayMs !== undefined) {
      nextDelayMs = postCheck.delayMs;
    }
  } catch (error) {
    if (shouldStopForError(instance, error)) {
      console.log(
        `[Simulator] Stopping simulation for "${matchId}": ${error.message}`
      );
      stopInstance(instance);
      return;
    }

    console.error(
      `[Simulator] Error recording delivery for "${matchId}":`,
      error.message
    );
  } finally {
    instance.isTickInFlight = false;
    instance.inFlightPromise = null;
    if (isActiveGeneration(instance, runGen)) {
      scheduleNextTick(instance, runGen, nextDelayMs);
    } else {
      cleanupInstanceIfIdle(instance);
    }
  }
};

const bootstrapAndSchedule = async (instance, runGen) => {
  const { matchId, deps, intervalMs } = instance;
  let initialDelayMs = intervalMs;

  try {
    const [match, lastBall] = await Promise.all([
      deps.Match.findOne({ matchId }).lean(),
      deps.Ball.findOne({ matchId }).sort({ seq: -1 }).select("createdAt").lean(),
    ]);

    if (!isActiveGeneration(instance, runGen)) {
      return;
    }

    // Refuse to schedule against missing, upcoming, paused, or non-auto-cycling completed matches
    if (!match) {
      console.log(`[Simulator] Match "${matchId}" not found during bootstrap. Stopping.`);
      stopInstance(instance);
      return;
    }

    if (
      match.status === "upcoming" ||
      match.status === "paused" ||
      (match.status === "completed" && !instance.autoCycle)
    ) {
      console.log(
        `[Simulator] Match "${matchId}" has status "${match.status}" (autoCycle: ${instance.autoCycle}). Stopping.`
      );
      stopInstance(instance);
      return;
    }

    initialDelayMs = computeInitialDelayMs(
      lastBall?.createdAt,
      intervalMs,
      deps.nowFn()
    );

    if (match.status === "live") {
      // Recover any pending/failed commentary asynchronously (non-blocking)
      void deps.recoverPendingCommentary(matchId, match);
    }
  } catch (error) {
    console.error(
      `[Simulator] Restart timing check failed for "${matchId}":`,
      error.message
    );
  }

  scheduleNextTick(instance, runGen, initialDelayMs);
};

export const getActiveSimulatorCount = () => {
  let count = 0;
  for (const instance of simulators.values()) {
    if (instance.isRunning) {
      count += 1;
    }
  }
  return count;
};

/**
 * Starts simulation for a specific match inside the single-process registry.
 * Returns `true` if started, `false` if already running for this match or over cap.
 *
 * NOTE: Single-process lock only — distributed coordination (e.g. Redis)
 * is required before running multiple backend instances.
 */
export const startSimulator = (matchId = "demo", options = {}) => {
  if (typeof matchId !== "string" || matchId.trim().length === 0) {
    return false;
  }

  const normalizedMatchId = matchId.trim();
  const existing = simulators.get(normalizedMatchId);

  if (existing && existing.isRunning) {
    console.log(
      `[Simulator] Already running for "${normalizedMatchId}". Ignoring duplicate start request.`
    );
    return false;
  }

  const maxActive = getMaxActiveSimulators();
  if (getActiveSimulatorCount() >= maxActive) {
    console.log(
      `[Simulator] Active simulator limit (${maxActive}) reached. Refusing start for "${normalizedMatchId}".`
    );
    return false;
  }

  const intervalMs =
    Number.isInteger(options.intervalMs) && options.intervalMs >= MIN_INTERVAL_MS
      ? options.intervalMs
      : getConfiguredIntervalMs();

  const cycleCooldownMs =
    Number.isInteger(options.cycleCooldownMs) && options.cycleCooldownMs >= 0
      ? options.cycleCooldownMs
      : DEFAULT_CYCLE_COOLDOWN_MS;

  const instance = getOrCreateInstance(normalizedMatchId);
  instance.deps = resolveDeps(options.deps);
  instance.intervalMs = intervalMs;
  instance.cycleCooldownMs = cycleCooldownMs;
  instance.autoCycle = Boolean(options.autoCycle);
  instance.generation += 1;
  instance.isRunning = true;

  const runGen = instance.generation;
  console.log(
    `[Simulator] Starting match simulator for "${normalizedMatchId}" every ${intervalMs}ms (autoCycle: ${instance.autoCycle}).`
  );

  if (options.skipBootstrapDelay === true) {
    scheduleNextTick(instance, runGen, intervalMs);
  } else {
    void bootstrapAndSchedule(instance, runGen);
  }
  return true;
};

/**
 * Validated async starter for admin/HTTP callers.
 * Verifies match existence, persisted status === "live", no duplicate loop,
 * and active simulator cap before starting. Never alters Match.status.
 */
export const startMatchSimulator = async (matchId, options = {}) => {
  if (typeof matchId !== "string" || matchId.trim().length === 0) {
    throw createSimulatorError("INVALID_MATCH_ID", "matchId is required.", 400);
  }

  const normalizedMatchId = matchId.trim();
  const deps = resolveDeps(options.deps);

  const match = await deps.Match.findOne({ matchId: normalizedMatchId }).lean();
  if (!match) {
    throw createSimulatorError(
      "MATCH_NOT_FOUND",
      `Match not found: ${normalizedMatchId}`,
      404
    );
  }

  if (match.status !== "live") {
    throw createSimulatorError(
      "MATCH_NOT_LIVE",
      `Cannot start simulator for match "${normalizedMatchId}" with status "${match.status}". Only "live" matches can simulate.`,
      409
    );
  }

  const existing = simulators.get(normalizedMatchId);
  if (existing && existing.isRunning) {
    throw createSimulatorError(
      "SIMULATOR_ALREADY_RUNNING",
      `Simulator is already running for match "${normalizedMatchId}".`,
      409
    );
  }

  const maxActive = getMaxActiveSimulators();
  if (getActiveSimulatorCount() >= maxActive) {
    throw createSimulatorError(
      "MAX_SIMULATORS_REACHED",
      `Maximum active simulators (${maxActive}) reached.`,
      429
    );
  }

  const started = startSimulator(normalizedMatchId, {
    ...options,
    autoCycle: Boolean(options.autoCycle),
  });

  if (!started) {
    throw createSimulatorError(
      "SIMULATOR_START_FAILED",
      `Unable to start simulator for match "${normalizedMatchId}".`,
      409
    );
  }

  return getSimulatorStatus(normalizedMatchId);
};

/**
 * Stops all active simulators.
 */
export const stopAllSimulators = () => {
  let stoppedAny = false;
  for (const instance of Array.from(simulators.values())) {
    if (stopInstance(instance)) {
      stoppedAny = true;
    }
  }
  return stoppedAny;
};

/**
 * Stops a specific match's simulator, or stops all simulators when `matchId` is omitted
 * (preserves backward compatibility with graceful shutdown and existing callers).
 */
export const stopSimulator = (matchId) => {
  if (matchId === undefined || matchId === null) {
    return stopAllSimulators();
  }

  const normalizedMatchId = String(matchId).trim();
  const instance = simulators.get(normalizedMatchId);
  if (!instance) {
    return false;
  }

  return stopInstance(instance);
};

/**
 * Waits safely for an in-flight delivery tick on `matchId` to settle after stop/pause.
 */
export const waitForSimulatorIdle = async (matchId) => {
  const instance = simulators.get(String(matchId || "").trim());
  if (!instance || !instance.inFlightPromise) {
    return;
  }
  await instance.inFlightPromise;
};

const formatInstanceStatus = (instance) => ({
  isRunning: instance.isRunning,
  isTickInFlight: instance.isTickInFlight,
  matchId: instance.matchId,
  intervalMs: instance.intervalMs,
  autoCycle: instance.autoCycle,
  activeTimerCount: instance.timerId !== null ? 1 : 0,
});

export const getSimulatorStatus = (matchId) => {
  if (typeof matchId === "string" && matchId.trim().length > 0) {
    const normalizedMatchId = matchId.trim();
    const instance = simulators.get(normalizedMatchId);
    if (!instance) {
      return {
        isRunning: false,
        isTickInFlight: false,
        matchId: normalizedMatchId,
        intervalMs: DEFAULT_INTERVAL_MS,
        autoCycle: false,
        activeTimerCount: 0,
      };
    }
    return formatInstanceStatus(instance);
  }

  const activeInstances = Array.from(simulators.values()).filter(
    (inst) => inst.isRunning || inst.isTickInFlight || inst.timerId !== null
  );

  if (activeInstances.length === 0) {
    return {
      isRunning: false,
      isTickInFlight: false,
      matchId: null,
      intervalMs: DEFAULT_INTERVAL_MS,
      autoCycle: false,
      activeTimerCount: 0,
    };
  }

  if (activeInstances.length === 1) {
    return formatInstanceStatus(activeInstances[0]);
  }

  return {
    isRunning: activeInstances.some((i) => i.isRunning),
    isTickInFlight: activeInstances.some((i) => i.isTickInFlight),
    matchId: activeInstances[0].matchId,
    intervalMs: activeInstances[0].intervalMs,
    autoCycle: activeInstances[0].autoCycle,
    activeTimerCount: activeInstances.filter((i) => i.timerId !== null).length,
    activeCount: activeInstances.filter((i) => i.isRunning).length,
  };
};

export const getAllSimulatorStatuses = () =>
  Array.from(simulators.values()).map(formatInstanceStatus);

/**
 * Executes exactly ONE delivery for a live match without creating a recurring timer.
 * - Reuses existing generateDelivery, recordDelivery, broadcastBall,
 *   queueBallCommentary, settleOver, and lifecycle handlers.
 * - Rejects missing (404), non-live (409), or concurrently stepping/ticking (409) matches.
 * - Never auto-cycles a completed match.
 */
export const stepMatchDelivery = async (matchId, options = {}) => {
  if (typeof matchId !== "string" || matchId.trim().length === 0) {
    throw createSimulatorError("INVALID_MATCH_ID", "matchId is required.", 400);
  }

  const normalizedMatchId = matchId.trim();
  const deps = resolveDeps(options.deps);
  const instance = getOrCreateInstance(normalizedMatchId);

  if (instance.isTickInFlight) {
    cleanupInstanceIfIdle(instance);
    throw createSimulatorError(
      "STEP_IN_PROGRESS",
      `A delivery operation is already in progress for match "${normalizedMatchId}".`,
      409
    );
  }

  instance.isTickInFlight = true;
  if (!instance.deps) {
    instance.deps = deps;
  }

  const stepTask = (async () => {
    const currentMatch = await deps.Match.findOne({
      matchId: normalizedMatchId,
    }).lean();

    if (!currentMatch) {
      throw createSimulatorError(
        "MATCH_NOT_FOUND",
        `Match not found: ${normalizedMatchId}`,
        404
      );
    }

    if (currentMatch.status !== "live") {
      throw createSimulatorError(
        "MATCH_NOT_LIVE",
        `Cannot simulate a delivery for match "${normalizedMatchId}" with status "${currentMatch.status}". Only "live" matches can simulate.`,
        409
      );
    }

    if (deps.isInningsComplete(currentMatch)) {
      await settleFinalOverSafely(deps, normalizedMatchId, currentMatch);

      if (currentMatch.currentInnings === 1) {
        const res = await deps.transitionToNextInnings(normalizedMatchId);
        if (res?.transitioned) {
          deps.broadcastMatchUpdate(normalizedMatchId, res.match);
        }
        return {
          ball: null,
          match: res.match,
          transitioned: Boolean(res?.transitioned),
          completed: false,
          simulator: formatInstanceStatus(instance),
        };
      }

      const res = await deps.completeMatch(normalizedMatchId);
      if (res?.completed) {
        deps.broadcastMatchUpdate(normalizedMatchId, res.match);
        stopInstance(instance);
      }
      return {
        ball: null,
        match: res.match,
        transitioned: false,
        completed: Boolean(res?.completed),
        simulator: formatInstanceStatus(instance),
      };
    }

    const delivery = options.delivery ?? deps.generateDelivery();
    const idempotencyKey =
      options.idempotencyKey || `step-${normalizedMatchId}-${crypto.randomUUID()}`;

    // Recheck persisted match status immediately before recordDelivery()
    const recheckMatch = await deps.Match.findOne({
      matchId: normalizedMatchId,
    }).lean();
    if (!recheckMatch) {
      throw createSimulatorError(
        "MATCH_NOT_FOUND",
        `Match not found: ${normalizedMatchId}`,
        404
      );
    }
    if (recheckMatch.status !== "live") {
      throw createSimulatorError(
        "MATCH_NOT_LIVE",
        `Cannot simulate a delivery for match "${normalizedMatchId}" with status "${recheckMatch.status}". Only "live" matches can simulate.`,
        409
      );
    }

    const result = await deps.recordDelivery(normalizedMatchId, delivery, {
      idempotencyKey,
    });

    if (result.replayed === false) {
      deps.broadcastBall(normalizedMatchId, result.ball);
      deps.queueBallCommentary(normalizedMatchId, result.ball, result.match);

      if (result.ball.isLegalDelivery && result.ball.ballInOver === 6) {
        try {
          await deps.settleOver(
            normalizedMatchId,
            result.ball.innings,
            result.ball.over,
            normalizeCycle(result.ball)
          );
        } catch (settlementError) {
          console.error(
            `[Simulator] Prediction settlement failed on step for ${normalizedMatchId} over=${result.ball.over}:`,
            settlementError.message
          );
        }
      }
    }

    let finalMatch = result.match;
    let transitioned = false;
    let completed = false;

    if (finalMatch && deps.isInningsComplete(finalMatch)) {
      await settleFinalOverSafely(deps, normalizedMatchId, finalMatch);

      if (finalMatch.currentInnings === 1) {
        const res = await deps.transitionToNextInnings(normalizedMatchId);
        if (res?.transitioned) {
          finalMatch = res.match;
          transitioned = true;
          deps.broadcastMatchUpdate(normalizedMatchId, finalMatch);
        }
      } else {
        const res = await deps.completeMatch(normalizedMatchId);
        if (res?.completed) {
          finalMatch = res.match;
          completed = true;
          deps.broadcastMatchUpdate(normalizedMatchId, finalMatch);
          stopInstance(instance);
        }
      }
    }

    return {
      ball: result.ball,
      match: finalMatch,
      runRate: result.runRate,
      overs: result.overs,
      replayed: result.replayed,
      transitioned,
      completed,
      simulator: formatInstanceStatus(instance),
    };
  })();

  instance.inFlightPromise = stepTask.then(
    () => undefined,
    () => undefined
  );

  try {
    return await stepTask;
  } finally {
    instance.isTickInFlight = false;
    instance.inFlightPromise = null;
    cleanupInstanceIfIdle(instance);
  }
};
