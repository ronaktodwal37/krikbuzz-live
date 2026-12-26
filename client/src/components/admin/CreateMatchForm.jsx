import { useState } from "react";
import { useAuth } from "../../context/AuthContext.jsx";
import {
  getMaxTotalOvers,
  isDemoAdmin,
  DEMO_MAX_OVERS,
  OWNER_MAX_OVERS,
} from "../../utils/roles.js";
import { createAdminMatch, formatAdminApiError } from "../../services/adminApi.js";

const validateCreateForm = (values, maxOvers = OWNER_MAX_OVERS, demoAdmin = false) => {
  const errors = {};
  const teamA = values.teamA.trim();
  const teamB = values.teamB.trim();
  const teamAShort = values.teamAShort.trim();
  const teamBShort = values.teamBShort.trim();

  if (teamA.length < 2) {
    errors.teamA = "Team A name must be at least 2 characters.";
  } else if (teamA.length > 60) {
    errors.teamA = "Team A name must be at most 60 characters.";
  }

  if (teamB.length < 2) {
    errors.teamB = "Team B name must be at least 2 characters.";
  } else if (teamB.length > 60) {
    errors.teamB = "Team B name must be at most 60 characters.";
  }

  if (teamA && teamB && teamA.toLowerCase() === teamB.toLowerCase()) {
    errors.teamB = "Team A and Team B must be different teams.";
  }

  if (teamAShort.length > 10) {
    errors.teamAShort = "Short code must be at most 10 characters.";
  }
  if (teamBShort.length > 10) {
    errors.teamBShort = "Short code must be at most 10 characters.";
  }

  const parsedOvers = Number(values.totalOvers);
  if (
    values.totalOvers === "" ||
    !Number.isInteger(parsedOvers) ||
    parsedOvers < 1
  ) {
    errors.totalOvers = `Total overs must be a whole number between 1 and ${maxOvers}.`;
  } else if (parsedOvers > maxOvers) {
    errors.totalOvers = demoAdmin
      ? `Demo matches cannot exceed ${DEMO_MAX_OVERS} overs.`
      : `Total overs must be a whole number between 1 and ${maxOvers}.`;
  }

  const hasWinner = values.tossWinner !== "";
  const hasDecision = values.tossDecision !== "";
  if (hasWinner !== hasDecision) {
    if (!hasWinner) {
      errors.tossWinner = "Select a toss winner or clear the toss decision.";
    }
    if (!hasDecision) {
      errors.tossDecision = "Select bat or bowl for the toss winner.";
    }
  } else if (hasWinner) {
    const validTeams = [teamA.toLowerCase(), teamB.toLowerCase()].filter(Boolean);
    if (!validTeams.includes(values.tossWinner.toLowerCase())) {
      errors.tossWinner = "Toss winner must be Team A or Team B.";
    }
  }

  return errors;
};

export const CreateMatchForm = ({ onCreated, onCancel }) => {
  const { user } = useAuth();
  const demoAdmin = isDemoAdmin(user);
  const maxOvers = getMaxTotalOvers(user);
  const [values, setValues] = useState({
    teamA: "",
    teamB: "",
    teamAShort: "",
    teamBShort: "",
    totalOvers: "20",
    tossWinner: "",
    tossDecision: "",
  });
  const [fieldErrors, setFieldErrors] = useState({});
  const [formError, setFormError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const handleChange = (event) => {
    const { name, value } = event.target;
    setValues((prev) => {
      const next = { ...prev, [name]: value };
      // If team names change and no longer match tossWinner selection, clear it cleanly
      if (name === "teamA" && prev.tossWinner === prev.teamA.trim() && prev.teamA.trim()) {
        next.tossWinner = value.trim();
      }
      if (name === "teamB" && prev.tossWinner === prev.teamB.trim() && prev.teamB.trim()) {
        next.tossWinner = value.trim();
      }
      return next;
    });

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

    const validationErrors = validateCreateForm(values, maxOvers, demoAdmin);
    if (Object.keys(validationErrors).length > 0) {
      setFieldErrors(validationErrors);
      return;
    }

    setSubmitting(true);
    setFieldErrors({});
    setFormError("");

    try {
      const payload = {
        teamA: values.teamA.trim(),
        teamB: values.teamB.trim(),
        teamAShort: values.teamAShort.trim() || undefined,
        teamBShort: values.teamBShort.trim() || undefined,
        totalOvers: Number(values.totalOvers),
        tossWinner: values.tossWinner ? values.tossWinner.trim() : undefined,
        tossDecision: values.tossDecision || undefined,
      };

      const data = await createAdminMatch(payload);
      if (data?.match?.matchId) {
        onCreated?.(data.match);
      } else {
        setFormError("Match was created, but the server returned an unexpected response.");
      }
    } catch (error) {
      const serverFields = {};
      if (Array.isArray(error?.errors)) {
        for (const issue of error.errors) {
          if (issue?.field && issue?.message) {
            serverFields[issue.field] = issue.message;
          }
        }
      }
      setFieldErrors(serverFields);
      setFormError(formatAdminApiError(error, "Unable to create match."));
    } finally {
      setSubmitting(false);
    }
  };

  const trimmedA = values.teamA.trim();
  const trimmedB = values.teamB.trim();

  return (
    <form className="admin-form-card" onSubmit={handleSubmit} noValidate>
      {formError && (
        <div className="form-alert" role="alert">
          {formError}
        </div>
      )}

      <div className="admin-form-grid">
        <div className="form-group">
          <label htmlFor="create-team-a" className="form-label">
            Team A Name *
          </label>
          <input
            id="create-team-a"
            name="teamA"
            type="text"
            className={`form-input ${fieldErrors.teamA ? "has-error" : ""}`}
            placeholder="e.g. India"
            value={values.teamA}
            onChange={handleChange}
            maxLength={60}
            disabled={submitting}
            aria-invalid={Boolean(fieldErrors.teamA)}
          />
          {fieldErrors.teamA && (
            <p className="field-error" role="alert">{fieldErrors.teamA}</p>
          )}
        </div>

        <div className="form-group">
          <label htmlFor="create-team-a-short" className="form-label">
            Team A Short Code (optional)
          </label>
          <input
            id="create-team-a-short"
            name="teamAShort"
            type="text"
            className={`form-input ${fieldErrors.teamAShort ? "has-error" : ""}`}
            placeholder="e.g. IND"
            value={values.teamAShort}
            onChange={handleChange}
            maxLength={10}
            disabled={submitting}
            aria-invalid={Boolean(fieldErrors.teamAShort)}
          />
          {fieldErrors.teamAShort && (
            <p className="field-error" role="alert">{fieldErrors.teamAShort}</p>
          )}
        </div>

        <div className="form-group">
          <label htmlFor="create-team-b" className="form-label">
            Team B Name *
          </label>
          <input
            id="create-team-b"
            name="teamB"
            type="text"
            className={`form-input ${fieldErrors.teamB ? "has-error" : ""}`}
            placeholder="e.g. Australia"
            value={values.teamB}
            onChange={handleChange}
            maxLength={60}
            disabled={submitting}
            aria-invalid={Boolean(fieldErrors.teamB)}
          />
          {fieldErrors.teamB && (
            <p className="field-error" role="alert">{fieldErrors.teamB}</p>
          )}
        </div>

        <div className="form-group">
          <label htmlFor="create-team-b-short" className="form-label">
            Team B Short Code (optional)
          </label>
          <input
            id="create-team-b-short"
            name="teamBShort"
            type="text"
            className={`form-input ${fieldErrors.teamBShort ? "has-error" : ""}`}
            placeholder="e.g. AUS"
            value={values.teamBShort}
            onChange={handleChange}
            maxLength={10}
            disabled={submitting}
            aria-invalid={Boolean(fieldErrors.teamBShort)}
          />
          {fieldErrors.teamBShort && (
            <p className="field-error" role="alert">{fieldErrors.teamBShort}</p>
          )}
        </div>

        <div className="form-group">
          <label htmlFor="create-overs" className="form-label">
            Total Overs *
          </label>
          <input
            id="create-overs"
            name="totalOvers"
            type="number"
            min={1}
            max={maxOvers}
            step={1}
            className={`form-input ${fieldErrors.totalOvers ? "has-error" : ""}`}
            value={values.totalOvers}
            onChange={handleChange}
            disabled={submitting}
            aria-invalid={Boolean(fieldErrors.totalOvers)}
          />
          {demoAdmin && !fieldErrors.totalOvers && (
            <p className="field-hint">
              Demo accounts can create matches up to {DEMO_MAX_OVERS} overs (max 5 matches).
            </p>
          )}
          {fieldErrors.totalOvers && (
            <p className="field-error" role="alert">{fieldErrors.totalOvers}</p>
          )}
        </div>

        <div className="form-group">
          <label htmlFor="create-toss-winner" className="form-label">
            Toss Winner (optional)
          </label>
          <select
            id="create-toss-winner"
            name="tossWinner"
            className={`form-input ${fieldErrors.tossWinner ? "has-error" : ""}`}
            value={values.tossWinner}
            onChange={handleChange}
            disabled={submitting || (!trimmedA && !trimmedB)}
            aria-invalid={Boolean(fieldErrors.tossWinner)}
          >
            <option value="">Default order (Team A bats first)</option>
            {trimmedA && <option value={trimmedA}>{trimmedA}</option>}
            {trimmedB && trimmedB.toLowerCase() !== trimmedA.toLowerCase() && (
              <option value={trimmedB}>{trimmedB}</option>
            )}
          </select>
          {fieldErrors.tossWinner && (
            <p className="field-error" role="alert">{fieldErrors.tossWinner}</p>
          )}
        </div>

        <div className="form-group">
          <label htmlFor="create-toss-decision" className="form-label">
            Toss Decision (optional)
          </label>
          <select
            id="create-toss-decision"
            name="tossDecision"
            className={`form-input ${fieldErrors.tossDecision ? "has-error" : ""}`}
            value={values.tossDecision}
            onChange={handleChange}
            disabled={submitting || !values.tossWinner}
            aria-invalid={Boolean(fieldErrors.tossDecision)}
          >
            <option value="">Select decision</option>
            <option value="bat">Bat</option>
            <option value="bowl">Bowl</option>
          </select>
          {fieldErrors.tossDecision && (
            <p className="field-error" role="alert">{fieldErrors.tossDecision}</p>
          )}
        </div>
      </div>

      <p className="panel-footnote">
        Match ID and batting order are assigned securely by the backend. New matches start with
        status <strong>Upcoming</strong> and do not start simulation automatically.
      </p>

      <div className="admin-form-actions">
        <button
          type="button"
          className="btn btn-outline"
          onClick={onCancel}
          disabled={submitting}
        >
          Cancel
        </button>
        <button type="submit" className="btn btn-primary" disabled={submitting}>
          {submitting ? "Creating match..." : "Create Match"}
        </button>
      </div>
    </form>
  );
};
