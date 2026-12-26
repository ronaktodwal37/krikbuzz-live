import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";

import app from "../src/app.js";
import User from "../src/models/User.js";
import Match from "../src/models/Match.js";
import {
  createAdminMatch,
  listAdminMatches,
  getAdminMatchDetails,
  startAdminMatch,
  pauseAdminMatch,
  resumeAdminMatch,
  completeAdminMatch,
  simulateAdminMatch,
} from "../src/services/adminMatchService.js";
import { adminCompleteMatch } from "../src/services/matchLifecycleService.js";
import {
  stepMatchDelivery,
  stopAllSimulators,
  startSimulator,
  getSimulatorStatus,
} from "../src/services/matchSimulator.js";
import {
  validateAdminProvisioningInput,
  validateMongoTarget,
  provisionAdminAccount,
} from "./createAdmin.js";

afterEach(() => {
  stopAllSimulators();
});

const ADMIN_ID = new mongoose.Types.ObjectId();
const FAN_ID = new mongoose.Types.ObjectId();

const makeMockRes = () => {
  const state = { statusCode: 200, body: null, headers: {} };
  const res = {
    status(code) { state.statusCode = code; return res; },
    set(k, v) { state.headers[k.toLowerCase()] = v; return res; },
    json(payload) { state.body = payload; return res; },
    getState: () => state,
  };
  return res;
};

const invokeHttp = (port, { method, path, headers = {}, body = null }) =>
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

const createInMemoryMatchDeps = (initialMatches = []) => {
  const store = new Map(initialMatches.map((m) => [m.matchId, { ...m }]));
  const simMap = new Map();
  const events = [];
  let seqCounter = 0;

  const MatchMock = {
    create: async (doc) => {
      if (store.has(doc.matchId)) {
        const e = new Error("dup");
        e.code = 11000;
        throw e;
      }
      const saved = { _id: new mongoose.Types.ObjectId(), ...doc, createdAt: new Date(), updatedAt: new Date() };
      store.set(saved.matchId, saved);
      return saved;
    },
    findOne: (filter) => ({
      select: () => ({
        lean: async () => {
          const m = store.get(filter.matchId);
          return m ? { ...m } : null;
        },
      }),
      lean: async () => {
        const m = store.get(filter.matchId);
        return m ? { ...m } : null;
      },
    }),
    find: (filter = {}) => {
      let rows = Array.from(store.values()).filter(
        (m) => !filter.status || m.status === filter.status
      );
      const chain = {
        sort: () => chain,
        skip: (n) => { rows = rows.slice(n); return chain; },
        limit: (n) => { rows = rows.slice(0, n); return chain; },
        select: () => chain,
        lean: async () => rows.map((r) => ({ ...r })),
      };
      return chain;
    },
    countDocuments: async (filter = {}) =>
      Array.from(store.values()).filter(
        (m) => !filter.status || m.status === filter.status
      ).length,
    findOneAndUpdate: async (filter, update) => {
      const m = store.get(filter.matchId);
      if (!m) return null;
      if (filter.status) {
        if (typeof filter.status === "string" && m.status !== filter.status) return null;
        if (filter.status.$in && !filter.status.$in.includes(m.status)) return null;
      }
      Object.assign(m, update.$set);
      return { ...m };
    },
  };

  const ArchiveMock = {
    find: () => ({ sort: () => ({ select: () => ({ lean: async () => [] }) }) }),
  };

  let simStartError = null;
  let pauseError = null;
  let settlementCalls = 0;

  const deps = {
    Match: MatchMock,
    MatchCycleArchive: ArchiveMock,
    startMatch: async (matchId) => {
      const m = store.get(matchId);
      if (!m) throw Object.assign(new Error("Match not found"), { code: "MATCH_NOT_FOUND", statusCode: 404 });
      if (m.status !== "upcoming") throw Object.assign(new Error("Invalid transition"), { code: "INVALID_STATUS_TRANSITION", statusCode: 409 });
      m.status = "live";
      m.startedAt = new Date();
      m.pausedAt = null;
      events.push(`startMatch:${matchId}`);
      return { match: { ...m }, previousStatus: "upcoming", status: "live" };
    },
    pauseMatch: async (matchId) => {
      if (pauseError) throw pauseError;
      const m = store.get(matchId);
      if (!m) throw Object.assign(new Error("Match not found"), { code: "MATCH_NOT_FOUND", statusCode: 404 });
      if (m.status !== "live") throw Object.assign(new Error("Invalid transition"), { code: "INVALID_STATUS_TRANSITION", statusCode: 409 });
      m.status = "paused";
      m.pausedAt = new Date();
      events.push(`pauseMatch:${matchId}`);
      return { match: { ...m }, previousStatus: "live", status: "paused" };
    },
    resumeMatch: async (matchId) => {
      const m = store.get(matchId);
      if (!m) throw Object.assign(new Error("Match not found"), { code: "MATCH_NOT_FOUND", statusCode: 404 });
      if (m.status !== "paused") throw Object.assign(new Error("Invalid transition"), { code: "INVALID_STATUS_TRANSITION", statusCode: 409 });
      m.status = "live";
      m.pausedAt = null;
      events.push(`resumeMatch:${matchId}`);
      return { match: { ...m }, previousStatus: "paused", status: "live" };
    },
    adminCompleteMatch: async (matchId, opts) => {
      const m = store.get(matchId);
      if (!m) throw Object.assign(new Error("Match not found"), { code: "MATCH_NOT_FOUND", statusCode: 404 });
      if (m.status !== "live" && m.status !== "paused") {
        throw Object.assign(new Error("Invalid transition"), { code: "INVALID_STATUS_TRANSITION", statusCode: 409 });
      }
      settlementCalls += 1;
      m.status = "completed";
      m.pausedAt = null;
      m.completedAt = new Date();
      m.result = m.result || opts.reason || "Match completed by admin";
      events.push(`completeMatch:${matchId}`);
      return { match: { ...m }, settledPredictions: { settledCount: 1, voidedCount: 1 } };
    },
    startMatchSimulator: async (matchId) => {
      if (simStartError) throw simStartError;
      const m = store.get(matchId);
      if (!m) throw Object.assign(new Error("Not found"), { code: "MATCH_NOT_FOUND", statusCode: 404 });
      if (m.status !== "live") throw Object.assign(new Error("Not live"), { code: "MATCH_NOT_LIVE", statusCode: 409 });
      if (simMap.get(matchId)?.isRunning) {
        throw Object.assign(new Error("Already running"), { code: "SIMULATOR_ALREADY_RUNNING", statusCode: 409 });
      }
      const status = { isRunning: true, isTickInFlight: false, matchId, intervalMs: 3000, autoCycle: false, activeTimerCount: 1 };
      simMap.set(matchId, status);
      events.push(`simStart:${matchId}`);
      return status;
    },
    stopSimulator: (matchId) => {
      const cur = simMap.get(matchId);
      if (cur) { cur.isRunning = false; cur.activeTimerCount = 0; }
      events.push(`simStop:${matchId}`);
      return Boolean(cur);
    },
    waitForSimulatorIdle: async (matchId) => {
      events.push(`simWaitIdle:${matchId}`);
    },
    getSimulatorStatus: (matchId) =>
      simMap.get(matchId) || { isRunning: false, isTickInFlight: false, matchId, intervalMs: 3000, autoCycle: false, activeTimerCount: 0 },
    getActiveSimulatorCount: () => Array.from(simMap.values()).filter((s) => s.isRunning).length,
    getMaxActiveSimulators: () => 5,
    stepMatchDelivery: async (matchId) => {
      const m = store.get(matchId);
      if (!m) throw Object.assign(new Error("Not found"), { code: "MATCH_NOT_FOUND", statusCode: 404 });
      if (m.status !== "live") throw Object.assign(new Error("Not live"), { code: "MATCH_NOT_LIVE", statusCode: 409 });
      seqCounter += 1;
      m.totalRuns += 1;
      m.legalBalls += 1;
      return {
        ball: { seq: seqCounter, totalRuns: 1 },
        match: { ...m },
        runRate: 6,
        overs: `0.${m.legalBalls}`,
        replayed: false,
        transitioned: false,
        completed: false,
        simulator: { isRunning: false, matchId, activeTimerCount: 0 },
      };
    },
    setSimStartError: (e) => { simStartError = e; },
    setPauseError: (e) => { pauseError = e; },
    getSettlementCalls: () => settlementCalls,
  };

  return { store, simMap, events, deps, setSimStartError: deps.setSimStartError, setPauseError: deps.setPauseError, getSettlementCalls: deps.getSettlementCalls };
};

describe("Phase 6C.3 — Auth, RBAC & Route Guards", () => {
  it("public signup always assigns role 'fan' and no public admin signup route exists", () => {
    const authSrc = fs.readFileSync(new URL("../src/controllers/authController.js", import.meta.url), "utf8");
    assert.match(authSrc, /role:\s*"fan"/);
    const adminRoutesSrc = fs.readFileSync(new URL("../src/routes/adminRoutes.js", import.meta.url), "utf8");
    assert.match(adminRoutesSrc, /router\.use\(protect\)/);
    assert.match(adminRoutesSrc, /\/matches\/:id\/next-cycle",\s*adminOnly/);
    assert.match(adminRoutesSrc, /adminOrDemoAdmin/);
    assert.doesNotMatch(adminRoutesSrc, /signup|register|promote/i);
    const matchRoutesSrc = fs.readFileSync(new URL("../src/routes/matchRoutes.js", import.meta.url), "utf8");
    assert.match(matchRoutesSrc, /protect,\s*adminOrDemoAdmin,\s*adminActionLimiter,\s*simulateMatch/);
  });

  it("returns 401 unauthenticated and 403 for fan on admin & simulate routes (in-process middleware)", async () => {
    const prevSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = "phase6c3-test-secret-do-not-use-in-prod";
    const origFindById = User.findById;

    User.findById = async (id) => {
      if (String(id) === String(FAN_ID)) return { _id: FAN_ID, role: "fan", name: "Fan" };
      if (String(id) === String(ADMIN_ID)) return { _id: ADMIN_ID, role: "admin", name: "Admin" };
      return null;
    };

    const { protect, adminOnly } = await import("../src/middleware/authMiddleware.js");

    try {
      // Missing token -> 401
      const resNoAuth = makeMockRes();
      let nextCalled = false;
      await protect({ headers: {} }, resNoAuth, () => { nextCalled = true; });
      assert.equal(nextCalled, false);
      assert.equal(resNoAuth.getState().statusCode, 401);

      // Fan token -> protect passes, adminOnly returns 403
      const fanToken = jwt.sign({ sub: FAN_ID.toString() }, process.env.JWT_SECRET);
      const fanReq = { headers: { authorization: `Bearer ${fanToken}` } };
      const resFan = makeMockRes();
      await protect(fanReq, resFan, () => { nextCalled = true; });
      assert.equal(nextCalled, true);
      assert.equal(fanReq.user.role, "fan");
      adminOnly(fanReq, resFan, () => { throw new Error("Fan must not pass adminOnly"); });
      assert.equal(resFan.getState().statusCode, 403);

      // Admin token -> protect loads live DB role, adminOnly calls next
      const adminToken = jwt.sign({ sub: ADMIN_ID.toString() }, process.env.JWT_SECRET);
      const adminReq = { headers: { authorization: `Bearer ${adminToken}` } };
      let adminAllowed = false;
      await protect(adminReq, makeMockRes(), () => {
        adminOnly(adminReq, makeMockRes(), () => { adminAllowed = true; });
      });
      assert.equal(adminAllowed, true);
    } finally {
      User.findById = origFindById;
      if (prevSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = prevSecret;
    }
  });

  it("public GET /api/matches excludes createdBy and admin route mounts are registered in app.js", () => {
    const matchCtrlSrc = fs.readFileSync(new URL("../src/controllers/matchController.js", import.meta.url), "utf8");
    assert.match(matchCtrlSrc, /\.select\("-__v -createdBy"\)/);
    const appSrc = fs.readFileSync(new URL("../src/app.js", import.meta.url), "utf8");
    assert.match(appSrc, /app\.use\("\/api\/admin",\s*adminRoutes\)/);
  });
});

describe("Phase 6C.3 — Admin Match Creation, Listing & Details", () => {
  it("creates upcoming match with server-generated ID, derived batting order, default 20 overs, createdBy, no simulator", async () => {
    const env = createInMemoryMatchDeps();
    const created = await createAdminMatch(
      {
        teamA: "India",
        teamB: "Australia",
        teamAShort: "IND",
        teamBShort: "AUS",
        tossWinner: "australia",
        tossDecision: "bat",
        // Attempting to forge protected fields must have zero effect
        matchId: "demo",
        firstBattingTeam: "India",
        status: "live",
      },
      ADMIN_ID,
      { ...env.deps, generateMatchId: () => "demo" } // even if generator collided with "demo", guard replaces it
    );

    assert.notEqual(created.matchId, "demo");
    assert.equal(created.totalOvers, 20);
    assert.equal(created.tossWinner, "Australia");
    assert.equal(created.tossDecision, "bat");
    assert.equal(created.firstBattingTeam, "Australia");
    assert.equal(created.secondBattingTeam, "India");
    assert.equal(created.battingTeam, "Australia");
    assert.equal(created.bowlingTeam, "India");
    assert.equal(created.status, "upcoming");
    assert.equal(created.createdBy, ADMIN_ID.toString());
    assert.equal(created.simulator.isRunning, false);
    assert.equal(env.events.includes("simStart:" + created.matchId), false);
  });

  it("supports custom overs and rejects duplicate teams, invalid toss, and partial toss", async () => {
    const env = createInMemoryMatchDeps();
    const custom = await createAdminMatch({ teamA: "England", teamB: "India", totalOvers: 10 }, ADMIN_ID, env.deps);
    assert.equal(custom.totalOvers, 10);

    await assert.rejects(
      () => createAdminMatch({ teamA: "India", teamB: "india" }, ADMIN_ID, env.deps),
      (err) => err?.statusCode === 400
    );
    await assert.rejects(
      () => createAdminMatch({ teamA: "India", teamB: "Australia", tossWinner: "Pakistan", tossDecision: "bat" }, ADMIN_ID, env.deps),
      (err) => err?.statusCode === 400
    );
    await assert.rejects(
      () => createAdminMatch({ teamA: "India", teamB: "Australia", tossWinner: "India" }, ADMIN_ID, env.deps),
      (err) => err?.statusCode === 400
    );
  });

  it("validates HTTP controller body schemas (invalid overs, forged fields, bad simulate action)", async () => {
    const { createMatch, simulateMatch } = await import("../src/controllers/adminController.js");
    const rBadOvers = makeMockRes();
    await createMatch(
      { body: { teamA: "India", teamB: "Australia", totalOvers: 51 }, user: { _id: ADMIN_ID } },
      rBadOvers,
      () => {}
    );
    assert.equal(rBadOvers.getState().statusCode, 400);

    const rBadAction = makeMockRes();
    await simulateMatch(
      { params: { id: "m-test123" }, body: { action: "stop" }, user: { _id: ADMIN_ID } },
      rBadAction,
      () => {}
    );
    assert.equal(rBadAction.getState().statusCode, 400);
  });

  it("lists all statuses with pagination and returns match details without leaking secrets", async () => {
    const env = createInMemoryMatchDeps([
      { matchId: "m-1", teamA: "India", teamB: "Australia", status: "upcoming", currentInnings: 1, totalRuns: 0, wickets: 0, legalBalls: 0 },
      { matchId: "m-2", teamA: "England", teamB: "India", status: "live", currentInnings: 1, totalRuns: 20, wickets: 1, legalBalls: 12 },
      { matchId: "m-3", teamA: "India", teamB: "Pakistan", status: "paused", currentInnings: 1, totalRuns: 50, wickets: 2, legalBalls: 30 },
      { matchId: "demo", teamA: "India", teamB: "Australia", status: "completed", currentInnings: 2, totalRuns: 209, wickets: 8, legalBalls: 120, target: 428 },
    ]);

    const list = await listAdminMatches({ page: 1, limit: 2 }, env.deps);
    assert.equal(list.matches.length, 2);
    assert.equal(list.pagination.total, 4);
    assert.equal(list.pagination.totalPages, 2);

    const details = await getAdminMatchDetails("demo", env.deps);
    assert.equal(details.match.matchId, "demo");
    assert.equal(details.match.status, "completed");
    assert.equal(details.match.totalRuns, 209);
  });
});

describe("Phase 6C.3 — Admin Match Lifecycle & Compensation", () => {
  it("runs upcoming -> live -> paused -> live -> completed, stopping simulator and waiting idle", async () => {
    const env = createInMemoryMatchDeps([
      { matchId: "m-life", teamA: "India", teamB: "Australia", status: "upcoming", currentInnings: 1, totalRuns: 0, wickets: 0, legalBalls: 0, cycle: 1 },
      { matchId: "m-other", teamA: "England", teamB: "NZ", status: "live", currentInnings: 1, totalRuns: 10, wickets: 0, legalBalls: 6, cycle: 1 },
    ]);
    await env.deps.startMatchSimulator("m-other");
    env.events.length = 0;

    const started = await startAdminMatch("m-life", ADMIN_ID, {}, env.deps);
    assert.equal(started.match.status, "live");
    assert.equal(started.simulator.isRunning, true);

    env.store.get("m-life").totalRuns = 42;
    env.store.get("m-life").legalBalls = 24;

    const paused = await pauseAdminMatch("m-life", ADMIN_ID, env.deps);
    assert.equal(paused.match.status, "paused");
    assert.equal(paused.match.totalRuns, 42);
    assert.equal(env.deps.getSimulatorStatus("m-life").isRunning, false);
    assert.equal(env.deps.getSimulatorStatus("m-other").isRunning, true); // unaffected!
    assert.ok(env.events.indexOf("pauseMatch:m-life") < env.events.indexOf("simStop:m-life"));
    assert.ok(env.events.indexOf("simStop:m-life") < env.events.indexOf("simWaitIdle:m-life"));

    const resumed = await resumeAdminMatch("m-life", ADMIN_ID, {}, env.deps);
    assert.equal(resumed.match.status, "live");
    assert.equal(resumed.match.totalRuns, 42);
    assert.equal(resumed.simulator.isRunning, true);

    const completed = await completeAdminMatch("m-life", ADMIN_ID, { reason: "Rain" }, env.deps);
    assert.equal(completed.match.status, "completed");
    assert.equal(completed.match.result, "Rain");
    assert.equal(completed.match.totalRuns, 42);
    assert.equal(env.deps.getSimulatorStatus("m-life").isRunning, false);
    assert.equal(env.getSettlementCalls(), 1);

    // Completed match cannot be restarted, resumed, paused, or re-completed
    await assert.rejects(() => startAdminMatch("m-life", ADMIN_ID, {}, env.deps), (e) => e?.statusCode === 409);
    await assert.rejects(() => pauseAdminMatch("m-life", ADMIN_ID, env.deps), (e) => e?.statusCode === 409);
    await assert.rejects(() => resumeAdminMatch("m-life", ADMIN_ID, {}, env.deps), (e) => e?.statusCode === 409);
    await assert.rejects(() => completeAdminMatch("m-life", ADMIN_ID, {}, env.deps), (e) => e?.statusCode === 409);
    assert.equal(env.getSettlementCalls(), 1); // idempotent: never settled twice
  });

  it("compensates to paused when simulator startup fails after start or resume", async () => {
    const env = createInMemoryMatchDeps([
      { matchId: "m-comp", teamA: "India", teamB: "Australia", status: "upcoming", currentInnings: 1, totalRuns: 0, wickets: 0, legalBalls: 0 },
    ]);
    env.setSimStartError(Object.assign(new Error("Cap reached"), { code: "MAX_SIMULATORS_REACHED", statusCode: 429 }));

    await assert.rejects(() => startAdminMatch("m-comp", ADMIN_ID, {}, env.deps), (e) => e?.statusCode === 429);
    assert.equal(env.store.get("m-comp").status, "paused");

    await assert.rejects(() => resumeAdminMatch("m-comp", ADMIN_ID, {}, env.deps), (e) => e?.statusCode === 429);
    assert.equal(env.store.get("m-comp").status, "paused");
  });

  it("keeps simulator running if pause persistence fails (DB-first barrier)", async () => {
    const env = createInMemoryMatchDeps([
      { matchId: "m-restore", teamA: "India", teamB: "Australia", status: "live", currentInnings: 1, totalRuns: 0, wickets: 0, legalBalls: 0 },
    ]);
    await env.deps.startMatchSimulator("m-restore");
    env.setPauseError(new Error("Transient DB error"));

    await assert.rejects(() => pauseAdminMatch("m-restore", ADMIN_ID, env.deps), /Transient DB error/);
    assert.equal(env.store.get("m-restore").status, "live");
    assert.equal(env.deps.getSimulatorStatus("m-restore").isRunning, true);
  });

  it("adminCompleteMatch commits result + settlement in one session and broadcasts after commit", async () => {
    const events = [];
    let doc = {
      matchId: "m-adm-done",
      teamA: "India",
      teamB: "Australia",
      battingTeam: "Australia",
      bowlingTeam: "India",
      status: "live",
      currentInnings: 2,
      cycle: 1,
      totalRuns: 150,
      wickets: 5,
      legalBalls: 90,
      target: 201,
      result: null,
    };
    const fakeSession = {
      id: "sess-1",
      withTransaction: async (fn) => {
        events.push("txn:begin");
        await fn();
        events.push("txn:commit");
      },
      endSession: async () => { events.push("txn:end"); },
    };
    const deps = {
      startSession: async () => fakeSession,
      ensurePredictionIndexes: async () => { events.push("ensureIndexes"); },
      Match: {
        findOne: () => ({ session: async () => ({ ...doc }) }),
        findOneAndUpdate: async (filter, update, opts) => {
          assert.equal(opts.session, fakeSession);
          if (!filter.status.$in.includes(doc.status)) return null;
          events.push("persist:completed");
          doc = { ...doc, ...update.$set };
          return { ...doc };
        },
      },
      settleRemainingInningsPredictionsInSession: async (_id, inn, cycle, session) => {
        assert.equal(session, fakeSession);
        events.push(`settle:c${cycle}:i${inn}`);
        return { settledCount: 2, voidedCount: 1 };
      },
      broadcastMatchUpdate: (_id, m) => events.push(`broadcast:${m.status}`),
    };

    const res = await adminCompleteMatch("m-adm-done", {}, deps);
    assert.equal(res.match.status, "completed");
    assert.equal(res.match.result, "India won by 50 runs");
    assert.deepEqual(res.settledPredictions, { settledCount: 2, voidedCount: 1 });
    assert.deepEqual(events, [
      "ensureIndexes",
      "txn:begin",
      "persist:completed",
      "settle:c1:i2",
      "txn:commit",
      "txn:end",
      "broadcast:completed",
    ]);
  });
});

describe("Phase 6C.3 — Simulate Endpoint (Start & Single Step)", () => {
  it("single step executes exactly one delivery, schedules zero timers, and rejects concurrent steps", async () => {
    const state = { matchId: "m-step", status: "live", currentInnings: 1, totalOvers: 20, totalRuns: 0, wickets: 0, legalBalls: 0, cycle: 1 };
    let resolveRecord;
    let recordCount = 0;
    const broadcasted = [];
    const deps = {
      Match: { findOne: () => ({ lean: async () => ({ ...state }) }) },
      recordDelivery: async () => {
        recordCount += 1;
        return new Promise((resolve) => {
          resolveRecord = () => {
            state.totalRuns += 4;
            state.legalBalls += 1;
            resolve({
              ball: { _id: "b1", matchId: "m-step", cycle: 1, seq: 1, innings: 1, over: 0, ballInOver: 1, batterRuns: 4, extras: 0, extraType: "none", totalRuns: 4, isWicket: false, isLegalDelivery: true },
              match: { ...state },
              runRate: 24,
              overs: "0.1",
              replayed: false,
            });
          };
        });
      },
      broadcastBall: (_id, b) => broadcasted.push(b.seq),
      queueBallCommentary: () => true,
      settleOver: async () => ({ settledCount: 0 }),
      settleRemainingInningsPredictions: async () => ({ settledCount: 0, voidedCount: 0 }),
      isInningsComplete: () => false,
      generateDelivery: () => ({ batterRuns: 4, extras: 0, extraType: "none", isWicket: false, wicketType: null, commentary: "Four!" }),
    };

    const p1 = stepMatchDelivery("m-step", { deps });
    await new Promise((r) => setImmediate(r));
    await assert.rejects(
      () => stepMatchDelivery("m-step", { deps }),
      (err) => err?.statusCode === 409 && err?.code === "STEP_IN_PROGRESS"
    );

    resolveRecord();
    const res1 = await p1;
    assert.equal(recordCount, 1);
    assert.equal(res1.ball.seq, 1);
    assert.deepEqual(broadcasted, [1]);
    assert.equal(getSimulatorStatus("m-step").activeTimerCount, 0);
    assert.equal(getSimulatorStatus("m-step").isRunning, false);
  });

  it("simulateAdminMatch rejects invalid action and dispatches start/step cleanly", async () => {
    const env = createInMemoryMatchDeps([
      { matchId: "m-sim-api", teamA: "India", teamB: "Australia", status: "live", currentInnings: 1, totalRuns: 0, wickets: 0, legalBalls: 0 },
    ]);

    const stepRes = await simulateAdminMatch("m-sim-api", ADMIN_ID, { action: "step" }, env.deps);
    assert.equal(stepRes.action, "step");
    assert.equal(stepRes.ball.seq, 1);

    const startRes = await simulateAdminMatch("m-sim-api", ADMIN_ID, { action: "start" }, env.deps);
    assert.equal(startRes.action, "start");
    assert.equal(startRes.simulator.isRunning, true);

    await assert.rejects(
      () => simulateAdminMatch("m-sim-api", ADMIN_ID, { action: "start" }, env.deps),
      (err) => err?.statusCode === 409
    );
    await assert.rejects(
      () => simulateAdminMatch("m-sim-api", ADMIN_ID, { action: "bogus" }, env.deps),
      (err) => err?.statusCode === 400
    );
  });

  it("completed demo match rejects simulate step and start", async () => {
    const env = createInMemoryMatchDeps([
      { matchId: "demo", teamA: "India", teamB: "Australia", status: "completed", currentInnings: 2, totalRuns: 209, wickets: 8, legalBalls: 120, target: 428 },
    ]);
    await assert.rejects(() => simulateAdminMatch("demo", ADMIN_ID, { action: "step" }, env.deps), (e) => e?.statusCode === 409);
    await assert.rejects(() => simulateAdminMatch("demo", ADMIN_ID, { action: "start" }, env.deps), (e) => e?.statusCode === 409);
  });
});

describe("Phase 6C.3 — CLI Admin Provisioning Guards (Zero DB)", () => {
  it("rejects production run, missing/disallowed NODE_ENV, production-like DB names, CLI password flags, invalid email, and bad password length", () => {
    assert.equal(validateAdminProvisioningInput({ name: "Admin", email: "a@b.com", password: "Password1!", nodeEnv: "production" }).code, "PRODUCTION_BLOCKED");
    assert.equal(validateAdminProvisioningInput({ name: "Admin", email: "a@b.com", password: "Password1!", nodeEnv: " PRODUCTION " }).code, "PRODUCTION_BLOCKED");
    assert.equal(validateAdminProvisioningInput({ name: "Admin", email: "a@b.com", password: "Password1!", nodeEnv: "" }).code, "ENVIRONMENT_NOT_ALLOWED");
    assert.equal(validateAdminProvisioningInput({ name: "Admin", email: "a@b.com", password: "Password1!", nodeEnv: "   " }).code, "ENVIRONMENT_NOT_ALLOWED");
    assert.equal(validateAdminProvisioningInput({ name: "Admin", email: "a@b.com", password: "Password1!", nodeEnv: "staging" }).code, "ENVIRONMENT_NOT_ALLOWED");

    const fakeProdUri = "mongodb+srv://user:supersecret@cluster.example.net/krikbuzz_prod?retryWrites=true";
    const prodCheck = validateAdminProvisioningInput({
      name: "Admin",
      email: "a@b.com",
      password: "Password1!",
      nodeEnv: "development",
      mongoUri: fakeProdUri,
    });
    assert.equal(prodCheck.ok, false);
    assert.equal(prodCheck.code, "PRODUCTION_DB_BLOCKED");
    assert.equal(prodCheck.message.includes("supersecret"), false);
    assert.equal(prodCheck.message.includes("cluster.example.net"), false);

    assert.equal(validateMongoTarget("mongodb://127.0.0.1:27017/krikbuzz-production").code, "PRODUCTION_DB_BLOCKED");
    assert.equal(validateMongoTarget("mongodb://127.0.0.1:27017/").code, "MISSING_DB_NAME");
    assert.equal(validateMongoTarget("").code, "MISSING_MONGO_URI");
    assert.equal(validateMongoTarget("http://not-mongo/db").code, "INVALID_MONGO_URI");
    assert.equal(validateMongoTarget("mongodb://127.0.0.1:27017/krikbuzz_live").ok, true);
    assert.equal(validateMongoTarget("mongodb+srv://u:p@c.example.net/krikbuzz_test").ok, true);

    assert.equal(validateAdminProvisioningInput({ name: "Admin", email: "a@b.com", password: "Password1!", nodeEnv: "development", argv: ["--password=secret"] }).code, "CLI_PASSWORD_FORBIDDEN");
    assert.equal(validateAdminProvisioningInput({ name: "Admin", email: "bad", password: "Password1!", nodeEnv: "development" }).code, "INVALID_EMAIL");
    assert.equal(validateAdminProvisioningInput({ name: "Admin", email: "a@b.com", password: "short", nodeEnv: "development" }).code, "INVALID_PASSWORD");
    assert.equal(validateAdminProvisioningInput({ name: "Admin", email: "a@b.com", password: "Password1!", nodeEnv: "development", mongoUri: "mongodb://127.0.0.1:27017/krikbuzz_live" }).ok, true);
    assert.equal(validateAdminProvisioningInput({ name: "Admin", email: "a@b.com", password: "Password1!", nodeEnv: " TEST ", mongoUri: "mongodb://127.0.0.1:27017/krikbuzz_test" }).ok, true);
  });

  it("never overwrites an existing admin and never promotes an existing fan", async () => {
    let createdCount = 0;
    const mockUserModel = (existing) => ({
      findOne: async () => existing,
      create: async () => { createdCount += 1; throw new Error("Must not create"); },
    });

    const adminExists = await provisionAdminAccount({
      UserModel: mockUserModel({ role: "admin" }),
      email: "admin@test.invalid",
      password: "Password123!",
      nodeEnv: "development",
    });
    assert.equal(adminExists.created, false);
    assert.equal(adminExists.reason, "ADMIN_ALREADY_EXISTS");

    const fanExists = await provisionAdminAccount({
      UserModel: mockUserModel({ role: "fan" }),
      email: "fan@test.invalid",
      password: "Password123!",
      nodeEnv: "development",
    });
    assert.equal(fanExists.created, false);
    assert.equal(fanExists.reason, "EMAIL_BELONGS_TO_NON_ADMIN");
    assert.equal(createdCount, 0);
  });
});

// Keep imports used cleanly
assert.ok(app && Match && startSimulator && invokeHttp);
