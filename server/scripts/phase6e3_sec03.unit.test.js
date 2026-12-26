import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertSafeTestMatchId } from "./testDbGuard.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const LEGACY_SCRIPTS = [
  "verifyDelivery.integration.js",
  "verifyPredictions.integration.js",
  "verifyChatAi.integration.js",
];

describe("Phase 6E.3 SEC-03 — testDbGuard match ID prefix validation", () => {
  it("accepts all five allowed test match ID prefixes", () => {
    const validIds = [
      "phase6b2-test-abc123",
      "phase6c4-test-abc123",
      "test-delivery-abc123",
      "test-pred-abc123",
      "test-chat-abc123",
    ];

    for (const id of validIds) {
      assert.doesNotThrow(
        () => assertSafeTestMatchId(id),
        `Expected "${id}" to be accepted`
      );
    }
  });

  it("rejects demo, arbitrary IDs, empty string, null, and disallowed prefixes", () => {
    const invalidIds = [
      "demo",
      "DEMO",
      "m-123",
      "m-76772ba611ab",
      "prod-match-1",
      "test-other-123",
      "",
      "   ",
      null,
      undefined,
      123,
    ];

    for (const id of invalidIds) {
      assert.throws(
        () => assertSafeTestMatchId(id),
        /Unsafe test matchId rejected/,
        `Expected ${JSON.stringify(id)} to be rejected`
      );
    }
  });
});

describe("Phase 6E.3 SEC-03 — Legacy integration script static safety checks", () => {
  for (const filename of LEGACY_SCRIPTS) {
    it(`${filename} uses testDbGuard exclusively with no direct connectDB, dotenv/config, or rs0 check`, () => {
      const content = fs.readFileSync(path.join(__dirname, filename), "utf8");

      assert.doesNotMatch(
        content,
        /import\s+["']dotenv\/config["']/,
        `${filename} must not import dotenv/config directly`
      );
      assert.doesNotMatch(
        content,
        /connectDB/,
        `${filename} must not reference or import connectDB`
      );
      assert.doesNotMatch(
        content,
        /mongoose\.disconnect\s*\(/,
        `${filename} must use disconnectVerifiedTestDB instead of mongoose.disconnect()`
      );
      assert.doesNotMatch(
        content,
        /process\.env\.MONGO_URI/,
        `${filename} must not require or reference process.env.MONGO_URI`
      );
      assert.doesNotMatch(
        content,
        /assert\.equal\s*\(\s*info\.setName\s*,\s*["']rs0["']\s*\)/,
        `${filename} must not hardcode info.setName === "rs0"`
      );

      assert.match(content, /from\s+["']\.\/testDbGuard\.js["']/);
      assert.match(content, /connectVerifiedTestDB\s*\(\s*\)/);
      assert.match(content, /disconnectVerifiedTestDB\s*\(\s*\)/);
      assert.match(content, /assertSafeTestMatchId\s*\(/);
    });
  }

  it("verifyDelivery.integration.js keeps non-empty replica-set name check and demo baseline guard", () => {
    const content = fs.readFileSync(
      path.join(__dirname, "verifyDelivery.integration.js"),
      "utf8"
    );
    assert.match(content, /typeof\s+info\.setName\s*===\s*["']string["']/);
    assert.match(content, /!baselineCounts\.demoExists/);
    assert.match(content, /Ball\.deleteMany\(\{\s*matchId:\s*\{\s*\$in:\s*createdMatchIds\s*\}\s*\}\)/);
  });
});
