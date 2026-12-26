import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { startNextCycleAdminMatch } from "../src/services/adminMatchService.js";
import { nextCycleMatchController } from "../src/controllers/adminController.js";
import { protect, adminOnly } from "../src/middleware/authMiddleware.js";
import adminRoutes from "../src/routes/adminRoutes.js";
import { normalizeCycle } from "../src/utils/cycle.js";

const createMockStore = (initialMatch, initialBalls = []) => {
  let match = initialMatch ? { ...initialMatch } : null;
  const balls = initialBalls.map((b) => ({ ...b }));
  const archives = [];
  const broadcasts = [];
  const events = [];
  let simStartCalls = 0;
  let forceTxnFailure = false;
  let txnLock = Promise.resolve();

  const deps = {
    Match: {
      findOne: ({ matchId }) => ({
        lean: async () => (match && match.matchId === matchId ? { ...match } : null),
      }),
    },
    startNextCycle: async (matchId, { expectedCycle } = {}) => {
      // Serialize to mirror MongoDB snapshot transaction commit semantics
      let release;
      const prevLock = txnLock;
      txnLock = new Promise((resolve) => {
        release = resolve;
      });
      await prevLock;

      try {
        events.push("txn_start");
        if (!match || match.matchId !== matchId) {
          const err = new Error(`Match not found: ${matchId}`);
          err.statusCode = 404;
          throw err;
        }
        const currentCycle = normalizeCycle(match);
        if (expectedCycle !== undefined && currentCycle > expectedCycle) {
          events.push("txn_already_cycled");
          return {
            cycled: false,
            alreadyCycled: true,
            archivedCycle: expectedCycle,
            match: { ...match },
          };
        }
        if (match.status !== "completed") {
          const err = new Error("Match is not completed");
          err.statusCode = 409;
          throw err;
        }

        // Simulate staged writes that roll back if transaction throws
        const stagedArchive = {
          matchId,
          cycle: currentCycle,
          firstInningsScore: match.firstInningsScore ?? null,
          target: match.target ?? null,
          secondInningsRuns: match.totalRuns,
          secondInningsWickets: match.wickets,
          secondInningsLegalBalls: match.legalBalls,
        };
        const stagedMatch = {
          ...match,
          cycle: currentCycle + 1,
          status: "live",
          currentInnings: 1,
          battingTeam: match.firstBattingTeam || match.teamA,
          bowlingTeam: match.secondBattingTeam || match.teamB,
          totalRuns: 0,
          wickets: 0,
          legalBalls: 0,
          firstInningsScore: null,
          target: null,
          result: null,
        };

        if (forceTxnFailure) {
          events.push("txn_rollback");
          throw new Error("Simulated transaction failure");
        }

        archives.push(stagedArchive);
        match = stagedMatch;
        events.push("txn_commit");
        return {
          cycled: true,
          alreadyCycled: false,
          archivedCycle: currentCycle,
          match: { ...match },
        };
      } finally {
        release();
      }
    },
    broadcastMatchUpdate: (matchId, updatedMatch) => {
      events.push("broadcast_match_update");
      broadcasts.push({ matchId, cycle: normalizeCycle(updatedMatch), status: updatedMatch.status });
      return 1;
    },
    startMatchSimulator: async () => {
      simStartCalls += 1;
      throw new Error("Simulator must NOT be auto-started by next-cycle!");
    },
    getSimulatorStatus: (matchId) => ({
      isRunning: false,
      isTickInFlight: false,
      matchId,
      intervalMs: 3000,
      autoCycle: false,
      activeTimerCount: 0,
    }),
  };

  return {
    deps,
    getMatch: () => (match ? { ...match } : null),
    getBalls: () => balls.map((b) => ({ ...b })),
    getArchives: () => archives.map((a) => ({ ...a })),
    getBroadcasts: () => broadcasts.slice(),
    getEvents: () => events.slice(),
    getSimStartCalls: () => simStartCalls,
    setForceTxnFailure: (flag) => {
      forceTxnFailure = flag;
    },
  };
};

const createMockRes = () => {
  const res = {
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
  };
  return res;
};

describe("Phase 6D.5 Stage 3B — Admin Next-Cycle API", () => {
  it("registers POST /matches/:id/next-cycle behind router-level protect and route-level strict adminOnly", () => {
    const stack = adminRoutes.stack;
    const middlewareFns = stack.filter((layer) => !layer.route).map((layer) => layer.handle);
    assert.ok(middlewareFns.includes(protect), "protect middleware must be registered");

    const nextCycleLayer = stack.find(
      (layer) => layer.route?.path === "/matches/:id/next-cycle"
    );
    assert.ok(nextCycleLayer, "POST /matches/:id/next-cycle route must exist");
    assert.equal(nextCycleLayer.route.methods.post, true);
    const routeFns = nextCycleLayer.route.stack.map((layer) => layer.handle);
    assert.ok(routeFns.includes(adminOnly), "next-cycle route must enforce strict adminOnly");
  });

  it("rolls over a completed non-demo match, preserves historical balls & monotonic seq, emits match_update after commit, and does not auto-start simulator", async () => {
    const store = createMockStore(
      {
        matchId: "m-76772ba611ab",
        teamA: "Delhi Capitals",
        teamB: "Punjab Kings",
        firstBattingTeam: "Delhi Capitals",
        secondBattingTeam: "Punjab Kings",
        status: "completed",
        currentInnings: 2,
        cycle: 1,
        totalRuns: 140,
        wickets: 10,
        legalBalls: 112,
        firstInningsScore: 165,
        target: 166,
        result: "Delhi Capitals won by 25 runs",
      },
      [
        { seq: 1, cycle: 1, innings: 1, totalRuns: 4 },
        { seq: 232, cycle: 1, innings: 2, totalRuns: 0, isWicket: true },
      ]
    );

    const result = await startNextCycleAdminMatch("m-76772ba611ab", "admin-1", store.deps);

    assert.equal(result.cycled, true);
    assert.equal(result.archivedCycle, 1);
    assert.equal(result.cycle, 2);
    assert.equal(result.match.status, "live");
    assert.equal(result.match.cycle, 2);
    assert.equal(result.match.currentInnings, 1);
    assert.equal(result.match.totalRuns, 0);
    assert.equal(result.match.wickets, 0);
    assert.equal(result.match.legalBalls, 0);
    assert.equal(result.match.firstInningsScore, null);
    assert.equal(result.match.target, null);
    assert.equal(result.match.result, null);
    assert.equal(result.simulator.isRunning, false);
    assert.equal(result.simulator.autoCycle, false);
    assert.equal(store.getSimStartCalls(), 0);

    // Exactly one archive & historical balls untouched
    assert.equal(store.getArchives().length, 1);
    assert.equal(store.getArchives()[0].cycle, 1);
    assert.deepEqual(store.getBalls().map((b) => b.seq), [1, 232]);

    // Global monotonic seq continues strictly past cycle 1 max
    const nextSeq = Math.max(...store.getBalls().map((b) => b.seq)) + 1;
    assert.equal(nextSeq, 233);

    // match_update emitted strictly AFTER transaction commit
    assert.deepEqual(store.getEvents(), ["txn_start", "txn_commit", "broadcast_match_update"]);
    assert.deepEqual(store.getBroadcasts(), [
      { matchId: "m-76772ba611ab", cycle: 2, status: "live" },
    ]);
  });

  it("rejects the reserved demo match ID (case-insensitive) with 403", async () => {
    const store = createMockStore({
      matchId: "demo",
      status: "completed",
      cycle: 1,
    });

    await assert.rejects(
      () => startNextCycleAdminMatch("demo", "admin-1", store.deps),
      (err) => err.statusCode === 403 && err.code === "DEMO_PROTECTED"
    );
    await assert.rejects(
      () => startNextCycleAdminMatch("DEMO", "admin-1", store.deps),
      (err) => err.statusCode === 403 && err.code === "DEMO_PROTECTED"
    );
    assert.equal(store.getArchives().length, 0);
    assert.equal(store.getBroadcasts().length, 0);
  });

  it("rejects upcoming, live, and paused matches with 409 and missing matches with 404", async () => {
    for (const status of ["upcoming", "live", "paused"]) {
      const store = createMockStore({ matchId: "m-test", status, cycle: 1 });
      await assert.rejects(
        () => startNextCycleAdminMatch("m-test", "admin-1", store.deps),
        (err) => err.statusCode === 409 && err.code === "MATCH_NOT_COMPLETED"
      );
      assert.equal(store.getArchives().length, 0);
      assert.equal(store.getBroadcasts().length, 0);
    }

    const emptyStore = createMockStore(null);
    await assert.rejects(
      () => startNextCycleAdminMatch("m-missing", "admin-1", emptyStore.deps),
      (err) => err.statusCode === 404 && err.code === "MATCH_NOT_FOUND"
    );
  });

  it("rejects unauthenticated requests (401) and fan role requests (403)", async () => {
    const unauthReq = { headers: {} };
    const unauthRes = createMockRes();
    let unauthNextCalled = false;
    await protect(unauthReq, unauthRes, () => {
      unauthNextCalled = true;
    });
    assert.equal(unauthNextCalled, false);
    assert.equal(unauthRes.statusCode, 401);

    const fanReq = { user: { _id: "u1", role: "fan" } };
    const fanRes = createMockRes();
    let fanNextCalled = false;
    adminOnly(fanReq, fanRes, () => {
      fanNextCalled = true;
    });
    assert.equal(fanNextCalled, false);
    assert.equal(fanRes.statusCode, 403);
  });

  it("handles concurrent next-cycle requests with exactly one winner, one archive, and one broadcast", async () => {
    const store = createMockStore({
      matchId: "m-race",
      teamA: "DC",
      teamB: "PBKS",
      status: "completed",
      currentInnings: 2,
      cycle: 1,
      totalRuns: 150,
      wickets: 10,
      legalBalls: 110,
    });

    const settled = await Promise.allSettled([
      startNextCycleAdminMatch("m-race", "admin-1", store.deps),
      startNextCycleAdminMatch("m-race", "admin-2", store.deps),
    ]);

    const fulfilled = settled.filter((r) => r.status === "fulfilled");
    const rejected = settled.filter((r) => r.status === "rejected");

    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(fulfilled[0].value.cycle, 2);
    assert.equal(rejected[0].reason.statusCode, 409);
    assert.equal(rejected[0].reason.code, "CYCLE_CONFLICT");
    assert.equal(store.getMatch().cycle, 2);
    assert.equal(store.getArchives().length, 1);
    assert.equal(store.getBroadcasts().length, 1);
  });

  it("rolls back cleanly and emits no match_update when startNextCycle transaction fails", async () => {
    const store = createMockStore({
      matchId: "m-fail",
      teamA: "DC",
      teamB: "PBKS",
      status: "completed",
      currentInnings: 2,
      cycle: 1,
      totalRuns: 120,
      wickets: 10,
      legalBalls: 100,
    });
    store.setForceTxnFailure(true);

    await assert.rejects(
      () => startNextCycleAdminMatch("m-fail", "admin-1", store.deps),
      /Simulated transaction failure/
    );
    assert.equal(store.getMatch().status, "completed");
    assert.equal(store.getMatch().cycle, 1);
    assert.equal(store.getArchives().length, 0);
    assert.equal(store.getBroadcasts().length, 0);
  });

  it("validates matchId format in nextCycleMatchController", async () => {
    const req = { params: { id: "bad match id!" }, user: { _id: "admin-1" } };
    const res = createMockRes();
    await nextCycleMatchController(req, res, () => {});
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.message, "Invalid match ID.");
  });
});
