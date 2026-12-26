import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import Match from "../src/models/Match.js";
import ChatMessage from "../src/models/ChatMessage.js";
import {
  postChatMessage,
  pruneExpiredChatRateLimits,
  resetChatRateLimits,
  getChatRateLimitSize,
} from "../src/services/chatService.js";
import { setGeminiClientOverride } from "../src/services/geminiService.js";

const originalMatchExists = Match.exists;
const originalChatCreate = ChatMessage.create;

const mockAllow = (delayMs = 0) => {
  setGeminiClientOverride({
    models: {
      generateContent: async () => {
        if (delayMs > 0) {
          await new Promise((r) => setTimeout(r, delayMs));
        }
        return {
          text: JSON.stringify({
            allowed: true,
            category: "safe",
            reason: "Safe message.",
          }),
        };
      },
    },
  });
};

const installDbMocks = () => {
  let seq = 0;
  Match.exists = async () => ({ _id: "m1" });
  ChatMessage.create = async ({ matchId, userId, text }) => {
    seq += 1;
    return {
      _id: `msg-${seq}`,
      matchId,
      userId,
      text,
      createdAt: new Date(),
    };
  };
};

afterEach(() => {
  Match.exists = originalMatchExists;
  ChatMessage.create = originalChatCreate;
  setGeminiClientOverride(null);
  resetChatRateLimits();
});

describe("Phase 6E.3 SEC-06 — Bounded chat user rate-limit memory management", () => {
  it("preserves exact 5/10s accepted-message quota and releases failed/rejected reservations", async () => {
    installDbMocks();

    // 1) Rejection (422) does not consume quota and cleans up empty idle entry immediately
    setGeminiClientOverride({
      models: {
        generateContent: async () => ({
          text: JSON.stringify({
            allowed: false,
            category: "abuse",
            reason: "Rejected.",
          }),
        }),
      },
    });
    await assert.rejects(
      () => postChatMessage({ matchId: "m1", userId: "u-rej", userName: "R", text: "bad" }),
      (err) => err.statusCode === 422
    );
    assert.equal(getChatRateLimitSize(), 0);

    // 2) Gemini failure (503) does not consume quota and cleans up empty idle entry immediately
    setGeminiClientOverride({
      models: {
        generateContent: async () => {
          throw new Error("Outage");
        },
      },
    });
    await assert.rejects(
      () => postChatMessage({ matchId: "m1", userId: "u-fail", userName: "F", text: "hi" }),
      (err) => err.statusCode === 503
    );
    assert.equal(getChatRateLimitSize(), 0);

    // 3) 5 accepted messages succeed, 6th returns 429
    mockAllow();
    for (let i = 1; i <= 5; i += 1) {
      await postChatMessage({ matchId: "m1", userId: "u-ok", userName: "A", text: `m${i}` });
    }
    await assert.rejects(
      () => postChatMessage({ matchId: "m1", userId: "u-ok", userName: "A", text: "m6" }),
      (err) => err.statusCode === 429 && err.code === "RATE_LIMITED"
    );
    assert.equal(getChatRateLimitSize(), 1);

    // 4) After 10s window expires, pruning removes the idle entry and quota resets
    pruneExpiredChatRateLimits(Date.now() + 10001);
    assert.equal(getChatRateLimitSize(), 0);

    const afterExpiry = await postChatMessage({
      matchId: "m1",
      userId: "u-ok",
      userName: "A",
      text: "after expiry",
    });
    assert.equal(afterExpiry.text, "after expiry");
  });

  it("prunes expired idle entries while preserving entries with inFlight > 0 and recent timestamps", async () => {
    installDbMocks();

    // User 1: successful message (recent timestamp, inFlight === 0)
    mockAllow();
    await postChatMessage({ matchId: "m1", userId: "u-recent", userName: "R", text: "hi" });
    assert.equal(getChatRateLimitSize(), 1);

    // Pruning NOW keeps u-recent because its timestamp is still inside 10s
    pruneExpiredChatRateLimits(Date.now());
    assert.equal(getChatRateLimitSize(), 1);

    // User 2: holds an active in-flight reservation while prune runs far in the future
    let releaseMod;
    setGeminiClientOverride({
      models: {
        generateContent: () =>
          new Promise((resolve) => {
            releaseMod = () =>
              resolve({
                text: JSON.stringify({
                  allowed: true,
                  category: "safe",
                  reason: "Ok",
                }),
              });
          }),
      },
    });
    const inFlightPromise = postChatMessage({
      matchId: "m1",
      userId: "u-inflight",
      userName: "I",
      text: "slow",
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(getChatRateLimitSize(), 2);

    // Prune far in the future: u-recent expires & is deleted; u-inflight MUST survive!
    pruneExpiredChatRateLimits(Date.now() + 60000);
    assert.equal(getChatRateLimitSize(), 1);

    releaseMod();
    await inFlightPromise;
    assert.equal(getChatRateLimitSize(), 1);

    // Now that inFlight === 0, pruning after expiry removes u-inflight cleanly
    pruneExpiredChatRateLimits(Date.now() + 10001);
    assert.equal(getChatRateLimitSize(), 0);
  });

  it("never exceeds 10000 entries, rejects new users safely with 503 + retryAfterSeconds, and preserves existing users' active quotas", async () => {
    installDbMocks();
    mockAllow();

    // Fill Map with 10,000 distinct users who each have an active unexpired timestamp
    const batchSize = 500;
    for (let start = 0; start < 10000; start += batchSize) {
      await Promise.all(
        Array.from({ length: batchSize }, (_, offset) =>
          postChatMessage({
            matchId: "m1",
            userId: `cap-u-${start + offset}`,
            userName: "U",
            text: "hi",
          })
        )
      );
    }
    assert.equal(getChatRateLimitSize(), 10000);

    // New user #10001 MUST be rejected safely with 503 and Retry-After metadata
    await assert.rejects(
      () =>
        postChatMessage({
          matchId: "m1",
          userId: "cap-overflow-user",
          userName: "Overflow",
          text: "hello",
        }),
      (err) =>
        err.statusCode === 503 &&
        err.code === "RATE_LIMIT_CAPACITY_EXCEEDED" &&
        err.retryAfterSeconds >= 1
    );
    assert.equal(getChatRateLimitSize(), 10000);

    // Existing user cap-u-0 still has their quota tracked (1 used -> 4 more succeed, 6th hits 429)
    for (let i = 2; i <= 5; i += 1) {
      await postChatMessage({
        matchId: "m1",
        userId: "cap-u-0",
        userName: "U",
        text: `msg-${i}`,
      });
    }
    await assert.rejects(
      () =>
        postChatMessage({
          matchId: "m1",
          userId: "cap-u-0",
          userName: "U",
          text: "msg-6",
        }),
      (err) => err.statusCode === 429 && err.code === "RATE_LIMITED"
    );
    assert.equal(getChatRateLimitSize(), 10000);

    // Once timestamps expire (> 10s), pruning clears the Map and the new user succeeds
    pruneExpiredChatRateLimits(Date.now() + 10001);
    assert.equal(getChatRateLimitSize(), 0);

    const allowedLater = await postChatMessage({
      matchId: "m1",
      userId: "cap-overflow-user",
      userName: "Overflow",
      text: "hello again",
    });
    assert.equal(allowedLater.text, "hello again");
    assert.equal(getChatRateLimitSize(), 1);
  });

  it("enforces at most 5 accepted messages under concurrent burst from the same user", async () => {
    installDbMocks();
    let geminiCalls = 0;
    setGeminiClientOverride({
      models: {
        generateContent: async () => {
          geminiCalls += 1;
          await new Promise((r) => setTimeout(r, 20));
          return {
            text: JSON.stringify({
              allowed: true,
              category: "safe",
              reason: "Ok",
            }),
          };
        },
      },
    });

    const settled = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) =>
        postChatMessage({
          matchId: "m1",
          userId: "u-burst",
          userName: "B",
          text: `burst-${i}`,
        })
      )
    );

    const ok = settled.filter((r) => r.status === "fulfilled").length;
    const limited = settled.filter(
      (r) => r.status === "rejected" && r.reason?.statusCode === 429
    ).length;

    assert.equal(ok, 5);
    assert.equal(limited, 3);
    assert.equal(geminiCalls, 5);
  });
});
