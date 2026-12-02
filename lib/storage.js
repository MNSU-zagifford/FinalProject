// ========================================================
// CIS 483 / CIS 583 - MNSU CampusEco Unified Atomic Storage Engine
// Persists packages, fleet vehicles, hash-chained audit ledger, users & jti denylist
// ========================================================

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { hashPassword } = require("./auth");
const { appendAuditEntry, verifyAuditChain } = require("./audit-chain");
const { createSqliteStore } = require("./sql-store");

const DEFAULT_PACKAGES = [
  {
    tracking: "PKG10234",
    destination: "Julia Sears Residence Hall",
    size: "Medium",
    weight: 4.5,
    priority: "Normal",
    status: "Loaded",
    assignedVehicle: "EcoCart 04",
    batteryDeducted: false,
    signedBy: null,
    signedAt: null,
    preferredLocation: null,
    handoffMode: null,
    recipientEmail: null
  },
  {
    tracking: "PKG39281",
    destination: "Centennial Student Union — Locker Array A",
    size: "Small",
    weight: 1.2,
    priority: "Urgent",
    status: "En Route",
    assignedVehicle: "EcoCart 04",
    batteryDeducted: false,
    signedBy: null,
    signedAt: null,
    preferredLocation: null,
    handoffMode: null,
    recipientEmail: null
  },
  {
    tracking: "PKG57321",
    destination: "Memorial Library",
    size: "Large",
    weight: 12.0,
    priority: "Normal",
    status: "Received",
    assignedVehicle: null,
    batteryDeducted: false,
    signedBy: null,
    signedAt: null,
    preferredLocation: null,
    handoffMode: null,
    recipientEmail: null
  },
  {
    tracking: "PKG84920",
    destination: "Armstrong Hall",
    size: "Medium",
    weight: 3.8,
    priority: "Normal",
    status: "Delivered",
    assignedVehicle: "EcoCart 04",
    batteryDeducted: true,
    signedBy: "Dr. S. Alkhushayni",
    signedAt: "09:40 AM",
    preferredLocation: "Department Office",
    handoffMode: "Direct Signature Handoff",
    recipientEmail: null
  },
  {
    tracking: "PKG12345",
    destination: "Preska Residence Hall",
    size: "Small",
    weight: 2.0,
    priority: "Normal",
    status: "Received",
    assignedVehicle: null,
    batteryDeducted: false,
    signedBy: null,
    signedAt: null,
    preferredLocation: null,
    handoffMode: null,
    recipientEmail: null
  }
];

const DEFAULT_VEHICLES = [
  {
    id: "cart04",
    name: "EcoCart 04",
    battery: 82,
    status: "On Delivery",
    latitude: 44.147218,
    longitude: -93.998780,
    speedMph: 9.2
  },
  {
    id: "cart07",
    name: "EcoCart 07",
    battery: 95,
    status: "Available",
    latitude: 44.149410,
    longitude: -93.995120,
    speedMph: 0.0
  },
  {
    id: "cart11",
    name: "EcoCart 11",
    battery: 76,
    status: "Available",
    latitude: 44.146350,
    longitude: -94.000420,
    speedMph: 0.0
  }
];

function createDefaultUsers() {
  return [
    {
      id: 1,
      username: "hub_operator",
      email: "hub.ops@mnsu.edu",
      role: "operator",
      passwordHash: hashPassword("MaverickHub2026!")
    },
    {
      id: 2,
      username: "ecocart_driver",
      email: "courier04@mnsu.edu",
      role: "courier",
      passwordHash: hashPassword("EcoCart2026!")
    }
  ];
}

function createDefaultAuditLog() {
  const log = [];
  const now = Date.now();
  appendAuditEntry(log, {
    at: new Date(now - 15 * 60000).toISOString(),
    kind: "Delivery",
    tracking: "PKG84920",
    actor: "ecocart_driver",
    detail: "Delivered to Armstrong Hall & signed by Dr. S. Alkhushayni"
  });
  appendAuditEntry(log, {
    at: new Date(now - 9 * 60000).toISOString(),
    kind: "Status",
    tracking: "PKG39281",
    actor: "ecocart_driver",
    detail: "En Route to Centennial Student Union — Locker Array A"
  });
  appendAuditEntry(log, {
    at: new Date(now - 4 * 60000).toISOString(),
    kind: "Status",
    tracking: "PKG10234",
    actor: "ecocart_driver",
    detail: "Loaded onto EcoCart 04"
  });
  appendAuditEntry(log, {
    at: new Date(now - 2 * 60000).toISOString(),
    kind: "Registration",
    tracking: "PKG12345",
    actor: "hub_operator",
    detail: "Checked in at Ellis Perimeter Hub → Preska Residence Hall"
  });
  return log;
}

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const suffix = crypto.randomBytes(4).toString("hex");
  const tmpPath = `${filePath}.tmp.${process.pid}.${suffix}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n");
  fs.renameSync(tmpPath, filePath);
}

function createStore(dataDir) {
  const sqlStore = createSqliteStore(dataDir, {
    packages: DEFAULT_PACKAGES,
    vehicles: DEFAULT_VEHICLES,
    createDefaultUsers,
    createDefaultAuditLog
  });
  if (sqlStore) return sqlStore;

  const storePath = path.join(dataDir, "store.json");
  const legacyPackagesPath = path.join(dataDir, "packages.json");

  const defaultLog = createDefaultAuditLog();
  let state = {
    version: 1,
    packages: DEFAULT_PACKAGES.map(p => ({ ...p })),
    vehicles: DEFAULT_VEHICLES.map(v => ({ ...v })),
    auditLog: defaultLog,
    events: defaultLog.slice().reverse(),
    users: createDefaultUsers(),
    revokedTokens: [],
    dispatch: {
      note: "EcoCart 04 en route to Centennial Student Union with priority packages.",
      view: "active",
      updatedBy: "hub_operator",
      updatedAt: new Date().toISOString()
    }
  };

  if (fs.existsSync(storePath)) {
    try {
      const loaded = JSON.parse(fs.readFileSync(storePath, "utf8"));
      if (Number.isInteger(loaded.version) && loaded.version >= 1) state.version = loaded.version;
      if (Array.isArray(loaded.packages)) state.packages = loaded.packages;
      if (Array.isArray(loaded.vehicles) && loaded.vehicles.length) state.vehicles = loaded.vehicles;
      if (Array.isArray(loaded.auditLog) && loaded.auditLog.length) {
        state.auditLog = loaded.auditLog;
        state.events = state.auditLog.slice(-50).reverse();
      } else if (Array.isArray(loaded.events)) {
        state.events = loaded.events;
      }
      if (Array.isArray(loaded.users) && loaded.users.length) state.users = loaded.users;
      if (Array.isArray(loaded.revokedTokens)) state.revokedTokens = loaded.revokedTokens;
      if (loaded.dispatch && typeof loaded.dispatch.note === "string") state.dispatch = loaded.dispatch;
    } catch (e) {
      console.error("[Storage] Failed reading store.json, using defaults:", e.message);
    }
  } else {
    if (fs.existsSync(legacyPackagesPath)) {
      try {
        const legacy = JSON.parse(fs.readFileSync(legacyPackagesPath, "utf8"));
        if (Array.isArray(legacy) && legacy.length) state.packages = legacy;
      } catch (e) {}
    }
    atomicWriteJson(storePath, state);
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
    atomicWriteJson(storePath, state);
  }

  function recordEvent(kind, tracking, detail, actor = "system") {
    appendAuditEntry(state.auditLog, { kind, tracking, actor, detail });
    state.events = state.auditLog.slice(-50).reverse();
  }

  function verifyAudit() {
    return verifyAuditChain(state.auditLog);
  }

  return {
    getState() {
      return state;
    },
    save,
    recordEvent,
    verifyAudit,
    getRevokedSet,
    revokeToken
  };
}

module.exports = {
  createStore
};
