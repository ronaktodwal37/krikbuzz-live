import Match from "../models/Match.js";
import Ball from "../models/Ball.js";
import ChatMessage from "../models/ChatMessage.js";
import {
  moderateMessage,
  answerMatchQuestion,
} from "./geminiService.js";
import { broadcastChatMessage } from "./websocketService.js";
import { normalizeCycle, buildCycleFilter } from "../utils/cycle.js";

const RATE_LIMIT_MAX_MESSAGES = 5;
const RATE_LIMIT_WINDOW_MS = 10000;
const RATE_LIMIT_MAX_KEYS = 10000;
const RATE_LIMIT_CLEANUP_INTERVAL_MS = 60 * 1000;
const RECENT_BALLS_LIMIT = 18;
const CHAT_HISTORY_LIMIT = 50;

// Per-user single-process sliding window state:
// Map<userKey, { timestamps: number[], inFlight: number }>
const userRateLimits = new Map();

const createServiceError = (code, message, statusCode, extra = {}) => {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  Object.assign(error, extra);
  return error;
};

/**
 * Removes expired timestamps (> 10s old) and deletes entries ONLY when both
 * `timestamps.length === 0` AND `inFlight === 0`.
 * Never deletes active reservations or unexpired quota history.
 */
export const pruneExpiredChatRateLimits = (now = Date.now()) => {
  const cutoff = now - RATE_LIMIT_WINDOW_MS;
  for (const [userKey, entry] of userRateLimits) {
    if (entry.timestamps.length > 0) {
      entry.timestamps = entry.timestamps.filter((ts) => ts > cutoff);
    }
    if (entry.timestamps.length === 0 && entry.inFlight === 0) {
      userRateLimits.delete(userKey);
    }
  }
};

// Periodic sweep so idle entries from one-off users do not accumulate indefinitely.
// unref() guarantees the timer never keeps the Node.js process alive.
const chatRateLimitCleanupTimer = setInterval(() => {
  pruneExpiredChatRateLimits(Date.now());
}, RATE_LIMIT_CLEANUP_INTERVAL_MS);
if (typeof chatRateLimitCleanupTimer.unref === "function") {
  chatRateLimitCleanupTimer.unref();
}

const getRateEntry = (userKey, now, { enforceCapacity = false } = {}) => {
  let entry = userRateLimits.get(userKey);
  if (!entry) {
    if (enforceCapacity && userRateLimits.size >= RATE_LIMIT_MAX_KEYS) {
      pruneExpiredChatRateLimits(now);
      if (userRateLimits.size >= RATE_LIMIT_MAX_KEYS) {
        // Fail safely without evicting active reservations or unexpired quota history
        throw createServiceError(
          "RATE_LIMIT_CAPACITY_EXCEEDED",
          "Chat is temporarily busy. Please try again in a moment.",
          503,
          { retryAfterSeconds: Math.max(1, Math.ceil(RATE_LIMIT_WINDOW_MS / 1000)) }
        );
      }
    }

    entry = { timestamps: [], inFlight: 0 };
    userRateLimits.set(userKey, entry);
    return entry;
  }

  const cutoff = now - RATE_LIMIT_WINDOW_MS;
  if (entry.timestamps.length > 0) {
    entry.timestamps = entry.timestamps.filter((ts) => ts > cutoff);
  }

  return entry;
};

const cleanupRateEntry = (userKey, entry) => {
  if (entry.timestamps.length === 0 && entry.inFlight === 0) {
    userRateLimits.delete(userKey);
  }
};

/**
 * Synchronously checks and reserves a single rate-limit slot.
 * Because there is no await inside this function, concurrent requests within
 * a single Node.js process cannot exceed the 5-message / 10-second limit.
 * Rejected messages and AI/DB failures release the slot without recording a timestamp.
 */
const reserveRateLimitSlot = (userId) => {
  const userKey = userId.toString();
  const now = Date.now();
  const entry = getRateEntry(userKey, now, { enforceCapacity: true });

  if (entry.timestamps.length + entry.inFlight >= RATE_LIMIT_MAX_MESSAGES) {
    const oldestTs = entry.timestamps[0];
    const retryAfterSeconds = oldestTs
      ? Math.max(1, Math.ceil((oldestTs + RATE_LIMIT_WINDOW_MS - now) / 1000))
      : 1;

    cleanupRateEntry(userKey, entry);

    throw createServiceError(
      "RATE_LIMITED",
      `Rate limit exceeded. Maximum ${RATE_LIMIT_MAX_MESSAGES} messages per ${RATE_LIMIT_WINDOW_MS / 1000} seconds.`,
      429,
      { retryAfterSeconds }
    );
  }

  entry.inFlight += 1;

  return {
    userKey,
    settled: false,
  };
};

const commitRateLimitSlot = (reservation) => {
  if (!reservation || reservation.settled) {
    return;
  }
  reservation.settled = true;

  const now = Date.now();
  const entry = getRateEntry(reservation.userKey, now);
  entry.inFlight = Math.max(0, entry.inFlight - 1);
  entry.timestamps.push(now);
};

const releaseRateLimitSlot = (reservation) => {
  if (!reservation || reservation.settled) {
    return;
  }
  reservation.settled = true;

  const now = Date.now();
  const entry = getRateEntry(reservation.userKey, now);
  entry.inFlight = Math.max(0, entry.inFlight - 1);
  cleanupRateEntry(reservation.userKey, entry);
};

/**
 * Posts a moderated fan chat message.
 * Only successfully moderated and persisted messages consume rate-limit quota.
 */
export const postChatMessage = async ({ matchId, userId, userName, text }) => {
  const matchExists = await Match.exists({ matchId });
  if (!matchExists) {
    throw createServiceError("MATCH_NOT_FOUND", "Match not found.", 404);
  }

  const reservation = reserveRateLimitSlot(userId);

  try {
    const moderation = await moderateMessage(text);

    if (!moderation.allowed) {
      releaseRateLimitSlot(reservation);
      throw createServiceError(
        "MESSAGE_REJECTED",
        "Message rejected by moderation.",
        422,
        {
          category: moderation.category,
          reason: moderation.reason,
        }
      );
    }

    const message = await ChatMessage.create({
      matchId,
      userId,
      text,
    });

    // Consume quota ONLY after moderation passes AND DB persistence succeeds
    commitRateLimitSlot(reservation);

    const publicMessage = {
      id: message._id.toString(),
      matchId: message.matchId,
      text: message.text,
      user: {
        name: userName,
      },
      createdAt: message.createdAt,
    };

    // Broadcast strictly after persistence; never fail HTTP 201 if WS delivery errors
    try {
      broadcastChatMessage(matchId, publicMessage);
    } catch (wsError) {
      console.error("[Chat] WebSocket broadcast failed:", wsError.message);
    }

    return publicMessage;
  } catch (error) {
    releaseRateLimitSlot(reservation);
    throw error;
  }
};

/**
 * Returns the latest 50 approved chat messages for a match in chronological order,
 * exposing only safe public user info (user.name).
 */
export const getChatMessages = async (matchId) => {
  const matchExists = await Match.exists({ matchId });
  if (!matchExists) {
    throw createServiceError("MATCH_NOT_FOUND", "Match not found.", 404);
  }

  const latestMessages = await ChatMessage.find({ matchId })
    .sort({ createdAt: -1, _id: -1 })
    .limit(CHAT_HISTORY_LIMIT)
    .populate({ path: "userId", select: "name" })
    .select("matchId userId text createdAt")
    .lean();

  return latestMessages.reverse().map((msg) => ({
    id: msg._id.toString(),
    matchId: msg.matchId,
    text: msg.text,
    user: {
      name: msg.userId?.name || "Unknown User",
    },
    createdAt: msg.createdAt,
  }));
};

const formatOvers = (legalBalls) =>
  `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;

const calculateRunRate = (totalRuns, legalBalls) =>
  legalBalls === 0 ? 0 : Number((totalRuns / (legalBalls / 6)).toFixed(2));

const buildMatchContext = async (match) => {
  const cycle = normalizeCycle(match);
  const innings = match.currentInnings;

  const ballsInInnings = await Ball.find({
    matchId: match.matchId,
    ...buildCycleFilter(cycle),
    innings,
  })
    .sort({ seq: 1 })
    .select(
      "seq over ballInOver batterRuns extras extraType totalRuns isWicket wicketType isLegalDelivery commentary"
    )
    .lean();

  const stats = {
    totalDeliveries: ballsInInnings.length,
    legalBalls: 0,
    illegalDeliveries: 0,
    dotBalls: 0,
    fours: 0,
    sixes: 0,
    extrasTotal: 0,
    extrasByType: {
      wide: 0,
      "no-ball": 0,
      bye: 0,
      "leg-bye": 0,
    },
    wicketsByType: {},
  };

  for (const ball of ballsInInnings) {
    if (ball.isLegalDelivery) {
      stats.legalBalls += 1;
    } else {
      stats.illegalDeliveries += 1;
    }

    if (ball.totalRuns === 0 && ball.isLegalDelivery) {
      stats.dotBalls += 1;
    }

    if (ball.batterRuns === 4) {
      stats.fours += 1;
    } else if (ball.batterRuns === 6) {
      stats.sixes += 1;
    }

    stats.extrasTotal += ball.extras;
    if (ball.extraType !== "none" && ball.extraType in stats.extrasByType) {
      stats.extrasByType[ball.extraType] += ball.extras;
    }

    if (ball.isWicket && ball.wicketType) {
      stats.wicketsByType[ball.wicketType] =
        (stats.wicketsByType[ball.wicketType] || 0) + 1;
    }
  }

  const recentBalls = ballsInInnings.slice(-RECENT_BALLS_LIMIT).map((b) => ({
    seq: b.seq,
    over: b.over,
    ballInOver: b.ballInOver,
    batterRuns: b.batterRuns,
    extras: b.extras,
    extraType: b.extraType,
    totalRuns: b.totalRuns,
    isWicket: b.isWicket,
    wicketType: b.wicketType ?? null,
    isLegalDelivery: b.isLegalDelivery,
    commentary: b.commentary ?? "",
  }));

  return {
    match: {
      matchId: match.matchId,
      teamA: match.teamA,
      teamB: match.teamB,
      status: match.status,
      currentInnings: match.currentInnings,
      battingTeam: match.battingTeam,
      bowlingTeam: match.bowlingTeam,
      totalRuns: match.totalRuns,
      wickets: match.wickets,
      legalBalls: match.legalBalls,
      overs: formatOvers(match.legalBalls),
      runRate: calculateRunRate(match.totalRuns, match.legalBalls),
    },
    stats,
    recentBalls,
  };
};

/**
 * Answers a question about a match using strictly verified MongoDB data.
 */
export const askMatch = async ({ matchId, question }) => {
  const match = await Match.findOne({ matchId }).lean();
  if (!match) {
    throw createServiceError("MATCH_NOT_FOUND", "Match not found.", 404);
  }

  const context = await buildMatchContext(match);
  const answer = await answerMatchQuestion({
    ...context,
    question,
  });

  return { answer };
};

/**
 * Helper for clearing in-memory rate limits in isolated test suites.
 */
export const resetChatRateLimits = () => {
  userRateLimits.clear();
};

export const getChatRateLimitSize = () => userRateLimits.size;
