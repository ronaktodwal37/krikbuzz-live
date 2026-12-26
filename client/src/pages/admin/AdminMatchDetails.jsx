import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  getAdminMatchDetails,
  startNextCycleAdminMatch,
  formatAdminApiError,
} from "../../services/adminApi.js";
import { getMatchBalls } from "../../api/matchApi.js";
import {
  deriveMatchResult,
  formatOvers,
  formatRunRate,
} from "../../utils/cricket.js";
import {
  applyCommentaryUpdate,
  deriveLiveScoreboardTotals,
  filterBallsForCycle,
  getLastSeq,
  isBallInCycle,
  mergeBall,
  mergeBalls,
  normalizeMatchCycle,
} from "../../utils/ballState.js";
import { useMatchSocket } from "../../hooks/useMatchSocket.js";
import { useAuth } from "../../context/AuthContext.jsx";
import {
  canShowNextCycleControl,
  isDemoAdmin,
  isDemoMatch,
} from "../../utils/roles.js";
import { MatchStatusBadge } from "../../components/admin/MatchStatusBadge.jsx";
import { MatchLifecycleActions } from "../../components/admin/MatchLifecycleActions.jsx";
import { ArchivedCyclesPanel } from "../../components/admin/ArchivedCyclesPanel.jsx";
import { ConnectionStatus } from "../../components/ConnectionStatus.jsx";
import { BallFeed } from "../../components/BallFeed.jsx";

const formatDateTime = (iso) => {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString();
};

export const AdminMatchDetails = ({ matchId, onNavigate }) => {
  const { user } = useAuth();
  const demoAdmin = isDemoAdmin(user);
  const [match, setMatch] = useState(null);
  const [archives, setArchives] = useState([]);
  const [simulator, setSimulator] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [errorStatus, setErrorStatus] = useState(null);

  const [balls, setBalls] = useState([]);
  const [ballsLoading, setBallsLoading] = useState(true);
  const [ballsError, setBallsError] = useState("");
  const [historyReady, setHistoryReady] = useState(false);
  const [ballsAttempt, setBallsAttempt] = useState(0);
  const [nextCycleBusy, setNextCycleBusy] = useState(false);
  const [nextCycleError, setNextCycleError] = useState("");
  const [nextCycleFeedback, setNextCycleFeedback] = useState("");

  const matchRef = useRef(null);
  const activeCycleRef = useRef(null);
  const ballsRequestSeqRef = useRef(0);

  useEffect(() => {
    matchRef.current = match;
  }, [match]);

  const applyCycleTransition = useCallback((nextMatch) => {
    if (!nextMatch) return false;
    const nextCycle = normalizeMatchCycle(nextMatch);
    const prevCycle = activeCycleRef.current;

    if (prevCycle === null) {
      activeCycleRef.current = nextCycle;
      return false;
    }

    if (nextCycle > prevCycle) {
      activeCycleRef.current = nextCycle;
      // Invalidate in-flight history requests and clear previous-cycle deliveries/commentary
      ballsRequestSeqRef.current += 1;
      setBalls([]);
      setBallsError("");
      setBallsLoading(true);
      setBallsAttempt((n) => n + 1);
      return true;
    }

    return false;
  }, []);

  const loadDetails = useCallback(
    async ({ isRefresh = false } = {}) => {
      if (!matchId) return;
      if (isRefresh) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }

      try {
        const data = await getAdminMatchDetails(matchId);
        const nextMatch = data?.match ?? null;
        if (nextMatch) {
          const nextCycle = normalizeMatchCycle(nextMatch);
          if (
            activeCycleRef.current !== null &&
            nextCycle < activeCycleRef.current
          ) {
            return;
          }
          applyCycleTransition(nextMatch);
          matchRef.current = nextMatch;
        }
        setMatch(nextMatch);
        setArchives(Array.isArray(data?.archives) ? data.archives : []);
        setSimulator(data?.simulator ?? null);
        setError("");
        setErrorStatus(null);
      } catch (err) {
        setError(formatAdminApiError(err, "Unable to load match details."));
        setErrorStatus(err?.status ?? 0);
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [matchId, applyCycleTransition]
  );

  useEffect(() => {
    if (!matchId) return undefined;

    let cancelled = false;

    const load = async () => {
      try {
        const data = await getAdminMatchDetails(matchId);
        if (cancelled) return;
        const nextMatch = data?.match ?? null;
        if (nextMatch) {
          const nextCycle = normalizeMatchCycle(nextMatch);
          if (
            activeCycleRef.current !== null &&
            nextCycle < activeCycleRef.current
          ) {
            return;
          }
          applyCycleTransition(nextMatch);
          matchRef.current = nextMatch;
        }
        setMatch(nextMatch);
        setArchives(Array.isArray(data?.archives) ? data.archives : []);
        setSimulator(data?.simulator ?? null);
        setError("");
        setErrorStatus(null);
      } catch (err) {
        if (cancelled) return;
        setError(formatAdminApiError(err, "Unable to load match details."));
        setErrorStatus(err?.status ?? 0);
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
  }, [matchId, applyCycleTransition]);

  // Fetch initial (or new-cycle) persisted ball history before opening the WebSocket stream
  useEffect(() => {
    if (!matchId) return undefined;

    let cancelled = false;
    const reqMatchId = matchId;
    const reqCycle = normalizeMatchCycle(activeCycleRef.current ?? 1);
    const reqId = ballsRequestSeqRef.current + 1;
    ballsRequestSeqRef.current = reqId;

    const loadBalls = async () => {
      try {
        const data = await getMatchBalls(reqMatchId, 0);
        if (
          cancelled ||
          reqId !== ballsRequestSeqRef.current ||
          (activeCycleRef.current !== null &&
            activeCycleRef.current !== reqCycle)
        ) {
          return;
        }
        const fetched = Array.isArray(data?.balls) ? data.balls : [];
        const cycleBalls = filterBallsForCycle(fetched, reqCycle);
        setBalls((prev) =>
          mergeBalls(filterBallsForCycle(prev, reqCycle), cycleBalls)
        );
        setBallsError("");
      } catch (err) {
        if (cancelled || reqId !== ballsRequestSeqRef.current) return;
        setBallsError(err?.message || "Failed to load ball-by-ball history.");
      } finally {
        if (!cancelled && reqId === ballsRequestSeqRef.current) {
          setBallsLoading(false);
          setHistoryReady(true);
        }
      }
    };

    void loadBalls();
    return () => {
      cancelled = true;
    };
  }, [matchId, ballsAttempt]);

  const handleRetryBalls = () => {
    setBallsLoading(true);
    setBallsError("");
    setBallsAttempt((n) => n + 1);
  };

  const handleBall = useCallback((incomingBall) => {
    if (!incomingBall || typeof incomingBall.seq !== "number") return;
    if (
      activeCycleRef.current !== null &&
      Number.isInteger(incomingBall.cycle) &&
      incomingBall.cycle < activeCycleRef.current
    ) {
      return;
    }
    setBalls((prev) => mergeBall(prev, incomingBall));
  }, []);

  const handleCommentary = useCallback((seq, commentary) => {
    setBalls((prev) => applyCommentaryUpdate(prev, seq, commentary));
  }, []);

  const handleMatchUpdate = useCallback(
    (updatedMatch) => {
      if (!updatedMatch || updatedMatch.matchId !== matchId) return;

      const prevMatch = matchRef.current;
      const nextCycle = normalizeMatchCycle(updatedMatch);
      if (activeCycleRef.current !== null && nextCycle < activeCycleRef.current) {
        return;
      }

      const cycleChanged = applyCycleTransition(updatedMatch);
      const statusOrInningsChanged =
        !prevMatch ||
        updatedMatch.status !== prevMatch.status ||
        updatedMatch.currentInnings !== prevMatch.currentInnings ||
        cycleChanged;

      const merged = prevMatch ? { ...prevMatch, ...updatedMatch } : updatedMatch;
      matchRef.current = merged;
      setMatch(merged);

      if (statusOrInningsChanged) {
        void loadDetails({ isRefresh: true });
      }
    },
    [matchId, loadDetails, applyCycleTransition]
  );

  const handleLifecycleUpdated = useCallback(
    (data) => {
      const responseMatch = data?.match;
      if (responseMatch && responseMatch.matchId === matchId) {
        const nextCycle = normalizeMatchCycle(responseMatch);
        if (
          activeCycleRef.current === null ||
          nextCycle >= activeCycleRef.current
        ) {
          applyCycleTransition(responseMatch);
          matchRef.current = matchRef.current
            ? { ...matchRef.current, ...responseMatch }
            : responseMatch;
          setMatch(matchRef.current);
        }
      }

      if (data?.ball) {
        const activeCycle = activeCycleRef.current ?? normalizeMatchCycle(matchRef.current);
        if (isBallInCycle(data.ball, activeCycle)) {
          setBalls((prev) => mergeBall(prev, data.ball));
        }
      }

      void loadDetails({ isRefresh: true });
    },
    [matchId, loadDetails, applyCycleTransition]
  );

  const handleNextCycle = async () => {
    if (!match || nextCycleBusy) return;
    if (
      match.status !== "completed" ||
      String(match.matchId).toLowerCase() === "demo"
    ) {
      return;
    }

    const currentCycle = normalizeMatchCycle(match);
    const confirmed = window.confirm(
      `Start Cycle ${currentCycle + 1} for "${match.teamA} vs ${match.teamB}"?\n\n` +
        `This archives Cycle ${currentCycle}, preserves all historical deliveries and predictions, ` +
        `and resets the live match to 1st innings 0/0 (0.0 ov). The simulator will remain stopped until you start it.`
    );
    if (!confirmed) return;

    setNextCycleBusy(true);
    setNextCycleError("");
    setNextCycleFeedback("");

    try {
      const data = await startNextCycleAdminMatch(match.matchId);
      handleLifecycleUpdated(data);
      setNextCycleFeedback(
        `Cycle ${data?.cycle ?? currentCycle + 1} started. Cycle ${data?.archivedCycle ?? currentCycle} has been archived.`
      );
    } catch (err) {
      setNextCycleError(
        formatAdminApiError(err, "Unable to start next cycle.")
      );
      if (err?.status === 409) {
        void loadDetails({ isRefresh: true });
      }
    } finally {
      setNextCycleBusy(false);
    }
  };

  const lastSeq = getLastSeq(balls);
  const activeCycle = match ? normalizeMatchCycle(match) : null;

  const { status: socketStatus, reconnectAttempt, reconnectNow } = useMatchSocket({
    matchId,
    initialSince: lastSeq,
    cycle: activeCycle,
    enabled: Boolean(matchId) && historyReady && Boolean(match),
    onBall: handleBall,
    onCommentary: handleCommentary,
    onMatchUpdate: handleMatchUpdate,
    onReconnect: () => {
      void loadDetails({ isRefresh: true });
    },
  });

  // Derive live scoreboard totals strictly from deduplicated current-innings balls
  const liveTotals = useMemo(
    () => deriveLiveScoreboardTotals(match, balls),
    [match, balls]
  );

  if (loading) {
    return (
      <section className="status-card dashboard-state" aria-live="polite">
        <div className="spinner" aria-hidden="true" />
        <p className="status-text">Loading match details...</p>
      </section>
    );
  }

  if (error && !match) {
    return (
      <section className="status-card dashboard-state" role="alert">
        <h1 className="state-title">
          {errorStatus === 404 ? "Match not found" : "Unable to load match"}
        </h1>
        <p className="error-text">{error}</p>
        <div className="admin-gate-actions">
          <button
            type="button"
            className="btn btn-outline"
            onClick={() => onNavigate("/admin")}
          >
            Back to Dashboard
          </button>
          {errorStatus !== 404 && (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void loadDetails()}
            >
              Try again
            </button>
          )}
        </div>
      </section>
    );
  }

  if (!match) {
    return null;
  }

  const displayMatch = {
    ...match,
    totalRuns: liveTotals.totalRuns,
    wickets: liveTotals.wickets,
    legalBalls: liveTotals.legalBalls,
  };

  const overs = formatOvers(displayMatch.legalBalls);
  const runRate = formatRunRate(displayMatch.totalRuns, displayMatch.legalBalls);
  const displayResult =
    (typeof match.result === "string" && match.result.trim().length > 0
      ? match.result.trim()
      : null) ||
    deriveMatchResult(displayMatch) ||
    "—";

  return (
    <div className="admin-page">
      <div className="admin-page-head">
        <div>
          <div className="admin-detail-badges">
            <MatchStatusBadge status={match.status} />
            {isDemoMatch(match) && (
              <span className="demo-match-badge">DEMO</span>
            )}
            {demoAdmin && (
              <span className="demo-admin-badge">DEMO ADMIN</span>
            )}
            <span className="innings-pill">Cycle {match.cycle ?? 1}</span>
            <span
              className={`sim-pill ${simulator?.isRunning ? "is-running" : "is-stopped"}`}
            >
              Simulator: {simulator?.isRunning ? "Running" : "Stopped"}
            </span>
            <ConnectionStatus
              status={socketStatus}
              reconnectAttempt={reconnectAttempt}
              onReconnect={reconnectNow}
            />
          </div>
          <h1 className="admin-page-title">
            {match.teamA} vs {match.teamB}
          </h1>
          <p className="admin-page-subtitle admin-mono">{match.matchId}</p>
        </div>

        <div className="admin-head-actions">
          <button
            type="button"
            className="btn btn-outline"
            onClick={() => void loadDetails({ isRefresh: true })}
            disabled={refreshing}
          >
            {refreshing ? "Refreshing..." : "Refresh"}
          </button>
          <button
            type="button"
            className="btn btn-outline"
            onClick={() => onNavigate("/admin")}
          >
            ← Back to Dashboard
          </button>
        </div>
      </div>

      {error && (
        <div className="form-alert" role="alert">
          {error}
        </div>
      )}

      <section className="admin-detail-grid" aria-label="Scoreboard and match metadata">
        <div className="admin-section-card">
          <h2 className="panel-title">Scoreboard</h2>
          <div className="admin-score-hero">
            <div>
              <span className="admin-stat-label">
                {match.currentInnings === 1 ? "1st Innings" : `Innings ${match.currentInnings}`} · Batting
              </span>
              <p className="admin-batting-team">
                {match.battingTeam || match.firstBattingTeam || match.teamA}
              </p>
            </div>
            <div className="admin-score-right">
              <strong className="admin-score-num">
                {displayMatch.totalRuns}/{displayMatch.wickets}
              </strong>
              <span className="admin-score-overs">
                ({overs} / {match.totalOvers ?? 20} ov)
              </span>
            </div>
          </div>

          <dl className="admin-kv-grid">
            <div>
              <dt>Run Rate</dt>
              <dd>{runRate}</dd>
            </div>
            <div>
              <dt>1st Innings</dt>
              <dd>
                {Number.isInteger(match.firstInningsScore)
                  ? match.firstInningsScore
                  : "—"}
              </dd>
            </div>
            <div>
              <dt>Target</dt>
              <dd>{Number.isInteger(match.target) ? match.target : "—"}</dd>
            </div>
            <div>
              <dt>Result</dt>
              <dd>{displayResult}</dd>
            </div>
          </dl>
        </div>

        <div className="admin-section-card">
          <h2 className="panel-title">Match Information</h2>
          <dl className="admin-kv-grid">
            <div>
              <dt>Team A</dt>
              <dd>
                {match.teamA}
                {match.teamAShort ? ` (${match.teamAShort})` : ""}
              </dd>
            </div>
            <div>
              <dt>Team B</dt>
              <dd>
                {match.teamB}
                {match.teamBShort ? ` (${match.teamBShort})` : ""}
              </dd>
            </div>
            <div>
              <dt>Toss</dt>
              <dd>
                {match.tossWinner && match.tossDecision
                  ? `${match.tossWinner} chose to ${match.tossDecision}`
                  : "Default order"}
              </dd>
            </div>
            <div>
              <dt>Total Overs</dt>
              <dd>{match.totalOvers ?? 20}</dd>
            </div>
            <div>
              <dt>1st Batting</dt>
              <dd>{match.firstBattingTeam || match.teamA}</dd>
            </div>
            <div>
              <dt>2nd Batting</dt>
              <dd>{match.secondBattingTeam || match.teamB}</dd>
            </div>
            <div>
              <dt>Created</dt>
              <dd>{formatDateTime(match.createdAt)}</dd>
            </div>
            <div>
              <dt>Started</dt>
              <dd>{formatDateTime(match.startedAt)}</dd>
            </div>
            {match.pausedAt && (
              <div>
                <dt>Paused</dt>
                <dd>{formatDateTime(match.pausedAt)}</dd>
              </div>
            )}
            {match.completedAt && (
              <div>
                <dt>Completed</dt>
                <dd>{formatDateTime(match.completedAt)}</dd>
              </div>
            )}
          </dl>
        </div>
      </section>

      <MatchLifecycleActions
        match={displayMatch}
        simulator={simulator}
        onUpdated={handleLifecycleUpdated}
        onRefresh={() => void loadDetails({ isRefresh: true })}
      />

      {canShowNextCycleControl(user, match) && (
          <section className="admin-section-card" aria-label="Next cycle rollover">
            <div className="admin-section-head">
              <div>
                <h2 className="panel-title">Cycle Rollover</h2>
                <p className="panel-subtitle">
                  Archive Cycle {normalizeMatchCycle(match)} and begin Cycle{" "}
                  {normalizeMatchCycle(match) + 1} under the same match ID. Historical balls
                  and predictions remain preserved; the simulator stays stopped until started.
                </p>
              </div>
            </div>

            {nextCycleError && (
              <div className="form-alert" role="alert">
                {nextCycleError}
              </div>
            )}

            {nextCycleFeedback && (
              <div className="form-success" role="status">
                {nextCycleFeedback}
              </div>
            )}

            <div className="lifecycle-btn-row">
              <button
                type="button"
                className="btn btn-primary"
                disabled={nextCycleBusy}
                onClick={() => void handleNextCycle()}
              >
                {nextCycleBusy
                  ? "Starting Next Cycle..."
                  : `Start Next Cycle (Cycle ${normalizeMatchCycle(match) + 1})`}
              </button>
            </div>
          </section>
        )}

      <BallFeed
        balls={balls}
        loading={ballsLoading}
        error={ballsError}
        onRetry={handleRetryBalls}
      />

      {archives.length > 0 && (
        <ArchivedCyclesPanel
          key={`archives-${match.matchId}`}
          matchId={match.matchId}
          archives={archives}
        />
      )}
    </div>
  );
};
