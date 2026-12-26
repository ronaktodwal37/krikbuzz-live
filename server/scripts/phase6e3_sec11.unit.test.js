import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import Match from "../src/models/Match.js";
import Prediction from "../src/models/Prediction.js";
import { createPrediction } from "../src/services/predictionService.js";
import { submitPrediction } from "../src/controllers/predictionController.js";

const originalStartSession = mongoose.startSession;
const originalMatchFindOne = Match.findOne;
const originalPredictionInit = Prediction.init;
const originalPredictionCreate = Prediction.create;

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

const installMocks = ({ matchDoc, onCreate } = {}) => {
  const tracker = {
    sessionsStarted: 0,
    predictionsCreated: 0,
    createdDocs: [],
  };

  Prediction.init = async () => {};
  mongoose.startSession = async () => {
    tracker.sessionsStarted += 1;
    return {
      withTransaction: async (fn) => fn(),
      endSession: async () => {},
    };
  };
  Match.findOne = (filter) => ({
    session: async () =>
      matchDoc && matchDoc.matchId === filter.matchId ? { ...matchDoc } : null,
  });
  Prediction.create = async (docs) => {
    if (onCreate) {
      return onCreate(docs);
    }
    tracker.predictionsCreated += 1;
    const saved = {
      _id: new mongoose.Types.ObjectId(),
      ...docs[0],
      actualBucket: null,
      points: 0,
      isSettled: false,
    };
    tracker.createdDocs.push(saved);
    return [saved];
  };

  return tracker;
};

beforeEach(() => {
  Prediction.init = async () => {};
});

afterEach(() => {
  mongoose.startSession = originalStartSession;
  Match.findOne = originalMatchFindOne;
  Prediction.init = originalPredictionInit;
  Prediction.create = originalPredictionCreate;
});

describe("Phase 6E.3 SEC-11 — Prediction over boundary validation", () => {
  it("accepts valid overs 0..4 for a 5-over match", async () => {
    const tracker = installMocks({
      matchDoc: { matchId: "m-5", status: "live", currentInnings: 1, legalBalls: 0, totalOvers: 5, cycle: 1 },
    });

    for (let over = 0; over <= 4; over += 1) {
      const pred = await createPrediction({
        matchId: "m-5",
        userId: "u1",
        innings: 1,
        over,
        bucket: "6-10",
      });
      assert.equal(pred.over, over);
    }
    assert.equal(tracker.predictionsCreated, 5);
  });

  it("accepts valid overs 0..19 for a 20-over match and 0..49 for a 50-over match", async () => {
    const tracker20 = installMocks({
      matchDoc: { matchId: "m-20", status: "live", currentInnings: 1, legalBalls: 0, totalOvers: 20, cycle: 1 },
    });
    for (let over = 0; over <= 19; over += 1) {
      const pred = await createPrediction({ matchId: "m-20", userId: "u1", innings: 1, over, bucket: "0-5" });
      assert.equal(pred.over, over);
    }
    assert.equal(tracker20.predictionsCreated, 20);

    const tracker50 = installMocks({
      matchDoc: { matchId: "m-50", status: "live", currentInnings: 1, legalBalls: 0, totalOvers: 50, cycle: 1 },
    });
    for (let over = 0; over <= 49; over += 1) {
      const pred = await createPrediction({ matchId: "m-50", userId: "u1", innings: 1, over, bucket: "11+" });
      assert.equal(pred.over, over);
    }
    assert.equal(tracker50.predictionsCreated, 50);
  });

  it("falls back to 20 overs when legacy match has missing or invalid totalOvers", async () => {
    for (const totalOvers of [undefined, null, 0, -5, "bad"]) {
      const tracker = installMocks({
        matchDoc: { matchId: "m-legacy", status: "live", currentInnings: 1, legalBalls: 0, totalOvers, cycle: 1 },
      });
      const ok = await createPrediction({ matchId: "m-legacy", userId: "u1", innings: 1, over: 19, bucket: "6-10" });
      assert.equal(ok.over, 19);

      await assert.rejects(
        () => createPrediction({ matchId: "m-legacy", userId: "u1", innings: 1, over: 20, bucket: "6-10" }),
        (err) => err.statusCode === 400 && err.code === "INVALID_OVER" && /0-19/.test(err.message)
      );
      assert.equal(tracker.predictionsCreated, 1);
    }
  });

  it("rejects over === totalOvers and over > totalOvers with 400 INVALID_OVER without creating Prediction", async () => {
    const tracker = installMocks({
      matchDoc: { matchId: "m-5", status: "live", currentInnings: 1, legalBalls: 0, totalOvers: 5, cycle: 1 },
    });

    await assert.rejects(
      () => createPrediction({ matchId: "m-5", userId: "u1", innings: 1, over: 5, bucket: "6-10" }),
      (err) => err.statusCode === 400 && err.code === "INVALID_OVER" && /5 overs/.test(err.message) && /0-4/.test(err.message)
    );
    await assert.rejects(
      () => createPrediction({ matchId: "m-5", userId: "u1", innings: 1, over: 12, bucket: "6-10" }),
      (err) => err.statusCode === 400 && err.code === "INVALID_OVER"
    );
    assert.equal(tracker.predictionsCreated, 0);
  });

  it("controller rejects over 50 and 999999 with 400 before opening any DB session/transaction", async () => {
    const tracker = installMocks({ matchDoc: null });

    for (const badOver of [50, 999999]) {
      const req = {
        params: { id: "m-20" },
        user: { _id: "u1" },
        body: { innings: 1, over: badOver, bucket: "6-10" },
      };
      const res = createMockRes();
      let nextError = null;
      await submitPrediction(req, res, (err) => {
        nextError = err ?? null;
      });
      assert.equal(nextError, null);
      assert.equal(res.statusCode, 400);
      assert.equal(res.body.message, "Validation failed");
      assert.equal(res.body.errors[0].field, "over");
      assert.match(res.body.errors[0].message, /at most 49/);
    }

    assert.equal(tracker.sessionsStarted, 0);
    assert.equal(tracker.predictionsCreated, 0);
  });

  it("preserves OVER_LOCKED, MATCH_NOT_LIVE, INVALID_INNINGS, and DUPLICATE_PREDICTION behavior", async () => {
    // OVER_LOCKED (past over and started current over)
    installMocks({
      matchDoc: { matchId: "m-lock", status: "live", currentInnings: 1, legalBalls: 7, totalOvers: 20, cycle: 1 },
    });
    await assert.rejects(
      () => createPrediction({ matchId: "m-lock", userId: "u1", innings: 1, over: 0, bucket: "0-5" }),
      (err) => err.statusCode === 409 && err.code === "OVER_LOCKED"
    );
    await assert.rejects(
      () => createPrediction({ matchId: "m-lock", userId: "u1", innings: 1, over: 1, bucket: "0-5" }),
      (err) => err.statusCode === 409 && err.code === "OVER_LOCKED"
    );

    // MATCH_NOT_LIVE
    for (const status of ["upcoming", "paused", "completed"]) {
      installMocks({
        matchDoc: { matchId: "m-state", status, currentInnings: 1, legalBalls: 0, totalOvers: 20, cycle: 1 },
      });
      await assert.rejects(
        () => createPrediction({ matchId: "m-state", userId: "u1", innings: 1, over: 0, bucket: "0-5" }),
        (err) => err.statusCode === 409 && err.code === "MATCH_NOT_LIVE"
      );
    }

    // INVALID_INNINGS
    installMocks({
      matchDoc: { matchId: "m-inn", status: "live", currentInnings: 2, legalBalls: 0, totalOvers: 20, cycle: 1 },
    });
    await assert.rejects(
      () => createPrediction({ matchId: "m-inn", userId: "u1", innings: 1, over: 0, bucket: "0-5" }),
      (err) => err.statusCode === 400 && err.code === "INVALID_INNINGS"
    );

    // DUPLICATE_PREDICTION (11000)
    installMocks({
      matchDoc: { matchId: "m-dup", status: "live", currentInnings: 1, legalBalls: 0, totalOvers: 20, cycle: 1 },
      onCreate: async () => {
        const err = new Error("Duplicate key");
        err.code = 11000;
        throw err;
      },
    });
    await assert.rejects(
      () => createPrediction({ matchId: "m-dup", userId: "u1", innings: 1, over: 0, bucket: "0-5" }),
      (err) => err.statusCode === 409 && err.code === "DUPLICATE_PREDICTION"
    );
  });
});
