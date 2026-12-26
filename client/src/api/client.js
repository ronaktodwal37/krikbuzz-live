export const TOKEN_STORAGE_KEY = "krikbuzz_token";

export class ApiError extends Error {
  constructor(message, { status = 0, data = null, retryAfter = null, isNetworkError = false } = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.data = data;
    this.errors = Array.isArray(data?.errors) ? data.errors : [];
    this.retryAfter = retryAfter;
    this.isNetworkError = isNetworkError;
  }
}

export const getStoredToken = () => {
  if (typeof window === "undefined") {
    return null;
  }

  try {
    return window.localStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
};

export const setStoredToken = (token) => {
  if (typeof window === "undefined") {
    return;
  }

  try {
    if (token) {
      window.localStorage.setItem(TOKEN_STORAGE_KEY, token);
    } else {
      window.localStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  } catch {
    // Ignore storage access errors (e.g. restricted browsing mode)
  }
};

export const clearStoredToken = () => {
  setStoredToken(null);
};

export const getApiBaseUrl = () => {
  const rawUrl = import.meta.env.VITE_API_URL;
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    throw new ApiError("API base URL is not configured (missing VITE_API_URL).");
  }

  return rawUrl.trim().replace(/\/+$/, "");
};

export const getWsBaseUrl = () => {
  const rawUrl = import.meta.env.VITE_WS_URL;
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    throw new ApiError("WebSocket URL is not configured (missing VITE_WS_URL).");
  }

  return rawUrl.trim().replace(/\/+$/, "");
};

const parseResponseBody = async (response) => {
  if (response.status === 204) {
    return null;
  }

  const text = await response.text();
  if (!text) {
    return null;
  }

  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

export const apiRequest = async (path, options = {}) => {
  const {
    method = "GET",
    body,
    headers: customHeaders = {},
    auth = true,
    token: explicitToken,
    signal,
  } = options;

  const baseUrl = getApiBaseUrl();
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const url = `${baseUrl}${normalizedPath}`;

  const headers = { ...customHeaders };
  let requestBody = body;

  const isFormData =
    typeof FormData !== "undefined" && body instanceof FormData;

  if (body !== undefined && body !== null && !isFormData) {
    if (!headers["Content-Type"]) {
      headers["Content-Type"] = "application/json";
    }
    if (typeof body !== "string") {
      requestBody = JSON.stringify(body);
    }
  }

  if (auth) {
    const token = explicitToken ?? getStoredToken();
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
  }

  let response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: requestBody,
      signal,
    });
  } catch (error) {
    if (error?.name === "AbortError") {
      throw error;
    }
    throw new ApiError(
      "Unable to reach the server. Please check your connection and try again.",
      { isNetworkError: true }
    );
  }

  const data = await parseResponseBody(response);

  if (!response.ok) {
    const retryAfterHeader = response.headers.get("Retry-After");
    const retryAfter =
      retryAfterHeader && /^\d+$/.test(retryAfterHeader)
        ? Number.parseInt(retryAfterHeader, 10)
        : null;

    const message =
      (typeof data?.message === "string" && data.message.trim().length > 0
        ? data.message
        : null) || `Request failed with status ${response.status}.`;

    throw new ApiError(message, {
      status: response.status,
      data,
      retryAfter,
    });
  }

  return data;
};
