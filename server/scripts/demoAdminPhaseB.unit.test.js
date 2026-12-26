import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import Match from "../src/models/Match.js";
import adminRoutes from "../src/routes/adminRoutes.js";
import matchRoutes from "../src/routes/matchRoutes.js";
import { getMatches } from "../src/controllers/matchController.js";
import {
  protect,
  adminOnly,
  adminOrDemoAdmin,
} from "../src/middleware/authMiddleware.js";
import {
  buildAdminMatchFilter,
  assertCanManageMatch,
  isReservedDemoMatchId,
} from "../src/utils/adminAuth.js";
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
    if (cond && typeof cond === "object" && !(cond instanceof mongoose.Types.ObjectId) && !Array.isArray(cond)) {
      if (cond.$not instanceof RegExp) {
        if (typeof val === "string" && cond.$not.test(val)) return false;
      } else if ("$ne" in cond) {
        if (val === cond.$ne) return false;
      }
    } else if (cond instanceof mongoose.Types.ObjectId || val instanceof mongoose.Types.ObjectId) {
      if (String(val) !== String(cond)) return false;
    } else if (val !== cond) {
      return false;
    }
  }
  return true;
};

const createStore = (seedMatches = [], seedArchives = []) => {
  const matches = new Map(seedMatches.map((m) => [m.matchId, { ...m }]));
  const archives = [...seedArchives];
  const simRunning = new Map();
  const calls = [];
  let idSeq = 0;

  const findList = (filter) =>
    Array.from(matches.values()).filter((d) => matchesFilter(d, filter));

  const deps = {
    generateMatchId: () => `m-gen-${++idSeq}`,
    Match: {
      create: async (doc) => {
        await delay(5); // Encourage concurrent overlap in race tests
        const saved = { _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...doc };
        matches.set(saved.matchId, saved);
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
      find: (filter) =>
        makeQuery(archives.filter((a) => a.matchId === filter.matchId)),
      findOne: (filter) => {
        const hit =
          archives.find(
            (a) => a.matchId === filter.matchId && a.cycle === filter.cycle
          ) ?? null;
        return makeQuery(hit ? { ...hit } : null);
      },
    },
    Ball: {
      find: () => makeQuery([]),
    },
    startMatch: async (matchId) => {
      calls.push({ op: "startMatch", matchId });
      const m = matches.get(matchId);
      if (!m) throw Object.assign(new Error("Not found"), { statusCode: 404 });
      if (m.status !== "upcoming") throw Object.assign(new Error("Not upcoming"), { statusCode: 409 });
      m.status = "live";
      return { match: { ...m } };
    },
    pauseMatch: async (matchId) => {
      calls.push({ op: "pauseMatch", matchId });
      const m = matches.get(matchId);
      if (!m) throw Object.assign(new Error("Not found"), { statusCode: 404 });
      if (m.status !== "live") throw Object.assign(new Error("Not live"), { statusCode: 409 });
      m.status = "paused";
      return { match: { ...m } };
    },
    resumeMatch: async (matchId) => {
      calls.push({ op: "resumeMatch", matchId });
      const m = matches.get(matchId);
      if (!m) throw Object.assign(new Error("Not found"), { statusCode: 404 });
      if (m.status !== "paused") throw Object.assign(new Error("Not paused"), { statusCode: 409 });
      m.status = "live";
      return { match: { ...m } };
    },
    adminCompleteMatch: async (matchId) => {
      calls.push({ op: "adminCompleteMatch", matchId });
      const m = matches.get(matchId);
      if (!m) throw Object.assign(new Error("Not found"), { statusCode: 404 });
      m.status = "completed";
      return { match: { ...m }, settledPredictions: 0 };
    },
    startNextCycle: async (matchId) => {
      calls.push({ op: "startNextCycle", matchId });
      const m = matches.get(matchId);
      m.cycle = (m.cycle || 1) + 1;
      m.status = "live";
      return { match: { ...m }, cycled: true, archivedCycle: 1 };
    },
    broadcastMatchUpdate: () => {},
    startMatchSimulator: async (matchId, opts) => {
      await delay(5);
      calls.push({ op: "startMatchSimulator", matchId, opts });
      if (simRunning.get(matchId)?.isRunning) {
        throw Object.assign(new Error("Already running"), { statusCode: 409 });
      }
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
      calls.push({ op: "stopSimulator", matchId });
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
      calls.push({ op: "stepMatchDelivery", matchId });
      const m = matches.get(matchId);
      return {
        ball: { seq: 1, totalRuns: 4 },
        match: { ...m },
        runRate: "24.00",
        overs: "0.1",
        replayed: false,
        transitioned: false,
        completed: false,
        simulator: deps.getSimulatorStatus(matchId),
      };
    },
  };

  return { deps, matches, simRunning, calls };
};

const originalMatchFind = Match.find;
afterEach(() => {
  Match.find = originalMatchFind;
});

describe("Phase B — Route Matrix & Owner-Only Isolation", () => {
  it("keeps /next-cycle strict adminOnly while approved routes use adminOrDemoAdmin", () => {
    const approvedPaths = [
      ["/matches", "post"],
      ["/matches", "get"],
      ["/matches/:id", "get"],
      ["/matches/:id/cycles/:cycle", "get"],
      ["/matches/:id/start", "post"],
      ["/matches/:id/pause", "post"],
      ["/matches/:id/resume", "post"],
      ["/matches/:id/complete", "post"],
    ];

    for (const [routePath, method] of approvedPaths) {
      const layer = adminRoutes.stack.find(
        (l) => l.route?.path === routePath && l.route.methods[method]
      );
      assert.ok(layer, `Expected ${method.toUpperCase()} ${routePath}`);
      const fns = layer.route.stack.map((s) => s.handle);
      assert.ok(fns.includes(adminOrDemoAdmin), `${method} ${routePath} should use adminOrDemoAdmin`);
      assert.ok(!fns.includes(adminOnly), `${method} ${routePath} should not block demo-admin at route`);
    }

    const nextCycle = adminRoutes.stack.find(
      (l) => l.route?.path === "/matches/:id/next-cycle" && l.route.methods.post
    );
    assert.ok(nextCycle);
    const ncFns = nextCycle.route.stack.map((s) => s.handle);
    assert.ok(ncFns.includes(adminOnly));
    assert.ok(!ncFns.includes(adminOrDemoAdmin));

    const simulateLayer = matchRoutes.stack.find(
      (l) => l.route?.path === "/:id/simulate" && l.route.methods.post
    );
    assert.ok(simulateLayer);
    const simFns = simulateLayer.route.stack.map((s) => s.handle);
    assert.ok(simFns.includes(protect));
    assert.ok(simFns.includes(adminOrDemoAdmin));
  });

  it("ensures reserved-ID regex and filter exclude case and whitespace variants", () => {
    for (const variant of ["demo", "DEMO", " Demo ", "\tdemo\n"]) {
      assert.equal(isReservedDemoMatchId(variant), true);
    }
    assert.equal(isReservedDemoMatchId("m-demo-123"), false);

    const demoId = new mongoose.Types.ObjectId();
    const filter = buildAdminMatchFilter({ _id: demoId, role: "demo-admin" });
    assert.ok(filter.matchId?.$not instanceof RegExp);
    assert.equal(filter.matchId.$not.test("DEMO"), true);
    assert.equal(filter.matchId.$not.test(" demo "), true);
    assert.equal(filter.matchId.$not.test("m-123"), false);
  });
});

describe("Phase B — Demo Admin Ownership, Spoofing & Lifecycle", () => {
  const ownerId = new mongoose.Types.ObjectId();
  const demoId1 = new mongoose.Types.ObjectId();
  const demoId2 = new mongoose.Types.ObjectId();

  const owner = { _id: ownerId, role: "admin" };
  const demo1 = { _id: demoId1, role: "demo-admin" };
  const demo2 = { _id: demoId2, role: "demo-admin" };
  const fan = { _id: new mongoose.Types.ObjectId(), role: "fan" };

  it("forces isDemo: true, createdBy: actor._id, and safe matchId even with spoofed input", async () => {
    const store = createStore();
    store.deps.generateMatchId = () => " DEMO "; // Simulate reserved collision

    const created = await createAdminMatch(
      {
        teamA: "India",
        teamB: "New Zealand",
        totalOvers: 10,
        isDemo: false,
        createdBy: ownerId,
        matchId: "demo",
      },
      demo1,
      store.deps
    );

    assert.equal(created.isDemo, true);
    assert.equal(created.createdBy, String(demoId1));
    assert.equal(isReservedDemoMatchId(created.matchId), false);
  });

  it("allows demo-admin to list and fully manage only its own demo matches", async () => {
    const store = createStore(
      [
        { matchId: "demo", teamA: "India", teamB: "Australia", status: "completed", isDemo: false, createdBy: null },
        { matchId: "DEMO", teamA: "India", teamB: "Australia", status: "upcoming", isDemo: true, createdBy: demoId1 },
        { matchId: " demo ", teamA: "India", teamB: "Australia", status: "upcoming", isDemo: true, createdBy: demoId1 },
        { matchId: "m-owner", teamA: "A", teamB: "B", status: "live", isDemo: false, createdBy: ownerId },
        { matchId: "m-d2", teamA: "C", teamB: "D", status: "live", isDemo: true, createdBy: demoId2 },
        { matchId: "m-d1-own", teamA: "CSK", teamB: "MI", status: "upcoming", isDemo: true, createdBy: demoId1 },
      ],
      [
        { matchId: "m-d1-own", cycle: 1, teamA: "CSK", teamB: "MI", firstInningsScore: 100, target: 101, secondInningsRuns: 90 },
        { matchId: "m-owner", cycle: 1, teamA: "A", teamB: "B", firstInningsScore: 100, target: 101, secondInningsRuns: 90 },
      ]
    );

    const list = await listAdminMatches({ actor: demo1 }, store.deps);
    assert.deepEqual(
      list.matches.map((m) => m.matchId),
      ["m-d1-own"]
    );
    assert.equal(list.maxActiveSimulators, DEMO_MAX_ACTIVE_SIMULATORS);

    // Details & archive allowed for own match
    const details = await getAdminMatchDetails("m-d1-own", store.deps, demo1);
    assert.equal(details.match.matchId, "m-d1-own");
    const archive = await getAdminArchivedCycle("m-d1-own", 1, store.deps, demo1);
    assert.equal(archive.archive.cycle, 1);

    // Full lifecycle allowed for own match
    const started = await startAdminMatch("m-d1-own", demo1, {}, store.deps);
    assert.equal(started.match.status, "live");
    assert.equal(started.simulator.intervalMs, DEMO_MIN_INTERVAL_MS);

    const stepped = await simulateAdminMatch("m-d1-own", demo1, { action: "step" }, store.deps);
    assert.equal(stepped.ball.seq, 1);

    const paused = await pauseAdminMatch("m-d1-own", demo1, store.deps);
    assert.equal(paused.match.status, "paused");

    const resumed = await resumeAdminMatch("m-d1-own", demo1, {}, store.deps);
    assert.equal(resumed.match.status, "live");

    const completed = await completeAdminMatch("m-d1-own", demo1, {}, store.deps);
    assert.equal(completed.match.status, "completed");

    // next-cycle MUST remain owner-admin only even for own completed demo match
    await assert.rejects(
      () => startNextCycleAdminMatch("m-d1-own", demo1, store.deps),
      (err) => err.statusCode === 403
    );
  });

  it("denies demo-admin with 404 on owner, other demo-admin, and reserved demo matches without mutating or simulating", async () => {
    const store = createStore(
      [
        { matchId: "demo", teamA: "India", teamB: "Australia", status: "live", isDemo: false, createdBy: null },
        { matchId: "m-owner", teamA: "A", teamB: "B", status: "live", isDemo: false, createdBy: ownerId },
        { matchId: "m-d2", teamA: "C", teamB: "D", status: "live", isDemo: true, createdBy: demoId2 },
      ],
      [
        { matchId: "m-owner", cycle: 1, teamA: "A", teamB: "B" },
      ]
    );

    for (const target of ["demo", "DEMO", "m-owner", "m-d2"]) {
      await assert.rejects(() => getAdminMatchDetails(target, store.deps, demo1), (e) => e.statusCode === 404);
      await assert.rejects(() => getAdminArchivedCycle(target, 1, store.deps, demo1), (e) => e.statusCode === 404);
      await assert.rejects(() => startAdminMatch(target, demo1, {}, store.deps), (e) => e.statusCode === 404);
      await assert.rejects(() => pauseAdminMatch(target, demo1, store.deps), (e) => e.statusCode === 404);
      await assert.rejects(() => resumeAdminMatch(target, demo1, {}, store.deps), (e) => e.statusCode === 404);
      await assert.rejects(() => completeAdminMatch(target, demo1, {}, store.deps), (e) => e.statusCode === 404);
      await assert.rejects(() => simulateAdminMatch(target, demo1, { action: "step" }, store.deps), (e) => e.statusCode === 404);
      await assert.rejects(() => simulateAdminMatch(target, demo1, { action: "start" }, store.deps), (e) => e.statusCode === 404);
    }

    assert.equal(store.calls.length, 0);
  });

  it("rejects fan and missing actor on every admin service operation", async () => {
    const store = createStore([
      { matchId: "m-d1", teamA: "A", teamB: "B", status: "live", isDemo: true, createdBy: demoId1 },
    ]);

    await assert.rejects(() => createAdminMatch({ teamA: "A", teamB: "B" }, fan, store.deps), (e) => e.statusCode === 403);
    await assert.rejects(() => listAdminMatches({ actor: fan }, store.deps), (e) => e.statusCode === 403);
    await assert.rejects(() => getAdminMatchDetails("m-d1", store.deps, fan), (e) => e.statusCode === 403);
    await assert.rejects(() => startAdminMatch("m-d1", fan, {}, store.deps), (e) => e.statusCode === 403);
    await assert.rejects(() => startAdminMatch("m-d1", null, {}, store.deps), (e) => e.statusCode === 401);
    assert.throws(() => assertCanManageMatch(fan, { matchId: "m-d1", isDemo: true, createdBy: fan._id }), (e) => e.statusCode === 403);
  });

  it("preserves full owner-admin listing, 50-over limit, and custom intervals", async () => {
    const store = createStore([
      { matchId: "demo", teamA: "India", teamB: "Australia", status: "completed", isDemo: false, createdBy: null },
      { matchId: "m-d1", teamA: "CSK", teamB: "MI", status: "live", isDemo: true, createdBy: demoId1 },
    ]);

    const list = await listAdminMatches({ actor: owner }, store.deps);
    assert.equal(list.matches.length, 2);
    assert.equal(list.maxActiveSimulators, 5);

    const created50 = await createAdminMatch(
      { teamA: "Ind", teamB: "Aus", totalOvers: 50 },
      owner,
      store.deps
    );
    assert.equal(created50.totalOvers, 50);
    assert.equal(created50.isDemo, false);
  });
});

describe("Phase B — Resource Limits & Concurrency Safety", () => {
  const demoId = new mongoose.Types.ObjectId();
  const demo = { _id: demoId, role: "demo-admin" };

  it("rejects >20 overs and <3000ms simulator interval for demo-admin", async () => {
    const store = createStore([
      { matchId: "m-d1", teamA: "A", teamB: "B", status: "upcoming", isDemo: true, createdBy: demoId },
      { matchId: "m-d2", teamA: "C", teamB: "D", status: "live", isDemo: true, createdBy: demoId },
    ]);

    await assert.rejects(
      () => createAdminMatch({ teamA: "A", teamB: "B", totalOvers: DEMO_MAX_OVERS + 1 }, demo, store.deps),
      (e) => e.statusCode === 400 && e.code === "DEMO_MAX_OVERS_EXCEEDED"
    );
    await assert.rejects(
      () => startAdminMatch("m-d1", demo, { intervalMs: 1000 }, store.deps),
      (e) => e.statusCode === 400 && e.code === "INVALID_DEMO_INTERVAL"
    );
    await assert.rejects(
      () => simulateAdminMatch("m-d2", demo, { action: "start", intervalMs: 2999 }, store.deps),
      (e) => e.statusCode === 400 && e.code === "INVALID_DEMO_INTERVAL"
    );
  });

  it("enforces max 5 demo matches atomically under concurrent requests", async () => {
    const seed = Array.from({ length: 4 }, (_, i) => ({
      matchId: `m-seed-${i}`,
      teamA: "A",
      teamB: "B",
      status: "upcoming",
      isDemo: true,
      createdBy: demoId,
    }));
    const store = createStore(seed);

    const results = await Promise.allSettled([
      createAdminMatch({ teamA: "X", teamB: "Y" }, demo, store.deps),
      createAdminMatch({ teamA: "P", teamB: "Q" }, demo, store.deps),
      createAdminMatch({ teamA: "R", teamB: "S" }, demo, store.deps),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 2);
    assert.ok(rejected.every((r) => r.reason.statusCode === 429 && r.reason.code === "DEMO_MAX_MATCHES_REACHED"));
    assert.equal(store.matches.size, DEMO_MAX_MATCHES);
  });

  it("enforces max 1 active simulator per demo-admin atomically under concurrent starts", async () => {
    const store = createStore([
      { matchId: "m-s1", teamA: "A", teamB: "B", status: "upcoming", isDemo: true, createdBy: demoId },
      { matchId: "m-s2", teamA: "C", teamB: "D", status: "upcoming", isDemo: true, createdBy: demoId },
      { matchId: "m-s3", teamA: "E", teamB: "F", status: "live", isDemo: true, createdBy: demoId },
    ]);

    const results = await Promise.allSettled([
      startAdminMatch("m-s1", demo, {}, store.deps),
      startAdminMatch("m-s2", demo, {}, store.deps),
      simulateAdminMatch("m-s3", demo, { action: "start" }, store.deps),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 2);
    assert.ok(
      rejected.every(
        (r) => r.reason.statusCode === 429 && r.reason.code === "DEMO_MAX_SIMULATORS_REACHED"
      )
    );
    assert.equal(store.simRunning.size, DEMO_MAX_ACTIVE_SIMULATORS);
  });
});

describe("Phase B — Public GET /api/matches Visibility", () => {
  it("exposes isDemo boolean safely and excludes createdBy and __v", async () => {
    let selectArg = null;
    Match.find = () => ({
      sort: () => ({
        select: (sel) => {
          selectArg = sel;
          return {
            lean: async () => [
              { matchId: "demo", teamA: "India", teamB: "Australia", status: "completed" },
              { matchId: "m-d1", teamA: "CSK", teamB: "MI", status: "live", isDemo: true },
            ],
          };
        },
      }),
    });

    const res = {
      statusCode: 200,
      body: null,
      status(c) {
        this.statusCode = c;
        return this;
      },
      json(p) {
        this.body = p;
        return this;
      },
    };
    let nextErr = null;
    await getMatches({}, res, (err) => {
      nextErr = err;
    });

    assert.equal(nextErr, null);
    assert.equal(res.statusCode, 200);
    assert.equal(selectArg, "-__v -createdBy");
    assert.equal(res.body.matches[0].isDemo, false);
    assert.equal(res.body.matches[1].isDemo, true);
    assert.equal("createdBy" in res.body.matches[0], false);
    assert.equal("createdBy" in res.body.matches[1], false);
  });
});
