// ========================================================
// CIS 483 / CIS 583 - MNSU CampusEco Relational SQL Engine
// Built-in node:sqlite (WAL + Foreign Keys + Views + Window Analytics)
// Zero external npm dependencies; inspectable via /usr/bin/sqlite3
// ========================================================

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { appendAuditEntry, verifyAuditChain, GENESIS_HASH } = require("./audit-chain");

let DatabaseSync = null;
try {
  // Suppress experimental SQLite warning noise while loading built-in node:sqlite
  const origEmitWarning = process.emitWarning;
  process.emitWarning = (warning, ...args) => {
    const msg = typeof warning === "string" ? warning : (warning && warning.message) || "";
    if (msg.includes("SQLite is an experimental feature")) return;
    return origEmitWarning.call(process, warning, ...args);
  };
  ({ DatabaseSync } = require("node:sqlite"));
} catch (_) {
  DatabaseSync = null;
}

const CAMPUS_ZONES = [
  { code: "HUB", name: "Ellis Ave Perimeter Hub", lat: 44.149410, lng: -93.995120, pct: 8, capacity: 120 },
  { code: "ML",  name: "Memorial Library Corridor", lat: 44.147218, lng: -93.998780, pct: 30, capacity: 48 },
  { code: "CSU", name: "Centennial Student Union", lat: 44.146350, lng: -94.000420, pct: 52, capacity: 80 },
  { code: "JSR", name: "Julia Sears Residence Hall", lat: 44.145520, lng: -94.002150, pct: 74, capacity: 64 },
  { code: "TSC", name: "Trafton Science Center", lat: 44.144810, lng: -93.997640, pct: 92, capacity: 52 }
];

function resolveZoneCode(destination = "") {
  const d = String(destination).toLowerCase();
  if (d.includes("trafton") || d.includes("armstrong") || d.includes("wissink")) return "TSC";
  if (d.includes("julia") || d.includes("preska") || d.includes("crawford") || d.includes("mcelroy") || d.includes("residence")) return "JSR";
  if (d.includes("union") || d.includes("csu") || d.includes("locker")) return "CSU";
  if (d.includes("ellis") || d.includes("hub")) return "HUB";
  return "ML";
}

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const suffix = crypto.randomBytes(4).toString("hex");
  const tmpPath = `${filePath}.tmp.${process.pid}.${suffix}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n");
  fs.renameSync(tmpPath, filePath);
}

function createSqliteStore(dataDir, defaults) {
  if (!DatabaseSync) return null;

  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, "campuseco.sqlite");
  const mirrorPath = path.join(dataDir, "store.json");
  const legacyPackagesPath = path.join(dataDir, "packages.json");
  const dbExisted = fs.existsSync(dbPath);

  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS meta_state (
      key TEXT PRIMARY KEY,
      int_val INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('operator', 'courier', 'recipient')),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS token_revocations (
      jti TEXT PRIMARY KEY,
      exp_epoch INTEGER NOT NULL,
      revoked_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_rev_exp ON token_revocations(exp_epoch);

    CREATE TABLE IF NOT EXISTS campus_zones (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      zone_code TEXT NOT NULL UNIQUE,
      zone_name TEXT NOT NULL,
      latitude REAL NOT NULL,
      longitude REAL NOT NULL,
      corridor_pct INTEGER NOT NULL,
      locker_capacity INTEGER NOT NULL DEFAULT 40
    );

    CREATE TABLE IF NOT EXISTS vehicles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      cart_code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL UNIQUE,
      battery_level INTEGER NOT NULL DEFAULT 100 CHECK (battery_level BETWEEN 0 AND 100),
      status TEXT NOT NULL DEFAULT 'Available' CHECK (status IN ('Available', 'On Delivery', 'Charging', 'Maintenance')),
      current_zone_id INTEGER NULL REFERENCES campus_zones(id) ON DELETE SET NULL,
      latitude REAL NOT NULL DEFAULT 44.147218,
      longitude REAL NOT NULL DEFAULT -93.998780,
      speed_mph REAL NOT NULL DEFAULT 0.0,
      display_order INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS packages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tracking_number TEXT NOT NULL UNIQUE,
      destination TEXT NOT NULL,
      zone_id INTEGER NULL REFERENCES campus_zones(id) ON DELETE SET NULL,
      assigned_vehicle_id INTEGER NULL REFERENCES vehicles(id) ON DELETE SET NULL,
      battery_deducted INTEGER NOT NULL DEFAULT 0,
      size TEXT NOT NULL DEFAULT 'Medium' CHECK (size IN ('Small', 'Medium', 'Large')),
      weight REAL NOT NULL DEFAULT 1.0 CHECK (weight >= 0.1 AND weight <= 100.0),
      priority TEXT NOT NULL DEFAULT 'Normal' CHECK (priority IN ('Normal', 'Urgent')),
      status TEXT NOT NULL DEFAULT 'Received' CHECK (status IN ('Received', 'Loaded', 'En Route', 'Delivered')),
      signed_by TEXT NULL,
      signed_at TEXT NULL,
      preferred_location TEXT NULL,
      handoff_mode TEXT NULL,
      recipient_email TEXT NULL,
      deleted_at TEXT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_pkg_active_status ON packages(deleted_at, status);
    CREATE INDEX IF NOT EXISTS idx_pkg_priority ON packages(priority, status);
    CREATE INDEX IF NOT EXISTS idx_pkg_zone ON packages(zone_id);

    CREATE TABLE IF NOT EXISTS delivery_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chain_index INTEGER NOT NULL UNIQUE,
      package_id INTEGER NULL REFERENCES packages(id) ON DELETE RESTRICT,
      package_tracking TEXT NOT NULL,
      actor TEXT NOT NULL,
      kind TEXT NOT NULL,
      detail TEXT NOT NULL,
      prev_hash TEXT NOT NULL,
      event_hash TEXT NOT NULL,
      logged_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ev_tracking ON delivery_events(package_tracking);

    CREATE TABLE IF NOT EXISTS dispatch_broadcasts (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      note TEXT NOT NULL,
      route_filter TEXT NOT NULL DEFAULT 'active',
      updated_by TEXT NOT NULL DEFAULT 'hub_operator',
      updated_at TEXT NOT NULL
    );

    CREATE VIEW IF NOT EXISTS v_zone_workload AS
    SELECT
      z.zone_code AS zoneCode,
      z.zone_name AS zoneName,
      z.corridor_pct AS corridorPct,
      z.locker_capacity AS lockerCapacity,
      COUNT(p.id) AS totalParcels,
      COALESCE(SUM(CASE WHEN p.status <> 'Delivered' THEN 1 ELSE 0 END), 0) AS activeParcels,
      COALESCE(SUM(CASE WHEN p.priority = 'Urgent' AND p.status <> 'Delivered' THEN 1 ELSE 0 END), 0) AS urgentOpen,
      ROUND(COALESCE(SUM(p.weight), 0), 2) AS totalWeightLbs
    FROM campus_zones z
    LEFT JOIN packages p ON p.zone_id = z.id AND p.deleted_at IS NULL
    GROUP BY z.id
    ORDER BY z.corridor_pct ASC;

    CREATE VIEW IF NOT EXISTS v_fleet_utilization AS
    SELECT
      v.cart_code AS cartCode,
      v.name AS vehicleName,
      v.battery_level AS battery,
      v.status AS status,
      v.speed_mph AS speedMph,
      z.zone_code AS currentZone,
      COUNT(p.id) AS assignedParcels,
      ROUND(COALESCE(SUM(p.weight), 0), 2) AS payloadLbs
    FROM vehicles v
    LEFT JOIN campus_zones z ON z.id = v.current_zone_id
    LEFT JOIN packages p
      ON p.assigned_vehicle_id = v.id
     AND p.deleted_at IS NULL
     AND p.status IN ('Loaded', 'En Route')
    GROUP BY v.id
    ORDER BY v.display_order ASC, v.id ASC;

    CREATE VIEW IF NOT EXISTS v_environmental_impact AS
    SELECT
      COUNT(*) AS totalManifestParcels,
      COALESCE(SUM(CASE WHEN status = 'Delivered' THEN 1 ELSE 0 END), 0) AS completedDeliveries,
      COALESCE(SUM(CASE WHEN status IN ('Loaded', 'En Route') THEN 1 ELSE 0 END), 0) AS activeTransitDeliveries,
      ROUND(COALESCE(SUM(weight), 0), 2) AS totalWeightLbs,
      ROUND(
        COALESCE(SUM(
          CASE
            WHEN status = 'Delivered' THEN 0.65 + (weight * 0.04)
            WHEN status IN ('Loaded', 'En Route') THEN 0.25
            ELSE 0
          END
        ), 0),
        2
      ) AS co2SavedLbs,
      ROUND(
        COALESCE(SUM(
          CASE
            WHEN status = 'Delivered' THEN 0.80
            WHEN status IN ('Loaded', 'En Route') THEN 0.35
            ELSE 0
          END
        ), 0),
        2
      ) AS zeroEmissionMiles
    FROM packages
    WHERE deleted_at IS NULL;
  `);

  // Seed campus_zones idempotently
  const insZone = db.prepare(`
    INSERT OR IGNORE INTO campus_zones (zone_code, zone_name, latitude, longitude, corridor_pct, locker_capacity)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  for (const z of CAMPUS_ZONES) {
    insZone.run(z.code, z.name, z.lat, z.lng, z.pct, z.capacity);
  }

  const zoneIdByCode = new Map();
  for (const row of db.prepare("SELECT id, zone_code FROM campus_zones").all()) {
    zoneIdByCode.set(row.zone_code, row.id);
  }

  // Hydrate initial state from existing SQLite DB, existing store.json mirror, or clean defaults
  let state = {
    version: 1,
    packages: defaults.packages.map(p => ({ ...p })),
    vehicles: defaults.vehicles.map(v => ({ ...v })),
    auditLog: defaults.createDefaultAuditLog(),
    events: [],
    users: defaults.createDefaultUsers(),
    revokedTokens: [],
    dispatch: {
      note: "EcoCart 04 en route to Centennial Student Union with priority packages.",
      view: "active",
      updatedBy: "hub_operator",
      updatedAt: new Date().toISOString()
    }
  };
  state.events = state.auditLog.slice(-50).reverse();

  function persistStateToSql() {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("INSERT INTO meta_state (key, int_val) VALUES ('version', ?) ON CONFLICT(key) DO UPDATE SET int_val = excluded.int_val")
        .run(state.version);

      // Users
      const upUser = db.prepare(`
        INSERT INTO users (id, username, email, password_hash, role)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(username) DO UPDATE SET
          email = excluded.email,
          password_hash = excluded.password_hash,
          role = excluded.role
      `);
      for (const u of state.users) {
        upUser.run(u.id || null, u.username, u.email, u.passwordHash, u.role || "recipient");
      }

      // Revoked JWT tokens
      db.prepare("DELETE FROM token_revocations WHERE exp_epoch <= ?").run(Math.floor(Date.now() / 1000));
      const insRev = db.prepare("INSERT OR REPLACE INTO token_revocations (jti, exp_epoch) VALUES (?, ?)");
      for (const r of state.revokedTokens) {
        insRev.run(r.jti, r.exp);
      }

      // Vehicles
      const upVeh = db.prepare(`
        INSERT INTO vehicles (cart_code, name, battery_level, status, current_zone_id, latitude, longitude, speed_mph, display_order)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(cart_code) DO UPDATE SET
          name = excluded.name,
          battery_level = excluded.battery_level,
          status = excluded.status,
          current_zone_id = excluded.current_zone_id,
          latitude = excluded.latitude,
          longitude = excluded.longitude,
          speed_mph = excluded.speed_mph,
          display_order = excluded.display_order
      `);
      state.vehicles.forEach((v, idx) => {
        const zId = zoneIdByCode.get(v.id === "cart07" ? "HUB" : v.id === "cart11" ? "CSU" : "ML") || null;
        upVeh.run(
          v.id,
          v.name,
          Number(v.battery ?? 100),
          v.status || "Available",
          zId,
          Number(v.latitude ?? 44.147218),
          Number(v.longitude ?? -93.998780),
          Number(v.speedMph ?? 0),
          idx
        );
      });

      const vehIdByName = new Map();
      for (const row of db.prepare("SELECT id, name FROM vehicles").all()) {
        vehIdByName.set(row.name, row.id);
      }

      // Soft-delete any packages removed from active state.packages (preserving FK references in delivery_events)
      const activeTrackings = new Set(state.packages.map(p => p.tracking.toUpperCase()));
      const existingRows = db.prepare("SELECT id, tracking_number, deleted_at FROM packages").all();
      const softDel = db.prepare("UPDATE packages SET deleted_at = datetime('now') WHERE id = ?");
      for (const row of existingRows) {
        if (!row.deleted_at && !activeTrackings.has(String(row.tracking_number).toUpperCase())) {
          softDel.run(row.id);
        }
      }

      // Upsert active packages
      const upPkg = db.prepare(`
        INSERT INTO packages (
          tracking_number, destination, zone_id, assigned_vehicle_id, battery_deducted,
          size, weight, priority, status, signed_by, signed_at,
          preferred_location, handoff_mode, recipient_email, deleted_at, sort_order
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
        ON CONFLICT(tracking_number) DO UPDATE SET
          destination = excluded.destination,
          zone_id = excluded.zone_id,
          assigned_vehicle_id = excluded.assigned_vehicle_id,
          battery_deducted = excluded.battery_deducted,
          size = excluded.size,
          weight = excluded.weight,
          priority = excluded.priority,
          status = excluded.status,
          signed_by = excluded.signed_by,
          signed_at = excluded.signed_at,
          preferred_location = excluded.preferred_location,
          handoff_mode = excluded.handoff_mode,
          recipient_email = excluded.recipient_email,
          deleted_at = NULL,
          sort_order = excluded.sort_order
      `);
      state.packages.forEach((p, idx) => {
        const zId = zoneIdByCode.get(resolveZoneCode(p.destination)) || null;
        const vId = p.assignedVehicle ? (vehIdByName.get(p.assignedVehicle) || null) : null;
        const w = Math.min(100, Math.max(0.1, Number(p.weight) || 1.0));
        upPkg.run(
          p.tracking,
          p.destination,
          zId,
          vId,
          p.batteryDeducted ? 1 : 0,
          p.size || "Medium",
          w,
          p.priority || "Normal",
          p.status || "Received",
          p.signedBy || null,
          p.signedAt || null,
          p.preferredLocation || null,
          p.handoffMode || null,
          p.recipientEmail || null,
          idx
        );
      });

      const pkgIdByTracking = new Map();
      for (const row of db.prepare("SELECT id, tracking_number FROM packages").all()) {
        pkgIdByTracking.set(String(row.tracking_number).toUpperCase(), row.id);
      }

      // Append any new auditLog entries into delivery_events
      const insEv = db.prepare(`
        INSERT OR IGNORE INTO delivery_events (
          chain_index, package_id, package_tracking, actor, kind, detail, prev_hash, event_hash, logged_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const ev of state.auditLog) {
        const pid = pkgIdByTracking.get(String(ev.tracking || "").toUpperCase()) || null;
        insEv.run(
          ev.seq - 1,
          pid,
          String(ev.tracking || ""),
          String(ev.actor || "system"),
          String(ev.kind || "Status"),
          String(ev.detail || ""),
          ev.prevHash,
          ev.eventHash,
          ev.at
        );
      }

      // Dispatch broadcast
      db.prepare(`
        INSERT INTO dispatch_broadcasts (id, note, route_filter, updated_by, updated_at)
        VALUES (1, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          note = excluded.note,
          route_filter = excluded.route_filter,
          updated_by = excluded.updated_by,
          updated_at = excluded.updated_at
      `).run(
        state.dispatch.note,
        state.dispatch.view || "active",
        state.dispatch.updatedBy || "hub_operator",
        state.dispatch.updatedAt || new Date().toISOString()
      );

      db.exec("COMMIT");
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch (_) {}
      throw err;
    }
  }

  function loadStateFromSql() {
    const verRow = db.prepare("SELECT int_val FROM meta_state WHERE key = 'version'").get();
    if (verRow && Number.isInteger(verRow.int_val)) state.version = verRow.int_val;

    const uRows = db.prepare("SELECT id, username, email, password_hash, role FROM users ORDER BY id ASC").all();
    if (uRows.length) {
      state.users = uRows.map(u => ({
        id: u.id,
        username: u.username,
        email: u.email,
        passwordHash: u.password_hash,
        role: u.role
      }));
    }

    const now = Math.floor(Date.now() / 1000);
    state.revokedTokens = db
      .prepare("SELECT jti, exp_epoch FROM token_revocations WHERE exp_epoch > ?")
      .all(now)
      .map(r => ({ jti: r.jti, exp: r.exp_epoch }));

    const vRows = db.prepare(`
      SELECT cart_code, name, battery_level, status, latitude, longitude, speed_mph
      FROM vehicles ORDER BY display_order ASC, id ASC
    `).all();
    if (vRows.length) {
      state.vehicles = vRows.map(v => ({
        id: v.cart_code,
        name: v.name,
        battery: v.battery_level,
        status: v.status,
        latitude: v.latitude,
        longitude: v.longitude,
        speedMph: v.speed_mph
      }));
    }

    const pRows = db.prepare(`
      SELECT p.tracking_number, p.destination, v.name AS assigned_vehicle, p.battery_deducted,
             p.size, p.weight, p.priority, p.status, p.signed_by, p.signed_at,
             p.preferred_location, p.handoff_mode, p.recipient_email
      FROM packages p
      LEFT JOIN vehicles v ON v.id = p.assigned_vehicle_id
      WHERE p.deleted_at IS NULL
      ORDER BY p.sort_order ASC, p.id DESC
    `).all();
    state.packages = pRows.map(p => ({
      tracking: p.tracking_number,
      destination: p.destination,
      size: p.size,
      weight: p.weight,
      priority: p.priority,
      status: p.status,
      assignedVehicle: p.assigned_vehicle || null,
      batteryDeducted: Boolean(p.battery_deducted),
      signedBy: p.signed_by || null,
      signedAt: p.signed_at || null,
      preferredLocation: p.preferred_location || null,
      handoffMode: p.handoff_mode || null,
      recipientEmail: p.recipient_email || null
    }));

    const eRows = db.prepare(`
      SELECT chain_index, package_tracking, actor, kind, detail, prev_hash, event_hash, logged_at
      FROM delivery_events ORDER BY chain_index ASC
    `).all();
    if (eRows.length) {
      state.auditLog = eRows.map(e => ({
        seq: e.chain_index + 1,
        at: e.logged_at,
        kind: e.kind,
        tracking: e.package_tracking,
        actor: e.actor,
        detail: e.detail,
        prevHash: e.prev_hash,
        eventHash: e.event_hash
      }));
      state.events = state.auditLog.slice(-50).reverse();
    }

    const dRow = db.prepare("SELECT note, route_filter, updated_by, updated_at FROM dispatch_broadcasts WHERE id = 1").get();
    if (dRow) {
      state.dispatch = {
        note: dRow.note,
        view: dRow.route_filter,
        updatedBy: dRow.updated_by,
        updatedAt: dRow.updated_at
      };
    }
  }

  // Initialization flow
  if (dbExisted && db.prepare("SELECT COUNT(*) AS c FROM users").get().c > 0) {
    loadStateFromSql();
    // Cross-sync auditLog if mirror store.json was externally modified (supports external tamper audits)
    if (fs.existsSync(mirrorPath)) {
      try {
        const mirror = JSON.parse(fs.readFileSync(mirrorPath, "utf8"));
        if (Array.isArray(mirror.auditLog) && mirror.auditLog.length === state.auditLog.length) {
          const mirrorVerify = verifyAuditChain(mirror.auditLog);
          if (!mirrorVerify.valid) {
            state.auditLog = mirror.auditLog;
          }
        }
      } catch (_) {}
    }
  } else {
    if (fs.existsSync(mirrorPath)) {
      try {
        const loaded = JSON.parse(fs.readFileSync(mirrorPath, "utf8"));
        if (Number.isInteger(loaded.version) && loaded.version >= 1) state.version = loaded.version;
        if (Array.isArray(loaded.packages)) state.packages = loaded.packages;
        if (Array.isArray(loaded.vehicles) && loaded.vehicles.length) state.vehicles = loaded.vehicles;
        if (Array.isArray(loaded.auditLog) && loaded.auditLog.length) {
          state.auditLog = loaded.auditLog;
          state.events = state.auditLog.slice(-50).reverse();
        }
        if (Array.isArray(loaded.users) && loaded.users.length) state.users = loaded.users;
        if (Array.isArray(loaded.revokedTokens)) state.revokedTokens = loaded.revokedTokens;
        if (loaded.dispatch && typeof loaded.dispatch.note === "string") state.dispatch = loaded.dispatch;
      } catch (_) {}
    } else if (fs.existsSync(legacyPackagesPath)) {
      try {
        const legacy = JSON.parse(fs.readFileSync(legacyPackagesPath, "utf8"));
        if (Array.isArray(legacy) && legacy.length) {
          state.packages = legacy.map(p => ({
            ...p,
            assignedVehicle: p.assignedVehicle || (p.status && p.status !== "Received" ? "EcoCart 04" : null),
            batteryDeducted: Boolean(p.batteryDeducted || p.status === "Delivered")
          }));
        }
      } catch (_) {}
    }
    persistStateToSql();
    atomicWriteJson(mirrorPath, state);
  }

  function pruneRevokedTokens() {
    const now = Math.floor(Date.now() / 1000);
    state.revokedTokens = state.revokedTokens.filter(t => typeof t.exp === "number" && t.exp > now);
  }

  function getRevokedSet() {
    pruneRevokedTokens();
    return new Set(state.revokedTokens.map(t => t.jti));
  }

  function revokeToken(jti, exp) {
    if (!jti) return;
    pruneRevokedTokens();
    if (!state.revokedTokens.some(t => t.jti === jti)) {
      state.revokedTokens.push({ jti, exp: Number(exp) || Math.floor(Date.now() / 1000) + 3600 });
    }
  }

  function save() {
    pruneRevokedTokens();
    persistStateToSql();
    atomicWriteJson(mirrorPath, state);
  }

  function recordEvent(kind, tracking, detail, actor = "system") {
    appendAuditEntry(state.auditLog, { kind, tracking, actor, detail });
    state.events = state.auditLog.slice(-50).reverse();
  }

  function verifyAudit() {
    // 1. Check in-memory / mirror canonical SHA-256 chain
    const memCheck = verifyAuditChain(state.auditLog);
    if (!memCheck.valid) return memCheck;

    // 2. Also read raw SQL rows directly from delivery_events so direct SQLite row edits are caught immediately
    const sqlRows = db.prepare(`
      SELECT chain_index, package_tracking, actor, kind, detail, prev_hash, event_hash, logged_at
      FROM delivery_events ORDER BY chain_index ASC
    `).all();
    const sqlChain = sqlRows.map(e => ({
      seq: e.chain_index + 1,
      at: e.logged_at,
      kind: e.kind,
      tracking: e.package_tracking,
      actor: e.actor,
      detail: e.detail,
      prevHash: e.prev_hash,
      eventHash: e.event_hash
    }));
    return verifyAuditChain(sqlChain);
  }

  function getSqlAnalytics() {
    const zoneBreakdown = db.prepare("SELECT * FROM v_zone_workload").all();
    const fleetUtilization = db.prepare("SELECT * FROM v_fleet_utilization").all();
    const environmentalImpact = db.prepare("SELECT * FROM v_environmental_impact").get();
    const windowCheck = db.prepare(`
      SELECT
        COUNT(*) AS totalEvents,
        COALESCE(SUM(
          CASE
            WHEN chain_index = 0 AND prev_hash <> ? THEN 1
            WHEN chain_index > 0 AND prev_hash <> expected_prev THEN 1
            ELSE 0
          END
        ), 0) AS brokenLinks
      FROM (
        SELECT
          chain_index,
          prev_hash,
          event_hash,
          LAG(event_hash) OVER (ORDER BY chain_index ASC) AS expected_prev
        FROM delivery_events
      )
    `).get(GENESIS_HASH);

    const softDeletedCount = db.prepare("SELECT COUNT(*) AS c FROM packages WHERE deleted_at IS NOT NULL").get().c;
    const auditVerify = verifyAudit();

    return {
      status: "success",
      engine: "node:sqlite (WAL + Foreign Keys)",
      databaseFile: "database/campuseco.sqlite",
      zoneBreakdown,
      fleetUtilization,
      environmentalImpact,
      cancelledHistoryPreserved: softDeletedCount,
      auditIntegrity: {
        valid: auditVerify.valid && windowCheck.brokenLinks === 0,
        totalEvents: windowCheck.totalEvents,
        sqlWindowBrokenLinks: windowCheck.brokenLinks
      }
    };
  }

  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    try { db.close(); } catch (_) {}
  }

  return {
    storageType: "sqlite-wal-acid",
    engineName: "node:sqlite (WAL + Foreign Keys)",
    db,
    getState() {
      return state;
    },
    save,
    recordEvent,
    verifyAudit,
    getRevokedSet,
    revokeToken,
    getSqlAnalytics,
    close
  };
}

module.exports = {
  createSqliteStore,
  CAMPUS_ZONES,
  resolveZoneCode
};
