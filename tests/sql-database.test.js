// ========================================================
// CIS 483 / CIS 583 - Relational SQL Engine & Analytics Suite
// Verifies SQLite WAL tables, Foreign Keys (ON DELETE RESTRICT),
// soft-delete audit preservation, SQL views, and SQL tamper detection
// ========================================================

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createAppServer } = require("../server");

async function startTempServer(dataDir) {
  const server = createAppServer({ dataDir, enableRateLimit: false });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

test("Relational SQLite Engine, Views & Foreign-Key Integrity Suite", async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "campuseco-sql-"));
  let { server, baseUrl } = await startTempServer(dataDir);

  t.after(async () => {
    server.closeAllStreams();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  await t.test("SQLite WAL database initializes 7 relational tables and 3 analytical views", async () => {
    const dbFile = path.join(dataDir, "campuseco.sqlite");
    assert.ok(fs.existsSync(dbFile), "campuseco.sqlite should be created on disk");

    const db = server.store.db;
    const objects = db
      .prepare("SELECT type, name FROM sqlite_master WHERE type IN ('table', 'view') ORDER BY name ASC")
      .all();
    const names = new Set(objects.map(o => `${o.type}:${o.name}`));

    for (const required of [
      "table:users",
      "table:token_revocations",
      "table:campus_zones",
      "table:vehicles",
      "table:packages",
      "table:delivery_events",
      "table:dispatch_broadcasts",
      "view:v_zone_workload",
      "view:v_fleet_utilization",
      "view:v_environmental_impact"
    ]) {
      assert.ok(names.has(required), `Missing SQL schema object ${required}`);
    }
  });

  await t.test("GET /api/analytics executes live SQL JOIN/GROUP BY views and updates on mutations", async () => {
    const initialRes = await fetch(`${baseUrl}/api/analytics`);
    assert.equal(initialRes.status, 200);
    const initial = await initialRes.json();
    assert.equal(initial.zoneBreakdown.length, 5);
    assert.equal(initial.fleetUtilization.length, 3);
    assert.equal(initial.auditIntegrity.valid, true);
    assert.equal(initial.auditIntegrity.sqlWindowBrokenLinks, 0);

    const csuBefore = initial.zoneBreakdown.find(z => z.zoneCode === "CSU");
    assert.ok(csuBefore);

    // Login as operator with CSRF and register an Urgent CSU package
    const csrfRes = await fetch(`${baseUrl}/api/auth/csrf`);
    const csrfCookie = (csrfRes.headers.get("set-cookie") || "").split(";")[0];
    const { csrfToken } = await csrfRes.json();

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "hub_operator", password: "MaverickHub2026!" })
    });
    const { token } = await loginRes.json();

    const createRes = await fetch(`${baseUrl}/api/packages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        Cookie: csrfCookie,
        "X-CSRF-Token": csrfToken
      },
      body: JSON.stringify({
        tracking: "SQLTEST-01",
        destination: "Centennial Student Union — Locker Array A",
        size: "Large",
        weight: 8.5,
        priority: "Urgent"
      })
    });
    assert.equal(createRes.status, 201);

    const afterCreate = await (await fetch(`${baseUrl}/api/analytics`)).json();
    const csuAfter = afterCreate.zoneBreakdown.find(z => z.zoneCode === "CSU");
    assert.equal(csuAfter.totalParcels, csuBefore.totalParcels + 1);
    assert.equal(csuAfter.urgentOpen, csuBefore.urgentOpen + 1);

    // Soft-delete via API preserves delivery_events FK while incrementing cancelledHistoryPreserved
    const delRes = await fetch(`${baseUrl}/api/packages?tracking=SQLTEST-01`, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${token}`,
        Cookie: csrfCookie,
        "X-CSRF-Token": csrfToken
      }
    });
    assert.equal(delRes.status, 200);

    const afterDelete = await (await fetch(`${baseUrl}/api/analytics`)).json();
    assert.equal(afterDelete.cancelledHistoryPreserved, 1);
    assert.equal(afterDelete.auditIntegrity.valid, true);
  });

  await t.test("Foreign Key ON DELETE RESTRICT blocks hard deletion of referenced package rows", () => {
    const db = server.store.db;
    assert.throws(() => {
      db.prepare("DELETE FROM packages WHERE tracking_number = 'PKG84920'").run();
    }, /FOREIGN KEY constraint failed/i);
  });

  await t.test("Direct SQL row tampering in delivery_events is caught by /api/audit/verify", async () => {
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "hub_operator", password: "MaverickHub2026!" })
    });
    const { token } = await loginRes.json();

    // Directly mutate SQLite delivery_events row bypassing application hash chain
    server.store.db.prepare("UPDATE delivery_events SET detail = 'UNAUTHORIZED SQL EDIT' WHERE chain_index = 0").run();

    const verifyRes = await fetch(`${baseUrl}/api/audit/verify`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(verifyRes.status, 409);
    const verifyBody = await verifyRes.json();
    assert.equal(verifyBody.valid, false);
    assert.equal(verifyBody.brokenAtSeq, 1);
  });
});
