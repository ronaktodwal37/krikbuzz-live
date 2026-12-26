import { useCallback, useEffect, useRef, useState } from "react";
import {
  getAdminArchivedCycle,
  formatAdminApiError,
} from "../../services/adminApi.js";
import { formatOvers } from "../../utils/cricket.js";
import { InningsSummary } from "../InningsSummary.jsx";
import { BallFeed } from "../BallFeed.jsx";

const formatDateTime = (iso) => {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString();
};

const makeCacheKey = (matchId, cycle) => `${matchId}:${cycle}`;

const buildArchiveMatchMeta = (archive) => ({
  matchId: archive.matchId,
  cycle: archive.cycle,
  teamA: archive.teamA,
  teamB: archive.teamB,
  currentInnings: 2,
  battingTeam: archive.battingTeam || archive.teamB,
  bowlingTeam: archive.bowlingTeam || archive.teamA,
  firstInningsScore: archive.firstInningsScore ?? null,
  target: archive.target ?? null,
  totalRuns: archive.secondInningsRuns ?? 0,
  wickets: archive.secondInningsWickets ?? 0,
  legalBalls: archive.secondInningsLegalBalls ?? 0,
  status: "completed",
});

export const ArchivedCyclesPanel = ({ matchId, archives }) => {
  const [expanded, setExpanded] = useState({});
  const [cacheData, setCacheData] = useState({});
  const [loadingMap, setLoadingMap] = useState({});
  const [errorMap, setErrorMap] = useState({});

  const cacheRef = useRef({});
  const inFlightRef = useRef(new Set());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const fetchCycleDetails = useCallback(
    async (cycle, { force = false } = {}) => {
      const key = makeCacheKey(matchId, cycle);
      if (!force && cacheRef.current[key]) {
        return;
      }
      if (inFlightRef.current.has(key)) {
        return;
      }

      inFlightRef.current.add(key);
      setLoadingMap((prev) => ({ ...prev, [key]: true }));
      setErrorMap((prev) => {
        if (!prev[key]) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });

      try {
        const data = await getAdminArchivedCycle(matchId, cycle);
        if (!mountedRef.current) return;
        cacheRef.current[key] = data;
        setCacheData((prev) => ({ ...prev, [key]: data }));
      } catch (err) {
        if (!mountedRef.current) return;
        setErrorMap((prev) => ({
          ...prev,
          [key]: formatAdminApiError(
            err,
            `Unable to load archived Cycle ${cycle} scorecard.`
          ),
        }));
      } finally {
        inFlightRef.current.delete(key);
        if (mountedRef.current) {
          setLoadingMap((prev) => ({ ...prev, [key]: false }));
        }
      }
    },
    [matchId]
  );

  const toggleCycle = (cycle) => {
    const nextOpen = !expanded[cycle];
    setExpanded((prev) => ({ ...prev, [cycle]: nextOpen }));
    if (nextOpen) {
      void fetchCycleDetails(cycle);
    }
  };

  if (!Array.isArray(archives) || archives.length === 0) {
    return null;
  }

  return (
    <section className="admin-section-card" aria-label="Archived match cycles">
      <div>
        <h2 className="panel-title">Archived Cycles</h2>
        <p className="panel-subtitle">
          Historical completed cycle snapshots preserved separately from the active cycle.
          Expand any cycle to view its reconstructed innings summaries, over breakdown,
          extras, fall of wickets, and ball-by-ball feed.
        </p>
      </div>

      <div className="admin-archive-list">
        {archives.map((item) => {
          const cycle = item.cycle;
          const key = makeCacheKey(matchId, cycle);
          const isOpen = Boolean(expanded[cycle]);
          const isLoading = Boolean(loadingMap[key]);
          const error = errorMap[key] || "";
          const detail = cacheData[key] || null;
          const panelId = `archive-panel-${matchId}-${cycle}`;

          const inn1Overs = Array.isArray(detail?.overByOver)
            ? detail.overByOver.filter((o) => o.innings === 1)
            : [];
          const inn2Overs = Array.isArray(detail?.overByOver)
            ? detail.overByOver.filter((o) => o.innings === 2)
            : [];
          const overGroups = [
            { innings: 1, rows: inn1Overs },
            { innings: 2, rows: inn2Overs },
          ].filter((g) => g.rows.length > 0);

          const fallOfWickets = Array.isArray(detail?.fallOfWickets)
            ? detail.fallOfWickets
            : [];
          const inningsSummaries = Array.isArray(detail?.inningsSummaries)
            ? detail.inningsSummaries
            : [];
          const balls = Array.isArray(detail?.balls) ? detail.balls : [];

          return (
            <article key={cycle} className="admin-archive-item">
              <button
                type="button"
                className="admin-archive-toggle"
                aria-expanded={isOpen}
                aria-controls={panelId}
                onClick={() => toggleCycle(cycle)}
              >
                <div className="admin-archive-toggle-main">
                  <div className="admin-archive-head">
                    <strong>Cycle {cycle}</strong>
                    <span className="admin-match-id">
                      {formatDateTime(item.completedAt)}
                    </span>
                  </div>
                  <p className="admin-archive-meta">
                    1st Inn: {item.firstInningsScore ?? "—"} · Target:{" "}
                    {item.target ?? "—"} · 2nd Inn: {item.secondInningsRuns}/
                    {item.secondInningsWickets} (
                    {formatOvers(item.secondInningsLegalBalls)} ov)
                  </p>
                </div>
                <span className="admin-archive-chevron" aria-hidden="true">
                  {isOpen ? "Hide ▲" : "Scorecard ▼"}
                </span>
              </button>

              {isOpen && (
                <div id={panelId} className="admin-archive-body">
                  {isLoading && !detail && (
                    <div className="archive-state" aria-live="polite">
                      <div className="spinner" aria-hidden="true" />
                      <p className="status-text">
                        Loading Cycle {cycle} historical scorecard...
                      </p>
                    </div>
                  )}

                  {error && !detail && (
                    <div className="form-alert" role="alert">
                      <p style={{ margin: "0 0 8px" }}>{error}</p>
                      <button
                        type="button"
                        className="btn btn-outline"
                        onClick={() => void fetchCycleDetails(cycle, { force: true })}
                      >
                        Retry
                      </button>
                    </div>
                  )}

                  {detail && (
                    <div className="archive-detail-stack">
                      {detail.result && (
                        <div className="result-banner" role="status">
                          <span className="result-label">Cycle {cycle} Result</span>
                          <span className="result-text">{detail.result}</span>
                        </div>
                      )}

                      <p className="panel-notice" role="note">
                        {detail.playerStatsNote ||
                          "Player-wise batting and bowling scorecards are not currently supported because the schema records team and delivery-level data only."}
                      </p>

                      {balls.length === 0 ? (
                        <div className="archive-state">
                          <p className="status-text">
                            No persisted ball-by-ball deliveries were found for Cycle{" "}
                            {cycle}. Showing archived summary totals only.
                          </p>
                        </div>
                      ) : (
                        <>
                          <InningsSummary
                            match={buildArchiveMatchMeta(detail.archive || item)}
                            balls={balls}
                            loading={false}
                          />

                          <div className="archive-subsection">
                            <h3 className="archive-subtitle">Extras Breakdown</h3>
                            <div className="archive-table-wrap">
                              <table className="archive-table">
                                <thead>
                                  <tr>
                                    <th>Innings</th>
                                    <th>Team</th>
                                    <th>Total</th>
                                    <th>Wides</th>
                                    <th>No-balls</th>
                                    <th>Byes</th>
                                    <th>Leg-byes</th>
                                    <th>Dots</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {inningsSummaries.map((inn) => (
                                    <tr key={inn.innings}>
                                      <td>Inn {inn.innings}</td>
                                      <td>{inn.teamName}</td>
                                      <td>
                                        <strong>{inn.extras?.total ?? 0}</strong>
                                      </td>
                                      <td>{inn.extras?.wides ?? 0}</td>
                                      <td>{inn.extras?.noBalls ?? 0}</td>
                                      <td>{inn.extras?.byes ?? 0}</td>
                                      <td>{inn.extras?.legByes ?? 0}</td>
                                      <td>{inn.dotBalls ?? 0}</td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          </div>

                          {overGroups.length > 0 && (
                            <div className="archive-subsection">
                              <h3 className="archive-subtitle">Over-by-Over Breakdown</h3>
                              <div className="archive-over-groups">
                                {overGroups.map((group) => (
                                  <div key={group.innings} className="archive-over-group">
                                    <h4 className="archive-group-title">
                                      Innings {group.innings}
                                    </h4>
                                    <div className="archive-table-wrap">
                                      <table className="archive-table">
                                        <thead>
                                          <tr>
                                            <th>Over</th>
                                            <th>Runs</th>
                                            <th>Wkts</th>
                                            <th>Extras</th>
                                            <th>4s</th>
                                            <th>6s</th>
                                            <th>Score</th>
                                          </tr>
                                        </thead>
                                        <tbody>
                                          {group.rows.map((row) => (
                                            <tr key={`${row.innings}-${row.over}`}>
                                              <td>Over {row.overNumber}</td>
                                              <td>
                                                <strong>{row.runs}</strong>
                                              </td>
                                              <td>{row.wickets}</td>
                                              <td>{row.extras}</td>
                                              <td>{row.fours}</td>
                                              <td>{row.sixes}</td>
                                              <td>
                                                {row.runningRuns}/{row.runningWickets}
                                              </td>
                                            </tr>
                                          ))}
                                        </tbody>
                                      </table>
                                    </div>
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}

                          <div className="archive-subsection">
                            <h3 className="archive-subtitle">Fall of Wickets</h3>
                            {fallOfWickets.length === 0 ? (
                              <p className="status-text">
                                No wickets fell in Cycle {cycle}.
                              </p>
                            ) : (
                              <div className="archive-fow-list">
                                {fallOfWickets.map((w) => (
                                  <span
                                    key={`${w.innings}-${w.seq}`}
                                    className="archive-fow-chip"
                                  >
                                    <strong>
                                      {w.wicketNumber}-{w.score}
                                    </strong>{" "}
                                    (Inn {w.innings}, {w.position}
                                    {w.wicketType ? `, ${w.wicketType}` : ""})
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>

                          <div className="archive-subsection">
                            <BallFeed
                              balls={balls}
                              loading={false}
                              error=""
                            />
                          </div>
                        </>
                      )}
                    </div>
                  )}
                </div>
              )}
            </article>
          );
        })}
      </div>
    </section>
  );
};
