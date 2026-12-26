import { useCallback, useEffect, useState } from "react";
import { getLeaderboard } from "../api/matchApi.js";

const getRankTone = (rank) => {
  if (rank === 1) return "rank-gold";
  if (rank === 2) return "rank-silver";
  if (rank === 3) return "rank-bronze";
  return "";
};

export const Leaderboard = ({ matchId, refreshKey = 0 }) => {
  const [entries, setEntries] = useState([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");

  const fetchStandings = useCallback(
    async ({ isManual = false } = {}) => {
      if (!matchId) return;

      if (isManual) {
        setRefreshing(true);
      }

      try {
        const data = await getLeaderboard(matchId);
        const list = Array.isArray(data?.leaderboard) ? data.leaderboard : [];
        setEntries(list);
        setError("");
      } catch (err) {
        setError(err?.message || "Failed to load leaderboard.");
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [matchId]
  );

  useEffect(() => {
    if (!matchId) return undefined;

    let cancelled = false;

    const load = async () => {
      try {
        const data = await getLeaderboard(matchId);
        if (cancelled) return;
        setEntries(Array.isArray(data?.leaderboard) ? data.leaderboard : []);
        setError("");
      } catch (err) {
        if (cancelled) return;
        setError(err?.message || "Failed to load leaderboard.");
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [matchId, refreshKey]);

  return (
    <section
      id="leaderboard-section"
      className="panel-card"
      aria-label="Prediction leaderboard"
    >
      <div className="panel-header">
        <div>
          <h2 className="panel-title">Leaderboard</h2>
          <p className="panel-subtitle">Settled prediction points</p>
        </div>
        <button
          type="button"
          className="btn btn-outline btn-sm"
          onClick={() => void fetchStandings({ isManual: true })}
          disabled={loading || refreshing || !matchId}
        >
          {refreshing ? "Refreshing..." : "Refresh"}
        </button>
      </div>

      {loading ? (
        <div className="panel-state" aria-live="polite">
          <div className="spinner" aria-hidden="true" />
          <p className="status-text">Loading standings...</p>
        </div>
      ) : error ? (
        <div className="panel-state" role="alert">
          <p className="error-text">{error}</p>
          <button
            type="button"
            className="btn btn-outline btn-sm"
            onClick={() => void fetchStandings({ isManual: true })}
          >
            Try again
          </button>
        </div>
      ) : entries.length === 0 ? (
        <div className="panel-state">
          <p className="status-text">
            No settled predictions yet. Standings update once predicted overs
            complete 6 legal deliveries.
          </p>
        </div>
      ) : (
        <div className="leaderboard-table-wrap">
          <table className="leaderboard-table">
            <thead>
              <tr>
                <th scope="col" className="col-rank">
                  Rank
                </th>
                <th scope="col">Fan</th>
                <th scope="col" className="col-points">
                  Points
                </th>
              </tr>
            </thead>
            <tbody>
              {entries.map((entry) => (
                <tr key={`${entry.rank}-${entry.name}`}>
                  <td className="col-rank">
                    <span className={`rank-badge ${getRankTone(entry.rank)}`}>
                      {entry.rank}
                    </span>
                  </td>
                  <td className="leaderboard-name">{entry.name}</td>
                  <td className="col-points">
                    <strong>{entry.points}</strong>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
};
