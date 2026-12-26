import "dotenv/config";
import { createServer } from "node:http";
import mongoose from "mongoose";
import app from "./app.js";
import connectDB from "./config/db.js";
import {
  DEMO_MATCH_ID,
  initializeDemoMatch,
} from "./services/demoMatchService.js";
import {
  initWebSocket,
  closeWebSocket,
} from "./services/websocketService.js";
import {
  startSimulator,
  stopSimulator,
} from "./services/matchSimulator.js";
import { logGeminiStartupDiagnostics } from "./services/geminiService.js";

const PORT = process.env.PORT || 5001;

const server = createServer(app);

let isShuttingDown = false;

const shutdown = async (signal) => {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;
  console.log(`Received ${signal}. Shutting down gracefully...`);

  stopSimulator();
  await closeWebSocket();

  await new Promise((resolve) => {
    server.close(() => resolve());
  });

  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }

  process.exit(0);
};

process.on("SIGINT", () => {
  void shutdown("SIGINT");
});

process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});

const startServer = async () => {
  try {
    // 1. Connect to MongoDB before starting the server
    await connectDB();

    // 2. Ensure demo match exists without resetting any existing state
    const demoMatch = await initializeDemoMatch();

    // 3. Attach WebSocket server to the existing HTTP server (path: /ws)
    initWebSocket(server);

    // Log safe Gemini configuration summary (boolean key presence + model ID only)
    logGeminiStartupDiagnostics();

    // 4. Start HTTP server on port 5001
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(PORT, () => {
        server.off("error", reject);
        console.log(`Krikbuzz Live backend running on port ${PORT}`);
        resolve();
      });
    });

    // 5. Start simulator only after DB, demo match, and WebSocket are ready.
    //    - A live match starts immediately and auto-cycles after completion unless DEMO_AUTO_CYCLE=false.
    //    - A pre-existing completed match is NEVER modified or restarted unless DEMO_AUTO_CYCLE=true is explicitly set.
    const simulatorEnabled =
      String(process.env.SIMULATOR_ENABLED || "true").toLowerCase() !== "false";
    const explicitAutoCycle =
      String(process.env.DEMO_AUTO_CYCLE || "").toLowerCase() === "true";

    if (!simulatorEnabled) {
      console.log("[Simulator] Disabled via SIMULATOR_ENABLED=false.");
    } else if (demoMatch.status === "live") {
      const autoCycle =
        String(process.env.DEMO_AUTO_CYCLE || "true").toLowerCase() !== "false";
      startSimulator(DEMO_MATCH_ID, { autoCycle });
    } else if (demoMatch.status === "completed" && explicitAutoCycle) {
      console.log(
        `[Simulator] Demo match "${DEMO_MATCH_ID}" is completed; DEMO_AUTO_CYCLE=true explicitly enabled next cycle.`
      );
      startSimulator(DEMO_MATCH_ID, { autoCycle: true });
    } else {
      console.log(
        `[Simulator] Demo match "${DEMO_MATCH_ID}" has status "${demoMatch.status}". Preserving completed match and skipping simulator startup.`
      );
    }
  } catch (error) {
    console.error("Server startup failed:", error.message);
    stopSimulator();
    await closeWebSocket();
    process.exit(1);
  }
};

startServer();