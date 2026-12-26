const LABELS = {
  upcoming: "Upcoming",
  live: "Live",
  paused: "Paused",
  completed: "Completed",
};

export const MatchStatusBadge = ({ status }) => {
  const normalized = LABELS[status] ? status : "upcoming";
  const label = LABELS[normalized] || status;

  return (
    <span className={`match-status-badge status-${normalized}`}>
      {normalized === "live" && <span className="live-dot" aria-hidden="true" />}
      {normalized === "paused" && <span className="paused-dot" aria-hidden="true" />}
      {label}
    </span>
  );
};
