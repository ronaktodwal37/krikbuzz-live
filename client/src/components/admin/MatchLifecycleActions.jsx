import { useState } from "react";
import {
  startAdminMatch,
  pauseAdminMatch,
  resumeAdminMatch,
  completeAdminMatch,
  simulateMatchAction,
  formatAdminApiError,
} from "../../services/adminApi.js";
import { formatBallLabel, formatBallPosition } from "../../utils/cricket.js";

export const MatchLifecycleActions = ({
  match,
  simulator = null,
  onUpdated,
  onRefresh,
}) => {
  const [busyAction, setBusyAction] = useState(null);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const [lastBall, setLastBall] = useState(null);

  if (!match) {
    return null;
  }

  const isBusy = busyAction !== null;
  const { matchId, status } = match;

  const runAction = async (actionKey, fn, successText) => {
    if (isBusy) return;
    setBusyAction(actionKey);
    setError("");
    setFeedback("");

    try {
      const data = await fn();
      if (actionKey === "step" && data?.ball) {
        setLastBall(data.ball);
        setFeedback(
          `Recorded delivery #${data.ball.seq} (${formatBallPosition(data.ball)}): ${formatBallLabel(data.ball)} · ${data.ball.totalRuns} run${data.ball.totalRuns === 1 ? "" : "s"}.`
        );
      } else {
        setFeedback(successText);
      }
      onUpdated?.(data);
    } catch (err) {
      setError(formatAdminApiError(err, "Action failed."));
      if (err?.status === 409) {
        // Refresh authoritative backend state on lifecycle conflict
        void onRefresh?.();
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleComplete = () => {
    const confirmed = window.confirm(
      `Complete "${match.teamA} vs ${match.teamB}"? This stops simulation, settles remaining predictions, and cannot be undone.`
    );
    if (!confirmed) return;

    void runAction(
      "complete",
      () => completeAdminMatch(matchId),
      "Match marked as completed and remaining predictions settled."
    );
  };

  return (
    <section className="admin-section-card" aria-label="Match lifecycle controls">
      <div className="admin-section-head">
        <div>
          <h2 className="panel-title">Lifecycle Controls</h2>
          <p className="panel-subtitle">
            All state transitions are confirmed by the backend before updating this screen.
          </p>
        </div>
      </div>

      {error && (
        <div className="form-alert" role="alert">
          {error}
        </div>
      )}

      {feedback && (
        <div className="form-success" role="status">
          {feedback}
        </div>
      )}

      <div className="lifecycle-btn-row">
        {status === "upcoming" && (
          <button
            type="button"
            className="btn btn-primary"
            disabled={isBusy}
            onClick={() =>
              void runAction(
                "start",
                () => startAdminMatch(matchId),
                "Match started and backend simulator activated."
              )
            }
          >
            {busyAction === "start" ? "Starting..." : "Start Match"}
          </button>
        )}

        {status === "live" && (
          <>
            {!simulator?.isRunning && (
              <button
                type="button"
                className="btn btn-primary"
                disabled={isBusy}
                onClick={() =>
                  void runAction(
                    "startSim",
                    () => simulateMatchAction(matchId, { action: "start" }),
                    "Backend simulator started."
                  )
                }
              >
                {busyAction === "startSim" ? "Starting Simulator..." : "Start Simulator"}
              </button>
            )}

            <button
              type="button"
              className="btn btn-outline"
              disabled={isBusy}
              onClick={() =>
                void runAction(
                  "step",
                  () => simulateMatchAction(matchId, { action: "step" }),
                  "Single delivery recorded."
                )
              }
            >
              {busyAction === "step" ? "Stepping..." : "Step Delivery"}
            </button>

            <button
              type="button"
              className="btn btn-amber"
              disabled={isBusy}
              onClick={() =>
                void runAction(
                  "pause",
                  () => pauseAdminMatch(matchId),
                  "Match paused and simulator stopped."
                )
              }
            >
              {busyAction === "pause" ? "Pausing..." : "Pause Match"}
            </button>

            <button
              type="button"
              className="btn btn-danger"
              disabled={isBusy}
              onClick={handleComplete}
            >
              {busyAction === "complete" ? "Completing..." : "Complete Match"}
            </button>
          </>
        )}

        {status === "paused" && (
          <>
            <button
              type="button"
              className="btn btn-primary"
              disabled={isBusy}
              onClick={() =>
                void runAction(
                  "resume",
                  () => resumeAdminMatch(matchId),
                  "Match resumed and simulator restarted."
                )
              }
            >
              {busyAction === "resume" ? "Resuming..." : "Resume Match"}
            </button>

            <button
              type="button"
              className="btn btn-danger"
              disabled={isBusy}
              onClick={handleComplete}
            >
              {busyAction === "complete" ? "Completing..." : "Complete Match"}
            </button>

            <button
              type="button"
              className="btn btn-outline"
              disabled
              title="Step Delivery is disabled while a match is paused."
            >
              Step Delivery (Paused)
            </button>
          </>
        )}

        {status === "completed" && (
          <p className="panel-notice" role="status">
            Match is completed{match.result ? ` — ${match.result}` : ""}. No further lifecycle
            actions are available.
          </p>
        )}
      </div>

      {lastBall && (
        <div className="step-preview" aria-live="polite">
          <span className="step-preview-label">Last manual step</span>
          <span className="step-preview-text">
            #{lastBall.seq} · Over {formatBallPosition(lastBall)} ·{" "}
            <strong>{formatBallLabel(lastBall)}</strong> —{" "}
            {lastBall.commentary || "Delivery persisted."}
          </span>
        </div>
      )}
    </section>
  );
};
