import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import WebSocket from "ws";

import {
  connectVerifiedTestDB,
  disconnectVerifiedTestDB,
  assertSafeTestMatchId,
} from "./testDbGuard.js";
import app from "../src/app.js";
import User from "../src/models/User.js";
import Match from "../src/models/Match.js";
import Ball from "../src/models/Ball.js";
import MatchCycleArchive from "../src/models/MatchCycleArchive.js";
import Prediction from "../src/models/Prediction.js";
import generateToken from "../src/utils/generateToken.js";
import { resolveBattingOrder } from "../src/utils/matchToss.js";
import { recordDelivery, ensureBallIndexes } from "../src/services/deliveryService.js";
import {
  isInningsComplete,
  startMatch,
  pauseMatch,
  resumeMatch,
  adminCompleteMatch,
  transitionToNextInnings,
  completeMatch,
  startNextCycle,
} from "../src/services/matchLifecycleService.js";
import {
  createPrediction,
  settleOver,
  settleRemainingInningsPredictionsInSession,
  ensurePredictionIndexes,
} from "../src/services/predictionService.js";
import {
  stopAllSimulators,
} from "../src/services/matchSimulator.js";
import {
  initWebSocket,
  closeWebSocket,
  broadcastChatMessage,
  getActiveConnectionCount,
} from "../src/services/websocketService.js";

const RUN_ID = crypto.randomUUID().slice(0, 8);
const makeMatchId = (suffix) => {
  const id = `phase6c4-test-${RUN_ID}-${suffix}`;
  assertSafeTestMatchId(id);
  return id;
};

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
const trackBall = (doc) => { if (doc?._id) trackedIds.balls.add(doc._id.toString()); return doc; };
const trackArchive = (doc) => { if (doc?._id) trackedIds.archives.add(doc._id.toString()); return doc; };
const trackPrediction = (doc) => { if (doc?._id) trackedIds.predictions.add(doc._id.toString()); return doc; };
const trackUser = (doc) => { if (doc?._id) trackedIds.users.add(doc._id.toString()); return doc; };

const deleteTrackedByOne = async (Model, idSet) => {
  let deleted = 0;
  for (const id of idSet) {
    const res = await Model.deleteOne({ _id: id });
    deleted += res.deletedCount || 0;
  }
  return deleted;
};

const createTestUser = async (label, role = "fan") => {
  const hash = await bcrypt.hash("TestPass123!", 4);
  const user = await User.create({
    name: `P6C4 ${label}`,
    email: `p6c4-${RUN_ID}-${label.toLowerCase().replace(/[^a-z0-9]/g, "")}@test.invalid`,
    password: hash,
    role,
  });
  return trackUser(user);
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
    totalOvers: 20,
    ...overrides,
  });
  return trackMatch(doc);
};

const recordAndTrack = async (matchId, delivery, key) => {
  assertSafeTestMatchId(matchId);
  const res = await recordDelivery(matchId, delivery, { idempotencyKey: key });
  trackBall(res.ball);
  return res;
};

const httpRequest = (port, { method, path, headers = {}, body = null }) =>
  new Promise((resolve, reject) => {
    const raw = body !== null ? JSON.stringify(body) : null;
    const reqHeaders = { ...headers };
    if (raw !== null) {
      reqHeaders["Content-Type"] = "application/json";
      reqHeaders["Content-Length"] = Buffer.byteLength(raw);
    }
    const req = http.request(
      { hostname: "127.0.0.1", port, path, method, headers: reqHeaders },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try { json = JSON.parse(text); } catch { /* ignore */ }
          resolve({ status: res.statusCode, headers: res.headers, json, text });
        });
      }
    );
    req.on("error", reject);
    if (raw !== null) req.write(raw);
    req.end();
  });

const openWs = (port, query, headers = { Origin: "http://localhost:5173" }) =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?${query}`, { headers });
    const events = [];
    ws.on("message", (raw) => {
      try { events.push(JSON.parse(raw.toString())); } catch { /* ignore */ }
    });
    ws.once("open", () => resolve({ ws, events }));
    ws.once("unexpected-response", (_req, res) => {
      reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { statusCode: res.statusCode }));
    });
    ws.once("error", reject);
  });

let dbInfo = null;
let server = null;
let port = null;
let adminUser = null;
let fanUser = null;
let adminToken = null;
let fanToken = null;

before(async () => {
  dbInfo = await connectVerifiedTestDB();
  await Promise.all([
    Match.init(),
    ensureBallIndexes(),
    MatchCycleArchive.init(),
    ensurePredictionIndexes(),
    User.init(),
  ]);

  server = http.createServer(app);
  initWebSocket(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = server.address().port;

  adminUser = await createTestUser("Admin", "admin");
  fanUser = await createTestUser("Fan", "fan");
  adminToken = generateToken(adminUser._id);
  fanToken = generateToken(fanUser._id);

  console.log(
    `[Phase6C4] Connected to "${dbInfo.dbName}" (replicaSet: "${dbInfo.setName}", writablePrimary: ${dbInfo.isWritablePrimary}) port=${port} runId=${RUN_ID}`
  );
});

after(async () => {
  stopAllSimulators();
  await closeWebSocket();
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }

  try {
    if (mongoose.connection.readyState === 1 && mongoose.connection.name === "krikbuzz_test") {
      for (const matchId of ownedMatchIds) {
        assertSafeTestMatchId(matchId);
        for (const doc of await MatchCycleArchive.find({ matchId }).select("_id").lean()) trackArchive(doc);
        for (const doc of await Ball.find({ matchId }).select("_id").lean()) trackBall(doc);
        for (const doc of await Prediction.find({ matchId }).select("_id").lean()) trackPrediction(doc);
        for (const doc of await Match.find({ matchId }).select("_id").lean()) trackMatch(doc);
      }

      const dPred = await deleteTrackedByOne(Prediction, trackedIds.predictions);
      const dBall = await deleteTrackedByOne(Ball, trackedIds.balls);
      const dArch = await deleteTrackedByOne(MatchCycleArchive, trackedIds.archives);
      const dMatch = await deleteTrackedByOne(Match, trackedIds.matches);
      const dUser = await deleteTrackedByOne(User, trackedIds.users);
      console.log(
        `[Phase6C4] Cleanup complete (deleteOne only): matches=${dMatch}, balls=${dBall}, archives=${dArch}, predictions=${dPred}, users=${dUser}`
      );
    }
  } finally {
    await disconnectVerifiedTestDB();
  }
});

describe("1. Guard, Delivery Transactions, Overs, Toss & Cycles (Real Atlas)", () => {
  it("verifies Atlas krikbuzz_test replica set and writable primary", () => {
    assert.equal(dbInfo.dbName, "krikbuzz_test");
    assert.ok(dbInfo.setName);
    assert.equal(dbInfo.isWritablePrimary, true);
  });

  it("handles deliveries, extras, wickets, idempotency, and rollback on invalid delivery", async () => {
    const m = await createTestMatch("deliv");
    const r1 = await recordAndTrack(m.matchId, { batterRuns: 4, extras: 0, extraType: "none", isWicket: false, wicketType: null, commentary: "Four" }, `d-${RUN_ID}-1`);
    const r2 = await recordAndTrack(m.matchId, { batterRuns: 0, extras: 1, extraType: "wide", isWicket: false, wicketType: null, commentary: "Wide" }, `d-${RUN_ID}-2`);
    const r3 = await recordAndTrack(m.matchId, { batterRuns: 1, extras: 1, extraType: "no-ball", isWicket: false, wicketType: null, commentary: "No ball" }, `d-${RUN_ID}-3`);
    const r4 = await recordAndTrack(m.matchId, { batterRuns: 0, extras: 0, extraType: "none", isWicket: true, wicketType: "caught", commentary: "Out" }, `d-${RUN_ID}-4`);

    assert.equal(r1.ball.seq, 1);
    assert.equal(r4.ball.seq, 4);
    assert.equal(r4.match.totalRuns, 7);
    assert.equal(r4.match.wickets, 1);
    assert.equal(r4.match.legalBalls, 2); // wide + no-ball excluded
    assert.equal(r4.overs, "0.2");

    // Idempotent retry
    const retry = await recordAndTrack(m.matchId, { batterRuns: 4, extras: 0, extraType: "none", isWicket: false, wicketType: null, commentary: "Four" }, `d-${RUN_ID}-1`);
    assert.equal(retry.replayed, true);
    assert.equal(await Ball.countDocuments({ matchId: m.matchId }), 4);

    // Invalid delivery aborts without partial update
    await assert.rejects(() =>
      recordDelivery(m.matchId, { batterRuns: 2, extras: 1, extraType: "wide", isWicket: false, wicketType: null, commentary: "Bad" }, { idempotencyKey: `d-${RUN_ID}-bad` })
    );
    const after = await Match.findOne({ matchId: m.matchId }).lean();
    assert.equal(after.totalRuns, 7);
    assert.equal(await Ball.countDocuments({ matchId: m.matchId }), 4);
  });

  it("enforces configurable overs (5, 10, 20, 50) and toss resolution", async () => {
    for (const [overs, legal] of [[5, 30], [10, 60], [20, 120], [50, 300]]) {
      assert.equal(isInningsComplete({ totalOvers: overs, wickets: 0, legalBalls: legal - 1 }), false);
      assert.equal(isInningsComplete({ totalOvers: overs, wickets: 0, legalBalls: legal }), true);
    }
    assert.equal(resolveBattingOrder({ teamA: "India", teamB: "Australia", tossWinner: "australia", tossDecision: "bat" }).firstBattingTeam, "Australia");
    assert.equal(resolveBattingOrder({ teamA: "India", teamB: "Australia", tossWinner: "india", tossDecision: "bowl" }).firstBattingTeam, "Australia");
    assert.equal(resolveBattingOrder({ teamA: "India", teamB: "Australia" }).firstBattingTeam, "India");
    assert.throws(() => resolveBattingOrder({ teamA: "India", teamB: "Australia", tossWinner: "England", tossDecision: "bat" }));
    assert.throws(() => resolveBattingOrder({ teamA: "India", teamB: "Australia", tossWinner: "India" }));
  });

  it("handles concurrent start, pause, and cycle rollover with strictly one winner", async () => {
    const m = await createTestMatch("conc", { status: "upcoming" });
    const starts = await Promise.allSettled([startMatch(m.matchId), startMatch(m.matchId)]);
    assert.equal(starts.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(starts.filter((r) => r.status === "rejected" && r.reason.statusCode === 409).length, 1);

    const pauses = await Promise.allSettled([pauseMatch(m.matchId), pauseMatch(m.matchId)]);
    assert.equal(pauses.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(pauses.filter((r) => r.status === "rejected" && r.reason.statusCode === 409).length, 1);

    const resumed = await resumeMatch(m.matchId);
    assert.equal(resumed.status, "live");

    // Cycle rollover race on completed match
    const mc = await createTestMatch("cycle-race", { status: "completed", currentInnings: 2, totalRuns: 80, wickets: 10, legalBalls: 60, firstInningsScore: 100, target: 101 });
    const rolls = await Promise.all([
      startNextCycle(mc.matchId, { expectedCycle: 1 }),
      startNextCycle(mc.matchId, { expectedCycle: 1 }),
    ]);
    assert.equal(rolls.filter((r) => r.cycled).length, 1);
    assert.equal(await MatchCycleArchive.countDocuments({ matchId: mc.matchId }), 1);
  });
});

describe("2. Real Atlas adminCompleteMatch() Atomic Transaction & Rollback", () => {
  it("rolls back match completion when settlement fails, then retries atomically with zero duplicate points", async () => {
    const m = await createTestMatch("tx-adm");
    const u1 = await createTestUser("TxExact");
    const u2 = await createTestUser("TxAdj");

    // Predictions before any ball
    const pExact = trackPrediction(await createPrediction({ matchId: m.matchId, userId: u1._id, innings: 1, over: 0, bucket: "6-10" }));
    const pVoid = trackPrediction(await createPrediction({ matchId: m.matchId, userId: u2._id, innings: 1, over: 1, bucket: "0-5" }));

    // Partial over 0 (2 legal balls, 8 runs -> "6-10")
    await recordAndTrack(m.matchId, { batterRuns: 4, extras: 0, extraType: "none", isWicket: false, wicketType: null, commentary: "Four 1" }, `tx-${RUN_ID}-1`);
    await recordAndTrack(m.matchId, { batterRuns: 4, extras: 0, extraType: "none", isWicket: false, wicketType: null, commentary: "Four 2" }, `tx-${RUN_ID}-2`);

    // 1. Injected failure AFTER Match.findOneAndUpdate inside SAME Atlas transaction
    let injectedOnce = true;
    const broadcasts = [];
    await assert.rejects(
      () =>
        adminCompleteMatch(
          m.matchId,
          { reason: "Rain interruption" },
          {
            broadcastMatchUpdate: (_id, doc) => broadcasts.push(doc.status),
            settleRemainingInningsPredictionsInSession: async (matchId, inn, cycle, session) => {
              if (injectedOnce) {
                injectedOnce = false;
                throw new Error("INJECTED_ATLAS_SETTLEMENT_ERROR");
              }
              return settleRemainingInningsPredictionsInSession(matchId, inn, cycle, session);
            },
          }
        ),
      /INJECTED_ATLAS_SETTLEMENT_ERROR/
    );

    // Verify FULL rollback on Atlas!
    const afterRollback = await Match.findOne({ matchId: m.matchId }).lean();
    assert.equal(afterRollback.status, "live");
    assert.equal(afterRollback.completedAt, null);
    assert.equal((await Prediction.findById(pExact._id).lean()).isSettled, false);
    assert.equal((await Prediction.findById(pExact._id).lean()).points, 0);
    assert.equal(broadcasts.length, 0);

    // 2. Retry succeeds atomically on Atlas!
    const committed = await adminCompleteMatch(
      m.matchId,
      { reason: "Rain interruption" },
      { broadcastMatchUpdate: (_id, doc) => broadcasts.push(doc.status) }
    );
    assert.equal(committed.match.status, "completed");
    assert.equal(committed.match.result, "Rain interruption");
    assert.deepEqual(committed.settledPredictions, { settledCount: 1, voidedCount: 1, oversProcessed: 2 });
    assert.equal((await Prediction.findById(pExact._id).lean()).points, 10);
    assert.equal((await Prediction.findById(pVoid._id).lean()).actualBucket, null);
    assert.equal((await Prediction.findById(pVoid._id).lean()).isSettled, true);
    assert.deepEqual(broadcasts, ["completed"]);

    // 3. Repeat completion rejected (409) and points unchanged
    await assert.rejects(() => adminCompleteMatch(m.matchId), (e) => e?.statusCode === 409);
    assert.equal((await Prediction.findById(pExact._id).lean()).points, 10);

    // 4. Subsequent delivery rejected
    await assert.rejects(
      () => recordDelivery(m.matchId, { batterRuns: 1, extras: 0, extraType: "none", isWicket: false, wicketType: null, commentary: "Late" }, { idempotencyKey: `tx-${RUN_ID}-late` }),
      (e) => e?.code === "MATCH_NOT_LIVE"
    );
  });

  it("enforces concurrent adminCompleteMatch single winner on Atlas", async () => {
    const m = await createTestMatch("conc-done");
    const results = await Promise.allSettled([
      adminCompleteMatch(m.matchId, { reason: "Done 1" }),
      adminCompleteMatch(m.matchId, { reason: "Done 2" }),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(results.filter((r) => r.status === "rejected" && r.reason.statusCode === 409).length, 1);
  });
});

describe("3. Real HTTP Auth, RBAC, Admin APIs, Public APIs & Simulate Endpoint", () => {
  it("enforces 401 unauthenticated, 403 fan, invalid/expired token, and signup role='fan'", async () => {
    // Public signup ignores forged role: "admin"
    const signupEmail = `p6c4-signup-${RUN_ID}@test.invalid`;
    const signupRes = await httpRequest(port, {
      method: "POST",
      path: "/api/auth/signup",
      body: { name: "Signup Fan", email: signupEmail, password: "Password123!", role: "admin" },
    });
    assert.equal(signupRes.status, 201);
    assert.equal(signupRes.json.user.role, "fan");
    trackedIds.users.add(signupRes.json.user.id);

    // Unauthenticated -> 401
    assert.equal((await httpRequest(port, { method: "GET", path: "/api/admin/matches" })).status, 401);
    // Invalid / expired JWT -> 401
    assert.equal((await httpRequest(port, { method: "GET", path: "/api/admin/matches", headers: { Authorization: "Bearer not-a-jwt" } })).status, 401);
    const expired = jwt.sign({ sub: adminUser._id.toString() }, process.env.JWT_SECRET, { expiresIn: -10 });
    assert.equal((await httpRequest(port, { method: "GET", path: "/api/admin/matches", headers: { Authorization: `Bearer ${expired}` } })).status, 401);

    // Fan -> 403 on admin routes & simulate route
    assert.equal((await httpRequest(port, { method: "GET", path: "/api/admin/matches", headers: { Authorization: `Bearer ${fanToken}` } })).status, 403);
    assert.equal((await httpRequest(port, { method: "POST", path: "/api/admin/matches", headers: { Authorization: `Bearer ${fanToken}` }, body: { teamA: "India", teamB: "Australia" } })).status, 403);
    assert.equal((await httpRequest(port, { method: "POST", path: `/api/matches/demo/simulate`, headers: { Authorization: `Bearer ${fanToken}` }, body: { action: "step" } })).status, 403);
  });

  it("handles POST /api/admin/matches, GET admin list/detail, public GET /api/matches, and validation", async () => {
    const authHeader = { Authorization: `Bearer ${adminToken}` };

    // Validation errors -> 400
    assert.equal((await httpRequest(port, { method: "POST", path: "/api/admin/matches", headers: authHeader, body: { teamA: "India", teamB: "india" } })).status, 400);
    assert.equal((await httpRequest(port, { method: "POST", path: "/api/admin/matches", headers: authHeader, body: { teamA: "India", teamB: "Australia", totalOvers: 55 } })).status, 400);
    assert.equal((await httpRequest(port, { method: "POST", path: "/api/admin/matches", headers: authHeader, body: { teamA: "India", teamB: "Australia", tossWinner: "India" } })).status, 400);

    // Valid creation with forged fields -> ignored/overridden server-side
    const createRes = await httpRequest(port, {
      method: "POST",
      path: "/api/admin/matches",
      headers: authHeader,
      body: {
        teamA: "India",
        teamB: "England",
        teamAShort: "IND",
        teamBShort: "ENG",
        totalOvers: 10,
        tossWinner: "england",
        tossDecision: "bat",
        matchId: "demo",
        status: "live",
        totalRuns: 999,
        firstBattingTeam: "India",
      },
    });
    assert.equal(createRes.status, 201);
    const created = createRes.json.match;
    assert.notEqual(created.matchId, "demo");
    assert.equal(created.status, "upcoming");
    assert.equal(created.totalOvers, 10);
    assert.equal(created.totalRuns, 0);
    assert.equal(created.firstBattingTeam, "England");
    assert.equal(created.battingTeam, "England");
    assert.equal(created.createdBy, adminUser._id.toString());
    assert.equal(created.simulator.isRunning, false);
    // Clean up exact generated ID (prefixed m-... so track via _id only!)
    trackedIds.matches.add(created.id);

    // Admin list & details
    const listRes = await httpRequest(port, { method: "GET", path: "/api/admin/matches?status=upcoming&page=1&limit=10", headers: authHeader });
    assert.equal(listRes.status, 200);
    assert.ok(listRes.json.matches.some((m) => m.matchId === created.matchId));
    assert.equal(listRes.text.includes("password"), false);

    const detailRes = await httpRequest(port, { method: "GET", path: `/api/admin/matches/${created.matchId}`, headers: authHeader });
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.json.match.totalOvers, 10);

    // Public GET /api/matches includes created match and excludes createdBy
    const pubRes = await httpRequest(port, { method: "GET", path: "/api/matches" });
    assert.equal(pubRes.status, 200);
    const pubMatch = pubRes.json.matches.find((m) => m.matchId === created.matchId);
    assert.ok(pubMatch);
    assert.equal(pubMatch.createdBy, undefined);

    // Cleanup via deleteOne (no deleteMany)
    await Match.deleteOne({ _id: created.id });
    trackedIds.matches.delete(created.id);
  });

  it("handles real HTTP lifecycle start -> pause -> resume -> complete and mandatory /simulate step/start", async () => {
    const authHeader = { Authorization: `Bearer ${adminToken}` };
    const m = await createTestMatch("http-life", { status: "upcoming", totalOvers: 5 });

    // Non-live simulate rejected (409)
    assert.equal((await httpRequest(port, { method: "POST", path: `/api/matches/${m.matchId}/simulate`, headers: authHeader, body: { action: "step" } })).status, 409);
    // Invalid action -> 400, missing match -> 404
    assert.equal((await httpRequest(port, { method: "POST", path: `/api/matches/${m.matchId}/simulate`, headers: authHeader, body: { action: "invalid" } })).status, 400);
    assert.equal((await httpRequest(port, { method: "POST", path: `/api/matches/phase6c4-missing-${RUN_ID}/simulate`, headers: authHeader, body: { action: "step" } })).status, 404);

    // Start (long 60s interval so zero ticks fire during test, stopped immediately)
    const startRes = await httpRequest(port, { method: "POST", path: `/api/admin/matches/${m.matchId}/start`, headers: authHeader, body: { intervalMs: 60000 } });
    assert.equal(startRes.status, 200);
    assert.equal(startRes.json.match.status, "live");
    assert.equal(startRes.json.simulator.isRunning, true);

    // Duplicate simulate start -> 409
    assert.equal((await httpRequest(port, { method: "POST", path: `/api/matches/${m.matchId}/simulate`, headers: authHeader, body: { action: "start" } })).status, 409);

    // Single step -> 201, persists exactly 1 ball in Atlas, no extra timer
    const stepRes = await httpRequest(port, { method: "POST", path: `/api/matches/${m.matchId}/simulate`, headers: authHeader, body: { action: "step" } });
    assert.equal(stepRes.status, 201);
    assert.equal(stepRes.json.ball.seq, 1);
    trackBall(stepRes.json.ball);

    // Pause -> persists paused, stops simulator
    const pauseRes = await httpRequest(port, { method: "POST", path: `/api/admin/matches/${m.matchId}/pause`, headers: authHeader });
    assert.equal(pauseRes.status, 200);
    assert.equal(pauseRes.json.match.status, "paused");
    assert.equal(pauseRes.json.simulator.isRunning, false);

    // Step while paused -> 409
    assert.equal((await httpRequest(port, { method: "POST", path: `/api/matches/${m.matchId}/simulate`, headers: authHeader, body: { action: "step" } })).status, 409);

    // Resume -> live (60s interval, zero ticks)
    const resumeRes = await httpRequest(port, { method: "POST", path: `/api/admin/matches/${m.matchId}/resume`, headers: authHeader, body: { intervalMs: 60000 } });
    assert.equal(resumeRes.status, 200);
    assert.equal(resumeRes.json.match.status, "live");

    // Complete -> stops sim, persists completed, preserves balls
    const doneRes = await httpRequest(port, { method: "POST", path: `/api/admin/matches/${m.matchId}/complete`, headers: authHeader, body: { reason: "Ended by test" } });
    assert.equal(doneRes.status, 200);
    assert.equal(doneRes.json.match.status, "completed");
    assert.equal(doneRes.json.match.result, "Ended by test");
    assert.equal(doneRes.json.simulator.isRunning, false);
    assert.equal(await Ball.countDocuments({ matchId: m.matchId }), 1);

    // Completed match cannot restart or simulate
    assert.equal((await httpRequest(port, { method: "POST", path: `/api/admin/matches/${m.matchId}/resume`, headers: authHeader })).status, 409);
    assert.equal((await httpRequest(port, { method: "POST", path: `/api/matches/${m.matchId}/simulate`, headers: authHeader, body: { action: "step" } })).status, 409);
  });
});

describe("4. Real WebSocket E2E Replay, Live Step, Lifecycle & Security (Atlas)", () => {
  it("isolates match events, replays cycle-aware seqs, reconnects cleanly, and enforces origin/payload caps", async () => {
    const authHeader = { Authorization: `Bearer ${adminToken}` };
    const mA = await createTestMatch("ws-a");
    const mB = await createTestMatch("ws-b");

    // Seed 2 deliveries on mA
    await recordAndTrack(mA.matchId, { batterRuns: 1, extras: 0, extraType: "none", isWicket: false, wicketType: null, commentary: "A1" }, `wsa-${RUN_ID}-1`);
    await recordAndTrack(mA.matchId, { batterRuns: 4, extras: 0, extraType: "none", isWicket: false, wicketType: null, commentary: "A2" }, `wsa-${RUN_ID}-2`);

    const clientA = await openWs(port, `matchId=${mA.matchId}&since=0`);
    const clientB = await openWs(port, `matchId=${mB.matchId}&since=0`);
    await new Promise((r) => setTimeout(r, 350));

    // Initial replay on A gets [1, 2]; B gets []
    assert.deepEqual(clientA.events.filter((e) => e.type === "ball").map((e) => e.seq), [1, 2]);
    assert.deepEqual(clientB.events.filter((e) => e.type === "ball"), []);

    // Live HTTP step on A -> broadcasts ball seq=3 to A ONLY (never B)
    const stepRes = await httpRequest(port, { method: "POST", path: `/api/matches/${mA.matchId}/simulate`, headers: authHeader, body: { action: "step" } });
    assert.equal(stepRes.status, 201);
    trackBall(stepRes.json.ball);
    await new Promise((r) => setTimeout(r, 200));

    assert.deepEqual(clientA.events.filter((e) => e.type === "ball").map((e) => e.seq), [1, 2, 3]);
    assert.equal(clientB.events.filter((e) => e.type === "ball").length, 0);

    // Safe chat broadcast on A -> A only (zero Gemini call)
    broadcastChatMessage(mA.matchId, { id: "chat-1", matchId: mA.matchId, text: "Great shot!", user: { name: "Fan" }, createdAt: new Date().toISOString() });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(clientA.events.filter((e) => e.type === "chat").length, 1);
    assert.equal(clientB.events.filter((e) => e.type === "chat").length, 0);

    // Pause A -> match_update delivered to A ONLY
    await httpRequest(port, { method: "POST", path: `/api/admin/matches/${mA.matchId}/pause`, headers: authHeader });
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(clientA.events.some((e) => e.type === "match_update" && e.data.status === "paused"));
    assert.equal(clientB.events.filter((e) => e.type === "match_update").length, 0);

    // Disconnect & reconnect with since=2 -> receives strictly [3] (zero duplicates)
    await new Promise((r) => { clientA.ws.once("close", r); clientA.ws.close(); });
    const reconnected = await openWs(port, `matchId=${mA.matchId}&since=2`);
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(reconnected.events.filter((e) => e.type === "ball").map((e) => e.seq), [3]);

    // Origin validation (403)
    await assert.rejects(
      () => openWs(port, `matchId=${mA.matchId}&since=0`, { Origin: "https://evil.example" }),
      (e) => e?.statusCode === 403
    );

    // Oversized payload (>4KB -> 1009)
    const closeCode = await new Promise((resolve) => {
      reconnected.ws.once("close", resolve);
      reconnected.ws.send(JSON.stringify({ type: "ping", pad: "x".repeat(5000) }));
    });
    assert.equal(closeCode, 1009);

    await new Promise((r) => { clientB.ws.once("close", r); clientB.ws.close(); });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(getActiveConnectionCount(), 0);
  });
});
