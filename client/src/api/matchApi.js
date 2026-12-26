import { apiRequest } from "./client.js";

const encodeMatchId = (matchId) => encodeURIComponent(String(matchId ?? "").trim());

/**
 * Fetches all matches.
 * Returns { matches }.
 */
export const getMatches = () =>
  apiRequest("/api/matches", {
    method: "GET",
    auth: false,
  });

/**
 * Fetches persisted balls for a match with seq > since (ascending).
 * Returns { balls }.
 */
export const getMatchBalls = (matchId, since = 0) => {
  const safeSince = Number.isInteger(since) && since >= 0 ? since : 0;
  return apiRequest(`/api/matches/${encodeMatchId(matchId)}/balls?since=${safeSince}`, {
    method: "GET",
    auth: false,
  });
};

/**
 * Fetches the settled prediction leaderboard for a match.
 * Returns { leaderboard }.
 */
export const getLeaderboard = (matchId) =>
  apiRequest(`/api/matches/${encodeMatchId(matchId)}/leaderboard`, {
    method: "GET",
    auth: false,
  });

/**
 * Fetches the latest 50 approved chat messages in chronological order.
 * Returns { messages }.
 */
export const getChat = (matchId) =>
  apiRequest(`/api/matches/${encodeMatchId(matchId)}/chat`, {
    method: "GET",
    auth: false,
  });

/**
 * Posts a moderated chat message (requires Bearer JWT).
 * Returns { message }.
 */
export const postChat = (matchId, text) =>
  apiRequest(`/api/matches/${encodeMatchId(matchId)}/chat`, {
    method: "POST",
    auth: true,
    body: { text },
  });

/**
 * Asks the grounded AI match assistant a question (requires Bearer JWT).
 * Returns { answer }.
 */
export const askMatch = (matchId, question) =>
  apiRequest(`/api/matches/${encodeMatchId(matchId)}/ask`, {
    method: "POST",
    auth: true,
    body: { question },
  });

/**
 * Submits a prediction for an unlocked over (requires Bearer JWT).
 * Payload: { innings, over, bucket } where `over` is zero-indexed.
 * Returns { prediction }.
 */
export const submitPrediction = (matchId, payload) =>
  apiRequest(`/api/matches/${encodeMatchId(matchId)}/predictions`, {
    method: "POST",
    auth: true,
    body: payload,
  });
