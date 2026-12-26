export const DEMO_MAX_OVERS = 20;
export const OWNER_MAX_OVERS = 50;

export const isOwnerAdmin = (user) => user?.role === "admin";

export const isDemoAdmin = (user) => user?.role === "demo-admin";

export const canAccessAdminPanel = (user) =>
  isOwnerAdmin(user) || isDemoAdmin(user);

export const getMaxTotalOvers = (user) =>
  isDemoAdmin(user) ? DEMO_MAX_OVERS : OWNER_MAX_OVERS;

export const getRoleLabel = (role) => {
  if (role === "demo-admin") return "DEMO ADMIN";
  if (role === "admin") return "ADMIN";
  return role || "";
};

export const isDemoMatch = (match) => match?.isDemo === true;

export const canShowNextCycleControl = (user, match) =>
  isOwnerAdmin(user) &&
  match?.status === "completed" &&
  String(match?.matchId ?? "").trim().toLowerCase() !== "demo";
