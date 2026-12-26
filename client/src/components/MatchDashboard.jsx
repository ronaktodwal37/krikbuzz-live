import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getMatches, getMatchBalls, getChat } from "../api/matchApi.js";
import {
  applyCommentaryUpdate,
  deriveLiveScoreboardTotals,
  filterBallsForCycle,
  getLastSeq,
  mergeBall,
  mergeBalls,
  normalizeMatchCycle,
} from "../utils/ballState.js";
import { mergeChatMessage, mergeChatMessages } from "../utils/chatState.js";
import { useMatchSocket } from "../hooks/useMatchSocket.js";
import { isDemoMatch } from "../utils/roles.js";
import { Scoreboard } from "./Scoreboard.jsx";
import { InningsSummary } from "./InningsSummary.jsx";
import { BallFeed } from "./BallFeed.jsx";
import { Predictions } from "./Predictions.jsx";
import { Leaderboard } from "./Leaderboard.jsx";
import { FanChat } from "./FanChat.jsx";
import { AskMatch } from "./AskMatch.jsx";

const pickDefaultMatch = (matches) => {
  if (!Array.isArray(matches) || matches.length === 0) {
    return null;
  }

  return matches.find((m) => m.matchId === "demo") || matches[0];
};

export const MatchDashboard = ({ activeSection = "home", onOpenAuth }) => {
  const [matches, setMatches] = useState([]);
  const [selectedMatchId, setSelectedMatchId] = useState(null);
  const [matchesLoading, setMatchesLoading] = useState(true);
  const [matchesError, setMatchesError] = useState("");
  const [matchesAttempt, setMatchesAttempt] = useState(0);

  const [balls, setBalls] = useState([]);
  const [ballsLoading, setBallsLoading] = useState(false);
  const [ballsError, setBallsError] = useState("");
  const [historyReady, setHistoryReady] = useState(false);
  const [ballsAttempt, setBallsAttempt] = useState(0);
  const [chatMessages, setChatMessages] = useState([]);
  const [chatLoading, setChatLoading] = useState(false);
  const [chatError, setChatError] = useState("");
  const [chatAttempt, setChatAttempt] = useState(0);
  const [leaderboardRefreshKey, setLeaderboardRefreshKey] = useState(0);
  const leaderboardTimerRef = useRef(null);
  const selectedMatchIdRef = useRef(selectedMatchId);
  const activeCycleByMatchRef = useRef(new Map());
  const ballsRequestSeqRef = useRef(0);

  const activeMatch =
    matches.find((m) => m.matchId === selectedMatchId) || null;
  const activeCycle = activeMatch ? normalizeMatchCycle(activeMatch) : 1;

  useEffect(() => {
    selectedMatchIdRef.current = selectedMatchId;
  }, [selectedMatchId]);

  const applyCycleTransition = useCallback((matchId, nextCycleRaw) => {
    if (!matchId) return false;
    const nextCycle = normalizeMatchCycle(nextCycleRaw);
    const prevCycle = activeCycleByMatchRef.current.get(matchId);

    if (prevCycle === undefined) {
      activeCycleByMatchRef.current.set(matchId, nextCycle);
      return false;
    }

    if (nextCycle > prevCycle) {
      activeCycleByMatchRef.current.set(matchId, nextCycle);
      if (selectedMatchIdRef.current === matchId) {
        // Invalidate in-flight history requests and clear previous-cycle deliveries immediately
        ballsRequestSeqRef.current += 1;
        setBalls([]);
        setBallsError("");
        setBallsLoading(true);
        setBallsAttempt((n) => n + 1);
      }
      return true;
    }

    return false;
  }, []);

  const mergeMatchesWithoutCycleRegression = (prevList, incomingList) => {
    const prevById = new Map(prevList.map((m) => [m.matchId, m]));
    return incomingList.map((incoming) => {
      const prev = prevById.get(incoming.matchId);
      if (prev && normalizeMatchCycle(incoming) < normalizeMatchCycle(prev)) {
        return prev;
      }
      return incoming;
    });
  };

  const liveTotals = useMemo(
    () => deriveLiveScoreboardTotals(activeMatch, balls),
    [activeMatch, balls]
  );

  const displayMatch = useMemo(
    () =>
      activeMatch
        ? {
            ...activeMatch,
            totalRuns: liveTotals.totalRuns,
            wickets: liveTotals.wickets,
            legalBalls: liveTotals.legalBalls,
          }
        : null,
    [activeMatch, liveTotals]
  );

  useEffect(() => {
    return () => {
      if (leaderboardTimerRef.current !== null) {
        window.clearTimeout(leaderboardTimerRef.current);
        leaderboardTimerRef.current = null;
      }
    };
  }, []);

  const scheduleLeaderboardRefresh = useCallback((delayMs = 1500) => {
    if (leaderboardTimerRef.current !== null) {
      window.clearTimeout(leaderboardTimerRef.current);
    }
    leaderboardTimerRef.current = window.setTimeout(() => {
      leaderboardTimerRef.current = null;
      setLeaderboardRefreshKey((n) => n + 1);
    }, delayMs);
  }, []);

  const refreshChat = useCallback(async (targetMatchId) => {
    if (!targetMatchId) return;
    try {
      const data = await getChat(targetMatchId);
      const list = Array.isArray(data?.messages) ? data.messages : [];
      setChatMessages((prev) => mergeChatMessages(prev, list));
      setChatError("");
    } catch (error) {
      setChatError(error?.message || "Failed to load fan chat.");
    }
  }, []);

  const refreshMatches = useCallback(async () => {
    try {
      const data = await getMatches();
      const list = Array.isArray(data?.matches) ? data.matches : [];
      const currentSelected = selectedMatchIdRef.current;

      for (const m of list) {
        applyCycleTransition(m.matchId, m.cycle);
      }

      setMatches((prev) => mergeMatchesWithoutCycleRegression(prev, list));
      setMatchesError("");
      setSelectedMatchId((prev) => {
        const nextId =
          prev && list.some((m) => m.matchId === prev)
            ? prev
            : pickDefaultMatch(list)?.matchId ?? null;
        selectedMatchIdRef.current = nextId;
        return nextId;
      });
      setLeaderboardRefreshKey((n) => n + 1);
      if (currentSelected) {
        void refreshChat(currentSelected);
      }
    } catch (error) {
      setMatchesError(error?.message || "Failed to load matches.");
    }
  }, [applyCycleTransition, refreshChat]);

  // Load initial matches list
  useEffect(() => {
    let cancelled = false;

    const load = async () => {
      try {
        const data = await getMatches();
        if (cancelled) return;
        const list = Array.isArray(data?.matches) ? data.matches : [];
        for (const m of list) {
          applyCycleTransition(m.matchId, m.cycle);
        }
        setMatches((prev) => mergeMatchesWithoutCycleRegression(prev, list));
        setMatchesError("");
        setSelectedMatchId((prev) => {
          const nextId =
            prev && list.some((m) => m.matchId === prev)
              ? prev
              : pickDefaultMatch(list)?.matchId ?? null;
          selectedMatchIdRef.current = nextId;
          return nextId;
        });
      } catch (error) {
        if (cancelled) return;
        setMatchesError(error?.message || "Failed to load matches.");
      } finally {
        if (!cancelled) {
          setMatchesLoading(false);
        }
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [matchesAttempt, applyCycleTransition]);

  // Load initial (or new-cycle) ball history whenever the selected match or cycle resets
  useEffect(() => {
    if (!selectedMatchId) {
      return undefined;
    }

    let cancelled = false;
    const reqMatchId = selectedMatchId;
    const reqCycle = normalizeMatchCycle(
      activeCycleByMatchRef.current.get(reqMatchId) ?? 1
    );
    const reqId = ballsRequestSeqRef.current + 1;
    ballsRequestSeqRef.current = reqId;

    const loadBalls = async () => {
      setBallsLoading(true);
      setBallsError("");
      try {
        const data = await getMatchBalls(reqMatchId, 0);
        if (
          cancelled ||
          reqId !== ballsRequestSeqRef.current ||
          selectedMatchIdRef.current !== reqMatchId ||
          normalizeMatchCycle(
            activeCycleByMatchRef.current.get(reqMatchId) ?? 1
          ) !== reqCycle
        ) {
          return;
        }
        const fetched = Array.isArray(data?.balls) ? data.balls : [];
        const cycleBalls = filterBallsForCycle(fetched, reqCycle);
        setBalls((prev) =>
          mergeBalls(filterBallsForCycle(prev, reqCycle), cycleBalls)
        );
        setHistoryReady(true);
      } catch (error) {
        if (
          cancelled ||
          reqId !== ballsRequestSeqRef.current ||
          selectedMatchIdRef.current !== reqMatchId
        ) {
          return;
        }
        setBallsError(error?.message || "Failed to load ball-by-ball history.");
        setHistoryReady(true);
      } finally {
        if (
          !cancelled &&
          reqId === ballsRequestSeqRef.current &&
          selectedMatchIdRef.current === reqMatchId
        ) {
          setBallsLoading(false);
        }
      }
    };

    void loadBalls();
    return () => {
      cancelled = true;
    };
  }, [selectedMatchId, ballsAttempt]);

  // Load initial chat history whenever the selected match changes
  useEffect(() => {
    if (!selectedMatchId) {
      return undefined;
    }

    let cancelled = false;

    const loadChat = async () => {
      setChatLoading(true);
      setChatError("");
      try {
        const data = await getChat(selectedMatchId);
        if (cancelled) return;
        const list = Array.isArray(data?.messages) ? data.messages : [];
        setChatMessages((prev) => mergeChatMessages(prev, list));
      } catch (error) {
        if (cancelled) return;
        setChatError(error?.message || "Failed to load fan chat.");
      } finally {
        if (!cancelled) {
          setChatLoading(false);
        }
      }
    };

    void loadChat();
    return () => {
      cancelled = true;
    };
  }, [selectedMatchId, chatAttempt]);

  const handleSelectMatch = (nextMatchId) => {
    if (nextMatchId === selectedMatchId) return;
    selectedMatchIdRef.current = nextMatchId;
    ballsRequestSeqRef.current += 1;
    setSelectedMatchId(nextMatchId);
    setBalls([]);
    setBallsError("");
    setHistoryReady(false);
    setChatMessages([]);
    setChatError("");
  };

  const handleRetryMatches = () => {
    setMatchesLoading(true);
    setMatchesError("");
    setMatchesAttempt((n) => n + 1);
  };

  const handleRetryBalls = () => {
    setBallsAttempt((n) => n + 1);
  };

  const handleRetryChat = () => {
    setChatAttempt((n) => n + 1);
  };

  const handleBall = useCallback(
    (incomingBall) => {
      if (!incomingBall || typeof incomingBall.seq !== "number") return;
      const currentCycle = normalizeMatchCycle(
        activeCycleByMatchRef.current.get(selectedMatchIdRef.current) ?? 1
      );
      if (
        Number.isInteger(incomingBall.cycle) &&
        incomingBall.cycle < currentCycle
      ) {
        return;
      }
      setBalls((prev) => mergeBall(prev, incomingBall));
      // Refresh leaderboard after the 6th legal delivery commits (allows backend settleOver to finish)
      if (incomingBall?.isLegalDelivery && incomingBall?.ballInOver === 6) {
        scheduleLeaderboardRefresh(1500);
      }
    },
    [scheduleLeaderboardRefresh]
  );

  const handleCommentary = useCallback((seq, commentary) => {
    setBalls((prev) => applyCommentaryUpdate(prev, seq, commentary));
  }, []);

  const handleMatchUpdate = useCallback(
    (updatedMatch) => {
      if (!updatedMatch?.matchId) return;
      applyCycleTransition(updatedMatch.matchId, updatedMatch.cycle);
      setMatches((prev) =>
        prev.map((m) => {
          if (m.matchId !== updatedMatch.matchId) return m;
          if (normalizeMatchCycle(updatedMatch) < normalizeMatchCycle(m)) {
            return m;
          }
          return { ...m, ...updatedMatch };
        })
      );
      setLeaderboardRefreshKey((n) => n + 1);
    },
    [applyCycleTransition]
  );

  const handleChat = useCallback(
    (incomingMessage) => {
      if (!incomingMessage || incomingMessage.matchId !== selectedMatchId) {
        return;
      }
      setChatMessages((prev) => mergeChatMessage(prev, incomingMessage));
    },
    [selectedMatchId]
  );

  const lastSeq = getLastSeq(balls);

  const { status: socketStatus, reconnectAttempt, reconnectNow } = useMatchSocket({
    matchId: selectedMatchId,
    initialSince: lastSeq,
    cycle: activeMatch ? activeCycle : null,
    enabled: Boolean(selectedMatchId) && historyReady,
    onBall: handleBall,
    onCommentary: handleCommentary,
    onMatchUpdate: handleMatchUpdate,
    onChat: handleChat,
    onReconnect: refreshMatches,
  });

  if (matchesLoading) {
    return (
      <section className="status-card dashboard-state" aria-live="polite">
        <div className="spinner" aria-hidden="true" />
        <p className="status-text">Loading match centre...</p>
      </section>
    );
  }

  if (matchesError) {
    return (
      <section className="status-card dashboard-state" role="alert">
        <h1 className="state-title">Unable to load matches</h1>
        <p className="error-text">{matchesError}</p>
        <button type="button" className="btn btn-primary" onClick={handleRetryMatches}>
          Try again
        </button>
      </section>
    );
  }

  if (!activeMatch) {
    return (
      <section className="status-card dashboard-state">
        <h1 className="state-title">No matches available</h1>
        <p className="status-text">
          Matches will appear here as soon as one is created on the backend.
        </p>
        <button type="button" className="btn btn-outline" onClick={handleRetryMatches}>
          Refresh
        </button>
      </section>
    );
  }

  return (
    <div className="dashboard">
      {matches.length > 1 && (
        <div className="match-switcher" role="tablist" aria-label="Select match">
          {matches.map((m) => (
            <button
              key={m.matchId}
              type="button"
              role="tab"
              aria-selected={m.matchId === activeMatch.matchId}
              className={`match-switch-btn ${
                m.matchId === activeMatch.matchId ? "is-active" : ""
              }`}
              onClick={() => handleSelectMatch(m.matchId)}
            >
              {m.teamA} vs {m.teamB}
              {isDemoMatch(m) && (
                <span className="demo-switch-tag">DEMO</span>
              )}
              <span className={`switch-dot status-${m.status}`} aria-hidden="true" />
            </button>
          ))}
        </div>
      )}

      {activeSection === "leaderboard" ? (
        <div className="leaderboard-focus">
          <Leaderboard
            key={`leaderboard-${activeMatch.matchId}`}
            matchId={activeMatch.matchId}
            refreshKey={leaderboardRefreshKey}
          />
          <Predictions
            key={`predictions-${activeMatch.matchId}-c${activeCycle}`}
            match={displayMatch}
            onOpenAuth={onOpenAuth}
          />
        </div>
      ) : (
        <div className="dashboard-grid">
          <div className="dashboard-main">
            <Scoreboard
              match={displayMatch}
              socketStatus={socketStatus}
              reconnectAttempt={reconnectAttempt}
              onReconnect={reconnectNow}
            />

            <InningsSummary
              match={activeMatch}
              balls={balls}
              loading={ballsLoading}
            />

            <BallFeed
              balls={balls}
              loading={ballsLoading}
              error={ballsError}
              onRetry={handleRetryBalls}
            />
          </div>

          <aside className="dashboard-aside">
            <Predictions
              key={`predictions-${activeMatch.matchId}-c${activeCycle}`}
              match={displayMatch}
              onOpenAuth={onOpenAuth}
            />
            <Leaderboard
              key={`leaderboard-${activeMatch.matchId}`}
              matchId={activeMatch.matchId}
              refreshKey={leaderboardRefreshKey}
            />
            <FanChat
              matchId={activeMatch.matchId}
              messages={chatMessages}
              loading={chatLoading}
              error={chatError}
              onRetry={handleRetryChat}
              onMessageSent={handleChat}
              onOpenAuth={onOpenAuth}
            />
            <AskMatch
              key={`ask-${activeMatch.matchId}`}
              matchId={activeMatch.matchId}
              onOpenAuth={onOpenAuth}
            />
          </aside>
        </div>
      )}
    </div>
  );
};
