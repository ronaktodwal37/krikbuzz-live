import "dotenv/config";
import { createServer } from "node:http";
import app from "./app.js";
import connectDB from "./config/db.js";

const PORT = process.env.PORT || 5001;

const server = createServer(app);

const startServer = async () => {
  try {
    // Connect to MongoDB before starting the server
    await connectDB();

    // Start Express server
    server.listen(PORT, () => {
      console.log(`Krikbuzz Live backend running on port ${PORT}`);
    });
  } catch (error) {
    console.error("Server startup failed:", error.message);
    process.exit(1);
  }
};

startServer();