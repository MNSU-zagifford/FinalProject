// ========================================================
// CIS 483 - MNSU CampusEco Production Integration Test Suite
// Tests RBAC auth, scrypt hashing, CRUD, persistence, SSE, and security
// ========================================================

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createAppServer } = require("../server");

async function startTempServer(dataDir) {
  const server = createAppServer({ dataDir });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

test("MNSU CampusEco Production Suite", async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "campuseco-test-"));
  let { server, baseUrl } = await startTempServer(dataDir);

  t.after(async () => {
    for (const c of server.sseClients) {
      try { c.end(); } catch (e) {}
    }
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  let operatorToken = "";
  let courierToken = "";

  await t.test("Health endpoint and security headers return expected status", async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    assert.equal(res.headers.get("cache-control"), "no-store");

    const health = await res.json();
    assert.equal(health.status, "ok");
    assert.ok(["sqlite-wal-acid", "atomic-json-store"].includes(health.storage));
    assert.equal(health.packages, 5);
  });

  await t.test("Sensitive directories (database, lib, dotfiles) are blocked from static download", async () => {
    for (const blocked of ["/database/store.json", "/database/.secret", "/lib/auth.js", "/.gitignore"]) {
      const res = await fetch(`${baseUrl}${blocked}`);
      assert.equal(res.status, 403, `${blocked} must be forbidden`);
    }
  });

  await t.test("RBAC rejects unauthenticated staff writes with 401", async () => {
    const postRes = await fetch(`${baseUrl}/api/packages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tracking: "UNAUTH01", destination: "Memorial Library", weight: 2.0 })
    });
    assert.equal(postRes.status, 401);

    const vehRes = await fetch(`${baseUrl}/api/vehicles`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cart_code: "cart04", battery: 50, status: "Charging" })
    });
    assert.equal(vehRes.status, 401);
  });

  await t.test("Staff login uses scrypt verification and enforces role permissions", async () => {
    const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "hub_operator", password: "wrong-password" })
    });
    assert.equal(badLogin.status, 401);

    const opRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "hub_operator", password: "MaverickHub2026!" })
    });
    assert.equal(opRes.status, 200);
    const opData = await opRes.json();
    assert.equal(opData.user.role, "operator");
    operatorToken = opData.token;

    const drvRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "ecocart_driver", password: "EcoCart2026!" })
    });
    assert.equal(drvRes.status, 200);
    const drvData = await drvRes.json();
    assert.equal(drvData.user.role, "courier");
    courierToken = drvData.token;

    // Courier cannot create packages at Hub (403 Forbidden)
    const forbidRes = await fetch(`${baseUrl}/api/packages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${courierToken}`
      },
      body: JSON.stringify({ tracking: "DRV-FORBID", destination: "Armstrong Hall", weight: 2.0 })
    });
    assert.equal(forbidRes.status, 403);
  });

  await t.test("Full workflow: Operator register -> Courier advance -> Recipient sign-off -> CSV -> Delete", async () => {
    // 1. Register PROD-2026
    const regRes = await fetch(`${baseUrl}/api/packages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${operatorToken}`
      },
      body: JSON.stringify({
        tracking: "PROD-2026",
        destination: "Trafton Science Center",
        size: "Medium",
        weight: 4.5,
        priority: "Urgent"
      })
    });
    assert.equal(regRes.status, 201);

    // 2. Duplicate tracking returns 409 Conflict
    const dupRes = await fetch(`${baseUrl}/api/packages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${operatorToken}`
      },
      body: JSON.stringify({ tracking: "PROD-2026", destination: "Memorial Library", weight: 1.5 })
    });
    assert.equal(dupRes.status, 409);

    // 3. Courier advances status to Loaded & persists battery report
    const advRes = await fetch(`${baseUrl}/api/packages`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${courierToken}`
      },
      body: JSON.stringify({ tracking: "PROD-2026", status: "Loaded" })
    });
    assert.equal(advRes.status, 200);

    const batRes = await fetch(`${baseUrl}/api/vehicles`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${courierToken}`
      },
      body: JSON.stringify({ cart_code: "cart04", battery: 67, status: "On Delivery" })
    });
    assert.equal(batRes.status, 200);

    // 3b. Moving PROD-2026 to En Route drives real /api/telemetry destination & speed
    const enRouteRes = await fetch(`${baseUrl}/api/packages`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${courierToken}`
      },
      body: JSON.stringify({ tracking: "PROD-2026", status: "En Route" })
    });
    assert.equal(enRouteRes.status, 200);

    const tel = await (await fetch(`${baseUrl}/api/telemetry`)).json();
    assert.equal(tel.activeTracking, "PROD-2026");
    assert(tel.destination.includes("Trafton Science Center"));
    assert(tel.speedMph > 0);

    // 3c. Operator broadcasts dispatch memo via AngularJS backend route
    const dispRes = await fetch(`${baseUrl}/api/dispatch`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${operatorToken}`
      },
      body: JSON.stringify({ note: "Proceed to Trafton Science loading dock", view: "active" })
    });
    assert.equal(dispRes.status, 200);

    // 4. Recipient updates preferences and signs electronically without staff login
    const prefRes = await fetch(`${baseUrl}/api/packages`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tracking: "PROD-2026",
        preferredLocation: "Smart Campus Locker (CSU)",
        handoffMode: "Contactless Smart Locker",
        recipientEmail: "maverick@mnsu.edu"
      })
    });
    assert.equal(prefRes.status, 200);

    const signRes = await fetch(`${baseUrl}/api/packages`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tracking: "PROD-2026", status: "Delivered", signedBy: "Pratik Niroula" })
    });
    assert.equal(signRes.status, 200);
    const signedPkg = await signRes.json();
    assert.equal(signedPkg.package.status, "Delivered");
    assert.equal(signedPkg.package.signedBy, "Pratik Niroula");

    // 4b. Duplicate signature attempt is blocked (409 Conflict)
    const doubleSignRes = await fetch(`${baseUrl}/api/packages`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tracking: "PROD-2026", status: "Delivered", signedBy: "Tamper User" })
    });
    assert.equal(doubleSignRes.status, 409);

    // 5. Operator CSV manifest export works
    const csvRes = await fetch(`${baseUrl}/api/packages/export.csv`, {
      headers: { "Authorization": `Bearer ${operatorToken}` }
    });
    assert.equal(csvRes.status, 200);
    const csvText = await csvRes.text();
    assert(csvText.includes("PROD-2026"));
    assert(csvText.includes("Pratik Niroula"));

    // 6. Server restart preserves packages, vehicle battery reports, dispatch, and audit events
    for (const c of server.sseClients) { try { c.end(); } catch (e) {} }
    await new Promise(resolve => server.close(resolve));
    ({ server, baseUrl } = await startTempServer(dataDir));

    const stateAfterRestart = await (await fetch(`${baseUrl}/api/state`)).json();
    const persistedPkg = stateAfterRestart.packages.find(p => p.tracking === "PROD-2026");
    assert(persistedPkg, "PROD-2026 must persist across server restarts");
    assert.equal(persistedPkg.signedBy, "Pratik Niroula");
    assert.equal(stateAfterRestart.vehicles[0].battery, 66);
    assert.equal(stateAfterRestart.dispatch.note, "Proceed to Trafton Science loading dock");
    assert(stateAfterRestart.events.some(e => e.tracking === "PROD-2026"), "Audit events must persist");

    // 7. Operator deletes PROD-2026 cleanly
    const delRes = await fetch(`${baseUrl}/api/packages?tracking=PROD-2026`, {
      method: "DELETE",
      headers: { "Authorization": `Bearer ${operatorToken}` }
    });
    assert.equal(delRes.status, 200);
  });

  await t.test("Real-time SSE /api/stream pushes initial state_update event", async () => {
    const controller = new AbortController();
    const res = await fetch(`${baseUrl}/api/stream`, { signal: controller.signal });
    assert.equal(res.status, 200);
    assert(res.headers.get("content-type").includes("text/event-stream"));

    const reader = res.body.getReader();
    const { value } = await reader.read();
    const chunk = new TextDecoder().decode(value);
    assert(chunk.includes("event: state_update"));
    controller.abort();
  });

  await t.test("Public /api/auth/register enforces recipient role and prevents privilege escalation", async () => {
    const regRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: "student_alex",
        email: "alex@mnsu.edu",
        password: "StrongPassword123!",
        role: "operator" // Attempt privilege escalation
      })
    });
    assert.equal(regRes.status, 201);
    const data = await regRes.json();
    assert.equal(data.user.role, "recipient");
  });
});
