import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  getTrustProxyHops,
  getTrustedClientIp,
  getTrustedSocketIp,
  normalizeIp,
} from "../src/utils/security.js";

describe("Phase 6E.3 SEC-04 — TRUST_PROXY_HOPS parsing", () => {
  it("defaults to 0 when missing, empty, or invalid", () => {
    assert.equal(getTrustProxyHops(undefined), 0);
    assert.equal(getTrustProxyHops(null), 0);
    assert.equal(getTrustProxyHops(""), 0);
    assert.equal(getTrustProxyHops("   "), 0);
    assert.equal(getTrustProxyHops("true"), 0);
    assert.equal(getTrustProxyHops("false"), 0);
    assert.equal(getTrustProxyHops("*"), 0);
    assert.equal(getTrustProxyHops("-1"), 0);
    assert.equal(getTrustProxyHops("1.5"), 0);
    assert.equal(getTrustProxyHops("1abc"), 0);
    assert.equal(getTrustProxyHops("loopback"), 0);
    assert.equal(getTrustProxyHops(-1), 0);
    assert.equal(getTrustProxyHops(1.5), 0);
    assert.equal(getTrustProxyHops(Number.NaN), 0);
    assert.equal(getTrustProxyHops(Number.POSITIVE_INFINITY), 0);
    assert.equal(getTrustProxyHops(Number.MAX_SAFE_INTEGER + 1), 0);
    assert.equal(getTrustProxyHops("6"), 0);
    assert.equal(getTrustProxyHops(6), 0);
    assert.equal(getTrustProxyHops("999999"), 0);
    assert.equal(getTrustProxyHops(999999), 0);
  });

  it("accepts integer hop counts from 0 through 5", () => {
    assert.equal(getTrustProxyHops("0"), 0);
    assert.equal(getTrustProxyHops("1"), 1);
    assert.equal(getTrustProxyHops(" 2 "), 2);
    assert.equal(getTrustProxyHops("5"), 5);
    assert.equal(getTrustProxyHops(0), 0);
    assert.equal(getTrustProxyHops(2), 2);
    assert.equal(getTrustProxyHops(5), 5);
  });
});

describe("Phase 6E.3 SEC-04 — WebSocket trusted client IP extraction", () => {
  it("ignores X-Forwarded-For completely when hops === 0", () => {
    const req = {
      socket: { remoteAddress: "::ffff:10.0.0.5" },
      headers: { "x-forwarded-for": "203.0.113.9, 198.51.100.2" },
    };
    assert.equal(getTrustedSocketIp(req, 0), "10.0.0.5");
    assert.equal(getTrustedSocketIp(req, "true"), "10.0.0.5");
    assert.equal(getTrustedSocketIp(req, "*"), "10.0.0.5");
    assert.equal(getTrustedSocketIp(req, 6), "10.0.0.5");
    assert.equal(getTrustedSocketIp(req, "999999"), "10.0.0.5");
  });

  it("selects the exact right-hand trusted hop and ignores spoofed leftmost values", () => {
    // client (203.0.113.9) spoofed 1.2.3.4 -> single proxy (10.0.0.1) appended 203.0.113.9
    const singleProxyReq = {
      socket: { remoteAddress: "10.0.0.1" },
      headers: { "x-forwarded-for": "1.2.3.4, 203.0.113.9" },
    };
    assert.equal(getTrustedSocketIp(singleProxyReq, 1), "203.0.113.9");

    // 2 trusted proxies: client (203.0.113.9) spoofed 1.2.3.4 -> edge appended 203.0.113.9 -> internal appended 198.51.100.2
    const twoProxyReq = {
      socket: { remoteAddress: "10.0.0.1" },
      headers: { "x-forwarded-for": "1.2.3.4, 203.0.113.9, 198.51.100.2" },
    };
    assert.equal(getTrustedSocketIp(twoProxyReq, 2), "203.0.113.9");
  });

  it("supports array X-Forwarded-For headers and IPv6 / IPv4-mapped IPv6 addresses", () => {
    const arrayReq = {
      socket: { remoteAddress: "10.0.0.1" },
      headers: { "x-forwarded-for": ["1.2.3.4", "::ffff:203.0.113.42"] },
    };
    assert.equal(getTrustedSocketIp(arrayReq, 1), "203.0.113.42");

    const ipv6Req = {
      socket: { remoteAddress: "10.0.0.1" },
      headers: { "x-forwarded-for": "2001:db8::1" },
    };
    assert.equal(getTrustedSocketIp(ipv6Req, 1), "2001:db8::1");
  });

  it("falls back safely to socket remoteAddress when forwarded chain is missing, too short, or malformed", () => {
    assert.equal(
      getTrustedSocketIp({ socket: { remoteAddress: "10.0.0.9" }, headers: {} }, 1),
      "10.0.0.9"
    );
    assert.equal(
      getTrustedSocketIp(
        { socket: { remoteAddress: "10.0.0.9" }, headers: { "x-forwarded-for": "   " } },
        1
      ),
      "10.0.0.9"
    );
    assert.equal(
      getTrustedSocketIp(
        {
          socket: { remoteAddress: "10.0.0.9" },
          headers: { "x-forwarded-for": "203.0.113.9" },
        },
        2
      ),
      "10.0.0.9"
    );
    assert.equal(
      getTrustedSocketIp(
        {
          socket: { remoteAddress: "10.0.0.9" },
          headers: { "x-forwarded-for": "1.2.3.4, not-an-ip" },
        },
        1
      ),
      "10.0.0.9"
    );
    assert.equal(
      getTrustedSocketIp(
        {
          socket: { remoteAddress: "10.0.0.9" },
          headers: { "x-forwarded-for": "203.0.113.9:8080" },
        },
        1
      ),
      "10.0.0.9"
    );
  });
});

describe("Phase 6E.3 SEC-04 — HTTP client IP compatibility", () => {
  it("preserves existing getTrustedClientIp and normalizeIp behavior", () => {
    assert.equal(normalizeIp("::ffff:127.0.0.1"), "127.0.0.1");
    assert.equal(getTrustedClientIp({ ip: "::ffff:203.0.113.5" }), "203.0.113.5");
    assert.equal(
      getTrustedClientIp({ socket: { remoteAddress: "127.0.0.1" } }),
      "127.0.0.1"
    );
    assert.equal(getTrustedClientIp({}), "unknown");
  });
});

describe("Phase 6E.3 SEC-04 — Express app trust proxy integration", () => {
  it("keeps Express trust proxy disabled (false) when TRUST_PROXY_HOPS is unset", async () => {
    const prev = process.env.TRUST_PROXY_HOPS;
    delete process.env.TRUST_PROXY_HOPS;
    try {
      const { default: app } = await import(`../src/app.js?t=default-${Date.now()}`);
      assert.equal(app.get("trust proxy"), false);
    } finally {
      if (prev === undefined) delete process.env.TRUST_PROXY_HOPS;
      else process.env.TRUST_PROXY_HOPS = prev;
    }
  });

  it("sets Express trust proxy strictly to integer hop count when TRUST_PROXY_HOPS=1", async () => {
    const prev = process.env.TRUST_PROXY_HOPS;
    process.env.TRUST_PROXY_HOPS = "1";
    try {
      const { default: app } = await import(`../src/app.js?t=hop1-${Date.now()}`);
      assert.equal(app.get("trust proxy"), 1);
    } finally {
      if (prev === undefined) delete process.env.TRUST_PROXY_HOPS;
      else process.env.TRUST_PROXY_HOPS = prev;
    }
  });

  it("keeps Express trust proxy disabled (false) for out-of-range or invalid values", async () => {
    const prev = process.env.TRUST_PROXY_HOPS;
    for (const badVal of ["6", "999999", "true", "*", "-1", "1.5"]) {
      process.env.TRUST_PROXY_HOPS = badVal;
      const { default: app } = await import(
        `../src/app.js?t=bad-${encodeURIComponent(badVal)}-${Date.now()}`
      );
      assert.equal(app.get("trust proxy"), false, `Expected false for ${badVal}`);
    }
    if (prev === undefined) delete process.env.TRUST_PROXY_HOPS;
    else process.env.TRUST_PROXY_HOPS = prev;
  });
});
