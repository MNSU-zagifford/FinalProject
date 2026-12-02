// ========================================================
// CIS 483 - MNSU CampusEco Production Server
// Node.js REST API, SSE Real-Time Sync, RBAC Auth & Atomic Store
// Authors: Pratik Niroula, Zachary Gifford, Yeabsra Tetemke, Kirubel Dula
// ========================================================

const http = require("http");
const fs = require("fs");
const path = require("path");
const { loadOrCreateSecret, hashPassword, verifyPassword, signToken, verifyToken } = require("./lib/auth");
const { createStore } = require("./lib/storage");

const VALID_STATUSES = ["Received", "Loaded", "En Route", "Delivered"];
const VALID_SIZES = ["Small", "Medium", "Large"];
const VALID_PRIORITIES = ["Normal", "Urgent"];
const VALID_VEHICLE_STATUSES = ["Available", "On Delivery", "Charging", "Maintenance"];
const TRACKING_RE = /^[A-Za-z0-9_\-]{5,25}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_BODY_BYTES = 64 * 1024;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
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
  return CORRIDOR_WAYPOINTS[0];
}

function createAppServer(options = {}) {
  const publicDir = options.publicDir || __dirname;
  const dataDir = options.dataDir || path.join(__dirname, "database");
  const secret = loadOrCreateSecret(path.join(dataDir, ".secret"));
  const store = createStore(dataDir);
  const sseClients = new Set();
  const startedAt = Date.now();
  let currentCorridorPct = 30;

  function applySecurityHeaders(res, isApi = true) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    if (isApi) {
      res.setHeader("Cache-Control", "no-store");
    }
  }

  function sendJson(res, statusCode, payload) {
    res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(payload));
  }

  function readJsonBody(req) {
    return new Promise((resolve, reject) => {
      let bytes = 0;
      let body = "";
      req.on("data", chunk => {
        bytes += chunk.length;
        if (bytes > MAX_BODY_BYTES) {
          const err = new Error("Request body too large (max 64KB)");
          err.statusCode = 413;
          reject(err);
          req.destroy();
          return;
        }
        body += chunk;
      });
      req.on("end", () => {
        if (!body.trim()) return resolve({});
        try {
          resolve(JSON.parse(body));
        } catch (e) {
          const err = new Error("Invalid JSON payload");
          err.statusCode = 400;
          reject(err);
        }
      });
      req.on("error", err => reject(err));
    });
  }

  function getAuthUser(req, reqUrl) {
    const authHeader = req.headers.authorization || "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;
    const queryToken = reqUrl ? reqUrl.searchParams.get("token") : null;
    const token = bearer || queryToken;
    if (!token) return null;
    return verifyToken(token, secret);
  }

  function requireRole(req, res, reqUrl, allowedRoles) {
    const user = getAuthUser(req, reqUrl);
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

  function publicStateSnapshot() {
    const s = store.getState();
    return {
      status: "success",
      version: s.version,
      serverTime: new Date().toISOString(),
      packages: s.packages,
      vehicles: s.vehicles,
      events: s.events,
      dispatch: s.dispatch
    };
  }

  function broadcastStateUpdate() {
    const payload = `event: state_update\ndata: ${JSON.stringify(publicStateSnapshot())}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(payload);
      } catch (e) {
        sseClients.delete(client);
      }
    }
  }

  function csvCell(val) {
    const raw = String(val ?? "");
    const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
    return `"${safe.replace(/"/g, '""')}"`;
  }

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const pathname = reqUrl.pathname;
    const isApi = pathname.startsWith("/api/");

    applySecurityHeaders(res, isApi);

    if (req.method === "OPTIONS") {
      res.writeHead(200);
      res.end();
      return;
    }

    try {
      // --- Health Check Endpoint ---
      if (pathname === "/api/health" && req.method === "GET") {
        const s = store.getState();
        return sendJson(res, 200, {
          status: "ok",
          uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
          storage: "atomic-json-store",
          sseClients: sseClients.size,
          packages: s.packages.length,
          vehicles: s.vehicles.length,
          events: s.events.length
        });
      }

      // --- Server-Sent Events Real-Time Stream ---
      if (pathname === "/api/stream" && req.method === "GET") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          "Connection": "keep-alive"
        });
        res.write(`event: state_update\ndata: ${JSON.stringify(publicStateSnapshot())}\n\n`);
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
        const body = await readJsonBody(req);
        const username = String(body.username || "").trim();
        const password = String(body.password || "");
        if (!username || !password) {
          return sendJson(res, 400, { error: "Username and password are required." });
        }
        const s = store.getState();
        const user = s.users.find(u => u.username === username);
        if (!user || !verifyPassword(password, user.passwordHash)) {
          return sendJson(res, 401, { error: "Invalid username or password." });
        }
        const sessionUser = { id: user.id, username: user.username, email: user.email, role: user.role };
        const token = signToken(sessionUser, secret);
        return sendJson(res, 200, { status: "success", token, user: sessionUser });
      }

      if (pathname === "/api/auth/register" && req.method === "POST") {
        const body = await readJsonBody(req);
        const username = String(body.username || "").trim();
        const email = String(body.email || "").trim().toLowerCase();
        const password = String(body.password || "");
        if (!/^[A-Za-z0-9_]{3,32}$/.test(username)) {
          return sendJson(res, 400, { error: "Username must be 3-32 alphanumeric/underscore characters." });
        }
        if (!EMAIL_RE.test(email)) {
          return sendJson(res, 400, { error: "A valid campus email address is required." });
        }
        if (password.length < 8) {
          return sendJson(res, 400, { error: "Password must be at least 8 characters." });
        }
        const s = store.getState();
        if (s.users.some(u => u.username === username || u.email === email)) {
          return sendJson(res, 409, { error: "Username or email already registered." });
        }

        // Prevent unauthenticated privilege escalation: only an authenticated operator can provision staff roles
        const caller = getAuthUser(req, reqUrl);
        let role = "recipient";
        if (caller && caller.role === "operator" && ["operator", "courier", "recipient"].includes(body.role)) {
          role = body.role;
        }

        const newUser = {
          id: s.users.reduce((m, u) => Math.max(m, u.id || 0), 0) + 1,
          username,
          email,
          role,
          passwordHash: hashPassword(password)
        };
        s.users.push(newUser);
        store.save();

        const sessionUser = { id: newUser.id, username: newUser.username, email: newUser.email, role: newUser.role };
        const token = signToken(sessionUser, secret);
        return sendJson(res, 201, { status: "success", token, user: sessionUser });
      }

      if (pathname === "/api/auth/me" && req.method === "GET") {
        const user = getAuthUser(req, reqUrl);
        if (!user) return sendJson(res, 401, { error: "Not authenticated." });
        return sendJson(res, 200, { status: "success", user });
      }

      // --- Unified State Endpoint ---
      if (pathname === "/api/state" && req.method === "GET") {
        return sendJson(res, 200, publicStateSnapshot());
      }

      // --- CSV Manifest Export (Operator RBAC) ---
      if (pathname === "/api/packages/export.csv" && req.method === "GET") {
        const user = requireRole(req, res, reqUrl, ["operator", "courier"]);
        if (!user) return;
        const s = store.getState();
        const header = ["Tracking", "Destination", "Size", "Weight (lbs)", "Priority", "Status", "Signed By", "Signed At"].join(",");
        const rows = s.packages.map(p =>
          [p.tracking, p.destination, p.size, p.weight, p.priority, p.status, p.signedBy || "", p.signedAt || ""]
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

      // --- Packages CRUD & Sign-Off ---
      if (pathname === "/api/packages") {
        const s = store.getState();

        if (req.method === "GET") {
          const qTrack = reqUrl.searchParams.get("tracking");
          if (qTrack) {
            const match = s.packages.find(p => p.tracking.toUpperCase() === qTrack.toUpperCase());
            if (!match) {
              return sendJson(res, 404, { error: `Tracking number "${qTrack}" not found` });
            }
            return sendJson(res, 200, { status: "success", package: match });
          }
          return sendJson(res, 200, { status: "success", packages: s.packages });
        }

        if (req.method === "POST") {
          const actor = requireRole(req, res, reqUrl, ["operator"]);
          if (!actor) return;

          const newPkg = await readJsonBody(req);
          const tracking = String(newPkg.tracking || ("PKG-" + Math.floor(100000 + Math.random() * 900000))).trim().toUpperCase();
          const destination = String(newPkg.destination || "").trim();

          if (!TRACKING_RE.test(tracking)) {
            return sendJson(res, 400, { error: "Tracking number must be 5-25 alphanumeric, hyphen, or underscore characters." });
          }
          if (!destination || destination.length > 120) {
            return sendJson(res, 400, { error: "Valid campus destination (1-120 chars) is required." });
          }
          if (s.packages.some(p => p.tracking.toUpperCase() === tracking)) {
            return sendJson(res, 409, { error: `Tracking number "${tracking}" already exists` });
          }

          const weight = parseFloat(newPkg.weight);
          if (!Number.isFinite(weight) || weight < 0.1 || weight > 100) {
            return sendJson(res, 400, { error: "Weight must be between 0.1 and 100 lbs." });
          }

          const size = VALID_SIZES.includes(newPkg.size) ? newPkg.size : "Medium";
          const priority = VALID_PRIORITIES.includes(newPkg.priority) ? newPkg.priority : "Normal";

          const record = {
            tracking,
            destination,
            size,
            weight: Number(weight.toFixed(2)),
            priority,
            status: "Received",
            signedBy: null,
            signedAt: null,
            preferredLocation: null,
            handoffMode: null,
            recipientEmail: null
          };

          s.packages.unshift(record);
          s.version = (s.version || 1) + 1;
          store.recordEvent("Registration", record.tracking, `${actor.username}: Registered → ${record.destination} (${record.priority})`);
          store.save();
          broadcastStateUpdate();
          return sendJson(res, 201, { status: "success", package: record });
        }

        if (req.method === "PUT") {
          const update = await readJsonBody(req);
          const targetId = String(update.tracking || "").trim().toUpperCase();
          const pkg = s.packages.find(p => p.tracking.toUpperCase() === targetId);
          if (!pkg) {
            return sendJson(res, 404, { error: `Package "${targetId}" not found` });
          }

          const isStaffMutation = Boolean(
            (update.status && (!update.signedBy || update.status !== "Delivered")) ||
            update.destination
          );

          let actorName = "Recipient";
          if (isStaffMutation) {
            const staff = requireRole(req, res, reqUrl, ["operator", "courier"]);
            if (!staff) return;
            actorName = staff.username;
          }

          // Validate all fields before mutating in-memory state
          if (update.signedBy) {
            if (pkg.signedBy) {
              return sendJson(res, 409, { error: `Package ${pkg.tracking} was already electronically signed by ${pkg.signedBy}.` });
            }
            const signerPre = String(update.signedBy).trim();
            if (signerPre.length < 2 || signerPre.length > 80) {
              return sendJson(res, 400, { error: "Electronic signature must be 2-80 characters." });
            }
          }
          if (update.status !== undefined && !VALID_STATUSES.includes(update.status)) {
            return sendJson(res, 400, { error: `Invalid status "${update.status}"` });
          }
          if (update.destination !== undefined) {
            const destPre = String(update.destination).trim();
            if (!destPre || destPre.length > 120) {
              return sendJson(res, 400, { error: "Invalid destination length." });
            }
          }
          if (update.recipientEmail !== undefined && String(update.recipientEmail).trim() !== "") {
            if (!EMAIL_RE.test(String(update.recipientEmail).trim())) {
              return sendJson(res, 400, { error: "Invalid campus notification email format." });
            }
          }

          const prevStatus = pkg.status;
          if (update.status !== undefined) {
            pkg.status = update.status;
            if (["Loaded", "En Route", "Delivered"].includes(update.status)) {
              pkg.assignedVehicle = s.vehicles[0]?.name || "EcoCart 04";
            }
          }
          if (update.destination !== undefined) {
            pkg.destination = String(update.destination).trim();
          }
          if (update.preferredLocation !== undefined) {
            pkg.preferredLocation = String(update.preferredLocation).trim().slice(0, 80);
          }
          if (update.handoffMode !== undefined) {
            pkg.handoffMode = String(update.handoffMode).trim().slice(0, 80);
          }
          if (update.recipientEmail !== undefined && String(update.recipientEmail).trim() !== "") {
            pkg.recipientEmail = String(update.recipientEmail).trim();
          }

          if (update.signedBy) {
            pkg.signedBy = String(update.signedBy).trim();
            pkg.signedAt = update.signedAt || new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
            pkg.status = "Delivered";
            if (!pkg.assignedVehicle) pkg.assignedVehicle = s.vehicles[0]?.name || "EcoCart 04";
            store.recordEvent("Delivery", pkg.tracking, `Electronically signed by ${pkg.signedBy} (${pkg.signedAt})`);
          } else if (update.status) {
            store.recordEvent(pkg.status === "Delivered" ? "Delivery" : "Status", pkg.tracking, `${actorName}: Status → ${pkg.status}`);
          } else if (update.preferredLocation || update.handoffMode) {
            store.recordEvent("Status", pkg.tracking, `Preferences saved (${pkg.handoffMode || pkg.preferredLocation})`);
          }

          // Deduct 1% battery once when transitioning into Delivered
          if (pkg.status === "Delivered" && prevStatus !== "Delivered" && s.vehicles[0] && s.vehicles[0].battery > 10) {
            s.vehicles[0].battery -= 1;
          }

          s.version = (s.version || 1) + 1;
          store.save();
          broadcastStateUpdate();
          return sendJson(res, 200, { status: "success", package: pkg });
        }

        if (req.method === "DELETE") {
          const actor = requireRole(req, res, reqUrl, ["operator"]);
          if (!actor) return;
          const qTrack = String(reqUrl.searchParams.get("tracking") || "").trim().toUpperCase();
          const idx = s.packages.findIndex(p => p.tracking.toUpperCase() === qTrack);
          if (idx === -1) {
            return sendJson(res, 404, { error: `Tracking number "${qTrack}" not found` });
          }
          const [removed] = s.packages.splice(idx, 1);
          s.version = (s.version || 1) + 1;
          store.recordEvent("Status", removed.tracking, `${actor.username}: Cancelled shipment (${removed.destination})`);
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
          const actor = requireRole(req, res, reqUrl, ["courier", "operator"]);
          if (!actor) return;

          const data = await readJsonBody(req);
          const cartCode = String(data.cart_code || data.id || "cart04").trim();
          const target = s.vehicles.find(v => v.id === cartCode) || s.vehicles[0];

          if (data.battery !== undefined) {
            const b = Number(data.battery);
            if (!Number.isFinite(b) || b < 0 || b > 100) {
              return sendJson(res, 400, { error: "Battery percentage must be between 0 and 100." });
            }
            target.battery = Math.round(b);
          }
          if (data.status !== undefined) {
            if (!VALID_VEHICLE_STATUSES.includes(data.status)) {
              return sendJson(res, 400, { error: `Invalid vehicle status "${data.status}"` });
            }
            target.status = data.status;
          }
          if (data.name) target.name = String(data.name).trim().slice(0, 50);

          // Move active fleet vehicle to position 0 so telemetry & HUD show latest reported cart
          const idx = s.vehicles.indexOf(target);
          if (idx > 0) {
            s.vehicles.splice(idx, 1);
            s.vehicles.unshift(target);
          }

          s.version = (s.version || 1) + 1;
          store.recordEvent("Status", target.name, `${actor.username}: Battery ${target.battery}% (${target.status})`);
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
          const actor = requireRole(req, res, reqUrl, ["operator"]);
          if (!actor) return;
          const body = await readJsonBody(req);
          const note = String(body.note || "").trim().slice(0, 120);
          const view = body.view === "all" ? "all" : "active";
          s.dispatch = {
            note: note || "No active hub advisory.",
            view,
            updatedBy: actor.username,
            updatedAt: new Date().toISOString()
          };
          s.version = (s.version || 1) + 1;
          store.recordEvent("Status", "Dispatch", `${actor.username}: Broadcast "${s.dispatch.note}"`);
          store.save();
          broadcastStateUpdate();
          return sendJson(res, 200, { status: "success", dispatch: s.dispatch });
        }
      }

      // --- Telemetry Stream (Driven by Real Package State) ---
      if (pathname === "/api/telemetry" && req.method === "GET") {
        const s = store.getState();
        const activeCart = s.vehicles[0];
        const enRoutePkg =
          s.packages.find(p => p.status === "En Route" && p.priority === "Urgent") ||
          s.packages.find(p => p.status === "En Route");
        const loadedPkg = s.packages.find(p => p.status === "Loaded");

        const isCartOffline = activeCart.status === "Charging" || activeCart.status === "Maintenance";
        let targetWp = CORRIDOR_WAYPOINTS[0];
        let activeTracking = null;
        let activeDestination = "Ellis Ave Perimeter Hub (Staged)";

        if (!isCartOffline && enRoutePkg) {
          targetWp = resolveDestinationWaypoint(enRoutePkg.destination);
          activeTracking = enRoutePkg.tracking;
          activeDestination = `${enRoutePkg.tracking} → ${enRoutePkg.destination}`;
          // Advance corridor marker smoothly toward actual destination
          if (Math.abs(targetWp.pct - currentCorridorPct) <= 12) {
            currentCorridorPct = targetWp.pct;
          } else {
            currentCorridorPct += currentCorridorPct < targetWp.pct ? 10 : -10;
          }
          const t = (currentCorridorPct - CORRIDOR_WAYPOINTS[0].pct) / (targetWp.pct - CORRIDOR_WAYPOINTS[0].pct || 1);
          const clampedT = Math.max(0, Math.min(1, t));
          activeCart.latitude = CORRIDOR_WAYPOINTS[0].lat + (targetWp.lat - CORRIDOR_WAYPOINTS[0].lat) * clampedT;
          activeCart.longitude = CORRIDOR_WAYPOINTS[0].lng + (targetWp.lng - CORRIDOR_WAYPOINTS[0].lng) * clampedT;
          activeCart.speedMph = Number((Math.random() * 2.2 + 8.6).toFixed(1));
        } else {
          // Staged/Idle at Hub or Charging Dock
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

      // Unknown API endpoint returns structured JSON 404
      if (isApi) {
        return sendJson(res, 404, { error: `Unknown API route: ${pathname}` });
      }

      // --- Static File Server with Path Traversal Protection ---
      const safePath = path.normalize(pathname).replace(/^(\.\.[\/\\])+/, "");
      const filePath = path.join(publicDir, safePath === "/" ? "index.html" : safePath);

      if (
        !filePath.startsWith(publicDir) ||
        path.basename(filePath).startsWith(".") ||
        filePath.includes(`${path.sep}database${path.sep}`) ||
        filePath.includes(`${path.sep}lib${path.sep}`) ||
        filePath.includes(`${path.sep}tests${path.sep}`)
      ) {
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("403 Forbidden");
        return;
      }

      fs.readFile(filePath, (err, content) => {
        if (err) {
          res.writeHead(404, { "Content-Type": "text/plain" });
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

  server.sseClients = sseClients;
  return server;
}

if (require.main === module) {
  const PORT = Number(process.env.PORT) || 3000;
  const server = createAppServer();
  server.listen(PORT, () => {
    console.log(`MNSU CampusEco Server running at http://localhost:${PORT}`);
    console.log(`Real-Time SSE Stream: http://localhost:${PORT}/api/stream`);
    console.log(`Health Endpoint:      http://localhost:${PORT}/api/health`);
  });

  const shutdown = () => {
    for (const client of server.sseClients) {
      try { client.end(); } catch (e) {}
    }
    server.close(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

module.exports = { createAppServer };
