import mongoose from "mongoose";

const chatMessageSchema = new mongoose.Schema(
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
    text: {
      type: String,
      required: [true, "text is required"],
      trim: true,
      minlength: [1, "Message cannot be empty"],
      maxlength: [500, "Message must be at most 500 characters"],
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

// Fast retrieval of latest approved messages per match
chatMessageSchema.index({ matchId: 1, createdAt: -1, _id: -1 });

// Helpful index for per-user queries
chatMessageSchema.index({ matchId: 1, userId: 1, createdAt: -1 });

const ChatMessage = mongoose.model("ChatMessage", chatMessageSchema);

export default ChatMessage;
