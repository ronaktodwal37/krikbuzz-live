const STATUS_META = {
  connected: { label: "Live stream", tone: "is-connected" },
  connecting: { label: "Connecting...", tone: "is-pending" },
  reconnecting: { label: "Reconnecting...", tone: "is-pending" },
  error: { label: "Stream error", tone: "is-error" },
  disconnected: { label: "Disconnected", tone: "is-muted" },
  idle: { label: "Idle", tone: "is-muted" },
};

export const ConnectionStatus = ({ status, reconnectAttempt = 0, onReconnect }) => {
  const meta = STATUS_META[status] || STATUS_META.idle;
  const label =
    status === "reconnecting" && reconnectAttempt > 0
      ? `Reconnecting (${reconnectAttempt})...`
      : meta.label;

  return (
    <div className="conn-wrap">
      <span className={`conn-pill ${meta.tone}`} role="status" aria-live="polite">
        <span className="conn-dot" aria-hidden="true" />
        {label}
      </span>
      {(status === "error" || status === "reconnecting" || status === "disconnected") &&
        typeof onReconnect === "function" && (
          <button
            type="button"
            className="conn-retry-btn"
            onClick={onReconnect}
          >
            Retry
          </button>
        )}
    </div>
  );
};
