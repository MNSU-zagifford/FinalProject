// ========================================================
// CIS 483 / CIS 583 - MNSU CampusEco Home Health Probe (CSP-Clean)
// Queries /api/health to populate Hero Live Snapshot & Services Matrix
// ========================================================

(function () {
  async function refreshHealth() {
    var nodeEl = document.getElementById("health-node");
    var storeEl = document.getElementById("health-store");
    var countsEl = document.getElementById("health-counts");
    var auditEl = document.getElementById("health-audit");
    var heroPkgs = document.getElementById("hero-packages");
    var heroCarts = document.getElementById("hero-vehicles");
    var heroAudit = document.getElementById("hero-audit");
    var heroStreams = document.getElementById("hero-streams");

    try {
      var res = await fetch("/api/health");
      if (!res.ok) throw new Error("HTTP " + res.status);
      var h = await res.json();

      if (nodeEl) {
        nodeEl.className = "badge badge-delivered";
        nodeEl.textContent = "Online (" + h.uptimeSeconds + "s • " + h.sseClients + " SSE / " + h.wsClients + " WS)";
      }
      if (storeEl) {
        storeEl.className = "badge badge-delivered";
        storeEl.textContent = "Atomic Disk Sync";
      }
      if (countsEl) {
        countsEl.textContent = h.packages + " pkgs, " + h.vehicles + " carts, " + h.events + " events";
      }
      if (auditEl) {
        auditEl.className = h.auditChainValid ? "badge badge-delivered" : "badge badge-urgent";
        auditEl.textContent = h.auditChainValid
          ? "SHA-256 Verified (" + h.auditChainLength + " entries)"
          : "Integrity Warning";
      }
      if (heroPkgs) heroPkgs.textContent = String(h.packages);
      if (heroCarts) heroCarts.textContent = String(h.vehicles);
      if (heroAudit) heroAudit.textContent = h.auditChainValid ? "Verified" : "Alert";
      if (heroStreams) heroStreams.textContent = String((h.sseClients || 0) + (h.wsClients || 0));
    } catch (e) {
      if (nodeEl) {
        nodeEl.className = "badge badge-urgent";
        nodeEl.textContent = "Offline / Static Preview";
      }
      if (storeEl) {
        storeEl.className = "badge badge-loaded";
        storeEl.textContent = "Local Fallback";
      }
      if (countsEl) countsEl.textContent = "Disconnected";
      if (auditEl) {
        auditEl.className = "badge badge-normal";
        auditEl.textContent = "Unavailable";
      }
      if (heroPkgs) heroPkgs.textContent = "—";
      if (heroCarts) heroCarts.textContent = "—";
      if (heroAudit) heroAudit.textContent = "Offline";
      if (heroStreams) heroStreams.textContent = "0";
    }
  }

  refreshHealth();
  setInterval(refreshHealth, 5000);
})();
