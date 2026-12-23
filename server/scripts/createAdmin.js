import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import connectDB from "../src/config/db.js";
import User from "../src/models/User.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load server/.env without overriding variables already set in the shell
dotenv.config({ path: path.resolve(__dirname, "../.env") });

const ADMIN_NAME = "Admin Test";
const ADMIN_EMAIL = "admin.test@krikbuzz.local";

const createAdmin = async () => {
  if (process.env.NODE_ENV === "production") {
    console.error("Refusing to run createAdmin.js in production.");
    process.exitCode = 1;
    return;
  }

  const adminPassword = process.env.ADMIN_TEST_PASSWORD;

  if (!adminPassword || adminPassword.trim().length === 0) {
    console.error("Missing required environment variable: ADMIN_TEST_PASSWORD");
    process.exitCode = 1;
    return;
  }

  if (adminPassword.length < 8 || adminPassword.length > 72) {
    console.error("ADMIN_TEST_PASSWORD must be between 8 and 72 characters.");
    process.exitCode = 1;
    return;
  }

  if (!process.env.MONGO_URI) {
    console.error("Missing required environment variable: MONGO_URI");
    process.exitCode = 1;
    return;
  }

  try {
    await connectDB();

    const existingUser = await User.findOne({ email: ADMIN_EMAIL });
    if (existingUser) {
      console.log(
        `User already exists for ${ADMIN_EMAIL} (role: "${existingUser.role}"). No duplicate created and no fields were overwritten.`
      );
      return;
    }

    // Use the same bcryptjs hashing approach as authController signup
    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(adminPassword, salt);

    const adminUser = await User.create({
      name: ADMIN_NAME,
      email: ADMIN_EMAIL,
      password: hashedPassword,
      role: "admin",
    });

    console.log("Admin test user created successfully:");
    console.log(`  ID:    ${adminUser._id.toString()}`);
    console.log(`  Name:  ${adminUser.name}`);
    console.log(`  Email: ${adminUser.email}`);
    console.log(`  Role:  ${adminUser.role}`);
  } catch (error) {
    if (error?.code === 11000) {
      console.log(
        `User already exists for ${ADMIN_EMAIL}. No duplicate created and no fields were overwritten.`
      );
      return;
    }
    console.error("Failed to create admin test user:", error.message);
    process.exitCode = 1;
  } finally {
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
      console.log("MongoDB disconnected.");
    }
  }
};

createAdmin();
