import mongoose from "mongoose";

export const PREDICTION_BUCKETS = ["0-5", "6-10", "11+"];

const integerValidator = {
  validator: Number.isInteger,
  message: "{PATH} must be an integer",
};

const predictionSchema = new mongoose.Schema(
  {
    matchId: {
      type: String,
      required: [true, "matchId is required"],
      trim: true,
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: [true, "userId is required"],
    },
    innings: {
      type: Number,
      required: [true, "innings is required"],
      min: [1, "innings must be at least 1"],
      validate: integerValidator,
    },
    // Isolates predictions across cycles of an always-live match.
    // Legacy documents without `cycle` are treated as cycle 1.
    cycle: {
      type: Number,
      default: 1,
      min: [1, "cycle must be at least 1"],
      validate: integerValidator,
    },
    // Zero-indexed over number matching scoringService.js: Math.floor(legalBalls / 6)
    over: {
      type: Number,
      required: [true, "over is required"],
      min: [0, "over cannot be negative"],
      validate: integerValidator,
    },
    bucket: {
      type: String,
      enum: PREDICTION_BUCKETS,
      required: [true, "bucket is required"],
    },
    actualBucket: {
      type: String,
      enum: {
        values: [...PREDICTION_BUCKETS, null],
        message: "actualBucket must be one of 0-5, 6-10, 11+, or null",
      },
      default: null,
    },
    points: {
      type: Number,
      default: 0,
      min: [0, "points cannot be negative"],
      validate: integerValidator,
    },
    isSettled: {
      type: Boolean,
      default: false,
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

// One prediction per user per over per innings per cycle per match.
// NOTE: On an existing DB with the legacy 4-field unique index, drop the old
// index manually only when migrating that DB to multi-cycle mode.
predictionSchema.index(
  { matchId: 1, cycle: 1, userId: 1, innings: 1, over: 1 },
  { unique: true }
);

// Fast lookup when settling an over within a cycle
predictionSchema.index({ matchId: 1, cycle: 1, innings: 1, over: 1, isSettled: 1 });

const Prediction = mongoose.model("Prediction", predictionSchema);

export default Prediction;
