import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  createRateLimiter,
  chatAttemptUserLimiter,
  chatAttemptIpLimiter,
  askMatchUserLimiter,
  askMatchIpLimiter,
} from "../src/middleware/rateLimitMiddleware.js";
import chatRoutes from "../src/routes/chatRoutes.js";
import { protect } from "../src/middleware/authMiddleware.js";
import { submitChatMessage } from "../src/controllers/chatController.js";
import Match from "../src/models/Match.js";
import ChatMessage from "../src/models/ChatMessage.js";
import {
  postChatMessage,
  resetChatRateLimits,
} from "../src/services/chatService.js";
import { setGeminiClientOverride } from "../src/services/geminiService.js";
import { getTrustedClientIp } from "../src/utils/security.js";

const originalMatchExists = Match.exists;
const originalChatCreate = ChatMessage.create;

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

afterEach(() => {
  Match.exists = originalMatchExists;
  ChatMessage.create = originalChatCreate;
  setGeminiClientOverride(null);
  resetChatRateLimits();
});

describe("Phase 6E.3 SEC-02 — Route middleware ordering", () => {
  it("attaches protect -> chatAttemptUserLimiter -> chatAttemptIpLimiter -> submitChatMessage on POST /:id/chat", () => {
    const postChatLayer = chatRoutes.stack.find(
      (layer) => layer.route?.path === "/:id/chat" && layer.route.methods.post
    );
    assert.ok(postChatLayer, "POST /:id/chat route must exist");

    const handlers = postChatLayer.route.stack.map((item) => item.handle);
    assert.deepEqual(handlers, [
      protect,
      chatAttemptUserLimiter,
      chatAttemptIpLimiter,
      submitChatMessage,
    ]);
  });
});

describe("Phase 6E.3 SEC-02 — Outer chat attempt rate limiters", () => {
  it("user limiter allows 30 attempts and blocks the 31st with 429 and Retry-After; users are isolated", () => {
    const reqAlice = { user: { _id: "sec02-user-alice" }, ip: "198.51.100.10" };
    const reqBob = { user: { _id: "sec02-user-bob" }, ip: "198.51.100.10" };

    for (let i = 1; i <= 30; i += 1) {
      const result = invokeLimiter(chatAttemptUserLimiter, reqAlice);
      assert.equal(result.nextCalled, true, `Alice attempt ${i} should pass`);
    }

    const blocked = invokeLimiter(chatAttemptUserLimiter, reqAlice);
    assert.equal(blocked.nextCalled, false);
    assert.equal(blocked.statusCode, 429);
    assert.ok(Number(blocked.headers["retry-after"]) >= 1);
    assert.match(blocked.body.message, /too many chat attempts/i);

    // Bob on the exact same IP remains unaffected
    const bobRes = invokeLimiter(chatAttemptUserLimiter, reqBob);
    assert.equal(bobRes.nextCalled, true);
  });

  it("IP limiter allows 60 attempts and blocks the 61st with 429 and Retry-After; IPs are isolated and honor SEC-04 trusted IP", () => {
    const ipAReq = (id) => ({
      user: { _id: id },
      ip: "::ffff:203.0.113.10",
      headers: { "x-forwarded-for": "1.2.3.4" }, // ignored when req.ip comes from Express trust proxy
    });
    const ipBReq = {
      user: { _id: "sec02-ipb-user" },
      ip: "::ffff:203.0.113.20",
    };

    assert.equal(getTrustedClientIp(ipAReq("u")), "203.0.113.10");

    for (let i = 1; i <= 60; i += 1) {
      const result = invokeLimiter(chatAttemptIpLimiter, ipAReq(`sec02-ipa-${i}`));
      assert.equal(result.nextCalled, true, `IP A attempt ${i} should pass`);
    }

    const blocked = invokeLimiter(chatAttemptIpLimiter, ipAReq("sec02-ipa-61"));
    assert.equal(blocked.nextCalled, false);
    assert.equal(blocked.statusCode, 429);
    assert.ok(Number(blocked.headers["retry-after"]) >= 1);
    assert.match(blocked.body.message, /too many chat requests/i);

    // Distinct trusted IP B remains unaffected
    const ipBRes = invokeLimiter(chatAttemptIpLimiter, ipBReq);
    assert.equal(ipBRes.nextCalled, true);
  });

  it("keeps Ask Match limiters completely independent from chat limiters", () => {
    const sharedUser = { user: { _id: "sec02-indep-user" }, ip: "203.0.113.77" };
    // Exhaust Ask Match user limiter (10/min) does NOT affect chatAttemptUserLimiter or IP limiter
    for (let i = 1; i <= 10; i += 1) {
      assert.equal(invokeLimiter(askMatchUserLimiter, sharedUser).nextCalled, true);
    }
    assert.equal(invokeLimiter(askMatchUserLimiter, sharedUser).statusCode, 429);

    assert.equal(invokeLimiter(chatAttemptUserLimiter, sharedUser).nextCalled, true);
    assert.equal(invokeLimiter(chatAttemptIpLimiter, sharedUser).nextCalled, true);
    assert.equal(invokeLimiter(askMatchIpLimiter, { ip: "203.0.113.78" }).nextCalled, true);
  });

  it("counts rejected (422) and Gemini-failed (503) attempts toward the outer limiter while leaving the inner 5/10s accepted quota unchanged", async () => {
    const userLimiter = createRateLimiter({
      windowMs: 60 * 1000,
      max: 30,
      keyPrefix: "sec02-test-user",
      keyGenerator: (req) => req.user._id.toString(),
    });

    Match.exists = async () => ({ _id: "m1" });
    ChatMessage.create = async ({ matchId, userId, text }) => ({
      _id: `msg-${Math.random().toString(36).slice(2, 8)}`,
      matchId,
      userId,
      text,
      createdAt: new Date(),
    });

    const req = { user: { _id: "sec02-combo-user", name: "Alice" }, ip: "198.51.100.55" };

    // 1) 15 abusive rejections (422) consume outer attempts ONLY, NOT inner accepted quota
    setGeminiClientOverride({
      models: {
        generateContent: async () => ({
          text: JSON.stringify({
            allowed: false,
            category: "abuse",
            reason: "Abusive content.",
          }),
        }),
      },
    });
    for (let i = 1; i <= 15; i += 1) {
      assert.equal(invokeLimiter(userLimiter, req).nextCalled, true);
      await assert.rejects(
        () => postChatMessage({ matchId: "m1", userId: req.user._id, userName: "Alice", text: "bad" }),
        (err) => err.statusCode === 422 && err.code === "MESSAGE_REJECTED"
      );
    }

    // 2) 10 Gemini failures (503) consume outer attempts ONLY, NOT inner accepted quota
    setGeminiClientOverride({
      models: {
        generateContent: async () => {
          throw new Error("Simulated Gemini outage");
        },
      },
    });
    for (let i = 1; i <= 10; i += 1) {
      assert.equal(invokeLimiter(userLimiter, req).nextCalled, true);
      await assert.rejects(
        () => postChatMessage({ matchId: "m1", userId: req.user._id, userName: "Alice", text: "hi" }),
        (err) => err.statusCode === 503 && err.code === "AI_UNAVAILABLE"
      );
    }

    // 3) All 5 inner accepted slots (25 + 5 = 30 outer attempts) still succeed!
    setGeminiClientOverride({
      models: {
        generateContent: async () => ({
          text: JSON.stringify({
            allowed: true,
            category: "safe",
            reason: "Friendly message.",
          }),
        }),
      },
    });
    for (let i = 1; i <= 5; i += 1) {
      assert.equal(invokeLimiter(userLimiter, req).nextCalled, true);
      const saved = await postChatMessage({
        matchId: "m1",
        userId: req.user._id,
        userName: "Alice",
        text: `Valid message ${i}`,
      });
      assert.equal(saved.text, `Valid message ${i}`);
    }

    // 4) Inner 5/10s quota blocks a 6th accepted message even independently of outer limiter
    await assert.rejects(
      () =>
        postChatMessage({
          matchId: "m1",
          userId: req.user._id,
          userName: "Alice",
          text: "Valid message 6",
        }),
      (err) => err.statusCode === 429 && err.code === "RATE_LIMITED" && err.retryAfterSeconds >= 1
    );

    // 5) Outer limiter blocks attempt #31 with 429 + Retry-After before reaching service/Gemini
    const outerBlocked = invokeLimiter(userLimiter, req);
    assert.equal(outerBlocked.nextCalled, false);
    assert.equal(outerBlocked.statusCode, 429);
    assert.ok(Number(outerBlocked.headers["retry-after"]) >= 1);
  });
});
