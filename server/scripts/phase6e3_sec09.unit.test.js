import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import User from "../src/models/User.js";
import { signup, login } from "../src/controllers/authController.js";

const TEST_SECRET = "ephemeral-sec09-unit-test-secret-not-for-prod";
const TEST_USER_ID = new mongoose.Types.ObjectId();

const originalFindOne = User.findOne;
const originalCreate = User.create;
const originalCompare = bcrypt.compare;
const originalJwtSecret = process.env.JWT_SECRET;
const originalJwtExpiresIn = process.env.JWT_EXPIRES_IN;

const createMockRes = () => ({
  statusCode: 200,
  body: null,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(payload) {
    this.body = payload;
    return this;
  },
});

const runController = async (controller, body) => {
  const req = { body };
  const res = createMockRes();
  let nextError = null;
  await controller(req, res, (err) => {
    nextError = err ?? null;
  });
  return { res, nextError };
};

beforeEach(() => {
  process.env.JWT_SECRET = TEST_SECRET;
  delete process.env.JWT_EXPIRES_IN;
});

afterEach(() => {
  User.findOne = originalFindOne;
  User.create = originalCreate;
  bcrypt.compare = originalCompare;
  if (originalJwtSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = originalJwtSecret;
  if (originalJwtExpiresIn === undefined) delete process.env.JWT_EXPIRES_IN;
  else process.env.JWT_EXPIRES_IN = originalJwtExpiresIn;
});

describe("Phase 6E.3 SEC-09 — Login timing equalization & auth parity", () => {
  it("nonexistent email returns 401 and executes one bcrypt.compare against a valid cost-10 dummy hash", async () => {
    const compareCalls = [];
    User.findOne = () => ({ select: async () => null });
    bcrypt.compare = async (plain, hash) => {
      compareCalls.push({ plain, hash });
      return originalCompare(plain, hash);
    };

    const { res, nextError } = await runController(login, {
      email: "missing@example.com",
      password: "WrongPassword123!",
    });

    assert.equal(nextError, null);
    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.body, { message: "Invalid email or password." });
    assert.equal(compareCalls.length, 1);
    assert.match(compareCalls[0].hash, /^\$2[aby]\$10\$/);
    assert.equal(compareCalls[0].plain, "WrongPassword123!");
  });

  it("reuses the same dummy hash across multiple nonexistent-email login requests", async () => {
    const seenHashes = [];
    User.findOne = () => ({ select: async () => null });
    bcrypt.compare = async (_plain, hash) => {
      seenHashes.push(hash);
      return false;
    };

    await runController(login, { email: "a@example.com", password: "Password1!" });
    await runController(login, { email: "b@example.com", password: "Password2!" });

    assert.equal(seenHashes.length, 2);
    assert.equal(seenHashes[0], seenHashes[1]);
  });

  it("existing email with incorrect password returns identical 401 and executes one bcrypt.compare", async () => {
    const realHash = await bcrypt.hash("CorrectPass123!", 10);
    const compareCalls = [];
    User.findOne = () => ({
      select: async () => ({
        _id: TEST_USER_ID,
        name: "Fan User",
        email: "fan@example.com",
        password: realHash,
        role: "fan",
      }),
    });
    bcrypt.compare = async (plain, hash) => {
      compareCalls.push({ plain, hash });
      return originalCompare(plain, hash);
    };

    const { res, nextError } = await runController(login, {
      email: "fan@example.com",
      password: "WrongPassword123!",
    });

    assert.equal(nextError, null);
    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.body, { message: "Invalid email or password." });
    assert.equal(compareCalls.length, 1);
    assert.equal(compareCalls[0].hash, realHash);
  });

  it("invalid email format and missing credentials return 400 without DB lookup or bcrypt comparison", async () => {
    let findCalled = 0;
    let compareCalled = 0;
    User.findOne = () => {
      findCalled += 1;
      return { select: async () => null };
    };
    bcrypt.compare = async () => {
      compareCalled += 1;
      return false;
    };

    const badEmail = await runController(login, { email: "not-an-email", password: "abc" });
    assert.equal(badEmail.res.statusCode, 400);
    assert.equal(badEmail.res.body.message, "Validation failed");

    const missingCreds = await runController(login, {});
    assert.equal(missingCreds.res.statusCode, 400);
    assert.equal(missingCreds.res.body.message, "Validation failed");

    assert.equal(findCalled, 0);
    assert.equal(compareCalled, 0);
  });

  it("successful login returns 200 with token and public user excluding password", async () => {
    const now = new Date();
    const realHash = await bcrypt.hash("CorrectPass123!", 10);
    User.findOne = () => ({
      select: async () => ({
        _id: TEST_USER_ID,
        name: "Fan User",
        email: "fan@example.com",
        password: realHash,
        role: "fan",
        createdAt: now,
        updatedAt: now,
      }),
    });

    const { res, nextError } = await runController(login, {
      email: "fan@example.com",
      password: "CorrectPass123!",
    });

    assert.equal(nextError, null);
    assert.equal(res.statusCode, 200);
    assert.equal(typeof res.body.token, "string");
    assert.ok(res.body.token.split(".").length === 3);
    assert.equal(res.body.user.id, TEST_USER_ID.toString());
    assert.equal(res.body.user.email, "fan@example.com");
    assert.equal(res.body.user.role, "fan");
    assert.equal("password" in res.body.user, false);
  });

  it("preserves signup duplicate email HTTP 409 on both pre-check and concurrent 11000 race", async () => {
    // Pre-check 409
    User.findOne = async () => ({ _id: TEST_USER_ID, email: "dup@example.com" });
    const preCheck = await runController(signup, {
      name: "Dup User",
      email: "dup@example.com",
      password: "StrongPassword123!",
    });
    assert.equal(preCheck.nextError, null);
    assert.equal(preCheck.res.statusCode, 409);
    assert.deepEqual(preCheck.res.body, {
      message: "An account with this email already exists.",
    });

    // Concurrent duplicate-key 11000 race 409
    User.findOne = async () => null;
    User.create = async () => {
      const err = new Error("Duplicate key");
      err.code = 11000;
      throw err;
    };
    const race = await runController(signup, {
      name: "Dup User",
      email: "dup@example.com",
      password: "StrongPassword123!",
    });
    assert.equal(race.nextError, null);
    assert.equal(race.res.statusCode, 409);
    assert.deepEqual(race.res.body, {
      message: "An account with this email already exists.",
    });
  });
});
