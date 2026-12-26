import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  computeInningsSummaries,
  deriveLiveScoreboardTotals,
  filterBallsForCycle,
  isBallInCycle,
  makePredictionKey,
  mergeBall,
  mergeBalls,
  normalizeMatchCycle,
} from "../../client/src/utils/ballState.js";
import {
  normalizeClientCycle,
  shouldAcceptBallForCycle,
} from "../../client/src/hooks/useMatchSocket.js";
import {
  formatOvers,
  formatRunRate,
  getCurrentOver,
  isOverLocked,
} from "../../client/src/utils/cricket.js";

/**
 * Mirrors the synchronous cycle-transition, stale-response guard, and
 * cycle-filtered merge logic implemented in MatchDashboard.jsx and AdminMatchDetails.jsx.
 */
const createCycleController = (initialMatchId, initialCycle = 1) => {
  const state = {
    matchId: initialMatchId,
    activeCycleByMatch: new Map([[initialMatchId, normalizeMatchCycle(initialCycle)]]),
    requestSeq: 0,
    balls: [],
    ballsLoading: false,
    ballsError: "",
    ballsAttempt: 0,
    matches: [{ matchId: initialMatchId, cycle: normalizeMatchCycle(initialCycle), status: "live", currentInnings: 1, totalRuns: 0, wickets: 0, legalBalls: 0 }],
  };

  const applyCycleTransition = (matchId, nextCycleRaw) => {
    const nextCycle = normalizeMatchCycle(nextCycleRaw);
    const prevCycle = state.activeCycleByMatch.get(matchId);
    if (prevCycle === undefined) {
      state.activeCycleByMatch.set(matchId, nextCycle);
      return false;
    }
    if (nextCycle > prevCycle) {
      state.activeCycleByMatch.set(matchId, nextCycle);
      if (state.matchId === matchId) {
        state.requestSeq += 1;
        state.balls = [];
        state.ballsError = "";
        state.ballsLoading = true;
        state.ballsAttempt += 1;
      }
      return true;
    }
    return false;
  };

  const beginHistoryFetch = (matchId = state.matchId) => {
    const reqCycle = normalizeMatchCycle(state.activeCycleByMatch.get(matchId) ?? 1);
    const reqId = state.requestSeq + 1;
    state.requestSeq = reqId;
    return {
      matchId,
      cycle: reqCycle,
      reqId,
      resolve(fetchedBalls) {
        if (
          reqId !== state.requestSeq ||
          state.matchId !== matchId ||
          normalizeMatchCycle(state.activeCycleByMatch.get(matchId) ?? 1) !== reqCycle
        ) {
          return false; // ignored stale response
        }
        const cycleBalls = filterBallsForCycle(fetchedBalls, reqCycle);
        state.balls = mergeBalls(filterBallsForCycle(state.balls, reqCycle), cycleBalls);
        state.ballsLoading = false;
        return true;
      },
    };
  };

  const handleWsMatchUpdate = (updatedMatch) => {
    if (!updatedMatch?.matchId) return;
    applyCycleTransition(updatedMatch.matchId, updatedMatch.cycle);
    state.matches = state.matches.map((m) => {
      if (m.matchId !== updatedMatch.matchId) return m;
      if (normalizeMatchCycle(updatedMatch) < normalizeMatchCycle(m)) return m;
      return { ...m, ...updatedMatch };
    });
  };

  const handleRestRefreshMatches = (list) => {
    for (const m of list) {
      applyCycleTransition(m.matchId, m.cycle);
    }
    const prevById = new Map(state.matches.map((m) => [m.matchId, m]));
    state.matches = list.map((incoming) => {
      const prev = prevById.get(incoming.matchId);
      if (prev && normalizeMatchCycle(incoming) < normalizeMatchCycle(prev)) {
        return prev;
      }
      return incoming;
    });
  };

  const handleWsBall = (incomingBall) => {
    const activeCycle = normalizeMatchCycle(state.activeCycleByMatch.get(state.matchId) ?? 1);
    if (!shouldAcceptBallForCycle(incomingBall, activeCycle)) {
      return false;
    }
    if (Number.isInteger(incomingBall.cycle) && incomingBall.cycle < activeCycle) {
      return false;
    }
    state.balls = mergeBall(state.balls, incomingBall);
    return true;
  };

  const handleLifecycleResponse = (data) => {
    const respMatch = data?.match;
    if (respMatch && respMatch.matchId === state.matchId) {
      const nextCycle = normalizeMatchCycle(respMatch);
      const currentCycle = state.activeCycleByMatch.get(state.matchId);
      if (currentCycle === undefined || nextCycle >= currentCycle) {
        applyCycleTransition(respMatch.matchId, respMatch.cycle);
      }
    }
    if (data?.ball) {
      const activeCycle = normalizeMatchCycle(state.activeCycleByMatch.get(state.matchId) ?? 1);
      if (!isBallInCycle(data.ball, activeCycle)) {
        return false;
      }
      state.balls = mergeBall(state.balls, data.ball);
      return true;
    }
    return false;
  };

  return {
    state,
    applyCycleTransition,
    beginHistoryFetch,
    handleWsMatchUpdate,
    handleRestRefreshMatches,
    handleWsBall,
    handleLifecycleResponse,
  };
};

describe("Phase 6D.5 Stage 2 — shared ballState cycle helpers", () => {
  it("accepts legacy balls without cycle on cycle 1 and rejects them on cycle 2+", () => {
    const legacyBall = { seq: 1, innings: 1, totalRuns: 4, isLegalDelivery: true };
    const nullCycleBall = { seq: 2, cycle: null, innings: 1, totalRuns: 1, isLegalDelivery: true };
    const cycle1Ball = { seq: 3, cycle: 1, innings: 1, totalRuns: 6, isLegalDelivery: true };
    const cycle2Ball = { seq: 13, cycle: 2, innings: 1, totalRuns: 2, isLegalDelivery: true };
    const invalidBall = { seq: 14, cycle: 0, innings: 1, totalRuns: 0, isLegalDelivery: true };

    const c1 = filterBallsForCycle([legacyBall, nullCycleBall, cycle1Ball, cycle2Ball, invalidBall], 1);
    assert.deepEqual(c1.map((b) => b.seq), [1, 2, 3]);

    const c2 = filterBallsForCycle([legacyBall, nullCycleBall, cycle1Ball, cycle2Ball, invalidBall], 2);
    assert.deepEqual(c2.map((b) => b.seq), [13]);
  });

  it("normalizes match cycle cleanly with legacy fallback to 1", () => {
    assert.equal(normalizeMatchCycle({}), 1);
    assert.equal(normalizeMatchCycle({ cycle: null }), 1);
    assert.equal(normalizeMatchCycle({ cycle: 0 }), 1);
    assert.equal(normalizeMatchCycle({ cycle: 2 }), 2);
    assert.equal(normalizeMatchCycle(3), 3);
    assert.equal(normalizeClientCycle(2), 2);
  });
});

describe("Phase 6D.5 Stage 2 — MatchDashboard cycle rollover & stale async protection", () => {
  it("1. clears old ball state on cycle 1 -> 2 and resets error/loading", () => {
    const ctrl = createCycleController("demo-test", 1);
    ctrl.state.balls = [
      { seq: 1, cycle: 1, innings: 1, totalRuns: 4, isWicket: false, isLegalDelivery: true },
      { seq: 2, cycle: 1, innings: 1, totalRuns: 6, isWicket: false, isLegalDelivery: true },
    ];
    ctrl.state.ballsError = "stale error";

    ctrl.handleWsMatchUpdate({ matchId: "demo-test", cycle: 2, status: "live", currentInnings: 1, totalRuns: 0, wickets: 0, legalBalls: 0 });
    assert.equal(ctrl.state.balls.length, 0);
    assert.equal(ctrl.state.ballsError, "");
    assert.equal(ctrl.state.ballsLoading, true);
    assert.equal(ctrl.state.ballsAttempt, 1);

    // Duplicate match_update for cycle 2 must not trigger a second reset
    ctrl.handleWsMatchUpdate({ matchId: "demo-test", cycle: 2, status: "live", currentInnings: 1 });
    assert.equal(ctrl.state.ballsAttempt, 1);
  });

  it("2. REST reconnect detecting a cycle change triggers the exact same reset", () => {
    const ctrl = createCycleController("demo-test", 1);
    ctrl.state.balls = [{ seq: 10, cycle: 1, innings: 2, totalRuns: 2, isWicket: false, isLegalDelivery: true }];

    ctrl.handleRestRefreshMatches([
      { matchId: "demo-test", cycle: 2, status: "live", currentInnings: 1, totalRuns: 0, wickets: 0, legalBalls: 0 },
    ]);
    assert.equal(ctrl.state.balls.length, 0);
    assert.equal(ctrl.state.ballsAttempt, 1);
    assert.equal(ctrl.state.matches[0].cycle, 2);

    // Older in-flight REST response reporting cycle 1 must NOT downgrade match state
    ctrl.handleRestRefreshMatches([
      { matchId: "demo-test", cycle: 1, status: "completed", currentInnings: 2, totalRuns: 150, wickets: 10, legalBalls: 120 },
    ]);
    assert.equal(ctrl.state.matches[0].cycle, 2);
  });

  it("3. ignores a late cycle-1 history response after cycle 2 begins", () => {
    const ctrl = createCycleController("demo-test", 1);
    const staleFetch = ctrl.beginHistoryFetch();

    ctrl.handleWsMatchUpdate({ matchId: "demo-test", cycle: 2, status: "live", currentInnings: 1 });
    const freshFetch = ctrl.beginHistoryFetch();

    assert.equal(
      freshFetch.resolve([{ seq: 13, cycle: 2, innings: 1, totalRuns: 4, isWicket: false, isLegalDelivery: true }]),
      true
    );
    assert.equal(
      staleFetch.resolve([
        { seq: 1, cycle: 1, innings: 1, totalRuns: 6, isWicket: false, isLegalDelivery: true },
        { seq: 12, cycle: 1, innings: 2, totalRuns: 4, isWicket: true, isLegalDelivery: true },
      ]),
      false
    );
    assert.deepEqual(ctrl.state.balls.map((b) => b.seq), [13]);
  });

  it("4. cycle-2 history replaces old-cycle history without mixing balls", () => {
    const ctrl = createCycleController("demo-test", 1);
    ctrl.state.balls = [{ seq: 1, cycle: 1, innings: 1, totalRuns: 6, isWicket: false, isLegalDelivery: true }];

    ctrl.applyCycleTransition("demo-test", 2);
    // Even if a stray cycle-1 ball lingered in array, filterBallsForCycle prevents mixing
    ctrl.state.balls = [{ seq: 1, cycle: 1, innings: 1, totalRuns: 6, isWicket: false, isLegalDelivery: true }];

    const c2Fetch = ctrl.beginHistoryFetch();
    assert.equal(
      c2Fetch.resolve([
        { seq: 1, cycle: 1, innings: 1, totalRuns: 6, isWicket: false, isLegalDelivery: true }, // backend safety test
        { seq: 13, cycle: 2, innings: 1, totalRuns: 1, isWicket: false, isLegalDelivery: true },
        { seq: 14, cycle: 2, innings: 1, totalRuns: 4, isWicket: false, isLegalDelivery: true },
      ]),
      true
    );
    assert.deepEqual(ctrl.state.balls.map((b) => b.seq), [13, 14]);
  });

  it("5 & 6. rejects cycle-1 WS balls when cycle 2 is active and accepts cycle-2 WS balls", () => {
    const ctrl = createCycleController("demo-test", 2);
    assert.equal(ctrl.handleWsBall({ seq: 99, cycle: 1, innings: 1, totalRuns: 6, isWicket: false, isLegalDelivery: true }), false);
    assert.equal(ctrl.handleWsBall({ seq: 13, cycle: 2, innings: 1, totalRuns: 4, isWicket: false, isLegalDelivery: true }), true);
    assert.deepEqual(ctrl.state.balls.map((b) => b.seq), [13]);
  });

  it("7. preserves legacy cycle-1 history without cycle metadata", () => {
    const ctrl = createCycleController("demo", 1);
    const fetch1 = ctrl.beginHistoryFetch();
    assert.equal(
      fetch1.resolve([
        { seq: 1, innings: 1, totalRuns: 1, isWicket: false, isLegalDelivery: true },
        { seq: 2, innings: 1, totalRuns: 4, isWicket: false, isLegalDelivery: true },
      ]),
      true
    );
    assert.deepEqual(ctrl.state.balls.map((b) => b.seq), [1, 2]);
  });
});

describe("Phase 6D.5 Stage 2 — AdminMatchDetails stale history & lifecycle response protection", () => {
  it("8 & 9. clears/reloads on cycle change and blocks stale cycle-1 history and lifecycle step ball", () => {
    const admin = createCycleController("admin-test", 1);
    const staleHistory = admin.beginHistoryFetch();

    // Advance via lifecycle response (e.g., manual/auto cycle rollover observed in response.match)
    admin.handleLifecycleResponse({
      match: { matchId: "admin-test", cycle: 2, status: "live", currentInnings: 1 },
      ball: { seq: 12, cycle: 1, innings: 2, totalRuns: 6, isWicket: false, isLegalDelivery: true }, // stale cycle-1 ball
    });

    assert.equal(admin.state.balls.length, 0);
    assert.equal(admin.state.ballsAttempt, 1);

    // Late cycle-1 history response ignored
    assert.equal(
      staleHistory.resolve([{ seq: 1, cycle: 1, innings: 1, totalRuns: 4, isWicket: false, isLegalDelivery: true }]),
      false
    );

    // Cycle-2 lifecycle step ball accepted
    assert.equal(
      admin.handleLifecycleResponse({
        match: { matchId: "admin-test", cycle: 2, status: "live", currentInnings: 1 },
        ball: { seq: 13, cycle: 2, innings: 1, totalRuns: 2, isWicket: false, isLegalDelivery: true },
      }),
      true
    );
    assert.deepEqual(admin.state.balls.map((b) => b.seq), [13]);
  });
});

describe("Phase 6D.5 Stage 2 — Predictions cycle isolation & Phase 6D.4 regression", () => {
  it("10. isolates prediction identity between cycle 1 and cycle 2", () => {
    const k1 = makePredictionKey("user-1", "demo-test", 1, 1, 0);
    const k2 = makePredictionKey("user-1", "demo-test", 2, 1, 0);
    const kLegacy = makePredictionKey("user-1", "demo-test", undefined, 1, 0);

    assert.notEqual(k1, k2);
    assert.equal(k1, kLegacy);
    assert.equal(k1, "user-1:demo-test:1:1:0");
    assert.equal(k2, "user-1:demo-test:2:1:0");
  });

  it("11. deduplicates repeated current-cycle seq values without double-counting", () => {
    const ctrl = createCycleController("demo-test", 2);
    ctrl.handleWsBall({ seq: 13, cycle: 2, innings: 1, totalRuns: 4, isWicket: false, isLegalDelivery: true, commentary: "" });
    ctrl.handleWsBall({ seq: 13, cycle: 2, innings: 1, totalRuns: 4, isWicket: false, isLegalDelivery: true, commentary: "Four!" });

    assert.equal(ctrl.state.balls.length, 1);
    assert.equal(ctrl.state.balls[0].commentary, "Four!");
    const totals = deriveLiveScoreboardTotals({ currentInnings: 1, totalRuns: 0, wickets: 0, legalBalls: 0 }, ctrl.state.balls);
    assert.deepEqual(totals, { totalRuns: 4, wickets: 0, legalBalls: 1, hasBallData: true });
  });

  it("12. keeps Phase 6D.4 live scoreboard, innings summary, and over-lock accurate across rollover", () => {
    const cycle2Match = {
      matchId: "demo-test",
      cycle: 2,
      status: "live",
      currentInnings: 1,
      totalRuns: 0,
      wickets: 0,
      legalBalls: 0,
      teamA: "India",
      teamB: "Australia",
      battingTeam: "India",
      bowlingTeam: "Australia",
    };

    const mixedBalls = [
      { seq: 1, cycle: 1, innings: 1, totalRuns: 6, isWicket: true, isLegalDelivery: true },
      { seq: 13, cycle: 2, innings: 1, totalRuns: 1, isWicket: false, isLegalDelivery: false }, // wide
      { seq: 14, cycle: 2, innings: 1, totalRuns: 4, isWicket: false, isLegalDelivery: true },
    ];

    const currentCycleBalls = filterBallsForCycle(mixedBalls, cycle2Match.cycle);
    const totals = deriveLiveScoreboardTotals(cycle2Match, currentCycleBalls);
    const summaries = computeInningsSummaries(currentCycleBalls, cycle2Match);
    const displayMatch = { ...cycle2Match, totalRuns: totals.totalRuns, wickets: totals.wickets, legalBalls: totals.legalBalls };

    assert.equal(displayMatch.totalRuns, 5);
    assert.equal(displayMatch.wickets, 0);
    assert.equal(displayMatch.legalBalls, 1);
    assert.equal(formatOvers(displayMatch.legalBalls), "0.1");
    assert.equal(formatRunRate(displayMatch.totalRuns, displayMatch.legalBalls), "30.00");
    assert.equal(summaries[0].runs, displayMatch.totalRuns);
    assert.equal(summaries[0].overs, "0.1");
    assert.equal(getCurrentOver(displayMatch.legalBalls), 0);
    assert.equal(isOverLocked(displayMatch, 0), true);
    assert.equal(isOverLocked(displayMatch, 1), false);
  });
});
