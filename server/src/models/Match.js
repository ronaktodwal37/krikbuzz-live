import mongoose from "mongoose";
import { resolveBattingOrder } from "../utils/matchToss.js";

const integerValidator = {
  validator: Number.isInteger,
  message: "{PATH} must be an integer",
};

const optionalShortNameValidator = {
  maxlength: [10, "{PATH} must be at most 10 characters"],
};

const matchSchema = new mongoose.Schema(
  {
    matchId: {
      type: String,
      required: [true, "matchId is required"],
      unique: true, // Automatically creates a unique index in MongoDB
      trim: true,
    },
    teamA: {
      type: String,
      required: [true, "teamA is required"],
      trim: true,
    },
    teamB: {
      type: String,
      required: [true, "teamB is required"],
      trim: true,
    },
    teamAShort: {
      type: String,
      trim: true,
      default: "",
      ...optionalShortNameValidator,
    },
    teamBShort: {
      type: String,
      trim: true,
      default: "",
      ...optionalShortNameValidator,
    },
    totalOvers: {
      type: Number,
      default: 20,
      min: [1, "totalOvers must be at least 1"],
      max: [50, "totalOvers cannot exceed 50"],
      validate: integerValidator,
    },
    tossWinner: {
      type: String,
      trim: true,
      default: null,
    },
    tossDecision: {
      type: String,
      enum: {
        values: ["bat", "bowl", null],
        message: 'tossDecision must be "bat", "bowl", or null',
      },
      default: null,
    },
    firstBattingTeam: {
      type: String,
      trim: true,
      default: "",
    },
    secondBattingTeam: {
      type: String,
      trim: true,
      default: "",
    },
    status: {
      type: String,
      enum: ["upcoming", "live", "paused", "completed"],
      default: "upcoming",
    },
    currentInnings: {
      type: Number,
      default: 1,
      min: [1, "currentInnings must be at least 1"],
      validate: integerValidator,
    },
    // Monotonically increasing match cycle number for continuously cycling demo matches.
    // Legacy documents without `cycle` are treated as cycle 1.
    cycle: {
      type: Number,
      default: 1,
      min: [1, "cycle must be at least 1"],
      validate: integerValidator,
    },
    battingTeam: {
      type: String,
      trim: true,
      default: "",
    },
    bowlingTeam: {
      type: String,
      trim: true,
      default: "",
    },
    totalRuns: {
      type: Number,
      default: 0,
      min: [0, "totalRuns cannot be negative"],
      validate: integerValidator,
    },
    wickets: {
      type: Number,
      default: 0,
      min: [0, "wickets cannot be negative"],
      max: [10, "wickets cannot exceed 10"],
      validate: integerValidator,
    },
    legalBalls: {
      type: Number,
      default: 0,
      min: [0, "legalBalls cannot be negative"],
      validate: integerValidator,
    },
    firstInningsScore: {
      type: Number,
      default: null,
      min: [0, "firstInningsScore cannot be negative"],
      validate: {
        validator: (value) => value === null || Number.isInteger(value),
        message: "{PATH} must be an integer or null",
      },
    },
    target: {
      type: Number,
      default: null,
      min: [1, "target must be at least 1"],
      validate: {
        validator: (value) => value === null || Number.isInteger(value),
        message: "{PATH} must be an integer or null",
      },
    },
    result: {
      type: String,
      trim: true,
      default: null,
      maxlength: [200, "result must be at most 200 characters"],
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    isDemo: {
      type: Boolean,
      default: false,
    },
    startedAt: {
      type: Date,
      default: null,
    },
    pausedAt: {
      type: Date,
      default: null,
    },
    completedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (_doc, ret) => {
        delete ret.__v;
        return ret;
      },
    },
    toObject: {
      transform: (_doc, ret) => {
        delete ret.__v;
        return ret;
      },
    },
  }
);

// Ensure teamA and teamB differ (case-insensitive) and derive canonical
// server-side batting order from optional toss configuration.
matchSchema.pre("validate", function () {
  if (typeof this.teamA !== "string" || typeof this.teamB !== "string") {
    return;
  }

  const teamA = this.teamA.trim();
  const teamB = this.teamB.trim();

  if (!teamA || !teamB) {
    return;
  }

  if (teamA.toLowerCase() === teamB.toLowerCase()) {
    this.invalidate("teamB", "teamA and teamB must be different teams");
    return;
  }

  const hasToss =
    (typeof this.tossWinner === "string" && this.tossWinner.trim() !== "") ||
    (typeof this.tossDecision === "string" && this.tossDecision.trim() !== "");

  if (hasToss || this.isNew) {
    try {
      const resolved = resolveBattingOrder({
        teamA,
        teamB,
        tossWinner: this.tossWinner,
        tossDecision: this.tossDecision,
      });
      this.tossWinner = resolved.tossWinner;
      this.tossDecision = resolved.tossDecision;
      this.firstBattingTeam = resolved.firstBattingTeam;
      this.secondBattingTeam = resolved.secondBattingTeam;
    } catch (error) {
      this.invalidate(error.field || "tossWinner", error.message);
    }
  }
});

matchSchema.index({ isDemo: 1, createdBy: 1, createdAt: -1 });

const Match = mongoose.model("Match", matchSchema);

export default Match;
