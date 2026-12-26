import {
  deriveMatchResult,
  formatOvers,
  formatRunRate,
} from "../utils/cricket.js";
import { isDemoMatch } from "../utils/roles.js";
import { ConnectionStatus } from "./ConnectionStatus.jsx";

const STATUS_LABELS = {
  live: "Live",
  paused: "Paused",
  completed: "Completed",
  upcoming: "Upcoming",
};

export const Scoreboard = ({
  match,
  socketStatus,
  reconnectAttempt,
  onReconnect,
}) => {
  if (!match) {
    return null;
  }

  const isLive = match.status === "live";
  const isCompleted = match.status === "completed";
  const statusLabel = STATUS_LABELS[match.status] || match.status;

  const battingTeam = match.battingTeam || match.teamA;
  const bowlingTeam = match.bowlingTeam || match.teamB;
  const overs = formatOvers(match.legalBalls);
  const runRate = formatRunRate(match.totalRuns, match.legalBalls);
  const result = deriveMatchResult(match);

  const hasFirstInnings =
    match.currentInnings >= 2 && Number.isInteger(match.firstInningsScore);
  const hasTarget = Number.isInteger(match.target) && match.target > 0;
  const runsNeeded = hasTarget ? Math.max(0, match.target - match.totalRuns) : null;
  const wicketsLeft = Math.max(0, 10 - (match.wickets ?? 0));

  return (
    <section className="scoreboard-card" aria-label="Match scoreboard">
      <div className="scoreboard-top">
        <div className="scoreboard-meta">
          <span className={`match-status-badge status-${match.status}`}>
            {isLive && <span className="live-dot" aria-hidden="true" />}
            {match.status === "paused" && <span className="paused-dot" aria-hidden="true" />}
            {statusLabel}
          </span>
          {isDemoMatch(match) && (
            <span className="demo-match-badge">DEMO</span>
          )}
          <span className="innings-pill">
            {match.currentInnings === 1 ? "1st Innings" : `Innings ${match.currentInnings}`}
          </span>
          <span className="match-fixture">
            {match.teamA} vs {match.teamB}
          </span>
        </div>

        <ConnectionStatus
          status={socketStatus}
          reconnectAttempt={reconnectAttempt}
          onReconnect={onReconnect}
        />
      </div>

      <div className="scoreboard-main">
        <div className="scoreboard-scores">
          {hasFirstInnings && (
            <div className="first-innings-line">
              <span className="team-label">{bowlingTeam}</span>
              <span className="first-innings-score">
                {match.firstInningsScore}
              </span>
              <span className="innings-tag">1st innings</span>
            </div>
          )}

          <div className="active-score-row">
            <h1 className="batting-team">{battingTeam}</h1>
            <div className="score-display">
              <span className="score-value">
                {match.totalRuns}/{match.wickets}
              </span>
              <span className="score-overs">({overs} ov)</span>
            </div>
          </div>

          <p className="bowling-line">
            vs {bowlingTeam}
            {hasTarget && (
              <>
                {" "}
                · Target <strong>{match.target}</strong>
              </>
            )}
          </p>
        </div>

        <div className="scoreboard-stats">
          <div className="stat-box">
            <span className="stat-label">Overs</span>
            <span className="stat-value">{overs}</span>
          </div>
          <div className="stat-box">
            <span className="stat-label">Run Rate</span>
            <span className="stat-value">{runRate}</span>
          </div>
          <div className="stat-box">
            <span className="stat-label">
              {hasTarget ? "Target" : "Wickets"}
            </span>
            <span className="stat-value">
              {hasTarget ? match.target : `${match.wickets}/10`}
            </span>
          </div>
        </div>
      </div>

      {isCompleted && result && (
        <div className="result-banner" role="status">
          <span className="result-label">Result</span>
          <span className="result-text">{result}</span>
        </div>
      )}

      {isLive && hasTarget && runsNeeded > 0 && (
        <div className="chase-banner">
          {battingTeam} need <strong>{runsNeeded}</strong> run
          {runsNeeded === 1 ? "" : "s"} to win with{" "}
          <strong>{wicketsLeft}</strong> wicket{wicketsLeft === 1 ? "" : "s"} remaining.
        </div>
      )}

      {match.status === "upcoming" && (
        <div className="chase-banner">
          Match has not started yet. Live updates will appear here when play begins.
        </div>
      )}

      {match.status === "paused" && (
        <div className="paused-banner" role="status">
          Match paused — displaying the last persisted score until play resumes.
        </div>
      )}
    </section>
  );
};
