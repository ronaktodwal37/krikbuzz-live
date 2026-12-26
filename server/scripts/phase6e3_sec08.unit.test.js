import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import User from "../src/models/User.js";
import generateToken from "../src/utils/generateToken.js";
import { protect } from "../src/middleware/authMiddleware.js";

const TEST_SECRET = "ephemeral-sec08-unit-test-secret-not-for-prod";
const OTHER_SECRET = "ephemeral-sec08-other-secret-not-for-prod";
const TEST_USER_ID = new mongoose.Types.ObjectId().toString();

const originalFindById = User.findById;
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

const decodePart = (segment) =>
  JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));

const encodePart = (obj) =>
  Buffer.from(JSON.stringify(obj)).toString("base64url");

const runProtect = async (authHeader) => {
  const req = { headers: authHeader === undefined ? {} : { authorization: authHeader } };
  const res = createMockRes();
  let nextCalled = false;
  let nextError = null;
  await protect(req, res, (err) => {
    nextCalled = true;
    nextError = err ?? null;
  });
  return { req, res, nextCalled, nextError };
};

beforeEach(() => {
  process.env.JWT_SECRET = TEST_SECRET;
  delete process.env.JWT_EXPIRES_IN;
  User.findById = async (id) =>
    id === TEST_USER_ID ? { _id: id, name: "Test User", role: "fan" } : null;
});

afterEach(() => {
  User.findById = originalFindById;
  if (originalJwtSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = originalJwtSecret;
  if (originalJwtExpiresIn === undefined) delete process.env.JWT_EXPIRES_IN;
  else process.env.JWT_EXPIRES_IN = originalJwtExpiresIn;
});

describe("Phase 6E.3 SEC-08 — Explicit HS256 JWT algorithm pinning", () => {
  it("generates HS256 tokens preserving sub and exp without iss or aud", () => {
    const token = generateToken(TEST_USER_ID);
    const parts = token.split(".");
    assert.equal(parts.length, 3);

    const header = decodePart(parts[0]);
    const payload = decodePart(parts[1]);

    assert.equal(header.alg, "HS256");
    assert.equal(payload.sub, TEST_USER_ID);
    assert.ok(Number.isInteger(payload.exp) && payload.exp > payload.iat);
    assert.equal("iss" in payload, false);
    assert.equal("aud" in payload, false);
  });

  it("accepts a valid HS256 token and attaches req.user", async () => {
    const token = generateToken(TEST_USER_ID);
    const { req, res, nextCalled, nextError } = await runProtect(`Bearer ${token}`);

    assert.equal(nextCalled, true);
    assert.equal(nextError, null);
    assert.equal(res.statusCode, 200);
    assert.equal(req.user._id, TEST_USER_ID);
    assert.equal(req.user.role, "fan");
  });

  it("rejects HS384 and HS512 tokens signed with the same secret", async () => {
    for (const alg of ["HS384", "HS512"]) {
      const token = jwt.sign({ sub: TEST_USER_ID }, TEST_SECRET, {
        algorithm: alg,
        expiresIn: "1h",
      });
      const { res, nextCalled } = await runProtect(`Bearer ${token}`);
      assert.equal(nextCalled, false, `Expected ${alg} token to be rejected`);
      assert.equal(res.statusCode, 401);
      assert.equal(res.body.message, "Invalid authentication token.");
    }
  });

  it("rejects an unsigned alg:none token", async () => {
    const now = Math.floor(Date.now() / 1000);
    const unsigned = `${encodePart({ alg: "none", typ: "JWT" })}.${encodePart({
      sub: TEST_USER_ID,
      iat: now,
      exp: now + 3600,
    })}.`;
    const { res, nextCalled } = await runProtect(`Bearer ${unsigned}`);
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.message, "Invalid authentication token.");
  });

  it("rejects an expired HS256 token with the existing expiration message", async () => {
    const expired = jwt.sign({ sub: TEST_USER_ID }, TEST_SECRET, {
      algorithm: "HS256",
      expiresIn: -10,
    });
    const { res, nextCalled } = await runProtect(`Bearer ${expired}`);
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.message, "Token has expired. Please log in again.");
  });

  it("rejects malformed tokens, missing Bearer prefix, invalid subject, and wrong secret", async () => {
    const malformed = await runProtect("Bearer not.a.jwt");
    assert.equal(malformed.nextCalled, false);
    assert.equal(malformed.res.statusCode, 401);
    assert.equal(malformed.res.body.message, "Invalid authentication token.");

    const missingBearer = await runProtect(generateToken(TEST_USER_ID));
    assert.equal(missingBearer.nextCalled, false);
    assert.equal(missingBearer.res.statusCode, 401);
    assert.equal(missingBearer.res.body.message, "Authentication required.");

    const missingHeader = await runProtect(undefined);
    assert.equal(missingHeader.nextCalled, false);
    assert.equal(missingHeader.res.statusCode, 401);
    assert.equal(missingHeader.res.body.message, "Authentication required.");

    const invalidSub = jwt.sign({ sub: "not-an-objectid" }, TEST_SECRET, {
      algorithm: "HS256",
      expiresIn: "1h",
    });
    const badSubRes = await runProtect(`Bearer ${invalidSub}`);
    assert.equal(badSubRes.nextCalled, false);
    assert.equal(badSubRes.res.statusCode, 401);
    assert.equal(badSubRes.res.body.message, "Invalid authentication token.");

    const wrongSecret = jwt.sign({ sub: TEST_USER_ID }, OTHER_SECRET, {
      algorithm: "HS256",
      expiresIn: "1h",
    });
    const wrongSecretRes = await runProtect(`Bearer ${wrongSecret}`);
    assert.equal(wrongSecretRes.nextCalled, false);
    assert.equal(wrongSecretRes.res.statusCode, 401);
    assert.equal(wrongSecretRes.res.body.message, "Invalid authentication token.");
  });
});
