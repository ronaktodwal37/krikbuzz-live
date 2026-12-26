/**
 * Minimal History API route parser for Krikbuzz Live (zero extra packages).
 */
export const parseRoute = (pathname = "/") => {
  const clean =
    typeof pathname === "string" && pathname.length > 0
      ? pathname.replace(/\/+$/, "") || "/"
      : "/";

  if (clean === "/admin") {
    return { name: "admin-dashboard", matchId: null, pathname: "/admin" };
  }

  if (clean === "/admin/matches/create") {
    return {
      name: "admin-create-match",
      matchId: null,
      pathname: "/admin/matches/create",
    };
  }

  const detailMatch = clean.match(/^\/admin\/matches\/([^/]+)$/);
  if (detailMatch) {
    let matchId = detailMatch[1];
    try {
      matchId = decodeURIComponent(detailMatch[1]);
    } catch {
      // Keep raw segment if malformed
    }
    return {
      name: "admin-match-details",
      matchId,
      pathname: clean,
    };
  }

  return { name: "home", matchId: null, pathname: "/" };
};

export const isAdminRoute = (route) =>
  Boolean(route && route.name.startsWith("admin-"));
