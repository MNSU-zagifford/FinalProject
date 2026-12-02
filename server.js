// ========================================================
// CIS 483 / CIS 583 - MNSU CampusEco Production Server
// Node.js REST API, SSE + WebSocket Sync, Scrypt/HS256 RBAC,
// Double-Submit CSRF, Rate Limiting & SHA-256 Hash-Chained Audit
// Authors: Pratik Niroula, Zachary Gifford, Yeabsra Tetemke, Kirubel Dula
// ========================================================

const http = require("http");
const fs = require("fs");
const path = require("path");
const {
  loadOrCreateSecret,
  hashPasswordAsync,
  verifyPasswordAsync,
  signToken,
  verifyToken
} = require("./lib/auth");
const { createStore } = require("./lib/storage");
const {
  parseCookies,
  createRateLimiter,
  isOriginAllowed,
  applySecurityHeaders,
  generateCsrfToken,
  verifyDoubleSubmitCsrf
} = require("./lib/middleware");
const { attachWebSocketUpgrade } = require("./cis583-appendix/benchmark/ws-server-adapter");

const VALID_STATUSES = ["Received", "Loaded", "En Route", "Delivered"];
const VALID_SIZES = ["Small", "Medium", "Large"];
const VALID_PRIORITIES = ["Normal", "Urgent"];
const VALID_HANDOFFS = ["Contactless Smart Locker", "Front Desk Drop", "Direct Signature Handoff"];
const VALID_VEHICLE_STATUSES = ["Available", "On Delivery", "Charging", "Maintenance"];
const TRACKING_RE = /^[A-Za-z0-9_\-]{5,25}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const NUMERIC_RE = /^-?\d+(?:\.\d+)?$/;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_SSE_CLIENTS = 1000;

const PUBLIC_ALLOWLIST = new Set([
  "index.html",
  "central-hub.html",
  "campus-eco.html",
  "campus-endusers.html",
  "style.css",
  "app.js",
  "live-dispatch.js",
  "shared-ui.js",
  "home-health.js"
]);

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".svg": "image/svg+xml"
};

const CORRIDOR_WAYPOINTS = [
  { stop: "Ellis Ave Perimeter Hub", lat: 44.149410, lng: -93.995120, pct: 8 },
  { stop: "Memorial Library Corridor", lat: 44.147218, lng: -93.998780, pct: 30 },
  { stop: "Centennial Student Union", lat: 44.146350, lng: -94.000420, pct: 52 },
  { stop: "Julia Sears Residence Hall", lat: 44.145520, lng: -94.002150, pct: 74 },
  { stop: "Trafton Science Center", lat: 44.144810, lng: -93.997640, pct: 92 }
];

function resolveDestinationWaypoint(destination = "") {
  const d = String(destination).toLowerCase();
  if (d.includes("trafton") || d.includes("armstrong") || d.includes("wissink")) return CORRIDOR_WAYPOINTS[4];
  if (d.includes("julia") || d.includes("preska") || d.includes("crawford") || d.includes("mcelroy") || d.includes("residence")) return CORRIDOR_WAYPOINTS[3];
  if (d.includes("union") || d.includes("csu") || d.includes("locker")) return CORRIDOR_WAYPOINTS[2];
  if (d.includes("library") || d.includes("memorial")) return CORRIDOR_WAYPOINTS[1];
  return CORRIDOR_WAYPOINTS[1];
}

function maskEmail(email) {
  if (!email || typeof email !== "string") return null;
  const parts = email.split("@");
  if (parts.length !== 2) return "***";
  return `${parts[0].slice(0, 2)}***@${parts[1]}`;
}

function sanitizePackageForPublic(pkg, isStaff) {
  if (isStaff) return pkg;
  return {
    ...pkg,
    recipientEmail: pkg.recipientEmail ? maskEmail(pkg.recipientEmail) : null
  };
}

function createAppServer(options = {}) {
  const publicDir = path.resolve(options.publicDir || __dirname);
  const dataDir = path.resolve(options.dataDir || path.join(__dirname, "database"));
  const enableRateLimit = options.enableRateLimit !== false;
  const allowDemoLogin = options.allowDemoLogin ?? (process.env.CAMPUSECO_DEMO_LOGIN !== "false");
  const secret = loadOrCreateSecret(path.join(dataDir, ".secret"));
  const store = createStore(dataDir);
  const limiter = createRateLimiter(enableRateLimit);
  const sseClients = new Set();
  const startedAt = Date.now();
  let currentCorridorPct = 30;
  let lastTelemetryAdvanceMs = 0;

  function sendJson(res, statusCode, payload) {
    res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(payload));
  }

  function readJsonBody(req) {
    return new Promise((resolve, reject) => {
      const contentType = String(req.headers["content-type"] || "").toLowerCase();
      if (!contentType.includes("application/json")) {
        const err = new Error("Unsupported Media Type: Content-Type must be application/json");
        err.statusCode = 415;
        return reject(err);
      }

      const chunks = [];
      let bytes = 0;
      let tooLarge = false;

      req.on("data", chunk => {
        if (tooLarge) return;
        bytes += chunk.length;
        if (bytes > MAX_BODY_BYTES) {
          tooLarge = true;
          req.pause();
          const err = new Error("Request body too large (max 64KB)");
          err.statusCode = 413;
          reject(err);
          return;
        }
        chunks.push(chunk);
      });

      req.on("end", () => {
        if (tooLarge) return;
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        if (!raw) return resolve({});
        try {
          const parsed = JSON.parse(raw);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            const err = new Error("Request body must be a JSON object");
            err.statusCode = 400;
            return reject(err);
          }
          resolve(parsed);
        } catch (e) {
          const err = new Error("Invalid JSON payload");
          err.statusCode = 400;
          reject(err);
        }
      });

      req.on("error", err => {
        if (!tooLarge) reject(err);
      });
    });
  }

  function getAuthUser(req) {
    const authHeader = req.headers.authorization || "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;
    const cookies = parseCookies(req.headers.cookie);
    const token = bearer || cookies.campuseco_token || null;
    if (!token) return null;
    return verifyToken(token, secret, store.getRevokedSet());
  }

  function requireRole(req, res, allowedRoles) {
    const user = getAuthUser(req);
    if (!user) {
      sendJson(res, 401, { error: "Authentication required. Please sign in as staff." });
      return null;
    }
    if (!allowedRoles.includes(user.role)) {
      sendJson(res, 403, { error: `Forbidden: requires role ${allowedRoles.join(" or ")}` });
      return null;
    }
    return user;
  }

  function issueAuthCookies(res, token, csrfToken) {
    res.setHeader("Set-Cookie", [
      `campuseco_token=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=3600`,
      `campuseco_csrf=${encodeURIComponent(csrfToken)}; SameSite=Strict; Path=/; Max-Age=3600`
    ]);
  }

  function clearAuthCookies(res) {
    res.setHeader("Set-Cookie", [
      "campuseco_token=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0",
      "campuseco_csrf=; SameSite=Strict; Path=/; Max-Age=0"
    ]);
  }

  function publicStateSnapshot(isStaff = false) {
    const s = store.getState();
    return {
      status: "success",
      version: s.version,
      serverTime: new Date().toISOString(),
      packages: s.packages.map(p => sanitizePackageForPublic(p, isStaff)),
      vehicles: s.vehicles,
      events: s.events,
      dispatch: s.dispatch
    };
  }

  let wsAdapter = null;

  function broadcastStateUpdate() {
    const snapshot = publicStateSnapshot(false);
    const payload = `event: state_update\ndata: ${JSON.stringify(snapshot)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(payload);
      } catch (e) {
        sseClients.delete(client);
      }
    }
    if (wsAdapter) {
      wsAdapter.broadcast(snapshot);
    }
  }

  function csvCell(val) {
    const raw = String(val ?? "");
    const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
    return `"${safe.replace(/"/g, '""')}"`;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const normalizedUrl = String(req.url || "/").replace(/^\/+/, "/");
      let reqUrl;
      try {
        reqUrl = new URL(normalizedUrl, "http://localhost");
      } catch (e) {
        applySecurityHeaders(req, res, true);
        return sendJson(res, 400, { error: "Malformed request URL" });
      }

      const pathname = reqUrl.pathname;
      const isApi = pathname.startsWith("/api/");

      applySecurityHeaders(req, res, isApi);

      if (req.method === "OPTIONS") {
        res.writeHead(200);
        res.end();
        return;
      }

      // Cross-origin & Double-Submit CSRF protection for state-changing API requests
      if (isApi && ["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) {
        if (!isOriginAllowed(req.headers.origin, req)) {
          return sendJson(res, 403, { error: "Origin not permitted by CORS policy." });
        }
        const csrfExempt = pathname === "/api/auth/login" || pathname === "/api/auth/register" || pathname === "/api/auth/demo-login";
        if (!csrfExempt && !verifyDoubleSubmitCsrf(req)) {
          return sendJson(res, 403, { error: "CSRF validation failed: missing or mismatched X-CSRF-Token." });
        }
        if (!limiter.check(req, res, "api_write")) {
          return sendJson(res, 429, { error: "Rate limit exceeded for write operations. Please retry shortly." });
        }
      }

      // --- Health Check Endpoint ---
      if (pathname === "/api/health" && req.method === "GET") {
        const s = store.getState();
        const auditStatus = store.verifyAudit();
        return sendJson(res, 200, {
          status: "ok",
          uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
          storage: store.storageType || "atomic-json-store",
          sqlEngine: store.engineName || "json-fallback",
          sseClients: sseClients.size,
          wsClients: wsAdapter ? wsAdapter.wsClients.size : 0,
          packages: s.packages.length,
          vehicles: s.vehicles.length,
          events: s.events.length,
          auditChainValid: auditStatus.valid,
          auditChainLength: auditStatus.length
        });
      }

      // --- Live SQL Relational Analytics Endpoint (Views + Window Functions) ---
      if (pathname === "/api/analytics" && req.method === "GET") {
        if (typeof store.getSqlAnalytics === "function") {
          return sendJson(res, 200, store.getSqlAnalytics());
        }
        const s = store.getState();
        return sendJson(res, 200, {
          status: "success",
          engine: "json-fallback",
          zoneBreakdown: [],
          fleetUtilization: s.vehicles,
          environmentalImpact: { totalManifestParcels: s.packages.length }
        });
      }

      // --- CSRF Token Provisioning ---
      if (pathname === "/api/auth/csrf" && req.method === "GET") {
        const cookies = parseCookies(req.headers.cookie);
        const csrfToken = cookies.campuseco_csrf || generateCsrfToken();
        res.setHeader("Set-Cookie", `campuseco_csrf=${encodeURIComponent(csrfToken)}; SameSite=Strict; Path=/; Max-Age=3600`);
        return sendJson(res, 200, { status: "success", csrfToken });
      }

      // --- Server-Sent Events Real-Time Stream ---
      if (pathname === "/api/stream" && req.method === "GET") {
        if (sseClients.size >= MAX_SSE_CLIENTS) {
          return sendJson(res, 503, { error: "Maximum real-time stream capacity reached." });
        }
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          "Connection": "keep-alive"
        });
        const caller = getAuthUser(req);
        const isStaff = Boolean(caller && (caller.role === "operator" || caller.role === "courier"));
        res.write(`event: state_update\ndata: ${JSON.stringify(publicStateSnapshot(isStaff))}\n\n`);
        sseClients.add(res);

        const keepAlive = setInterval(() => {
          try {
            res.write(": keepalive\n\n");
          } catch (e) {
            clearInterval(keepAlive);
            sseClients.delete(res);
          }
        }, 15000);
        keepAlive.unref();

        req.on("close", () => {
          clearInterval(keepAlive);
          sseClients.delete(res);
        });
        return;
      }

      // --- Authentication & Session Endpoints ---
      if (pathname === "/api/auth/login" && req.method === "POST") {
        if (!limiter.check(req, res, "auth_login")) {
          return sendJson(res, 429, { error: "Too many login attempts. Please wait 60 seconds." });
        }
        const body = await readJsonBody(req);
        const username = typeof body.username === "string" ? body.username.trim() : "";
        const password = typeof body.password === "string" ? body.password : "";
        if (!username || !password) {
          return sendJson(res, 400, { error: "Username and password are required." });
        }
        const s = store.getState();
        const user = s.users.find(u => u.username.toLowerCase() === username.toLowerCase());
        const ok = user ? await verifyPasswordAsync(password, user.passwordHash) : false;
        if (!ok) {
          return sendJson(res, 401, { error: "Invalid username or password." });
        }
        const sessionUser = { id: user.id, username: user.username, email: user.email, role: user.role };
        const token = signToken(sessionUser, secret);
        const csrfToken = generateCsrfToken();
        issueAuthCookies(res, token, csrfToken);
        return sendJson(res, 200, { status: "success", token, csrfToken, user: sessionUser });
      }

      if (pathname === "/api/auth/demo-login" && req.method === "POST") {
        if (!allowDemoLogin) {
          return sendJson(res, 403, { error: "Demo shortcut is disabled in strict production mode." });
        }
        const body = await readJsonBody(req);
        const portal = body.portal === "courier" ? "courier" : "operator";
        const targetUsername = portal === "courier" ? "ecocart_driver" : "hub_operator";
        const s = store.getState();
        const user = s.users.find(u => u.username === targetUsername);
        if (!user) return sendJson(res, 404, { error: "Demo account not provisioned." });
        const sessionUser = { id: user.id, username: user.username, email: user.email, role: user.role };
        const token = signToken(sessionUser, secret);
        const csrfToken = generateCsrfToken();
        issueAuthCookies(res, token, csrfToken);
        return sendJson(res, 200, { status: "success", token, csrfToken, user: sessionUser });
      }

      if (pathname === "/api/auth/register" && req.method === "POST") {
        if (!limiter.check(req, res, "auth_register")) {
          return sendJson(res, 429, { error: "Too many registration attempts. Please retry later." });
        }
        const body = await readJsonBody(req);
        const username = typeof body.username === "string" ? body.username.trim() : "";
        const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
        const password = typeof body.password === "string" ? body.password : "";
        if (!/^[A-Za-z0-9_]{3,32}$/.test(username)) {
          return sendJson(res, 400, { error: "Username must be 3-32 alphanumeric/underscore characters." });
        }
        if (!EMAIL_RE.test(email)) {
          return sendJson(res, 400, { error: "A valid campus email address is required." });
        }
        if (password.length < 8 || password.length > 128) {
          return sendJson(res, 400, { error: "Password must be 8-128 characters." });
        }
        const s = store.getState();
        if (s.users.some(u => u.username.toLowerCase() === username.toLowerCase() || u.email.toLowerCase() === email)) {
          return sendJson(res, 409, { error: "Username or email already registered." });
        }

        const caller = getAuthUser(req);
        let role = "recipient";
        if (caller && caller.role === "operator" && ["operator", "courier", "recipient"].includes(body.role)) {
          role = body.role;
        }

        const passwordHash = await hashPasswordAsync(password);
        const newUser = {
          id: s.users.reduce((m, u) => Math.max(m, u.id || 0), 0) + 1,
          username,
          email,
          role,
          passwordHash
        };
        s.users.push(newUser);
        store.recordEvent("Status", username, `Registered ${role} account`, caller ? caller.username : "self-register");
        store.save();

        const sessionUser = { id: newUser.id, username: newUser.username, email: newUser.email, role: newUser.role };
        const token = signToken(sessionUser, secret);
        const csrfToken = generateCsrfToken();
        issueAuthCookies(res, token, csrfToken);
        return sendJson(res, 201, { status: "success", token, csrfToken, user: sessionUser });
      }

      if (pathname === "/api/auth/logout" && req.method === "POST") {
        const user = getAuthUser(req);
        if (user && user.jti) {
          store.revokeToken(user.jti, user.exp);
          store.save();
        }
        clearAuthCookies(res);
        return sendJson(res, 200, { status: "success", message: "Session revoked" });
      }

      if (pathname === "/api/auth/me" && req.method === "GET") {
        const user = getAuthUser(req);
        if (!user) return sendJson(res, 401, { error: "Not authenticated." });
        return sendJson(res, 200, { status: "success", user });
      }

      // --- Audit Ledger Integrity Endpoint (Operator RBAC) ---
      if (pathname === "/api/audit/verify" && req.method === "GET") {
        const actor = requireRole(req, res, ["operator"]);
        if (!actor) return;
        const result = store.verifyAudit();
        return sendJson(res, result.valid ? 200 : 409, {
          status: result.valid ? "verified" : "tampered",
          ...result
        });
      }

      // --- Unified State Endpoint ---
      if (pathname === "/api/state" && req.method === "GET") {
        const caller = getAuthUser(req);
        const isStaff = Boolean(caller && (caller.role === "operator" || caller.role === "courier"));
        return sendJson(res, 200, publicStateSnapshot(isStaff));
      }

      // --- CSV Manifest Export (Operator/Courier RBAC via Header/Cookie, no query token!) ---
      if (pathname === "/api/packages/export.csv" && req.method === "GET") {
        const user = requireRole(req, res, ["operator", "courier"]);
        if (!user) return;
        const s = store.getState();
        const header = ["Tracking", "Destination", "Size", "Weight (lbs)", "Priority", "Status", "Assigned Cart", "Signed By", "Signed At"].join(",");
        const rows = s.packages.map(p =>
          [p.tracking, p.destination, p.size, p.weight, p.priority, p.status, p.assignedVehicle || "", p.signedBy || "", p.signedAt || ""]
            .map(csvCell)
            .join(",")
        );
        res.writeHead(200, {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": 'attachment; filename="campuseco-manifest.csv"'
        });
        res.end([header, ...rows].join("\n"));
        return;
      }

      // --- Packages CRUD & Electronic Sign-Off ---
      if (pathname === "/api/packages") {
        const s = store.getState();

        if (req.method === "GET") {
          const caller = getAuthUser(req);
          const isStaff = Boolean(caller && (caller.role === "operator" || caller.role === "courier"));
          const qTrack = reqUrl.searchParams.get("tracking");
          if (qTrack) {
            const match = s.packages.find(p => p.tracking.toUpperCase() === qTrack.toUpperCase());
            if (!match) {
              return sendJson(res, 404, { error: `Tracking number "${qTrack}" not found` });
            }
            return sendJson(res, 200, { status: "success", package: sanitizePackageForPublic(match, isStaff) });
          }
          return sendJson(res, 200, {
            status: "success",
            packages: s.packages.map(p => sanitizePackageForPublic(p, isStaff))
          });
        }

        if (req.method === "POST") {
          const actor = requireRole(req, res, ["operator"]);
          if (!actor) return;

          const newPkg = await readJsonBody(req);
          const rawTrack = typeof newPkg.tracking === "string" ? newPkg.tracking.trim() : "";
          const tracking = rawTrack ? rawTrack.toUpperCase() : ("PKG-" + Math.floor(100000 + Math.random() * 900000));
          const destination = typeof newPkg.destination === "string" ? newPkg.destination.trim() : "";

          if (!TRACKING_RE.test(tracking)) {
            return sendJson(res, 400, { error: "Tracking number must be 5-25 alphanumeric, hyphen, or underscore characters." });
          }
          if (!destination || destination.length > 120) {
            return sendJson(res, 400, { error: "Valid campus destination (1-120 chars) is required." });
          }
          if (s.packages.some(p => p.tracking.toUpperCase() === tracking)) {
            return sendJson(res, 409, { error: `Tracking number "${tracking}" already exists` });
          }

          const rawWeight = String(newPkg.weight ?? "");
          const weight = typeof newPkg.weight === "number"
            ? newPkg.weight
            : (NUMERIC_RE.test(rawWeight.trim()) ? Number(rawWeight.trim()) : NaN);
          if (!Number.isFinite(weight) || weight < 0.1 || weight > 100) {
            return sendJson(res, 400, { error: "Weight must be a valid number between 0.1 and 100 lbs." });
          }

          const size = newPkg.size === undefined ? "Medium" : newPkg.size;
          if (!VALID_SIZES.includes(size)) {
            return sendJson(res, 400, { error: `Invalid size "${size}". Allowed: ${VALID_SIZES.join(", ")}` });
          }
          const priority = newPkg.priority === undefined ? "Normal" : newPkg.priority;
          if (!VALID_PRIORITIES.includes(priority)) {
            return sendJson(res, 400, { error: `Invalid priority "${priority}". Allowed: ${VALID_PRIORITIES.join(", ")}` });
          }

          const record = {
            tracking,
            destination,
            size,
            weight: Number(weight.toFixed(2)),
            priority,
            status: "Received",
            assignedVehicle: null,
            batteryDeducted: false,
            signedBy: null,
            signedAt: null,
            preferredLocation: null,
            handoffMode: null,
            recipientEmail: null
          };

          s.packages.unshift(record);
          s.version = (s.version || 1) + 1;
          store.recordEvent("Registration", record.tracking, `Registered → ${record.destination} (${record.priority})`, actor.username);
          store.save();
          broadcastStateUpdate();
          return sendJson(res, 201, { status: "success", package: record });
        }

        if (req.method === "PUT") {
          const update = await readJsonBody(req);
          const targetId = typeof update.tracking === "string" ? update.tracking.trim().toUpperCase() : "";
          if (!targetId) {
            return sendJson(res, 400, { error: "Tracking number is required." });
          }
          const pkg = s.packages.find(p => p.tracking.toUpperCase() === targetId);
          if (!pkg) {
            return sendJson(res, 404, { error: `Package "${targetId}" not found` });
          }

          const isStaffMutation = Boolean(
            (update.status && (!update.signedBy || update.status !== "Delivered")) ||
            update.destination !== undefined
          );

          let actorName = "recipient";
          if (isStaffMutation) {
            const staff = requireRole(req, res, ["operator", "courier"]);
            if (!staff) return;
            actorName = staff.username;
          } else {
            const maybeStaff = getAuthUser(req);
            if (maybeStaff) actorName = maybeStaff.username;
          }

          // Validate all fields strictly before mutating state
          if (update.signedBy !== undefined) {
            if (typeof update.signedBy !== "string") {
              return sendJson(res, 400, { error: "Electronic signature must be a text string." });
            }
            if (pkg.signedBy) {
              return sendJson(res, 409, { error: `Package ${pkg.tracking} was already electronically signed by ${pkg.signedBy}.` });
            }
            if (pkg.status === "Received" && !isStaffMutation && actorName === "recipient") {
              return sendJson(res, 409, { error: `Package ${pkg.tracking} is still at Central Hub staging and cannot be signed yet.` });
            }
            const signerPre = update.signedBy.trim();
            if (signerPre.length < 2 || signerPre.length > 80) {
              return sendJson(res, 400, { error: "Electronic signature must be 2-80 characters." });
            }
          }
          if (update.signedAt !== undefined && (typeof update.signedAt !== "string" || update.signedAt.trim().length > 32)) {
            return sendJson(res, 400, { error: "Invalid signedAt timestamp format." });
          }
          if (update.status !== undefined && !VALID_STATUSES.includes(update.status)) {
            return sendJson(res, 400, { error: `Invalid status "${update.status}"` });
          }
          if (update.destination !== undefined) {
            if (typeof update.destination !== "string" || !update.destination.trim() || update.destination.trim().length > 120) {
              return sendJson(res, 400, { error: "Valid campus destination (1-120 chars) is required." });
            }
          }
          if (update.preferredLocation !== undefined && (typeof update.preferredLocation !== "string" || update.preferredLocation.trim().length > 80)) {
            return sendJson(res, 400, { error: "Invalid preferredLocation (max 80 chars)." });
          }
          if (update.handoffMode !== undefined) {
            if (typeof update.handoffMode !== "string" || !VALID_HANDOFFS.includes(update.handoffMode)) {
              return sendJson(res, 400, { error: `Invalid handoffMode. Allowed: ${VALID_HANDOFFS.join(", ")}` });
            }
          }
          if (update.recipientEmail !== undefined && update.recipientEmail !== "") {
            if (typeof update.recipientEmail !== "string" || !EMAIL_RE.test(update.recipientEmail.trim())) {
              return sendJson(res, 400, { error: "Invalid campus notification email format." });
            }
          }

          const prevStatus = pkg.status;
          if (update.status !== undefined) {
            pkg.status = update.status;
            if (["Loaded", "En Route", "Delivered"].includes(update.status)) {
              pkg.assignedVehicle = pkg.assignedVehicle || s.vehicles[0]?.name || "EcoCart 04";
            }
          }
          if (update.destination !== undefined) {
            pkg.destination = update.destination.trim();
          }
          if (update.preferredLocation !== undefined) {
            pkg.preferredLocation = update.preferredLocation.trim();
          }
          if (update.handoffMode !== undefined) {
            pkg.handoffMode = update.handoffMode;
          }
          if (update.recipientEmail !== undefined) {
            pkg.recipientEmail = update.recipientEmail === "" ? null : update.recipientEmail.trim();
          }

          if (update.signedBy) {
            pkg.signedBy = update.signedBy.trim();
            pkg.signedAt = (update.signedAt && update.signedAt.trim()) || new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
            pkg.status = "Delivered";
            pkg.assignedVehicle = pkg.assignedVehicle || s.vehicles[0]?.name || "EcoCart 04";
            store.recordEvent("Delivery", pkg.tracking, `Electronically signed by ${pkg.signedBy} (${pkg.signedAt})`, pkg.signedBy);
          } else if (update.status) {
            store.recordEvent(pkg.status === "Delivered" ? "Delivery" : "Status", pkg.tracking, `Status → ${pkg.status} (${pkg.assignedVehicle || "Hub"})`, actorName);
          } else if (update.preferredLocation || update.handoffMode || update.recipientEmail !== undefined) {
            store.recordEvent("Status", pkg.tracking, `Preferences saved (${pkg.handoffMode || pkg.preferredLocation || "updated"})`, actorName);
          }

          // Deduct 1% battery once per completed delivery on its assigned vehicle
          if (pkg.status === "Delivered" && prevStatus !== "Delivered" && !pkg.batteryDeducted) {
            const cartObj = s.vehicles.find(v => v.name === pkg.assignedVehicle) || s.vehicles[0];
            if (cartObj && cartObj.battery > 10) {
              cartObj.battery -= 1;
            }
            pkg.batteryDeducted = true;
          }

          s.version = (s.version || 1) + 1;
          store.save();
          broadcastStateUpdate();
          return sendJson(res, 200, { status: "success", package: pkg });
        }

        if (req.method === "DELETE") {
          const actor = requireRole(req, res, ["operator"]);
          if (!actor) return;
          const qTrack = String(reqUrl.searchParams.get("tracking") || "").trim().toUpperCase();
          const idx = s.packages.findIndex(p => p.tracking.toUpperCase() === qTrack);
          if (idx === -1) {
            return sendJson(res, 404, { error: `Tracking number "${qTrack}" not found` });
          }
          const [removed] = s.packages.splice(idx, 1);
          s.version = (s.version || 1) + 1;
          store.recordEvent("Status", removed.tracking, `Cancelled shipment (${removed.destination})`, actor.username);
          store.save();
          broadcastStateUpdate();
          return sendJson(res, 200, { status: "success", deleted: removed.tracking });
        }
      }

      // --- Vehicles Endpoint (Persistent + Courier/Operator RBAC) ---
      if (pathname === "/api/vehicles") {
        const s = store.getState();

        if (req.method === "GET") {
          return sendJson(res, 200, { status: "success", vehicle: s.vehicles[0], vehicles: s.vehicles });
        }

        if (req.method === "PUT") {
          const actor = requireRole(req, res, ["courier", "operator"]);
          if (!actor) return;

          const data = await readJsonBody(req);
          const cartCode = typeof data.cart_code === "string"
            ? data.cart_code.trim()
            : (typeof data.id === "string" ? data.id.trim() : "cart04");
          const target = s.vehicles.find(v => v.id === cartCode);
          if (!target) {
            return sendJson(res, 404, { error: `Unknown vehicle cart_code "${cartCode}"` });
          }

          let nextBattery = target.battery;
          if (data.battery !== undefined) {
            if (typeof data.battery === "boolean" || data.battery === null || String(data.battery).trim() === "") {
              return sendJson(res, 400, { error: "Battery percentage must be an integer between 0 and 100." });
            }
            const b = Number(data.battery);
            if (!Number.isFinite(b) || b < 0 || b > 100) {
              return sendJson(res, 400, { error: "Battery percentage must be between 0 and 100." });
            }
            nextBattery = Math.round(b);
          }

          let nextStatus = target.status;
          if (data.status !== undefined) {
            if (typeof data.status !== "string" || !VALID_VEHICLE_STATUSES.includes(data.status)) {
              return sendJson(res, 400, { error: `Invalid vehicle status "${data.status}"` });
            }
            nextStatus = data.status;
          }

          target.battery = nextBattery;
          target.status = nextStatus;
          if (typeof data.name === "string" && data.name.trim()) {
            target.name = data.name.trim().slice(0, 50);
          }

          const idx = s.vehicles.indexOf(target);
          if (idx > 0) {
            s.vehicles.splice(idx, 1);
            s.vehicles.unshift(target);
          }

          s.version = (s.version || 1) + 1;
          store.recordEvent("Status", target.name, `Battery ${target.battery}% (${target.status})`, actor.username);
          store.save();
          broadcastStateUpdate();
          return sendJson(res, 200, { status: "success", vehicle: target });
        }
      }

      // --- Courier Dispatch Broadcast (AngularJS <-> Driver Sync) ---
      if (pathname === "/api/dispatch") {
        const s = store.getState();
        if (req.method === "GET") {
          return sendJson(res, 200, { status: "success", dispatch: s.dispatch });
        }
        if (req.method === "POST" || req.method === "PUT") {
          const actor = requireRole(req, res, ["operator"]);
          if (!actor) return;
          const body = await readJsonBody(req);
          if (body.view !== undefined && body.view !== "all" && body.view !== "active") {
            return sendJson(res, 400, { error: 'Invalid route view filter. Expected "all" or "active".' });
          }
          const note = typeof body.note === "string" ? body.note.trim().slice(0, 120) : "";
          const view = body.view || "active";
          s.dispatch = {
            note: note || "No active hub advisory.",
            view,
            updatedBy: actor.username,
            updatedAt: new Date().toISOString()
          };
          s.version = (s.version || 1) + 1;
          store.recordEvent("Status", "Dispatch", `Broadcast "${s.dispatch.note}" (${view})`, actor.username);
          store.save();
          broadcastStateUpdate();
          return sendJson(res, 200, { status: "success", dispatch: s.dispatch });
        }
      }

      // --- Telemetry Stream (Driven by Real Package State, Throttled Progress) ---
      if (pathname === "/api/telemetry" && req.method === "GET") {
        const s = store.getState();
        const activeCart = s.vehicles[0];
        const enRoutePkg =
          s.packages.find(p => p.status === "En Route" && p.priority === "Urgent") ||
          s.packages.find(p => p.status === "En Route");
        const loadedPkg = s.packages.find(p => p.status === "Loaded");

        const isCartOffline = activeCart.status === "Charging" || activeCart.status === "Maintenance";
        let activeTracking = null;
        let activeDestination = "Ellis Ave Perimeter Hub (Staged)";

        if (!isCartOffline && enRoutePkg) {
          const targetWp = resolveDestinationWaypoint(enRoutePkg.destination);
          activeTracking = enRoutePkg.tracking;
          activeDestination = `${enRoutePkg.tracking} → ${enRoutePkg.destination}`;

          const nowMs = Date.now();
          if (nowMs - lastTelemetryAdvanceMs >= 1500) {
            lastTelemetryAdvanceMs = nowMs;
            if (Math.abs(targetWp.pct - currentCorridorPct) <= 10) {
              currentCorridorPct = targetWp.pct;
            } else {
              currentCorridorPct += currentCorridorPct < targetWp.pct ? 10 : -10;
            }
          }

          const t = (currentCorridorPct - CORRIDOR_WAYPOINTS[0].pct) / (targetWp.pct - CORRIDOR_WAYPOINTS[0].pct || 1);
          const clampedT = Math.max(0, Math.min(1, t));
          activeCart.latitude = CORRIDOR_WAYPOINTS[0].lat + (targetWp.lat - CORRIDOR_WAYPOINTS[0].lat) * clampedT;
          activeCart.longitude = CORRIDOR_WAYPOINTS[0].lng + (targetWp.lng - CORRIDOR_WAYPOINTS[0].lng) * clampedT;
          activeCart.speedMph = Number((Math.random() * 2.2 + 8.6).toFixed(1));
        } else {
          currentCorridorPct = CORRIDOR_WAYPOINTS[0].pct;
          activeCart.latitude = CORRIDOR_WAYPOINTS[0].lat;
          activeCart.longitude = CORRIDOR_WAYPOINTS[0].lng;
          activeCart.speedMph = 0.0;
          if (isCartOffline) {
            activeDestination = `Ellis Ave Dock (${activeCart.status})`;
          } else if (loadedPkg) {
            activeTracking = loadedPkg.tracking;
            activeDestination = `Staging ${loadedPkg.tracking} at Ellis Hub (Advance to En Route to depart)`;
          }
        }

        const rangeMiles = Math.max(0, Math.round((activeCart.battery / 100) * 38));
        return sendJson(res, 200, {
          timestamp: new Date().toLocaleTimeString(),
          isoTimestamp: new Date().toISOString(),
          vehicle: activeCart.name,
          battery: `${activeCart.battery}%`,
          batteryPct: activeCart.battery,
          status: activeCart.status,
          activeTracking,
          gps: {
            lat: activeCart.latitude.toFixed(6),
            lng: activeCart.longitude.toFixed(6)
          },
          speed: `${activeCart.speedMph.toFixed(1)} mph`,
          speedMph: activeCart.speedMph,
          rangeMiles,
          destination: activeDestination,
          progressPct: currentCorridorPct
        });
      }

      if (isApi) {
        return sendJson(res, 404, { error: `Unknown API route: ${pathname}` });
      }

      // --- Strict Allowlisted Static File Server (blocks source/db/dotfiles regardless of OS case) ---
      const reqRel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
      if (reqRel.includes("/") || reqRel.includes("\\") || reqRel.includes("..") || !PUBLIC_ALLOWLIST.has(reqRel)) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("403 Forbidden");
        return;
      }

      const filePath = path.resolve(publicDir, reqRel);
      if (!filePath.startsWith(publicDir + path.sep)) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("403 Forbidden");
        return;
      }

      fs.readFile(filePath, (err, content) => {
        if (err) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("404 Page Not Found");
          return;
        }
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "text/plain; charset=utf-8" });
        res.end(content);
      });
    } catch (err) {
      const code = err.statusCode || 500;
      sendJson(res, code, { error: err.message || "Internal server error" });
    }
  });

  server.headersTimeout = 10000;
  server.requestTimeout = 15000;
  server.keepAliveTimeout = 5000;

  wsAdapter = attachWebSocketUpgrade(server, () => publicStateSnapshot(false), "/api/ws");
  server.sseClients = sseClients;
  server.wsClients = wsAdapter.wsClients;
  server.store = store;
  server.closeAllStreams = () => {
    for (const client of sseClients) {
      try { client.end(); } catch (e) {}
    }
    sseClients.clear();
    wsAdapter.closeAll();
  };
  server.on("close", () => {
    if (store && typeof store.close === "function") {
      store.close();
    }
  });

  return server;
}

if (require.main === module) {
  const PORT = Number(process.env.PORT) || 3000;
  const server = createAppServer();
  server.listen(PORT, () => {
    console.log(`MNSU CampusEco Server running at http://localhost:${PORT}`);
    console.log(`Real-Time SSE Stream: http://localhost:${PORT}/api/stream`);
    console.log(`WebSocket Stream:     ws://localhost:${PORT}/api/ws`);
    console.log(`Health Endpoint:      http://localhost:${PORT}/api/health`);
  });

  const shutdown = () => {
    server.closeAllStreams();
    server.close(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

module.exports = { createAppServer };
