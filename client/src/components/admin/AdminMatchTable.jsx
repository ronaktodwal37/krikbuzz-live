import { formatOvers } from "../../utils/cricket.js";
import { isDemoMatch } from "../../utils/roles.js";
import { MatchStatusBadge } from "./MatchStatusBadge.jsx";

const formatDate = (iso) => {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
};

const formatScore = (match) => {
  if (match.status === "upcoming" && match.legalBalls === 0 && match.totalRuns === 0) {
    return "Not started";
  }
  return `${match.totalRuns ?? 0}/${match.wickets ?? 0} (${formatOvers(match.legalBalls)})`;
};

export const AdminMatchTable = ({ matches = [], onOpenMatch }) => (
  <div className="admin-table-card">
    <div className="admin-table-wrap">
      <table className="admin-table">
        <thead>
          <tr>
            <th scope="col">Match</th>
            <th scope="col">Overs</th>
            <th scope="col">Status</th>
            <th scope="col">Score</th>
            <th scope="col">Innings</th>
            <th scope="col">Simulator</th>
            <th scope="col">Created</th>
            <th scope="col" className="col-action">
              Action
            </th>
          </tr>
        </thead>
        <tbody>
          {matches.map((match) => (
            <tr key={match.matchId}>
              <td data-label="Match">
                <div className="admin-match-cell">
                  <span className="admin-match-title">
                    {match.teamA} vs {match.teamB}
                    {isDemoMatch(match) && (
                      <span className="demo-match-badge">DEMO</span>
                    )}
                  </span>
                  <span className="admin-match-id">{match.matchId}</span>
                </div>
              </td>
              <td data-label="Overs">{match.totalOvers ?? 20}</td>
              <td data-label="Status">
                <MatchStatusBadge status={match.status} />
              </td>
              <td data-label="Score" className="admin-mono">
                {formatScore(match)}
              </td>
              <td data-label="Innings">
                {match.status === "upcoming" ? "—" : `Inn ${match.currentInnings ?? 1}`}
              </td>
              <td data-label="Simulator">
                <span
                  className={`sim-pill ${
                    match.simulator?.isRunning ? "is-running" : "is-stopped"
                  }`}
                >
                  {match.simulator?.isRunning ? "Running" : "Stopped"}
                </span>
              </td>
              <td data-label="Created">{formatDate(match.createdAt)}</td>
              <td data-label="Action" className="col-action">
                <button
                  type="button"
                  className="btn btn-outline btn-sm"
                  onClick={() => onOpenMatch(match.matchId)}
                >
                  Manage
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  </div>
);
