const RESERVED_DEMO_MATCH_ID = "demo";
export const RESERVED_DEMO_MATCH_ID_REGEX = /^\s*demo\s*$/i;

const createAuthError = (code, message, statusCode) => {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
};

const normalizeId = (value) => {
  if (value === null || value === undefined) {
    return null;
  }

  const raw = typeof value === "string" ? value : value?.toString?.();
  if (typeof raw !== "string") {
    return null;
  }

  const trimmed = raw.trim();
  if (!trimmed || trimmed === "[object Object]") {
    return null;
  }

  return trimmed;
};

export const getActorId = (actor) => normalizeId(actor?._id ?? actor?.id);

export const isOwnerAdmin = (actor) => actor?.role === "admin";

export const isDemoAdmin = (actor) => actor?.role === "demo-admin";

export const isReservedDemoMatchId = (matchId) =>
  typeof matchId === "string" && RESERVED_DEMO_MATCH_ID_REGEX.test(matchId);

/**
 * Verifies whether an authenticated actor may manage or view a match inside
 * admin workflows.
 * - Owner "admin" retains full permissions.
 * - "demo-admin" may ONLY manage matches where:
 *   1. match.isDemo === true (strict boolean — never prefix-based)
 *   2. match.createdBy matches the authenticated actor's ID
 *   3. match.matchId !== "demo" (reserved seeded match is always protected)
 * - Missing, null, or mismatched ownership is always denied.
 */
export const assertCanManageMatch = (
  actor,
  match,
  { notFoundOnDeny = false } = {}
) => {
  if (!actor || typeof actor !== "object") {
    throw createAuthError(
      "AUTHENTICATION_REQUIRED",
      "Authentication required.",
      401
    );
  }

  if (actor.role === "admin") {
    return true;
  }

  if (actor.role !== "demo-admin") {
    throw createAuthError(
      "FORBIDDEN_ADMIN_ACCESS",
      "Access denied. Admin only.",
      403
    );
  }

  if (!match || typeof match !== "object") {
    throw createAuthError("MATCH_NOT_FOUND", "Match not found.", 404);
  }

  const deny = (code, message) => {
    if (notFoundOnDeny) {
      throw createAuthError("MATCH_NOT_FOUND", "Match not found.", 404);
    }
    throw createAuthError(code, message, 403);
  };

  const actorId = getActorId(actor);
  if (!actorId) {
    deny(
      "FORBIDDEN_DEMO_ACCESS",
      "Access denied. Demo admins can only manage their own demo matches."
    );
  }

  if (isReservedDemoMatchId(match.matchId)) {
    deny(
      "DEMO_PROTECTED",
      'Access denied. The reserved "demo" match cannot be managed by a demo admin.'
    );
  }

  if (match.isDemo !== true) {
    deny(
      "FORBIDDEN_DEMO_ACCESS",
      "Access denied. Demo admins can only manage their own demo matches."
    );
  }

  const ownerId = normalizeId(match.createdBy);
  if (!ownerId || ownerId !== actorId) {
    deny(
      "FORBIDDEN_DEMO_ACCESS",
      "Access denied. Demo admins can only manage their own demo matches."
    );
  }

  return true;
};

/**
 * Builds the MongoDB filter scoping admin match listings to the actor's
 * permitted visibility.
 * - Owner "admin" receives {} (all matches).
 * - "demo-admin" is strictly scoped to own demo matches (excluding reserved "demo").
 * - Any other role or missing actor throws fail-closed.
 */
export const buildAdminMatchFilter = (actor) => {
  if (!actor || typeof actor !== "object") {
    throw createAuthError(
      "AUTHENTICATION_REQUIRED",
      "Authentication required.",
      401
    );
  }

  if (actor.role === "admin") {
    return {};
  }

  if (actor.role !== "demo-admin") {
    throw createAuthError(
      "FORBIDDEN_ADMIN_ACCESS",
      "Access denied. Admin only.",
      403
    );
  }

  const rawActorId = actor._id ?? actor.id;
  if (!getActorId(actor)) {
    throw createAuthError(
      "FORBIDDEN_DEMO_ACCESS",
      "Access denied. Demo admins can only manage their own demo matches.",
      403
    );
  }

  return {
    isDemo: true,
    createdBy: rawActorId,
    matchId: { $not: RESERVED_DEMO_MATCH_ID_REGEX },
  };
};
