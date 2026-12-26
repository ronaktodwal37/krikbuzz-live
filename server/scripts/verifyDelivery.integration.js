import assert from "node:assert/strict";
import crypto from "node:crypto";
import mongoose from "mongoose";
import {
  assertSafeTestMatchId,
  connectVerifiedTestDB,
  disconnectVerifiedTestDB,
} from "./testDbGuard.js";
import Match from "../src/models/Match.js";
import Ball from "../src/models/Ball.js";
import User from "../src/models/User.js";
import {
  recordDelivery,
  reconcileMatch,
  ensureBallIndexes,
} from "../src/services/deliveryService.js";

const createdMatchIds = [];
const newMatchId = () => {
  const id = `test-delivery-${crypto.randomUUID()}`;
  assertSafeTestMatchId(id);
  createdMatchIds.push(id);
  return id;
};

let passed = 0;
let failed = 0;

const test = async (name, fn) => {
  try {
    await fn();
    passed += 1;
    console.log(`PASS: ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL: ${name} -> ${error.code ? `[${error.code}] ` : ""}${error.message}`);
  }
};

const createTestMatch = (overrides = {}) => {
  const matchId = overrides.matchId ?? newMatchId();
  return Match.create({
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
    ...overrides,
  });
};

const run = async () => {
  let baselineCounts = null;

  try {
    await connectVerifiedTestDB();
    await Match.init();

    // Capture non-demo baseline counts (the live "demo" simulator inserts balls continuously)
    const demoBefore = await Match.findOne({ matchId: "demo" })
      .select("status currentInnings totalRuns wickets legalBalls")
      .lean();
    const demoBallCountBefore = demoBefore
      ? await Ball.countDocuments({ matchId: "demo" })
      : null;

    baselineCounts = {
      users: await User.countDocuments(),
      nonDemoMatches: await Match.countDocuments({ matchId: { $ne: "demo" } }),
      nonDemoBalls: await Ball.countDocuments({ matchId: { $ne: "demo" } }),
      demoExists: Boolean(demoBefore),
      demoBallCount: demoBallCountBefore,
    };
    console.log(
      `BASELINE (excluding live demo): users=${baselineCounts.users}, nonDemoMatches=${baselineCounts.nonDemoMatches}, nonDemoBalls=${baselineCounts.nonDemoBalls}` +
        (demoBefore
          ? ` | demo: inn=${demoBefore.currentInnings}, score=${demoBefore.totalRuns}/${demoBefore.wickets}, balls=${demoBallCountBefore}`
          : "")
    );

    // 0. Confirm replica set topology
    await test("MongoDB is running as a replica set with writable primary", async () => {
      const info = await mongoose.connection.db.admin().command({ hello: 1 });
      assert.equal(info.ok, 1);
      assert.ok(
        typeof info.setName === "string" && info.setName.trim().length > 0,
        "Expected a non-empty replica set name"
      );
      assert.equal(info.isWritablePrimary, true);
    });

    // 1. Partial unique index check with legacy missing/null idempotencyKey docs
    await test("Partial unique index initializes cleanly with missing/null idempotencyKey docs", async () => {
      const matchId = newMatchId();
      await createTestMatch({ matchId });

      await Ball.collection.insertMany([
        {
          matchId,
          seq: 1,
          innings: 1,
          over: 0,
          ballInOver: 1,
          batterRuns: 0,
          extras: 0,
          extraType: "none",
          totalRuns: 0,
          isWicket: false,
          wicketType: null,
          isLegalDelivery: true,
          commentary: "legacy missing key",
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        {
          matchId,
          seq: 2,
          innings: 1,
          over: 0,
          ballInOver: 2,
          batterRuns: 1,
          extras: 0,
          extraType: "none",
          totalRuns: 1,
          isWicket: false,
          wicketType: null,
          isLegalDelivery: true,
          commentary: "legacy null key",
          idempotencyKey: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ]);

      await ensureBallIndexes();

      const indexes = await Ball.collection.indexes();
      const idempIdx = indexes.find(
        (idx) => idx.key?.matchId === 1 && idx.key?.idempotencyKey === 1
      );
      assert.ok(idempIdx, "Partial unique index on { matchId: 1, idempotencyKey: 1 } must exist");
      assert.equal(idempIdx.unique, true);
      assert.deepEqual(idempIdx.partialFilterExpression, {
        idempotencyKey: { $type: "string" },
      });

      const seqIdx = indexes.find(
        (idx) => idx.key?.matchId === 1 && idx.key?.seq === 1
      );
      assert.ok(seqIdx, "Unique index on { matchId: 1, seq: 1 } must exist");
      assert.equal(seqIdx.unique, true);

      await Ball.create({
        matchId,
        seq: 3,
        innings: 1,
        over: 0,
        ballInOver: 3,
        batterRuns: 0,
        extras: 0,
        extraType: "none",
        totalRuns: 0,
        isWicket: false,
        isLegalDelivery: true,
        idempotencyKey: null,
      });

      await Ball.create({
        matchId,
        seq: 4,
        innings: 1,
        over: 0,
        ballInOver: 4,
        batterRuns: 0,
        extras: 0,
        extraType: "none",
        totalRuns: 0,
        isWicket: false,
        isLegalDelivery: true,
        idempotencyKey: "dup-key-test",
      });

      await assert.rejects(
        () =>
          Ball.create({
            matchId,
            seq: 5,
            innings: 1,
            over: 0,
            ballInOver: 5,
            batterRuns: 0,
            extras: 0,
            extraType: "none",
            totalRuns: 0,
            isWicket: false,
            isLegalDelivery: true,
            idempotencyKey: "dup-key-test",
          }),
        (err) => err?.code === 11000
      );
    });

    // 2. Match status & invalid idempotencyKey checks
    await test("Rejects missing match, upcoming/completed matches, and invalid idempotencyKey", async () => {
      await assert.rejects(
        () => recordDelivery("does-not-exist-match", { batterRuns: 0 }, { idempotencyKey: "k1" }),
        (err) => err?.code === "MATCH_NOT_FOUND"
      );

      const upcoming = await createTestMatch({ status: "upcoming" });
      await assert.rejects(
        () => recordDelivery(upcoming.matchId, { batterRuns: 0 }, { idempotencyKey: "k1" }),
        (err) => err?.code === "MATCH_NOT_LIVE"
      );

      const completed = await createTestMatch({ status: "completed" });
      await assert.rejects(
        () => recordDelivery(completed.matchId, { batterRuns: 0 }, { idempotencyKey: "k1" }),
        (err) => err?.code === "MATCH_NOT_LIVE"
      );

      const live = await createTestMatch({ status: "live" });
      await assert.rejects(
        () => recordDelivery(live.matchId, { batterRuns: 0 }, {}),
        (err) => err?.code === "INVALID_IDEMPOTENCY_KEY"
      );
      await assert.rejects(
        () => recordDelivery(live.matchId, { batterRuns: 0 }, { idempotencyKey: "   " }),
        (err) => err?.code === "INVALID_IDEMPOTENCY_KEY"
      );
    });

    // 3. Zero Ball docs + non-zero Match totals rejected loudly
    await test("Rejects zero-Ball match with non-zero Match totals as MATCH_STATE_INCONSISTENT", async () => {
      const m = await createTestMatch({ totalRuns: 15, wickets: 0, legalBalls: 6 });
      await assert.rejects(
        () => recordDelivery(m.matchId, { batterRuns: 1 }, { idempotencyKey: "k1" }),
        (err) =>
          err?.code === "MATCH_STATE_INCONSISTENT" &&
          err?.details?.aheadComponents?.includes("totalRuns") &&
          err?.details?.aheadComponents?.includes("legalBalls")
      );
      await assert.rejects(
        () => reconcileMatch(m.matchId),
        (err) => err?.code === "MATCH_STATE_INCONSISTENT"
      );
    });

    // 4. Normal deliveries, wide, no-ball, bye, leg-bye, wicket, and scoreboard updates
    await test("Records sequential deliveries atomically (runs, wide, no-ball, bye, leg-bye, wicket)", async () => {
      const m = await createTestMatch();

      const r1 = await recordDelivery(m.matchId, { batterRuns: 4, commentary: "Four!" }, { idempotencyKey: "s1" });
      assert.equal(r1.replayed, false);
      assert.equal(r1.ball.seq, 1);
      assert.equal(r1.match.totalRuns, 4);
      assert.equal(r1.match.legalBalls, 1);
      assert.equal(r1.overs, "0.1");

      const r2 = await recordDelivery(m.matchId, { extraType: "wide", extras: 1 }, { idempotencyKey: "s2" });
      assert.equal(r2.ball.seq, 2);
      assert.equal(r2.ball.isLegalDelivery, false);
      assert.equal(r2.ball.ballInOver, 2);
      assert.equal(r2.match.totalRuns, 5);
      assert.equal(r2.match.legalBalls, 1);
      assert.equal(r2.overs, "0.1");

      const r3 = await recordDelivery(m.matchId, { extraType: "no-ball", extras: 1, batterRuns: 6 }, { idempotencyKey: "s3" });
      assert.equal(r3.ball.seq, 3);
      assert.equal(r3.ball.ballInOver, 2);
      assert.equal(r3.match.totalRuns, 12);
      assert.equal(r3.match.legalBalls, 1);

      const r4 = await recordDelivery(m.matchId, { extraType: "bye", extras: 2 }, { idempotencyKey: "s4" });
      assert.equal(r4.ball.seq, 4);
      assert.equal(r4.match.totalRuns, 14);
      assert.equal(r4.match.legalBalls, 2);

      const r5 = await recordDelivery(m.matchId, { extraType: "leg-bye", extras: 1 }, { idempotencyKey: "s5" });
      assert.equal(r5.ball.seq, 5);
      assert.equal(r5.match.totalRuns, 15);
      assert.equal(r5.match.legalBalls, 3);

      const r6 = await recordDelivery(m.matchId, { isWicket: true, wicketType: "bowled" }, { idempotencyKey: "s6" });
      assert.equal(r6.ball.seq, 6);
      assert.equal(r6.match.totalRuns, 15);
      assert.equal(r6.match.wickets, 1);
      assert.equal(r6.match.legalBalls, 4);
      assert.equal(r6.overs, "0.4");
      assert.equal(r6.runRate, 22.5);
    });

    // 5. Idempotent replay & conflicting idempotency key
    await test("Idempotent replay returns replayed:true without double-counting, and rejects mismatched payload", async () => {
      const m = await createTestMatch();
      const first = await recordDelivery(m.matchId, { batterRuns: 4, commentary: "Cover drive" }, { idempotencyKey: "retry-1" });
      const replay = await recordDelivery(m.matchId, { batterRuns: 4, commentary: "Cover drive" }, { idempotencyKey: "retry-1" });

      assert.equal(first.replayed, false);
      assert.equal(replay.replayed, true);
      assert.equal(replay.ball.seq, first.ball.seq);
      assert.equal(replay.match.totalRuns, 4);
      assert.equal(replay.match.legalBalls, 1);
      assert.equal(await Ball.countDocuments({ matchId: m.matchId }), 1);

      await assert.rejects(
        () => recordDelivery(m.matchId, { batterRuns: 6, commentary: "Cover drive" }, { idempotencyKey: "retry-1" }),
        (err) => err?.code === "IDEMPOTENCY_CONFLICT"
      );
    });

    // 6. Transaction rollback when Match update fails (error thrown)
    await test("Transaction rolls back Ball insert completely when Match update throws", async () => {
      const m = await createTestMatch();
      const origFindOneAndUpdate = Match.findOneAndUpdate.bind(Match);

      Match.findOneAndUpdate = async () => {
        throw new Error("Simulated Match update failure");
      };

      try {
        await assert.rejects(
          () => recordDelivery(m.matchId, { batterRuns: 4 }, { idempotencyKey: "rb-1" }),
          /Simulated Match update failure/
        );
      } finally {
        Match.findOneAndUpdate = origFindOneAndUpdate;
      }

      // Ball insert must have been completely rolled back by MongoDB
      assert.equal(await Ball.countDocuments({ matchId: m.matchId }), 0);
      const after = await Match.findOne({ matchId: m.matchId });
      assert.equal(after.totalRuns, 0);
      assert.equal(after.wickets, 0);
      assert.equal(after.legalBalls, 0);

      // Retrying the same key afterward should succeed as a fresh delivery
      const retry = await recordDelivery(m.matchId, { batterRuns: 4 }, { idempotencyKey: "rb-1" });
      assert.equal(retry.replayed, false);
      assert.equal(retry.ball.seq, 1);
      assert.equal(retry.match.totalRuns, 4);
    });

    // 7. Transaction rollback when conditional Match update returns null (e.g. status changed)
    await test("Transaction aborts and rolls back Ball insert when conditional Match update returns null", async () => {
      const m = await createTestMatch();
      const origFindOneAndUpdate = Match.findOneAndUpdate.bind(Match);

      Match.findOneAndUpdate = async () => null;

      try {
        await assert.rejects(
          () => recordDelivery(m.matchId, { batterRuns: 6 }, { idempotencyKey: "rb-null" }),
          (err) => err?.code === "MATCH_UPDATE_FAILED"
        );
      } finally {
        Match.findOneAndUpdate = origFindOneAndUpdate;
      }

      assert.equal(await Ball.countDocuments({ matchId: m.matchId }), 0);
      const after = await Match.findOne({ matchId: m.matchId });
      assert.equal(after.totalRuns, 0);
      assert.equal(after.legalBalls, 0);
    });

    // 8. Transactional reconcileMatch: equal (no write), behind (repairs), ahead (throws), mixed (throws)
    await test("reconcileMatch handles equal, behind, ahead-of-log, and mixed drift atomically", async () => {
      const m = await createTestMatch();
      await recordDelivery(m.matchId, { batterRuns: 4 }, { idempotencyKey: "rec-1" });
      await recordDelivery(m.matchId, { batterRuns: 6, isWicket: true, wicketType: "caught" }, { idempotencyKey: "rec-2" });

      const beforeEqual = await Match.findOne({ matchId: m.matchId });
      const afterEqual = await reconcileMatch(m.matchId);
      assert.equal(afterEqual.updatedAt.getTime(), beforeEqual.updatedAt.getTime());

      await Match.updateOne({ matchId: m.matchId }, { $set: { totalRuns: 4, wickets: 0, legalBalls: 1 } });
      const repaired = await reconcileMatch(m.matchId);
      assert.equal(repaired.totalRuns, 10);
      assert.equal(repaired.wickets, 1);
      assert.equal(repaired.legalBalls, 2);

      await Match.updateOne({ matchId: m.matchId }, { $set: { totalRuns: 20, wickets: 1, legalBalls: 2 } });
      await assert.rejects(
        () => reconcileMatch(m.matchId),
        (err) => {
          assert.equal(err?.code, "MATCH_STATE_INCONSISTENT");
          assert.deepEqual(err?.details?.aheadComponents, ["totalRuns"]);
          assert.deepEqual(err?.details?.behindComponents, []);
          return true;
        }
      );
      const stillAhead = await Match.findOne({ matchId: m.matchId });
      assert.equal(stillAhead.totalRuns, 20);

      await Match.updateOne({ matchId: m.matchId }, { $set: { totalRuns: 20, wickets: 1, legalBalls: 1 } });
      await assert.rejects(
        () => reconcileMatch(m.matchId),
        (err) => {
          assert.equal(err?.code, "MATCH_STATE_INCONSISTENT");
          assert.deepEqual(err?.details?.aheadComponents, ["totalRuns"]);
          assert.deepEqual(err?.details?.behindComponents, ["legalBalls"]);
          return true;
        }
      );
      const stillMixed = await Match.findOne({ matchId: m.matchId });
      assert.equal(stillMixed.totalRuns, 20);
      assert.equal(stillMixed.legalBalls, 1);
    });

    // 9. Concurrent distinct deliveries (WriteConflict/11000 handling, seq 1..6, exact totals)
    await test("Concurrent distinct deliveries produce sequential seq 1..6 with consistent Match totals", async () => {
      const m = await createTestMatch();
      const runs = [1, 2, 4, 0, 6, 3];
      const results = await Promise.all(
        runs.map((batterRuns, i) =>
          recordDelivery(m.matchId, { batterRuns }, { idempotencyKey: `conc-${i}` })
        )
      );

      assert.equal(results.every((r) => r.replayed === false), true);
      const balls = await Ball.find({ matchId: m.matchId }).sort({ seq: 1 });
      assert.deepEqual(
        balls.map((b) => b.seq),
        [1, 2, 3, 4, 5, 6]
      );
      const finalMatch = await Match.findOne({ matchId: m.matchId });
      assert.equal(finalMatch.totalRuns, 16);
      assert.equal(finalMatch.legalBalls, 6);
      assert.equal(finalMatch.wickets, 0);
    });

    // 10. Concurrent identical idempotencyKey race
    await test("Concurrent identical idempotencyKey inserts exactly 1 Ball and counts once", async () => {
      const m = await createTestMatch();
      const results = await Promise.all([
        recordDelivery(m.matchId, { batterRuns: 4 }, { idempotencyKey: "same-key" }),
        recordDelivery(m.matchId, { batterRuns: 4 }, { idempotencyKey: "same-key" }),
        recordDelivery(m.matchId, { batterRuns: 4 }, { idempotencyKey: "same-key" }),
      ]);

      const freshCount = results.filter((r) => r.replayed === false).length;
      const replayCount = results.filter((r) => r.replayed === true).length;
      assert.equal(freshCount, 1);
      assert.equal(replayCount, 2);
      assert.equal(await Ball.countDocuments({ matchId: m.matchId }), 1);

      const finalMatch = await Match.findOne({ matchId: m.matchId });
      assert.equal(finalMatch.totalRuns, 4);
      assert.equal(finalMatch.legalBalls, 1);
    });

    // 11. Concurrent 10th-wicket race
    await test("Concurrent 10th-wicket race allows exactly one wicket and rejects the other", async () => {
      const m = await createTestMatch();
      for (let i = 1; i <= 9; i += 1) {
        await recordDelivery(
          m.matchId,
          { isWicket: true, wicketType: "bowled" },
          { idempotencyKey: `w-${i}` }
        );
      }

      const settled = await Promise.allSettled([
        recordDelivery(m.matchId, { isWicket: true, wicketType: "caught" }, { idempotencyKey: "w-10a" }),
        recordDelivery(m.matchId, { isWicket: true, wicketType: "lbw" }, { idempotencyKey: "w-10b" }),
      ]);

      const fulfilled = settled.filter((s) => s.status === "fulfilled");
      const rejected = settled.filter((s) => s.status === "rejected");
      assert.equal(fulfilled.length, 1);
      assert.equal(rejected.length, 1);
      assert.match(rejected[0].reason.message, /10 wickets/);

      const finalMatch = await Match.findOne({ matchId: m.matchId });
      assert.equal(finalMatch.wickets, 10);
      assert.equal(await Ball.countDocuments({ matchId: m.matchId }), 10);
    });

    // 12. Idempotent replay after match status becomes completed
    await test("Idempotent replay of persisted final ball succeeds after match completion", async () => {
      const m = await createTestMatch();
      const finalBall = await recordDelivery(m.matchId, { batterRuns: 6 }, { idempotencyKey: "final-ball" });
      await Match.updateOne({ matchId: m.matchId }, { $set: { status: "completed" } });

      const replay = await recordDelivery(m.matchId, { batterRuns: 6 }, { idempotencyKey: "final-ball" });
      assert.equal(replay.replayed, true);
      assert.equal(replay.ball.seq, finalBall.ball.seq);
      assert.equal(await Ball.countDocuments({ matchId: m.matchId }), 1);

      await assert.rejects(
        () => recordDelivery(m.matchId, { batterRuns: 1 }, { idempotencyKey: "after-complete" }),
        (err) => err?.code === "MATCH_NOT_LIVE"
      );
    });

    // 13. Invalid delivery validation aborts cleanly with zero writes
    await test("Invalid delivery is rejected without writing Ball or altering Match", async () => {
      const m = await createTestMatch();
      await assert.rejects(
        () => recordDelivery(m.matchId, { extraType: "wide", batterRuns: 4, extras: 1 }, { idempotencyKey: "bad-1" })
      );
      assert.equal(await Ball.countDocuments({ matchId: m.matchId }), 0);
      const after = await Match.findOne({ matchId: m.matchId });
      assert.equal(after.totalRuns, 0);
      assert.equal(after.legalBalls, 0);
    });
  } finally {
    if (mongoose.connection.readyState === 1 && createdMatchIds.length > 0) {
      for (const id of createdMatchIds) {
        assertSafeTestMatchId(id);
      }
      const delBalls = await Ball.deleteMany({ matchId: { $in: createdMatchIds } });
      const delMatches = await Match.deleteMany({ matchId: { $in: createdMatchIds } });
      console.log(
        `CLEANUP: Deleted ${delBalls.deletedCount} Ball(s) and ${delMatches.deletedCount} Match(es) across ${createdMatchIds.length} test match(es)`
      );

      const remainingTestBalls = await Ball.countDocuments({
        matchId: { $in: createdMatchIds },
      });
      const remainingTestMatches = await Match.countDocuments({
        matchId: { $in: createdMatchIds },
      });

      if (baselineCounts) {
        const afterCounts = {
          users: await User.countDocuments(),
          nonDemoMatches: await Match.countDocuments({ matchId: { $ne: "demo" } }),
          nonDemoBalls: await Ball.countDocuments({ matchId: { $ne: "demo" } }),
        };

        const demoAfter = await Match.findOne({ matchId: "demo" })
          .select("status currentInnings totalRuns wickets legalBalls")
          .lean();
        const demoBallCountAfter = demoAfter
          ? await Ball.countDocuments({ matchId: "demo" })
          : null;

        const demoIntact =
          !baselineCounts.demoExists ||
          (Boolean(demoAfter) &&
            demoBallCountAfter >= baselineCounts.demoBallCount);

        if (
          remainingTestBalls === 0 &&
          remainingTestMatches === 0 &&
          afterCounts.users === baselineCounts.users &&
          afterCounts.nonDemoMatches === baselineCounts.nonDemoMatches &&
          afterCounts.nonDemoBalls === baselineCounts.nonDemoBalls &&
          demoIntact
        ) {
          console.log(
            `PASS: Test records cleaned up and existing data intact (users=${afterCounts.users}, nonDemoMatches=${afterCounts.nonDemoMatches}, nonDemoBalls=${afterCounts.nonDemoBalls}` +
              (demoAfter
                ? ` | demo: inn=${demoAfter.currentInnings}, score=${demoAfter.totalRuns}/${demoAfter.wickets}, balls=${demoBallCountAfter} >= ${baselineCounts.demoBallCount}`
                : "") +
              ")"
          );
          passed += 1;
        } else {
          failed += 1;
          console.error(
            `FAIL: Cleanup or baseline check failed! remainingTestBalls=${remainingTestBalls}, remainingTestMatches=${remainingTestMatches}, before=${JSON.stringify(baselineCounts)}, after=${JSON.stringify({ ...afterCounts, demoExists: Boolean(demoAfter), demoBallCount: demoBallCountAfter })}`
          );
        }
      }
    }

    if (mongoose.connection.readyState !== 0) {
      await disconnectVerifiedTestDB();
      console.log("CLEANUP: MongoDB disconnected");
    }

    console.log(`\nSUMMARY: ${passed} passed, ${failed} failed`);
    if (failed > 0) {
      process.exitCode = 1;
    }
  }
};

run();
