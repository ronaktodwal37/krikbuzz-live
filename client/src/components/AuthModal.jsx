import { useEffect, useId, useRef, useState } from "react";
import { useAuth } from "../context/AuthContext.jsx";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const validateForm = (mode, values) => {
  const fieldErrors = {};

  if (mode === "signup") {
    const trimmedName = values.name.trim();
    if (trimmedName.length < 2) {
      fieldErrors.name = "Full name must be at least 2 characters.";
    } else if (trimmedName.length > 100) {
      fieldErrors.name = "Full name must be at most 100 characters.";
    }
  }

  const trimmedEmail = values.email.trim();
  if (!trimmedEmail) {
    fieldErrors.email = "Email is required.";
  } else if (!EMAIL_PATTERN.test(trimmedEmail)) {
    fieldErrors.email = "Please enter a valid email address.";
  }

  if (!values.password) {
    fieldErrors.password = "Password is required.";
  } else if (mode === "signup") {
    if (values.password.length < 8) {
      fieldErrors.password = "Password must be at least 8 characters.";
    } else if (values.password.length > 72) {
      fieldErrors.password = "Password must be at most 72 characters.";
    }
  }

  if (mode === "signup") {
    if (!values.confirmPassword) {
      fieldErrors.confirmPassword = "Please confirm your password.";
    } else if (values.confirmPassword !== values.password) {
      fieldErrors.confirmPassword = "Passwords do not match.";
    }
  }

  return fieldErrors;
};

export const AuthModal = ({ isOpen, initialMode = "login", onClose }) => {
  const { login, signup } = useAuth();
  const [mode, setMode] = useState(initialMode);
  const [values, setValues] = useState({
    name: "",
    email: "",
    password: "",
    confirmPassword: "",
  });
  const [fieldErrors, setFieldErrors] = useState({});
  const [formError, setFormError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const titleId = useId();
  const firstInputRef = useRef(null);

  useEffect(() => {
    if (!isOpen) return undefined;

    const focusTimer = window.setTimeout(() => {
      firstInputRef.current?.focus();
    }, 0);

    const handleKeyDown = (event) => {
      if (event.key === "Escape" && !submitting) {
        onClose();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [isOpen, mode, onClose, submitting]);

  if (!isOpen) {
    return null;
  }

  const switchMode = (nextMode) => {
    if (submitting || nextMode === mode) return;
    setMode(nextMode);
    setFieldErrors({});
    setFormError("");
    setValues((prev) => ({ ...prev, password: "", confirmPassword: "" }));
  };

  const handleChange = (event) => {
    const { name, value } = event.target;
    setValues((prev) => ({ ...prev, [name]: value }));
    if (fieldErrors[name]) {
      setFieldErrors((prev) => {
        const next = { ...prev };
        delete next[name];
        return next;
      });
    }
    if (formError) {
      setFormError("");
    }
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (submitting) return;

    const validationErrors = validateForm(mode, values);
    if (Object.keys(validationErrors).length > 0) {
      setFieldErrors(validationErrors);
      setFormError("");
      return;
    }

    setSubmitting(true);
    setFieldErrors({});
    setFormError("");

    try {
      if (mode === "signup") {
        await signup(values.name.trim(), values.email.trim(), values.password);
      } else {
        await login(values.email.trim(), values.password);
      }
      onClose();
    } catch (error) {
      const serverFieldErrors = {};
      if (Array.isArray(error?.errors)) {
        for (const issue of error.errors) {
          if (issue?.field && issue?.message) {
            serverFieldErrors[issue.field] = issue.message;
          }
        }
      }

      setFieldErrors(serverFieldErrors);
      setFormError(
        error?.message || "Authentication failed. Please try again."
      );
    } finally {
      setSubmitting(false);
    }
  };

  const isSignup = mode === "signup";

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !submitting) {
          onClose();
        }
      }}
    >
      <div
        className="auth-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <div className="auth-modal-header">
          <div>
            <h2 id={titleId} className="auth-modal-title">
              {isSignup ? "Create your account" : "Welcome back"}
            </h2>
            <p className="auth-modal-subtitle">
              {isSignup
                ? "Join Krikbuzz Live to predict overs, chat, and ask AI."
                : "Sign in to access predictions, fan chat, and Ask the Match."}
            </p>
          </div>
          <button
            type="button"
            className="modal-close-btn"
            onClick={onClose}
            disabled={submitting}
            aria-label="Close authentication dialog"
          >
            ×
          </button>
        </div>

        <div className="auth-tabs" role="tablist" aria-label="Authentication mode">
          <button
            type="button"
            role="tab"
            aria-selected={!isSignup}
            className={`auth-tab ${!isSignup ? "is-active" : ""}`}
            onClick={() => switchMode("login")}
            disabled={submitting}
          >
            Log in
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={isSignup}
            className={`auth-tab ${isSignup ? "is-active" : ""}`}
            onClick={() => switchMode("signup")}
            disabled={submitting}
          >
            Sign up
          </button>
        </div>

        {formError && (
          <div className="form-alert" role="alert">
            {formError}
          </div>
        )}

        <form onSubmit={handleSubmit} className="auth-form" noValidate>
          {isSignup && (
            <div className="form-group">
              <label htmlFor="auth-name" className="form-label">
                Full name
              </label>
              <input
                ref={firstInputRef}
                id="auth-name"
                name="name"
                type="text"
                className={`form-input ${fieldErrors.name ? "has-error" : ""}`}
                value={values.name}
                onChange={handleChange}
                autoComplete="name"
                placeholder="e.g. Virat Kohli"
                disabled={submitting}
                aria-invalid={Boolean(fieldErrors.name)}
                aria-describedby={fieldErrors.name ? "auth-name-error" : undefined}
              />
              {fieldErrors.name && (
                <p id="auth-name-error" className="field-error" role="alert">
                  {fieldErrors.name}
                </p>
              )}
            </div>
          )}

          <div className="form-group">
            <label htmlFor="auth-email" className="form-label">
              Email address
            </label>
            <input
              ref={!isSignup ? firstInputRef : undefined}
              id="auth-email"
              name="email"
              type="email"
              className={`form-input ${fieldErrors.email ? "has-error" : ""}`}
              value={values.email}
              onChange={handleChange}
              autoComplete="email"
              placeholder="you@example.com"
              disabled={submitting}
              aria-invalid={Boolean(fieldErrors.email)}
              aria-describedby={fieldErrors.email ? "auth-email-error" : undefined}
            />
            {fieldErrors.email && (
              <p id="auth-email-error" className="field-error" role="alert">
                {fieldErrors.email}
              </p>
            )}
          </div>

          <div className="form-group">
            <label htmlFor="auth-password" className="form-label">
              Password
            </label>
            <input
              id="auth-password"
              name="password"
              type="password"
              className={`form-input ${fieldErrors.password ? "has-error" : ""}`}
              value={values.password}
              onChange={handleChange}
              autoComplete={isSignup ? "new-password" : "current-password"}
              placeholder={isSignup ? "At least 8 characters" : "Enter your password"}
              disabled={submitting}
              aria-invalid={Boolean(fieldErrors.password)}
              aria-describedby={
                fieldErrors.password ? "auth-password-error" : undefined
              }
            />
            {fieldErrors.password && (
              <p id="auth-password-error" className="field-error" role="alert">
                {fieldErrors.password}
              </p>
            )}
          </div>

          {isSignup && (
            <div className="form-group">
              <label htmlFor="auth-confirm-password" className="form-label">
                Confirm password
              </label>
              <input
                id="auth-confirm-password"
                name="confirmPassword"
                type="password"
                className={`form-input ${
                  fieldErrors.confirmPassword ? "has-error" : ""
                }`}
                value={values.confirmPassword}
                onChange={handleChange}
                autoComplete="new-password"
                placeholder="Re-enter your password"
                disabled={submitting}
                aria-invalid={Boolean(fieldErrors.confirmPassword)}
                aria-describedby={
                  fieldErrors.confirmPassword
                    ? "auth-confirm-password-error"
                    : undefined
                }
              />
              {fieldErrors.confirmPassword && (
                <p
                  id="auth-confirm-password-error"
                  className="field-error"
                  role="alert"
                >
                  {fieldErrors.confirmPassword}
                </p>
              )}
            </div>
          )}

          <button
            type="submit"
            className="btn btn-primary btn-block"
            disabled={submitting}
          >
            {submitting
              ? isSignup
                ? "Creating account..."
                : "Signing in..."
              : isSignup
                ? "Create account"
                : "Log in"}
          </button>
        </form>

        <p className="auth-modal-footer">
          {isSignup ? "Already have an account?" : "New to Krikbuzz Live?"}{" "}
          <button
            type="button"
            className="link-btn"
            onClick={() => switchMode(isSignup ? "login" : "signup")}
            disabled={submitting}
          >
            {isSignup ? "Log in" : "Sign up"}
          </button>
        </p>
      </div>
    </div>
  );
};
