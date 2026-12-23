import Match from "../models/Match.js";

export const DEMO_MATCH_ID = "demo";

const DEMO_MATCH_DEFAULTS = {
  matchId: DEMO_MATCH_ID,
  teamA: "India",
  teamB: "Australia",
  status: "live",
  currentInnings: 1,
  battingTeam: "India",
  bowlingTeam: "Australia",
  totalRuns: 0,
  wickets: 0,
  legalBalls: 0,
};

/**
 * Creates the default "demo" match only if it does not already exist.
 * Never deletes, resets, or restarts an existing match (including completed ones).
 */
export const initializeDemoMatch = async () => {
  const existing = await Match.findOne({ matchId: DEMO_MATCH_ID });

  if (existing) {
    console.log(
      `Demo match "${DEMO_MATCH_ID}" already exists (status: ${existing.status}, score: ${existing.totalRuns}/${existing.wickets}, legalBalls: ${existing.legalBalls}). Preserving existing state.`
    );
    return existing;
  }

  try {
    const match = await Match.create(DEMO_MATCH_DEFAULTS);
    console.log(
      `Initialized demo match "${match.matchId}": ${match.teamA} vs ${match.teamB} (${match.status}).`
    );
    return match;
  } catch (error) {
    // Handle concurrent startup duplicate-key race safely
    if (error?.code === 11000) {
      const raced = await Match.findOne({ matchId: DEMO_MATCH_ID });
      if (raced) {
        console.log(
          `Demo match "${DEMO_MATCH_ID}" was initialized concurrently. Preserving existing state.`
        );
        return raced;
      }
    }
    throw error;
  }
};
