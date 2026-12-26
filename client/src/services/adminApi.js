import { apiRequest } from "../api/client.js";

const encodeMatchId = (matchId) =>
  encodeURIComponent(String(matchId ?? "").trim());

/**
 * Fetches paginated admin match listing with optional status filter.
 * Returns { matches, pagination, activeSimulators, maxActiveSimulators }.
 */
export const getAdminMatches = ({ status = "", page = 1, limit = 50 } = {}) => {
  const params = new URLSearchParams();
  if (status) {
    params.set("status", status);
  }
  if (Number.isInteger(page) && page >= 1) {
    params.set("page", String(page));
  }
  if (Number.isInteger(limit) && limit >= 1 && limit <= 100) {
    params.set("limit", String(limit));
  }

  const query = params.toString();
  const path = query ? `/api/admin/matches?${query}` : "/api/admin/matches";
  return apiRequest(path, { method: "GET", auth: true });
};

/**
 * Fetches detailed admin view of a single match.
 * Returns { match, archives, simulator }.
 */
export const getAdminMatchDetails = (matchId) =>
  apiRequest(`/api/admin/matches/${encodeMatchId(matchId)}`, {
    method: "GET",
    auth: true,
  });

/**
 * Strictly read-only fetch of a complete reconstructed historical scorecard
 * for an archived cycle (`{ archive, result, playerStatsSupported, playerStatsNote,
 * inningsSummaries, overByOver, fallOfWickets, balls }`).
 */
export const getAdminArchivedCycle = (matchId, cycle) =>
  apiRequest(
    `/api/admin/matches/${encodeMatchId(matchId)}/cycles/${encodeURIComponent(String(cycle))}`,
    {
      method: "GET",
      auth: true,
    }
  );

/**
 * Creates a new upcoming match.
 * Strictly sends only allowed fields — matchId, status, batting order, score,
 * and createdBy are managed exclusively by the server.
 */
export const createAdminMatch = ({
  teamA,
  teamB,
  teamAShort,
  teamBShort,
  totalOvers,
  tossWinner,
  tossDecision,
}) => {
  const body = {
    teamA,
    teamB,
    totalOvers,
  };

  if (teamAShort) {
    body.teamAShort = teamAShort;
  }
  if (teamBShort) {
    body.teamBShort = teamBShort;
  }
  if (tossWinner && tossDecision) {
    body.tossWinner = tossWinner;
    body.tossDecision = tossDecision;
  }

  return apiRequest("/api/admin/matches", {
    method: "POST",
    auth: true,
    body,
  });
};

export const startAdminMatch = (matchId, payload = {}) =>
  apiRequest(`/api/admin/matches/${encodeMatchId(matchId)}/start`, {
    method: "POST",
    auth: true,
    body: payload,
  });

export const pauseAdminMatch = (matchId) =>
  apiRequest(`/api/admin/matches/${encodeMatchId(matchId)}/pause`, {
    method: "POST",
    auth: true,
  });

export const resumeAdminMatch = (matchId, payload = {}) =>
  apiRequest(`/api/admin/matches/${encodeMatchId(matchId)}/resume`, {
    method: "POST",
    auth: true,
    body: payload,
  });

export const completeAdminMatch = (matchId, payload = {}) =>
  apiRequest(`/api/admin/matches/${encodeMatchId(matchId)}/complete`, {
    method: "POST",
    auth: true,
    body: payload,
  });

export const startNextCycleAdminMatch = (matchId) =>
  apiRequest(`/api/admin/matches/${encodeMatchId(matchId)}/next-cycle`, {
    method: "POST",
    auth: true,
  });

/**
 * Invokes the mandatory admin-only simulate endpoint.
 * Supported actions: "step" (single delivery) or "start" (continuous backend simulator).
 */
export const simulateMatchAction = (matchId, payload) =>
  apiRequest(`/api/matches/${encodeMatchId(matchId)}/simulate`, {
    method: "POST",
    auth: true,
    body: payload,
  });

/**
 * Formats user-friendly error messages for admin API responses without
 * exposing internal details or tokens.
 */
export const formatAdminApiError = (error, fallback = "Operation failed.") => {
  if (!error) {
    return fallback;
  }

  const status = error.status ?? 0;
  if (status === 401) {
    return "Your session has expired. Please log in again.";
  }
  if (status === 403) {
    return "Access denied. Administrator privileges are required.";
  }
  if (status === 404) {
    return error.message || "The requested match could not be found.";
  }
  if (status === 409) {
    return `${error.message || "Match state changed."} Refreshing latest details.`;
  }
  if (status === 429) {
    if (error.retryAfter) {
      return `${error.message || "Rate limit reached."} Please wait ${error.retryAfter} second${error.retryAfter === 1 ? "" : "s"}.`;
    }
    return error.message || "Rate limit reached. Please wait a moment and try again.";
  }
  if (status >= 500) {
    return "A server error occurred. Please try again shortly.";
  }
  if (error.isNetworkError) {
    return "Unable to reach the server. Please check your connection and try again.";
  }

  return error.message || fallback;
};
