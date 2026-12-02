// ========================================================
// CIS 483 - MNSU CampusEco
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

    // Hydrate saved dispatch note & filter from backend on load
    if (window.location.protocol.startsWith("http")) {
      fetch("/api/dispatch")
        .then(r => (r.ok ? r.json() : null))
        .then(data => {
          if (data && data.dispatch) {
            $scope.$applyAsync(function () {
              $scope.note = data.dispatch.note || $scope.note;
              $scope.view = data.dispatch.view || $scope.view;
            });
          }
        })
        .catch(() => {});
    }

    $scope.applyPreset = function (text) {
      $scope.note = text;
    };

    $scope.charsLeft = function () {
      return $scope.maxChars - ($scope.note ? $scope.note.length : 0);
    };

    $scope.clearNote = function () {
      $scope.note = "";
    };

    // Publish two-way bound dispatch memo to server & SSE driver feed
    $scope.publishDispatch = async function () {
      if (!window.CampusEco) return;
      try {
        await window.CampusEco.request("/api/dispatch", {
          method: "POST",
          body: JSON.stringify({ note: $scope.note, view: $scope.view })
        });
        await window.CampusEco.refresh();
        $scope.$applyAsync(function () {
          $scope.publishStatus = "✅ Broadcast sent to Eco-Transit Crew at " + new Date().toLocaleTimeString();
        });
        if (window.showToast) window.showToast("Dispatch broadcast pushed live to drivers", "success");
      } catch (err) {
        $scope.$applyAsync(function () {
          $scope.publishStatus = "❌ " + err.message;
        });
        if (window.showToast) window.showToast(err.message, "error");
      }
    };
  }]);
