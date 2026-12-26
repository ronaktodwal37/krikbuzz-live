import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";

import {
  adminCompleteMatch,
  pauseMatch,
  startMatch,
  resumeMatch,
} from "../src/services/matchLifecycleService.js";
import {
  pauseAdminMatch,
  completeAdminMatch,
} from "../src/services/adminMatchService.js";
import {
  stepMatchDelivery,
  startSimulator,
  stopAllSimulators,
  getSimulatorStatus,
} from "../src/services/matchSimulator.js";
import { settleRemainingInningsPredictionsInSession } from "../src/services/predictionService.js";

afterEach(() => {
  stopAllSimulators();
});

const createFakeTimers = () => {
  let nextId = 1;
  const tasks = new Map();
  return {
    tasks,
    setTimeoutFn(fn, delay) {
      const id = nextId++;
      tasks.set(id, { fn, delay });
      return id;
    },
    clearTimeoutFn(id) {
      tasks.delete(id);
    },
  };
};

// Mock session simulating ACID commit vs rollback snapshot restore
const createTransactionalStore = (initial) => {
  let state = structuredClone(initial);
  const events = [];

  const session = {
    withTransaction: async (fn) => {
      const snapshot = structuredClone(state);
      events.push("txn:begin");
      try {
        await fn();
        events.push("txn:commit");
      } catch (err) {
        state = snapshot;
        events.push("txn:rollback");
        throw err;
      }
    },
    endSession: async () => {
      events.push("txn:end");
    },
  };

  return {
    getState: () => state,
    events,
    session,
    startSession: async () => session,
  };
};

describe("Phase 6C.3.1 — DB-First Pause & Complete Race Hardening", () => {
  it("1. pause persists status='paused' BEFORE stopping simulator and waiting idle", async () => {
    const events = [];
    const match = { matchId: "m-p1", status: "live", totalRuns: 30, wickets: 1, legalBalls: 18 };
    const deps = {
      pauseMatch: async () => {
        match.status = "paused";
        events.push("db:paused");
        return { match: { ...match } };
      },
      stopSimulator: () => { events.push("sim:stop"); return true; },
      waitForSimulatorIdle: async () => { events.push("sim:waitIdle"); },
      getSimulatorStatus: (matchId) => ({ isRunning: false, isTickInFlight: false, matchId }),
    };

    const res = await pauseAdminMatch("m-p1", "admin-1", deps);
    assert.equal(res.match.status, "paused");
    assert.deepEqual(events, ["db:paused", "sim:stop", "sim:waitIdle"]);
  });

  it("2 & 3. stepMatchDelivery cannot commit after pause or completion during pre-commit recheck", async () => {
    for (const nextStatus of ["paused", "completed"]) {
      let reads = 0;
      let recorded = 0;
      const deps = {
        Match: {
          findOne: () => ({
            lean: async () => {
              reads += 1;
              // First check sees "live"; immediate pre-record recheck sees paused/completed
              return {
                matchId: `m-race-${nextStatus}`,
                status: reads === 1 ? "live" : nextStatus,
                currentInnings: 1,
                totalOvers: 20,
                totalRuns: 10,
                wickets: 0,
                legalBalls: 6,
              };
            },
          }),
        },
        recordDelivery: async () => {
          recorded += 1;
          throw new Error("Must never commit after pause/completion!");
        },
        isInningsComplete: () => false,
        generateDelivery: () => ({ batterRuns: 1, extras: 0, extraType: "none", isWicket: false, wicketType: null, commentary: "1" }),
      };

      await assert.rejects(
        () => stepMatchDelivery(`m-race-${nextStatus}`, { deps }),
        (err) => err?.statusCode === 409 && err?.code === "MATCH_NOT_LIVE"
      );
      assert.equal(recorded, 0);
      assert.equal(getSimulatorStatus(`m-race-${nextStatus}`).isTickInFlight, false);
    }
  });

  it("4. concurrent pause requests allow strictly one winner", async () => {
    let status = "live";
    const matchMock = {
      findOneAndUpdate: async (filter, update) => {
        await new Promise((r) => setImmediate(r));
        if (status !== filter.status) return null;
        status = update.$set.status;
        return { matchId: filter.matchId, status };
      },
      findOne: () => ({ select: () => ({ lean: async () => ({ matchId: "m-cp", status }) }) }),
    };

    const results = await Promise.allSettled([
      pauseMatch("m-cp", { Match: matchMock, broadcastMatchUpdate: () => {} }),
      pauseMatch("m-cp", { Match: matchMock, broadcastMatchUpdate: () => {} }),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(results.filter((r) => r.status === "rejected" && r.reason.statusCode === 409).length, 1);
  });

  it("5. concurrent complete requests allow strictly one winner", async () => {
    const tx = createTransactionalStore({
      match: { matchId: "m-cc", status: "live", currentInnings: 1, totalRuns: 50, wickets: 2, legalBalls: 24, cycle: 1 },
    });
    const deps = {
      startSession: tx.startSession,
      ensurePredictionIndexes: async () => {},
      Match: {
        findOne: () => ({ session: async () => ({ ...tx.getState().match }) }),
        findOneAndUpdate: async (filter, update) => {
          await new Promise((r) => setImmediate(r));
          if (!filter.status.$in.includes(tx.getState().match.status)) return null;
          Object.assign(tx.getState().match, update.$set);
          return { ...tx.getState().match };
        },
      },
      settleRemainingInningsPredictionsInSession: async () => ({ settledCount: 0, voidedCount: 0 }),
      broadcastMatchUpdate: () => {},
    };

    const results = await Promise.allSettled([
      adminCompleteMatch("m-cc", {}, deps),
      adminCompleteMatch("m-cc", {}, deps),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(results.filter((r) => r.status === "rejected" && r.reason.statusCode === 409).length, 1);
  });

  it("6. pausing match A does not affect match B simulator", async () => {
    const stopped = [];
    const depsA = {
      pauseMatch: async () => ({ match: { matchId: "m-A", status: "paused" } }),
      stopSimulator: (id) => { stopped.push(id); return true; },
      waitForSimulatorIdle: async () => {},
      getSimulatorStatus: (id) => ({ isRunning: id === "m-B", matchId: id }),
    };

    await pauseAdminMatch("m-A", "admin-1", depsA);
    assert.deepEqual(stopped, ["m-A"]);
    assert.equal(depsA.getSimulatorStatus("m-B").isRunning, true);
  });

  it("7 & 14. completion preserves final committed scoreboard and completed matches cannot restart", async () => {
    const tx = createTransactionalStore({
      match: {
        matchId: "m-final",
        teamA: "India",
        teamB: "Australia",
        battingTeam: "Australia",
        bowlingTeam: "India",
        status: "paused",
        currentInnings: 2,
        cycle: 1,
        totalRuns: 175,
        wickets: 7,
        legalBalls: 108,
        target: 201,
        result: null,
      },
    });
    const deps = {
      startSession: tx.startSession,
      ensurePredictionIndexes: async () => {},
      Match: {
        findOne: () => ({ session: async () => ({ ...tx.getState().match }) }),
        findOneAndUpdate: async (filter, update) => {
          if (!filter.status.$in.includes(tx.getState().match.status)) return null;
          Object.assign(tx.getState().match, update.$set);
          return { ...tx.getState().match };
        },
      },
      settleRemainingInningsPredictionsInSession: async () => ({ settledCount: 1, voidedCount: 0 }),
      broadcastMatchUpdate: () => {},
    };

    const res = await completeAdminMatch("m-final", "admin-1", {}, {
      adminCompleteMatch: (id, opts) => adminCompleteMatch(id, opts, deps),
      stopSimulator: () => true,
      waitForSimulatorIdle: async () => {},
      getSimulatorStatus: (matchId) => ({ isRunning: false, matchId }),
    });
    assert.equal(res.match.status, "completed");
    assert.equal(res.match.totalRuns, 175);
    assert.equal(res.match.wickets, 7);
    assert.equal(res.match.legalBalls, 108);
    assert.equal(res.match.result, "India won by 25 runs");

    const statusMock = {
      findOneAndUpdate: async () => null,
      findOne: () => ({ select: () => ({ lean: async () => ({ matchId: "m-final", status: "completed" }) }) }),
    };
    await assert.rejects(() => startMatch("m-final", { Match: statusMock }), (e) => e?.statusCode === 409);
    await assert.rejects(() => resumeMatch("m-final", { Match: statusMock }), (e) => e?.statusCode === 409);
  });
});

describe("Phase 6C.3.1 — Atomic Prediction Settlement Transaction & Retry (Mocked)", () => {
  it("8, 9, 10 & 11. commits atomically, rolls back completely on failure, retries safely with zero duplicate points", async () => {
    const tx = createTransactionalStore({
      match: { matchId: "m-tx", status: "live", currentInnings: 1, cycle: 1, totalRuns: 8, wickets: 1, legalBalls: 4, result: null },
      predictions: [
        { _id: "p1", matchId: "m-tx", cycle: 1, innings: 1, over: 0, bucket: "6-10", isSettled: false, points: 0, actualBucket: null },
        { _id: "p2", matchId: "m-tx", cycle: 1, innings: 1, over: 1, bucket: "0-5", isSettled: false, points: 0, actualBucket: null },
      ],
    });
    let failSettlementOnce = true;

    const MatchMock = {
      findOne: () => ({ session: async () => ({ ...tx.getState().match }) }),
      findOneAndUpdate: async (filter, update) => {
        if (!filter.status.$in.includes(tx.getState().match.status)) return null;
        Object.assign(tx.getState().match, update.$set);
        return { ...tx.getState().match };
      },
    };
    const PredMock = {
      find: () => ({
        session: async () => tx.getState().predictions.filter((p) => !p.isSettled).map((p) => ({ ...p })),
      }),
      updateOne: async (filter, update) => {
        const row = tx.getState().predictions.find((p) => p._id === filter._id && p.isSettled === filter.isSettled);
        if (!row) return { modifiedCount: 0 };
        Object.assign(row, update.$set);
        return { modifiedCount: 1 };
      },
    };
    const BallMock = {
      aggregate: () => ({
        session: async () => [{ _id: 0, ballCount: 4, legalBallCount: 4, totalRuns: 8 }],
      }),
    };

    const broadcasted = [];
    const deps = {
      startSession: tx.startSession,
      ensurePredictionIndexes: async () => {},
      Match: MatchMock,
      broadcastMatchUpdate: (_id, m) => broadcasted.push(m.status),
      settleRemainingInningsPredictionsInSession: async (matchId, inn, cycle, session) => {
        if (failSettlementOnce) {
          failSettlementOnce = false;
          throw new Error("INJECTED_SETTLEMENT_FAILURE");
        }
        return settleRemainingInningsPredictionsInSession(matchId, inn, cycle, session, {
          Prediction: PredMock,
          Ball: BallMock,
        });
      },
    };

    // Attempt 1: settlement fails -> transaction rolls back completely, match stays "live", no broadcast
    await assert.rejects(() => adminCompleteMatch("m-tx", {}, deps), /INJECTED_SETTLEMENT_FAILURE/);
    assert.equal(tx.getState().match.status, "live");
    assert.equal(tx.getState().predictions[0].isSettled, false);
    assert.equal(tx.getState().predictions[0].points, 0);
    assert.equal(broadcasted.length, 0);
    assert.ok(tx.events.includes("txn:rollback"));

    // Attempt 2 (retry): succeeds atomically -> partial over 0 = 10 pts, unbowled over 1 voided (0 pts)
    const ok = await adminCompleteMatch("m-tx", {}, deps);
    assert.equal(ok.match.status, "completed");
    assert.deepEqual(ok.settledPredictions, { settledCount: 1, voidedCount: 1, oversProcessed: 2 });
    assert.equal(tx.getState().predictions[0].points, 10);
    assert.equal(tx.getState().predictions[0].actualBucket, "6-10");
    assert.equal(tx.getState().predictions[1].points, 0);
    assert.equal(tx.getState().predictions[1].actualBucket, null);
    assert.equal(tx.getState().predictions[1].isSettled, true);
    assert.deepEqual(broadcasted, ["completed"]);

    // Idempotent re-settlement awards ZERO duplicate points
    const retrySettle = await settleRemainingInningsPredictionsInSession("m-tx", 1, 1, tx.session, {
      Prediction: PredMock,
      Ball: BallMock,
    });
    assert.deepEqual(retrySettle, { settledCount: 0, voidedCount: 0, oversProcessed: 0 });
    assert.equal(tx.getState().predictions[0].points, 10);
  });
});

describe("Phase 6C.3.1 — Single-Step Lock Release & Overlap Guard", () => {
  it("12. releases step lock in finally after errors so subsequent steps work", async () => {
    let failOnce = true;
    const deps = {
      Match: {
        findOne: () => ({
          lean: async () => ({ matchId: "m-err-step", status: "live", currentInnings: 1, totalOvers: 20, totalRuns: 0, wickets: 0, legalBalls: 0 }),
        }),
      },
      recordDelivery: async () => {
        if (failOnce) {
          failOnce = false;
          throw new Error("TRANSIENT_FAILURE");
        }
        return {
          ball: { _id: "b1", matchId: "m-err-step", cycle: 1, seq: 1, innings: 1, over: 0, ballInOver: 1, batterRuns: 1, extras: 0, extraType: "none", totalRuns: 1, isWicket: false, isLegalDelivery: true },
          match: { matchId: "m-err-step", status: "live", currentInnings: 1, totalOvers: 20, totalRuns: 1, wickets: 0, legalBalls: 1 },
          runRate: 6,
          overs: "0.1",
          replayed: false,
        };
      },
      broadcastBall: () => {},
      queueBallCommentary: () => false,
      isInningsComplete: () => false,
      generateDelivery: () => ({ batterRuns: 1, extras: 0, extraType: "none", isWicket: false, wicketType: null, commentary: "1" }),
    };

    await assert.rejects(() => stepMatchDelivery("m-err-step", { deps }), /TRANSIENT_FAILURE/);
    assert.equal(getSimulatorStatus("m-err-step").isTickInFlight, false);

    const ok = await stepMatchDelivery("m-err-step", { deps });
    assert.equal(ok.ball.seq, 1);
    assert.equal(getSimulatorStatus("m-err-step").isTickInFlight, false);
  });

  it("13. simulator tick and manual step cannot overlap on the same match", async () => {
    const timers = createFakeTimers();
    let resolveTick;
    const state = { matchId: "m-overlap", status: "live", currentInnings: 1, totalOvers: 20, totalRuns: 0, wickets: 0, legalBalls: 0 };
    const deps = {
      Match: { findOne: () => ({ lean: () => new Promise((resolve) => { resolveTick = () => resolve({ ...state }); }) }) },
      Ball: { findOne: () => ({ sort: () => ({ select: () => ({ lean: async () => null }) }) }) },
      recordDelivery: async () => ({ ball: { seq: 1, isLegalDelivery: true, ballInOver: 1 }, match: { ...state }, replayed: false }),
      broadcastBall: () => {},
      queueBallCommentary: () => false,
      isInningsComplete: () => false,
      generateDelivery: () => ({ batterRuns: 0, extras: 0, extraType: "none", isWicket: false, wicketType: null, commentary: "0" }),
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    };

    startSimulator("m-overlap", { deps, skipBootstrapDelay: true });
    const first = timers.tasks.entries().next().value;
    timers.tasks.delete(first[0]);
    const tickPromise = first[1].fn();
    await new Promise((r) => setImmediate(r));

    await assert.rejects(
      () => stepMatchDelivery("m-overlap", { deps }),
      (err) => err?.statusCode === 409 && err?.code === "STEP_IN_PROGRESS"
    );

    resolveTick();
    await tickPromise;
  });
});
