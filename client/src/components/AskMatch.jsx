import { useState } from "react";
import { useAuth } from "../context/AuthContext.jsx";
import { askMatch } from "../api/matchApi.js";

const MIN_QUESTION_LENGTH = 3;
const MAX_QUESTION_LENGTH = 300;

const QUICK_QUESTIONS = [
  "What is the current score and run rate?",
  "How many fours and sixes have been hit?",
  "Summarize the recent deliveries.",
];

export const AskMatch = ({ matchId, onOpenAuth }) => {
  const { isAuthenticated } = useAuth();
  const [question, setQuestion] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [errorStatus, setErrorStatus] = useState(null);
  const [history, setHistory] = useState([]);

  const trimmed = question.trim();

  const submitQuestion = async (rawQuestion) => {
    if (!isAuthenticated || !matchId || loading) return;

    const cleanQuestion = rawQuestion.trim();
    if (cleanQuestion.length < MIN_QUESTION_LENGTH) {
      setError(`Question must be at least ${MIN_QUESTION_LENGTH} characters.`);
      setErrorStatus(null);
      return;
    }

    if (cleanQuestion.length > MAX_QUESTION_LENGTH) {
      setError(`Question must be at most ${MAX_QUESTION_LENGTH} characters.`);
      setErrorStatus(null);
      return;
    }

    setLoading(true);
    setError("");
    setErrorStatus(null);

    try {
      const data = await askMatch(matchId, cleanQuestion);
      const answer = typeof data?.answer === "string" ? data.answer.trim() : "";

      if (!answer) {
        setError("The AI assistant returned an empty response. Please try again.");
        return;
      }

      setHistory((prev) => [
        {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          question: cleanQuestion,
          answer,
        },
        ...prev.slice(0, 4),
      ]);
      setQuestion("");
    } catch (err) {
      const status = err?.status ?? 0;
      setErrorStatus(status);

      if (status === 401) {
        setError("Authentication required. Please log in again to ask the AI.");
      } else if (status === 404) {
        setError("This match could not be found.");
      } else if (status === 503) {
        setError(
          "The AI assistant is temporarily unavailable. Please try again shortly."
        );
      } else if (status === 400) {
        setError(err?.message || "Please enter a valid question.");
      } else if (err?.isNetworkError) {
        setError(
          "Unable to reach the server. Please check your connection and try again."
        );
      } else {
        setError(err?.message || "Failed to get an answer.");
      }
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = (event) => {
    event.preventDefault();
    void submitQuestion(question);
  };

  return (
    <section className="panel-card" aria-label="Ask the Match AI">
      <div className="panel-header">
        <div>
          <h2 className="panel-title">Ask the Match</h2>
          <p className="panel-subtitle">
            Grounded strictly in stored Match &amp; Ball data
          </p>
        </div>
        <span className="panel-status is-live">AI</span>
      </div>

      {!isAuthenticated ? (
        <div className="auth-gate">
          <p className="auth-gate-text">
            Log in to ask grounded questions about this match.
          </p>
          <div className="auth-gate-actions">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => onOpenAuth?.("login")}
            >
              Log in
            </button>
            <button
              type="button"
              className="btn btn-outline btn-sm"
              onClick={() => onOpenAuth?.("signup")}
            >
              Sign up
            </button>
          </div>
        </div>
      ) : (
        <div className="ask-body">
          <div className="quick-prompts" aria-label="Suggested questions">
            {QUICK_QUESTIONS.map((prompt) => (
              <button
                key={prompt}
                type="button"
                className="prompt-chip"
                disabled={loading || !matchId}
                onClick={() => {
                  setQuestion(prompt);
                  setError("");
                }}
              >
                {prompt}
              </button>
            ))}
          </div>

          <form onSubmit={handleSubmit} className="ask-form" noValidate>
            <label htmlFor="ask-match-input" className="sr-only">
              Ask a question about this match
            </label>
            <input
              id="ask-match-input"
              type="text"
              className="form-input"
              maxLength={MAX_QUESTION_LENGTH}
              placeholder="Ask about score, boundaries, extras, wickets..."
              value={question}
              onChange={(event) => {
                setQuestion(event.target.value);
                if (error) setError("");
              }}
              disabled={loading || !matchId}
            />

            <div className="chat-form-footer">
              <span className="char-count">
                {question.length}/{MAX_QUESTION_LENGTH}
              </span>
              <button
                type="submit"
                className="btn btn-primary btn-sm"
                disabled={loading || trimmed.length < MIN_QUESTION_LENGTH || !matchId}
              >
                {loading ? "Thinking..." : "Ask AI"}
              </button>
            </div>
          </form>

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

          {history.length > 0 && (
            <div className="ask-history">
              {history.map((item) => (
                <article key={item.id} className="qa-card">
                  <p className="qa-question">Q: {item.question}</p>
                  <p className="qa-answer">{item.answer}</p>
                </article>
              ))}
            </div>
          )}

          <p className="panel-footnote">
            Answers use only verified MongoDB Match and Ball data. Information
            not stored (such as player names, venue, or toss) will be reported as
            unavailable.
          </p>
        </div>
      )}
    </section>
  );
};
