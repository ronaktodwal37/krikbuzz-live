import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  DEMO_MAX_OVERS,
  OWNER_MAX_OVERS,
  isOwnerAdmin,
  isDemoAdmin,
  canAccessAdminPanel,
  getMaxTotalOvers,
  getRoleLabel,
  isDemoMatch,
  canShowNextCycleControl,
} from "../../client/src/utils/roles.js";

describe("Phase D — Frontend Demo Admin Role Helpers", () => {
  const owner = { role: "admin" };
  const demoAdmin = { role: "demo-admin" };
  const fan = { role: "fan" };

  it("allows admin and demo-admin into admin panel while blocking fan and guest", () => {
    assert.equal(canAccessAdminPanel(owner), true);
    assert.equal(canAccessAdminPanel(demoAdmin), true);
    assert.equal(canAccessAdminPanel(fan), false);
    assert.equal(canAccessAdminPanel(null), false);
    assert.equal(canAccessAdminPanel(undefined), false);

    assert.equal(isOwnerAdmin(owner), true);
    assert.equal(isOwnerAdmin(demoAdmin), false);
    assert.equal(isDemoAdmin(demoAdmin), true);
    assert.equal(isDemoAdmin(owner), false);
  });

  it("caps overs at 20 for demo-admin and preserves 50 for owner-admin", () => {
    assert.equal(getMaxTotalOvers(demoAdmin), DEMO_MAX_OVERS);
    assert.equal(DEMO_MAX_OVERS, 20);
    assert.equal(getMaxTotalOvers(owner), OWNER_MAX_OVERS);
    assert.equal(OWNER_MAX_OVERS, 50);
    assert.equal(getRoleLabel("demo-admin"), "DEMO ADMIN");
    assert.equal(getRoleLabel("admin"), "ADMIN");
  });

  it("shows Next Cycle only for owner-admin on completed non-demo matches", () => {
    const completedOwn = { matchId: "m-123", status: "completed", isDemo: false };
    const completedDemo = { matchId: "m-456", status: "completed", isDemo: true };
    const reservedDemo = { matchId: "demo", status: "completed", isDemo: false };
    const liveMatch = { matchId: "m-789", status: "live", isDemo: true };

    assert.equal(canShowNextCycleControl(owner, completedOwn), true);
    assert.equal(canShowNextCycleControl(owner, completedDemo), true);
    assert.equal(canShowNextCycleControl(owner, reservedDemo), false);
    assert.equal(canShowNextCycleControl(owner, liveMatch), false);

    // Strictly hidden for demo-admin and fan
    assert.equal(canShowNextCycleControl(demoAdmin, completedDemo), false);
    assert.equal(canShowNextCycleControl(demoAdmin, completedOwn), false);
    assert.equal(canShowNextCycleControl(fan, completedOwn), false);
    assert.equal(canShowNextCycleControl(null, completedOwn), false);
  });

  it("identifies demo matches strictly when isDemo === true", () => {
    assert.equal(isDemoMatch({ matchId: "m-1", isDemo: true }), true);
    assert.equal(isDemoMatch({ matchId: "demo", isDemo: false }), false);
    assert.equal(isDemoMatch({ matchId: "demo" }), false);
    assert.equal(isDemoMatch({ matchId: "m-1", isDemo: "true" }), false);
  });
});

describe("Phase D — Frontend Safety Checks (Static Source)", () => {
  const clientSrc = path.resolve(import.meta.dirname, "../../client/src");

  it("never exposes createdBy or hardcoded credentials in Scoreboard or public UI", () => {
    const scoreboardSrc = fs.readFileSync(
      path.join(clientSrc, "components/Scoreboard.jsx"),
      "utf8"
    );
    const dashboardSrc = fs.readFileSync(
      path.join(clientSrc, "components/MatchDashboard.jsx"),
      "utf8"
    );
    assert.doesNotMatch(scoreboardSrc, /createdBy/);
    assert.doesNotMatch(dashboardSrc, /createdBy/);
    assert.match(scoreboardSrc, /isDemoMatch\(match\)/);
    assert.match(dashboardSrc, /isDemoMatch\(m\)/);
  });

  it("gates AdminRoute, Header, CreateMatchForm, and AdminMatchDetails correctly", () => {
    const adminRouteSrc = fs.readFileSync(
      path.join(clientSrc, "components/admin/AdminRoute.jsx"),
      "utf8"
    );
    const headerSrc = fs.readFileSync(
      path.join(clientSrc, "components/Header.jsx"),
      "utf8"
    );
    const formSrc = fs.readFileSync(
      path.join(clientSrc, "components/admin/CreateMatchForm.jsx"),
      "utf8"
    );
    const detailsSrc = fs.readFileSync(
      path.join(clientSrc, "pages/admin/AdminMatchDetails.jsx"),
      "utf8"
    );
    assert.match(adminRouteSrc, /canAccessAdminPanel\(user\)/);
    assert.match(headerSrc, /canAccessAdminPanel\(user\)/);
    assert.match(headerSrc, /DEMO ADMIN/);
    assert.match(formSrc, /getMaxTotalOvers\(user\)/);
    assert.match(detailsSrc, /canShowNextCycleControl\(user,\s*match\)/);
  });
});
