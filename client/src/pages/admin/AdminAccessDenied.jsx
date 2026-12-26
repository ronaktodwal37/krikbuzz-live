export const AdminAccessDenied = ({ onNavigate }) => (
  <section className="status-card admin-gate-card" role="alert">
    <span className="admin-eyebrow is-denied">403 · Access Denied</span>
    <h1 className="state-title">Administrator access required</h1>
    <p className="status-text">
      Your account does not have permission to view the Admin Panel or manage matches.
    </p>
    <div className="admin-gate-actions">
      <button
        type="button"
        className="btn btn-primary"
        onClick={() => onNavigate?.("/")}
      >
        Return to Match Centre
      </button>
    </div>
  </section>
);
