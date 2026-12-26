import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildArchivedCycleScorecard,
  getAdminArchivedCycle,
} from "../src/services/adminMatchService.js";
import { getArchivedCycleController } from "../src/controllers/adminController.js";
import {
  protect,
  adminOnly,
  adminOrDemoAdmin,
} from "../src/middleware/authMiddleware.js";
import adminRoutes from "../src/routes/adminRoutes.js";
import { buildCycleFilter } from "../src/utils/cycle.js";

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

const createReadOnlyDeps = (archives, balls) => {
  const queries = [];
  let writeAttempted = false;

  const stripFields = (doc, selectSpec) => {
    const copy = { ...doc };
    for (const token of String(selectSpec || "").split(/\s+/).filter(Boolean)) {
      if (token.startsWith("-")) {
        delete copy[token.slice(1)];
      }
    }
    return copy;
  };

  return {
    queries,
    didAttemptWrite: () => writeAttempted,
    deps: {
      MatchCycleArchive: {
        findOne: (filter) => {
          queries.push({ model: "MatchCycleArchive", filter });
          return {
            select: (selectSpec) => ({
              lean: async () => {
                const found = archives.find(
                  (a) => a.matchId === filter.matchId && a.cycle === filter.cycle
                );
                return found ? stripFields(found, selectSpec) : null;
              },
            }),
          };
        },
        updateOne: async () => { writeAttempted = true; throw new Error("Write forbidden"); },
        findOneAndUpdate: async () => { writeAttempted = true; throw new Error("Write forbidden"); },
      },
      Ball: {
        find: (filter) => {
          queries.push({ model: "Ball", filter });
          return {
            sort: (sortSpec) => ({
              select: (selectSpec) => ({
                lean: async () => {
                  const matched = balls
                    .filter((b) => b.matchId === filter.matchId && matchesCycleFilter(b, filter))
                    .sort((a, b) => (sortSpec.seq === 1 ? a.seq - b.seq : b.seq - a.seq))
                    .map((b) => stripFields(b, selectSpec));
                  return matched;
                },
              }),
            }),
          };
        },
        updateOne: async () => { writeAttempted = true; throw new Error("Write forbidden"); },
        deleteMany: async () => { writeAttempted = true; throw new Error("Write forbidden"); },
      },
    },
  };
};

describe("Phase 6D.8 — Archived Cycle Historical Scorecard API", () => {
  it("registers GET /matches/:id/cycles/:cycle behind router-level protect and route-level adminOrDemoAdmin", () => {
    const stack = adminRoutes.stack;
    const middlewareFns = stack.filter((layer) => !layer.route).map((layer) => layer.handle);
    assert.ok(middlewareFns.includes(protect), "protect middleware required");

    const layer = stack.find((l) => l.route?.path === "/matches/:id/cycles/:cycle");
    assert.ok(layer, "GET /matches/:id/cycles/:cycle route must exist");
    assert.equal(layer.route.methods.get, true);
    const routeFns = layer.route.stack.map((s) => s.handle);
    assert.ok(routeFns.includes(adminOrDemoAdmin), "adminOrDemoAdmin middleware required");
  });

  it("rejects unauthenticated (401) and fan (403) requests", async () => {
    const res401 = createMockRes();
    let next401 = false;
    await protect({ headers: {} }, res401, () => { next401 = true; });
    assert.equal(next401, false);
    assert.equal(res401.statusCode, 401);

    const res403 = createMockRes();
    let next403 = false;
    adminOnly({ user: { _id: "u1", role: "fan" } }, res403, () => { next403 = true; });
    assert.equal(next403, false);
    assert.equal(res403.statusCode, 403);
  });

  it("validates matchId and positive integer cycle parameters (400)", async () => {
    for (const badCycle of ["0", "-1", "abc", "1.5", "01", ""]) {
      const res = createMockRes();
      await getArchivedCycleController(
        { params: { id: "m-1", cycle: badCycle } },
        res,
        () => {}
      );
      assert.equal(res.statusCode, 400, `Expected 400 for cycle="${badCycle}"`);
    }

    const resBadId = createMockRes();
    await getArchivedCycleController(
      { params: { id: "bad id!", cycle: "1" } },
      resBadId,
      () => {}
    );
    assert.equal(resBadId.statusCode, 400);
  });

  it("returns 404 when requested archived cycle does not exist", async () => {
    const env = createReadOnlyDeps([], []);
    await assert.rejects(
      () => getAdminArchivedCycle("m-missing", 1, env.deps),
      (err) => err.statusCode === 404 && err.code === "ARCHIVE_NOT_FOUND"
    );
    assert.equal(env.didAttemptWrite(), false);
  });

  it("reconstructs Cycle 1 (including legacy balls without cycle) and strips internal fields", async () => {
    const archives = [
      {
        matchId: "m-dc-pbks",
        cycle: 1,
        teamA: "Delhi Capitals",
        teamB: "Punjab Kings",
        bowlingTeam: "Delhi Capitals", // 1st innings batting team
        battingTeam: "Punjab Kings",   // 2nd innings batting team
        firstInningsScore: 15,
        target: 16,
        secondInningsRuns: 10,
        secondInningsWickets: 1,
        secondInningsLegalBalls: 6,
        __v: 0,
      },
    ];
    const balls = [
      // Legacy Cycle 1 ball without explicit cycle field
      { seq: 1, matchId: "m-dc-pbks", innings: 1, over: 0, ballInOver: 1, batterRuns: 4, extras: 0, extraType: "none", totalRuns: 4, isWicket: false, isLegalDelivery: true, commentary: "Four!", idempotencyKey: "secret-1", __v: 0 },
      { seq: 2, matchId: "m-dc-pbks", cycle: 1, innings: 1, over: 0, ballInOver: 2, batterRuns: 0, extras: 1, extraType: "wide", totalRuns: 1, isWicket: false, isLegalDelivery: false, commentary: "Wide", idempotencyKey: "secret-2", __v: 0 },
      { seq: 3, matchId: "m-dc-pbks", cycle: 1, innings: 1, over: 0, ballInOver: 2, batterRuns: 6, extras: 0, extraType: "none", totalRuns: 6, isWicket: false, isLegalDelivery: true, commentary: "Six!", idempotencyKey: "secret-3", __v: 0 },
      { seq: 4, matchId: "m-dc-pbks", cycle: 1, innings: 1, over: 0, ballInOver: 3, batterRuns: 0, extras: 0, extraType: "none", totalRuns: 0, isWicket: true, wicketType: "bowled", isLegalDelivery: true, commentary: "Bowled!", idempotencyKey: "secret-4", __v: 0 },
      { seq: 5, matchId: "m-dc-pbks", cycle: 1, innings: 1, over: 0, ballInOver: 4, batterRuns: 1, extras: 1, extraType: "no-ball", totalRuns: 2, isWicket: false, isLegalDelivery: false, commentary: "No ball", idempotencyKey: "secret-5", __v: 0 },
      { seq: 6, matchId: "m-dc-pbks", cycle: 1, innings: 1, over: 0, ballInOver: 4, batterRuns: 0, extras: 2, extraType: "leg-bye", totalRuns: 2, isWicket: false, isLegalDelivery: true, commentary: "Leg bye", idempotencyKey: "secret-6", __v: 0 },
      // Cycle 1 innings 2
      { seq: 7, matchId: "m-dc-pbks", cycle: 1, innings: 2, over: 0, ballInOver: 1, batterRuns: 0, extras: 0, extraType: "none", totalRuns: 0, isWicket: false, isLegalDelivery: true, commentary: "Dot", idempotencyKey: "secret-7", __v: 0 },
      { seq: 8, matchId: "m-dc-pbks", cycle: 1, innings: 2, over: 0, ballInOver: 2, batterRuns: 0, extras: 1, extraType: "bye", totalRuns: 1, isWicket: false, isLegalDelivery: true, commentary: "Bye", idempotencyKey: "secret-8", __v: 0 },
      { seq: 9, matchId: "m-dc-pbks", cycle: 1, innings: 2, over: 0, ballInOver: 3, batterRuns: 6, extras: 0, extraType: "none", totalRuns: 6, isWicket: false, isLegalDelivery: true, commentary: "Huge!", idempotencyKey: "secret-9", __v: 0 },
      { seq: 10, matchId: "m-dc-pbks", cycle: 1, innings: 2, over: 0, ballInOver: 4, batterRuns: 0, extras: 0, extraType: "none", totalRuns: 0, isWicket: true, wicketType: "caught", isLegalDelivery: true, commentary: "Out!", idempotencyKey: "secret-10", __v: 0 },
      { seq: 11, matchId: "m-dc-pbks", cycle: 1, innings: 2, over: 0, ballInOver: 5, batterRuns: 3, extras: 0, extraType: "none", totalRuns: 3, isWicket: false, isLegalDelivery: true, commentary: "Three", idempotencyKey: "secret-11", __v: 0 },
      // Cycle 2 & Cycle 3 balls that MUST NOT leak into Cycle 1
      { seq: 12, matchId: "m-dc-pbks", cycle: 2, innings: 1, over: 0, ballInOver: 1, batterRuns: 6, extras: 0, extraType: "none", totalRuns: 6, isWicket: false, isLegalDelivery: true, commentary: "Cycle 2" },
      { seq: 13, matchId: "m-dc-pbks", cycle: 3, innings: 1, over: 0, ballInOver: 1, batterRuns: 4, extras: 0, extraType: "none", totalRuns: 4, isWicket: false, isLegalDelivery: true, commentary: "Cycle 3" },
    ];

    const env = createReadOnlyDeps(archives, balls);
    const data = await getAdminArchivedCycle("m-dc-pbks", 1, env.deps);

    assert.equal(env.didAttemptWrite(), false);
    assert.deepEqual(env.queries[1].filter, {
      matchId: "m-dc-pbks",
      ...buildCycleFilter(1),
    });
    assert.equal("__v" in data.archive, false);
    assert.equal(data.balls.length, 11);
    assert.deepEqual(data.balls.map((b) => b.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    assert.ok(data.balls.every((b) => !("__v" in b) && !("idempotencyKey" in b)));

    assert.equal(data.playerStatsSupported, false);
    assert.match(data.playerStatsNote, /not currently supported/i);
    assert.equal(data.result, "Delhi Capitals won by 5 runs");

    const inn1 = data.inningsSummaries[0];
    assert.equal(inn1.teamName, "Delhi Capitals");
    assert.equal(inn1.runs, 15);
    assert.equal(inn1.wickets, 1);
    assert.equal(inn1.legalBalls, 4);
    assert.equal(inn1.overs, "0.4");
    assert.equal(inn1.fours, 1);
    assert.equal(inn1.sixes, 1);
    assert.deepEqual(inn1.extras, { total: 4, wides: 1, noBalls: 1, byes: 0, legByes: 2 });

    const inn2 = data.inningsSummaries[1];
    assert.equal(inn2.teamName, "Punjab Kings");
    assert.equal(inn2.runs, 10);
    assert.equal(inn2.wickets, 1);
    assert.equal(inn2.dotBalls, 1);
    assert.deepEqual(inn2.extras, { total: 1, wides: 0, noBalls: 0, byes: 1, legByes: 0 });

    assert.equal(data.overByOver.length, 2);
    assert.equal(data.overByOver[0].runningRuns, 15);
    assert.equal(data.overByOver[0].runningWickets, 1);
    assert.equal(data.overByOver[1].runningRuns, 10);

    assert.deepEqual(data.fallOfWickets, [
      { innings: 1, teamName: "Delhi Capitals", wicketNumber: 1, score: 11, over: 0, ballInOver: 3, position: "0.3", wicketType: "bowled", seq: 4 },
      { innings: 2, teamName: "Punjab Kings", wicketNumber: 1, score: 7, over: 0, ballInOver: 4, position: "0.4", wicketType: "caught", seq: 10 },
    ]);
  });

  it("isolates Cycle 2 strictly without pulling legacy or Cycle 1/3 deliveries", async () => {
    const archives = [
      {
        matchId: "m-dc-pbks",
        cycle: 2,
        teamA: "Delhi Capitals",
        teamB: "Punjab Kings",
        bowlingTeam: "Delhi Capitals",
        battingTeam: "Punjab Kings",
        firstInningsScore: 4,
        target: 5,
        secondInningsRuns: 6,
        secondInningsWickets: 0,
        secondInningsLegalBalls: 1,
      },
    ];
    const balls = [
      { seq: 1, matchId: "m-dc-pbks", innings: 1, over: 0, ballInOver: 1, batterRuns: 6, extras: 0, extraType: "none", totalRuns: 6, isWicket: false, isLegalDelivery: true },
      { seq: 2, matchId: "m-dc-pbks", cycle: 1, innings: 1, over: 0, ballInOver: 1, batterRuns: 4, extras: 0, extraType: "none", totalRuns: 4, isWicket: false, isLegalDelivery: true },
      { seq: 20, matchId: "m-dc-pbks", cycle: 2, innings: 1, over: 0, ballInOver: 1, batterRuns: 4, extras: 0, extraType: "none", totalRuns: 4, isWicket: false, isLegalDelivery: true },
      { seq: 21, matchId: "m-dc-pbks", cycle: 2, innings: 2, over: 0, ballInOver: 1, batterRuns: 6, extras: 0, extraType: "none", totalRuns: 6, isWicket: false, isLegalDelivery: true },
      { seq: 30, matchId: "m-dc-pbks", cycle: 3, innings: 1, over: 0, ballInOver: 1, batterRuns: 2, extras: 0, extraType: "none", totalRuns: 2, isWicket: false, isLegalDelivery: true },
    ];

    const env = createReadOnlyDeps(archives, balls);
    const data = await getAdminArchivedCycle("m-dc-pbks", 2, env.deps);

    assert.deepEqual(env.queries[1].filter, { matchId: "m-dc-pbks", cycle: 2 });
    assert.deepEqual(data.balls.map((b) => b.seq), [20, 21]);
    assert.equal(data.result, "Punjab Kings won by 10 wickets");
  });

  it("handles empty deliveries safely by falling back to archive summary totals", () => {
    const data = buildArchivedCycleScorecard(
      {
        matchId: "m-empty",
        cycle: 1,
        teamA: "Team A",
        teamB: "Team B",
        bowlingTeam: "Team A",
        battingTeam: "Team B",
        firstInningsScore: 120,
        target: 121,
        secondInningsRuns: 120,
        secondInningsWickets: 9,
        secondInningsLegalBalls: 120,
      },
      []
    );

    assert.equal(data.inningsSummaries[0].runs, 120);
    assert.equal(data.inningsSummaries[0].wickets, null);
    assert.equal(data.inningsSummaries[0].hasBallData, false);
    assert.equal(data.inningsSummaries[1].runs, 120);
    assert.equal(data.inningsSummaries[1].overs, "20.0");
    assert.equal(data.result, "Match tied");
    assert.deepEqual(data.overByOver, []);
    assert.deepEqual(data.fallOfWickets, []);
  });
});
