export const PREDICTION_BUCKETS = ["0-5", "6-10", "11+"];

/**
 * Formats overs from legal deliveries only.
 * Examples: 0 -> "0.0", 20 -> "3.2", 120 -> "20.0".
 */
export const formatOvers = (legalBalls) => {
  if (typeof legalBalls !== "number" || !Number.isFinite(legalBalls) || legalBalls <= 0) {
    return "0.0";
  }

  const wholeBalls = Math.floor(legalBalls);
  const completedOvers = Math.floor(wholeBalls / 6);
  const ballsInOver = wholeBalls % 6;
  return `${completedOvers}.${ballsInOver}`;
};

/**
 * Calculates and formats current run rate: totalRuns / (legalBalls / 6).
 * Safely returns "0.00" when legalBalls is 0.
 */
export const formatRunRate = (totalRuns, legalBalls) => {
  if (
    typeof totalRuns !== "number" ||
    !Number.isFinite(totalRuns) ||
    typeof legalBalls !== "number" ||
    !Number.isFinite(legalBalls) ||
    legalBalls <= 0
  ) {
    return "0.00";
  }

  return (totalRuns / (legalBalls / 6)).toFixed(2);
};

/**
 * Returns the zero-indexed current over matching the backend scoring convention.
 */
export const getCurrentOver = (legalBalls) => {
  if (typeof legalBalls !== "number" || !Number.isFinite(legalBalls) || legalBalls <= 0) {
    return 0;
  }

  return Math.floor(Math.floor(legalBalls) / 6);
};

/**
 * Converts a zero-indexed backend over number to a human-readable 1-based number.
 */
export const formatOverDisplay = (zeroIndexedOver) => {
  if (typeof zeroIndexedOver !== "number" || !Number.isFinite(zeroIndexedOver) || zeroIndexedOver < 0) {
    return 1;
  }

  return Math.floor(zeroIndexedOver) + 1;
};

/**
 * Formats a ball's delivery position in standard cricket notation (e.g., "0.1", "3.6").
 */
export const formatBallPosition = (ball) => {
  if (!ball || typeof ball.over !== "number" || typeof ball.ballInOver !== "number") {
    return "-";
  }

  return `${ball.over}.${ball.ballInOver}`;
};

/**
 * Returns a compact display chip label for a delivery.
 */
export const formatBallLabel = (ball) => {
  if (!ball) {
    return "-";
  }

  if (ball.isWicket) {
    return "W";
  }

  if (ball.extraType === "wide") {
    return ball.extras > 1 ? `Wd+${ball.extras}` : "Wd";
  }

  if (ball.extraType === "no-ball") {
    return ball.batterRuns > 0 ? `Nb+${ball.batterRuns}` : "Nb";
  }

  if (ball.extraType === "bye") {
    return `B${ball.extras}`;
  }

  if (ball.extraType === "leg-bye") {
    return `Lb${ball.extras}`;
  }

  if (ball.totalRuns === 0) {
    return "•";
  }

  return String(ball.batterRuns ?? ball.totalRuns ?? 0);
};

/**
 * Maps total runs in a completed over to the backend prediction bucket.
 */
export const getBucketForRuns = (totalRuns) => {
  if (typeof totalRuns !== "number" || !Number.isFinite(totalRuns) || totalRuns <= 5) {
    return "0-5";
  }

  if (totalRuns <= 10) {
    return "6-10";
  }

  return "11+";
};

/**
 * Checks whether a zero-indexed over is locked for predictions using the
 * same rule as predictionService.js (locked once its first legal ball is bowled).
 */
export const isOverLocked = (match, zeroIndexedOver) => {
  if (!match || match.status !== "live") {
    return true;
  }

  const legalBalls = Number.isInteger(match.legalBalls) ? match.legalBalls : 0;
  const currentOver = getCurrentOver(legalBalls);
  const legalBallsInCurrentOver = legalBalls % 6;

  return (
    zeroIndexedOver < currentOver ||
    (zeroIndexedOver === currentOver && legalBallsInCurrentOver > 0)
  );
};

/**
 * Derives a human-readable match result string for a completed match.
 * Returns null if the match is not completed.
 */
export const deriveMatchResult = (match) => {
  if (!match || match.status !== "completed") {
    return null;
  }

  const battingTeam = match.battingTeam || match.teamB || "Batting team";
  const bowlingTeam = match.bowlingTeam || match.teamA || "Bowling team";

  if (Number.isInteger(match.target) && match.target > 0) {
    const firstInningsTotal = match.target - 1;

    if (match.totalRuns >= match.target) {
      const wicketsRemaining = Math.max(0, 10 - (match.wickets ?? 0));
      return `${battingTeam} won by ${wicketsRemaining} wicket${wicketsRemaining === 1 ? "" : "s"}`;
    }

    if (match.totalRuns === firstInningsTotal) {
      return "Match tied";
    }

    const runsMargin = firstInningsTotal - match.totalRuns;
    return `${bowlingTeam} won by ${runsMargin} run${runsMargin === 1 ? "" : "s"}`;
  }

  return "Match completed";
};
