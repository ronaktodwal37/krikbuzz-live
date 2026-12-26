import { apiRequest } from "./client.js";

/**
 * Registers a new fan account.
 * Returns { token, user }.
 */
export const signup = (name, email, password) =>
  apiRequest("/api/auth/signup", {
    method: "POST",
    auth: false,
    body: { name, email, password },
  });

/**
 * Logs in an existing user.
 * Returns { token, user }.
 */
export const login = (email, password) =>
  apiRequest("/api/auth/login", {
    method: "POST",
    auth: false,
    body: { email, password },
  });

/**
 * Fetches the currently authenticated user's profile.
 * Returns { user }.
 */
export const getMe = () =>
  apiRequest("/api/auth/me", {
    method: "GET",
    auth: true,
  });
