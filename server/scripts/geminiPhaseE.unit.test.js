import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import Match from "../src/models/Match.js";
import Ball from "../src/models/Ball.js";
import ChatMessage from "../src/models/ChatMessage.js";
import {
  classifyGeminiError,
  getGeminiDiagnostics,
  setGeminiClientOverride,
  moderateMessage,
  answerMatchQuestion,
} from "../src/services/geminiService.js";
import {
  askMatch,
  postChatMessage,
  clearAskMatchCache,
  getAskMatchCacheSize,
  resetChatRateLimits,
} from "../src/services/chatService.js";
import {
  isAiCommentaryEnabled,
  isCommentaryEligibleEvent,
  queueBallCommentary,
  resetCommentaryState,
  getCommentaryRuntimeState,
} from "../src/services/commentaryService.js";

const origKey = process.env.GEMINI_API_KEY;
const origModel = process.env.GEMINI_MODEL;
const origEnableComm = process.env.ENABLE_AI_COMMENTARY;
const origCommMode = process.env.COMMENTARY_MODE;
const origCommBudget = process.env.COMMENTARY_MAX_PER_MINUTE;
const origMatchFindOne = Match.findOne;
const origMatchExists = Match.exists;
const origBallFind = Ball.find;
const origChatCreate = ChatMessage.create;

const restoreEnv = (name, val) => {
  if (val === undefined) delete process.env[name];
  else process.env[name] = val;
};

afterEach(() => {
  restoreEnv("GEMINI_API_KEY", origKey);
  restoreEnv("GEMINI_MODEL", origModel);
  restoreEnv("ENABLE_AI_COMMENTARY", origEnableComm);
  restoreEnv("COMMENTARY_MODE", origCommMode);
  restoreEnv("COMMENTARY_MAX_PER_MINUTE", origCommBudget);
  Match.findOne = origMatchFindOne;
  Match.exists = origMatchExists;
  Ball.find = origBallFind;
  ChatMessage.create = origChatCreate;
  setGeminiClientOverride(null);
  clearAskMatchCache();
  resetChatRateLimits();
  resetCommentaryState();
});

const installMatchMocks = (matchDoc, balls = []) => {
  Match.findOne = () => ({ lean: async () => (matchDoc ? { ...matchDoc } : null) });
  Ball.find = () => ({
    sort: () => ({
      select: () => ({
        lean: async () => [...balls],
      }),
    }),
  });
};

describe("Phase E — Gemini Config, Error Classification & Diagnostics", () => {
  it("reports only boolean key presence and model ID without leaking keys", () => {
    delete process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_MODEL;
    const d1 = getGeminiDiagnostics();
    assert.deepEqual(d1, { configured: false, model: "gemini-3.5-flash-lite" });

    process.env.GEMINI_API_KEY = "super-secret-value-never-exposed";
    process.env.GEMINI_MODEL = "gemini-3.5-flash-lite";
    const d2 = getGeminiDiagnostics();
    assert.deepEqual(d2, { configured: true, model: "gemini-3.5-flash-lite" });
    assert.equal(JSON.stringify(d2).includes("super-secret"), false);
  });

  it("handles missing API key without calling network and marks non-retryable", async () => {
    delete process.env.GEMINI_API_KEY;
    setGeminiClientOverride(null);

    await assert.rejects(
      () => moderateMessage("Great shot!"),
      (err) => err.statusCode === 503 && err.code === "AI_NOT_CONFIGURED" && err.retryable === false
    );
  });

  it("does NOT retry quota-exceeded (429), auth (401/403), or model-not-found (404)", async () => {
    for (const [errObj, expectedCode] of [
      [{ status: 429, message: "RESOURCE_EXHAUSTED quota" }, "AI_QUOTA_EXCEEDED"],
      [{ status: 403, message: "API_KEY_INVALID" }, "AI_AUTH_ERROR"],
      [{ status: 404, message: "model not found" }, "AI_MODEL_NOT_FOUND"],
    ]) {
      let calls = 0;
      setGeminiClientOverride({
        models: {
          generateContent: async () => {
            calls += 1;
            const e = new Error(errObj.message);
            e.status = errObj.status;
            throw e;
          },
        },
      });

      await assert.rejects(
        () => answerMatchQuestion({ match: { matchId: "m1" }, stats: {}, recentBalls: [], question: "Score?" }, { retryDelayMs: 1 }),
        (err) => err.statusCode === 503 && err.code === expectedCode && err.retryable === false
      );
      assert.equal(calls, 1, `Expected no retry for ${expectedCode}`);
    }
  });

  it("retries transient timeout once and returns AI_TIMEOUT if still slow", async () => {
    let calls = 0;
    setGeminiClientOverride({
      models: {
        generateContent: async () => {
          calls += 1;
          await new Promise((r) => setTimeout(r, 80));
          return { text: "Too late" };
        },
      },
    });

    await assert.rejects(
      () =>
        answerMatchQuestion(
          { match: { matchId: "m1" }, stats: {}, recentBalls: [], question: "Score?" },
          { timeoutMs: 20, maxRetries: 1, retryDelayMs: 5 }
        ),
      (err) => err.statusCode === 503 && err.code === "AI_TIMEOUT"
    );
    assert.equal(calls, 2);
  });

  it("classifies transient 503 as retryable", () => {
    const e = new Error("Service unavailable");
    e.status = 503;
    const classified = classifyGeminiError(e);
    assert.equal(classified.code, "AI_UNAVAILABLE");
    assert.equal(classified.retryable, true);
  });
});

describe("Phase E — Ask the Match Context, Caching & Grounded Fallback", () => {
  it("includes firstInningsScore, target, result, removes stale targetScore, caches & invalidates on score change", async () => {
    const matchState = {
      matchId: "m-ask",
      cycle: 1,
      teamA: "India",
      teamB: "Australia",
      totalOvers: 20,
      status: "live",
      currentInnings: 2,
      battingTeam: "Australia",
      bowlingTeam: "India",
      totalRuns: 50,
      wickets: 2,
      legalBalls: 30,
      firstInningsScore: 180,
      target: 181,
      result: null,
    };
    const balls = [
      { seq: 30, over: 4, ballInOver: 6, batterRuns: 4, extras: 0, extraType: "none", totalRuns: 4, isWicket: false, isLegalDelivery: true, commentary: "Four" },
    ];
    installMatchMocks(matchState, balls);

    let calls = 0;
    let lastPayload = null;
    setGeminiClientOverride({
      models: {
        generateContent: async (args) => {
          calls += 1;
          lastPayload = JSON.parse(args.contents);
          return { text: `Score is ${lastPayload.verifiedMatchData.match.totalRuns}/${lastPayload.verifiedMatchData.match.wickets}.` };
        },
      },
    });

    const first = await askMatch({ matchId: "m-ask", question: "What is the target?" });
    assert.equal(first.fallback, false);
    assert.equal(first.cached, false);
    assert.equal(calls, 1);
    assert.equal(lastPayload.verifiedMatchData.match.firstInningsScore, 180);
    assert.equal(lastPayload.verifiedMatchData.match.target, 181);
    assert.equal(lastPayload.verifiedMatchData.unavailableFields.includes("targetScore"), false);
    assert.equal(lastPayload.verifiedMatchData.unavailableFields.includes("target"), false);
    assert.equal(getAskMatchCacheSize(), 1);

    // Identical question with same score/state hits cache (0 extra Gemini calls)
    const second = await askMatch({ matchId: "m-ask", question: "  what  is the TARGET? " });
    assert.equal(second.cached, true);
    assert.equal(second.answer, first.answer);
    assert.equal(calls, 1);

    // Score changes -> cache key changes -> calls Gemini again with fresh data
    matchState.totalRuns = 56;
    balls.push({ seq: 31, over: 5, ballInOver: 1, batterRuns: 6, extras: 0, extraType: "none", totalRuns: 6, isWicket: false, isLegalDelivery: true, commentary: "Six" });
    const third = await askMatch({ matchId: "m-ask", question: "What is the target?" });
    assert.equal(third.cached, false);
    assert.equal(calls, 2);
    assert.match(third.answer, /56\/2/);
  });

  it("returns grounded fallback (not inventing facts) when Gemini hits 429/unavailable and does not cache fallback", async () => {
    installMatchMocks({
      matchId: "m-fb",
      cycle: 1,
      teamA: "CSK",
      teamB: "MI",
      status: "live",
      currentInnings: 2,
      battingTeam: "MI",
      bowlingTeam: "CSK",
      totalRuns: 100,
      wickets: 3,
      legalBalls: 60,
      firstInningsScore: 150,
      target: 151,
      result: null,
    });

    setGeminiClientOverride({
      models: {
        generateContent: async () => {
          const e = new Error("RESOURCE_EXHAUSTED");
          e.status = 429;
          throw e;
        },
      },
    });

    const res = await askMatch({ matchId: "m-fb", question: "How many needed?" }, { retryDelayMs: 1 });
    assert.equal(res.fallback, true);
    assert.match(res.answer, /100\/3/);
    assert.match(res.answer, /Target: 151/);
    assert.match(res.answer, /51 needed/);
    assert.equal(getAskMatchCacheSize(), 0);
  });
});

describe("Phase E — Chat Moderation Fails Closed", () => {
  it("allows safe message and rejects abusive or unavailable Gemini without persisting", async () => {
    Match.exists = async () => ({ _id: "m1" });
    let created = 0;
    ChatMessage.create = async ({ matchId, userId, text }) => {
      created += 1;
      return { _id: `c-${created}`, matchId, userId, text, createdAt: new Date() };
    };

    // Safe
    setGeminiClientOverride({
      models: {
        generateContent: async () => ({
          text: JSON.stringify({ allowed: true, category: "safe", reason: "OK" }),
        }),
      },
    });
    const ok = await postChatMessage({ matchId: "m1", userId: "u1", userName: "Fan", text: "What a six!" });
    assert.equal(ok.text, "What a six!");
    assert.equal(created, 1);

    // Unavailable -> fails closed (503), never silently permits abusive content
    setGeminiClientOverride({
      models: {
        generateContent: async () => {
          const e = new Error("API_KEY_INVALID");
          e.status = 401;
          throw e;
        },
      },
    });
    await assert.rejects(
      () => postChatMessage({ matchId: "m1", userId: "u2", userName: "Fan", text: "Bad message" }),
      (err) => err.statusCode === 503 && err.code === "AI_AUTH_ERROR"
    );
    assert.equal(created, 1);
  });
});

describe("Phase E — AI Commentary Disabled Default, Event Policy & Budget", () => {
  it("is disabled by default and uses event-only mode when enabled", () => {
    delete process.env.ENABLE_AI_COMMENTARY;
    delete process.env.COMMENTARY_MODE;
    assert.equal(isAiCommentaryEnabled(), false);

    assert.equal(isCommentaryEligibleEvent({ batterRuns: 0, isWicket: false }), false);
    assert.equal(isCommentaryEligibleEvent({ batterRuns: 1, isWicket: false }), false);
    assert.equal(isCommentaryEligibleEvent({ batterRuns: 4, isWicket: false }), true);
    assert.equal(isCommentaryEligibleEvent({ batterRuns: 6, isWicket: false }), true);
    assert.equal(isCommentaryEligibleEvent({ batterRuns: 0, isWicket: true }), true);
    assert.equal(isCommentaryEligibleEvent({ batterRuns: 0, isWicket: false }, { status: "completed" }), true);
  });

  it("deduplicates, enforces per-minute budget, and never throws or blocks on Gemini failure", async () => {
    process.env.ENABLE_AI_COMMENTARY = "true";
    process.env.COMMENTARY_MODE = "events";
    process.env.COMMENTARY_MAX_PER_MINUTE = "1";

    let genCalls = 0;
    const mockBall = { _id: "b-wicket-1", seq: 10, batterRuns: 0, isWicket: true, commentary: "Fallback wicket." };
    const secondWicket = { _id: "b-wicket-2", seq: 11, batterRuns: 0, isWicket: true, commentary: "Fallback wicket 2." };
    const dotBall = { _id: "b-dot-1", seq: 9, batterRuns: 0, isWicket: false, commentary: "Dot." };

    const deps = {
      Ball: {
        findOneAndUpdate: async () => ({ ...mockBall, commentaryStatus: "pending", commentaryAttempts: 1 }),
        updateOne: async () => ({ modifiedCount: 1 }),
      },
      generateBallCommentary: async () => {
        genCalls += 1;
        throw new Error("Simulated Gemini outage");
      },
      broadcastCommentary: () => {},
    };

    // Dot ball skipped in events mode
    assert.equal(queueBallCommentary("m1", dotBall, { status: "live" }, deps), false);

    // Wicket queued non-blockingly even though Gemini throws
    assert.equal(queueBallCommentary("m1", mockBall, { status: "live" }, deps), true);
    // Duplicate immediate enqueue rejected
    assert.equal(queueBallCommentary("m1", mockBall, { status: "live" }, deps), false);
    // Budget exhausted -> second wicket dropped without unbounded queue
    assert.equal(queueBallCommentary("m1", secondWicket, { status: "live" }, deps), false);
    assert.equal(getCommentaryRuntimeState().requestsInLastMinute, 1);

    await new Promise((r) => setTimeout(r, 25));
    assert.equal(genCalls, 1);
  });
});
