import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import mongoose from "mongoose";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const EXPECTED_TEST_DB_NAME = "krikbuzz_test";
const FORBIDDEN_DB_PATTERNS = [/krikbuzz_live/i, /prod(uction)?/i];
const FORBIDDEN_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "0.0.0.0"]);

const extractDbAndHosts = (rawUri) => {
  if (typeof rawUri !== "string" || rawUri.trim().length === 0) {
    throw new Error("MONGO_TEST_URI is missing or empty.");
  }

  const trimmed = rawUri.trim();
  const isSrv = trimmed.startsWith("mongodb+srv://");
  const isStd = trimmed.startsWith("mongodb://");
  if (!isSrv && !isStd) {
    throw new Error("MONGO_TEST_URI must start with mongodb:// or mongodb+srv://.");
  }

  // Extract authority/path without exposing credentials in error messages
  const withoutScheme = trimmed.slice(isSrv ? "mongodb+srv://".length : "mongodb://".length);
  const slashIndex = withoutScheme.indexOf("/");
  const queryIndex = withoutScheme.indexOf("?");
  const authorityEnd =
    slashIndex === -1
      ? queryIndex === -1
        ? withoutScheme.length
        : queryIndex
      : slashIndex;

  const authority = withoutScheme.slice(0, authorityEnd);
  const atIndex = authority.lastIndexOf("@");
  const hostPortList = atIndex === -1 ? authority : authority.slice(atIndex + 1);
  const hosts = hostPortList
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      if (entry.startsWith("[")) {
        const endBracket = entry.indexOf("]");
        return (endBracket === -1 ? entry : entry.slice(1, endBracket)).toLowerCase();
      }
      const colonIdx = entry.indexOf(":");
      return (colonIdx === -1 ? entry : entry.slice(0, colonIdx)).toLowerCase();
    });

  if (hosts.length === 0) {
    throw new Error("MONGO_TEST_URI does not specify any host.");
  }

  let dbName = "";
  if (slashIndex !== -1) {
    const afterSlash = withoutScheme.slice(slashIndex + 1);
    const dbEnd = afterSlash.indexOf("?");
    const rawDb = dbEnd === -1 ? afterSlash : afterSlash.slice(0, dbEnd);
    dbName = decodeURIComponent(rawDb).trim();
  }

  return { hosts, dbName };
};

const ALLOWED_TEST_MATCH_PREFIXES = [
  "phase6b2-test-",
  "phase6c4-test-",
  "test-delivery-",
  "test-pred-",
  "test-chat-",
];

export const assertSafeTestMatchId = (matchId) => {
  if (
    typeof matchId !== "string" ||
    matchId === "demo" ||
    !ALLOWED_TEST_MATCH_PREFIXES.some((prefix) => matchId.startsWith(prefix))
  ) {
    throw new Error(
      `Unsafe test matchId rejected: must start with one of ${ALLOWED_TEST_MATCH_PREFIXES.join(", ")} and never be "demo".`
    );
  }
};

/**
 * Loads server/.env strictly for MONGO_TEST_URI, clears sensitive/prod env vars
 * inside this test process, validates database isolation & replica-set support,
 * and connects the default Mongoose instance exclusively to `krikbuzz_test`.
 */
export const connectVerifiedTestDB = async () => {
  dotenv.config({ path: path.resolve(__dirname, "../.env") });

  const testUri = process.env.MONGO_TEST_URI;
  const devUri = process.env.MONGO_URI;

  if (!testUri || testUri.trim().length === 0) {
    throw new Error("MONGO_TEST_URI is required. Aborting without falling back to MONGO_URI.");
  }

  if (devUri && testUri.trim() === devUri.trim()) {
    throw new Error("MONGO_TEST_URI must not match MONGO_URI. Aborting.");
  }

  const { hosts, dbName } = extractDbAndHosts(testUri);

  for (const host of hosts) {
    if (FORBIDDEN_HOSTS.has(host) || host.endsWith(".local")) {
      throw new Error("MONGO_TEST_URI host rejected (local/loopback hosts are forbidden).");
    }
  }

  if (!dbName) {
    throw new Error(
      `MONGO_TEST_URI must explicitly specify database name "${EXPECTED_TEST_DB_NAME}".`
    );
  }

  for (const pattern of FORBIDDEN_DB_PATTERNS) {
    if (pattern.test(dbName)) {
      throw new Error("MONGO_TEST_URI database name rejected (matches forbidden dev/prod pattern).");
    }
  }

  if (dbName !== EXPECTED_TEST_DB_NAME) {
    throw new Error(
      `MONGO_TEST_URI database name must be exactly "${EXPECTED_TEST_DB_NAME}" (got "${dbName}").`
    );
  }

  // Isolate the test process from dev DB, Gemini API, and simulator startup flags
  delete process.env.MONGO_URI;
  delete process.env.GEMINI_API_KEY;
  process.env.SIMULATOR_ENABLED = "false";
  process.env.DEMO_AUTO_CYCLE = "false";
  process.env.ENABLE_AI_COMMENTARY = "false";

  await mongoose.connect(testUri.trim(), {
    serverSelectionTimeoutMS: 15000,
  });

  if (mongoose.connection.name !== EXPECTED_TEST_DB_NAME) {
    await mongoose.disconnect();
    throw new Error(
      `Connected database mismatch: expected "${EXPECTED_TEST_DB_NAME}", got "${mongoose.connection.name}".`
    );
  }

  const hello = await mongoose.connection.db.admin().command({ hello: 1 });
  const setName =
    typeof hello?.setName === "string" && hello.setName.trim().length > 0
      ? hello.setName.trim()
      : null;

  if (!setName) {
    await mongoose.disconnect();
    throw new Error("MONGO_TEST_URI target is not a replica set (missing hello.setName).");
  }

  if (!hello?.isWritablePrimary && !hello?.ismaster) {
    await mongoose.disconnect();
    throw new Error("MONGO_TEST_URI target is not a writable primary node.");
  }

  return {
    dbName: mongoose.connection.name,
    setName,
    isWritablePrimary: Boolean(hello.isWritablePrimary || hello.ismaster),
  };
};

export const disconnectVerifiedTestDB = async () => {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
};
