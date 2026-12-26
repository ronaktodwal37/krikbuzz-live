import { useEffect, useRef, useState } from "react";
import { useAuth } from "../context/AuthContext.jsx";
import {
  canAccessAdminPanel,
  isDemoAdmin,
  getRoleLabel,
} from "../utils/roles.js";

const NAV_ITEMS = [
  { id: "home", label: "Home" },
  { id: "matches", label: "Matches" },
  { id: "leaderboard", label: "Leaderboard" },
];

const getInitials = (name) => {
  if (typeof name !== "string" || name.trim().length === 0) {
    return "U";
  }

  return name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0].toUpperCase())
    .join("");
};

export const Header = ({
  activeSection,
  isAdminView = false,
  onSelectSection,
  onNavigateAdmin,
  onOpenAuth,
}) => {
  const { user, isAuthenticated, loading, logout } = useAuth();
  const isAdmin = isAuthenticated && canAccessAdminPanel(user);
  const showDemoAdminBadge = isAuthenticated && isDemoAdmin(user);
  const [menuOpen, setMenuOpen] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const dropdownRef = useRef(null);

  useEffect(() => {
    const handleOutsideClick = (event) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target)) {
        setMenuOpen(false);
      }
    };

    const handleKeyDown = (event) => {
      if (event.key === "Escape") {
        setMenuOpen(false);
        setMobileNavOpen(false);
      }
    };

    document.addEventListener("mousedown", handleOutsideClick);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handleOutsideClick);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  const handleNavClick = (sectionId) => {
    onSelectSection(sectionId);
    setMobileNavOpen(false);
  };

  const handleLogout = () => {
    setMenuOpen(false);
    setMobileNavOpen(false);
    logout();
  };

  return (
    <header className="site-header">
      <div className="header-inner">
        <button
          type="button"
          className="brand"
          onClick={() => handleNavClick("home")}
          aria-label="Krikbuzz Live home"
        >
          <span className="brand-mark" aria-hidden="true">
            <span className="brand-seam" />
          </span>
          <span className="brand-text">
            Krikbuzz <span className="brand-accent">Live</span>
          </span>
        </button>

        <nav className="desktop-nav" aria-label="Primary navigation">
          {NAV_ITEMS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`nav-link ${
                !isAdminView && activeSection === item.id ? "is-active" : ""
              }`}
              aria-current={
                !isAdminView && activeSection === item.id ? "page" : undefined
              }
              onClick={() => handleNavClick(item.id)}
            >
              {item.label}
            </button>
          ))}
          {isAdmin && (
            <button
              type="button"
              className={`nav-link nav-link-admin ${isAdminView ? "is-active" : ""}`}
              aria-current={isAdminView ? "page" : undefined}
              onClick={() => {
                setMobileNavOpen(false);
                onNavigateAdmin?.();
              }}
            >
              Admin Panel
            </button>
          )}
        </nav>

        <div className="header-actions">
          {loading ? (
            <span className="auth-skeleton" aria-label="Checking session" />
          ) : isAuthenticated ? (
            <div className="user-menu" ref={dropdownRef}>
              <button
                type="button"
                className="user-trigger"
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                onClick={() => setMenuOpen((prev) => !prev)}
              >
                <span className="user-avatar" aria-hidden="true">
                  {getInitials(user.name)}
                </span>
                <span className="user-name">{user.name}</span>
                {showDemoAdminBadge && (
                  <span className="demo-admin-badge">DEMO ADMIN</span>
                )}
                <span className="user-caret" aria-hidden="true">
                  ▾
                </span>
              </button>

              {menuOpen && (
                <div className="user-dropdown" role="menu">
                  <div className="user-dropdown-meta">
                    <p className="user-dropdown-name">{user.name}</p>
                    <p className="user-dropdown-email">{user.email}</p>
                    <span
                      className={`role-badge ${showDemoAdminBadge ? "is-demo-admin" : ""}`}
                    >
                      {getRoleLabel(user.role)}
                    </span>
                  </div>
                  <button
                    type="button"
                    role="menuitem"
                    className="dropdown-item dropdown-item-danger"
                    onClick={handleLogout}
                  >
                    Log out
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div className="guest-actions">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => onOpenAuth("login")}
              >
                Log in
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => onOpenAuth("signup")}
              >
                Sign up
              </button>
            </div>
          )}

          <button
            type="button"
            className="mobile-menu-btn"
            aria-label="Toggle navigation menu"
            aria-expanded={mobileNavOpen}
            onClick={() => setMobileNavOpen((prev) => !prev)}
          >
            <span className="hamburger-line" />
            <span className="hamburger-line" />
            <span className="hamburger-line" />
          </button>
        </div>
      </div>

      {mobileNavOpen && (
        <div className="mobile-drawer">
          <nav className="mobile-nav" aria-label="Mobile navigation">
            {NAV_ITEMS.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`mobile-nav-link ${
                  !isAdminView && activeSection === item.id ? "is-active" : ""
                }`}
                aria-current={
                  !isAdminView && activeSection === item.id ? "page" : undefined
                }
                onClick={() => handleNavClick(item.id)}
              >
                {item.label}
              </button>
            ))}
            {isAdmin && (
              <button
                type="button"
                className={`mobile-nav-link ${isAdminView ? "is-active" : ""}`}
                aria-current={isAdminView ? "page" : undefined}
                onClick={() => {
                  setMobileNavOpen(false);
                  onNavigateAdmin?.();
                }}
              >
                Admin Panel
              </button>
            )}
          </nav>

          <div className="mobile-auth">
            {loading ? null : isAuthenticated ? (
              <button
                type="button"
                className="btn btn-outline btn-block"
                onClick={handleLogout}
              >
                Log out ({user.name})
              </button>
            ) : (
              <div className="mobile-auth-buttons">
                <button
                  type="button"
                  className="btn btn-outline btn-block"
                  onClick={() => {
                    setMobileNavOpen(false);
                    onOpenAuth("login");
                  }}
                >
                  Log in
                </button>
                <button
                  type="button"
                  className="btn btn-primary btn-block"
                  onClick={() => {
                    setMobileNavOpen(false);
                    onOpenAuth("signup");
                  }}
                >
                  Sign up
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </header>
  );
};
