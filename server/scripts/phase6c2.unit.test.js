import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import {
  startSimulator,
  startMatchSimulator,
  stopSimulator,
  stopAllSimulators,
  waitForSimulatorIdle,
  getSimulatorStatus,
  getAllSimulatorStatuses,
  getActiveSimulatorCount,
} from "../src/services/matchSimulator.js";
import { isInningsComplete } from "../src/services/matchLifecycleService.js";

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
    async runNext() {
      const entry = tasks.entries().next().value;
      if (!entry) return null;
      const [id, task] = entry;
      tasks.delete(id);
      await task.fn();
      await new Promise((r) => setImmediate(r));
      return task.delay;
    },
  };
};

const createMatchDeps = (matchState, timers, extras = {}) => {
  let seq = 0;
  const broadcasts = [];
  const commentaryCalls = [];

  const deps = {
    Match: {
      findOne: ({ matchId }) => ({
        lean: async () => (matchState && matchState.matchId === matchId ? { ...matchState } : null),
      }),
    },
    Ball: {
      findOne: () => ({
        sort: () => ({
          select: () => ({
            lean: async () => null,
          }),
        }),
      }),
    },
    recordDelivery: async (matchId, delivery) => {
      seq += 1;
      matchState.totalRuns += delivery.batterRuns + delivery.extras;
      if (delivery.isWicket) matchState.wickets += 1;
      if (delivery.extraType !== "wide" && delivery.extraType !== "no-ball") {
        matchState.legalBalls += 1;
      }
      const ball = {
        _id: `${matchId}-b-${seq}`,
        matchId,
        cycle: matchState.cycle || 1,
        seq,
        innings: matchState.currentInnings,
        over: Math.floor(Math.max(0, matchState.legalBalls - 1) / 6),
        ballInOver: ((Math.max(0, matchState.legalBalls - 1)) % 6) + 1,
        ...delivery,
        totalRuns: delivery.batterRuns + delivery.extras,
        isLegalDelivery: delivery.extraType !== "wide" && delivery.extraType !== "no-ball",
      };
      return {
        ball,
        match: { ...matchState },
        overs: `${Math.floor(matchState.legalBalls / 6)}.${matchState.legalBalls % 6}`,
        replayed: false,
      };
    },
    broadcastBall: (matchId, ball) => broadcasts.push({ matchId, seq: ball.seq }),
    broadcastMatchUpdate: (matchId, m) => broadcasts.push({ matchId, status: m.status, type: "match_update" }),
    settleOver: async () => ({ settledCount: 0 }),
    settleRemainingInningsPredictions: async () => ({ settledCount: 0, voidedCount: 0 }),
    queueBallCommentary: (matchId, ball) => {
      commentaryCalls.push({ matchId, seq: ball.seq });
      return true;
    },
    recoverPendingCommentary: async () => 0,
    isInningsComplete,
    transitionToNextInnings: async () => {
      matchState.currentInnings = 2;
      matchState.firstInningsScore = matchState.totalRuns;
      matchState.target = matchState.totalRuns + 1;
      matchState.totalRuns = 0;
      matchState.wickets = 0;
      matchState.legalBalls = 0;
      return { transitioned: true, match: { ...matchState } };
    },
    completeMatch: async () => {
      matchState.status = "completed";
      return { completed: true, match: { ...matchState } };
    },
    startNextCycle: async () => ({ cycled: false }),
    generateDelivery: () => ({
      batterRuns: 1,
      extras: 0,
      extraType: "none",
      isWicket: false,
      wicketType: null,
      commentary: "Single.",
    }),
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    nowFn: () => 10_000,
    ...extras,
  };

  return { deps, broadcasts, commentaryCalls, getSeq: () => seq };
};

describe("Phase 6C.2 — Multi-Match Simulator Registry", () => {
  it("runs two matches independently and pausing/stopping A does not stop B", async () => {
    const timersA = createFakeTimers();
    const timersB = createFakeTimers();
    const stateA = { matchId: "m-a", status: "live", currentInnings: 1, totalOvers: 20, totalRuns: 0, wickets: 0, legalBalls: 0, cycle: 1 };
    const stateB = { matchId: "m-b", status: "live", currentInnings: 1, totalOvers: 20, totalRuns: 0, wickets: 0, legalBalls: 0, cycle: 1 };
    const envA = createMatchDeps(stateA, timersA);
    const envB = createMatchDeps(stateB, timersB);

    assert.equal(startSimulator("m-a", { intervalMs: 3000, deps: envA.deps, skipBootstrapDelay: true }), true);
    assert.equal(startSimulator("m-b", { intervalMs: 3000, deps: envB.deps, skipBootstrapDelay: true }), true);
    assert.equal(getActiveSimulatorCount(), 2);
    assert.equal(getAllSimulatorStatuses().length, 2);

    // Duplicate start on same match ignored without affecting B
    assert.equal(startSimulator("m-a", { intervalMs: 3000, deps: envA.deps, skipBootstrapDelay: true }), false);
    assert.equal(timersA.tasks.size, 1);
    assert.equal(timersB.tasks.size, 1);

    await timersA.runNext();
    await timersB.runNext();
    assert.deepEqual(envA.broadcasts, [{ matchId: "m-a", seq: 1 }]);
    assert.deepEqual(envB.broadcasts, [{ matchId: "m-b", seq: 1 }]);
    assert.equal(envA.commentaryCalls.length, 1); // non-blocking commentary queued
    assert.equal(envB.commentaryCalls.length, 1);

    // Stop match A only; match B must continue cleanly
    assert.equal(stopSimulator("m-a"), true);
    assert.equal(getSimulatorStatus("m-a").isRunning, false);
    assert.equal(getSimulatorStatus("m-b").isRunning, true);
    assert.equal(timersA.tasks.size, 0);
    assert.equal(timersB.tasks.size, 1);

    await timersB.runNext();
    assert.deepEqual(envB.broadcasts, [
      { matchId: "m-b", seq: 1 },
      { matchId: "m-b", seq: 2 },
    ]);
    assert.equal(envA.getSeq(), 1);
    assert.equal(envB.getSeq(), 2);
  });

  it("prevents stale callback from persisting a delivery after pause/stop during async check", async () => {
    const timers = createFakeTimers();
    const state = { matchId: "m-stale", status: "live", currentInnings: 1, totalOvers: 20, totalRuns: 0, wickets: 0, legalBalls: 0, cycle: 1 };
    let resolveFind;
    let persisted = 0;
    const env = createMatchDeps(state, timers, {
      Match: {
        findOne: () => ({
          lean: () => new Promise((resolve) => { resolveFind = () => resolve({ ...state }); }),
        }),
      },
      recordDelivery: async () => {
        persisted += 1;
        throw new Error("Should NEVER persist after stop!");
      },
    });

    startSimulator("m-stale", { intervalMs: 3000, deps: env.deps, skipBootstrapDelay: true });
    // Trigger timer callback -> awaits slow Match.findOne()
    const entry = timers.tasks.entries().next().value;
    timers.tasks.delete(entry[0]);
    const tickDone = entry[1].fn();
    await new Promise((r) => setImmediate(r));
    assert.equal(getSimulatorStatus("m-stale").isTickInFlight, true);

    // Pause/stop while tick is in flight -> invalidates generation, keeps entry until idle
    stopSimulator("m-stale");
    assert.equal(getSimulatorStatus("m-stale").isRunning, false);
    assert.equal(getSimulatorStatus("m-stale").isTickInFlight, true);

    // Resolve slow read -> stale callback must NOT call recordDelivery or reschedule
    resolveFind();
    await tickDone;
    await waitForSimulatorIdle("m-stale");

    assert.equal(persisted, 0);
    assert.equal(timers.tasks.size, 0);
    assert.equal(getActiveSimulatorCount(), 0);
  });

  it("rechecks status before delivery and stops immediately if match became paused", async () => {
    const timers = createFakeTimers();
    const state = { matchId: "m-paused-mid", status: "paused", currentInnings: 1, totalOvers: 20, totalRuns: 10, wickets: 1, legalBalls: 6, cycle: 1 };
    const env = createMatchDeps(state, timers);

    startSimulator("m-paused-mid", { intervalMs: 3000, deps: env.deps, skipBootstrapDelay: true });
    await timers.runNext();

    assert.equal(env.getSeq(), 0);
    assert.equal(getSimulatorStatus("m-paused-mid").isRunning, false);
    assert.equal(timers.tasks.size, 0);
  });

  it("rejects upcoming, paused, completed, and missing matches via startMatchSimulator", async () => {
    const timers = createFakeTimers();

    for (const status of ["upcoming", "paused", "completed"]) {
      const state = { matchId: `m-${status}`, status, currentInnings: 1, totalOvers: 20, totalRuns: 0, wickets: 0, legalBalls: 0 };
      const env = createMatchDeps(state, timers);
      await assert.rejects(
        () => startMatchSimulator(state.matchId, { deps: env.deps }),
        (err) => err?.statusCode === 409 && err?.code === "MATCH_NOT_LIVE"
      );
    }

    const missingEnv = createMatchDeps(null, timers);
    await assert.rejects(
      () => startMatchSimulator("m-missing", { deps: missingEnv.deps }),
      (err) => err?.statusCode === 404 && err?.code === "MATCH_NOT_FOUND"
    );

    // Duplicate startMatchSimulator throws 409 SIMULATOR_ALREADY_RUNNING
    const liveState = { matchId: "m-dup", status: "live", currentInnings: 1, totalOvers: 20, totalRuns: 0, wickets: 0, legalBalls: 0 };
    const liveEnv = createMatchDeps(liveState, timers);
    await startMatchSimulator("m-dup", { deps: liveEnv.deps, skipBootstrapDelay: true });
    await assert.rejects(
      () => startMatchSimulator("m-dup", { deps: liveEnv.deps, skipBootstrapDelay: true }),
      (err) => err?.statusCode === 409 && err?.code === "SIMULATOR_ALREADY_RUNNING"
    );
  });

  it("respects custom totalOvers (5 overs = 30 legal balls) and stops only completed match", async () => {
    const timersA = createFakeTimers();
    const timersB = createFakeTimers();
    const stateA = { matchId: "m-5ov", status: "live", currentInnings: 2, totalOvers: 5, totalRuns: 20, wickets: 3, legalBalls: 29, target: 90, cycle: 1 };
    const stateB = { matchId: "m-other", status: "live", currentInnings: 1, totalOvers: 20, totalRuns: 0, wickets: 0, legalBalls: 0, cycle: 1 };
    const envA = createMatchDeps(stateA, timersA);
    const envB = createMatchDeps(stateB, timersB);

    startSimulator("m-5ov", { intervalMs: 3000, autoCycle: false, deps: envA.deps, skipBootstrapDelay: true });
    startSimulator("m-other", { intervalMs: 3000, autoCycle: false, deps: envB.deps, skipBootstrapDelay: true });

    // 30th legal ball in a 5-over innings 2 completes m-5ov and schedules ZERO further timers
    await timersA.runNext();
    assert.equal(stateA.legalBalls, 30);
    assert.equal(stateA.status, "completed");
    assert.equal(getSimulatorStatus("m-5ov").isRunning, false);
    assert.equal(timersA.tasks.size, 0);

    // m-other stays completely unaffected and running
    assert.equal(getSimulatorStatus("m-other").isRunning, true);
    assert.equal(timersB.tasks.size, 1);
  });

  it("enforces MAX_ACTIVE_SIMULATORS cap (5 default)", async () => {
    const timers = createFakeTimers();
    for (let i = 1; i <= 5; i++) {
      const state = { matchId: `cap-${i}`, status: "live", currentInnings: 1, totalOvers: 20, totalRuns: 0, wickets: 0, legalBalls: 0 };
      const env = createMatchDeps(state, timers);
      assert.equal(startSimulator(state.matchId, { deps: env.deps, skipBootstrapDelay: true }), true);
    }
    const extraState = { matchId: "cap-6", status: "live", currentInnings: 1, totalOvers: 20, totalRuns: 0, wickets: 0, legalBalls: 0 };
    const extraEnv = createMatchDeps(extraState, timers);
    assert.equal(startSimulator("cap-6", { deps: extraEnv.deps, skipBootstrapDelay: true }), false);
    await assert.rejects(
      () => startMatchSimulator("cap-6", { deps: extraEnv.deps, skipBootstrapDelay: true }),
      (err) => err?.statusCode === 429 && err?.code === "MAX_SIMULATORS_REACHED"
    );
  });

  it("preserves demo-only startup policy in server.js", () => {
    const src = fs.readFileSync(new URL("../src/server.js", import.meta.url), "utf8");
    assert.match(src, /SIMULATOR_ENABLED/);
    assert.match(src, /DEMO_AUTO_CYCLE/);
    assert.match(src, /startSimulator\(DEMO_MATCH_ID/);
    assert.doesNotMatch(src, /Match\.find\(/);
  });
});
