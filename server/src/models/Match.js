import mongoose from "mongoose";

const integerValidator = {
  validator: Number.isInteger,
  message: "{PATH} must be an integer",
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
    status: {
      type: String,
      enum: ["upcoming", "live", "completed"],
      default: "upcoming",
    },
    currentInnings: {
      type: Number,
      default: 1,
      min: [1, "currentInnings must be at least 1"],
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

// Ensure teamA and teamB are not the same team (case-insensitive)
matchSchema.pre("validate", function () {
  if (typeof this.teamA !== "string" || typeof this.teamB !== "string") {
    return;
  }

  const teamA = this.teamA.trim().toLowerCase();
  const teamB = this.teamB.trim().toLowerCase();

  if (teamA && teamB && teamA === teamB) {
    this.invalidate("teamB", "teamA and teamB must be different teams");
  }
});

const Match = mongoose.model("Match", matchSchema);

export default Match;
