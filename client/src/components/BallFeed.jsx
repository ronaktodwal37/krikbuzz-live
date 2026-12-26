import { useMemo, useState } from "react";
import { formatBallLabel, formatBallPosition } from "../utils/cricket.js";

const getBallChipTone = (ball) => {
  if (ball.isWicket) return "chip-wicket";
  if (ball.batterRuns === 6) return "chip-six";
  if (ball.batterRuns === 4) return "chip-four";
  if (ball.extraType && ball.extraType !== "none") return "chip-extra";
  if (ball.totalRuns === 0) return "chip-dot";
  return "chip-run";
};

const getExtraSummary = (ball) => {
  if (!ball.extraType || ball.extraType === "none") {
    return null;
  }
  return `${ball.extraType} (+${ball.extras})`;
};

export const BallFeed = ({ balls, loading, error, onRetry }) => {
  const [selectedInnings, setSelectedInnings] = useState("all");

  const availableInnings = useMemo(() => {
    const set = new Set();
    for (const ball of balls) {
      if (Number.isInteger(ball?.innings)) {
        set.add(ball.innings);
      }
    }
    return Array.from(set).sort((a, b) => a - b);
  }, [balls]);

  const filteredBalls = useMemo(() => {
    const base =
      selectedInnings === "all"
        ? balls
        : balls.filter((b) => b.innings === Number(selectedInnings));
    return base;
  }, [balls, selectedInnings]);

  return (
    <section className="feed-card" aria-label="Ball-by-ball feed">
      <div className="feed-header">
        <div>
          <h2 className="feed-title">Ball-by-ball Feed</h2>
          <p className="feed-subtitle">
            {filteredBalls.length} deliver{filteredBalls.length === 1 ? "y" : "ies"} in
            chronological order
          </p>
        </div>

        {availableInnings.length > 1 && (
          <div className="feed-tabs" role="tablist" aria-label="Filter by innings">
            <button
              type="button"
              role="tab"
              aria-selected={selectedInnings === "all"}
              className={`feed-tab ${selectedInnings === "all" ? "is-active" : ""}`}
              onClick={() => setSelectedInnings("all")}
            >
              All
            </button>
            {availableInnings.map((inn) => (
              <button
                key={inn}
                type="button"
                role="tab"
                aria-selected={selectedInnings === String(inn)}
                className={`feed-tab ${
                  selectedInnings === String(inn) ? "is-active" : ""
                }`}
                onClick={() => setSelectedInnings(String(inn))}
              >
                {inn === 1 ? "1st Inn" : inn === 2 ? "2nd Inn" : `Inn ${inn}`}
              </button>
            ))}
          </div>
        )}
      </div>

      {loading && balls.length === 0 ? (
        <div className="feed-state" aria-live="polite">
          <div className="spinner" aria-hidden="true" />
          <p className="status-text">Loading deliveries...</p>
        </div>
      ) : error && balls.length === 0 ? (
        <div className="feed-state" role="alert">
          <p className="error-text">{error}</p>
          {typeof onRetry === "function" && (
            <button type="button" className="btn btn-outline" onClick={onRetry}>
              Retry loading balls
            </button>
          )}
        </div>
      ) : filteredBalls.length === 0 ? (
        <div className="feed-state">
          <p className="status-text">No deliveries recorded yet.</p>
        </div>
      ) : (
        <ol className="ball-list">
          {filteredBalls.map((ball) => {
            const extraText = getExtraSummary(ball);
            return (
              <li
                key={ball.seq}
                className={`ball-row ${ball.isWicket ? "is-wicket" : ""}`}
              >
                <div className="ball-pos">
                  <span className="ball-over">{formatBallPosition(ball)}</span>
                  <span className="ball-inn">Inn {ball.innings}</span>
                </div>

                <span
                  className={`ball-chip ${getBallChipTone(ball)}`}
                  title={`Sequence #${ball.seq}`}
                >
                  {formatBallLabel(ball)}
                </span>

                <div className="ball-body">
                  <div className="ball-tags">
                    <span className="ball-runs">
                      {ball.totalRuns} run{ball.totalRuns === 1 ? "" : "s"}
                    </span>
                    {extraText && <span className="ball-tag tag-extra">{extraText}</span>}
                    {ball.isWicket && (
                      <span className="ball-tag tag-wicket">
                        Wicket{ball.wicketType ? `: ${ball.wicketType}` : ""}
                      </span>
                    )}
                    <span className="ball-seq">#{ball.seq}</span>
                  </div>
                  <p className="ball-commentary">
                    {ball.commentary || "Delivery bowled."}
                  </p>
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
};
