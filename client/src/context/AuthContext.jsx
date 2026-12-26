import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  clearStoredToken,
  getStoredToken,
  setStoredToken,
} from "../api/client.js";
import * as authApi from "../api/authApi.js";

const AuthContext = createContext(null);

export const AuthProvider = ({ children }) => {
  const [token, setToken] = useState(() => getStoredToken());
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(() => Boolean(getStoredToken()));
  const [authError, setAuthError] = useState(null);

  // Deduplicates /api/auth/me initialization (including React StrictMode double mount)
  const initPromiseRef = useRef(null);

  useEffect(() => {
    const existingToken = getStoredToken();
    if (!existingToken) {
      return undefined;
    }

    let isMounted = true;

    if (!initPromiseRef.current) {
      initPromiseRef.current = authApi.getMe();
    }

    initPromiseRef.current
      .then((data) => {
        if (!isMounted) return;
        setUser(data?.user ?? null);
        setToken(existingToken);
        setAuthError(null);
      })
      .catch((error) => {
        if (!isMounted) return;
        if (error?.status === 401) {
          clearStoredToken();
          setToken(null);
          setUser(null);
          setAuthError(null);
        } else {
          // Non-auth failure (e.g. server temporarily unreachable): stay in guest view without crashing
          setUser(null);
          setAuthError(error?.message || "Unable to verify session right now.");
        }
      })
      .finally(() => {
        if (isMounted) {
          setLoading(false);
        }
      });

    return () => {
      isMounted = false;
    };
  }, []);

  const login = useCallback(async (email, password) => {
    setAuthError(null);
    const data = await authApi.login(email, password);
    setStoredToken(data.token);
    setToken(data.token);
    setUser(data.user);
    return data.user;
  }, []);

  const signup = useCallback(async (name, email, password) => {
    setAuthError(null);
    const data = await authApi.signup(name, email, password);
    setStoredToken(data.token);
    setToken(data.token);
    setUser(data.user);
    return data.user;
  }, []);

  const logout = useCallback(() => {
    clearStoredToken();
    setToken(null);
    setUser(null);
    setAuthError(null);
    initPromiseRef.current = null;
  }, []);

  const value = useMemo(
    () => ({
      user,
      token,
      loading,
      authError,
      isAuthenticated: Boolean(user && token),
      login,
      signup,
      logout,
    }),
    [user, token, loading, authError, login, signup, logout]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};

// eslint-disable-next-line react-refresh/only-export-components
export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error("useAuth must be used within an AuthProvider.");
  }
  return context;
};
