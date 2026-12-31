const destinations = new Map([
  ["food", "storage"], ["projects", "buildings"], ["damage", "buildings"], ["injured", "people"]
]);

export function overviewAlerts(readiness, tabs) {
  return (readiness?.alerts ?? []).map((alert) => {
    const target = tabs.find((tab) => tab.id === destinations.get(alert.key));
    return { ...alert, target };
  });
}

export function prepareOverviewJump(app, element) {
  const { overviewAlert, fblsTab } = element.dataset;
  if (destinations.get(overviewAlert) !== fblsTab) return false;
  if (fblsTab === "storage") {
    app.activeStorageTab = "resources";
    app.storageSearchQuery = "";
  } else if (fblsTab === "people") {
    app.activePeopleTab = "living";
    app.residentFilters = { search: "", type: "all", work: "all", home: "all", morale: "all" };
  } else {
    app._buildingSessions ??= new Map();
    const session = app._buildingSessions.get(app.activeHoldingId) ?? {};
    session.query = "";
    session.filter = overviewAlert === "projects" ? "projects" : "all";
    app._buildingSessions.set(app.activeHoldingId, session);
  }
  app._tabNavigationFocus = { group: "manager", value: fblsTab, time: Date.now(), element };
  return true;
}
