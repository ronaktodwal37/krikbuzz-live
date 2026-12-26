import { computeInningsSummaries } from "../utils/ballState.js";

export const InningsSummary = ({ match, balls, loading = false }) => {
  const summaries = computeInningsSummaries(balls, match);

  if (summaries.length === 0) {
    return null;
  }

  return (
    <section className="summary-section" aria-label="Innings summary">
      <div className="summary-grid">
        {summaries.map((item) => {
          const awaitingBalls = loading && !item.hasBallData;
          return (
            <article key={item.innings} className="summary-card">
              <div className="summary-card-head">
                <div>
                  <span className="summary-innings-label">
                    {item.innings === 1
                      ? "1st Innings"
                      : item.innings === 2
                        ? "2nd Innings"
                        : `Innings ${item.innings}`}
                  </span>
                  <h2 className="summary-team">{item.teamName}</h2>
                </div>
                <div className="summary-score-block">
                  <span className="summary-score">
                    {item.wickets === null
                      ? item.runs
                      : `${item.runs}/${item.wickets}`}
                  </span>
                  <span className="summary-overs">
                    {item.overs === null
                      ? awaitingBalls
                        ? "(loading...)"
                        : ""
                      : `(${item.overs} ov)`}
                  </span>
                </div>
              </div>

              <div className="summary-metrics">
                <div className="summary-metric">
                  <span className="metric-label">RR</span>
                  <span className="metric-value">
                    {item.runRate === null ? "—" : item.runRate}
                  </span>
                </div>
                <div className="summary-metric">
                  <span className="metric-label">4s</span>
                  <span className="metric-value">
                    {awaitingBalls ? "—" : item.fours}
                  </span>
                </div>
                <div className="summary-metric">
                  <span className="metric-label">6s</span>
                  <span className="metric-value">
                    {awaitingBalls ? "—" : item.sixes}
                  </span>
                </div>
                <div className="summary-metric">
                  <span className="metric-label">Extras</span>
                  <span className="metric-value">
                    {awaitingBalls ? "—" : item.extras}
                  </span>
                </div>
                <div className="summary-metric">
                  <span className="metric-label">Balls</span>
                  <span className="metric-value">
                    {awaitingBalls ? "—" : item.totalDeliveries}
                  </span>
                </div>
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
};
