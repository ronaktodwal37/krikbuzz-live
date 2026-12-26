import mongoose from "mongoose";

const integerValidator = {
  validator: Number.isInteger,
  message: "{PATH} must be an integer",
};

/**
 * Stores immutable summary snapshots of completed match cycles so an
 * always-live demo match can preserve full cycle history without growing a
 * single Match document unboundedly.
 */
const matchCycleArchiveSchema = new mongoose.Schema(
  {
    matchId: {
      type: String,
      required: [true, "matchId is required"],
      trim: true,
    },
    cycle: {
      type: Number,
      required: [true, "cycle is required"],
      min: [1, "cycle must be at least 1"],
      validate: integerValidator,
    },
    teamA: {
      type: String,
      required: true,
      trim: true,
    },
    teamB: {
      type: String,
      required: true,
      trim: true,
    },
    firstInningsScore: {
      type: Number,
      default: null,
    },
    target: {
      type: Number,
      default: null,
    },
    secondInningsRuns: {
      type: Number,
      default: 0,
      min: 0,
    },
    secondInningsWickets: {
      type: Number,
      default: 0,
      min: 0,
      max: 10,
    },
    secondInningsLegalBalls: {
      type: Number,
      default: 0,
      min: 0,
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
    startedAt: {
      type: Date,
      default: null,
    },
    completedAt: {
      type: Date,
      default: Date.now,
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

matchCycleArchiveSchema.index({ matchId: 1, cycle: 1 }, { unique: true });

const MatchCycleArchive = mongoose.model(
  "MatchCycleArchive",
  matchCycleArchiveSchema
);

export default MatchCycleArchive;
