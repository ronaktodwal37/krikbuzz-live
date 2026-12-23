import crypto from "node:crypto";
import Match from "../models/Match.js";
import { recordDelivery } from "./deliveryService.js";
import {
  broadcastBall,
  broadcastMatchUpdate,
} from "./websocketService.js";
import { settleOver } from "./predictionService.js";
import { queueBallCommentary } from "./commentaryService.js";
import {
  isInningsComplete,
  transitionToNextInnings,
  completeMatch,
} from "./matchLifecycleService.js";

const DEFAULT_INTERVAL_MS = 3000;
const WICKET_TYPES = ["bowled", "caught", "lbw", "run-out", "stumped"];

let isRunning = false;
let timerId = null;
let activeMatchId = null;
let activeIntervalMs = DEFAULT_INTERVAL_MS;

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

const scheduleNextTick = () => {
  if (!isRunning) {
    return;
  }

  timerId = setTimeout(runTick, activeIntervalMs);
};

const shouldStopForError = (error) => {
  if (error?.code === "MATCH_NOT_LIVE" || error?.code === "MATCH_NOT_FOUND") {
    return true;
  }

  if (typeof error?.message === "string" && /10 wickets/i.test(error.message)) {
    return true;
  }

  return false;
};

const handleMatchLifecycle = async (matchId, match) => {
  if (!match || match.status !== "live") {
    console.log(
      `[Simulator] Match "${matchId}" is not live (status: ${match?.status ?? "missing"}). Stopping simulator.`
    );
    stopSimulator();
    return "stopped";
  }

  if (!isInningsComplete(match)) {
    return "continue";
  }

  if (match.currentInnings === 1) {
    const res = await transitionToNextInnings(matchId);
    if (res.transitioned) {
      broadcastMatchUpdate(matchId, res.match);
      console.log(
        `[Simulator] Match "${matchId}" transitioned to innings 2: ${res.match.battingTeam} chasing ${res.match.target}.`
      );
    }
    return "transitioned";
  }

  const res = await completeMatch(matchId);
  if (res.completed) {
    broadcastMatchUpdate(matchId, res.match);
    console.log(
      `[Simulator] Match "${matchId}" completed (score: ${res.match.totalRuns}/${res.match.wickets}, target: ${res.match.target ?? "n/a"}). Stopping simulator.`
    );
  }
  stopSimulator();
  return "completed";
};

const runTick = async () => {
  // Clear handle immediately so only one timer is ever tracked
  timerId = null;

  if (!isRunning || !activeMatchId) {
    return;
  }

  const matchId = activeMatchId;

  try {
    // Check lifecycle before bowling (handles stuck 1st-innings demo or completed match on restart)
    const currentMatch = await Match.findOne({ matchId }).lean();
    const preCheck = await handleMatchLifecycle(matchId, currentMatch);
    if (preCheck === "stopped" || preCheck === "completed") {
      return;
    }

    const delivery = generateRandomDelivery();
    const idempotencyKey = `sim-${matchId}-${crypto.randomUUID()}`;
    const result = await recordDelivery(matchId, delivery, { idempotencyKey });

    // Broadcast strictly after commit and never for replayed deliveries
    if (result.replayed === false) {
      broadcastBall(matchId, result.ball);
      // Fire-and-forget async AI commentary (never delays persistence, broadcast, or next tick)
      queueBallCommentary(matchId, result.ball, result.match);
      console.log(
        `[Simulator] ${matchId} inn=${result.ball.innings} seq=${result.ball.seq} over=${result.overs} score=${result.match.totalRuns}/${result.match.wickets} (${result.ball.extraType}, +${result.ball.totalRuns})`
      );

      // Settle predictions only after the 6th legal delivery commits (isolated by innings)
      if (result.ball.isLegalDelivery && result.ball.ballInOver === 6) {
        try {
          const settlement = await settleOver(
            matchId,
            result.ball.innings,
            result.ball.over
          );
          if (settlement.settledCount > 0) {
            console.log(
              `[Simulator] Settled ${matchId} innings=${result.ball.innings} over=${result.ball.over}: ${settlement.settledCount} prediction(s), runs=${settlement.totalRuns}, bucket=${settlement.actualBucket}`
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

    const postCheck = await handleMatchLifecycle(matchId, result.match);
    if (postCheck === "stopped" || postCheck === "completed") {
      return;
    }
  } catch (error) {
    if (shouldStopForError(error)) {
      console.log(
        `[Simulator] Stopping simulation for "${matchId}": ${error.message}`
      );
      stopSimulator();
      return;
    }

    console.error(
      `[Simulator] Error recording delivery for "${matchId}":`,
      error.message
    );
  }

  scheduleNextTick();
};

export const startSimulator = (matchId = "demo", options = {}) => {
  if (isRunning) {
    console.log(
      `[Simulator] Already running for "${activeMatchId}". Ignoring duplicate start request.`
    );
    return false;
  }

  const intervalMs =
    Number.isInteger(options.intervalMs) && options.intervalMs >= 500
      ? options.intervalMs
      : DEFAULT_INTERVAL_MS;

  activeMatchId = matchId;
  activeIntervalMs = intervalMs;
  isRunning = true;

  console.log(
    `[Simulator] Starting match simulator for "${matchId}" every ${intervalMs}ms.`
  );
  scheduleNextTick();
  return true;
};

export const stopSimulator = () => {
  const wasRunning = isRunning || timerId !== null;
  isRunning = false;

  if (timerId !== null) {
    clearTimeout(timerId);
    timerId = null;
  }

  activeMatchId = null;

  if (wasRunning) {
    console.log("[Simulator] Stopped.");
  }
  return wasRunning;
};

export const getSimulatorStatus = () => ({
  isRunning,
  matchId: activeMatchId,
  intervalMs: activeIntervalMs,
  activeTimerCount: timerId !== null ? 1 : 0,
});
