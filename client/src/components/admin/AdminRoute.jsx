import { useAuth } from "../../context/AuthContext.jsx";
import { canAccessAdminPanel } from "../../utils/roles.js";
import { AdminAccessDenied } from "../../pages/admin/AdminAccessDenied.jsx";

/**
 * UI route guard for /admin/* views.
 * - While auth initializes, renders a neutral loading card (never flashes admin content).
 * - Guests see a login prompt opening the existing AuthModal.
 * - Authenticated non-admin users see the Access Denied page.
 * - NOTE: Real authorization is ALWAYS enforced server-side by protect + adminOnly.
 */
export const AdminRoute = ({ children, onOpenAuth, onNavigate }) => {
  const { user, isAuthenticated, loading } = useAuth();

  if (loading) {
    return (
      <section className="status-card dashboard-state" aria-live="polite">
        <div className="spinner" aria-hidden="true" />
        <p className="status-text">Checking your permissions...</p>
      </section>
    );
  }

  if (!isAuthenticated) {
    return (
      <section className="status-card admin-gate-card" aria-label="Admin authentication required">
        <span className="admin-eyebrow">Administrator Area</span>
        <h1 className="state-title">Sign in to access the Admin Panel</h1>
        <p className="status-text">
          Match management controls are available only to authorized administrators.
        </p>
        <div className="admin-gate-actions">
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
            onClick={() => onNavigate?.("/")}
          >
            Back to Home
          </button>
        </div>
      </section>
    );
  }

  if (!canAccessAdminPanel(user)) {
    return <AdminAccessDenied onNavigate={onNavigate} />;
  }

  return children;
};
