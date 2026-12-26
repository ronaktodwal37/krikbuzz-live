import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { serializeBall } from "../src/services/websocketService.js";
import {
  getReconnectDelay,
  normalizeClientCycle,
  shouldAcceptBallForCycle,
} from "../../client/src/hooks/useMatchSocket.js";
import { mergeBall } from "../../client/src/utils/ballState.js";

describe("Phase 6D.5 Stage 1 — serializeBall cycle awareness", () => {
  it("includes cycle and preserves all existing fields", () => {
    const now = "2026-12-26T00:00:00.000Z";
    const serialized = serializeBall({
      _id: "ball-13",
      matchId: "demo-test",
      seq: 13,
      cycle: 2,
      innings: 1,
      over: 0,
      ballInOver: 1,
      batterRuns: 4,
      extras: 0,
      extraType: "none",
      totalRuns: 4,
      isWicket: false,
      wicketType: null,
      isLegalDelivery: true,
      commentary: "Cracking cover drive!",
      createdAt: now,
      updatedAt: now,
    });

    assert.deepEqual(serialized, {
      _id: "ball-13",
      matchId: "demo-test",
      seq: 13,
      cycle: 2,
      innings: 1,
      over: 0,
      ballInOver: 1,
      batterRuns: 4,
      extras: 0,
      extraType: "none",
      totalRuns: 4,
      isWicket: false,
      wicketType: null,
      isLegalDelivery: true,
      commentary: "Cracking cover drive!",
      createdAt: now,
      updatedAt: now,
    });
  });

  it("serializes legacy documents missing cycle (or null cycle) as cycle 1", () => {
    const legacy = serializeBall({
      _id: "legacy-1",
      matchId: "demo",
      seq: 1,
      innings: 1,
      over: 0,
      ballInOver: 1,
      batterRuns: 1,
      extras: 0,
      extraType: "none",
      totalRuns: 1,
      isWicket: false,
      isLegalDelivery: true,
      commentary: "",
    });
    assert.equal(legacy.cycle, 1);
    assert.equal(legacy.seq, 1);
    assert.equal(legacy.wicketType, null);

    const nullCycle = serializeBall({
      _id: "legacy-2",
      matchId: "demo",
      seq: 2,
      cycle: null,
      innings: 1,
      over: 0,
      ballInOver: 2,
      batterRuns: 0,
      extras: 0,
      extraType: "none",
      totalRuns: 0,
      isWicket: false,
      isLegalDelivery: true,
    });
    assert.equal(nullCycle.cycle, 1);
    assert.equal(nullCycle.seq, 2);
  });

  it("preserves Mongoose toObject() support and { type: 'ball', seq, data } envelope shape", () => {
    const serialized = serializeBall({
      toObject: () => ({
        _id: "b-doc",
        matchId: "m1",
        seq: 42,
        cycle: 3,
        innings: 2,
        over: 1,
        ballInOver: 3,
        batterRuns: 6,
        extras: 0,
        extraType: "none",
        totalRuns: 6,
        isWicket: false,
        wicketType: null,
        isLegalDelivery: true,
        commentary: "Six!",
      }),
    });

    const envelope = {
      type: "ball",
      seq: serialized.seq,
      data: serialized,
    };

    assert.equal(envelope.type, "ball");
    assert.equal(envelope.seq, 42);
    assert.equal(envelope.data.seq, 42);
    assert.equal(envelope.data.cycle, 3);
  });
});

describe("Phase 6D.5 Stage 1 — useMatchSocket cycle filtering & reconnect helpers", () => {
  it("normalizes valid integer cycles >= 1 and returns null otherwise", () => {
    assert.equal(normalizeClientCycle(1), 1);
    assert.equal(normalizeClientCycle(3), 3);
    assert.equal(normalizeClientCycle(0), null);
    assert.equal(normalizeClientCycle(-2), null);
    assert.equal(normalizeClientCycle(1.5), null);
    assert.equal(normalizeClientCycle(null), null);
    assert.equal(normalizeClientCycle(undefined), null);
    assert.equal(normalizeClientCycle("2"), null);
  });

  it("rejects cycle-1 balls when active cycle is 2, even if seq is higher", () => {
    assert.equal(
      shouldAcceptBallForCycle({ seq: 999, cycle: 1, totalRuns: 6 }, 2),
      false
    );
    assert.equal(
      shouldAcceptBallForCycle({ seq: 15, cycle: 2, totalRuns: 4 }, 2),
      true
    );
    assert.equal(
      shouldAcceptBallForCycle({ seq: 20, cycle: 3, totalRuns: 1 }, 2),
      true
    );
  });

  it("preserves legacy events missing cycle on cycle 1 while rejecting them on cycle 2+", () => {
    assert.equal(shouldAcceptBallForCycle({ seq: 1, totalRuns: 0 }, 1), true);
    assert.equal(
      shouldAcceptBallForCycle({ seq: 2, cycle: null, totalRuns: 4 }, 1),
      true
    );
    assert.equal(shouldAcceptBallForCycle({ seq: 50, totalRuns: 4 }, 2), false);
    assert.equal(
      shouldAcceptBallForCycle({ seq: 51, cycle: null, totalRuns: 4 }, 2),
      false
    );
  });

  it("remains backward compatible for legacy callers omitting cycle", () => {
    assert.equal(shouldAcceptBallForCycle({ seq: 1, cycle: 1 }, null), true);
    assert.equal(shouldAcceptBallForCycle({ seq: 2, cycle: 1 }, undefined), true);
    assert.equal(shouldAcceptBallForCycle({ seq: 3 }, null), true);
    assert.equal(shouldAcceptBallForCycle({ seq: 15, cycle: 2 }, undefined), true);
    assert.equal(shouldAcceptBallForCycle(null, null), false);
  });

  it("rejects invalid non-integer cycle values when active cycle is tracked", () => {
    assert.equal(shouldAcceptBallForCycle({ seq: 1, cycle: 0 }, 1), false);
    assert.equal(shouldAcceptBallForCycle({ seq: 1, cycle: "1" }, 1), false);
    assert.equal(shouldAcceptBallForCycle({ seq: 1, cycle: -1 }, 2), false);
  });

  it("deduplicates repeated seq events via mergeBall without double-counting", () => {
    let balls = [];
    const first = { seq: 13, cycle: 2, innings: 1, totalRuns: 4, isWicket: false, isLegalDelivery: true, commentary: "" };
    const dup = { seq: 13, cycle: 2, innings: 1, totalRuns: 4, isWicket: false, isLegalDelivery: true, commentary: "Four!" };

    if (shouldAcceptBallForCycle(first, 2)) {
      balls = mergeBall(balls, first);
    }
    if (shouldAcceptBallForCycle(dup, 2)) {
      balls = mergeBall(balls, dup);
    }

    assert.equal(balls.length, 1);
    assert.equal(balls[0].seq, 13);
    assert.equal(balls[0].cycle, 2);
    assert.equal(balls[0].commentary, "Four!");
  });

  it("preserves exponential reconnect backoff capped at 15000ms", () => {
    assert.equal(getReconnectDelay(0), 1000);
    assert.equal(getReconnectDelay(1), 2000);
    assert.equal(getReconnectDelay(2), 4000);
    assert.equal(getReconnectDelay(3), 8000);
    assert.equal(getReconnectDelay(4), 15000);
    assert.equal(getReconnectDelay(10), 15000);
  });

  it("models cycle 1 -> 2 cursor reset, stale-seq rejection, and pre-render cycle-2 acceptance", () => {
    const state = {
      cycleRef: 1,
      lastAppliedCycleRef: 1,
      lastSeqRef: 12,
      delivered: [],
    };

    const handleBall = (payload) => {
      if (!shouldAcceptBallForCycle(payload.data, state.cycleRef)) {
        return;
      }
      const seq = payload.seq ?? payload.data.seq;
      if (typeof seq === "number" && seq > state.lastSeqRef) {
        state.lastSeqRef = seq;
      }
      state.delivered.push(payload.data);
    };

    const handleMatchUpdate = (data) => {
      const updatedCycle = normalizeClientCycle(data.cycle);
      if (updatedCycle !== null && state.cycleRef !== null && updatedCycle > state.cycleRef) {
        state.cycleRef = updatedCycle;
        state.lastSeqRef = 0;
      }
    };

    const applyCycleEffect = (normalizedCycle, initialSince) => {
      const prevCycleProp = state.lastAppliedCycleRef;
      if (prevCycleProp !== null && normalizedCycle > prevCycleProp) {
        state.lastAppliedCycleRef = normalizedCycle;
        if (state.cycleRef === null || normalizedCycle > state.cycleRef) {
          state.cycleRef = normalizedCycle;
          state.lastSeqRef = 0;
        }
        return;
      }
      if (typeof initialSince === "number" && initialSince > state.lastSeqRef) {
        state.lastSeqRef = initialSince;
      }
    };

    // WS match_update advances cycle 1 -> 2 before React commits
    handleMatchUpdate({ cycle: 2 });
    assert.equal(state.cycleRef, 2);
    assert.equal(state.lastSeqRef, 0);

    // Late cycle-1 ball with HIGHER seq arrives before React re-render -> MUST be dropped
    handleBall({ type: "ball", seq: 99, data: { seq: 99, cycle: 1 } });
    assert.equal(state.lastSeqRef, 0);
    assert.equal(state.delivered.length, 0);

    // Cycle-2 ball arrives before React re-render -> MUST be accepted and advance cursor
    handleBall({ type: "ball", seq: 13, data: { seq: 13, cycle: 2 } });
    assert.equal(state.lastSeqRef, 13);
    assert.equal(state.delivered.length, 1);

    // React commits cycle=2 with stale initialSince=12 -> must NOT wipe cursor back to 0 or regress
    applyCycleEffect(2, 12);
    assert.equal(state.lastAppliedCycleRef, 2);
    assert.equal(state.lastSeqRef, 13);

    // REST-triggered cycle 2 -> 3 (no WS match_update) resets cursor and ignores stale initialSince=13
    applyCycleEffect(3, 13);
    assert.equal(state.cycleRef, 3);
    assert.equal(state.lastAppliedCycleRef, 3);
    assert.equal(state.lastSeqRef, 0);
  });
});
