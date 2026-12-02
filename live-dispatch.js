// ========================================================
// CIS 483 / CIS 583 - MNSU CampusEco
// Phase 3: Task 3.3 - AngularJS Two-Way Data Binding & Live Fleet Broadcast
// Authors: Pratik Niroula, Zachary Gifford, Yeabsra Tetemke, Kirubel Dula
// ========================================================

angular.module("campusEcoLive", [])
  .controller("LiveController", ["$scope", function ($scope) {
    $scope.note = "EcoCart 04 en route to Centennial Student Union with priority packages.";
    $scope.view = "active";
    $scope.maxChars = 120;
    $scope.publishStatus = "";

    $scope.presets = [
      "EcoCart 04 arriving at Centennial Student Union (Suite 173).",
      "Julia Sears & Preska Hall deliveries completed.",
      "Advisory: Electric carts operating on primary pedestrian corridors.",
      "Afternoon priority packages staged at Ellis Avenue Logistics Hub."
    ];

    function syncFromServerDispatch(d) {
      if (!d) return;
      $scope.$applyAsync(function () {
        if (typeof d.note === "string") $scope.note = d.note;
        if (d.view === "all" || d.view === "active") $scope.view = d.view;
      });
    }

    if (window.location.protocol.startsWith("http")) {
      fetch("/api/dispatch", { credentials: "same-origin" })
        .then(r => (r.ok ? r.json() : null))
        .then(data => {
          if (data && data.dispatch) syncFromServerDispatch(data.dispatch);
        })
        .catch(() => {});
    }

    window.addEventListener("campuseco:dispatch", function (evt) {
      syncFromServerDispatch(evt.detail);
    });

    $scope.applyPreset = function (text) {
      $scope.note = text;
    };

    $scope.charsLeft = function () {
      return $scope.maxChars - ($scope.note ? $scope.note.length : 0);
    };

    $scope.clearNote = function () {
      $scope.note = "";
    };

    $scope.publishDispatch = async function () {
      if (!window.CampusEco) return;
      if (!window.location.protocol.startsWith("http")) {
        $scope.$applyAsync(function () {
          $scope.publishStatus = "Offline preview mode: start node server.js to broadcast live.";
        });
        return;
      }
      try {
        await window.CampusEco.request("/api/dispatch", {
          method: "POST",
          body: JSON.stringify({ note: $scope.note, view: $scope.view })
        });
        await window.CampusEco.refresh();
        $scope.$applyAsync(function () {
          $scope.publishStatus = "Broadcast sent live to Eco-Transit Crew at " + new Date().toLocaleTimeString();
        });
        if (window.showToast) window.showToast("Dispatch broadcast pushed live to drivers", "success");
      } catch (err) {
        $scope.$applyAsync(function () {
          $scope.publishStatus = "Error: " + err.message;
        });
        if (window.showToast) window.showToast(err.message, "error");
      }
    };
  }]);
