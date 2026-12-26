import { useCallback, useEffect, useState } from "react";
import { AuthProvider, useAuth } from "./context/AuthContext.jsx";
import { Header } from "./components/Header.jsx";
import { AuthModal } from "./components/AuthModal.jsx";
import { MatchDashboard } from "./components/MatchDashboard.jsx";
import { AdminRoute } from "./components/admin/AdminRoute.jsx";
import { AdminLayout } from "./components/admin/AdminLayout.jsx";
import { AdminDashboard } from "./pages/admin/AdminDashboard.jsx";
import { AdminCreateMatch } from "./pages/admin/AdminCreateMatch.jsx";
import { AdminMatchDetails } from "./pages/admin/AdminMatchDetails.jsx";
import { parseRoute, isAdminRoute } from "./utils/router.js";
import "./styles/admin.css";

function AppShell() {
  const { loading, authError } = useAuth();
  const [activeSection, setActiveSection] = useState("home");
  const [route, setRoute] = useState(() => parseRoute(window.location.pathname));
  const [authModal, setAuthModal] = useState({ open: false, mode: "login" });

  useEffect(() => {
    const handlePopState = () => {
      setRoute(parseRoute(window.location.pathname));
    };
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, []);

  const navigate = useCallback((path) => {
    const nextPath = path || "/";
    if (window.location.pathname !== nextPath) {
      window.history.pushState({}, "", nextPath);
    }
    setRoute(parseRoute(nextPath));
    window.scrollTo({ top: 0, behavior: "auto" });
  }, []);

  const handleSelectSection = useCallback(
    (sectionId) => {
      setActiveSection(sectionId);
      if (isAdminRoute(route)) {
        navigate("/");
      }
    },
    [route, navigate]
  );

  const openAuth = (mode = "login") => {
    setAuthModal({ open: true, mode });
  };

  const closeAuth = () => {
    setAuthModal((prev) => ({ ...prev, open: false }));
  };

  const adminViewActive = isAdminRoute(route);

  const renderAdminContent = () => {
    if (route.name === "admin-create-match") {
      return <AdminCreateMatch onNavigate={navigate} />;
    }
    if (route.name === "admin-match-details") {
      return (
        <AdminMatchDetails
          key={route.matchId}
          matchId={route.matchId}
          onNavigate={navigate}
        />
      );
    }
    return <AdminDashboard onNavigate={navigate} />;
  };

  return (
    <div className="app-shell">
      <Header
        activeSection={activeSection}
        isAdminView={adminViewActive}
        onSelectSection={handleSelectSection}
        onNavigateAdmin={() => navigate("/admin")}
        onOpenAuth={openAuth}
      />

      <main className="main-content main-dashboard">
        {loading ? (
          <section className="status-card dashboard-state" aria-live="polite">
            <div className="spinner" aria-hidden="true" />
            <p className="status-text">Checking your session...</p>
          </section>
        ) : adminViewActive ? (
          <AdminRoute onOpenAuth={openAuth} onNavigate={navigate}>
            <AdminLayout route={route} onNavigate={navigate}>
              {renderAdminContent()}
            </AdminLayout>
          </AdminRoute>
        ) : (
          <>
            {authError && (
              <div className="inline-banner" role="alert">
                {authError}
              </div>
            )}

            <MatchDashboard
              activeSection={activeSection}
              onOpenAuth={openAuth}
            />
          </>
        )}
      </main>

      {authModal.open && (
        <AuthModal
          key={authModal.mode}
          isOpen
          initialMode={authModal.mode}
          onClose={closeAuth}
        />
      )}
    </div>
  );
}

function App() {
  return (
    <AuthProvider>
      <AppShell />
    </AuthProvider>
  );
}

export default App;
