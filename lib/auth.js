// ========================================================
// CIS 483 / CIS 583 - MNSU CampusEco Hardened Auth & JWT Module
// Non-blocking scrypt hashing + strict HS256 JWT + jti revocation
// ========================================================

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const JWT_ISSUER = "campuseco-auth";
const JWT_AUDIENCE = "campuseco-api";
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, maxmem: 32 * 1024 * 1024 };

function loadOrCreateSecret(secretFile) {
  if (process.env.CAMPUSECO_SECRET && process.env.CAMPUSECO_SECRET.length >= 32) {
    return process.env.CAMPUSECO_SECRET;
  }
  try {
    if (fs.existsSync(secretFile)) {
      const existing = fs.readFileSync(secretFile, "utf8").trim();
      if (existing.length >= 32) return existing;
    }
    fs.mkdirSync(path.dirname(secretFile), { recursive: true });
    const generated = crypto.randomBytes(32).toString("hex");
    fs.writeFileSync(secretFile, generated, { mode: 0o600 });
    return generated;
  } catch (e) {
    if (process.env.NODE_ENV === "production") {
      throw new Error(`Unable to initialize persistent signing secret: ${e.message}`);
    }
    return crypto.randomBytes(32).toString("hex");
  }
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(String(password), salt, 64, SCRYPT_PARAMS).toString("hex");
  return `scrypt$${salt}$${derived}`;
}

function hashPasswordAsync(password) {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16).toString("hex");
    crypto.scrypt(String(password), salt, 64, SCRYPT_PARAMS, (err, derived) => {
      if (err) return reject(err);
      resolve(`scrypt$${salt}$${derived.toString("hex")}`);
    });
  });
}

function verifyPassword(password, storedHash) {
  if (typeof storedHash !== "string") return false;
  const parts = storedHash.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, salt, hexDigest] = parts;
  const expected = Buffer.from(hexDigest, "hex");
  const actual = crypto.scryptSync(String(password), salt, 64, SCRYPT_PARAMS);
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

function verifyPasswordAsync(password, storedHash) {
  return new Promise(resolve => {
    if (typeof storedHash !== "string") return resolve(false);
    const parts = storedHash.split("$");
    if (parts.length !== 3 || parts[0] !== "scrypt") return resolve(false);
    const [, salt, hexDigest] = parts;
    const expected = Buffer.from(hexDigest, "hex");
    crypto.scrypt(String(password), salt, 64, SCRYPT_PARAMS, (err, actual) => {
      if (err || expected.length !== actual.length) return resolve(false);
      resolve(crypto.timingSafeEqual(expected, actual));
    });
  });
}

function b64urlEncode(input) {
  return Buffer.from(input)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function b64urlDecode(str) {
  const pad = 4 - (str.length % 4 || 4);
  const normalized = str.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat(pad === 4 ? 0 : pad);
  return Buffer.from(normalized, "base64").toString("utf8");
}

function signToken(payload, secret, ttlSeconds = 3600) {
  const header = b64urlEncode(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: JWT_ISSUER,
    aud: JWT_AUDIENCE,
    sub: String(payload.id ?? payload.sub ?? payload.username),
    jti: crypto.randomUUID(),
    iat: now,
    nbf: now,
    exp: now + ttlSeconds,
    ...payload
  };
  const body = b64urlEncode(JSON.stringify(claims));
  const sig = crypto
    .createHmac("sha256", secret)
    .update(`${header}.${body}`)
    .digest("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
  return `${header}.${body}.${sig}`;
}

function verifyToken(token, secret, revokedJtis = null) {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [headerSeg, bodySeg, sigSeg] = parts;

  // Enforce protected header algorithm before cryptographic verification (blocks alg=none)
  let parsedHeader;
  try {
    parsedHeader = JSON.parse(b64urlDecode(headerSeg));
  } catch (e) {
    return null;
  }
  if (!parsedHeader || parsedHeader.alg !== "HS256" || parsedHeader.typ !== "JWT") {
    return null;
  }

  const expectedSig = crypto
    .createHmac("sha256", secret)
    .update(`${headerSeg}.${bodySeg}`)
    .digest("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");

  const sigBuf = Buffer.from(sigSeg);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const decoded = JSON.parse(b64urlDecode(bodySeg));
    const now = Math.floor(Date.now() / 1000);
    if (decoded.iss !== JWT_ISSUER || decoded.aud !== JWT_AUDIENCE) return null;
    if (typeof decoded.exp !== "number" || !Number.isFinite(decoded.exp) || now > decoded.exp) {
      return null;
    }
    if (typeof decoded.nbf === "number" && now < decoded.nbf - 5) {
      return null;
    }
    if (revokedJtis && decoded.jti && revokedJtis.has(decoded.jti)) {
      return null;
    }
    return decoded;
  } catch (e) {
    return null;
  }
}

module.exports = {
  JWT_ISSUER,
  JWT_AUDIENCE,
  loadOrCreateSecret,
  hashPassword,
  hashPasswordAsync,
  verifyPassword,
  verifyPasswordAsync,
  signToken,
  verifyToken
};
