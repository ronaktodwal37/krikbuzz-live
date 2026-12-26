import { isIP } from "node:net";

const DEFAULT_DEV_ORIGIN = "http://localhost:5173";
const NON_NEGATIVE_INT_PATTERN = /^\d+$/;
const MAX_TRUST_PROXY_HOPS = 5;

/**
 * Returns the exact single allowed frontend origin for CORS and WebSocket Origin checks.
 * - Normalizes whitespace and strips trailing slashes.
 * - Never returns a wildcard "*".
 * - In production, never silently falls back to localhost.
 */
export const getAllowedClientOrigin = () => {
  const raw = process.env.CLIENT_URL;
  const trimmed = typeof raw === "string" ? raw.trim().replace(/\/+$/, "") : "";

  if (trimmed === "*") {
    return null;
  }

  if (trimmed.length > 0) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return null;
      }
      return parsed.origin;
    } catch {
      return null;
    }
  }

  if (process.env.NODE_ENV === "production") {
    return null;
  }

  return DEFAULT_DEV_ORIGIN;
};

/**
 * Validates an HTTP/WebSocket Origin header using exact string comparison.
 * Never uses substring or prefix matching.
 *
 * Missing Origin headers are handled deliberately by the caller:
 * - Browser cross-origin requests always send Origin.
 * - Non-browser clients (curl, CLI scripts, health checks) typically omit Origin.
 */
export const isExactAllowedOrigin = (originHeader, allowedOrigin) => {
  if (!allowedOrigin || typeof originHeader !== "string") {
    return false;
  }

  const normalized = originHeader.trim().replace(/\/+$/, "");
  return normalized === allowedOrigin;
};

/**
 * Normalizes IPv4-mapped IPv6 socket addresses (e.g. "::ffff:127.0.0.1" -> "127.0.0.1").
 * Does NOT read arbitrary client-supplied X-Forwarded-For headers.
 */
export const normalizeIp = (rawIp) => {
  if (typeof rawIp !== "string" || rawIp.trim().length === 0) {
    return "unknown";
  }

  const ip = rawIp.trim();
  if (ip.startsWith("::ffff:")) {
    return ip.slice(7);
  }
  return ip;
};

/**
 * Parses TRUST_PROXY_HOPS strictly as an integer in range 0..MAX_TRUST_PROXY_HOPS (5).
 * Defaults to 0 when missing, above 5, or invalid (rejects "true", "*", negatives, decimals, etc.).
 */
export const getTrustProxyHops = (rawValue = process.env.TRUST_PROXY_HOPS) => {
  if (typeof rawValue === "number") {
    return Number.isSafeInteger(rawValue) &&
      rawValue >= 0 &&
      rawValue <= MAX_TRUST_PROXY_HOPS
      ? rawValue
      : 0;
  }

  if (typeof rawValue !== "string") {
    return 0;
  }

  const trimmed = rawValue.trim();
  if (!NON_NEGATIVE_INT_PATTERN.test(trimmed)) {
    return 0;
  }

  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) &&
    parsed >= 0 &&
    parsed <= MAX_TRUST_PROXY_HOPS
    ? parsed
    : 0;
};

/**
 * Extracts a trustworthy client IP for non-Express requests (e.g. WebSocket upgrade):
 * - When hops === 0: returns socket remoteAddress only (ignores X-Forwarded-For).
 * - When hops > 0: reads the entry `hops` positions from the right of X-Forwarded-For
 *   (ignoring client-prepended leftmost spoofed values), validates it with net.isIP(),
 *   and falls back safely to socket remoteAddress when missing, short, or malformed.
 */
export const getTrustedSocketIp = (req, trustProxyHops = getTrustProxyHops()) => {
  const socketIp = normalizeIp(req?.socket?.remoteAddress || "");
  const hops = getTrustProxyHops(trustProxyHops);

  if (hops === 0) {
    return socketIp;
  }

  const rawHeader = req?.headers?.["x-forwarded-for"];
  const headerValue = Array.isArray(rawHeader)
    ? rawHeader.join(",")
    : typeof rawHeader === "string"
      ? rawHeader
      : "";

  if (!headerValue.trim()) {
    return socketIp;
  }

  const chain = headerValue
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);

  if (chain.length < hops) {
    return socketIp;
  }

  const candidate = normalizeIp(chain[chain.length - hops]);
  if (isIP(candidate) === 0) {
    return socketIp;
  }

  return candidate;
};

/**
 * Returns the trustworthy client IP derived from Express's req.ip / socket address.
 * Express ignores X-Forwarded-For unless "trust proxy" is explicitly configured.
 */
export const getTrustedClientIp = (req) =>
  normalizeIp(req?.ip || req?.socket?.remoteAddress || "");
