// ========================================================
// CIS 483 / CIS 583: Web Applications & User Interface Design
// Project: MNSU CampusEco - Smart Logistics System (Production Client)
// Authors: Pratik Niroula, Zachary Gifford, Yeabsra Tetemke, Kirubel Dula
// ========================================================

// Task 2.1: Model constructors for core system entities
function Package(tracking, destination, size, weight, priority, status, signedBy, signedAt) {
  this.tracking = tracking;
  this.destination = destination;
  this.size = size || "Medium";
  this.weight = Number(weight) || 1.0;
  this.priority = priority || "Normal";
  this.status = status || "Received";
  this.signedBy = signedBy || null;
  this.signedAt = signedAt || null;
}

function Vehicle(id, name, battery, status) {
  this.id = id;
  this.name = name;
  this.battery = (battery === undefined || battery === null || battery === "") ? 100 : Number(battery);
  this.status = status || "Available";
}

function EcoCourier(id, name, vehicleId) {
  this.id = id;
  this.name = name;
  this.vehicleId = vehicleId || "cart04";
}

// Main CampusEco application module
const CampusEco = (() => {
  const statuses = ["Received", "Loaded", "En Route", "Delivered"];
  const $ = window.jQuery;

  const defaultPackages = [
    new Package("PKG10234", "Julia Sears Residence Hall", "Medium", 4.5, "Normal", "Loaded"),
    new Package("PKG39281", "Centennial Student Union — Locker Array A", "Small", 1.2, "Urgent", "En Route"),
    new Package("PKG57321", "Memorial Library", "Large", 12.0, "Normal", "Received"),
    new Package("PKG84920", "Armstrong Hall", "Medium", 3.8, "Normal", "Delivered", "Dr. S. Alkhushayni", "09:40 AM"),
    new Package("PKG12345", "Preska Residence Hall", "Small", 2.0, "Normal", "Received")
  ];

  const defaultVehicle = new Vehicle("cart04", "EcoCart 04", 82, "On Delivery");
  const activeCourier = new EcoCourier("courier01", "Maverick Courier", "cart04");

  const state = {
    version: 0,
    packages: defaultPackages,
    vehicles: [defaultVehicle],
    courier: activeCourier,
    events: [
      { at: new Date().toISOString(), kind: "Status", tracking: "PKG10234", detail: "Loaded onto EcoCart 04" },
      { at: new Date().toISOString(), kind: "Registration", tracking: "PKG12345", detail: "Checked in at Central Hub" }
    ],
    dispatch: {
      note: "EcoCart 04 en route to Centennial Student Union with priority packages.",
      view: "active"
    },
    selectedTracking: "PKG10234",
    prefsLoadedFor: null,
    prefsDirty: false,
    serverOnline: false,
    sseConnected: false,
    authToken: null,
    authUser: null
  };

  const msgTimers = {};
  const inFlightOps = new Set();
  let eventSource = null;
  let telemetryTimer = null;
  let telemetryInFlight = false;

  const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[c]));

  function getCookie(name) {
    const parts = document.cookie ? document.cookie.split("; ") : [];
    for (const part of parts) {
      const idx = part.indexOf("=");
      if (idx > 0 && part.slice(0, idx) === name) {
        try { return decodeURIComponent(part.slice(idx + 1)); } catch (e) { return part.slice(idx + 1); }
      }
    }
    return "";
  }

  function setSyncPill(mode, text) {
    const pill = $("#sync-status-pill");
    if (!pill.length) return;
    pill.removeClass("polling error").addClass(mode === "sse" ? "" : mode).text(text);
  }

  function showSyncError(errMsg) {
    const banner = $("#sync-alert");
    if (banner.length) {
      banner.text(`Server Sync Notice: ${errMsg}`).stop(true, true).slideDown(150);
    }
    setSyncPill("error", "Sync Issue");
  }

  function clearSyncError() {
    const banner = $("#sync-alert");
    if (banner.length && banner.is(":visible")) banner.slideUp(150);
  }

  const message = (area, text, error = false) => {
    const el = $("#" + area + "-message");
    if (el.length) {
      if (msgTimers[area]) clearTimeout(msgTimers[area]);
      el.stop(true, true).removeClass("is-hidden").hide().text(text).toggleClass("error", error).slideDown(200);
      msgTimers[area] = setTimeout(() => el.fadeOut(500), 4200);
    }
    if (window.showToast) showToast(text, error ? "error" : "success");
  };

  const json = (method, body) => ({ method, body: JSON.stringify(body) });

  function getPortalRole() {
    return $("#staff-auth-card").length ? ($("#staff-auth-card").data("portal-role") || null) : null;
  }

  function saveAuthSession(token, user) {
    state.authToken = token || null;
    state.authUser = user || null;
    const portalRole = getPortalRole();
    try {
      if (token && user && user.role) {
        localStorage.setItem(`campuseco_token_${user.role}`, token);
        localStorage.setItem(`campuseco_user_${user.role}`, JSON.stringify(user));
        if (portalRole && portalRole !== user.role && user.role === "operator") {
          localStorage.setItem(`campuseco_token_${portalRole}`, token);
          localStorage.setItem(`campuseco_user_${portalRole}`, JSON.stringify(user));
        }
      } else if (portalRole) {
        localStorage.removeItem(`campuseco_token_${portalRole}`);
        localStorage.removeItem(`campuseco_user_${portalRole}`);
        sessionStorage.removeItem("campuseco_token");
        sessionStorage.removeItem("campuseco_user");
      } else {
        localStorage.removeItem("campuseco_token_operator");
        localStorage.removeItem("campuseco_user_operator");
        localStorage.removeItem("campuseco_token_courier");
        localStorage.removeItem("campuseco_user_courier");
        sessionStorage.removeItem("campuseco_token");
        sessionStorage.removeItem("campuseco_user");
      }
    } catch (e) {}
    renderAuthUI();
  }

  function loadAuthSession() {
    const portalRole = getPortalRole();
    try {
      // Clear legacy single-slot sessionStorage so courier sessions never bleed into Central Hub
      sessionStorage.removeItem("campuseco_token");
      sessionStorage.removeItem("campuseco_user");

      const candidateRoles = portalRole === "operator"
        ? ["operator"]
        : portalRole === "courier"
          ? ["courier", "operator"]
          : ["operator", "courier"];

      for (const r of candidateRoles) {
        const token = localStorage.getItem(`campuseco_token_${r}`);
        const rawUser = localStorage.getItem(`campuseco_user_${r}`);
        if (token && rawUser) {
          const parsed = JSON.parse(rawUser);
          if (parsed && (parsed.role === r || parsed.role === "operator")) {
            state.authToken = token;
            state.authUser = parsed;
            return;
          }
        }
      }
    } catch (e) {}
  }

  function renderAuthUI() {
    if (!$("#staff-auth-card").length) return;
    const expectedRole = getPortalRole();
    const roleMatch = Boolean(
      state.authUser &&
      state.authToken &&
      (!expectedRole || state.authUser.role === expectedRole || state.authUser.role === "operator")
    );
    if (roleMatch) {
      $("#auth-actions-logged-in").removeClass("is-hidden");
      $("#auth-user-badge").text(`${state.authUser.username} • ${state.authUser.role.toUpperCase()}`);
      $("#staff-login-form").addClass("is-hidden");
      $("#auth-session-status").text(
        `Authenticated session active (${state.authUser.email}). Write operations authorized.`
      );
    } else {
      $("#staff-login-form").removeClass("is-hidden");
      $("#auth-actions-logged-in").addClass("is-hidden");
      $("#auth-session-status").text(
        `Sign in required for ${expectedRole || "staff"} actions — click Demo ${expectedRole === "courier" ? "Driver" : "Operator"} Sign-In or enter credentials.`
      );
    }
  }

  function syncStorage() {
    try {
      localStorage.setItem("campuseco_packages", JSON.stringify(state.packages));
      localStorage.setItem("campuseco_events", JSON.stringify(state.events));
    } catch (e) {}
  }

  function loadStorage() {
    try {
      const saved = localStorage.getItem("campuseco_packages");
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length) state.packages = parsed;
      }
      const savedEvents = localStorage.getItem("campuseco_events");
      if (savedEvents) {
        const parsedEv = JSON.parse(savedEvents);
        if (Array.isArray(parsedEv) && parsedEv.length) state.events = parsedEv;
      }
    } catch (e) {}
  }

  async function ensureCsrfCookie() {
    if (!window.location.protocol.startsWith("http") || getCookie("campuseco_csrf")) return;
    try {
      await fetch("/api/auth/csrf", { credentials: "same-origin" });
    } catch (e) {}
  }

  // Authoritative HTTP request handler with CSRF double-submit & explicit error separation (4xx vs 5xx/net)
  async function request(url, options = {}) {
    const method = (options.method || "GET").toUpperCase();
    const isWrite = method !== "GET";

    if (window.location.protocol.startsWith("http")) {
      if (isWrite) await ensureCsrfCookie();

      const headers = { "Content-Type": "application/json", ...options.headers };
      if (state.authToken) {
        headers.Authorization = `Bearer ${state.authToken}`;
      }
      const csrf = getCookie("campuseco_csrf");
      if (isWrite && csrf) {
        headers["X-CSRF-Token"] = csrf;
      }

      let response;
      try {
        response = await fetch(url, { ...options, headers, credentials: "same-origin" });
      } catch (netErr) {
        state.serverOnline = false;
        if (isWrite) {
          showSyncError(`Server unreachable during ${method} ${url}. Write was NOT persisted.`);
          throw new Error("Server unreachable — changes could not be saved.");
        }
        setSyncPill("polling", "Offline Fallback");
        loadStorage();
        return { packages: state.packages, vehicles: state.vehicles, events: state.events, offline: true };
      }

      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        if (response.status === 401 && state.authToken) {
          saveAuthSession(null, null);
        }
        const errMsg = payload.error || `Server error (${response.status})`;
        if (response.status >= 500) showSyncError(errMsg);
        throw new Error(errMsg);
      }

      state.serverOnline = true;
      clearSyncError();
      return payload;
    }

    // Standalone file:// preview fallback
    state.serverOnline = false;
    setSyncPill("polling", "Local Preview");
    loadStorage();
    return { packages: state.packages, vehicles: state.vehicles, events: state.events, offline: true };
  }

  function applyStatePayload(data) {
    if (!data || !Array.isArray(data.packages)) return;
    // Ignore stale out-of-order HTTP snapshots when server version is older
    if (typeof data.version === "number" && data.version < state.version) return;
    if (typeof data.version === "number") state.version = data.version;

    state.packages = data.packages;
    if (Array.isArray(data.vehicles) && data.vehicles.length) state.vehicles = data.vehicles;
    if (Array.isArray(data.events) && data.events.length) state.events = data.events;
    if (data.dispatch) {
      state.dispatch = data.dispatch;
      window.dispatchEvent(new CustomEvent("campuseco:dispatch", { detail: data.dispatch }));
    }

    syncStorage();
    renderHub();
    renderCrew();
    renderDispatchAdvisory();
    updateLiveTrackingIfActive();
    renderEcoImpact();
  }

  async function refresh() {
    try {
      const data = await request("/api/state");
      applyStatePayload(data);
      if (state.serverOnline && !state.sseConnected) {
        setSyncPill("polling", "Live HTTP Sync");
      }
    } catch (e) {
      loadStorage();
      renderHub();
      renderCrew();
    }
  }

  function connectSSE() {
    if (!window.EventSource || !window.location.protocol.startsWith("http")) return;
    if (eventSource) {
      try { eventSource.close(); } catch (e) {}
    }

    const es = new EventSource("/api/stream");
    eventSource = es;

    es.addEventListener("state_update", evt => {
      state.sseConnected = true;
      state.serverOnline = true;
      clearSyncError();
      setSyncPill("sse", "Real-Time SSE Synced");
      try {
        applyStatePayload(JSON.parse(evt.data));
      } catch (e) {}
    });

    es.onerror = () => {
      state.sseConnected = false;
      setSyncPill("polling", "Reconnecting…");
      if (es.readyState === EventSource.CLOSED) {
        setTimeout(connectSSE, 3000);
      }
    };
  }

  // Update interactive SVG campus corridor path & EcoCart marker (CSP-clean)
  function updateSvgCorridor(pct, vehicleName) {
    const basePath = document.getElementById("corridor-base-path");
    const progPath = document.getElementById("corridor-progress-path");
    const cartNode = document.getElementById("svg-cart-marker");
    const cartLabel = document.getElementById("svg-cart-label");
    if (!basePath || !progPath || !cartNode) return;

    const totalLen = basePath.getTotalLength();
    const clampedPct = Math.max(8, Math.min(92, Number(pct) || 8));
    const normalized = (clampedPct - 8) / (92 - 8);
    const drawLen = totalLen * normalized;

    progPath.setAttribute("stroke-dasharray", `${drawLen.toFixed(1)} ${totalLen.toFixed(1)}`);
    const pt = basePath.getPointAtLength(drawLen);
    cartNode.setAttribute("transform", `translate(${pt.x.toFixed(1)}, ${pt.y.toFixed(1)})`);
    if (cartLabel && vehicleName) cartLabel.textContent = vehicleName;

    document.querySelectorAll(".corridor-node").forEach(node => {
      const stopPct = Number(node.dataset.stopPct || 0);
      node.classList.toggle("is-passed", clampedPct >= stopPct + 4);
      node.classList.toggle("is-current", Math.abs(clampedPct - stopPct) <= 6);
    });
  }

  async function pollTelemetry() {
    if (!$("#svg-cart-marker").length || !window.location.protocol.startsWith("http") || telemetryInFlight) return;
    telemetryInFlight = true;
    try {
      const t = await request("/api/telemetry");
      if (!t || !t.gps) return;
      const latNum = Number(t.gps.lat);
      const lngNum = Number(t.gps.lng);
      $("#telemetry-lat").text(`${Math.abs(latNum).toFixed(6)}°${latNum >= 0 ? "N" : "S"}`);
      $("#telemetry-lng").text(`${Math.abs(lngNum).toFixed(6)}°${lngNum <= 0 ? "W" : "E"}`);
      if (t.speedMph !== undefined) $("#top-speed").text(Number(t.speedMph).toFixed(1));
      if (t.rangeMiles !== undefined) $("#telemetry-range").text(t.rangeMiles);
      if (t.destination) $("#telemetry-dest").text(t.destination);
      if (t.timestamp) $("#telemetry-updated").text(`Live stream • ${t.timestamp}`);
      updateSvgCorridor(t.progressPct, t.vehicle || "EcoCart 04");
    } catch (e) {
    } finally {
      telemetryInFlight = false;
    }
  }

  function scheduleTelemetrySoon() {
    if (telemetryTimer) clearTimeout(telemetryTimer);
    telemetryTimer = setTimeout(pollTelemetry, 120);
  }

  function safe(area, fn, lockKey = null) {
    if (lockKey && inFlightOps.has(lockKey)) return;
    if (lockKey) inFlightOps.add(lockKey);
    Promise.resolve()
      .then(fn)
      .catch(e => {
        message(area, e.message, true);
        if (/authentication required|sign in|forbidden|requires role/i.test(e.message || "")) {
          const authCard = document.getElementById("staff-auth-card");
          if (authCard) {
            authCard.scrollIntoView({ behavior: "smooth", block: "center" });
            const demoBtn = document.getElementById("btn-demo-signin");
            if (demoBtn) demoBtn.focus({ preventScroll: true });
          }
        }
      })
      .finally(() => {
        if (lockKey) inFlightOps.delete(lockKey);
      });
  }

  function badgeStatus(s) {
    const map = {
      "Received": "badge-received",
      "Loaded": "badge-loaded",
      "En Route": "badge-enroute",
      "Delivered": "badge-delivered"
    };
    return `<span class="badge ${map[s] || "badge-normal"}">${escapeHtml(s)}</span>`;
  }

  function badgePriority(p) {
    return `<span class="badge ${p === "Urgent" ? "badge-urgent" : "badge-normal"}">${escapeHtml(p)}</span>`;
  }

  // ------------------------------------------------------
  // 1. Central Hub View
  // ------------------------------------------------------
  function renderHub() {
    if (!$("#hub-rows").length) return;

    $("#total-packages").text(state.packages.length);
    $("#transit-packages").text(state.packages.filter(p => p.status === "Loaded" || p.status === "En Route").length);
    $("#delivered-packages").text(state.packages.filter(p => p.status === "Delivered").length);
    $("#pending-packages").text(state.packages.filter(p => p.status === "Received").length);

    // Avoid tearing down rows while operator has a status dropdown focused/open
    const activeEl = document.activeElement;
    if (!activeEl || !$(activeEl).closest("#hub-rows").length) {
      const term = ($("#package-search").val() || "").toLowerCase();
      const filtered = state.packages.filter(p =>
        (p.tracking + " " + p.destination + " " + (p.priority || "")).toLowerCase().includes(term)
      );

      if (filtered.length === 0) {
        $("#hub-rows").html('<tr><td colspan="8" class="empty-state">No packages match your search</td></tr>');
      } else {
        $("#hub-rows").html(filtered.map(p => `
          <tr>
            <td><strong>${escapeHtml(p.tracking)}</strong></td>
            <td>
              ${escapeHtml(p.destination)}
              ${p.signedBy ? `<div class="signed-meta">Signed: ${escapeHtml(p.signedBy)}</div>` : ""}
            </td>
            <td>${escapeHtml(p.size || "Medium")}</td>
            <td>${escapeHtml(p.weight || "1.0")} lbs</td>
            <td>${badgePriority(p.priority)}</td>
            <td>${badgeStatus(p.status)}</td>
            <td>
              <select class="status-select" data-tracking="${escapeHtml(p.tracking)}" aria-label="Status for ${escapeHtml(p.tracking)}">
                ${statuses.map(st => `<option ${st === p.status ? "selected" : ""} value="${st}">${st}</option>`).join("")}
              </select>
            </td>
            <td>
              <button type="button" class="btn btn-danger-ghost delete-package" data-tracking="${escapeHtml(p.tracking)}" aria-label="Cancel package ${escapeHtml(p.tracking)}" title="Cancel package">Cancel</button>
            </td>
          </tr>
        `).join(""));
      }
    }

    if ($("#event-list").length) {
      $("#event-list").html(state.events.slice(0, 8).map(e => {
        const timeStr = e.at ? new Date(e.at).toLocaleTimeString() : (e.time || "");
        const trackStr = e.tracking || e.packageId || "Vehicle";
        const detailStr = e.detail || e.text || "";
        const actorStr = e.actor ? ` (${e.actor})` : "";
        return `
          <li>
            <div class="event-dot ${e.kind === "Registration" ? "gold" : e.kind === "Delivery" ? "green" : ""}"></div>
            <div>
              <div><strong>${escapeHtml(trackStr)}</strong>${escapeHtml(actorStr)} — ${escapeHtml(detailStr)}</div>
              <div class="event-time">${escapeHtml(timeStr)}</div>
            </div>
          </li>
        `;
      }).join("") || '<li><div class="event-dot"></div><div>No events yet</div></li>');
    }

    if ($("#sql-zone-rows").length && window.location.protocol.startsWith("http")) {
      request("/api/analytics").then(a => {
        if (!a || !Array.isArray(a.zoneBreakdown)) return;
        if (a.engine) {
          const auditOk = a.auditIntegrity && a.auditIntegrity.valid ? " • LAG() Audit OK" : "";
          $("#sql-engine-badge").text(`${a.engine}${auditOk}`);
        }
        if (a.zoneBreakdown.length) {
          $("#sql-zone-rows").html(a.zoneBreakdown.map(z => `
            <tr>
              <td><strong>${escapeHtml(z.zoneCode)}</strong></td>
              <td>${escapeHtml(z.zoneName)}</td>
              <td>${Number(z.lockerCapacity || 0)}</td>
              <td>${Number(z.totalParcels || 0)}</td>
              <td><span class="badge ${Number(z.activeParcels) > 0 ? "badge-loaded" : "badge-delivered"}">${Number(z.activeParcels || 0)} open</span></td>
              <td>${Number(z.urgentOpen) > 0 ? `<span class="badge badge-urgent">${Number(z.urgentOpen)} urgent</span>` : '<span class="badge badge-normal">0</span>'}</td>
              <td>${Number(z.totalWeightLbs || 0).toFixed(1)} lbs</td>
            </tr>
          `).join(""));
        }
      }).catch(() => {});
    }
  }

  // ------------------------------------------------------
  // 2. Eco-Transit Crew View
  // ------------------------------------------------------
  function renderCrew() {
    const tableBody = $("#route-rows, #driver-route-rows");
    if (!tableBody.length) return;

    const cart = state.vehicles[0] || defaultVehicle;
    const bPct = cart.battery ?? 82;

    $("#battery-display, #driver-battery-display").text(bPct + "%");
    $("#battery-meter")
      .attr("value", bPct)
      .removeClass("warn crit")
      .addClass(bPct < 20 ? "crit" : bPct < 40 ? "warn" : "");
    $("#battery-status-text").text(
      bPct < 20 ? "Low (<20%) — swap at Ellis Hub!" :
      bPct < 40 ? "Moderate — plan recharge soon" :
      `${cart.status || "On Delivery"} • Ready for route`
    );
    $("#assigned-vehicle, #driver-vehicle-name").text(cart.name || "EcoCart 04");

    const urgentOnly = $("#urgent-only-filter").is(":checked");
    let activeList = state.packages.filter(p =>
      p.status !== "Delivered" && (!urgentOnly || p.priority === "Urgent")
    );
    if (state.dispatch && state.dispatch.view === "active") {
      activeList = activeList.slice().sort((a, b) => (a.priority === "Urgent" ? -1 : 1) - (b.priority === "Urgent" ? -1 : 1));
    }

    $("#delivery-count, #driver-deliveries-count").text(state.packages.filter(p => p.status !== "Delivered").length);
    const transitOrDone = state.packages.filter(p => p.status === "En Route" || p.status === "Delivered");
    const co2Lbs = transitOrDone.reduce((sum, p) => sum + (p.status === "Delivered" ? 0.65 : 0.30) + ((Number(p.weight) || 1) * 0.04), 0);
    $("#crew-co2").text(co2Lbs.toFixed(1));

    if (activeList.length === 0) {
      tableBody.html('<tr><td colspan="5" class="empty-state">All matching deliveries completed for today</td></tr>');
    } else {
      tableBody.html(activeList.map(p => `
        <tr>
          <td><strong>${escapeHtml(p.tracking)}</strong></td>
          <td>${escapeHtml(p.destination)}</td>
          <td>${badgePriority(p.priority)}</td>
          <td>${badgeStatus(p.status)}</td>
          <td><button type="button" class="btn btn-ghost btn-sm advance-package" data-tracking="${escapeHtml(p.tracking)}" aria-label="Advance status for ${escapeHtml(p.tracking)}">Advance</button></td>
        </tr>
      `).join(""));
    }
  }

  function renderDispatchAdvisory() {
    if (!$("#driver-dispatch-note").length || !state.dispatch) return;
    $("#driver-dispatch-note").text(state.dispatch.note || "No active hub advisory.");
    $("#driver-dispatch-meta").text(
      state.dispatch.view === "all" ? "ALL DELIVERY ZONES" : "ACTIVE PRIORITY ROUTES"
    );
  }

  // ------------------------------------------------------
  // 3. Package Tracking & Recipient Sign-Off View
  // ------------------------------------------------------
  function showTracking(p) {
    const isNewSelection = state.prefsLoadedFor !== p.tracking;
    state.selectedTracking = p.tracking;
    $("#not-found-banner").hide();
    $("#track-id-display").text(p.tracking);
    $("#track-dest-display").text(p.destination);

    const assigned = p.assignedVehicle || (p.status === "Received" ? "Awaiting Hub Staging" : (state.vehicles[0]?.name || "EcoCart 04"));
    if ($("#track-vehicle-display").length) {
      $("#track-vehicle-display").text(assigned);
    }
    if ($("#step-loaded-cart").length) {
      $("#step-loaded-cart").text(p.assignedVehicle || "EcoCart Fleet");
    }
    if (window.updateTrackingSteps) updateTrackingSteps(p.status);

    $("#signoff-box").removeClass("is-hidden").show();
    if (p.signedBy) {
      $("#signed-banner")
        .html(`Electronically signed by <strong>${escapeHtml(p.signedBy)}</strong> at ${escapeHtml(p.signedAt || "just now")} (Signature Locked)`)
        .removeClass("is-hidden")
        .slideDown(200);
      $("#signoff-form").hide();
    } else {
      $("#signed-banner").hide();
      $("#signoff-form").show();
    }

    // Populate preferences only when switching tracking ID or while form is clean (never overwrite active edits)
    if (isNewSelection || !state.prefsDirty) {
      state.prefsLoadedFor = p.tracking;
      state.prefsDirty = false;
      if ($("#delivery-location").length) {
        if (p.preferredLocation) {
          const opt = $("#delivery-location option").filter((_, o) => $(o).text().trim() === p.preferredLocation);
          $("#delivery-location").val(opt.length ? opt.val() : "");
        } else {
          $("#delivery-location").val("");
        }
      }
      if ($("#recipient-email").length) {
        $("#recipient-email").val(p.recipientEmail || "");
      }
      if ($('input[name="handoff-mode"]').length) {
        const targetMode = p.handoffMode || "Contactless Smart Locker";
        $('input[name="handoff-mode"]').prop("checked", false)
          .filter((_, el) => $(el).val() === targetMode)
          .prop("checked", true);
      }
    }
  }

  function updateLiveTrackingIfActive() {
    if (!state.selectedTracking || !$("#track-id-display").length) return;
    const p = state.packages.find(x => x.tracking.toUpperCase() === state.selectedTracking.toUpperCase());
    if (p) {
      showTracking(p);
    } else {
      $("#signed-banner").hide();
      $("#signoff-form").hide();
      if (window.updateTrackingSteps) updateTrackingSteps("");
      $("#track-status-display").text("Cancelled / Removed");
      $("#not-found-banner")
        .text(`Package "${state.selectedTracking}" was removed or cancelled at the Central Hub.`)
        .slideDown(200);
    }
  }

  function renderEcoImpact() {
    if (!$("#eco-deliveries").length) return;
    const completed = state.packages.filter(p => p.status === "Delivered");
    const activeTransit = state.packages.filter(p => p.status === "En Route" || p.status === "Loaded");
    const co2 = completed.reduce((s, p) => s + 0.65 + (Number(p.weight) || 1) * 0.04, 0) + activeTransit.length * 0.25;
    const miles = completed.length * 0.8 + activeTransit.length * 0.35;
    $("#eco-deliveries").text(completed.length);
    $("#eco-co2").text(co2.toFixed(1));
    $("#eco-miles").text(miles.toFixed(1));
  }

  function generateUniqueTracking() {
    return "PKG-" + Math.floor(100000 + Math.random() * 900000);
  }

  // ------------------------------------------------------
  // Event Listeners (DOM Ready)
  // ------------------------------------------------------
  function init() {
    loadAuthSession();
    renderAuthUI();
    ensureCsrfCookie();

    if (state.authToken && window.location.protocol.startsWith("http")) {
      request("/api/auth/me").then(r => {
        if (r && r.user) saveAuthSession(state.authToken, r.user);
      }).catch(() => saveAuthSession(null, null));
    }

    refresh().then(pollTelemetry);
    connectSSE();

    window.addEventListener("pagehide", () => {
      if (eventSource) {
        try { eventSource.close(); } catch (e) {}
      }
    });

    // Staff Authentication & Demo Sign-In (zero embedded HTML passwords)
    $("#staff-login-form").on("submit", e => {
      e.preventDefault();
      const area = $("#hub-rows").length ? "hub" : "crew";
      safe(area, async () => {
        const username = $("#login-username").val().trim();
        const password = $("#login-password").val();
        const res = await request("/api/auth/login", json("POST", { username, password }));
        if (res && res.token) {
          saveAuthSession(res.token, res.user);
          $("#staff-login-form")[0].reset();
          message(area, `Signed in as ${res.user.username} (${res.user.role})`);
        }
      }, "auth-login");
    });

    $("#btn-demo-signin").on("click", function () {
      const portal = $(this).data("demo-portal") || "operator";
      const area = $("#hub-rows").length ? "hub" : "crew";
      safe(area, async () => {
        const res = await request("/api/auth/demo-login", json("POST", { portal }));
        if (res && res.token) {
          saveAuthSession(res.token, res.user);
          message(area, `Signed in as ${res.user.username} (${res.user.role})`);
        }
      }, "auth-demo");
    });

    $("#btn-staff-logout").on("click", () => {
      const area = $("#hub-rows").length ? "hub" : "crew";
      safe(area, async () => {
        await request("/api/auth/logout", json("POST", {})).catch(() => {});
        saveAuthSession(null, null);
        message(area, "Signed out and session token revoked");
      }, "auth-logout");
    });

    // Blob-based Authenticated CSV Manifest Download (zero URL query token leak)
    $("#btn-export-csv").on("click", () => {
      safe("hub", async () => {
        if (!state.authUser && !state.authToken) {
          throw new Error("Please sign in as Hub Operator before exporting manifest CSV");
        }
        const headers = {};
        if (state.authToken) headers.Authorization = `Bearer ${state.authToken}`;
        const res = await fetch("/api/packages/export.csv", {
          credentials: "same-origin",
          headers
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(err.error || `Export failed (${res.status})`);
        }
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = "campuseco-manifest.csv";
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        message("hub", "Downloaded campuseco-manifest.csv");
      }, "export-csv");
    });

    // Central Hub: Auto ID
    $("#btn-gen-id").on("click", () => {
      let uniqueId = generateUniqueTracking();
      while (state.packages.some(p => p.tracking === uniqueId)) {
        uniqueId = generateUniqueTracking();
      }
      $("#new-tracking").val(uniqueId);
      if (window.showToast) showToast(`Generated unique ID: ${uniqueId}`, "success");
    });

    // Central Hub: Register Form Submit
    $("#register-form").on("submit", e => {
      e.preventDefault();
      safe("hub", async () => {
        const tracking = $("#new-tracking").val().trim().toUpperCase();
        const destination = $("#new-destination").val().trim();
        const size = $("#new-size").val() || "Medium";
        const weight = Number($("#new-weight").val()) || 1.0;
        const priority = $('input[name="priority"]:checked').val() || "Normal";

        const newPkg = new Package(tracking, destination, size, weight, priority, "Received");
        const res = await request("/api/packages", json("POST", newPkg));
        if (res && res.offline) {
          if (state.packages.some(p => p.tracking.toUpperCase() === tracking)) {
            throw new Error(`Tracking number "${tracking}" already exists`);
          }
          state.packages.unshift(newPkg);
          syncStorage();
          renderHub();
        } else {
          await refresh();
        }

        $("#register-form")[0].reset();
        message("hub", `Registered ${newPkg.tracking} successfully`);
      }, "register-pkg");
    });

    $("#package-search").on("input keyup", renderHub);

    $("#hub-rows").on("change", ".status-select", function () {
      const tracking = this.dataset.tracking;
      const status = this.value;
      safe("hub", async () => {
        try {
          const res = await request("/api/packages", json("PUT", { tracking, status }));
          if (res && res.offline) {
            const item = state.packages.find(p => p.tracking === tracking);
            if (item) item.status = status;
            syncStorage();
            renderHub();
          } else {
            await refresh();
          }
          message("hub", `${tracking} updated to ${status}`);
        } catch (err) {
          renderHub(); // Revert dropdown back to persisted server status
          throw err;
        }
      }, `status-${tracking}`);
    });

    $("#hub-rows").on("click", ".delete-package", function () {
      const tracking = this.dataset.tracking;
      safe("hub", async () => {
        const res = await request(`/api/packages?tracking=${encodeURIComponent(tracking)}`, { method: "DELETE" });
        if (res && res.offline) {
          state.packages = state.packages.filter(p => p.tracking !== tracking);
          syncStorage();
          renderHub();
        } else {
          await refresh();
        }
        message("hub", `Removed package ${tracking}`);
      }, `delete-${tracking}`);
    });

    // Eco-Transit: Route Options slide-out & Governor toggle
    $("#toggle-route-options").on("click", function () {
      const panel = $("#route-options-panel");
      const expanded = $(this).attr("aria-expanded") === "true";
      $(this).attr("aria-expanded", String(!expanded));
      panel.stop(true, true).slideToggle(250);
    });
    $("#urgent-only-filter").on("change", renderCrew);
    $("#governor-check").on("change", function () {
      const active = $(this).is(":checked");
      $("#speed-sub").text(active ? "mph — walkway governed (12 mph max)" : "Governor override notice active");
      if (window.showToast) showToast(active ? "12 mph pedestrian speed governor enabled" : "Speed governor warning toggled", active ? "success" : "warning");
    });

    // Interactive SVG Corridor Stop Nodes
    $(".corridor-node").on("click keydown", function (e) {
      if (e.type === "keydown" && e.key !== "Enter" && e.key !== " ") return;
      if (e.type === "keydown") e.preventDefault();
      const name = this.dataset.stopName || "";
      const code = this.dataset.stopCode || "";
      const coords = this.dataset.stopCoords || "";
      const count = state.packages.filter(p => p.status !== "Delivered" && p.destination.toLowerCase().includes(name.split(" ")[0].toLowerCase())).length;
      $("#inspector-stop-title").html(`<strong>${escapeHtml(name)}</strong> (${escapeHtml(code)})`);
      $("#inspector-stop-coords").text(`${coords} • ${count} active parcel(s) queued here`);
    });

    // Eco-Transit: Claim Next Delivery
    $("#claim-delivery, #claim-delivery-btn").on("click", () => {
      safe("crew", async () => {
        const nextPkg = state.packages.find(p => p.status === "Received");
        if (!nextPkg) {
          throw new Error("No pending 'Received' packages available to claim");
        }
        const res = await request("/api/packages", json("PUT", { tracking: nextPkg.tracking, status: "Loaded" }));
        if (res && res.offline) {
          nextPkg.status = "Loaded";
          syncStorage();
          renderCrew();
        } else {
          await refresh();
          scheduleTelemetrySoon();
        }
        message("crew", `Claimed ${nextPkg.tracking} into EcoCart`);
      }, "claim-delivery");
    });

    // Eco-Transit: Advance Single Package
    $(document).on("click", ".advance-package", function () {
      const id = this.dataset.tracking;
      safe("crew", async () => {
        const p = state.packages.find(x => x.tracking === id);
        if (!p) return;
        const idx = statuses.indexOf(p.status);
        if (idx < 0 || idx + 1 >= statuses.length) return;
        const nextStatus = statuses[idx + 1];
        const res = await request("/api/packages", json("PUT", { tracking: p.tracking, status: nextStatus }));
        if (res && res.offline) {
          p.status = nextStatus;
          syncStorage();
          renderCrew();
        } else {
          await refresh();
          scheduleTelemetrySoon();
        }
        message("crew", `${id} is now ${nextStatus}`);
      }, `advance-${id}`);
    });

    // Eco-Transit: Vehicle Battery Report
    $("#battery-form").on("submit", e => {
      e.preventDefault();
      safe("crew", async () => {
        const batteryVal = Number($("#battery").val());
        const statusVal = $("#vehicle-status").val();
        const cartSelect = $("#vehicle").val();
        const cartName = cartSelect === "cart07" ? "EcoCart 07" : cartSelect === "cart11" ? "EcoCart 11" : "EcoCart 04";

        const res = await request("/api/vehicles", json("PUT", {
          cart_code: cartSelect || "cart04",
          name: cartName,
          battery: batteryVal,
          status: statusVal
        }));

        if (res && res.offline) {
          const cart = state.vehicles.find(v => v.id === cartSelect) || state.vehicles[0] || defaultVehicle;
          cart.battery = batteryVal;
          cart.status = statusVal;
          cart.name = cartName;
          renderCrew();
        } else {
          await refresh();
          scheduleTelemetrySoon();
        }
        message("crew", `Battery report saved: ${cartName} at ${batteryVal}%`);
      }, "battery-report");
    });

    // Recipient: Package Lookup & Quick-Try Pills
    $(".quick-track-btn").on("click", function () {
      const id = $(this).data("track");
      $("#tracking-number").val(id);
      $("#tracking-form").trigger("submit");
    });

    $("#tracking-form").on("submit", e => {
      e.preventDefault();
      safe("recipient", async () => {
        const id = $("#tracking-number").val().trim().toUpperCase();
        await refresh();
        const p = state.packages.find(x => x.tracking.toUpperCase() === id);
        if (!p) {
          state.selectedTracking = null;
          state.prefsLoadedFor = null;
          state.prefsDirty = false;
          $("#signed-banner").hide();
          $("#signoff-form").hide();
          $("#signoff-box").addClass("is-hidden");
          $("#track-id-display").text(id || "—");
          $("#track-dest-display").text("Not Found");
          $("#track-vehicle-display").text("—");
          if (window.updateTrackingSteps) updateTrackingSteps("");
          $("#track-status-display").text("Not Found");
          $("#not-found-banner")
            .text(`Tracking number "${id}" was not found. Please check the barcode and try again.`)
            .slideDown(200);
          throw new Error(`Tracking number "${id}" not found`);
        }
        state.prefsDirty = false;
        showTracking(p);
        message("recipient", `Loaded live status for ${p.tracking}`);
      }, "track-lookup");
    });

    // Recipient: Electronic Delivery Sign-Off
    $("#signoff-form").on("submit", e => {
      e.preventDefault();
      safe("recipient", async () => {
        if (!state.selectedTracking) {
          throw new Error("Look up a valid tracking number before signing.");
        }
        const sigName = $("#signature-name").val().trim();
        if (!sigName) throw new Error("Please enter your full name to sign");
        const targetId = state.selectedTracking;
        const signedAt = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

        const res = await request("/api/packages", json("PUT", {
          tracking: targetId,
          status: "Delivered",
          signedBy: sigName,
          signedAt
        }));

        if (res && res.offline) {
          const p = state.packages.find(x => x.tracking === targetId);
          if (p) {
            p.status = "Delivered";
            p.signedBy = sigName;
            p.signedAt = signedAt;
            syncStorage();
            showTracking(p);
          }
        } else {
          await refresh();
        }

        $("#signoff-form")[0].reset();
        message("recipient", `Delivery electronically signed by ${sigName}`);
      }, "signoff");
    });

    // Recipient: Delivery Preferences with dirty-edit protection
    $("#preferences-form").on("input change", () => {
      state.prefsDirty = true;
    });

    $("#preferences-form").on("submit", e => {
      e.preventDefault();
      safe("recipient", async () => {
        if (!state.selectedTracking) {
          throw new Error("Look up a valid tracking number before saving preferences.");
        }
        const loc = $("#delivery-location option:selected").text().trim();
        const email = $("#recipient-email").val().trim();
        const handoffMode = $('input[name="handoff-mode"]:checked').val() || "Contactless Smart Locker";
        const targetId = state.selectedTracking;

        await request("/api/packages", json("PUT", {
          tracking: targetId,
          preferredLocation: loc,
          handoffMode,
          recipientEmail: email
        }));

        state.prefsDirty = false;
        await refresh();
        $("#pref-message")
          .removeClass("error is-hidden")
          .text(`Saved for ${targetId}: ${handoffMode} at ${loc} (${email})`)
          .slideDown(200);
        message("recipient", `Preferences saved: ${handoffMode} at ${loc}`);
      }, "save-prefs");
    });

    setInterval(() => {
      if (!state.sseConnected) refresh();
    }, 5000);
    setInterval(pollTelemetry, 3000);
  }

  if ($) {
    $(init);
  }

  const api = { state, refresh, request, renderHub, renderCrew, showTracking };
  window.CampusEco = api;
  return api;
})();
