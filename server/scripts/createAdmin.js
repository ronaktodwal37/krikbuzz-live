import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import connectDB from "../src/config/db.js";
import User from "../src/models/User.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_ADMIN_NAME = "Admin Test";
const DEFAULT_ADMIN_EMAIL = "admin.test@krikbuzz.local";
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ALLOWED_NODE_ENVS = new Set(["development", "test"]);
const FORBIDDEN_DB_NAME_PATTERNS = [
  /(^|[-_])prod(uction)?([-_]|$)/i,
  /production/i,
];

const normalizeNodeEnv = (rawNodeEnv) =>
  String(rawNodeEnv || "").trim().toLowerCase();

const extractDatabaseName = (rawUri) => {
  const isSrv = rawUri.startsWith("mongodb+srv://");
  const isStd = rawUri.startsWith("mongodb://");
  if (!isSrv && !isStd) {
    return null;
  }

  const withoutScheme = rawUri.slice(
    isSrv ? "mongodb+srv://".length : "mongodb://".length
  );
  const slashIndex = withoutScheme.indexOf("/");
  if (slashIndex === -1) {
    return "";
  }

  const afterSlash = withoutScheme.slice(slashIndex + 1);
  const queryIndex = afterSlash.indexOf("?");
  const rawDb = queryIndex === -1 ? afterSlash : afterSlash.slice(0, queryIndex);
  try {
    return decodeURIComponent(rawDb).trim();
  } catch {
    return rawDb.trim();
  }
};

export const validateMongoTarget = (rawUri) => {
  if (typeof rawUri !== "string" || rawUri.trim().length === 0) {
    return {
      ok: false,
      code: "MISSING_MONGO_URI",
      message: "Missing required environment variable: MONGO_URI",
    };
  }

  const dbName = extractDatabaseName(rawUri.trim());
  if (dbName === null) {
    return {
      ok: false,
      code: "INVALID_MONGO_URI",
      message: "MONGO_URI must start with mongodb:// or mongodb+srv://.",
    };
  }

  if (!dbName) {
    return {
      ok: false,
      code: "MISSING_DB_NAME",
      message: "MONGO_URI must explicitly specify a target database name.",
    };
  }

  for (const pattern of FORBIDDEN_DB_NAME_PATTERNS) {
    if (pattern.test(dbName)) {
      return {
        ok: false,
        code: "PRODUCTION_DB_BLOCKED",
        message:
          "Refusing to run createAdmin.js against a production-like database name.",
      };
    }
  }

  return { ok: true, dbName };
};

export const hasCliPasswordFlag = (argv = []) =>
  argv.some(
    (arg) =>
      typeof arg === "string" &&
      (arg === "-p" ||
        arg === "--password" ||
        arg.startsWith("--password=") ||
        arg.startsWith("-p="))
  );

export const validateAdminProvisioningInput = ({
  name,
  email,
  password,
  nodeEnv = process.env.NODE_ENV,
  mongoUri,
  argv = [],
}) => {
  const normalizedEnv = normalizeNodeEnv(nodeEnv);

  if (normalizedEnv === "production") {
    return {
      ok: false,
      code: "PRODUCTION_BLOCKED",
      message: "Refusing to run createAdmin.js in production.",
    };
  }

  if (!ALLOWED_NODE_ENVS.has(normalizedEnv)) {
    return {
      ok: false,
      code: "ENVIRONMENT_NOT_ALLOWED",
      message:
        'Refusing to run createAdmin.js unless NODE_ENV is explicitly set to "development" or "test".',
    };
  }

  if (mongoUri !== undefined) {
    const dbCheck = validateMongoTarget(mongoUri);
    if (!dbCheck.ok) {
      return dbCheck;
    }
  }

  if (hasCliPasswordFlag(argv)) {
    return {
      ok: false,
      code: "CLI_PASSWORD_FORBIDDEN",
      message:
        "Do not pass passwords as command-line arguments. Use the ADMIN_TEST_PASSWORD environment variable.",
    };
  }

  const cleanName = typeof name === "string" ? name.trim() : "";
  const cleanEmail = typeof email === "string" ? email.trim().toLowerCase() : "";

  if (cleanName.length < 2 || cleanName.length > 100) {
    return {
      ok: false,
      code: "INVALID_NAME",
      message: "Admin name must be between 2 and 100 characters.",
    };
  }

  if (!EMAIL_PATTERN.test(cleanEmail)) {
    return {
      ok: false,
      code: "INVALID_EMAIL",
      message: "A valid admin email address is required.",
    };
  }

  if (typeof password !== "string" || password.trim().length === 0) {
    return {
      ok: false,
      code: "MISSING_PASSWORD",
      message: "Missing required environment variable: ADMIN_TEST_PASSWORD",
    };
  }

  if (password.length < 8 || password.length > 72) {
    return {
      ok: false,
      code: "INVALID_PASSWORD",
      message: "ADMIN_TEST_PASSWORD must be between 8 and 72 characters.",
    };
  }

  return {
    ok: true,
    data: { name: cleanName, email: cleanEmail, password },
  };
};

/**
 * Pure provisioning logic (accepts UserModel for isolated testing).
 * - Never overwrites an existing admin account.
 * - Never silently promotes an existing fan account.
 */
export const provisionAdminAccount = async ({
  UserModel = User,
  name = DEFAULT_ADMIN_NAME,
  email = DEFAULT_ADMIN_EMAIL,
  password,
  nodeEnv = process.env.NODE_ENV,
  argv = [],
}) => {
  const validated = validateAdminProvisioningInput({
    name,
    email,
    password,
    nodeEnv,
    argv,
  });

  if (!validated.ok) {
    const error = new Error(validated.message);
    error.code = validated.code;
    throw error;
  }

  const existingUser = await UserModel.findOne({ email: validated.data.email });
  if (existingUser) {
    return {
      created: false,
      reason:
        existingUser.role === "admin"
          ? "ADMIN_ALREADY_EXISTS"
          : "EMAIL_BELONGS_TO_NON_ADMIN",
      role: existingUser.role,
      email: validated.data.email,
    };
  }

  // Same bcryptjs hashing approach used by authController signup
  const salt = await bcrypt.genSalt(10);
  const hashedPassword = await bcrypt.hash(validated.data.password, salt);

  const adminUser = await UserModel.create({
    name: validated.data.name,
    email: validated.data.email,
    password: hashedPassword,
    role: "admin",
  });

  return {
    created: true,
    user: {
      id: adminUser._id.toString(),
      name: adminUser.name,
      email: adminUser.email,
      role: adminUser.role,
    },
  };
};

const runCli = async () => {
  dotenv.config({ path: path.resolve(__dirname, "../.env") });

  const validation = validateAdminProvisioningInput({
    name: process.env.ADMIN_TEST_NAME || DEFAULT_ADMIN_NAME,
    email: process.env.ADMIN_TEST_EMAIL || DEFAULT_ADMIN_EMAIL,
    password: process.env.ADMIN_TEST_PASSWORD,
    nodeEnv: process.env.NODE_ENV,
    mongoUri: process.env.MONGO_URI,
    argv: process.argv.slice(2),
  });

  if (!validation.ok) {
    console.error(validation.message);
    process.exitCode = 1;
    return;
  }

  try {
    await connectDB();

    const result = await provisionAdminAccount({
      UserModel: User,
      ...validation.data,
      nodeEnv: process.env.NODE_ENV,
      argv: process.argv.slice(2),
    });

    if (!result.created) {
      console.log(
        `Account already exists for ${result.email} (role: "${result.role}"). No duplicate created and no fields or roles were changed.`
      );
      return;
    }

    console.log("Admin test user created successfully:");
    console.log(`  ID:    ${result.user.id}`);
    console.log(`  Name:  ${result.user.name}`);
    console.log(`  Email: ${result.user.email}`);
    console.log(`  Role:  ${result.user.role}`);
  } catch (error) {
    if (error?.code === 11000) {
      console.log(
        "Account already exists. No duplicate created and no fields or roles were changed."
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

// Only execute CLI automatically when run directly (never when imported in tests)
const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isDirectExecution) {
  void runCli();
}
