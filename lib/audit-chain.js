// ========================================================
// CIS 483 / CIS 583 - MNSU CampusEco Tamper-Evident Audit Chain
// Canonical SHA-256 hash-chained ledger and deterministic verifier
// ========================================================

const crypto = require("crypto");

const GENESIS_HASH = "0".repeat(64);

function canonicalEventString(entry) {
  return [
    entry.seq,
    entry.at,
    entry.kind,
    entry.tracking || "SYSTEM",
    entry.actor || "system",
    entry.detail || "",
    entry.prevHash || GENESIS_HASH
  ].join("|");
}

function computeEventHash(entry) {
  return crypto.createHash("sha256").update(canonicalEventString(entry), "utf8").digest("hex");
}

function appendAuditEntry(auditLog, { kind, tracking, actor, detail, at }) {
  const prev = auditLog.length > 0 ? auditLog[auditLog.length - 1] : null;
  const seq = prev ? prev.seq + 1 : 1;
  const prevHash = prev ? prev.eventHash : GENESIS_HASH;
  const entry = {
    seq,
    at: at || new Date().toISOString(),
    kind: String(kind || "Status"),
    tracking: String(tracking || "SYSTEM"),
    actor: String(actor || "system"),
    detail: String(detail || ""),
    prevHash
  };
  entry.eventHash = computeEventHash(entry);
  auditLog.push(entry);
  return entry;
}

function verifyAuditChain(auditLog) {
  if (!Array.isArray(auditLog)) {
    return { valid: false, length: 0, headHash: null, brokenAtSeq: 1, reason: "Audit log is not an array" };
  }
  if (auditLog.length === 0) {
    return { valid: true, length: 0, headHash: GENESIS_HASH, brokenAtSeq: null };
  }

  let expectedPrev = GENESIS_HASH;
  for (let i = 0; i < auditLog.length; i++) {
    const entry = auditLog[i];
    const expectedSeq = i + 1;
    if (entry.seq !== expectedSeq) {
      return { valid: false, length: auditLog.length, headHash: null, brokenAtSeq: expectedSeq, reason: "Sequence gap or reorder" };
    }
    if (entry.prevHash !== expectedPrev) {
      return { valid: false, length: auditLog.length, headHash: null, brokenAtSeq: entry.seq, reason: "prevHash linkage mismatch" };
    }
    const recomputed = computeEventHash(entry);
    if (entry.eventHash !== recomputed) {
      return { valid: false, length: auditLog.length, headHash: null, brokenAtSeq: entry.seq, reason: "SHA-256 payload digest mismatch" };
    }
    expectedPrev = entry.eventHash;
  }

  return {
    valid: true,
    length: auditLog.length,
    headHash: auditLog[auditLog.length - 1].eventHash,
    brokenAtSeq: null
  };
}

module.exports = {
  GENESIS_HASH,
  canonicalEventString,
  computeEventHash,
  appendAuditEntry,
  verifyAuditChain
};
