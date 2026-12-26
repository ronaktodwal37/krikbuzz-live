export const TOSS_DECISIONS = ["bat", "bowl"];

const createTossError = (field, message) => {
  const error = new Error(message);
  error.code = "INVALID_TOSS";
  error.field = field;
  return error;
};

/**
 * Pure helper that validates optional toss configuration and derives canonical
 * first/second batting teams using case-insensitive matching while preserving
 * the original display names of teamA and teamB.
 *
 * - Both tossWinner and tossDecision omitted -> default order (teamA bats first).
 * - tossWinner chooses "bat" -> tossWinner bats first.
 * - tossWinner chooses "bowl" -> opposing team bats first.
 */
export const resolveBattingOrder = ({
  teamA,
  teamB,
  tossWinner = null,
  tossDecision = null,
} = {}) => {
  const cleanTeamA = typeof teamA === "string" ? teamA.trim() : "";
  const cleanTeamB = typeof teamB === "string" ? teamB.trim() : "";

  if (!cleanTeamA || !cleanTeamB) {
    throw createTossError("teamA", "teamA and teamB are required");
  }

  if (cleanTeamA.toLowerCase() === cleanTeamB.toLowerCase()) {
    throw createTossError("teamB", "teamA and teamB must be different teams");
  }

  const rawWinner =
    typeof tossWinner === "string" ? tossWinner.trim() : tossWinner ?? "";
  const rawDecision =
    typeof tossDecision === "string"
      ? tossDecision.trim().toLowerCase()
      : tossDecision ?? "";

  const hasWinner = rawWinner !== "";
  const hasDecision = rawDecision !== "";

  if (!hasWinner && !hasDecision) {
    return {
      tossWinner: null,
      tossDecision: null,
      firstBattingTeam: cleanTeamA,
      secondBattingTeam: cleanTeamB,
    };
  }

  if (!hasWinner) {
    throw createTossError(
      "tossWinner",
      "tossWinner is required when tossDecision is provided"
    );
  }

  if (!hasDecision) {
    throw createTossError(
      "tossDecision",
      "tossDecision is required when tossWinner is provided"
    );
  }

  if (!TOSS_DECISIONS.includes(rawDecision)) {
    throw createTossError(
      "tossDecision",
      'tossDecision must be either "bat" or "bowl"'
    );
  }

  const normalizedWinner = rawWinner.toLowerCase();
  let canonicalWinner = null;
  let otherTeam = null;

  if (normalizedWinner === cleanTeamA.toLowerCase()) {
    canonicalWinner = cleanTeamA;
    otherTeam = cleanTeamB;
  } else if (normalizedWinner === cleanTeamB.toLowerCase()) {
    canonicalWinner = cleanTeamB;
    otherTeam = cleanTeamA;
  } else {
    throw createTossError(
      "tossWinner",
      "tossWinner must match either teamA or teamB"
    );
  }

  const firstBattingTeam =
    rawDecision === "bat" ? canonicalWinner : otherTeam;
  const secondBattingTeam =
    rawDecision === "bat" ? otherTeam : canonicalWinner;

  return {
    tossWinner: canonicalWinner,
    tossDecision: rawDecision,
    firstBattingTeam,
    secondBattingTeam,
  };
};
