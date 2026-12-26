import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import User from "../src/models/User.js";
import Match from "../src/models/Match.js";
import { adminOnly, adminOrDemoAdmin } from "../src/middleware/authMiddleware.js";
import {
  assertCanManageMatch,
  buildAdminMatchFilter,
} from "../src/utils/adminAuth.js";
import { signup } from "../src/controllers/authController.js";

const originalFindOne = User.findOne;
const originalCreate = User.create;
const originalJwtSecret = process.env.JWT_SECRET;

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

const runMiddleware = (middleware, user) => {
  const req = user === undefined ? {} : { user };
  const res = createMockRes();
  let nextCalled = false;
  middleware(req, res, () => {
    nextCalled = true;
  });
  return { res, nextCalled };
};

afterEach(() => {
  User.findOne = originalFindOne;
  User.create = originalCreate;
  if (originalJwtSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = originalJwtSecret;
});

describe("Phase A — User & Match schemas", () => {
  it("extends User.role enum to fan, admin, demo-admin with default fan", () => {
    const rolePath = User.schema.path("role");
    assert.deepEqual(rolePath.enumValues, ["fan", "admin", "demo-admin"]);
    assert.equal(rolePath.defaultValue, "fan");
  });

  it("adds Match.isDemo boolean defaulting to false and compound index", () => {
    const isDemoPath = Match.schema.path("isDemo");
    assert.equal(isDemoPath.instance, "Boolean");
    assert.equal(isDemoPath.defaultValue, false);

    const indexes = Match.schema.indexes();
    const hasDemoIndex = indexes.some(([fields]) => {
      const keys = Object.keys(fields);
      return (
        keys.length === 3 &&
        fields.isDemo === 1 &&
        fields.createdBy === 1 &&
        fields.createdAt === -1
      );
    });
    assert.equal(hasDemoIndex, true);

    const match = new Match({
      matchId: "m-schema-check",
      teamA: "India",
      teamB: "England",
    });
    assert.equal(match.isDemo, false);
  });
});

describe("Phase A — adminOnly & adminOrDemoAdmin middleware", () => {
  it("keeps adminOnly strictly restricted to role 'admin'", () => {
    assert.equal(runMiddleware(adminOnly, undefined).res.statusCode, 401);
    assert.equal(
      runMiddleware(adminOnly, { role: "fan" }).res.statusCode,
      403
    );
    assert.equal(
      runMiddleware(adminOnly, { role: "demo-admin" }).res.statusCode,
      403
    );
    const adminResult = runMiddleware(adminOnly, { role: "admin" });
    assert.equal(adminResult.nextCalled, true);
  });

  it("allows only admin and demo-admin through adminOrDemoAdmin", () => {
    assert.equal(runMiddleware(adminOrDemoAdmin, undefined).res.statusCode, 401);
    assert.equal(
      runMiddleware(adminOrDemoAdmin, { role: "fan" }).res.statusCode,
      403
    );
    assert.equal(
      runMiddleware(adminOrDemoAdmin, { role: "unknown" }).res.statusCode,
      403
    );
    assert.equal(
      runMiddleware(adminOrDemoAdmin, { role: "demo-admin" }).nextCalled,
      true
    );
    assert.equal(
      runMiddleware(adminOrDemoAdmin, { role: "admin" }).nextCalled,
      true
    );
  });
});

describe("Phase A — assertCanManageMatch & buildAdminMatchFilter", () => {
  const ownerId = new mongoose.Types.ObjectId();
  const demoAdminId = new mongoose.Types.ObjectId();
  const otherDemoAdminId = new mongoose.Types.ObjectId();

  const ownerAdmin = { _id: ownerId, role: "admin" };
  const demoAdmin = { _id: demoAdminId, role: "demo-admin" };
  const fanUser = { _id: new mongoose.Types.ObjectId(), role: "fan" };

  it("retains full permissions for owner admin", () => {
    assert.equal(
      assertCanManageMatch(ownerAdmin, {
        matchId: "demo",
        isDemo: false,
        createdBy: null,
      }),
      true
    );
    assert.equal(
      assertCanManageMatch(ownerAdmin, {
        matchId: "m-owner",
        isDemo: false,
        createdBy: ownerId,
      }),
      true
    );
    assert.equal(
      assertCanManageMatch(ownerAdmin, {
        matchId: "m-demo1",
        isDemo: true,
        createdBy: demoAdminId,
      }),
      true
    );
    assert.deepEqual(buildAdminMatchFilter(ownerAdmin), {});
  });

  it("allows demo-admin to access own demo match (ObjectId or string IDs)", () => {
    assert.equal(
      assertCanManageMatch(demoAdmin, {
        matchId: "m-demo-own",
        isDemo: true,
        createdBy: demoAdminId,
      }),
      true
    );
    assert.equal(
      assertCanManageMatch(
        { id: demoAdminId.toString(), role: "demo-admin" },
        {
          matchId: "m-demo-own",
          isDemo: true,
          createdBy: demoAdminId.toString(),
        }
      ),
      true
    );
    assert.deepEqual(buildAdminMatchFilter(demoAdmin), {
      isDemo: true,
      createdBy: demoAdminId,
      matchId: { $not: /^\s*demo\s*$/i },
    });
  });

  it("denies demo-admin access to owner matches, reserved demo match, and other demo-admins", () => {
    // Owner match
    assert.throws(
      () =>
        assertCanManageMatch(demoAdmin, {
          matchId: "m-owner",
          isDemo: false,
          createdBy: ownerId,
        }),
      (err) => err.statusCode === 403
    );

    // Owner match with demo- prefix must NOT authorize by matchId prefix
    assert.throws(
      () =>
        assertCanManageMatch(demoAdmin, {
          matchId: "demo-prefix-owner",
          isDemo: false,
          createdBy: demoAdminId,
        }),
      (err) => err.statusCode === 403
    );

    // Non-boolean truthy isDemo must be rejected
    for (const badFlag of [undefined, null, "true", 1, false]) {
      assert.throws(
        () =>
          assertCanManageMatch(demoAdmin, {
            matchId: "m-bad-flag",
            isDemo: badFlag,
            createdBy: demoAdminId,
          }),
        (err) => err.statusCode === 403
      );
    }

    // Reserved seeded demo match (even if flagged isDemo and owned)
    assert.throws(
      () =>
        assertCanManageMatch(demoAdmin, {
          matchId: "demo",
          isDemo: true,
          createdBy: demoAdminId,
        }),
      (err) => err.statusCode === 403 && err.code === "DEMO_PROTECTED"
    );
    assert.throws(
      () =>
        assertCanManageMatch(demoAdmin, {
          matchId: "DEMO",
          isDemo: true,
          createdBy: demoAdminId,
        }),
      (err) => err.statusCode === 403 && err.code === "DEMO_PROTECTED"
    );

    // Another demo-admin's match
    assert.throws(
      () =>
        assertCanManageMatch(demoAdmin, {
          matchId: "m-other-demo",
          isDemo: true,
          createdBy: otherDemoAdminId,
        }),
      (err) => err.statusCode === 403
    );
  });

  it("denies missing or null ownership and missing actor ID", () => {
    for (const createdBy of [undefined, null, "", {}]) {
      assert.throws(
        () =>
          assertCanManageMatch(demoAdmin, {
            matchId: "m-orphan-demo",
            isDemo: true,
            createdBy,
          }),
        (err) => err.statusCode === 403
      );
    }

    assert.throws(
      () =>
        assertCanManageMatch(
          { role: "demo-admin" },
          { matchId: "m-demo-own", isDemo: true, createdBy: demoAdminId }
        ),
      (err) => err.statusCode === 403
    );
    assert.throws(
      () => buildAdminMatchFilter({ role: "demo-admin" }),
      (err) => err.statusCode === 403
    );
    assert.throws(
      () => assertCanManageMatch(demoAdmin, null),
      (err) => err.statusCode === 404
    );
  });

  it("denies fan and unauthenticated actors on all helpers", () => {
    assert.throws(
      () =>
        assertCanManageMatch(fanUser, {
          matchId: "m-demo",
          isDemo: true,
          createdBy: fanUser._id,
        }),
      (err) => err.statusCode === 403
    );
    assert.throws(
      () => buildAdminMatchFilter(fanUser),
      (err) => err.statusCode === 403
    );
    assert.throws(
      () => assertCanManageMatch(null, { matchId: "m-demo" }),
      (err) => err.statusCode === 401
    );
    assert.throws(
      () => buildAdminMatchFilter(undefined),
      (err) => err.statusCode === 401
    );
  });
});

describe("Phase A — public signup remains strictly fan-only", () => {
  it("ignores requested admin or demo-admin roles during signup", async () => {
    process.env.JWT_SECRET = "ephemeral-phase-a-unit-test-secret";

    for (const requestedRole of ["admin", "demo-admin", "superadmin"]) {
      let persistedRole = null;
      User.findOne = async () => null;
      User.create = async (doc) => {
        persistedRole = doc.role;
        return {
          _id: new mongoose.Types.ObjectId(),
          name: doc.name,
          email: doc.email,
          role: doc.role,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
      };

      const res = createMockRes();
      let nextError = null;
      await signup(
        {
          body: {
            name: "Recruiter User",
            email: `recruiter-${requestedRole}@example.com`,
            password: "StrongPassword123!",
            role: requestedRole,
          },
        },
        res,
        (err) => {
          nextError = err;
        }
      );

      assert.equal(nextError, null);
      assert.equal(res.statusCode, 201);
      assert.equal(persistedRole, "fan");
      assert.equal(res.body.user.role, "fan");
    }
  });
});
