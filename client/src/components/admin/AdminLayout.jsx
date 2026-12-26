import { useAuth } from "../../context/AuthContext.jsx";
import { isDemoAdmin } from "../../utils/roles.js";

const NAV_LINKS = [
  { path: "/admin", label: "Matches Overview", matchName: "admin-dashboard" },
  { path: "/admin/matches/create", label: "Create Match", matchName: "admin-create-match" },
];

export const AdminLayout = ({ route, onNavigate, children }) => {
  const { user } = useAuth();
  const demoAdmin = isDemoAdmin(user);

  return (
    <div className="admin-shell">
      <aside className="admin-sidebar" aria-label="Admin navigation">
        <div className="admin-sidebar-head">
          <span className="admin-eyebrow">Admin Panel</span>
          <p className="admin-sidebar-title">Match Management</p>
          {demoAdmin && (
            <span className="demo-admin-badge">DEMO ADMIN</span>
          )}
        </div>

        <nav className="admin-nav">
          {NAV_LINKS.map((item) => {
            const isActive =
              route?.name === item.matchName ||
              (item.matchName === "admin-dashboard" &&
                route?.name === "admin-match-details");
            return (
              <button
                key={item.path}
                type="button"
                className={`admin-nav-btn ${isActive ? "is-active" : ""}`}
                aria-current={route?.name === item.matchName ? "page" : undefined}
                onClick={() => onNavigate(item.path)}
              >
                {item.label}
              </button>
            );
          })}
        </nav>

        <div className="admin-sidebar-footer">
          <button
            type="button"
            className="btn btn-outline btn-sm btn-block"
            onClick={() => onNavigate("/")}
          >
            ← Public Match Centre
          </button>
        </div>
      </aside>

      <div className="admin-content">{children}</div>
    </div>
  );
};
