import express from "express";
import cors from "cors";
import helmet from "helmet";
import authRoutes from "./routes/authRoutes.js";
import matchRoutes from "./routes/matchRoutes.js";
import predictionRoutes from "./routes/predictionRoutes.js";
import chatRoutes from "./routes/chatRoutes.js";
import { protect, adminOnly } from "./middleware/authMiddleware.js";

const app = express();

// Security middleware
app.use(helmet());

// Allow frontend to communicate with backend
app.use(
    cors({
        origin: process.env.CLIENT_URL || "http://localhost:5173",
    })
);

// Parse incoming JSON request bodies
app.use(express.json());

// Health check API
app.get("/api/health", (req, res) => {
    res.status(200).json({
        status: "ok",
    });
});

// Authentication routes
app.use("/api/auth", authRoutes);

// Match routes
app.use("/api/matches", matchRoutes);

// Prediction and leaderboard routes
app.use("/api/matches", predictionRoutes);

// Fan chat and Ask the Match routes
app.use("/api/matches", chatRoutes);

// Temporary admin authorization test endpoint
app.get("/api/admin/test", protect, adminOnly, (req, res) => {
    res.status(200).json({
        message: "Admin access granted.",
    });
});

// 404 handler for unknown routes
app.use((req, res) => {
    res.status(404).json({
        message: "Route not found.",
    });
});

// Global error handler (never expose stack traces)
app.use((err, req, res, next) => {
    if (err instanceof SyntaxError && err.status === 400 && "body" in err) {
        return res.status(400).json({
            message: "Invalid JSON payload.",
        });
    }

    console.error("Unhandled error:", err.message);
    return res.status(500).json({
        message: "Internal server error.",
    });
});

export default app;
