import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  predictionUserLimiter,
  predictionIpLimiter,
  leaderboardIpLimiter,
  chatAttemptUserLimiter,
  chatAttemptIpLimiter,
  askMatchUserLimiter,
  askMatchIpLimiter,
} from "../src/middleware/rateLimitMiddleware.js";
import predictionRoutes from "../src/routes/predictionRoutes.js";
import { protect } from "../src/middleware/authMiddleware.js";
import {
  submitPrediction,
  getMatchLeaderboard,
} from "../src/controllers/predictionController.js";

const invokeLimiter = (limiter, req) => {
  const headers = {};
  const res = {
    statusCode: 200,
    body: null,
    headers,
    set(name, value) {
      headers[String(name).toLowerCase()] = value;
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };

  let nextCalled = false;
  limiter(req, res, () => {
    nextCalled = true;
  });

  return { nextCalled, statusCode: res.statusCode, body: res.body, headers };
};

describe("Phase 6E.3 SEC-10 — Prediction & leaderboard middleware ordering", () => {
  it("applies exact middleware order on POST /:id/predictions and GET /:id/leaderboard", () => {
    const postLayer = predictionRoutes.stack.find(
      (layer) => layer.route?.path === "/:id/predictions" && layer.route.methods.post
    );
    assert.ok(postLayer, "POST /:id/predictions route must exist");
    assert.deepEqual(
      postLayer.route.stack.map((item) => item.handle),
      [protect, predictionUserLimiter, predictionIpLimiter, submitPrediction]
    );

    const getLayer = predictionRoutes.stack.find(
      (layer) => layer.route?.path === "/:id/leaderboard" && layer.route.methods.get
    );
    assert.ok(getLayer, "GET /:id/leaderboard route must exist");
    assert.deepEqual(
      getLayer.route.stack.map((item) => item.handle),
      [leaderboardIpLimiter, getMatchLeaderboard]
    );
  });
});

describe("Phase 6E.3 SEC-10 — Prediction & leaderboard rate limiters", () => {
  it("predictionUserLimiter allows 20 requests, blocks 21st with 429 + Retry-After, and isolates users", () => {
    const alice = { user: { _id: "sec10-alice" }, ip: "198.51.100.10" };
    const bob = { user: { _id: "sec10-bob" }, ip: "198.51.100.10" };

    for (let i = 1; i <= 20; i += 1) {
      assert.equal(invokeLimiter(predictionUserLimiter, alice).nextCalled, true);
    }

    const blocked = invokeLimiter(predictionUserLimiter, alice);
    assert.equal(blocked.nextCalled, false);
    assert.equal(blocked.statusCode, 429);
    assert.ok(Number(blocked.headers["retry-after"]) >= 1);

    // Distinct user on the same IP remains unaffected
    assert.equal(invokeLimiter(predictionUserLimiter, bob).nextCalled, true);
  });

  it("predictionIpLimiter allows 60 requests, blocks 61st with 429 + Retry-After, and isolates trusted IPs", () => {
    const reqIpA = (n) => ({ user: { _id: `sec10-ipa-${n}` }, ip: "::ffff:203.0.113.31" });
    const reqIpB = { user: { _id: "sec10-ipb-1" }, ip: "::ffff:203.0.113.32" };

    for (let i = 1; i <= 60; i += 1) {
      assert.equal(invokeLimiter(predictionIpLimiter, reqIpA(i)).nextCalled, true);
    }

    const blocked = invokeLimiter(predictionIpLimiter, reqIpA(61));
    assert.equal(blocked.nextCalled, false);
    assert.equal(blocked.statusCode, 429);
    assert.ok(Number(blocked.headers["retry-after"]) >= 1);

    // Distinct trusted IP remains unaffected
    assert.equal(invokeLimiter(predictionIpLimiter, reqIpB).nextCalled, true);
  });

  it("leaderboardIpLimiter allows 60 requests, blocks 61st with 429 + Retry-After, and isolates IPs", () => {
    const ipA = { ip: "198.51.100.81" };
    const ipB = { ip: "198.51.100.82" };

    for (let i = 1; i <= 60; i += 1) {
      assert.equal(invokeLimiter(leaderboardIpLimiter, ipA).nextCalled, true);
    }

    const blocked = invokeLimiter(leaderboardIpLimiter, ipA);
    assert.equal(blocked.nextCalled, false);
    assert.equal(blocked.statusCode, 429);
    assert.ok(Number(blocked.headers["retry-after"]) >= 1);

    // Distinct IP remains unaffected
    assert.equal(invokeLimiter(leaderboardIpLimiter, ipB).nextCalled, true);
  });

  it("keeps prediction and leaderboard limiters completely independent from chat and Ask Match limiters", () => {
    const userReq = { user: { _id: "sec10-cross-user" }, ip: "203.0.113.99" };

    // Exhaust predictionUserLimiter, predictionIpLimiter, and leaderboardIpLimiter
    for (let i = 1; i <= 20; i += 1) {
      assert.equal(invokeLimiter(predictionUserLimiter, userReq).nextCalled, true);
    }
    assert.equal(invokeLimiter(predictionUserLimiter, userReq).statusCode, 429);

    for (let i = 1; i <= 60; i += 1) {
      assert.equal(invokeLimiter(predictionIpLimiter, userReq).nextCalled, true);
      assert.equal(invokeLimiter(leaderboardIpLimiter, userReq).nextCalled, true);
    }
    assert.equal(invokeLimiter(predictionIpLimiter, userReq).statusCode, 429);
    assert.equal(invokeLimiter(leaderboardIpLimiter, userReq).statusCode, 429);

    // Chat and Ask Match limiters must remain completely unaffected
    assert.equal(invokeLimiter(chatAttemptUserLimiter, userReq).nextCalled, true);
    assert.equal(invokeLimiter(chatAttemptIpLimiter, userReq).nextCalled, true);
    assert.equal(invokeLimiter(askMatchUserLimiter, userReq).nextCalled, true);
    assert.equal(invokeLimiter(askMatchIpLimiter, userReq).nextCalled, true);
  });
});
