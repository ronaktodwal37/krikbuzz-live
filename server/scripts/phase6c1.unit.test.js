import { describe, it } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

import Match from "../src/models/Match.js";
import { resolveBattingOrder } from "../src/utils/matchToss.js";
import {
  DEFAULT_TOTAL_OVERS,
  getMaxLegalBallsForMatch,
  isInningsComplete,
  startMatch,
  pauseMatch,
  resumeMatch,
} from "../src/services/matchLifecycleService.js";
import { calculateDelivery } from "../src/services/scoringService.js";

const makeMatchDoc = (overrides = {}) =>
  new Match({
    matchId: "unit-6c1",
    teamA: "India",
    teamB: "Australia",
    ...overrides,
  });

describe("Phase 6C.1 — Match Schema Validation", () => {
  it("accepts all four valid statuses and rejects invalid statuses", async () => {
    for (const status of ["upcoming", "live", "paused", "completed"]) {
      const m = makeMatchDoc({ status });
      await m.validate();
    }

    const bad = makeMatchDoc({ status: "abandoned" });
    await assert.rejects(() => bad.validate(), /status/i);
  });

  it("validates totalOvers boundaries and defaults missing totalOvers to 20", async () => {
    const def = makeMatchDoc();
    await def.validate();
    assert.equal(def.totalOvers, 20);
    assert.equal(DEFAULT_TOTAL_OVERS, 20);

    for (const overs of [1, 20, 50]) {
      const m = makeMatchDoc({ totalOvers: overs });
      await m.validate();
    }

    for (const badOvers of [0, -1, 51, 10.5]) {
      const m = makeMatchDoc({ totalOvers: badOvers });
      await assert.rejects(() => m.validate(), /totalOvers/);
    }
  });

  it("validates optional team short names (max 10 chars) and optional metadata", async () => {
    const ok = makeMatchDoc({
      teamAShort: "IND",
      teamBShort: "AUS",
      result: "India won by 10 runs",
      createdBy: new mongoose.Types.ObjectId(),
      startedAt: new Date(),
      pausedAt: null,
      completedAt: null,
    });
    await ok.validate();

    const tooLong = makeMatchDoc({ teamAShort: "TOOLONGNAME1" });
    await assert.rejects(() => tooLong.validate(), /teamAShort/);
  });

  it("rejects identical teams case-insensitively and preserves server-derived batting order", async () => {
    const same = makeMatchDoc({ teamA: "India", teamB: "india" });
    await assert.rejects(() => same.validate(), /different teams/);

    // Client attempts to forge wrong batting order despite tossWinner="Australia", tossDecision="bat"
    const forged = makeMatchDoc({
      tossWinner: "australia",
      tossDecision: "bat",
      firstBattingTeam: "India",
      secondBattingTeam: "Australia",
    });
    await forged.validate();
    assert.equal(forged.tossWinner, "Australia");
    assert.equal(forged.tossDecision, "bat");
    assert.equal(forged.firstBattingTeam, "Australia");
    assert.equal(forged.secondBattingTeam, "India");
  });
});

describe("Phase 6C.1 — Toss Resolution Helper", () => {
  it("toss winner chooses bat", () => {
    const res = resolveBattingOrder({
      teamA: "India",
      teamB: "Australia",
      tossWinner: "australia",
      tossDecision: "BAT",
    });
    assert.deepEqual(res, {
      tossWinner: "Australia",
      tossDecision: "bat",
      firstBattingTeam: "Australia",
      secondBattingTeam: "India",
    });
  });

  it("toss winner chooses bowl", () => {
    const res = resolveBattingOrder({
      teamA: "India",
      teamB: "Australia",
      tossWinner: "india",
      tossDecision: "bowl",
    });
    assert.deepEqual(res, {
      tossWinner: "India",
      tossDecision: "bowl",
      firstBattingTeam: "Australia",
      secondBattingTeam: "India",
    });
  });

  it("missing toss defaults to teamA batting first", () => {
    const res = resolveBattingOrder({ teamA: "India", teamB: "Australia" });
    assert.deepEqual(res, {
      tossWinner: null,
      tossDecision: null,
      firstBattingTeam: "India",
      secondBattingTeam: "Australia",
    });
  });

  it("rejects invalid toss team, partial toss config, and invalid decision", () => {
    assert.throws(
      () => resolveBattingOrder({ teamA: "India", teamB: "Australia", tossWinner: "England", tossDecision: "bat" }),
      /must match either teamA or teamB/
    );
    assert.throws(
      () => resolveBattingOrder({ teamA: "India", teamB: "Australia", tossWinner: "India" }),
      /tossDecision is required/
    );
    assert.throws(
      () => resolveBattingOrder({ teamA: "India", teamB: "Australia", tossDecision: "bowl" }),
      /tossWinner is required/
    );
    assert.throws(
      () => resolveBattingOrder({ teamA: "India", teamB: "Australia", tossWinner: "India", tossDecision: "field" }),
      /"bat" or "bowl"/
    );
  });
});

describe("Phase 6C.1 — Configurable Innings Length", () => {
  it("supports 5, 10, 20 (and legacy missing), and 50-over innings completion", () => {
    for (const [overs, expectedBalls] of [
      [5, 30],
      [10, 60],
      [20, 120],
      [undefined, 120],
      [50, 300],
    ]) {
      const m = overs === undefined ? {} : { totalOvers: overs };
      assert.equal(getMaxLegalBallsForMatch(m), expectedBalls);
      assert.equal(isInningsComplete({ ...m, wickets: 0, legalBalls: expectedBalls - 1 }), false);
      assert.equal(isInningsComplete({ ...m, wickets: 0, legalBalls: expectedBalls }), true);
    }
  });

  it("illegal deliveries (wide, no-ball) do not advance legal-ball completion", async () => {
    const match = {
      matchId: "unit-5ov",
      totalOvers: 5,
      currentInnings: 1,
      totalRuns: 40,
      wickets: 2,
      legalBalls: 29,
    };

    const wide = await calculateDelivery(
      match,
      { batterRuns: 0, extras: 1, extraType: "wide", isWicket: false, wicketType: null, commentary: "Wide" },
      30
    );
    assert.equal(wide.updatedMatch.legalBalls, 29);
    assert.equal(isInningsComplete({ ...match, ...wide.updatedMatch }), false);

    const noBall = await calculateDelivery(
      match,
      { batterRuns: 4, extras: 1, extraType: "no-ball", isWicket: false, wicketType: null, commentary: "No ball 4" },
      31
    );
    assert.equal(noBall.updatedMatch.legalBalls, 29);
    assert.equal(isInningsComplete({ ...match, ...noBall.updatedMatch }), false);

    const legal = await calculateDelivery(
      match,
      { batterRuns: 1, extras: 0, extraType: "none", isWicket: false, wicketType: null, commentary: "Single" },
      32
    );
    assert.equal(legal.updatedMatch.legalBalls, 30);
    assert.equal(isInningsComplete({ ...match, ...legal.updatedMatch }), true);
  });
});

describe("Phase 6C.1 — Lifecycle Transitions (Mocked Atomic Store)", () => {
  const createMockStore = (initial) => {
    let doc = { ...initial };
    const events = [];

    const MatchMock = {
      findOneAndUpdate: async (filter, update) => {
        events.push(`persist:${filter.status}->${update.$set.status}`);
        if (doc.matchId !== filter.matchId || doc.status !== filter.status) {
          return null;
        }
        doc = { ...doc, ...update.$set };
        return { ...doc };
      },
      findOne: (filter) => ({
        select: () => ({
          lean: async () => (doc.matchId === filter.matchId ? { matchId: doc.matchId, status: doc.status } : null),
        }),
      }),
    };

    const broadcastMatchUpdate = (_id, updated) => {
      events.push(`broadcast:${updated.status}`);
    };

    return {
      getDoc: () => doc,
      events,
      deps: { Match: MatchMock, broadcastMatchUpdate, nowFn: () => new Date("2026-12-25T18:00:00Z") },
    };
  };

  it("handles upcoming -> live -> paused -> live preserving score/cycle and broadcasting strictly after persistence", async () => {
    const store = createMockStore({
      matchId: "unit-life",
      status: "upcoming",
      cycle: 2,
      totalRuns: 0,
      wickets: 0,
      legalBalls: 0,
      startedAt: null,
      pausedAt: null,
    });

    const started = await startMatch("unit-life", store.deps);
    assert.equal(started.status, "live");
    assert.equal(started.match.startedAt.toISOString(), "2026-12-25T18:00:00.000Z");
    assert.equal(started.match.pausedAt, null);

    // Simulate in-progress score
    store.getDoc().totalRuns = 45;
    store.getDoc().wickets = 2;
    store.getDoc().legalBalls = 30;

    const paused = await pauseMatch("unit-life", store.deps);
    assert.equal(paused.status, "paused");
    assert.equal(paused.match.totalRuns, 45);
    assert.equal(paused.match.wickets, 2);
    assert.equal(paused.match.legalBalls, 30);
    assert.equal(paused.match.cycle, 2);
    assert.ok(paused.match.pausedAt instanceof Date);

    const resumed = await resumeMatch("unit-life", store.deps);
    assert.equal(resumed.status, "live");
    assert.equal(resumed.match.pausedAt, null);
    assert.equal(resumed.match.totalRuns, 45);
    assert.equal(resumed.match.startedAt.toISOString(), "2026-12-25T18:00:00.000Z");

    assert.deepEqual(store.events, [
      "persist:upcoming->live",
      "broadcast:live",
      "persist:live->paused",
      "broadcast:paused",
      "persist:paused->live",
      "broadcast:live",
    ]);
  });

  it("rejects invalid transitions (409), missing match (404), and concurrent duplicate starts", async () => {
    const store = createMockStore({ matchId: "unit-race", status: "upcoming" });

    // Concurrent double start: strictly one succeeds, second gets 409
    const settled = await Promise.allSettled([
      startMatch("unit-race", store.deps),
      startMatch("unit-race", store.deps),
    ]);
    assert.equal(settled.filter((r) => r.status === "fulfilled").length, 1);
    const rejected = settled.find((r) => r.status === "rejected");
    assert.equal(rejected.reason.statusCode, 409);
    assert.equal(rejected.reason.code, "INVALID_STATUS_TRANSITION");

    // Cannot resume when live
    await assert.rejects(
      () => resumeMatch("unit-race", store.deps),
      (err) => err?.statusCode === 409 && err?.code === "INVALID_STATUS_TRANSITION"
    );

    // Completed match cannot be started, paused, or resumed
    store.getDoc().status = "completed";
    for (const fn of [startMatch, pauseMatch, resumeMatch]) {
      await assert.rejects(
        () => fn("unit-race", store.deps),
        (err) => err?.statusCode === 409 && err?.code === "INVALID_STATUS_TRANSITION"
      );
    }

    // Missing match returns 404
    await assert.rejects(
      () => startMatch("does-not-exist", store.deps),
      (err) => err?.statusCode === 404 && err?.code === "MATCH_NOT_FOUND"
    );
  });
});

describe("Phase 6C.1 — Prediction Pause Behavior (Code Verification)", () => {
  it("predictionService.createPrediction enforces status === 'live' (so 'paused' is closed)", async () => {
    const fs = await import("node:fs");
    const src = fs.readFileSync(new URL("../src/services/predictionService.js", import.meta.url), "utf8");
    assert.match(src, /if\s*\(\s*match\.status\s*!==\s*"live"\s*\)/);
    assert.match(src, /MATCH_NOT_LIVE/);
  });
});
