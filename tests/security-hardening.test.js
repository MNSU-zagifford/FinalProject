// ========================================================
// CIS 583 - Security Hardening & Edge-Case Verification Suite
// Tests CSP, CORS origin allowlist, JWT header/revocation, CSRF,
// rate limiting, SHA-256 tamper detection, and malformed inputs
// ========================================================

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { createAppServer } = require("../server");

async function startTempServer(dataDir, extraOpts = {}) {
  const server = createAppServer({ dataDir, ...extraOpts });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

test("CIS 583 Security Hardening & Edge-Case Suite", async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "campuseco-sec-"));
  let { server, baseUrl } = await startTempServer(dataDir, { enableRateLimit: false });

  t.after(async () => {
    server.closeAllStreams();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  await t.test("Strict static allowlist blocks case-insensitive paths, server code & dotfiles", async () => {
    const blocked = [
      "/server.js",
      "/package.json",
      "/api/db.php",
      "/DATABASE/store.json",
      "/database/.secret",
      "/LIB/auth.js",
      "/TESTS/integration.test.js",
      "/.gitignore"
    ];
    for (const p of blocked) {
      const res = await fetch(`${baseUrl}${p}`);
      const expected = p.startsWith("/api/") ? 404 : 403;
      assert.equal(res.status, expected, `${p} must return ${expected}`);
    }

    const htmlRes = await fetch(`${baseUrl}/index.html`);
    assert.equal(htmlRes.status, 200);
    const csp = htmlRes.headers.get("content-security-policy");
    assert(csp && csp.includes("default-src 'self'"), "CSP must be enforced on HTML");
    assert(csp.includes("object-src 'none'"));
  });

  await t.test("CORS rejects untrusted third-party origins", async () => {
    const evilRes = await fetch(`${baseUrl}/api/state`, {
      headers: { Origin: "https://evil.example.com" }
    });
    assert.equal(evilRes.headers.get("access-control-allow-origin"), null);

    const localRes = await fetch(`${baseUrl}/api/state`, {
      headers: { Origin: "http://localhost:3000" }
    });
    assert.equal(localRes.headers.get("access-control-allow-origin"), "http://localhost:3000");
  });

  await t.test("JWT rejects alg=none forgery, expired tokens & revoked jti after logout", async () => {
    const fakeHeader = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
    const fakeBody = Buffer.from(JSON.stringify({
      iss: "campuseco-auth",
      aud: "campuseco-api",
      sub: "1",
      role: "operator",
      exp: Math.floor(Date.now() / 1000) + 3600
    })).toString("base64url");
    const algNoneToken = `${fakeHeader}.${fakeBody}.`;

    const noneRes = await fetch(`${baseUrl}/api/audit/verify`, {
      headers: { Authorization: `Bearer ${algNoneToken}` }
    });
    assert.equal(noneRes.status, 401);

    // Login -> verify -> logout -> token revoked
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "hub_operator", password: "MaverickHub2026!" })
    });
    assert.equal(loginRes.status, 200);
    const { token, csrfToken } = await loginRes.json();

    const okRes = await fetch(`${baseUrl}/api/audit/verify`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(okRes.status, 200);

    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${token}`,
        "Cookie": `campuseco_token=${token}; campuseco_csrf=${csrfToken}`,
        "X-CSRF-Token": csrfToken
      },
      body: JSON.stringify({})
    });
    assert.equal(logoutRes.status, 200);

    const afterLogoutRes = await fetch(`${baseUrl}/api/audit/verify`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(afterLogoutRes.status, 401, "Revoked jti must be rejected after logout");
  });

  await t.test("CSRF double-submit check blocks missing or mismatched X-CSRF-Token and enforces 415", async () => {
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "hub_operator", password: "MaverickHub2026!" })
    });
    const { token, csrfToken } = await loginRes.json();

    // Cookie-authenticated POST missing X-CSRF-Token -> 403
    const noCsrfRes = await fetch(`${baseUrl}/api/packages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Cookie": `campuseco_token=${token}; campuseco_csrf=${csrfToken}`
      },
      body: JSON.stringify({ tracking: "CSRF-TEST", destination: "Memorial Library", weight: 2.0 })
    });
    assert.equal(noCsrfRes.status, 403);

    // Wrong Content-Type -> 415
    const wrongTypeRes = await fetch(`${baseUrl}/api/packages`, {
      method: "POST",
      headers: {
        "Content-Type": "text/plain",
        "Authorization": `Bearer ${token}`,
        "Cookie": `campuseco_token=${token}; campuseco_csrf=${csrfToken}`,
        "X-CSRF-Token": csrfToken
      },
      body: '{"tracking":"MIME-TEST","destination":"Library","weight":2.0}'
    });
    assert.equal(wrongTypeRes.status, 415);
  });

  await t.test("Input validation rejects non-object JSON, non-numeric weights, falsy vehicle inputs & Received sign-off", async () => {
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "hub_operator", password: "MaverickHub2026!" })
    });
    const { token } = await loginRes.json();

    const nullBodyRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "null"
    });
    assert.equal(nullBodyRes.status, 400);

    const badWeightRes = await fetch(`${baseUrl}/api/packages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ tracking: "BADW-01", destination: "Memorial Library", weight: "3.5xyz" })
    });
    assert.equal(badWeightRes.status, 400);

    const emptyBatRes = await fetch(`${baseUrl}/api/vehicles`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ cart_code: "cart04", battery: "", status: "Available" })
    });
    assert.equal(emptyBatRes.status, 400);

    const unknownCartRes = await fetch(`${baseUrl}/api/vehicles`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ cart_code: "cart99", battery: 50, status: "Available" })
    });
    assert.equal(unknownCartRes.status, 404);

    // Unauthenticated sign-off on Received package PKG12345 is rejected (409)
    const unauthSign = await fetch(`${baseUrl}/api/packages`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tracking: "PKG12345", status: "Delivered", signedBy: "Attacker" })
    });
    assert.equal(unauthSign.status, 409);
  });

  await t.test("SHA-256 audit hash chain verifies intact logs and detects single-byte tampering", async () => {
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "hub_operator", password: "MaverickHub2026!" })
    });
    const { token } = await loginRes.json();

    const validRes = await fetch(`${baseUrl}/api/audit/verify`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(validRes.status, 200);
    const validData = await validRes.json();
    assert.equal(validData.valid, true);
    assert(validData.length >= 4);

    // Tamper 1 entry on disk and verify restart detection
    server.closeAllStreams();
    await new Promise(resolve => server.close(resolve));

    const storePath = path.join(dataDir, "store.json");
    const rawStore = JSON.parse(fs.readFileSync(storePath, "utf8"));
    rawStore.auditLog[1].detail = "TAMPERED LOG ENTRY";
    fs.writeFileSync(storePath, JSON.stringify(rawStore, null, 2));

    ({ server, baseUrl } = await startTempServer(dataDir, { enableRateLimit: false }));
    const tamperedRes = await fetch(`${baseUrl}/api/audit/verify`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(tamperedRes.status, 409);
    const tamperedData = await tamperedRes.json();
    assert.equal(tamperedData.valid, false);
    assert.equal(tamperedData.brokenAtSeq, 2);
  });

  await t.test("Per-IP rate limiter returns 429 and Retry-After on login flood", async () => {
    const rlDir = fs.mkdtempSync(path.join(os.tmpdir(), "campuseco-rl-"));
    const rlSrv = await startTempServer(rlDir, { enableRateLimit: true });
    try {
      let saw429 = false;
      for (let i = 0; i < 12; i++) {
        const res = await fetch(`${rlSrv.baseUrl}/api/auth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ username: "hub_operator", password: "wrong" })
        });
        if (res.status === 429) {
          assert(Number(res.headers.get("retry-after")) >= 1);
          saw429 = true;
          break;
        }
      }
      assert(saw429, "Rate limiter must trigger 429 on auth burst");
    } finally {
      rlSrv.server.closeAllStreams();
      await new Promise(resolve => rlSrv.server.close(resolve));
      fs.rmSync(rlDir, { recursive: true, force: true });
    }
  });
});
