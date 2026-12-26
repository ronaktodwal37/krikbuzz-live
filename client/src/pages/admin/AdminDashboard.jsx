import { useCallback, useEffect, useState } from "react";
import { getAdminMatches, formatAdminApiError } from "../../services/adminApi.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { isDemoAdmin } from "../../utils/roles.js";
import { AdminStats } from "../../components/admin/AdminStats.jsx";
import { AdminMatchTable } from "../../components/admin/AdminMatchTable.jsx";

const FILTERS = [
  { value: "", label: "All" },
  { value: "upcoming", label: "Upcoming" },
  { value: "live", label: "Live" },
  { value: "paused", label: "Paused" },
  { value: "completed", label: "Completed" },
];

export const AdminDashboard = ({ onNavigate }) => {
  const { user } = useAuth();
  const demoAdmin = isDemoAdmin(user);
  const [statusFilter, setStatusFilter] = useState("");
  const [page, setPage] = useState(1);
  const [matches, setMatches] = useState([]);
  const [pagination, setPagination] = useState({
    page: 1,
    limit: 20,
    total: 0,
    totalPages: 1,
  });
  const [activeSimulators, setActiveSimulators] = useState(0);
  const [maxActiveSimulators, setMaxActiveSimulators] = useState(5);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");

  const loadMatches = useCallback(
    async ({ isRefresh = false, targetStatus = statusFilter, targetPage = page } = {}) => {
      if (isRefresh) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }

      try {
        const data = await getAdminMatches({
          status: targetStatus,
          page: targetPage,
          limit: 20,
        });
        setMatches(Array.isArray(data?.matches) ? data.matches : []);
        if (data?.pagination) {
          setPagination(data.pagination);
        }
        setActiveSimulators(
          typeof data?.activeSimulators === "number" ? data.activeSimulators : 0
        );
        setMaxActiveSimulators(
          typeof data?.maxActiveSimulators === "number" ? data.maxActiveSimulators : 5
        );
        setError("");
      } catch (err) {
        setError(formatAdminApiError(err, "Unable to load matches."));
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [statusFilter, page]
  );

  useEffect(() => {
    let cancelled = false;

    const load = async () => {
      try {
        const data = await getAdminMatches({
          status: statusFilter,
          page,
          limit: 20,
        });
        if (cancelled) return;
        setMatches(Array.isArray(data?.matches) ? data.matches : []);
        if (data?.pagination) {
          setPagination(data.pagination);
        }
        setActiveSimulators(
          typeof data?.activeSimulators === "number" ? data.activeSimulators : 0
        );
        setMaxActiveSimulators(
          typeof data?.maxActiveSimulators === "number" ? data.maxActiveSimulators : 5
        );
        setError("");
      } catch (err) {
        if (cancelled) return;
        setError(formatAdminApiError(err, "Unable to load matches."));
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [statusFilter, page]);

  const handleFilterChange = (nextStatus) => {
    setLoading(true);
    setStatusFilter(nextStatus);
    setPage(1);
  };

  return (
    <div className="admin-page">
      <div className="admin-page-head">
        <div>
          <div className="admin-title-row">
            <h1 className="admin-page-title">Admin Dashboard</h1>
            {demoAdmin && <span className="demo-admin-badge">DEMO ADMIN</span>}
          </div>
          <p className="admin-page-subtitle">
            {demoAdmin
              ? "Create and manage your own demo matches (up to 5 matches, 1 active simulator, 20 overs max)."
              : "Create matches, control lifecycles, and inspect backend simulator status."}
          </p>
        </div>

        <div className="admin-head-actions">
          <button
            type="button"
            className="btn btn-outline"
            onClick={() => void loadMatches({ isRefresh: true })}
            disabled={loading || refreshing}
          >
            {refreshing ? "Refreshing..." : "Refresh"}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => onNavigate("/admin/matches/create")}
          >
            + Create Match
          </button>
        </div>
      </div>

      <AdminStats
        matches={matches}
        activeSimulators={activeSimulators}
        maxActiveSimulators={maxActiveSimulators}
      />

      <div className="admin-filter-bar" role="tablist" aria-label="Filter matches by status">
        {FILTERS.map((item) => (
          <button
            key={item.value || "all"}
            type="button"
            role="tab"
            aria-selected={statusFilter === item.value}
            className={`admin-filter-btn ${statusFilter === item.value ? "is-active" : ""}`}
            onClick={() => handleFilterChange(item.value)}
          >
            {item.label}
          </button>
        ))}
        <span className="admin-filter-count">
          {pagination.total} total match{pagination.total === 1 ? "" : "es"}
        </span>
      </div>

      {loading ? (
        <section className="status-card dashboard-state" aria-live="polite">
          <div className="spinner" aria-hidden="true" />
          <p className="status-text">Loading matches...</p>
        </section>
      ) : error ? (
        <section className="status-card dashboard-state" role="alert">
          <p className="error-text">{error}</p>
          <button
            type="button"
            className="btn btn-outline"
            onClick={() => void loadMatches({ isRefresh: true })}
          >
            Try again
          </button>
        </section>
      ) : matches.length === 0 ? (
        <section className="status-card dashboard-state">
          <h2 className="state-title">No matches found</h2>
          <p className="status-text">
            {statusFilter
              ? `No matches currently have status "${statusFilter}".`
              : "Create your first match to get started."}
          </p>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => onNavigate("/admin/matches/create")}
          >
            Create Match
          </button>
        </section>
      ) : (
        <>
          <AdminMatchTable
            matches={matches}
            onOpenMatch={(id) => onNavigate(`/admin/matches/${encodeURIComponent(id)}`)}
          />

          {pagination.totalPages > 1 && (
            <div className="admin-pagination">
              <button
                type="button"
                className="btn btn-outline btn-sm"
                disabled={page <= 1 || loading || refreshing}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                Previous
              </button>
              <span className="admin-page-indicator">
                Page {pagination.page} of {pagination.totalPages}
              </span>
              <button
                type="button"
                className="btn btn-outline btn-sm"
                disabled={page >= pagination.totalPages || loading || refreshing}
                onClick={() => setPage((p) => p + 1)}
              >
                Next
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
};
