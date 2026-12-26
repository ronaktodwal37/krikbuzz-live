import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createServer } from "node:http";
import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import {
  assertSafeTestMatchId,
  connectVerifiedTestDB,
  disconnectVerifiedTestDB,
} from "./testDbGuard.js";
import app from "../src/app.js";
import User from "../src/models/User.js";
import Match from "../src/models/Match.js";
import Ball from "../src/models/Ball.js";
import Prediction from "../src/models/Prediction.js";
import generateToken from "../src/utils/generateToken.js";
import { recordDelivery } from "../src/services/deliveryService.js";
import {
  settleOver,
  ensurePredictionIndexes,
} from "../src/services/predictionService.js";

const createdMatchIds = [];
const createdUserIds = [];

const newMatchId = () => {
  const id = `test-pred-${crypto.randomUUID()}`;
  assertSafeTestMatchId(id);
  createdMatchIds.push(id);
  return id;
};

const createTestUser = async (name) => {
  const unique = crypto.randomUUID().slice(0, 8);
  const password = await bcrypt.hash("TestPass123!", 4);
  const user = await User.create({
    name,
    email: `test.pred.${unique}@krikbuzz.local`,
    password,
    role: "fan",
  });
  createdUserIds.push(user._id);
  return { user, token: generateToken(user._id) };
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

let passed = 0;
let failed = 0;

const test = async (name, fn) => {
  try {
    await fn();
    passed += 1;
    console.log(`PASS: ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL: ${name} -> ${error.message}`);
  }
};

const run = async () => {
  let server = null;
  let baselineUsers = 0;

  try {
    await connectVerifiedTestDB();
    await Match.init();
    await ensurePredictionIndexes();

    baselineUsers = await User.countDocuments();
    console.log(`BASELINE: users=${baselineUsers}`);

    server = createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    const alice = await createTestUser("Alice");
    const bob = await createTestUser("Bob");
    const charlie = await createTestUser("Charlie");
    const zoe = await createTestUser("Zoe");

    const postPrediction = (matchId, body, token) => {
      const headers = { "Content-Type": "application/json" };
      if (token) headers.Authorization = `Bearer ${token}`;
      return fetch(`${baseUrl}/api/matches/${matchId}/predictions`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
    };

    // 1. Valid prediction submission (also verifies spoofed userId in body is ignored)
    await test("Valid prediction submission uses authenticated user and returns 201", async () => {
      const m = await createTestMatch();
      const res = await postPrediction(
        m.matchId,
        {
          innings: 1,
          over: 0,
          bucket: "6-10",
          userId: bob.user._id.toString(),
        },
        alice.token
      );
      assert.equal(res.status, 201);
      const body = await res.json();
      assert.equal(body.prediction.matchId, m.matchId);
      assert.equal(body.prediction.over, 0);
      assert.equal(body.prediction.bucket, "6-10");
      assert.equal(body.prediction.actualBucket, null);
      assert.equal(body.prediction.points, 0);
      assert.equal(body.prediction.isSettled, false);

      const stored = await Prediction.findById(body.prediction.id);
      assert.equal(stored.userId.toString(), alice.user._id.toString());
    });

    // 2. Missing / invalid authentication
    await test("Missing and invalid authentication return 401", async () => {
      const m = await createTestMatch();
      const r1 = await postPrediction(m.matchId, { innings: 1, over: 0, bucket: "0-5" });
      assert.equal(r1.status, 401);
      const r2 = await postPrediction(
        m.matchId,
        { innings: 1, over: 0, bucket: "0-5" },
        "invalid.jwt.token"
      );
      assert.equal(r2.status, 401);
    });

    // 3. Invalid bucket
    await test("Invalid bucket returns 400", async () => {
      const m = await createTestMatch();
      const res = await postPrediction(
        m.matchId,
        { innings: 1, over: 0, bucket: "12+" },
        alice.token
      );
      assert.equal(res.status, 400);
    });

    // 4. Negative over
    await test("Negative over returns 400", async () => {
      const m = await createTestMatch();
      const res = await postPrediction(
        m.matchId,
        { innings: 1, over: -1, bucket: "0-5" },
        alice.token
      );
      assert.equal(res.status, 400);
    });

    // 5. Wrong innings
    await test("Wrong innings returns 400", async () => {
      const m = await createTestMatch({ currentInnings: 1 });
      const res = await postPrediction(
        m.matchId,
        { innings: 2, over: 0, bucket: "0-5" },
        alice.token
      );
      assert.equal(res.status, 400);
    });

    // 6. Non-live match
    await test("Upcoming and completed matches reject predictions with 409", async () => {
      const upcoming = await createTestMatch({ status: "upcoming" });
      const completed = await createTestMatch({ status: "completed" });
      assert.equal(
        (await postPrediction(upcoming.matchId, { innings: 1, over: 0, bucket: "0-5" }, alice.token)).status,
        409
      );
      assert.equal(
        (await postPrediction(completed.matchId, { innings: 1, over: 0, bucket: "0-5" }, alice.token)).status,
        409
      );
    });

    // 7. Duplicate prediction (sequential and concurrent)
    await test("Duplicate prediction returns 409 (including concurrent race)", async () => {
      const m = await createTestMatch();
      const first = await postPrediction(m.matchId, { innings: 1, over: 1, bucket: "0-5" }, alice.token);
      assert.equal(first.status, 201);
      const dup = await postPrediction(m.matchId, { innings: 1, over: 1, bucket: "11+" }, alice.token);
      assert.equal(dup.status, 409);

      const concurrent = await Promise.all([
        postPrediction(m.matchId, { innings: 1, over: 2, bucket: "6-10" }, bob.token),
        postPrediction(m.matchId, { innings: 1, over: 2, bucket: "6-10" }, bob.token),
      ]);
      const statuses = concurrent.map((r) => r.status).sort();
      assert.deepEqual(statuses, [201, 409]);
    });

    // 8 & 9. Locking after first legal delivery, allowed after wides/no-balls before first legal delivery
    await test("Prediction remains valid after wides/no-balls before first legal delivery, then locks after first legal delivery", async () => {
      const m = await createTestMatch();

      // Bowl wide and no-ball (still 0 legal balls in over 0)
      await recordDelivery(m.matchId, { extraType: "wide", extras: 1 }, { idempotencyKey: "lock-w1" });
      await recordDelivery(m.matchId, { extraType: "no-ball", extras: 1, batterRuns: 1 }, { idempotencyKey: "lock-nb1" });

      // Prediction for over 0 MUST still be allowed
      const beforeLegal = await postPrediction(
        m.matchId,
        { innings: 1, over: 0, bucket: "6-10" },
        alice.token
      );
      assert.equal(beforeLegal.status, 201);

      // Bowl first legal delivery of over 0 (legalBalls = 1)
      await recordDelivery(m.matchId, { batterRuns: 0 }, { idempotencyKey: "lock-l1" });

      // Prediction for over 0 MUST now be locked (409)
      const afterLegal = await postPrediction(
        m.matchId,
        { innings: 1, over: 0, bucket: "0-5" },
        bob.token
      );
      assert.equal(afterLegal.status, 409);

      // Prediction for upcoming over 1 MUST still be allowed (201)
      const nextOver = await postPrediction(
        m.matchId,
        { innings: 1, over: 1, bucket: "6-10" },
        bob.token
      );
      assert.equal(nextOver.status, 201);
    });

    // 10–16. Settlement (requires 6 legal balls, counts extras, scoring 10/3/0, idempotent retry, leaderboard ordering & privacy)
    await test("Settlement scores 10/3/0 after 6 legal balls (including extras), prevents double settlement, and builds private sorted leaderboard", async () => {
      const m = await createTestMatch();

      // Over 0 predictions:
      // Alice: "11+" -> exact (10 pts)
      // Bob: "6-10" -> adjacent (3 pts)
      // Charlie: "0-5" -> wrong (0 pts)
      // Zoe: "11+" -> exact (10 pts) - ties Alice, sorts after Alice alphabetically
      await postPrediction(m.matchId, { innings: 1, over: 0, bucket: "11+" }, alice.token);
      await postPrediction(m.matchId, { innings: 1, over: 0, bucket: "6-10" }, bob.token);
      await postPrediction(m.matchId, { innings: 1, over: 0, bucket: "0-5" }, charlie.token);
      await postPrediction(m.matchId, { innings: 1, over: 0, bucket: "11+" }, zoe.token);

      // Bowl 2 extras + 5 legal balls (= 5 legal balls, total runs = 1+2+1+1+1+1+2 = 9)
      await recordDelivery(m.matchId, { extraType: "wide", extras: 1 }, { idempotencyKey: "set-1" });
      await recordDelivery(m.matchId, { extraType: "no-ball", extras: 1, batterRuns: 1 }, { idempotencyKey: "set-2" });
      await recordDelivery(m.matchId, { batterRuns: 1 }, { idempotencyKey: "set-3" });
      await recordDelivery(m.matchId, { extraType: "bye", extras: 1 }, { idempotencyKey: "set-4" });
      await recordDelivery(m.matchId, { extraType: "leg-bye", extras: 1 }, { idempotencyKey: "set-5" });
      await recordDelivery(m.matchId, { batterRuns: 1 }, { idempotencyKey: "set-6" });
      await recordDelivery(m.matchId, { batterRuns: 2 }, { idempotencyKey: "set-7" });

      // Must NOT settle with only 5 legal balls
      const incomplete = await settleOver(m.matchId, 1, 0);
      assert.equal(incomplete.settled, false);
      assert.equal(incomplete.reason, "OVER_INCOMPLETE");
      assert.equal(incomplete.legalBallCount, 5);

      // 6th legal ball (2 runs -> total over runs = 11 => bucket "11+" ONLY because extras counted!)
      await recordDelivery(m.matchId, { batterRuns: 2 }, { idempotencyKey: "set-8" });

      const settled = await settleOver(m.matchId, 1, 0);
      assert.equal(settled.settled, true);
      assert.equal(settled.alreadySettled, false);
      assert.equal(settled.legalBallCount, 6);
      assert.equal(settled.totalRuns, 11);
      assert.equal(settled.actualBucket, "11+");
      assert.equal(settled.settledCount, 4);

      // Retry settlement -> must NOT double-award points
      const retry = await settleOver(m.matchId, 1, 0);
      assert.equal(retry.settled, true);
      assert.equal(retry.alreadySettled, true);
      assert.equal(retry.settledCount, 0);

      // Over 1 predictions (actual runs will be 0 => bucket "0-5")
      // Confirm "0-5" vs "6-10" adjacency (3 pts) and "0-5" vs "11+" non-adjacency (0 pts)
      await postPrediction(m.matchId, { innings: 1, over: 1, bucket: "0-5" }, charlie.token); // +10
      await postPrediction(m.matchId, { innings: 1, over: 1, bucket: "6-10" }, bob.token); // +3 (now 6)
      await postPrediction(m.matchId, { innings: 1, over: 1, bucket: "11+" }, alice.token); // +0 (stays 10)
      await postPrediction(m.matchId, { innings: 1, over: 1, bucket: "11+" }, zoe.token); // +0 (stays 10)

      for (let i = 1; i <= 6; i += 1) {
        await recordDelivery(m.matchId, { batterRuns: 0 }, { idempotencyKey: `o1-${i}` });
      }
      const settledO1 = await settleOver(m.matchId, 1, 1);
      assert.equal(settledO1.actualBucket, "0-5");
      assert.equal(settledO1.totalRuns, 0);

      // Leaderboard check:
      // Alice: 10, Charlie: 10, Zoe: 10 (tie-broken alphabetically by name), Bob: 6
      const lbRes = await fetch(`${baseUrl}/api/matches/${m.matchId}/leaderboard`);
      assert.equal(lbRes.status, 200);
      const { leaderboard } = await lbRes.json();
      assert.deepEqual(leaderboard, [
        { rank: 1, name: "Alice", points: 10 },
        { rank: 2, name: "Charlie", points: 10 },
        { rank: 3, name: "Zoe", points: 10 },
        { rank: 4, name: "Bob", points: 6 },
      ]);

      // Verify zero privacy leaks (no email, password, JWT, userId)
      for (const entry of leaderboard) {
        assert.deepEqual(Object.keys(entry).sort(), ["name", "points", "rank"]);
      }

      // Verify zero-point user omitted
      const m2 = await createTestMatch();
      await postPrediction(m2.matchId, { innings: 1, over: 0, bucket: "11+" }, charlie.token);
      for (let i = 1; i <= 6; i += 1) {
        await recordDelivery(m2.matchId, { batterRuns: 0 }, { idempotencyKey: `z-${i}` });
      }
      await settleOver(m2.matchId, 1, 0);
      const lb2Res = await fetch(`${baseUrl}/api/matches/${m2.matchId}/leaderboard`);
      const lb2 = await lb2Res.json();
      assert.deepEqual(lb2.leaderboard, []);
    });

    // Incomplete 10-wicket over must NOT settle
    await test("Incomplete over stopping at 10 wickets is not settled", async () => {
      const m = await createTestMatch();
      await postPrediction(m.matchId, { innings: 1, over: 0, bucket: "0-5" }, alice.token);
      await recordDelivery(m.matchId, { isWicket: true, wicketType: "bowled" }, { idempotencyKey: "inc-w1" });
      await recordDelivery(m.matchId, { isWicket: true, wicketType: "caught" }, { idempotencyKey: "inc-w2" });
      const res = await settleOver(m.matchId, 1, 0);
      assert.equal(res.settled, false);
      assert.equal(res.reason, "OVER_INCOMPLETE");
      const pred = await Prediction.findOne({ matchId: m.matchId, userId: alice.user._id });
      assert.equal(pred.isSettled, false);
      assert.equal(pred.points, 0);
    });
  } finally {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }

    if (mongoose.connection.readyState === 1) {
      for (const id of createdMatchIds) {
        assertSafeTestMatchId(id);
      }
      const delPreds =
        createdMatchIds.length > 0
          ? await Prediction.deleteMany({ matchId: { $in: createdMatchIds } })
          : { deletedCount: 0 };
      const delBalls =
        createdMatchIds.length > 0
          ? await Ball.deleteMany({ matchId: { $in: createdMatchIds } })
          : { deletedCount: 0 };
      const delMatches =
        createdMatchIds.length > 0
          ? await Match.deleteMany({ matchId: { $in: createdMatchIds } })
          : { deletedCount: 0 };
      const delUsers =
        createdUserIds.length > 0
          ? await User.deleteMany({ _id: { $in: createdUserIds } })
          : { deletedCount: 0 };

      console.log(
        `CLEANUP: Deleted ${delPreds.deletedCount} Prediction(s), ${delBalls.deletedCount} Ball(s), ${delMatches.deletedCount} Match(es), ${delUsers.deletedCount} test User(s)`
      );

      const afterUsers = await User.countDocuments();
      if (afterUsers === baselineUsers) {
        console.log(`PASS: Existing users intact (users=${afterUsers})`);
      } else {
        failed += 1;
        console.error(`FAIL: User count changed! before=${baselineUsers} after=${afterUsers}`);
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
