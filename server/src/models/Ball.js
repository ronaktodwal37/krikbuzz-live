import mongoose from "mongoose";

const integerValidator = {
  validator: Number.isInteger,
  message: "{PATH} must be an integer",
};

const ballSchema = new mongoose.Schema(
  {
    matchId: {
      type: String,
      required: [true, "matchId is required"],
      trim: true,
    },
    seq: {
      type: Number,
      required: [true, "seq is required"],
      min: [1, "seq must be at least 1"],
      validate: integerValidator,
    },
    innings: {
      type: Number,
      required: [true, "innings is required"],
      min: [1, "innings must be at least 1"],
      validate: integerValidator,
    },
    // Match cycle identifier (defaults to 1 for backward compatibility).
    // `seq` remains globally unique and monotonically increasing across cycles.
    cycle: {
      type: Number,
      default: 1,
      min: [1, "cycle must be at least 1"],
      validate: integerValidator,
    },
    over: {
      type: Number,
      required: [true, "over is required"],
      min: [0, "over cannot be negative"],
      validate: integerValidator,
    },
    // Legal-ball position within an over (1 to 6).
    // Wides and no-balls do not increment this value, so consecutive illegal
    // deliveries can share the same ballInOver.
    ballInOver: {
      type: Number,
      required: [true, "ballInOver is required"],
      min: [1, "ballInOver must be between 1 and 6"],
      max: [6, "ballInOver must be between 1 and 6"],
      validate: integerValidator,
    },
    batterRuns: {
      type: Number,
      default: 0,
      min: [0, "batterRuns cannot be negative"],
      validate: integerValidator,
    },
    extras: {
      type: Number,
      default: 0,
      min: [0, "extras cannot be negative"],
      validate: integerValidator,
    },
    extraType: {
      type: String,
      enum: ["none", "wide", "no-ball", "bye", "leg-bye"],
      default: "none",
    },
    totalRuns: {
      type: Number,
      required: [true, "totalRuns is required"],
      default: 0,
      min: [0, "totalRuns cannot be negative"],
      validate: integerValidator,
    },
    isWicket: {
      type: Boolean,
      default: false,
    },
    wicketType: {
      type: String,
      trim: true,
      default: null,
    },
    isLegalDelivery: {
      type: Boolean,
      default: true,
    },
    commentary: {
      type: String,
      default: "",
      trim: true,
    },
    commentaryStatus: {
      type: String,
      enum: ["none", "pending", "completed", "failed"],
      default: "none",
    },
    commentaryAttempts: {
      type: Number,
      default: 0,
      min: [0, "commentaryAttempts cannot be negative"],
      validate: integerValidator,
    },
    // Optional client-supplied key to make delivery retries idempotent.
    // Kept optional for backward compatibility; enforced as required by deliveryService.
    idempotencyKey: {
      type: String,
      trim: true,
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

// Cross-field cricket delivery rules
ballSchema.pre("validate", function () {
  // totalRuns must equal batterRuns + extras
  if (
    Number.isInteger(this.batterRuns) &&
    Number.isInteger(this.extras) &&
    Number.isInteger(this.totalRuns) &&
    this.totalRuns !== this.batterRuns + this.extras
  ) {
    this.invalidate("totalRuns", "totalRuns must equal batterRuns + extras");
  }

  // extraType rules (models one primary extraType per delivery; combined
  // no-ball + bye/leg-bye situations are not modeled yet)
  if (this.extraType === "none") {
    if (this.extras !== 0) {
      this.invalidate("extras", 'extras must be 0 when extraType is "none"');
    }
    if (this.isLegalDelivery !== true) {
      this.invalidate(
        "isLegalDelivery",
        'isLegalDelivery must be true when extraType is "none"'
      );
    }
  } else if (this.extraType === "wide") {
    if (Number.isInteger(this.extras) && this.extras < 1) {
      this.invalidate(
        "extras",
        'extras must be at least 1 when extraType is "wide"'
      );
    }
    if (Number.isInteger(this.batterRuns) && this.batterRuns !== 0) {
      this.invalidate(
        "batterRuns",
        'batterRuns must be 0 when extraType is "wide"'
      );
    }
    if (this.isLegalDelivery !== false) {
      this.invalidate(
        "isLegalDelivery",
        'isLegalDelivery must be false when extraType is "wide"'
      );
    }
  } else if (this.extraType === "no-ball") {
    if (Number.isInteger(this.extras) && this.extras < 1) {
      this.invalidate(
        "extras",
        'extras must be at least 1 when extraType is "no-ball"'
      );
    }
    if (this.isLegalDelivery !== false) {
      this.invalidate(
        "isLegalDelivery",
        'isLegalDelivery must be false when extraType is "no-ball"'
      );
    }
  } else if (this.extraType === "bye" || this.extraType === "leg-bye") {
    if (Number.isInteger(this.extras) && this.extras < 1) {
      this.invalidate(
        "extras",
        `extras must be at least 1 when extraType is "${this.extraType}"`
      );
    }
    if (Number.isInteger(this.batterRuns) && this.batterRuns !== 0) {
      this.invalidate(
        "batterRuns",
        `batterRuns must be 0 when extraType is "${this.extraType}"`
      );
    }
    if (this.isLegalDelivery !== true) {
      this.invalidate(
        "isLegalDelivery",
        `isLegalDelivery must be true when extraType is "${this.extraType}"`
      );
    }
  }

  // Wicket consistency rules
  const hasWicketType =
    typeof this.wicketType === "string" && this.wicketType.trim().length > 0;

  if (this.isWicket === false && hasWicketType) {
    this.invalidate(
      "wicketType",
      "wicketType must be empty when isWicket is false"
    );
  }

  if (this.isWicket === true && !hasWicketType) {
    this.invalidate(
      "wicketType",
      "wicketType is required when isWicket is true"
    );
  }
});

// Prevent duplicate ball sequence numbers within the same match.
// Also serves matchId-prefix queries.
ballSchema.index({ matchId: 1, seq: 1 }, { unique: true });

// Prevent duplicate logical deliveries per match when callers retry.
// Uses a partial filter (not sparse) so missing or null idempotencyKey values
// are excluded from uniqueness checks and never collide.
ballSchema.index(
  { matchId: 1, idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: "string" } },
  }
);

// Support cycle-scoped innings aggregates and pending commentary recovery.
ballSchema.index({ matchId: 1, cycle: 1, innings: 1, seq: 1 });
ballSchema.index({ matchId: 1, commentaryStatus: 1, seq: -1 });

const Ball = mongoose.model("Ball", ballSchema);

export default Ball;
