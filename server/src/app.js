import express from "express";
import cors from "cors";
import helmet from "helmet";
import authRoutes from "./routes/authRoutes.js";
import matchRoutes from "./routes/matchRoutes.js";
import predictionRoutes from "./routes/predictionRoutes.js";
import chatRoutes from "./routes/chatRoutes.js";
import adminRoutes from "./routes/adminRoutes.js";
import {
    getAllowedClientOrigin,
    getTrustProxyHops,
    isExactAllowedOrigin,
} from "./utils/security.js";

const app = express();

// Trust proxy remains disabled (0) by default so arbitrary X-Forwarded-For headers
// cannot spoof req.ip. Set TRUST_PROXY_HOPS to the exact integer hop count only
// when deployed behind known trusted reverse proxy hop(s).
const trustProxyHops = getTrustProxyHops();
if (trustProxyHops > 0) {
    app.set("trust proxy", trustProxyHops);
}

// Security middleware
app.use(helmet());

// Strict CORS configuration (exact origin match, no wildcard in production)
const allowedOrigin = getAllowedClientOrigin();
if (process.env.NODE_ENV === "production" && !allowedOrigin) {
    console.warn(
        "[Security] CLIENT_URL is missing or invalid in production; cross-origin browser requests will be blocked."
    );
}

app.use(
    cors({
        origin: (origin, callback) => {
            // Allow non-browser requests with no Origin header (e.g. curl health checks)
            if (!origin) {
                return callback(null, true);
            }

            if (isExactAllowedOrigin(origin, allowedOrigin)) {
                return callback(null, true);
            }

            // Omit Access-Control-Allow-Origin for disallowed origins
            return callback(null, false);
        },
        exposedHeaders: ["Retry-After"],
    })
);

// Parse incoming JSON request bodies with an explicit size cap
app.use(express.json({ limit: "16kb" }));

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

// Admin match management routes (protect + adminOnly enforced inside router)
app.use("/api/admin", adminRoutes);

// 404 handler for unknown routes
app.use((req, res) => {
    res.status(404).json({
        message: "Route not found.",
    });
});

// Global error handler (never expose stack traces)
app.use((err, req, res, next) => {
    if (err?.type === "entity.too.large" || err?.status === 413) {
        return res.status(413).json({
            message: "Request body is too large. Maximum size is 16 KB.",
        });
    }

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
