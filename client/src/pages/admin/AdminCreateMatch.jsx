import { CreateMatchForm } from "../../components/admin/CreateMatchForm.jsx";

export const AdminCreateMatch = ({ onNavigate }) => (
  <div className="admin-page">
    <div className="admin-page-head">
      <div>
        <h1 className="admin-page-title">Create Match</h1>
        <p className="admin-page-subtitle">
          Configure teams, total overs, and optional toss details.
        </p>
      </div>
      <button
        type="button"
        className="btn btn-outline"
        onClick={() => onNavigate("/admin")}
      >
        ← Back to Dashboard
      </button>
    </div>

    <CreateMatchForm
      onCreated={(match) =>
        onNavigate(`/admin/matches/${encodeURIComponent(match.matchId)}`)
      }
      onCancel={() => onNavigate("/admin")}
    />
  </div>
);
