import { useCallback, useEffect, useRef, useState } from "react";
import { getWsBaseUrl } from "../api/client.js";

const INITIAL_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 15000;

export const getReconnectDelay = (attempt) =>
  Math.min(INITIAL_BACKOFF_MS * 2 ** Math.max(0, attempt), MAX_BACKOFF_MS);

export const normalizeClientCycle = (value) =>
  Number.isInteger(value) && value >= 1 ? value : null;

/**
 * Determines whether an incoming WebSocket ball payload belongs to the active cycle.
 * - When activeCycle is omitted/null (legacy callers), accepts all balls.
 * - When ball.cycle is present and valid, rejects strictly older cycles even if seq is higher.
 * - When ball.cycle is absent (legacy docs/servers), accepts only on cycle 1.
 */
export const shouldAcceptBallForCycle = (incomingBall, activeCycle) => {
  if (!incomingBall || typeof incomingBall !== "object") {
    return false;
  }

  const normalizedActive = normalizeClientCycle(activeCycle);
  if (normalizedActive === null) {
    return true;
  }

  const ballCycle = incomingBall.cycle;
  if (ballCycle === undefined || ballCycle === null) {
    return normalizedActive === 1;
  }

  if (!Number.isInteger(ballCycle) || ballCycle < 1) {
    return false;
  }

  return ballCycle >= normalizedActive;
};

/**
 * Reusable WebSocket hook for a match stream (`/ws?matchId=<id>&since=<seq>`).
 * - Deduplicates via tracked `lastSeqRef` (resumes from last received sequence).
 * - Optionally tracks `cycle` to reject stale ball events from previous cycles
 *   and reset `lastSeqRef` when the same matchId advances to a new cycle.
 * - Reconnects with exponential backoff capped at 15 seconds.
 * - Cleans up socket and timers on unmount / match change.
 * - Re-fetches match state via `onReconnect` after reconnects.
 */
export const useMatchSocket = ({
  matchId,
  initialSince = 0,
  cycle = null,
  enabled = true,
  onBall,
  onCommentary,
  onMatchUpdate,
  onChat,
  onReconnect,
}) => {
  const [status, setStatus] = useState("idle");
  const [reconnectAttempt, setReconnectAttempt] = useState(0);

  const normalizedCycle = normalizeClientCycle(cycle);

  const socketRef = useRef(null);
  const reconnectTimerRef = useRef(null);
  const lastSeqRef = useRef(initialSince);
  const cycleRef = useRef(normalizedCycle);
  const lastAppliedCycleRef = useRef(normalizedCycle);
  const attemptRef = useRef(0);
  const hasConnectedOnceRef = useRef(false);
  const disposedRef = useRef(false);
  const connectFnRef = useRef(null);

  const callbacksRef = useRef({
    onBall,
    onCommentary,
    onMatchUpdate,
    onChat,
    onReconnect,
  });

  useEffect(() => {
    callbacksRef.current = {
      onBall,
      onCommentary,
      onMatchUpdate,
      onChat,
      onReconnect,
    };
  }, [onBall, onCommentary, onMatchUpdate, onChat, onReconnect]);

  // Reset cursor on match switch or cycle advance; otherwise advance cursor upward only
  const prevMatchIdRef = useRef(matchId);
  useEffect(() => {
    if (prevMatchIdRef.current !== matchId) {
      prevMatchIdRef.current = matchId;
      cycleRef.current = normalizedCycle;
      lastAppliedCycleRef.current = normalizedCycle;
      lastSeqRef.current = initialSince;
      attemptRef.current = 0;
      hasConnectedOnceRef.current = false;
      return;
    }

    if (normalizedCycle !== null) {
      const prevCycleProp = lastAppliedCycleRef.current;
      if (prevCycleProp !== null && normalizedCycle > prevCycleProp) {
        lastAppliedCycleRef.current = normalizedCycle;
        if (cycleRef.current === null || normalizedCycle > cycleRef.current) {
          cycleRef.current = normalizedCycle;
          lastSeqRef.current = 0;
        }
        // Skip bumping from stale initialSince on the exact cycle transition render
        return;
      }
      if (prevCycleProp === null) {
        lastAppliedCycleRef.current = normalizedCycle;
      }
      if (cycleRef.current === null) {
        cycleRef.current = normalizedCycle;
      }
    }

    if (typeof initialSince === "number" && initialSince > lastSeqRef.current) {
      lastSeqRef.current = initialSince;
    }
  }, [matchId, normalizedCycle, initialSince]);

  useEffect(() => {
    if (!enabled || !matchId) {
      return undefined;
    }

    disposedRef.current = false;

    const clearReconnectTimer = () => {
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
    };

    const closeExistingSocket = () => {
      const existing = socketRef.current;
      socketRef.current = null;
      if (existing) {
        existing.onopen = null;
        existing.onmessage = null;
        existing.onerror = null;
        existing.onclose = null;
        if (
          existing.readyState === WebSocket.OPEN ||
          existing.readyState === WebSocket.CONNECTING
        ) {
          existing.close();
        }
      }
    };

    const scheduleReconnect = () => {
      if (disposedRef.current || reconnectTimerRef.current !== null) {
        return;
      }

      const delay = getReconnectDelay(attemptRef.current);
      attemptRef.current += 1;
      setReconnectAttempt(attemptRef.current);
      setStatus("reconnecting");

      reconnectTimerRef.current = window.setTimeout(() => {
        reconnectTimerRef.current = null;
        connect();
      }, delay);
    };

    const connect = () => {
      if (disposedRef.current) {
        return;
      }

      clearReconnectTimer();
      closeExistingSocket();

      let wsUrl;
      try {
        const base = getWsBaseUrl();
        const params = new URLSearchParams({
          matchId,
          since: String(Math.max(0, lastSeqRef.current)),
        });
        wsUrl = `${base}?${params.toString()}`;
      } catch {
        setStatus("error");
        return;
      }

      setStatus(hasConnectedOnceRef.current ? "reconnecting" : "connecting");

      let ws;
      try {
        ws = new WebSocket(wsUrl);
      } catch {
        scheduleReconnect();
        return;
      }

      socketRef.current = ws;

      ws.onopen = () => {
        if (disposedRef.current || socketRef.current !== ws) {
          ws.close();
          return;
        }

        const isReconnect = hasConnectedOnceRef.current;
        hasConnectedOnceRef.current = true;
        attemptRef.current = 0;
        setReconnectAttempt(0);
        setStatus("connected");

        if (isReconnect) {
          callbacksRef.current.onReconnect?.();
        }
      };

      ws.onmessage = (event) => {
        if (disposedRef.current || socketRef.current !== ws) {
          return;
        }

        let payload;
        try {
          payload = JSON.parse(event.data);
        } catch {
          return;
        }

        if (!payload || typeof payload !== "object") {
          return;
        }

        if (payload.type === "ping") {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "pong" }));
          }
          return;
        }

        if (payload.type === "ball" && payload.data) {
          if (!shouldAcceptBallForCycle(payload.data, cycleRef.current)) {
            return;
          }

          const seq = payload.seq ?? payload.data.seq;
          if (typeof seq === "number" && seq > lastSeqRef.current) {
            lastSeqRef.current = seq;
          }
          callbacksRef.current.onBall?.(payload.data);
          return;
        }

        if (payload.type === "commentary" && payload.data) {
          const seq = payload.seq ?? payload.data.seq;
          if (typeof seq === "number" && typeof payload.data.commentary === "string") {
            callbacksRef.current.onCommentary?.(seq, payload.data.commentary);
          }
          return;
        }

        if (payload.type === "match_update" && payload.data) {
          const updatedCycle = normalizeClientCycle(payload.data.cycle);
          if (
            updatedCycle !== null &&
            cycleRef.current !== null &&
            updatedCycle > cycleRef.current
          ) {
            // Advance synchronously so stale previous-cycle balls arriving before re-render are dropped
            cycleRef.current = updatedCycle;
            lastSeqRef.current = 0;
          }
          callbacksRef.current.onMatchUpdate?.(payload.data);
          return;
        }

        if (payload.type === "chat" && payload.data) {
          callbacksRef.current.onChat?.(payload.data);
        }
      };

      ws.onerror = () => {
        // onclose handles scheduling the reconnect cleanly
      };

      ws.onclose = (event) => {
        if (disposedRef.current || socketRef.current !== ws) {
          return;
        }
        socketRef.current = null;

        // 1008 = Policy Violation (invalid params / unknown match); do not retry endlessly
        if (event?.code === 1008) {
          setStatus("error");
          return;
        }

        scheduleReconnect();
      };
    };

    connectFnRef.current = connect;
    connect();

    return () => {
      disposedRef.current = true;
      connectFnRef.current = null;
      clearReconnectTimer();
      closeExistingSocket();
    };
  }, [matchId, enabled]);

  const reconnectNow = useCallback(() => {
    attemptRef.current = 0;
    setReconnectAttempt(0);
    connectFnRef.current?.();
  }, []);

  return {
    status: !enabled || !matchId ? "idle" : status,
    reconnectAttempt,
    reconnectNow,
  };
};
