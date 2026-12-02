// ========================================================
// CIS 483 / CIS 583 - MNSU CampusEco Shared UI Helpers (CSP-Clean)
// Live clock, XSS-safe toast alerts & ARIA-aware tracking stepper
// ========================================================

(function () {
  function updateClock() {
    var el = document.getElementById("live-clock");
    if (el) el.textContent = new Date().toLocaleTimeString();
  }
  setInterval(updateClock, 1000);
  updateClock();

  window.showToast = function (msg, type) {
    var kind = type || "success";
    var container = document.getElementById("toast-container");
    if (!container) return;
    var prefix = kind === "success" ? "OK: " : kind === "error" ? "Error: " : "Alert: ";
    var toast = document.createElement("div");
    toast.className = "toast " + kind;
    toast.textContent = prefix + String(msg || "");
    container.appendChild(toast);
    setTimeout(function () {
      toast.remove();
    }, 3500);
  };

  window.updateTrackingSteps = function (status) {
    var steps = ["Received", "Loaded", "En Route", "Delivered"];
    var ids = ["step-received", "step-loaded", "step-enroute", "step-delivered"];
    var idx = steps.indexOf(status);

    ids.forEach(function (id, i) {
      var el = document.getElementById(id);
      if (!el) return;
      el.classList.remove("done", "active");
      el.removeAttribute("aria-current");
      if (idx >= 0 && i < idx) {
        el.classList.add("done");
      } else if (idx >= 0 && i === idx) {
        el.classList.add("active");
        el.setAttribute("aria-current", "step");
      }
    });

    var statusEl = document.getElementById("track-status-display");
    if (statusEl && status) {
      statusEl.textContent = status;
    }
  };
})();
