import { getTrustedClientIp } from "../utils/security.js";

const DEFAULT_MAX_KEYS = 10000;

/**
 * Creates a bounded, in-memory sliding-window rate-limiting middleware.
 *
 * NOTE: This store is single-process only. Before scaling to multiple backend
 * instances, replace it with a distributed store (e.g. Redis).
 */
export const createRateLimiter = ({
  windowMs,
  max,
  keyPrefix = "rl",
  keyGenerator = (req) => getTrustedClientIp(req),
  message = "Too many requests. Please try again later.",
  maxKeys = DEFAULT_MAX_KEYS,
}) => {
  // Map<key, number[]> (insertion order tracks least-recently-updated keys)
  const hits = new Map();

  const pruneExpired = (now) => {
    const cutoff = now - windowMs;
    for (const [key, timestamps] of hits) {
      const fresh = timestamps.filter((ts) => ts > cutoff);
      if (fresh.length === 0) {
        hits.delete(key);
      } else if (fresh.length !== timestamps.length) {
        hits.set(key, fresh);
      }
    }
  };

  // Opportunistic periodic cleanup; unref() prevents keeping the event loop alive
  const cleanupIntervalMs = Math.min(Math.max(windowMs, 10000), 5 * 60 * 1000);
  const cleanupTimer = setInterval(() => {
    pruneExpired(Date.now());
  }, cleanupIntervalMs);
  if (typeof cleanupTimer.unref === "function") {
    cleanupTimer.unref();
  }

  return (req, res, next) => {
    const now = Date.now();
    const cutoff = now - windowMs;
    const rawKey = keyGenerator(req);
    const key = `${keyPrefix}:${rawKey || "unknown"}`;

    let timestamps = hits.get(key);
    if (timestamps) {
      timestamps = timestamps.filter((ts) => ts > cutoff);
      if (timestamps.length === 0) {
        hits.delete(key);
      }
    } else {
      timestamps = [];
    }

    if (timestamps.length >= max) {
      const oldest = timestamps[0];
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((oldest + windowMs - now) / 1000)
      );
      res.set("Retry-After", String(retryAfterSeconds));
      return res.status(429).json({ message });
    }

    // Prevent unbounded growth of stored keys under key-rotation floods
    if (!hits.has(key) && hits.size >= maxKeys) {
      pruneExpired(now);
      while (hits.size >= maxKeys) {
        const oldestKey = hits.keys().next().value;
        if (oldestKey === undefined) break;
        hits.delete(oldestKey);
      }
    }

    timestamps.push(now);
    // Refresh insertion order so active keys are not evicted first
    hits.delete(key);
    hits.set(key, timestamps);

    return next();
  };
};

// POST /api/auth/login — 10 attempts per 15 minutes per trusted IP
export const loginLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyPrefix: "auth-login-ip",
  message: "Too many login attempts. Please wait and try again.",
});

// POST /api/auth/signup — 5 attempts per 1 hour per trusted IP
export const signupLimiter = createRateLimiter({
  windowMs: 60 * 60 * 1000,
  max: 5,
  keyPrefix: "auth-signup-ip",
  message: "Too many signup attempts. Please wait and try again.",
});

// POST /api/matches/:id/chat — 30 attempts per minute per authenticated user
// Protects Gemini moderation quota from repeated 422/503 floods without blocking
// the inner 5 accepted messages / 10 seconds quota.
export const chatAttemptUserLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 30,
  keyPrefix: "chat-attempt-user",
  keyGenerator: (req) =>
    req.user?._id ? req.user._id.toString() : getTrustedClientIp(req),
  message: "Too many chat attempts. Please wait a moment before trying again.",
});

// POST /api/matches/:id/chat — 60 attempts per minute per trusted IP (shared NAT headroom)
export const chatAttemptIpLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 60,
  keyPrefix: "chat-attempt-ip",
  message: "Too many chat requests from this network. Please wait and try again.",
});

// POST /api/matches/:id/ask — 10 requests per minute per authenticated user
export const askMatchUserLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 10,
  keyPrefix: "ask-user",
  keyGenerator: (req) =>
    req.user?._id ? req.user._id.toString() : getTrustedClientIp(req),
  message: "Too many questions. Please wait a moment before asking again.",
});

// POST /api/matches/:id/ask — 20 requests per minute per trusted IP (shared NAT headroom)
export const askMatchIpLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 20,
  keyPrefix: "ask-ip",
  message: "Too many AI requests from this network. Please wait and try again.",
});

// POST /api/matches/:id/predictions — 20 requests per minute per authenticated user
export const predictionUserLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 20,
  keyPrefix: "pred-user",
  keyGenerator: (req) =>
    req.user?._id ? req.user._id.toString() : getTrustedClientIp(req),
  message: "Too many prediction requests. Please wait a moment and try again.",
});

// POST /api/matches/:id/predictions — 60 requests per minute per trusted IP
export const predictionIpLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 60,
  keyPrefix: "pred-ip",
  message: "Too many prediction requests from this network. Please wait and try again.",
});

// GET /api/matches/:id/leaderboard — 60 requests per minute per trusted IP
export const leaderboardIpLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 60,
  keyPrefix: "leaderboard-ip",
  message: "Too many leaderboard requests. Please wait a moment and try again.",
});

// Admin read endpoints (GET /api/admin/matches, GET /api/admin/matches/:id)
export const adminReadLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 60,
  keyPrefix: "admin-read",
  keyGenerator: (req) =>
    req.user?._id ? req.user._id.toString() : getTrustedClientIp(req),
  message: "Too many admin read requests. Please wait a moment.",
});

// Admin lifecycle & simulate actions (start, pause, resume, complete, simulate)
export const adminActionLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 30,
  keyPrefix: "admin-action",
  keyGenerator: (req) =>
    req.user?._id ? req.user._id.toString() : getTrustedClientIp(req),
  message: "Too many admin actions. Please wait a moment and try again.",
});

// Admin match creation (POST /api/admin/matches)
export const adminMatchCreateLimiter = createRateLimiter({
  windowMs: 60 * 60 * 1000,
  max: 20,
  keyPrefix: "admin-create-match",
  keyGenerator: (req) =>
    req.user?._id ? req.user._id.toString() : getTrustedClientIp(req),
  message: "Match creation limit reached. Please try again later.",
});
