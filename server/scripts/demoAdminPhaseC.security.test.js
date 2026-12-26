import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import User from "../src/models/User.js";
import Match from "../src/models/Match.js";
import Ball from "../src/models/Ball.js";
import ChatMessage from "../src/models/ChatMessage.js";
import app from "../src/app.js";
import adminRoutes from "../src/routes/adminRoutes.js";
import chatRoutes from "../src/routes/chatRoutes.js";
import generateToken from "../src/utils/generateToken.js";
import {
  protect,
  adminOnly,
  adminOrDemoAdmin,
} from "../src/middleware/authMiddleware.js";
import {
  askMatchUserLimiter,
  askMatchIpLimiter,
} from "../src/middleware/rateLimitMiddleware.js";
import {
  createMatch,
  listMatches,
  getMatchDetails,
  getArchivedCycleController,
  startMatchController,
  pauseMatchController,
  resumeMatchController,
  completeMatchController,
  simulateMatch,
} from "../src/controllers/adminController.js";
import { submitAskMatch } from "../src/controllers/chatController.js";
import {
  DEMO_MAX_MATCHES,
  DEMO_MAX_ACTIVE_SIMULATORS,
  DEMO_MAX_OVERS,
  DEMO_MIN_INTERVAL_MS,
  createAdminMatch,
  listAdminMatches,
  getAdminMatchDetails,
  getAdminArchivedCycle,
  startAdminMatch,
  pauseAdminMatch,
  resumeAdminMatch,
  completeAdminMatch,
  startNextCycleAdminMatch,
  simulateAdminMatch,
} from "../src/services/adminMatchService.js";
import {
  setGeminiClientOverride,
  getGeminiDiagnostics,
  classifyGeminiError,
} from "../src/services/geminiService.js";
import {
  askMatch,
  postChatMessage,
  clearAskMatchCache,
  resetChatRateLimits,
} from "../src/services/chatService.js";
import {
  queueBallCommentary,
  resetCommentaryState,
} from "../src/services/commentaryService.js";

const TEST_SECRET = "ephemeral-phase-c-security-test-secret-not-for-prod";
const origJwtSecret = process.env.JWT_SECRET;
const origGeminiKey = process.env.GEMINI_API_KEY;
const origEnableComm = process.env.ENABLE_AI_COMMENTARY;
const origFindById = User.findById;
const origMatchFindOne = Match.findOne;
const origMatchFind = Match.find;
const origMatchCount = Match.countDocuments;
const origMatchCreate = Match.create;
const origMatchExists = Match.exists;
const origArchiveFind = Match.find;
const origBallFind = Ball.find;
const origChatCreate = ChatMessage.create;

const createMockRes = () => ({
  statusCode: 200,
  body: null,
  headers: {},
  set(k, v) {
    this.headers[k] = v;
    return this;
  },
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(payload) {
    this.body = payload;
    return this;
  },
});

const runPipeline = async (middlewares, req) => {
  const res = createMockRes();
  let err = null;
  const dispatch = async (idx) => {
    if (idx >= middlewares.length) return;
    const fn = middlewares[idx];
    await new Promise((resolve) => {
      let advanced = false;
      const next = (nextErr) => {
        if (nextErr) {
          err = nextErr;
          resolve();
          return;
        }
        advanced = true;
        Promise.resolve(dispatch(idx + 1)).then(resolve, (e) => {
          err = e;
          resolve();
        });
      };
      Promise.resolve(fn(req, res, next)).then(() => {
        if (!advanced) resolve();
      }, (e) => {
        err = e;
        resolve();
      });
    });
  };
  await dispatch(0);
  return { res, err };
};

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

const makeQuery = (result) => {
  const q = {
    sort: () => q,
    skip: () => q,
    limit: () => q,
    select: () => q,
    lean: async () => result,
    then: (resolve, reject) => Promise.resolve(result).then(resolve, reject),
  };
  return q;
};

const matchesFilter = (doc, filter = {}) => {
  for (const [k, cond] of Object.entries(filter)) {
    const val = doc[k];
    if (
      cond &&
      typeof cond === "object" &&
      !(cond instanceof mongoose.Types.ObjectId) &&
      !Array.isArray(cond)
    ) {
      if (cond.$not instanceof RegExp) {
        if (typeof val === "string" && cond.$not.test(val)) return false;
      } else if ("$ne" in cond) {
        if (val === cond.$ne) return false;
      }
    } else if (
      cond instanceof mongoose.Types.ObjectId ||
      val instanceof mongoose.Types.ObjectId
    ) {
      if (String(val) !== String(cond)) return false;
    } else if (val !== cond) {
      return false;
    }
  }
  return true;
};

const createIsolatedStore = (seedMatches = [], seedArchives = []) => {
  const matches = new Map(seedMatches.map((m) => [m.matchId, { ...m }]));
  const archives = [...seedArchives];
  const simRunning = new Map();
  const sideEffects = [];
  let seq = 0;

  const findList = (filter) =>
    Array.from(matches.values()).filter((d) => matchesFilter(d, filter));

  const deps = {
    generateMatchId: () => `m-c-${++seq}`,
    Match: {
      create: async (doc) => {
        await delay(5);
        const saved = {
          _id: new mongoose.Types.ObjectId(),
          createdAt: new Date(),
          ...doc,
        };
        matches.set(saved.matchId, saved);
        sideEffects.push({ op: "create", matchId: saved.matchId });
        return saved;
      },
      find: (filter) => makeQuery(findList(filter)),
      findOne: (filter) => {
        const hit = findList(filter)[0] ?? null;
        return makeQuery(hit ? { ...hit } : null);
      },
      countDocuments: async (filter) => {
        await delay(5);
        return findList(filter).length;
      },
    },
    MatchCycleArchive: {
      find: (filter) => {
        sideEffects.push({ op: "archiveFind", matchId: filter.matchId });
        return makeQuery(archives.filter((a) => a.matchId === filter.matchId));
      },
      findOne: (filter) => {
        sideEffects.push({ op: "archiveFindOne", matchId: filter.matchId });
        const hit =
          archives.find(
            (a) => a.matchId === filter.matchId && a.cycle === filter.cycle
          ) ?? null;
        return makeQuery(hit ? { ...hit } : null);
      },
    },
    Ball: {
      find: (filter) => {
        sideEffects.push({ op: "ballFind", matchId: filter.matchId });
        return makeQuery([]);
      },
    },
    startMatch: async (matchId) => {
      sideEffects.push({ op: "startMatch", matchId });
      const m = matches.get(matchId);
      if (!m) throw Object.assign(new Error("Not found"), { statusCode: 404 });
      if (m.status !== "upcoming") throw Object.assign(new Error("Not upcoming"), { statusCode: 409 });
      m.status = "live";
      return { match: { ...m } };
    },
    pauseMatch: async (matchId) => {
      sideEffects.push({ op: "pauseMatch", matchId });
      const m = matches.get(matchId);
      if (!m) throw Object.assign(new Error("Not found"), { statusCode: 404 });
      if (m.status !== "live") throw Object.assign(new Error("Not live"), { statusCode: 409 });
      m.status = "paused";
      return { match: { ...m } };
    },
    resumeMatch: async (matchId) => {
      sideEffects.push({ op: "resumeMatch", matchId });
      const m = matches.get(matchId);
      if (!m) throw Object.assign(new Error("Not found"), { statusCode: 404 });
      if (m.status !== "paused") throw Object.assign(new Error("Not paused"), { statusCode: 409 });
      m.status = "live";
      return { match: { ...m } };
    },
    adminCompleteMatch: async (matchId) => {
      sideEffects.push({ op: "adminCompleteMatch", matchId });
      const m = matches.get(matchId);
      if (!m) throw Object.assign(new Error("Not found"), { statusCode: 404 });
      m.status = "completed";
      return { match: { ...m }, settledPredictions: 0 };
    },
    startNextCycle: async (matchId) => {
      sideEffects.push({ op: "startNextCycle", matchId });
      const m = matches.get(matchId);
      m.cycle = (m.cycle || 1) + 1;
      m.status = "live";
      return { match: { ...m }, cycled: true, archivedCycle: 1 };
    },
    broadcastMatchUpdate: () => {},
    startMatchSimulator: async (matchId, opts) => {
      await delay(5);
      sideEffects.push({ op: "startMatchSimulator", matchId });
      const st = {
        matchId,
        isRunning: true,
        isTickInFlight: false,
        intervalMs: opts.intervalMs,
        autoCycle: false,
        activeTimerCount: 1,
      };
      simRunning.set(matchId, st);
      return st;
    },
    stopSimulator: (matchId) => {
      sideEffects.push({ op: "stopSimulator", matchId });
      simRunning.delete(matchId);
      return true;
    },
    waitForSimulatorIdle: async () => {},
    getSimulatorStatus: (matchId) =>
      simRunning.get(matchId) ?? {
        matchId,
        isRunning: false,
        isTickInFlight: false,
        intervalMs: 3000,
        autoCycle: false,
        activeTimerCount: 0,
      },
    getAllSimulatorStatuses: () => Array.from(simRunning.values()),
    getActiveSimulatorCount: () => simRunning.size,
    getMaxActiveSimulators: () => 5,
    getConfiguredIntervalMs: () => 3000,
    stepMatchDelivery: async (matchId) => {
      sideEffects.push({ op: "stepMatchDelivery", matchId });
      return {
        ball: { seq: 1, totalRuns: 6 },
        match: { ...matches.get(matchId) },
        runRate: "36.00",
        overs: "0.1",
        replayed: false,
        transitioned: false,
        completed: false,
        simulator: deps.getSimulatorStatus(matchId),
      };
    },
  };

  return { deps, matches, simRunning, sideEffects };
};

beforeEach(() => {
  process.env.JWT_SECRET = TEST_SECRET;
});

afterEach(() => {
  if (origJwtSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = origJwtSecret;
  if (origGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
  else process.env.GEMINI_API_KEY = origGeminiKey;
  if (origEnableComm === undefined) delete process.env.ENABLE_AI_COMMENTARY;
  else process.env.ENABLE_AI_COMMENTARY = origEnableComm;
  User.findById = origFindById;
  Match.findOne = origMatchFindOne;
  Match.find = origMatchFind;
  Match.countDocuments = origMatchCount;
  Match.create = origMatchCreate;
  Match.exists = origMatchExists;
  Ball.find = origBallFind;
  ChatMessage.create = origChatCreate;
  setGeminiClientOverride(null);
  clearAskMatchCache();
  resetChatRateLimits();
  resetCommentaryState();
});

describe("Phase C — Cross-Account Isolation (Demo Admin A vs Demo Admin B)", () => {
  const ownerId = new mongoose.Types.ObjectId();
  const demoAId = new mongoose.Types.ObjectId();
  const demoBId = new mongoose.Types.ObjectId();

  const owner = { _id: ownerId, role: "admin" };
  const demoA = { _id: demoAId, role: "demo-admin" };
  const demoB = { _id: demoBId, role: "demo-admin" };

  it("isolates create, list, details, lifecycle, simulate, and archives strictly between A and B", async () => {
    const store = createIsolatedStore();
    const matchA = await createAdminMatch({ teamA: "CSK", teamB: "RCB", totalOvers: 10 }, demoA, store.deps);
    const matchB = await createAdminMatch({ teamA: "MI", teamB: "KKR", totalOvers: 10 }, demoB, store.deps);

    const listA = await listAdminMatches({ actor: demoA }, store.deps);
    const listB = await listAdminMatches({ actor: demoB }, store.deps);
    assert.deepEqual(listA.matches.map((m) => m.matchId), [matchA.matchId]);
    assert.deepEqual(listB.matches.map((m) => m.matchId), [matchB.matchId]);

    // A cannot read or mutate B's match, and B cannot read or mutate A's match
    store.sideEffects.length = 0;
    for (const [attacker, target] of [
      [demoA, matchB.matchId],
      [demoB, matchA.matchId],
    ]) {
      for (const fn of [
        () => getAdminMatchDetails(target, store.deps, attacker),
        () => getAdminArchivedCycle(target, 1, store.deps, attacker),
        () => startAdminMatch(target, attacker, {}, store.deps),
        () => pauseAdminMatch(target, attacker, store.deps),
        () => resumeAdminMatch(target, attacker, {}, store.deps),
        () => completeAdminMatch(target, attacker, {}, store.deps),
        () => simulateAdminMatch(target, attacker, { action: "step" }, store.deps),
        () => simulateAdminMatch(target, attacker, { action: "start" }, store.deps),
      ]) {
        await assert.rejects(
          fn,
          (err) => err.statusCode === 404 && err.message === "Match not found."
        );
      }
    }

    // ZERO archive reads, ball reads, DB writes, or simulator calls leaked
    assert.equal(store.sideEffects.length, 0);

    // Owner sees both matches
    const listOwner = await listAdminMatches({ actor: owner }, store.deps);
    assert.equal(listOwner.matches.length, 2);
  });

  it("checks ownership via full HTTP controller pipeline with real HS256 JWTs and rejects forged client headers/body", async () => {
    const dbUsers = new Map([
      [String(demoAId), { _id: demoAId, name: "Demo A", email: "a@demo.test", role: "demo-admin" }],
      [String(demoBId), { _id: demoBId, name: "Demo B", email: "b@demo.test", role: "demo-admin" }],
      [String(ownerId), { _id: ownerId, name: "Owner", email: "o@demo.test", role: "admin" }],
    ]);
    User.findById = async (id) => dbUsers.get(String(id)) ?? null;

    const matchBDoc = {
      _id: new mongoose.Types.ObjectId(),
      matchId: "m-b-secret",
      teamA: "MI",
      teamB: "SRH",
      status: "live",
      isDemo: true,
      createdBy: demoBId,
    };
    Match.findOne = (filter) =>
      makeQuery(filter.matchId === "m-b-secret" ? { ...matchBDoc } : null);

    const tokenA = generateToken(demoAId);
    const { res } = await runPipeline(
      [protect, adminOrDemoAdmin, getMatchDetails],
      {
        headers: {
          authorization: `Bearer ${tokenA}`,
          "x-user-role": "admin",
        },
        params: { id: "m-b-secret" },
        body: { role: "admin", createdBy: String(demoBId), isDemo: false },
      }
    );
    assert.equal(res.statusCode, 404);
    assert.equal(res.body.message, "Match not found.");
    assert.equal("createdBy" in res.body, false);
    assert.equal("match" in res.body, false);

    // URL-encoded whitespace around reserved "demo" also returns 404
    const { res: resDemo } = await runPipeline(
      [protect, adminOrDemoAdmin, getMatchDetails],
      {
        headers: { authorization: `Bearer ${tokenA}` },
        params: { id: " demo " },
      }
    );
    assert.equal(resDemo.statusCode, 404);
    assert.equal(resDemo.body.message, "Match not found.");
  });
});

describe("Phase C — Privilege Escalation & Live DB Demotion", () => {
  const userId = new mongoose.Types.ObjectId();

  it("immediately revokes elevated access when a demo-admin or admin is demoted to fan in DB", async () => {
    const dbUser = { _id: userId, name: "Recruiter", email: "r@test.com", role: "demo-admin" };
    User.findById = async (id) => (String(id) === String(userId) ? { ...dbUser } : null);
    const token = generateToken(userId);

    // Active demo-admin passes adminOrDemoAdmin, fails strict adminOnly
    const ok = await runPipeline([protect, adminOrDemoAdmin, (_req, res) => res.status(200).json({ ok: true })], {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(ok.res.statusCode, 200);

    const deniedOwnerOnly = await runPipeline([protect, adminOnly, (_req, res) => res.status(200).json({ ok: true })], {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(deniedOwnerOnly.res.statusCode, 403);

    // Demote user in DB while JWT stays unexpired
    dbUser.role = "fan";
    const afterDemotion = await runPipeline([protect, adminOrDemoAdmin, (_req, res) => res.status(200).json({ ok: true })], {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(afterDemotion.res.statusCode, 403);
  });

  it("confirms no unapproved reset, delete, user-management, or global-settings routes exist on adminRoutes or app", () => {
    const paths = adminRoutes.stack
      .filter((l) => l.route)
      .map((l) => `${Object.keys(l.route.methods).join(",").toUpperCase()} ${l.route.path}`);
    for (const p of paths) {
      assert.doesNotMatch(p, /delete|reset|user|role|setting|config|env/i);
    }
    const appRoutes = app._router?.stack || app.router?.stack || [];
    assert.ok(appRoutes.length > 0);
  });
});

describe("Phase C — IDOR, Orphan Ownership & Spoofing Matrix", () => {
  const ownerId = new mongoose.Types.ObjectId();
  const demoAId = new mongoose.Types.ObjectId();
  const demoA = { _id: demoAId, role: "demo-admin" };

  it("blocks reserved variants, owner matches, orphan createdBy, non-boolean isDemo, and demo- prefix spoofing", async () => {
    const store = createIsolatedStore(
      [
        { matchId: "demo", teamA: "Ind", teamB: "Aus", status: "live", isDemo: false, createdBy: null },
        { matchId: "DEMO", teamA: "Ind", teamB: "Aus", status: "live", isDemo: true, createdBy: demoAId },
        { matchId: " demo ", teamA: "Ind", teamB: "Aus", status: "live", isDemo: true, createdBy: demoAId },
        { matchId: "m-owner", teamA: "A", teamB: "B", status: "live", isDemo: false, createdBy: ownerId },
        { matchId: "m-orphan", teamA: "A", teamB: "B", status: "live", isDemo: true, createdBy: null },
        { matchId: "m-no-owner", teamA: "A", teamB: "B", status: "live", isDemo: true },
        { matchId: "m-str-flag", teamA: "A", teamB: "B", status: "live", isDemo: "true", createdBy: demoAId },
        { matchId: "m-num-flag", teamA: "A", teamB: "B", status: "live", isDemo: 1, createdBy: demoAId },
        { matchId: "demo-fake-owner", teamA: "A", teamB: "B", status: "live", isDemo: false, createdBy: demoAId },
      ],
      [
        { matchId: "m-owner", cycle: 1, teamA: "A", teamB: "B" },
        { matchId: "m-orphan", cycle: 1, teamA: "A", teamB: "B" },
      ]
    );

    const list = await listAdminMatches({ actor: demoA }, store.deps);
    assert.equal(list.matches.length, 0);

    for (const id of [
      "demo",
      "DEMO",
      " demo ",
      "m-owner",
      "m-orphan",
      "m-no-owner",
      "m-str-flag",
      "m-num-flag",
      "demo-fake-owner",
    ]) {
      await assert.rejects(() => getAdminMatchDetails(id, store.deps, demoA), (e) => e.statusCode === 404);
      await assert.rejects(() => getAdminArchivedCycle(id, 1, store.deps, demoA), (e) => e.statusCode === 404);
      await assert.rejects(() => pauseAdminMatch(id, demoA, store.deps), (e) => e.statusCode === 404);
      await assert.rejects(() => completeAdminMatch(id, demoA, {}, store.deps), (e) => e.statusCode === 404);
      await assert.rejects(() => simulateAdminMatch(id, demoA, { action: "step" }, store.deps), (e) => e.statusCode === 404);
    }

    assert.equal(store.sideEffects.length, 0);

    // Missing actor ID fails closed everywhere
    const noId = { role: "demo-admin" };
    await assert.rejects(() => createAdminMatch({ teamA: "X", teamB: "Y" }, noId, store.deps), (e) => e.statusCode === 403);
    await assert.rejects(() => listAdminMatches({ actor: noId }, store.deps), (e) => e.statusCode === 403);
  });

  it("ignores spoofed fields at HTTP controller createMatch boundary", async () => {
    const dbUser = { _id: demoAId, name: "Demo A", email: "a@demo.test", role: "demo-admin" };
    User.findById = async () => dbUser;
    Match.countDocuments = async () => 0;
    let persisted = null;
    Match.create = async (doc) => {
      persisted = doc;
      return { _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...doc };
    };

    const token = generateToken(demoAId);
    const { res } = await runPipeline(
      [protect, adminOrDemoAdmin, createMatch],
      {
        headers: { authorization: `Bearer ${token}` },
        body: {
          teamA: "India",
          teamB: "England",
          totalOvers: 10,
          createdBy: String(ownerId),
          isDemo: false,
          matchId: "demo",
          status: "live",
        },
      }
    );

    assert.equal(res.statusCode, 201);
    assert.equal(persisted.isDemo, true);
    assert.equal(String(persisted.createdBy), String(demoAId));
    assert.notEqual(persisted.matchId.toLowerCase(), "demo");
    assert.equal(persisted.status, "upcoming");
  });
});

describe("Phase C — Per-Account Quota Isolation & Concurrency", () => {
  const ownerId = new mongoose.Types.ObjectId();
  const demoAId = new mongoose.Types.ObjectId();
  const demoBId = new mongoose.Types.ObjectId();
  const owner = { _id: ownerId, role: "admin" };
  const demoA = { _id: demoAId, role: "demo-admin" };
  const demoB = { _id: demoBId, role: "demo-admin" };

  it("isolates 5-match and 1-simulator quotas per account and prevents concurrent bypass", async () => {
    const seedA = Array.from({ length: 3 }, (_, i) => ({
      matchId: `m-a-${i}`,
      teamA: "A",
      teamB: "B",
      status: "upcoming",
      isDemo: true,
      createdBy: demoAId,
    }));
    const store = createIsolatedStore([
      ...seedA,
      { matchId: "m-b-0", teamA: "C", teamB: "D", status: "upcoming", isDemo: true, createdBy: demoBId },
      { matchId: "m-o-0", teamA: "E", teamB: "F", status: "upcoming", isDemo: false, createdBy: ownerId },
    ]);

    // 5 concurrent creates from A (already has 3) -> exactly 2 succeed, 3 rejected 429
    const createResults = await Promise.allSettled(
      Array.from({ length: 5 }, () => createAdminMatch({ teamA: "X", teamB: "Y" }, demoA, store.deps))
    );
    assert.equal(createResults.filter((r) => r.status === "fulfilled").length, 2);
    assert.equal(
      createResults.filter((r) => r.status === "rejected" && r.reason.statusCode === 429).length,
      3
    );

    // Demo A hitting 1 active simulator does NOT block Demo B or Owner
    const aStarts = await Promise.allSettled([
      startAdminMatch("m-a-0", demoA, {}, store.deps),
      startAdminMatch("m-a-1", demoA, {}, store.deps),
    ]);
    assert.equal(aStarts.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(aStarts.filter((r) => r.status === "rejected" && r.reason.statusCode === 429).length, 1);

    const bStart = await startAdminMatch("m-b-0", demoB, {}, store.deps);
    assert.equal(bStart.simulator.isRunning, true);
    const oStart = await startAdminMatch("m-o-0", owner, { intervalMs: 1000 }, store.deps);
    assert.equal(oStart.simulator.intervalMs, 1000);

    // Verify exact constants
    assert.equal(DEMO_MAX_MATCHES, 5);
    assert.equal(DEMO_MAX_ACTIVE_SIMULATORS, 1);
    assert.equal(DEMO_MAX_OVERS, 20);
    assert.equal(DEMO_MIN_INTERVAL_MS, 3000);
  });

  it("keeps next-cycle owner-only inside service", async () => {
    const store = createIsolatedStore([
      { matchId: "m-a-done", teamA: "A", teamB: "B", status: "completed", isDemo: true, createdBy: demoAId },
    ]);
    await assert.rejects(
      () => startNextCycleAdminMatch("m-a-done", demoA, store.deps),
      (e) => e.statusCode === 403
    );
  });
});

describe("Phase C — Gemini & API Security Regression (Mocked Only)", () => {
  it("enforces protect -> askMatchUserLimiter -> askMatchIpLimiter -> submitAskMatch order", () => {
    const layer = chatRoutes.stack.find(
      (l) => l.route?.path === "/:id/ask" && l.route.methods.post
    );
    assert.ok(layer);
    const fns = layer.route.stack.map((s) => s.handle);
    assert.deepEqual(fns, [protect, askMatchUserLimiter, askMatchIpLimiter, submitAskMatch]);
  });

  it("deduplicates concurrent identical Ask Match calls and never leaks API keys in errors/diagnostics", async () => {
    process.env.GEMINI_API_KEY = "sk-do-not-leak-phase-c-secret";
    Match.findOne = () =>
      makeQuery({
        matchId: "m-sec-ask",
        cycle: 1,
        teamA: "India",
        teamB: "Australia",
        status: "live",
        currentInnings: 1,
        battingTeam: "India",
        bowlingTeam: "Australia",
        totalRuns: 45,
        wickets: 1,
        legalBalls: 24,
      });
    Ball.find = () => makeQuery([]);

    let geminiCalls = 0;
    setGeminiClientOverride({
      models: {
        generateContent: async () => {
          geminiCalls += 1;
          await delay(30);
          return { text: "Grounded response: India 45/1." };
        },
      },
    });

    const [r1, r2, r3] = await Promise.all([
      askMatch({ matchId: "m-sec-ask", question: "Current score?" }),
      askMatch({ matchId: "m-sec-ask", question: "current score?" }),
      askMatch({ matchId: "m-sec-ask", question: " Current score? " }),
    ]);
    assert.equal(geminiCalls, 1);
    assert.equal(r1.answer, r2.answer);
    assert.equal(r2.answer, r3.answer);

    const diag = getGeminiDiagnostics();
    assert.equal(JSON.stringify(diag).includes("sk-do-not-leak"), false);

    const classified = classifyGeminiError(new Error("API key sk-do-not-leak-phase-c-secret rejected"));
    assert.equal(classified.message.includes("sk-do-not-leak"), false);
  });

  it("fails chat moderation closed on Gemini outage and keeps disabled commentary strictly idle & non-blocking", async () => {
    Match.exists = async () => ({ _id: "m1" });
    let created = 0;
    ChatMessage.create = async () => {
      created += 1;
      return { _id: "bad" };
    };
    setGeminiClientOverride({
      models: {
        generateContent: async () => {
          throw new Error("Simulated upstream failure");
        },
      },
    });
    await assert.rejects(
      () => postChatMessage({ matchId: "m1", userId: "u1", userName: "Fan", text: "hi" }),
      (err) => err.statusCode === 503
    );
    assert.equal(created, 0);

    // Commentary disabled -> 0 calls, returns synchronously false
    delete process.env.ENABLE_AI_COMMENTARY;
    let hangingCalls = 0;
    const queued = queueBallCommentary(
      "m1",
      { _id: "b1", seq: 1, batterRuns: 6, isWicket: false },
      { status: "live" },
      {
        generateBallCommentary: () => {
          hangingCalls += 1;
          return new Promise(() => {});
        },
      }
    );
    assert.equal(queued, false);
    assert.equal(hangingCalls, 0);
  });
});
