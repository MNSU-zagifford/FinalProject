// ========================================================
// CIS 483: Web Applications & User Interface Design
// Project: MNSU CampusEco - Smart Logistics System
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
  this.battery = Number(battery) || 100;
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
    packages: defaultPackages,
    vehicles: [defaultVehicle],
    courier: activeCourier,
    events: [
      { at: new Date().toISOString(), kind: "Status", tracking: "PKG10234", detail: "Loaded onto EcoCart 04" },
      { at: new Date().toISOString(), kind: "Registration", tracking: "PKG12345", detail: "Checked in at Central Hub" }
    ],
    selectedTracking: "PKG10234",
    serverOnline: false,
    sseConnected: false,
    authToken: null,
    authUser: null
  };

  // Escape HTML characters to prevent XSS
  const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[c]));

  function setSyncPill(mode, text) {
    const pill = $("#sync-status-pill");
    if (!pill.length) return;
    pill.removeClass("polling error").addClass(mode === "sse" ? "" : mode).text(text);
  }

  function showSyncError(errMsg) {
    const banner = $("#sync-alert");
    if (banner.length) {
      banner.text(`⚠️ Server Sync Notice: ${errMsg}`).stop(true, true).slideDown(150);
    }
    setSyncPill("error", "🔴 Sync Issue");
  }

  function clearSyncError() {
    const banner = $("#sync-alert");
    if (banner.length && banner.is(":visible")) banner.slideUp(150);
  }

  // Animated jQuery status notifications & floating toasts
  const message = (area, text, error = false) => {
    const el = $("#" + area + "-message");
    if (el.length) {
      el.stop(true, true).hide().text(text).toggleClass("error", error).slideDown(200);
      setTimeout(() => el.fadeOut(500), 4000);
    }
    if (window.showToast) showToast(text, error ? "error" : "success");
  };

  const json = (method, body) => ({ method, body: JSON.stringify(body) });

  function saveAuthSession(token, user) {
    state.authToken = token || null;
    state.authUser = user || null;
    try {
      if (token && user) {
        sessionStorage.setItem("campuseco_token", token);
        sessionStorage.setItem("campuseco_user", JSON.stringify(user));
      } else {
        sessionStorage.removeItem("campuseco_token");
        sessionStorage.removeItem("campuseco_user");
      }
    } catch (e) {}
    renderAuthUI();
  }

  function loadAuthSession() {
    try {
      const token = sessionStorage.getItem("campuseco_token");
      const rawUser = sessionStorage.getItem("campuseco_user");
      if (token && rawUser) {
        state.authToken = token;
        state.authUser = JSON.parse(rawUser);
      }
    } catch (e) {}
  }

  function renderAuthUI() {
    if (!$("#staff-auth-card").length) return;
    const expectedRole = $("#staff-auth-card").data("portal-role");
    if (state.authUser && state.authToken) {
      const roleMatch = !expectedRole || state.authUser.role === expectedRole || state.authUser.role === "operator";
      $("#auth-actions-logged-in").css("display", "flex");
      $("#auth-user-badge").text(`${state.authUser.username} • ${state.authUser.role.toUpperCase()}`);
      if (roleMatch) {
        $("#staff-login-form").hide();
        $("#auth-session-status").text(
          `Authenticated session active (${state.authUser.email}). Write operations authorized.`
        );
      } else {
        $("#staff-login-form").show();
        $("#auth-session-status").text(
          `Signed in as ${state.authUser.role}; please switch to an authorized ${expectedRole} account below.`
        );
      }
    } else {
      $("#staff-login-form").show();
      $("#auth-actions-logged-in").hide();
      $("#auth-session-status").text(
        `Sign in required for ${expectedRole || "staff"} actions (uses scrypt + signed Bearer token).`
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

  // Authoritative HTTP request handler with explicit write-error propagation
  async function request(url, options = {}) {
    const method = (options.method || "GET").toUpperCase();
    const isWrite = method !== "GET";

    if (window.location.protocol.startsWith("http")) {
      const headers = { "Content-Type": "application/json", ...options.headers };
      if (state.authToken) {
        headers.Authorization = `Bearer ${state.authToken}`;
      }

      let response;
      try {
        response = await fetch(url, { ...options, headers });
      } catch (netErr) {
        state.serverOnline = false;
        if (isWrite) {
          showSyncError(`Server unreachable during ${method} ${url}. Write was NOT persisted.`);
          throw new Error("Server unreachable — changes could not be saved.");
        }
        setSyncPill("polling", "🟡 Offline Fallback");
        loadStorage();
        return { packages: state.packages, vehicles: state.vehicles, events: state.events, offline: true };
      }

      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        if (response.status === 401 && state.authToken) {
          saveAuthSession(null, null);
        }
        const errMsg = payload.error || `Server error (${response.status})`;
        if (isWrite) showSyncError(errMsg);
        throw new Error(errMsg);
      }

      state.serverOnline = true;
      clearSyncError();
      return payload;
    }

    // Standalone file:// preview fallback
    state.serverOnline = false;
    setSyncPill("polling", "🟡 Local Preview");
    loadStorage();
    return { packages: state.packages, vehicles: state.vehicles, events: state.events, offline: true };
  }

  function applyStatePayload(data) {
    if (!data || !Array.isArray(data.packages)) return;
    state.packages = data.packages;
    if (Array.isArray(data.vehicles) && data.vehicles.length) state.vehicles = data.vehicles;
    if (Array.isArray(data.events) && data.events.length) state.events = data.events;
    if (data.dispatch) state.dispatch = data.dispatch;
    syncStorage();
    renderHub();
    renderCrew();
    renderDispatchAdvisory();
    updateLiveTrackingIfActive();
    renderEcoImpact();
    pollTelemetry();
  }

  async function refresh() {
    try {
      const data = await request("/api/state");
      applyStatePayload(data);
      if (state.serverOnline && !state.sseConnected) {
        setSyncPill("polling", "🟢 Live HTTP Sync");
      }
    } catch (e) {
      loadStorage();
      renderHub();
      renderCrew();
    }
  }

  // Real-time Server-Sent Events (SSE) subscription for instant cross-tab updates
  function connectSSE() {
    if (!window.EventSource || !window.location.protocol.startsWith("http")) return;
    try {
      const es = new EventSource("/api/stream");
      es.addEventListener("state_update", evt => {
        state.sseConnected = true;
        state.serverOnline = true;
        clearSyncError();
        setSyncPill("sse", "🟢 Real-Time SSE Synced");
        try {
          applyStatePayload(JSON.parse(evt.data));
        } catch (e) {}
      });
      es.onerror = () => {
        state.sseConnected = false;
        setSyncPill("polling", "🟡 Reconnecting…");
      };
    } catch (e) {}
  }

  // Poll /api/telemetry on Eco-Transit Driver Portal & animate jQuery marker
  async function pollTelemetry() {
    if (!$("#cart-marker").length || !window.location.protocol.startsWith("http")) return;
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
      if (t.vehicle) $("#cart-marker").text(`🛺 ${t.vehicle}`);

      const pct = Math.max(6, Math.min(94, Number(t.progressPct) || 30));
      $("#cart-marker").stop(true).animate({ left: pct + "%" }, 650);
    } catch (e) {}
  }

  function safe(area, fn) {
    Promise.resolve().then(fn).catch(e => {
      message(area, e.message, true);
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
            ${p.signedBy ? `<div style="font-size:0.74rem;color:#15803d;font-weight:600;">✍️ Signed: ${escapeHtml(p.signedBy)}</div>` : ""}
          </td>
          <td>${escapeHtml(p.size || "Medium")}</td>
          <td>${escapeHtml(p.weight || "1.0")} lbs</td>
          <td>${badgePriority(p.priority)}</td>
          <td>${badgeStatus(p.status)}</td>
          <td>
            <select class="status-select" data-tracking="${escapeHtml(p.tracking)}">
              ${statuses.map(st => `<option ${st === p.status ? "selected" : ""} value="${st}">${st}</option>`).join("")}
            </select>
          </td>
          <td>
            <button type="button" class="btn btn-danger-ghost delete-package" data-tracking="${escapeHtml(p.tracking)}" title="Cancel package">🗑️</button>
          </td>
        </tr>
      `).join(""));
    }

    if ($("#event-list").length) {
      const icons = { Status: "🔄", Registration: "📥", Delivery: "✅" };
      $("#event-list").html(state.events.slice(0, 8).map(e => {
        const timeStr = e.at ? new Date(e.at).toLocaleTimeString() : (e.time || "");
        const trackStr = e.tracking || e.packageId || "Vehicle";
        const detailStr = e.detail || e.text || "";
        return `
          <li>
            <div class="event-dot ${e.kind === "Registration" ? "gold" : e.kind === "Delivery" ? "green" : ""}"></div>
            <div>
              <div>${icons[e.kind] || "📡"} <strong>${escapeHtml(trackStr)}</strong> — ${escapeHtml(detailStr)}</div>
              <div class="event-time">${escapeHtml(timeStr)}</div>
            </div>
          </li>
        `;
      }).join("") || '<li><div class="event-dot"></div><div>No events yet</div></li>');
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
    $("#battery-bar")
      .css("width", bPct + "%")
      .removeClass("warn crit")
      .addClass(bPct < 20 ? "crit" : bPct < 40 ? "warn" : "");
    $("#battery-status-text").text(
      bPct < 20 ? "⚠️ Low (<20%) — swap at Ellis Hub!" :
      bPct < 40 ? "Moderate — plan recharge soon" :
      `${cart.status || "On Delivery"} • Ready for route`
    );
    $("#assigned-vehicle, #driver-vehicle-name").text(cart.name || "EcoCart 04");

    const urgentOnly = $("#urgent-only-filter").is(":checked");
    const activeList = state.packages.filter(p =>
      p.status !== "Delivered" && (!urgentOnly || p.priority === "Urgent")
    );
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
          <td><button class="btn btn-ghost btn-sm advance-package" data-tracking="${escapeHtml(p.tracking)}">▶ Advance</button></td>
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

    if (p.signedBy) {
      $("#signed-banner")
        .html(`✅ Electronically signed by <strong>${escapeHtml(p.signedBy)}</strong> at ${escapeHtml(p.signedAt || "just now")} (Signature Locked)`)
        .slideDown(200);
      $("#signoff-form").hide();
    } else {
      $("#signed-banner").hide();
      $("#signoff-form").show();
    }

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

  function updateLiveTrackingIfActive() {
    if (state.selectedTracking && $("#track-id-display").length) {
      const p = state.packages.find(x => x.tracking.toUpperCase() === state.selectedTracking.toUpperCase());
      if (p) {
        showTracking(p);
      } else {
        $("#signed-banner").hide();
        $("#signoff-form").hide();
        $("#track-status-display").text("Cancelled / Removed");
        if (window.updateTrackingSteps) updateTrackingSteps("");
        $("#not-found-banner")
          .text(`⚠️ Package "${state.selectedTracking}" was removed or cancelled at the Central Hub.`)
          .slideDown(200);
      }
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
    if (state.authToken && window.location.protocol.startsWith("http")) {
      request("/api/auth/me").then(r => {
        if (r && r.user) saveAuthSession(state.authToken, r.user);
      }).catch(() => saveAuthSession(null, null));
    }

    refresh();
    connectSSE();
    pollTelemetry();

    // Staff Authentication Form & Demo Quick Sign-In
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
      });
    });

    $("#btn-demo-signin").on("click", function () {
      const user = $(this).data("demo-user");
      const pass = $(this).data("demo-pass");
      $("#login-username").val(user);
      $("#login-password").val(pass);
      $("#staff-login-form").trigger("submit");
    });

    $("#btn-staff-logout").on("click", () => {
      const area = $("#hub-rows").length ? "hub" : "crew";
      saveAuthSession(null, null);
      message(area, "Signed out of staff session");
    });

    // Export CSV Manifest (Central Hub)
    $("#btn-export-csv").on("click", () => {
      if (!state.authToken) {
        message("hub", "Please sign in as Hub Operator before exporting manifest CSV", true);
        return;
      }
      window.location.href = `/api/packages/export.csv?token=${encodeURIComponent(state.authToken)}`;
    });

    // 0. Central Hub: Auto-Generate Unique ID Button
    $("#btn-gen-id").on("click", () => {
      let uniqueId = generateUniqueTracking();
      while (state.packages.some(p => p.tracking === uniqueId)) {
        uniqueId = generateUniqueTracking();
      }
      $("#new-tracking").val(uniqueId);
      if (window.showToast) showToast(`Generated unique ID: ${uniqueId}`, "success");
    });

    // 1. Central Hub: Register Form Submit
    $("#register-form").on("submit", e => {
      e.preventDefault();
      safe("hub", async () => {
        const tracking = $("#new-tracking").val().trim().toUpperCase();
        const destination = $("#new-destination").val().trim();
        const size = $("#new-size").val() || "Medium";
        const weight = Number($("#new-weight").val()) || 1.0;
        const priority = $('input[name="priority"]:checked').val() || $("#new-priority").val() || "Normal";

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
      });
    });

    // 2. Central Hub: Live Keystroke Search Filter
    $("#package-search").on("input keyup", renderHub);

    // 3a. Central Hub: Dropdown Status Change
    $("#hub-rows").on("change", ".status-select", function () {
      const tracking = this.dataset.tracking;
      const status = this.value;
      safe("hub", async () => {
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
      });
    });

    // 3b. Central Hub: Cancel / Delete Package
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
      });
    });

    // 4a. Eco-Transit: jQuery Slide-Out Route Options Panel & Governor Check
    $("#toggle-route-options").on("click", () => {
      $("#route-options-panel").stop(true, true).slideToggle(250);
    });
    $("#urgent-only-filter").on("change", renderCrew);
    $("#governor-check").on("change", function () {
      const active = $(this).is(":checked");
      $("#speed-sub").text(active ? "mph — walkway governed (12 mph max)" : "⚠️ Governor override alert — walkway limit active");
      if (window.showToast) showToast(active ? "12 mph pedestrian speed governor enabled" : "Speed governor warning toggled", active ? "success" : "warning");
    });

    // 4b. Eco-Transit: Claim Next Delivery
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
        }
        message("crew", `Claimed ${nextPkg.tracking} into EcoCart`);
      });
    });

    // 5. Eco-Transit: Advance Single Package to Next Step
    $(document).on("click", ".advance-package", function () {
      const id = this.dataset.tracking;
      safe("crew", async () => {
        const p = state.packages.find(x => x.tracking === id);
        if (!p) return;
        const nextIndex = statuses.indexOf(p.status) + 1;
        if (nextIndex < statuses.length) {
          const nextStatus = statuses[nextIndex];
          const res = await request("/api/packages", json("PUT", { tracking: p.tracking, status: nextStatus }));
          if (res && res.offline) {
            p.status = nextStatus;
            syncStorage();
            renderCrew();
          } else {
            await refresh();
          }
          message("crew", `${id} is now ${nextStatus}`);
        }
      });
    });

    // 6. Eco-Transit: Persistent Vehicle Battery Report Form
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
          const cart = state.vehicles[0] || defaultVehicle;
          cart.battery = batteryVal;
          cart.status = statusVal;
          cart.name = cartName;
          renderCrew();
        } else {
          await refresh();
        }
        message("crew", `Battery report persisted: ${cartName} at ${batteryVal}%`);
      });
    });

    // 7. Recipient: Track Package Lookup & Quick-Try Pills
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
          $("#not-found-banner")
            .text(`❌ Tracking number "${id}" was not found. Please check the barcode and try again.`)
            .slideDown(200);
          throw new Error(`Tracking number "${id}" not found`);
        }
        showTracking(p);
        message("recipient", `Loaded live status for ${p.tracking}`);
      });
    });

    // 8. Recipient: Electronic Delivery Sign-Off
    $("#signoff-form").on("submit", e => {
      e.preventDefault();
      safe("recipient", async () => {
        const sigName = $("#signature-name").val().trim();
        if (!sigName) throw new Error("Please enter your full name to sign");
        const targetId = state.selectedTracking || $("#track-id-display").text().trim();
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
      });
    });

    // 9. Recipient: Delivery Preferences (Surfaces failed writes!)
    $("#preferences-form").on("submit", e => {
      e.preventDefault();
      safe("recipient", async () => {
        const loc = $("#delivery-location option:selected").text().trim();
        const email = $("#recipient-email").val().trim();
        const handoffMode = $('input[name="handoff-mode"]:checked').val() || "Contactless Smart Locker";
        const targetId = state.selectedTracking || $("#track-id-display").text().trim();

        await request("/api/packages", json("PUT", {
          tracking: targetId,
          preferredLocation: loc,
          handoffMode,
          recipientEmail: email
        }));

        await refresh();
        $("#pref-message")
          .removeClass("error")
          .text(`Saved for ${targetId}: ${handoffMode} at ${loc} (${email})`)
          .slideDown(200);
        message("recipient", `Preferences saved: ${handoffMode} at ${loc}`);
      });
    });

    // Backup polling fallback + periodic telemetry stream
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
