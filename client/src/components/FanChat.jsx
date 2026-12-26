import { useEffect, useRef, useState } from "react";
import { useAuth } from "../context/AuthContext.jsx";
import { postChat } from "../api/matchApi.js";

const MAX_MESSAGE_LENGTH = 500;

const formatTimestamp = (isoString) => {
  if (!isoString) return "";
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
};

export const FanChat = ({
  matchId,
  messages,
  loading,
  error,
  onRetry,
  onMessageSent,
  onOpenAuth,
}) => {
  const { isAuthenticated } = useAuth();
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [formError, setFormError] = useState("");
  const [errorStatus, setErrorStatus] = useState(null);

  const listEndRef = useRef(null);

  useEffect(() => {
    if (messages.length > 0) {
      listEndRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }, [messages.length]);

  const trimmedLength = text.trim().length;

  const handleSubmit = async (event) => {
    event?.preventDefault();
    if (!isAuthenticated || !matchId || sending) return;

    const trimmed = text.trim();
    if (!trimmed) {
      setFormError("Please enter a message before sending.");
      setErrorStatus(null);
      return;
    }

    if (trimmed.length > MAX_MESSAGE_LENGTH) {
      setFormError(`Message must be at most ${MAX_MESSAGE_LENGTH} characters.`);
      setErrorStatus(null);
      return;
    }

    setSending(true);
    setFormError("");
    setErrorStatus(null);

    try {
      const data = await postChat(matchId, trimmed);
      if (data?.message) {
        onMessageSent?.(data.message);
      }
      setText("");
    } catch (err) {
      const status = err?.status ?? 0;
      setErrorStatus(status);

      if (status === 401) {
        setFormError("Authentication required. Please log in again to chat.");
      } else if (status === 422) {
        const reason = err?.data?.reason;
        setFormError(
          reason
            ? `Message blocked by AI moderation: ${reason}`
            : "Message blocked by AI moderation."
        );
      } else if (status === 429) {
        const retryAfter = err?.retryAfter;
        setFormError(
          retryAfter
            ? `Rate limit reached. Please wait ${retryAfter} second${retryAfter === 1 ? "" : "s"} before sending again.`
            : "Rate limit reached (max 5 messages per 10 seconds). Please wait a moment."
        );
      } else if (status === 503) {
        setFormError(
          "AI moderation service is temporarily unavailable. Your message was not posted."
        );
      } else if (status === 404) {
        setFormError("This match could not be found.");
      } else if (err?.isNetworkError) {
        setFormError(
          "Unable to reach the server. Please check your connection and try again."
        );
      } else {
        setFormError(err?.message || "Failed to send message.");
      }
    } finally {
      setSending(false);
    }
  };

  const handleKeyDown = (event) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void handleSubmit();
    }
  };

  return (
    <section className="panel-card chat-panel" aria-label="Fan chat">
      <div className="panel-header">
        <div>
          <h2 className="panel-title">Fan Chat</h2>
          <p className="panel-subtitle">
            AI-moderated · Latest {messages.length} / 50 messages
          </p>
        </div>
        <span className="panel-status">5 / 10s</span>
      </div>

      <div className="chat-list-wrap" aria-live="polite">
        {loading && messages.length === 0 ? (
          <div className="panel-state">
            <div className="spinner" aria-hidden="true" />
            <p className="status-text">Loading fan chat...</p>
          </div>
        ) : error && messages.length === 0 ? (
          <div className="panel-state" role="alert">
            <p className="error-text">{error}</p>
            {typeof onRetry === "function" && (
              <button
                type="button"
                className="btn btn-outline btn-sm"
                onClick={onRetry}
              >
                Retry
              </button>
            )}
          </div>
        ) : messages.length === 0 ? (
          <div className="panel-state">
            <p className="status-text">
              No messages yet. Be the first fan to start the conversation!
            </p>
          </div>
        ) : (
          <ul className="chat-list">
            {messages.map((msg) => (
              <li key={msg.id} className="chat-item">
                <div className="chat-item-head">
                  <span className="chat-sender">{msg.user?.name || "Fan"}</span>
                  <span className="chat-time">
                    {formatTimestamp(msg.createdAt)}
                  </span>
                </div>
                <p className="chat-text">{msg.text}</p>
              </li>
            ))}
            <li ref={listEndRef} className="chat-anchor" aria-hidden="true" />
          </ul>
        )}
      </div>

      {isAuthenticated ? (
        <form onSubmit={handleSubmit} className="chat-form" noValidate>
          {formError && (
            <div className="form-alert chat-alert" role="alert">
              {formError}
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

          <label htmlFor="fan-chat-input" className="sr-only">
            Send a fan chat message
          </label>
          <textarea
            id="fan-chat-input"
            className="form-input chat-input"
            rows={2}
            maxLength={MAX_MESSAGE_LENGTH}
            placeholder="Share your thoughts on the match..."
            value={text}
            onChange={(event) => {
              setText(event.target.value);
              if (formError) setFormError("");
            }}
            onKeyDown={handleKeyDown}
            disabled={sending || !matchId}
          />

          <div className="chat-form-footer">
            <span
              className={`char-count ${
                trimmedLength >= MAX_MESSAGE_LENGTH ? "is-limit" : ""
              }`}
            >
              {text.length}/{MAX_MESSAGE_LENGTH}
            </span>
            <button
              type="submit"
              className="btn btn-primary btn-sm"
              disabled={sending || trimmedLength === 0 || !matchId}
            >
              {sending ? "Sending..." : "Send"}
            </button>
          </div>
        </form>
      ) : (
        <div className="auth-gate chat-auth-gate">
          <p className="auth-gate-text">
            Log in to join the moderated fan chat.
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
      )}
    </section>
  );
};
