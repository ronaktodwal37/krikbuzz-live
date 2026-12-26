export const AdminStats = ({ matches = [], activeSimulators = 0, maxActiveSimulators = 5 }) => {
  const counts = {
    total: matches.length,
    upcoming: 0,
    live: 0,
    paused: 0,
    completed: 0,
  };

  for (const match of matches) {
    if (match?.status && match.status in counts) {
      counts[match.status] += 1;
    }
  }

  const cards = [
    { label: "Matches Shown", value: counts.total, tone: "tone-neutral" },
    { label: "Upcoming", value: counts.upcoming, tone: "tone-upcoming" },
    { label: "Live", value: counts.live, tone: "tone-live" },
    { label: "Paused", value: counts.paused, tone: "tone-paused" },
    { label: "Completed", value: counts.completed, tone: "tone-completed" },
    {
      label: "Active Simulators",
      value: `${activeSimulators}/${maxActiveSimulators}`,
      tone: "tone-neutral",
    },
  ];

  return (
    <section className="admin-stats-grid" aria-label="Match statistics">
      {cards.map((card) => (
        <article key={card.label} className={`admin-stat-card ${card.tone}`}>
          <span className="admin-stat-label">{card.label}</span>
          <strong className="admin-stat-value">{card.value}</strong>
        </article>
      ))}
    </section>
  );
};
