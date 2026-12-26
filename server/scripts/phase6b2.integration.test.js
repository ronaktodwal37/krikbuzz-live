import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import WebSocket from "ws";

import {
  connectVerifiedTestDB,
  disconnectVerifiedTestDB,
  assertSafeTestMatchId,
} from "./testDbGuard.js";
import Match from "../src/models/Match.js";
import Ball from "../src/models/Ball.js";
import MatchCycleArchive from "../src/models/MatchCycleArchive.js";
import Prediction from "../src/models/Prediction.js";
import User from "../src/models/User.js";
import { recordDelivery, ensureBallIndexes } from "../src/services/deliveryService.js";
import {
  transitionToNextInnings,
  completeMatch,
  startNextCycle,
} from "../src/services/matchLifecycleService.js";
import {
  createPrediction,
  settleOver,
  settleRemainingInningsPredictions,
  getLeaderboard,
  ensurePredictionIndexes,
} from "../src/services/predictionService.js";
import {
  queueBallCommentary,
  recoverPendingCommentary,
  resetCommentaryState,
} from "../src/services/commentaryService.js";
import {
  initWebSocket,
  closeWebSocket,
  broadcastMatchUpdate,
} from "../src/services/websocketService.js";
import { normalizeCycle, buildCycleFilter } from "../src/utils/cycle.js";

const RUN_ID = crypto.randomUUID().slice(0, 8);
const makeMatchId = (suffix) => {
  const id = `phase6b2-test-${RUN_ID}-${suffix}`;
  assertSafeTestMatchId(id);
  return id;
};

// Track strictly test-owned document IDs so cleanup NEVER uses deleteMany/drop
const ownedMatchIds = new Set();
const trackedIds = {
  matches: new Set(),
  balls: new Set(),
  archives: new Set(),
  predictions: new Set(),
  users: new Set(),
};

const trackMatch = (doc) => {
  if (doc?._id) trackedIds.matches.add(doc._id.toString());
  if (doc?.matchId) ownedMatchIds.add(doc.matchId);
  return doc;
};
const trackBall = (doc) => {
  if (doc?._id) trackedIds.balls.add(doc._id.toString());
  return doc;
};
const trackArchive = (doc) => {
  if (doc?._id) trackedIds.archives.add(doc._id.toString());
  return doc;
};
const trackPrediction = (doc) => {
  if (doc?._id) trackedIds.predictions.add(doc._id.toString());
  return doc;
};
const trackUser = (doc) => {
  if (doc?._id) trackedIds.users.add(doc._id.toString());
  return doc;
};

const recordAndTrack = async (matchId, delivery, idempotencyKey) => {
  assertSafeTestMatchId(matchId);
  const res = await recordDelivery(matchId, delivery, { idempotencyKey });
  trackBall(res.ball);
  return res;
};

const createTestMatch = async (suffix, overrides = {}) => {
  const matchId = makeMatchId(suffix);
  const doc = await Match.create({
    matchId,
    teamA: "India",
    teamB: "Australia",
    status: "live",
    currentInnings: 1,
    battingTeam: "India",
    bowlingTeam: "Australia",
    totalRuns: 0,
    wickets: 0,
    legalBalls: 0,
    cycle: 1,
    ...overrides,
  });
  return trackMatch(doc);
};

const createTestUser = async (label) => {
  const hash = await bcrypt.hash("TestPass123!", 4);
  const user = await User.create({
    name: `Phase6B2 ${label}`,
    email: `phase6b2-${RUN_ID}-${label.toLowerCase().replace(/[^a-z0-9]/g, "")}@test.invalid`,
    password: hash,
    role: "fan",
  });
  return trackUser(user);
};

const deleteTrackedByOne = async (Model, idSet) => {
  let deleted = 0;
  for (const id of idSet) {
    const res = await Model.deleteOne({ _id: id });
    deleted += res.deletedCount || 0;
  }
  return deleted;
};

// Shared IDs across sequential suites
let dbInfo = null;
const cycleMatchId = makeMatchId("cycle");
let cycle1LastSeq = 0;
let cycle2FirstSeq = 0;
let wsMatchId = null;

before(async () => {
  dbInfo = await connectVerifiedTestDB();
  await Promise.all([
    Match.init(),
    ensureBallIndexes(),
    MatchCycleArchive.init(),
    ensurePredictionIndexes(),
    User.init(),
  ]);
  console.log(
    `[Phase6B2] Connected to isolated DB "${dbInfo.dbName}" (replicaSet: "${dbInfo.setName}", writablePrimary: ${dbInfo.isWritablePrimary}) runId=${RUN_ID}`
  );
});

after(async () => {
  resetCommentaryState();
  await closeWebSocket();

  try {
    if (mongoose.connection.readyState === 1 && mongoose.connection.name === "krikbuzz_test") {
      // Discover any archive/ball/prediction IDs created inside transactions for our owned test matchIds
      for (const matchId of ownedMatchIds) {
        assertSafeTestMatchId(matchId);
        for (const doc of await MatchCycleArchive.find({ matchId }).select("_id").lean()) {
          trackArchive(doc);
        }
        for (const doc of await Ball.find({ matchId }).select("_id").lean()) {
          trackBall(doc);
        }
        for (const doc of await Prediction.find({ matchId }).select("_id").lean()) {
          trackPrediction(doc);
        }
        for (const doc of await Match.find({ matchId }).select("_id").lean()) {
          trackMatch(doc);
        }
      }

      const dPred = await deleteTrackedByOne(Prediction, trackedIds.predictions);
      const dBall = await deleteTrackedByOne(Ball, trackedIds.balls);
      const dArch = await deleteTrackedByOne(MatchCycleArchive, trackedIds.archives);
      const dMatch = await deleteTrackedByOne(Match, trackedIds.matches);
      const dUser = await deleteTrackedByOne(User, trackedIds.users);
      console.log(
        `[Phase6B2] Cleanup complete (deleteOne only): matches=${dMatch}, balls=${dBall}, archives=${dArch}, predictions=${dPred}, users=${dUser}`
      );
    }
  } finally {
    await disconnectVerifiedTestDB();
  }
});

describe("A. Database Connection and Transactions", () => {
  it("connects exclusively to Atlas krikbuzz_test replica set", async () => {
    assert.equal(dbInfo.dbName, "krikbuzz_test");
    assert.ok(dbInfo.setName && dbInfo.setName.length > 0);
    assert.equal(dbInfo.isWritablePrimary, true);
    assert.equal(mongoose.connection.name, "krikbuzz_test");
  });

  it("commits a real MongoDB transaction and persists test Match", async () => {
    const matchId = makeMatchId("txn-commit");
    ownedMatchIds.add(matchId);
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        const [created] = await Match.create(
          [{ matchId, teamA: "India", teamB: "Australia", status: "live" }],
          { session }
        );
        trackMatch(created);
      });
    } finally {
      await session.endSession();
    }
    const found = await Match.findOne({ matchId }).lean();
    assert.ok(found);
    assert.equal(found.teamA, "India");
  });

  it("rolls back a real MongoDB transaction leaving zero partial data", async () => {
    const matchId = makeMatchId("txn-rollback");
    ownedMatchIds.add(matchId);
    const session = await mongoose.startSession();
    try {
      await assert.rejects(
        () =>
          session.withTransaction(async () => {
            await Match.create(
              [{ matchId, teamA: "India", teamB: "Australia", status: "live" }],
              { session }
            );
            throw new Error("INTENTIONAL_ROLLBACK");
          }),
        /INTENTIONAL_ROLLBACK/
      );
    } finally {
      await session.endSession();
    }
    const found = await Match.findOne({ matchId }).lean();
    assert.equal(found, null);
  });
});

describe("B. Delivery Persistence", () => {
  it("persists dot, single, four, six, wide, no-ball, and wicket with exact scoreboard math", async () => {
    const match = await createTestMatch("delivery");
    const deliveries = [
      { batterRuns: 0, extras: 0, extraType: "none", isWicket: false, wicketType: null, commentary: "Dot ball" },
      { batterRuns: 1, extras: 0, extraType: "none", isWicket: false, wicketType: null, commentary: "Single" },
      { batterRuns: 4, extras: 0, extraType: "none", isWicket: false, wicketType: null, commentary: "Four" },
      { batterRuns: 6, extras: 0, extraType: "none", isWicket: false, wicketType: null, commentary: "Six" },
      { batterRuns: 0, extras: 1, extraType: "wide", isWicket: false, wicketType: null, commentary: "Wide" },
      { batterRuns: 2, extras: 1, extraType: "no-ball", isWicket: false, wicketType: null, commentary: "No ball + 2" },
      { batterRuns: 0, extras: 0, extraType: "none", isWicket: true, wicketType: "bowled", commentary: "Wicket" },
    ];

    let last = null;
    for (let i = 0; i < deliveries.length; i++) {
      last = await recordAndTrack(match.matchId, deliveries[i], `k-${RUN_ID}-${i}`);
      assert.equal(last.ball.seq, i + 1);
      assert.equal(last.replayed, false);
    }

    assert.equal(last.match.totalRuns, 15); // 0+1+4+6+1+3+0
    assert.equal(last.match.wickets, 1);
    assert.equal(last.match.legalBalls, 5); // wide & no-ball excluded
    assert.equal(last.overs, "0.5");
    assert.equal(last.runRate, 18); // 15 / (5/6)

    // Idempotent retry does not create duplicates
    const retry = await recordAndTrack(match.matchId, deliveries[2], `k-${RUN_ID}-2`);
    assert.equal(retry.replayed, true);
    assert.equal(retry.ball.seq, 3);
    assert.equal(await Ball.countDocuments({ matchId: match.matchId }), 7);

    // Unique { matchId, seq } rejects duplicate seq with 11000
    await assert.rejects(
      () =>
        Ball.create({
          matchId: match.matchId,
          cycle: 1,
          seq: 1,
          innings: 1,
          over: 0,
          ballInOver: 1,
          batterRuns: 0,
          extras: 0,
          extraType: "none",
          totalRuns: 0,
          isWicket: false,
          isLegalDelivery: true,
        }),
      (err) => err?.code === 11000
    );

    // Invalid delivery aborts without leaving partial Ball or corrupting Match
    await assert.rejects(() =>
      recordDelivery(
        match.matchId,
        { batterRuns: 2, extras: 1, extraType: "wide", isWicket: false, wicketType: null, commentary: "Invalid wide" },
        { idempotencyKey: `k-${RUN_ID}-bad` }
      )
    );
    const afterBad = await Match.findOne({ matchId: match.matchId }).lean();
    assert.equal(afterBad.totalRuns, 15);
    assert.equal(afterBad.wickets, 1);
    assert.equal(afterBad.legalBalls, 5);
    assert.equal(await Ball.countDocuments({ matchId: match.matchId }), 7);
  });
});

describe("C. Match Cycles and Archives", () => {
  it("transitions Inn1 -> Inn2 -> Completed -> Cycle 2 atomically preserving history and monotonic seq", async () => {
    ownedMatchIds.add(cycleMatchId);
    const match = await Match.create({
      matchId: cycleMatchId,
      teamA: "India",
      teamB: "Australia",
      status: "live",
      currentInnings: 1,
      battingTeam: "India",
      bowlingTeam: "Australia",
      totalRuns: 0,
      wickets: 0,
      legalBalls: 0,
      cycle: 1,
    });
    trackMatch(match);

    const fan = await createTestUser("CycleFan");
    const c1Pred = trackPrediction(
      await createPrediction({
        matchId: cycleMatchId,
        userId: fan._id,
        innings: 1,
        over: 0,
        bucket: "6-10",
      })
    );
    assert.equal(c1Pred.cycle, 1);

    // Bowl 10 wickets in innings 1 (4 runs on ball 1, 9 wickets on balls 2..10; 10th ball is ball 1 of over 1)
    await recordAndTrack(cycleMatchId, { batterRuns: 4, extras: 0, extraType: "none", isWicket: false, wicketType: null, commentary: "Four" }, `c1-i1-0`);
    for (let i = 1; i <= 10; i++) {
      await recordAndTrack(cycleMatchId, { batterRuns: 0, extras: 0, extraType: "none", isWicket: true, wicketType: "bowled", commentary: `W${i}` }, `c1-i1-${i}`);
    }

    // Settle cycle 1 over 0 (6 legal balls: 4 runs -> "0-5")
    const s0 = await settleOver(cycleMatchId, 1, 0, 1);
    assert.equal(s0.settled, true);
    assert.equal(s0.actualBucket, "0-5");
    assert.equal(s0.settledCount, 1);

    // StartNextCycle fails on live match and leaves NO archive
    await assert.rejects(
      () => startNextCycle(cycleMatchId, { expectedCycle: 1 }),
      (err) => err?.code === "MATCH_NOT_COMPLETED"
    );
    assert.equal(await MatchCycleArchive.countDocuments({ matchId: cycleMatchId }), 0);

    // Transition to innings 2 (firstInningsScore = 4, target = 5)
    const inn2 = await transitionToNextInnings(cycleMatchId);
    assert.equal(inn2.transitioned, true);
    assert.equal(inn2.match.currentInnings, 2);
    assert.equal(inn2.match.firstInningsScore, 4);
    assert.equal(inn2.match.target, 5);

    // Chase target in 1 ball (six!)
    const chase = await recordAndTrack(cycleMatchId, { batterRuns: 6, extras: 0, extraType: "none", isWicket: false, wicketType: null, commentary: "Winning six!" }, `c1-i2-1`);
    cycle1LastSeq = chase.ball.seq;
    assert.equal(cycle1LastSeq, 12);

    const completed = await completeMatch(cycleMatchId);
    assert.equal(completed.completed, true);
    assert.equal(completed.match.status, "completed");

    // Start cycle 2
    const cycled = await startNextCycle(cycleMatchId, { expectedCycle: 1 });
    assert.equal(cycled.cycled, true);
    assert.equal(cycled.archivedCycle, 1);
    assert.equal(cycled.match.cycle, 2);
    assert.equal(cycled.match.status, "live");
    assert.equal(cycled.match.currentInnings, 1);
    assert.equal(cycled.match.totalRuns, 0);
    assert.equal(cycled.match.wickets, 0);
    assert.equal(cycled.match.legalBalls, 0);
    assert.equal(cycled.match.firstInningsScore, null);
    assert.equal(cycled.match.target, null);

    // Verify archive
    const archive = await MatchCycleArchive.findOne({ matchId: cycleMatchId, cycle: 1 }).lean();
    trackArchive(archive);
    assert.ok(archive);
    assert.equal(archive.firstInningsScore, 4);
    assert.equal(archive.target, 5);
    assert.equal(archive.secondInningsRuns, 6);

    // Idempotent repeat call
    const repeat = await startNextCycle(cycleMatchId, { expectedCycle: 1 });
    assert.equal(repeat.cycled, false);
    assert.equal(repeat.alreadyCycled, true);
    assert.equal(await MatchCycleArchive.countDocuments({ matchId: cycleMatchId }), 1);

    // Previous cycle balls & predictions remain intact
    assert.equal(await Ball.countDocuments({ matchId: cycleMatchId, ...buildCycleFilter(1) }), 12);
    assert.equal(await Prediction.countDocuments({ matchId: cycleMatchId, cycle: 1 }), 1);

    // Same user can predict over 0 in cycle 2 independently!
    const c2Pred = trackPrediction(
      await createPrediction({
        matchId: cycleMatchId,
        userId: fan._id,
        innings: 1,
        over: 0,
        bucket: "11+",
      })
    );
    assert.equal(c2Pred.cycle, 2);

    // First ball of cycle 2 uses globally monotonic seq = 13
    const c2b1 = await recordAndTrack(cycleMatchId, { batterRuns: 2, extras: 0, extraType: "none", isWicket: false, wicketType: null, commentary: "Cycle 2 opener" }, `c2-i1-1`);
    cycle2FirstSeq = c2b1.ball.seq;
    assert.equal(c2b1.ball.cycle, 2);
    assert.equal(cycle2FirstSeq, cycle1LastSeq + 1);
    const c2b2 = await recordAndTrack(cycleMatchId, { batterRuns: 4, extras: 0, extraType: "none", isWicket: false, wicketType: null, commentary: "Cycle 2 four" }, `c2-i1-2`);
    assert.equal(c2b2.ball.seq, cycle2FirstSeq + 1);

    // Active cycle leaderboard is clean (0 settled in cycle 2); cycle 1 leaderboard has 3 pts
    const lbC2 = await getLeaderboard(cycleMatchId);
    const lbC1 = await getLeaderboard(cycleMatchId, { cycle: 1 });
    assert.equal(lbC2.length, 0);
    assert.equal(lbC1.length, 1);
    assert.equal(lbC1[0].points, 3); // predicted 6-10, actual 0-5 -> adjacent 3 pts

    wsMatchId = cycleMatchId;
  });

  it("handles concurrent startNextCycle calls without duplicate archives", async () => {
    const raceMatchId = makeMatchId("cycle-race");
    ownedMatchIds.add(raceMatchId);
    const m = await Match.create({
      matchId: raceMatchId,
      teamA: "India",
      teamB: "Australia",
      status: "completed",
      currentInnings: 2,
      battingTeam: "Australia",
      bowlingTeam: "India",
      totalRuns: 100,
      wickets: 10,
      legalBalls: 100,
      firstInningsScore: 150,
      target: 151,
      cycle: 1,
    });
    trackMatch(m);

    const results = await Promise.all([
      startNextCycle(raceMatchId, { expectedCycle: 1 }),
      startNextCycle(raceMatchId, { expectedCycle: 1 }),
    ]);
    const cycledCount = results.filter((r) => r.cycled).length;
    assert.equal(cycledCount, 1);
    assert.equal(await MatchCycleArchive.countDocuments({ matchId: raceMatchId }), 1);
    const updated = await Match.findOne({ matchId: raceMatchId }).lean();
    assert.equal(normalizeCycle(updated), 2);
  });
});

describe("D. Predictions and Index Inspection", () => {
  it("inspects actual Atlas prediction indexes (fresh 5-field cycle-scoped unique index)", async () => {
    const indexes = await mongoose.connection.db.collection("predictions").indexes();
    const uniqueIndexes = indexes.filter((i) => i.unique);
    const has5FieldUnique = uniqueIndexes.some((i) => {
      const keys = Object.keys(i.key).join(",");
      return keys === "matchId,cycle,userId,innings,over";
    });
    const hasLegacy4FieldUnique = uniqueIndexes.some((i) => {
      const keys = Object.keys(i.key).join(",");
      return keys === "matchId,userId,innings,over";
    });
    console.log(
      `[Phase6B2] Actual krikbuzz_test predictions indexes: ${JSON.stringify(indexes.map((i) => ({ name: i.name, key: i.key, unique: Boolean(i.unique) })))}`
    );
    assert.equal(has5FieldUnique, true);
    assert.equal(hasLegacy4FieldUnique, false);
  });

  it("enforces duplicate rejection, over locking, 10/3/0 scoring, partial final over, voided future over, and leaderboard", async () => {
    const match = await createTestMatch("pred");
    const uExact = await createTestUser("Exact");
    const uAdjLow = await createTestUser("AdjLow");
    const uAdjHigh = await createTestUser("AdjHigh");
    const uFar = await createTestUser("Far");

    // Over 0 predictions (before first legal ball)
    trackPrediction(await createPrediction({ matchId: match.matchId, userId: uExact._id, innings: 1, over: 0, bucket: "6-10" }));
    trackPrediction(await createPrediction({ matchId: match.matchId, userId: uAdjLow._id, innings: 1, over: 0, bucket: "0-5" }));
    trackPrediction(await createPrediction({ matchId: match.matchId, userId: uAdjHigh._id, innings: 1, over: 0, bucket: "11+" }));

    // Duplicate prediction rejected with 409
    await assert.rejects(
      () => createPrediction({ matchId: match.matchId, userId: uExact._id, innings: 1, over: 0, bucket: "11+" }),
      (err) => err?.statusCode === 409 && err?.code === "DUPLICATE_PREDICTION"
    );

    // Over 1 (will be partial final over) & Over 2 (will be unbowled future over)
    const pPartial = trackPrediction(await createPrediction({ matchId: match.matchId, userId: uExact._id, innings: 1, over: 1, bucket: "0-5" }));
    const pVoid = trackPrediction(await createPrediction({ matchId: match.matchId, userId: uAdjLow._id, innings: 1, over: 2, bucket: "6-10" }));
    // Over 3 prediction for 0-pt test (will get 11+ actual via another match? No, just bowl over 1 -> 12 runs? Let's make over 1 score 12 runs!)
    trackPrediction(await createPrediction({ matchId: match.matchId, userId: uFar._id, innings: 1, over: 1, bucket: "0-5" }));

    // Bowl first legal ball of over 0 (2 runs) -> locks over 0
    await recordAndTrack(match.matchId, { batterRuns: 2, extras: 0, extraType: "none", isWicket: false, wicketType: null, commentary: "Two" }, `p-0-1`);
    await assert.rejects(
      () => createPrediction({ matchId: match.matchId, userId: uFar._id, innings: 1, over: 0, bucket: "6-10" }),
      (err) => err?.statusCode === 409 && err?.code === "OVER_LOCKED"
    );

    // Incomplete over 0 refuses normal settlement
    const inc = await settleOver(match.matchId, 1, 0, 1);
    assert.equal(inc.settled, false);
    assert.equal(inc.reason, "OVER_INCOMPLETE");

    // Finish over 0 (total 2 + 1+1+2+1+1 = 8 runs -> "6-10")
    for (const [idx, runs] of [[2, 1], [3, 1], [4, 2], [5, 1], [6, 1]]) {
      await recordAndTrack(match.matchId, { batterRuns: runs, extras: 0, extraType: "none", isWicket: false, wicketType: null, commentary: `Ball ${idx}` }, `p-0-${idx}`);
    }

    const s0 = await settleOver(match.matchId, 1, 0, 1);
    assert.equal(s0.settled, true);
    assert.equal(s0.actualBucket, "6-10");
    assert.equal(s0.settledCount, 3);

    // Idempotent second call awards zero additional points
    const s0Again = await settleOver(match.matchId, 1, 0, 1);
    assert.equal(s0Again.settledCount, 0);

    // Over 1 partial final over: 2 balls scoring 6 + 6 = 12 runs ("11+")
    await recordAndTrack(match.matchId, { batterRuns: 6, extras: 0, extraType: "none", isWicket: false, wicketType: null, commentary: "Six 1" }, `p-1-1`);
    await recordAndTrack(match.matchId, { batterRuns: 6, extras: 0, extraType: "none", isWicket: false, wicketType: null, commentary: "Six 2" }, `p-1-2`);

    const rem = await settleRemainingInningsPredictions(match.matchId, 1, 1);
    assert.equal(rem.settledCount, 2); // pPartial + uFar on over 1
    assert.equal(rem.voidedCount, 1); // pVoid on unbowled over 2

    const refreshedPartial = await Prediction.findById(pPartial._id).lean();
    assert.equal(refreshedPartial.isSettled, true);
    assert.equal(refreshedPartial.actualBucket, "11+");
    assert.equal(refreshedPartial.points, 0); // predicted 0-5, actual 11+ -> 0 pts

    const refreshedVoid = await Prediction.findById(pVoid._id).lean();
    assert.equal(refreshedVoid.isSettled, true);
    assert.equal(refreshedVoid.actualBucket, null);
    assert.equal(refreshedVoid.points, 0);

    const lb = await getLeaderboard(match.matchId);
    assert.deepEqual(
      lb.map((r) => ({ rank: r.rank, name: r.name, points: r.points })),
      [
        { rank: 1, name: "Phase6B2 Exact", points: 10 },
        { rank: 2, name: "Phase6B2 AdjHigh", points: 3 },
        { rank: 3, name: "Phase6B2 AdjLow", points: 3 },
      ]
    ); // uFar (0 pts) omitted
  });
});

describe("E. Commentary Persistence and Atomic Claim (Mocked Gemini)", () => {
  it("persists status/attempts, prevents duplicate concurrent claims, enforces max retries, and recovers per cycle", async () => {
    const prevFlag = process.env.ENABLE_AI_COMMENTARY;
    process.env.ENABLE_AI_COMMENTARY = "true";

    try {
      const m = await createTestMatch("comm", { cycle: 2 });
      const bOk = trackBall(
        await Ball.create({
          matchId: m.matchId, cycle: 2, seq: 1, innings: 1, over: 0, ballInOver: 1,
          batterRuns: 0, extras: 0, extraType: "none", totalRuns: 0, isWicket: false,
          isLegalDelivery: true, commentary: "Fallback dot.", commentaryStatus: "none", commentaryAttempts: 0,
        })
      );

      let genCalls = 0;
      const broadcasted = [];
      const okDeps = {
        generateBallCommentary: async ({ ball }) => {
          genCalls += 1;
          return `Verified line for seq ${ball.seq}.`;
        },
        broadcastCommentary: (_id, payload) => broadcasted.push(payload),
      };

      assert.equal(queueBallCommentary(m.matchId, bOk, m, okDeps), true);
      await new Promise((r) => setTimeout(r, 250));
      const bOkAfter = await Ball.findById(bOk._id).lean();
      assert.equal(bOkAfter.commentaryStatus, "completed");
      assert.equal(bOkAfter.commentaryAttempts, 1);
      assert.equal(bOkAfter.commentary, "Verified line for seq 1.");
      assert.equal(genCalls, 1);
      assert.equal(broadcasted.length, 1);

      // Re-queuing completed ball must NOT call Gemini or alter commentary
      queueBallCommentary(m.matchId, bOkAfter, m, okDeps);
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(genCalls, 1);

      // Concurrent atomic claims against MongoDB -> strictly 1 winner!
      const bRace = trackBall(
        await Ball.create({
          matchId: m.matchId, cycle: 2, seq: 2, innings: 1, over: 0, ballInOver: 2,
          batterRuns: 1, extras: 0, extraType: "none", totalRuns: 1, isWicket: false,
          isLegalDelivery: true, commentary: "Fallback single.", commentaryStatus: "none", commentaryAttempts: 0,
        })
      );
      const claimOnce = () =>
        Ball.findOneAndUpdate(
          {
            _id: bRace._id,
            commentaryStatus: "none",
            commentaryAttempts: { $lt: 3 },
          },
          { $set: { commentaryStatus: "pending" }, $inc: { commentaryAttempts: 1 } },
          { returnDocument: "after" }
        );
      const [claimA, claimB] = await Promise.all([claimOnce(), claimOnce()]);
      assert.equal([claimA, claimB].filter(Boolean).length, 1);

      // Maxed-out ball (attempts: 3) is NEVER claimed by recovery
      const bMax = trackBall(
        await Ball.create({
          matchId: m.matchId, cycle: 2, seq: 3, innings: 1, over: 0, ballInOver: 3,
          batterRuns: 0, extras: 0, extraType: "none", totalRuns: 0, isWicket: false,
          isLegalDelivery: true, commentary: "Keep maxed.", commentaryStatus: "failed", commentaryAttempts: 3,
        })
      );

      // Unrelated cycle 1 failed ball must NOT be modified by cycle 2 recovery
      const bOtherCycle = trackBall(
        await Ball.create({
          matchId: m.matchId, cycle: 1, seq: 4, innings: 1, over: 0, ballInOver: 4,
          batterRuns: 0, extras: 0, extraType: "none", totalRuns: 0, isWicket: false,
          isLegalDelivery: true, commentary: "Cycle 1 fallback.", commentaryStatus: "failed", commentaryAttempts: 1,
        })
      );

      // Failed commentary recovery updates cycle 2 ball (bRace) ONLY
      const recovered = await recoverPendingCommentary(m.matchId, m, {
        generateBallCommentary: async ({ ball }) => `Recovered seq ${ball.seq}.`,
        broadcastCommentary: () => {},
      });
      assert.equal(recovered, 1);
      await new Promise((r) => setTimeout(r, 250));

      assert.equal((await Ball.findById(bRace._id).lean()).commentaryStatus, "completed");
      assert.equal((await Ball.findById(bRace._id).lean()).commentaryAttempts, 2);
      assert.equal((await Ball.findById(bMax._id).lean()).commentaryAttempts, 3);
      assert.equal((await Ball.findById(bOtherCycle._id).lean()).commentaryStatus, "failed");
      assert.equal((await Ball.findById(bOtherCycle._id).lean()).commentaryAttempts, 1);
    } finally {
      if (prevFlag === undefined) delete process.env.ENABLE_AI_COMMENTARY;
      else process.env.ENABLE_AI_COMMENTARY = prevFlag;
    }
  });
});

describe("F. WebSocket Persistence and Replay (Isolated Ephemeral Server)", () => {
  it("replays only active-cycle balls after `since` in ascending seq order with zero duplicates and emits cycle in match_update", async () => {
    assert.ok(wsMatchId, "cycleMatchId must have been populated by suite C");

    const server = http.createServer();
    initWebSocket(server);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();

    const collectEvents = (since) =>
      new Promise((resolve, reject) => {
        const events = [];
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=${wsMatchId}&since=${since}`, {
          headers: { Origin: "http://localhost:5173" },
        });
        ws.on("message", (raw) => {
          try { events.push(JSON.parse(raw.toString())); } catch { /* ignore */ }
        });
        ws.once("open", () => {
          setTimeout(() => {
            ws.once("close", () => resolve(events));
            ws.close();
          }, 500);
        });
        ws.once("error", reject);
      });

    try {
      // since=0 returns ONLY cycle 2 balls (13, 14) — NOT cycle 1 balls (1..12)
      const fromZero = await collectEvents(0);
      const seqsFromZero = fromZero.filter((e) => e.type === "ball").map((e) => e.seq);
      assert.deepEqual(seqsFromZero, [cycle2FirstSeq, cycle2FirstSeq + 1]);
      assert.ok(fromZero.filter((e) => e.type === "ball").every((e) => e.data.seq > cycle1LastSeq));

      // since=cycle2FirstSeq returns strictly later sequences with zero duplicates
      const fromFirst = await collectEvents(cycle2FirstSeq);
      const seqsFromFirst = fromFirst.filter((e) => e.type === "ball").map((e) => e.seq);
      assert.deepEqual(seqsFromFirst, [cycle2FirstSeq + 1]);

      // Verify match_update includes cycle=2
      const liveWs = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=${wsMatchId}&since=${cycle2FirstSeq + 1}`, {
        headers: { Origin: "http://localhost:5173" },
      });
      const matchUpdate = await new Promise((resolve, reject) => {
        liveWs.on("message", (raw) => {
          const msg = JSON.parse(raw.toString());
          if (msg.type === "match_update") {
            liveWs.once("close", () => resolve(msg));
            liveWs.close();
          }
        });
        liveWs.once("open", async () => {
          const current = await Match.findOne({ matchId: wsMatchId }).lean();
          setTimeout(() => broadcastMatchUpdate(wsMatchId, current), 150);
        });
        liveWs.once("error", reject);
      });
      assert.equal(matchUpdate.data.matchId, wsMatchId);
      assert.equal(matchUpdate.data.cycle, 2);
    } finally {
      await closeWebSocket();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
