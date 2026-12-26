import { useMemo, useState } from "react";
import { useAuth } from "../context/AuthContext.jsx";
import { submitPrediction } from "../api/matchApi.js";
import { makePredictionKey, normalizeMatchCycle } from "../utils/ballState.js";
import {
  PREDICTION_BUCKETS,
  formatOverDisplay,
  getCurrentOver,
  isOverLocked,
} from "../utils/cricket.js";

const UPCOMING_OVER_COUNT = 4;

export const Predictions = ({ match, onOpenAuth }) => {
  const { user, isAuthenticated } = useAuth();
  const [selectedOverState, setSelectedOverState] = useState(null);
  const [selectedBucket, setSelectedBucket] = useState("6-10");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [errorStatus, setErrorStatus] = useState(null);
  const [successMessage, setSuccessMessage] = useState("");
  const [sessionPredictions, setSessionPredictions] = useState({});

  const currentOver = getCurrentOver(match?.legalBalls ?? 0);
  const currentOverLocked = match ? isOverLocked(match, currentOver) : true;
  const firstOpenOver = currentOverLocked ? currentOver + 1 : currentOver;

  const overOptions = useMemo(
    () =>
      Array.from({ length: UPCOMING_OVER_COUNT }, (_, i) => firstOpenOver + i),
    [firstOpenOver]
  );

  // Keep selected over valid & unlocked even as live deliveries advance the match
  const selectedOver =
    selectedOverState !== null &&
    overOptions.includes(selectedOverState) &&
    !isOverLocked(match, selectedOverState)
      ? selectedOverState
      : firstOpenOver;

  const activeCycle = normalizeMatchCycle(match);

  const userPredictionsForMatch = useMemo(() => {
    if (!user?.id || !match?.matchId) {
      return [];
    }

    const prefix = `${user.id}:${match.matchId}:${activeCycle}:`;
    return Object.entries(sessionPredictions)
      .filter(([key]) => key.startsWith(prefix))
      .map(([, value]) => value)
      .sort((a, b) => a.innings - b.innings || a.over - b.over);
  }, [sessionPredictions, user, match, activeCycle]);

  if (!match) {
    return null;
  }

  const isLive = match.status === "live";
  const isPaused = match.status === "paused";
  const isCompleted = match.status === "completed";
  const isUpcoming = match.status === "upcoming";

  const activeKey =
    user?.id && isLive
      ? makePredictionKey(
          user.id,
          match.matchId,
          activeCycle,
          match.currentInnings,
          selectedOver
        )
      : null;
  const alreadySubmittedForSelected = activeKey
    ? Boolean(sessionPredictions[activeKey])
    : false;
  const selectedLocked = isOverLocked(match, selectedOver);

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (!isAuthenticated || !isLive || submitting) return;

    if (selectedLocked || alreadySubmittedForSelected) {
      return;
    }

    setSubmitting(true);
    setError("");
    setErrorStatus(null);
    setSuccessMessage("");

    try {
      // Backend expects zero-indexed over and derives userId strictly from JWT
      const payload = {
        innings: match.currentInnings,
        over: selectedOver,
        bucket: selectedBucket,
      };

      const data = await submitPrediction(match.matchId, payload);
      const saved = data?.prediction || {
        innings: payload.innings,
        over: payload.over,
        bucket: payload.bucket,
      };

      const key = makePredictionKey(
        user.id,
        match.matchId,
        activeCycle,
        saved.innings,
        saved.over
      );

      setSessionPredictions((prev) => ({
        ...prev,
        [key]: {
          cycle: activeCycle,
          innings: saved.innings,
          over: saved.over,
          bucket: saved.bucket,
          isSettled: saved.isSettled ?? false,
        },
      }));

      setSuccessMessage(
        `Prediction saved: ${saved.bucket} runs in Over ${formatOverDisplay(saved.over)}.`
      );
    } catch (err) {
      const status = err?.status ?? 0;
      setErrorStatus(status);

      if (status === 401) {
        setError("Your session has expired. Please log in again to predict.");
      } else if (status === 404) {
        setError("This match could not be found.");
      } else if (status === 409) {
        setError(
          err?.message || "This over is already locked or you have already predicted it."
        );
        if (
          typeof err?.message === "string" &&
          /already submitted/i.test(err.message) &&
          activeKey
        ) {
          setSessionPredictions((prev) => ({
            ...prev,
            [activeKey]: prev[activeKey] || {
              innings: match.currentInnings,
              over: selectedOver,
              bucket: selectedBucket,
              isSettled: false,
            },
          }));
        }
      } else if (status === 400) {
        setError(err?.message || "Invalid prediction details.");
      } else if (err?.isNetworkError) {
        setError("Unable to reach the server. Please check your connection and try again.");
      } else {
        setError(err?.message || "Failed to submit prediction.");
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className="panel-card" aria-label="Over predictions">
      <div className="panel-header">
        <div>
          <h2 className="panel-title">Over Predictions</h2>
          <p className="panel-subtitle">
            Exact bucket: <strong>10 pts</strong> · Adjacent: <strong>3 pts</strong>
          </p>
        </div>
        <span className={`panel-status ${isLive ? "is-live" : ""}`}>
          {isCompleted
            ? "Closed"
            : isPaused
              ? "Paused"
              : isUpcoming
                ? "Upcoming"
                : "Open"}
        </span>
      </div>

      {isPaused && (
        <div className="panel-notice" role="status">
          Match paused. Predictions are closed until play resumes.
        </div>
      )}

      {isCompleted && (
        <div className="panel-notice" role="status">
          This match has completed. Predictions are closed.
        </div>
      )}

      {isUpcoming && (
        <div className="panel-notice" role="status">
          Predictions open once the match status becomes live.
        </div>
      )}

      {isLive && !isAuthenticated && (
        <div className="auth-gate">
          <p className="auth-gate-text">
            Log in or create a free account to predict runs for upcoming overs.
          </p>
          <div className="auth-gate-actions">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => onOpenAuth?.("login")}
            >
              Log in
            </button>
            <button
              type="button"
              className="btn btn-outline"
              onClick={() => onOpenAuth?.("signup")}
            >
              Sign up
            </button>
          </div>
        </div>
      )}

      {isLive && isAuthenticated && (
        <form onSubmit={handleSubmit} className="pred-form" noValidate>
          <div className="pred-lock-info">
            {currentOverLocked ? (
              <>
                Over <strong>{formatOverDisplay(currentOver)}</strong> is locked
                (first legal delivery bowled). Pick an upcoming over below.
              </>
            ) : (
              <>
                Over <strong>{formatOverDisplay(currentOver)}</strong> is open
                until its first legal delivery.
              </>
            )}
          </div>

          <div className="pred-group">
            <span className="pred-label">
              Select over (Innings {match.currentInnings})
            </span>
            <div className="over-grid" role="radiogroup" aria-label="Select over">
              {overOptions.map((overIndex) => {
                const key = makePredictionKey(
                  user.id,
                  match.matchId,
                  activeCycle,
                  match.currentInnings,
                  overIndex
                );
                const submitted = sessionPredictions[key];
                const isSelected = overIndex === selectedOver;

                return (
                  <button
                    key={overIndex}
                    type="button"
                    role="radio"
                    aria-checked={isSelected}
                    className={`over-btn ${isSelected ? "is-selected" : ""} ${
                      submitted ? "is-submitted" : ""
                    }`}
                    onClick={() => {
                      setSelectedOverState(overIndex);
                      setError("");
                      setSuccessMessage("");
                    }}
                    disabled={submitting}
                  >
                    <span className="over-btn-num">
                      Over {formatOverDisplay(overIndex)}
                    </span>
                    <span className="over-btn-meta">
                      {submitted ? `Picked ${submitted.bucket}` : "Open"}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="pred-group">
            <span className="pred-label">
              Runs in Over {formatOverDisplay(selectedOver)}
            </span>
            <div
              className="bucket-grid"
              role="radiogroup"
              aria-label="Select run bucket"
            >
              {PREDICTION_BUCKETS.map((bucket) => (
                <button
                  key={bucket}
                  type="button"
                  role="radio"
                  aria-checked={selectedBucket === bucket}
                  className={`bucket-btn ${
                    selectedBucket === bucket ? "is-selected" : ""
                  }`}
                  onClick={() => {
                    setSelectedBucket(bucket);
                    setError("");
                    setSuccessMessage("");
                  }}
                  disabled={submitting || alreadySubmittedForSelected}
                >
                  {bucket}
                </button>
              ))}
            </div>
          </div>

          {error && (
            <div className="form-alert" role="alert">
              {error}
              {errorStatus === 401 && (
                <div className="alert-action">
                  <button
                    type="button"
                    className="link-btn"
                    onClick={() => onOpenAuth?.("login")}
                  >
                    Log in again
                  </button>
                </div>
              )}
            </div>
          )}

          {successMessage && (
            <div className="form-success" role="status">
              {successMessage}
            </div>
          )}

          <button
            type="submit"
            className="btn btn-primary btn-block"
            disabled={submitting || selectedLocked || alreadySubmittedForSelected}
          >
            {submitting
              ? "Submitting..."
              : alreadySubmittedForSelected
                ? `Already predicted Over ${formatOverDisplay(selectedOver)}`
                : selectedLocked
                  ? `Over ${formatOverDisplay(selectedOver)} locked`
                  : `Predict ${selectedBucket} for Over ${formatOverDisplay(selectedOver)}`}
          </button>

          {userPredictionsForMatch.length > 0 && (
            <div className="pred-session-list">
              <p className="pred-session-title">Submitted this session</p>
              <ul>
                {userPredictionsForMatch.map((item) => (
                  <li
                    key={`${item.innings}-${item.over}`}
                    className="pred-session-item"
                  >
                    <span>
                      Inn {item.innings} · Over {formatOverDisplay(item.over)}
                    </span>
                    <span className="pred-bucket-tag">{item.bucket}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <p className="panel-footnote">
            Only predictions submitted in this session are listed here. Prior
            predictions are not re-fetched on page reload.
          </p>
        </form>
      )}
    </section>
  );
};
