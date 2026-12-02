// ========================================================
// CIS 483 / CIS 583 - MNSU CampusEco Security Middleware
// Rate limiting, CSRF double-submit verification, CORS & CSP
// ========================================================

const crypto = require("crypto");

function parseCookies(cookieHeader) {
  const out = Object.create(null);
  if (!cookieHeader || typeof cookieHeader !== "string") return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch (e) {
      out[key] = val;
    }
  }
  return out;
}

function createRateLimiter(enabled = true) {
  const buckets = new Map();
  const RULES = {
    auth_login: { limit: 10, windowMs: 60 * 1000 },
    auth_register: { limit: 5, windowMs: 5 * 60 * 1000 },
    api_write: { limit: 120, windowMs: 60 * 1000 }
  };

  function getClientIp(req) {
    const raw = (req.socket && req.socket.remoteAddress) || "127.0.0.1";
    return raw.startsWith("::ffff:") ? raw.slice(7) : raw;
  }

  function check(req, res, bucketName) {
    if (!enabled) return true;
    const rule = RULES[bucketName];
    if (!rule) return true;

    const ip = getClientIp(req);
    const key = `${bucketName}:${ip}`;
    const now = Date.now();
    const cutoff = now - rule.windowMs;
    const timestamps = (buckets.get(key) || []).filter(ts => ts > cutoff);

    if (timestamps.length >= rule.limit) {
      const resetMs = Math.max(1000, timestamps[0] + rule.windowMs - now);
      const retrySec = Math.ceil(resetMs / 1000);
      res.setHeader("X-RateLimit-Limit", String(rule.limit));
      res.setHeader("X-RateLimit-Remaining", "0");
      res.setHeader("X-RateLimit-Reset", String(Math.ceil((now + resetMs) / 1000)));
      res.setHeader("Retry-After", String(retrySec));
      return false;
    }

    timestamps.push(now);
    buckets.set(key, timestamps);
    if (buckets.size > 5000) {
      for (const [k, list] of buckets.entries()) {
        if (!list.length || list[list.length - 1] < cutoff) buckets.delete(k);
      }
    }

    res.setHeader("X-RateLimit-Limit", String(rule.limit));
    res.setHeader("X-RateLimit-Remaining", String(rule.limit - timestamps.length));
    res.setHeader("X-RateLimit-Reset", String(Math.ceil((now + rule.windowMs) / 1000)));
    return true;
  }

  return { check };
}

function isOriginAllowed(origin, req) {
  if (!origin) return true;
  if (process.env.CAMPUSECO_ALLOWED_ORIGINS) {
    const allowed = process.env.CAMPUSECO_ALLOWED_ORIGINS.split(",").map(s => s.trim());
    if (allowed.includes(origin)) return true;
  }
  try {
    const parsed = new URL(origin);
    const hostHeader = (req.headers.host || "").split(":")[0];
    const allowedHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);
    if (hostHeader) allowedHosts.add(hostHeader);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && allowedHosts.has(parsed.hostname);
  } catch (e) {
    return false;
  }
}

function applySecurityHeaders(req, res, isApi = true) {
  const origin = req.headers.origin;
  if (origin && isOriginAllowed(origin, req)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-CSRF-Token");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "geolocation=(), microphone=(), camera=()");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");

  if (isApi) {
    res.setHeader("Cache-Control", "no-store");
  } else {
    res.setHeader(
      "Content-Security-Policy",
      [
        "default-src 'self'",
        "script-src 'self' https://code.jquery.com https://ajax.googleapis.com",
        "style-src 'self'",
        "img-src 'self' data:",
        "connect-src 'self' ws: wss:",
        "object-src 'none'",
        "base-uri 'self'",
        "frame-ancestors 'none'",
        "form-action 'self'"
      ].join("; ")
    );
  }
}

function generateCsrfToken() {
  return crypto.randomBytes(24).toString("hex");
}

function verifyDoubleSubmitCsrf(req) {
  const cookies = parseCookies(req.headers.cookie);
  const csrfCookie = cookies.campuseco_csrf;
  const authCookie = cookies.campuseco_token;
  const csrfHeader = req.headers["x-csrf-token"];

  // When requests rely on browser cookies (or supply a CSRF cookie), verify double-submit header
  if (authCookie || csrfCookie) {
    if (!csrfCookie || !csrfHeader || typeof csrfHeader !== "string") return false;
    const a = Buffer.from(csrfCookie);
    const b = Buffer.from(csrfHeader.trim());
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }
  return true;
}

module.exports = {
  parseCookies,
  createRateLimiter,
  isOriginAllowed,
  applySecurityHeaders,
  generateCsrfToken,
  verifyDoubleSubmitCsrf
};
