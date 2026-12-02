// ========================================================
// CIS 483 / 583 - MNSU CampusEco
// Phase 3: Task 3.2 - Node.js Server & Telemetry Feed
// Authors: Pratik Niroula, Zachary Gifford, Yeabsra Tetemke, Kirubel Dula
// ========================================================

const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = 3000;
const PUBLIC_DIR = __dirname;

// Starter packages if database/packages.json does not exist
let packages = [
  { tracking: "PKG10234", destination: "Julia Sears Residence Hall", size: "Medium", weight: 4.5, priority: "Normal", status: "Loaded", signedBy: null, signedAt: null },
  { tracking: "PKG39281", destination: "Centennial Student Union — Locker Array A", size: "Small", weight: 1.2, priority: "Urgent", status: "En Route", signedBy: null, signedAt: null },
  { tracking: "PKG57321", destination: "Memorial Library", size: "Large", weight: 12.0, priority: "Normal", status: "Received", signedBy: null, signedAt: null },
  { tracking: "PKG84920", destination: "Armstrong Hall", size: "Medium", weight: 3.8, priority: "Normal", status: "Delivered", signedBy: "Dr. S. Alkhushayni", signedAt: "09:40 AM" },
  { tracking: "PKG12345", destination: "Preska Residence Hall", size: "Small", weight: 2.0, priority: "Normal", status: "Received", signedBy: null, signedAt: null }
];

const DB_FILE = path.join(__dirname, "database", "packages.json");
try {
  if (fs.existsSync(DB_FILE)) {
    const fileData = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
    if (Array.isArray(fileData) && fileData.length) packages = fileData;
  } else {
    fs.writeFileSync(DB_FILE, JSON.stringify(packages, null, 2));
  }
} catch (e) {
  console.log("Using default packages list");
}

function persistPackages() {
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(packages, null, 2));
  } catch (e) {}
}

let cart = {
  id: "cart04",
  name: "EcoCart 04",
  battery: 82,
  status: "On Delivery",
  latitude: 44.147218,
  longitude: -93.998780,
  speedMph: 9.2
};

// Campus corridor stops for realistic telemetry streaming
const corridorWaypoints = [
  { stop: "Ellis Ave Perimeter Hub", lat: 44.149410, lng: -93.995120, pct: 8 },
  { stop: "Memorial Library Corridor", lat: 44.147218, lng: -93.998780, pct: 30 },
  { stop: "Centennial Student Union", lat: 44.146350, lng: -94.000420, pct: 52 },
  { stop: "Julia Sears Residence Hall", lat: 44.145520, lng: -94.002150, pct: 76 },
  { stop: "Trafton Science Center", lat: 44.144810, lng: -93.997640, pct: 94 }
];
let waypointIdx = 1;

// Chronological audit events shared across all portals via /api/state
let events = [
  { at: new Date(Date.now() - 15 * 60000).toISOString(), kind: "Delivery", tracking: "PKG84920", detail: "Delivered to Armstrong Hall & signed by Dr. S. Alkhushayni" },
  { at: new Date(Date.now() - 9 * 60000).toISOString(), kind: "Status", tracking: "PKG39281", detail: "En Route to Centennial Student Union — Locker Array A" },
  { at: new Date(Date.now() - 4 * 60000).toISOString(), kind: "Status", tracking: "PKG10234", detail: "Loaded onto EcoCart 04" },
  { at: new Date(Date.now() - 2 * 60000).toISOString(), kind: "Registration", tracking: "PKG12345", detail: "Checked in at Ellis Perimeter Hub → Preska Residence Hall" }
];

function recordEvent(kind, tracking, detail) {
  events.unshift({
    at: new Date().toISOString(),
    kind,
    tracking,
    detail
  });
  if (events.length > 25) events = events.slice(0, 25);
}

// MIME types for serving static files
const mimeTypes = {
  ".html": "text/html",
  ".css": "text/css",
  ".js": "application/javascript",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml"
};

// Create local HTTP server
const server = http.createServer((req, res) => {
  const reqUrl = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const pathname = reqUrl.pathname;

  // Allow cross-origin requests
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    res.writeHead(200);
    res.end();
    return;
  }

  // --- API 0: Unified System State Endpoint ---
  if (pathname === "/api/state") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      status: "success",
      packages,
      vehicles: [cart],
      events
    }));
    return;
  }

  // --- API 1: Packages Endpoint ---
  if (pathname === "/api/packages") {
    if (req.method === "GET") {
      const qTrack = reqUrl.searchParams.get("tracking");
      if (qTrack) {
        const match = packages.find(p => p.tracking.toUpperCase() === qTrack.toUpperCase());
        if (!match) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `Tracking number "${qTrack}" not found` }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "success", package: match }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "success", packages }));
      return;
    }

    if (req.method === "POST") {
      let body = "";
      req.on("data", chunk => { body += chunk; });
      req.on("end", () => {
        try {
          const newPkg = JSON.parse(body);
          const tracking = String(newPkg.tracking || ("PKG-" + Math.floor(100000 + Math.random() * 900000))).trim().toUpperCase();
          const destination = String(newPkg.destination || "").trim();

          if (!destination) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Missing required field: destination" }));
            return;
          }
          if (packages.some(p => p.tracking.toUpperCase() === tracking)) {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: `Tracking number "${tracking}" already exists` }));
            return;
          }

          const record = {
            tracking,
            destination,
            size: newPkg.size || "Medium",
            weight: parseFloat(newPkg.weight) || 1.0,
            priority: newPkg.priority || "Normal",
            status: newPkg.status || "Received",
            signedBy: null,
            signedAt: null
          };

          packages.unshift(record);
          persistPackages();
          recordEvent("Registration", record.tracking, `Destination: ${record.destination} (${record.priority})`);
          console.log(`[Server] New package added: ${record.tracking} -> ${record.destination}`);

          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: "success", package: record }));
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid JSON format" }));
        }
      });
      return;
    }

    if (req.method === "PUT") {
      let body = "";
      req.on("data", chunk => { body += chunk; });
      req.on("end", () => {
        try {
          const update = JSON.parse(body);
          const targetId = String(update.tracking || "").trim().toUpperCase();
          const pkg = packages.find(p => p.tracking.toUpperCase() === targetId);
          if (!pkg) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Package not found" }));
            return;
          }

          if (update.status) pkg.status = update.status;
          if (update.destination) pkg.destination = update.destination;
          if (update.preferredLocation) pkg.preferredLocation = update.preferredLocation;
          if (update.handoffMode) pkg.handoffMode = update.handoffMode;
          if (update.recipientEmail) pkg.recipientEmail = update.recipientEmail;

          if (update.signedBy) {
            pkg.signedBy = String(update.signedBy).trim();
            pkg.signedAt = update.signedAt || new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
            pkg.status = "Delivered";
            recordEvent("Delivery", pkg.tracking, `Electronically signed by ${pkg.signedBy} (${pkg.signedAt})`);
          } else if (update.status) {
            recordEvent(pkg.status === "Delivered" ? "Delivery" : "Status", pkg.tracking, `Updated status to ${pkg.status}`);
          } else if (update.preferredLocation || update.handoffMode) {
            recordEvent("Status", pkg.tracking, `Preferences updated (${update.handoffMode || update.preferredLocation})`);
          }

          persistPackages();
          console.log(`[Server] Package updated: ${pkg.tracking} -> ${pkg.status}`);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: "success", package: pkg }));
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid JSON format" }));
        }
      });
      return;
    }
  }

  // --- API 2: Vehicles Endpoint ---
  if (pathname === "/api/vehicles") {
    if (req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "success", vehicle: cart }));
      return;
    }

    if (req.method === "PUT") {
      let body = "";
      req.on("data", chunk => { body += chunk; });
      req.on("end", () => {
        try {
          const data = JSON.parse(body);
          if (data.battery !== undefined) cart.battery = Math.max(0, Math.min(100, Number(data.battery)));
          if (data.status) cart.status = String(data.status);
          if (data.name) cart.name = String(data.name);
          if (data.cart_code) cart.id = String(data.cart_code);

          recordEvent("Status", cart.name, `Battery reported at ${cart.battery}% (${cart.status})`);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: "success", vehicle: cart }));
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid JSON format" }));
        }
      });
      return;
    }
  }

  // --- API 3: Telemetry Stream (Task 3.2 Requirement) ---
  if (pathname === "/api/telemetry") {
    waypointIdx = (waypointIdx + 1) % corridorWaypoints.length;
    const wp = corridorWaypoints[waypointIdx];
    cart.latitude = wp.lat + (Math.random() - 0.5) * 0.00018;
    cart.longitude = wp.lng + (Math.random() - 0.5) * 0.00018;
    cart.speedMph = Number((Math.random() * 2.8 + 8.0).toFixed(1));

    const rangeMiles = Math.max(0, Math.round((cart.battery / 100) * 38));
    const telemetry = {
      timestamp: new Date().toLocaleTimeString(),
      vehicle: cart.name,
      battery: `${cart.battery}%`,
      batteryPct: cart.battery,
      status: cart.status,
      gps: {
        lat: cart.latitude.toFixed(6),
        lng: cart.longitude.toFixed(6)
      },
      speed: `${cart.speedMph.toFixed(1)} mph`,
      speedMph: cart.speedMph,
      rangeMiles,
      destination: wp.stop,
      progressPct: wp.pct
    };

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(telemetry, null, 2));
    return;
  }

  // --- Static File Server with Path Traversal Protection ---
  const safePath = path.normalize(pathname).replace(/^(\.\.[\/\\])+/, "");
  let filePath = path.join(PUBLIC_DIR, safePath === "/" ? "index.html" : safePath);

  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403, { "Content-Type": "text/plain" });
    res.end("403 Forbidden: Directory traversal blocked");
    return;
  }

  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("404 Page Not Found");
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = mimeTypes[ext] || "text/plain";
    res.writeHead(200, { "Content-Type": contentType });
    res.end(content);
  });
});

server.listen(PORT, () => {
  console.log(`MNSU CampusEco Server running at http://localhost:${PORT}`);
  console.log(`Telemetry stream available at http://localhost:${PORT}/api/telemetry`);
});
