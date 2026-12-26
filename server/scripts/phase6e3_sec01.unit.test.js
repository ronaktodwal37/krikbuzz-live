import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import Match from "../src/models/Match.js";
import Ball from "../src/models/Ball.js";
import { askMatch } from "../src/services/chatService.js";
import { setGeminiClientOverride } from "../src/services/geminiService.js";
import { buildCycleFilter } from "../src/utils/cycle.js";

const originalMatchFindOne = Match.findOne;
const originalBallFind = Ball.find;

const matchesCycleFilter = (ball, filter) => {
  if (filter.$or) {
    return filter.$or.some((clause) => {
      if (clause.cycle === 1) return ball.cycle === 1;
      if (clause.cycle && clause.cycle.$exists === false) {
        return !Object.prototype.hasOwnProperty.call(ball, "cycle");
      }
      return false;
    });
  }
  return ball.cycle === filter.cycle;
};

const extractContextFromPrompt = (contents) => {
  const parsed = typeof contents === "string" ? JSON.parse(contents) : contents;
  const verified = parsed?.verifiedMatchData;
  assert.ok(verified && typeof verified === "object", "Prompt payload must contain verifiedMatchData");
  assert.ok(
    verified.currentInningsStats && Array.isArray(verified.recentBalls),
    "verifiedMatchData must contain currentInningsStats and recentBalls"
  );
  return {
    match: verified.match,
    stats: verified.currentInningsStats,
    recentBalls: verified.recentBalls,
  };
};

const installMocks = ({ matchDoc, allBalls }) => {
  const captured = {
    ballFilters: [],
    promptContents: null,
  };

  Match.findOne = (filter) => ({
    lean: async () =>
      matchDoc && matchDoc.matchId === filter.matchId ? { ...matchDoc } : null,
  });

  Ball.find = (filter) => {
    captured.ballFilters.push(filter);
    return {
      sort: (sortSpec) => ({
        select: () => ({
          lean: async () =>
            allBalls
              .filter(
                (b) =>
                  b.matchId === filter.matchId &&
                  b.innings === filter.innings &&
                  matchesCycleFilter(b, filter)
              )
              .sort((a, b) => (sortSpec.seq === 1 ? a.seq - b.seq : b.seq - a.seq)),
        }),
      }),
    };
  };

  setGeminiClientOverride({
    models: {
      generateContent: async (args) => {
        captured.promptContents = args.contents;
        return { text: "Mocked grounded answer." };
      },
    },
  });

  return captured;
};

afterEach(() => {
  Match.findOne = originalMatchFindOne;
  Ball.find = originalBallFind;
  setGeminiClientOverride(null);
});

describe("Phase 6E.3 SEC-01 — Ask Match cross-cycle data isolation", () => {
  it("excludes Cycle 1 (incl. legacy untagged) and Cycle 2 balls when active match is Cycle 3", async () => {
    const matchDoc = {
      matchId: "m-dc-pbks",
      teamA: "Delhi Capitals",
      teamB: "Punjab Kings",
      status: "live",
      cycle: 3,
      currentInnings: 1,
      battingTeam: "Delhi Capitals",
      bowlingTeam: "Punjab Kings",
      totalRuns: 11,
      wickets: 1,
      legalBalls: 2,
    };

    const allBalls = [
      // Legacy Cycle 1 ball (no cycle field)
      { matchId: "m-dc-pbks", seq: 1, innings: 1, over: 0, ballInOver: 1, batterRuns: 6, extras: 0, extraType: "none", totalRuns: 6, isWicket: false, wicketType: null, isLegalDelivery: true, commentary: "C1 legacy" },
      // Cycle 1 explicit ball
      { matchId: "m-dc-pbks", cycle: 1, seq: 2, innings: 1, over: 0, ballInOver: 2, batterRuns: 4, extras: 0, extraType: "none", totalRuns: 4, isWicket: false, wicketType: null, isLegalDelivery: true, commentary: "C1 four" },
      // Cycle 2 ball
      { matchId: "m-dc-pbks", cycle: 2, seq: 20, innings: 1, over: 0, ballInOver: 1, batterRuns: 0, extras: 1, extraType: "wide", totalRuns: 1, isWicket: false, wicketType: null, isLegalDelivery: false, commentary: "C2 wide" },
      // Cycle 3 innings 1 balls (ONLY these should be included)
      { matchId: "m-dc-pbks", cycle: 3, seq: 40, innings: 1, over: 0, ballInOver: 1, batterRuns: 6, extras: 0, extraType: "none", totalRuns: 6, isWicket: false, wicketType: null, isLegalDelivery: true, commentary: "C3 six" },
      { matchId: "m-dc-pbks", cycle: 3, seq: 41, innings: 1, over: 0, ballInOver: 2, batterRuns: 4, extras: 1, extraType: "no-ball", totalRuns: 5, isWicket: false, wicketType: null, isLegalDelivery: false, commentary: "C3 nb+4" },
      { matchId: "m-dc-pbks", cycle: 3, seq: 42, innings: 1, over: 0, ballInOver: 2, batterRuns: 0, extras: 0, extraType: "none", totalRuns: 0, isWicket: true, wicketType: "bowled", isLegalDelivery: true, commentary: "C3 bowled" },
      // Cycle 3 innings 2 ball (wrong innings, excluded)
      { matchId: "m-dc-pbks", cycle: 3, seq: 50, innings: 2, over: 0, ballInOver: 1, batterRuns: 4, extras: 0, extraType: "none", totalRuns: 4, isWicket: false, wicketType: null, isLegalDelivery: true, commentary: "C3 inn2" },
    ];

    const captured = installMocks({ matchDoc, allBalls });
    const res = await askMatch({ matchId: "m-dc-pbks", question: "How many sixes and wickets?" });

    assert.equal(res.answer, "Mocked grounded answer.");
    assert.deepEqual(captured.ballFilters, [
      { matchId: "m-dc-pbks", ...buildCycleFilter(3), innings: 1 },
    ]);

    const ctx = extractContextFromPrompt(captured.promptContents);
    assert.equal(ctx.stats.totalDeliveries, 3);
    assert.equal(ctx.stats.legalBalls, 2);
    assert.equal(ctx.stats.illegalDeliveries, 1);
    assert.equal(ctx.stats.fours, 1);
    assert.equal(ctx.stats.sixes, 1);
    assert.equal(ctx.stats.extrasTotal, 1);
    assert.equal(ctx.stats.extrasByType["no-ball"], 1);
    assert.equal(ctx.stats.extrasByType.wide, 0);
    assert.deepEqual(ctx.stats.wicketsByType, { bowled: 1 });
    assert.deepEqual(ctx.recentBalls.map((b) => b.seq), [40, 41, 42]);
  });

  it("includes legacy untagged Cycle 1 balls alongside explicit cycle: 1 and excludes Cycle 2/3", async () => {
    const matchDoc = {
      matchId: "demo",
      teamA: "India",
      teamB: "Australia",
      status: "completed",
      // Deliberately omit `cycle` to verify legacy Match doc normalizes to Cycle 1
      currentInnings: 1,
      battingTeam: "India",
      bowlingTeam: "Australia",
      totalRuns: 10,
      wickets: 0,
      legalBalls: 2,
    };

    const allBalls = [
      { matchId: "demo", seq: 1, innings: 1, over: 0, ballInOver: 1, batterRuns: 4, extras: 0, extraType: "none", totalRuns: 4, isWicket: false, wicketType: null, isLegalDelivery: true, commentary: "Legacy C1" },
      { matchId: "demo", cycle: 1, seq: 2, innings: 1, over: 0, ballInOver: 2, batterRuns: 6, extras: 0, extraType: "none", totalRuns: 6, isWicket: false, wicketType: null, isLegalDelivery: true, commentary: "Explicit C1" },
      { matchId: "demo", cycle: 2, seq: 10, innings: 1, over: 0, ballInOver: 1, batterRuns: 6, extras: 0, extraType: "none", totalRuns: 6, isWicket: false, wicketType: null, isLegalDelivery: true, commentary: "C2 excluded" },
    ];

    const captured = installMocks({ matchDoc, allBalls });
    await askMatch({ matchId: "demo", question: "How many boundaries?" });

    assert.deepEqual(captured.ballFilters, [
      { matchId: "demo", ...buildCycleFilter(1), innings: 1 },
    ]);

    const ctx = extractContextFromPrompt(captured.promptContents);
    assert.equal(ctx.stats.totalDeliveries, 2);
    assert.equal(ctx.stats.fours, 1);
    assert.equal(ctx.stats.sixes, 1);
    assert.deepEqual(ctx.recentBalls.map((b) => b.seq), [1, 2]);
  });

  it("preserves 404 MATCH_NOT_FOUND behavior when match does not exist", async () => {
    installMocks({ matchDoc: null, allBalls: [] });
    await assert.rejects(
      () => askMatch({ matchId: "missing-match", question: "What is the score?" }),
      (err) => err.statusCode === 404 && err.code === "MATCH_NOT_FOUND"
    );
  });
});
