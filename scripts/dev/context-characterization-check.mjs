import { readFileSync } from "node:fs";
import Handlebars from "handlebars";
import { overviewAlerts } from "../apps/common/overview-links.js";
import path from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { SkyholdData } from "../data/store.js";
import { getSkyholdAppClass, registerSkyholdAppClass } from "../apps/registry.js";

function restoreGlobal(name, value, existed) {
  if (existed) globalThis[name] = value;
  else delete globalThis[name];
}

function countCalls(target, counts, name, result) {
  target[name] = (..._args) => {
    counts[name] = (counts[name] ?? 0) + 1;
    return typeof result === "function" ? result(..._args) : result;
  };
}

/** Exercises derived app contexts while restoring the data view, registered app class and platform globals afterward. */
export async function checkSkyholdContextCharacterization() {
  const previousDataView = SkyholdData.view;
  const previousAppClass = getSkyholdAppClass();
  const hadFoundry = Object.hasOwn(globalThis, "foundry");
  const hadGame = Object.hasOwn(globalThis, "game");
  const hadUi = Object.hasOwn(globalThis, "ui");
  const previousFoundry = globalThis.foundry;
  const previousGame = globalThis.game;
  const previousUi = globalThis.ui;

  class ApplicationV2 {
    constructor(options = {}) {
      this.options = options;
    }

    async _onRender() {}
    async _onClose() {}

    async _prepareContext() {
      return { baseContext: true };
    }
  }

  globalThis.foundry = {
    applications: {
      api: {
        ApplicationV2,
        HandlebarsApplicationMixin: (Base) => class extends Base {}
      },
      handlebars: {
        loadTemplates: async () => {}
      }
    },
    utils: {
      deepClone: (value) => structuredClone(value),
      getProperty() {},
      setProperty() {}
    }
  };
  globalThis.game = {
    user: { id: "gm", isGM: true },
    settings: { get() { return null; } }
  };
  globalThis.ui = {
    notifications: { warn() {}, info() {}, error() {} }
  };

  const [{ SkyholdApp }, { HoldingService }] = await Promise.all([
    import("../apps/skyhold-app.js"),
    import("../data/holding-service.js")
  ]);
  const originalGetData = HoldingService.getData;
  const originalGetDataView = HoldingService.getDataView;
  const holding = {
    id: "context-holding",
    name: "Context Holding",
    type: "skyhold",
    visibility: "public",
    gm: {
      playersCanEditOverview: false,
      playersCanEditBuildings: false,
      playersCanUseStorage: false,
      playersCanEditResidents: false,
      playersCanEditDefense: false,
      playersCanEditBattle: false,
      playersCanEditSpecial: false,
      loadingImage: ""
    },
    people: { list: [{ id: "alive", dead: false }, { id: "dead", dead: true }] },
    buildings: { list: [] },
    special: { list: [] },
    storage: { resources: [] }
  };
  const data = { meta: { revision: 0 }, holdings: [holding], catalog: { buildings: [], resources: [] } };
  SkyholdData.view = () => data;
  registerSkyholdAppClass(SkyholdApp);
  HoldingService.getData = () => data;
  HoldingService.getDataView = () => data;

  const scenarios = [
    { label: "overview", tab: "overview", storageTab: "resources", expected: {} },
    { label: "people", tab: "people", storageTab: "resources", expected: { _residentFilterOptions: 1 } },
    {
      label: "buildings",
      tab: "buildings",
      storageTab: "resources",
      expected: {
        _constructionCrew: 1
      }
    },
    {
      label: "defense",
      tab: "defense",
      storageTab: "resources",
      expected: { _economyWorkerContext: 1, _defenseSummary: 1, _defenseContext: 1 }
    },
    { label: "special", tab: "special", storageTab: "resources", expected: { _prepareSpecialTabs: 1 } },
    { label: "storage/resources", tab: "storage", storageTab: "resources", expected: { _storageContext: 1 } },
    {
      label: "storage/accounting",
      tab: "storage",
      storageTab: "accounting",
      expected: { _economyWorkerContext: 1, _prepareTotals: 1, _financeSummary: 1, _storageContext: 1 }
    },
    {
      label: "gm",
      tab: "gm",
      storageTab: "resources",
      expected: {
        _residentTransferContext: 1,
        _prepareGeneratorContext: 1,
        _resourceCatalogContext: 1
      }
    }
  ];
  const measured = [
    "_economyWorkerContext",
    "_prepareTotals",
    "_financeSummary",
    "_defenseSummary",
    "_defenseContext",
    "_storageContext",
    "_prepareSpecialTabs",
    "_residentTransferContext",
    "_constructionCrew",
    "_prepareBuildingTabs",
    "_buildingTemplateContext",
    "_buildingCategoryOptions",
    "_residentFilterOptions",
    "_prepareGeneratorContext",
    "_resourceCatalogContext"
  ];

  try {
    const previousRaf = globalThis.requestAnimationFrame;
    const previousCancel = globalThis.cancelAnimationFrame;
    try {
      const frames = new Set();
      globalThis.requestAnimationFrame = (fn) => { frames.add(fn); return fn; };
      globalThis.cancelAnimationFrame = (fn) => frames.delete(fn);
      for (const scenario of ["close-before", "close-between", "rerender", "open"]) {
        const app = new SkyholdApp();
        const calls = [];
        app.rendered = true;
        app.element = { isConnected: true };
        app._removeTitlebarRunbar = () => {};
        app._restoreWindowFrame = () => calls.push("frame");
        app._restoreScrollState = () => calls.push("scroll");
        app._scheduleViewRestore(app.element, {}, {});
        const run = () => {
          const [callback] = frames;
          frames.delete(callback);
          callback();
        };
        if (scenario !== "close-before") run();
        const [queued] = frames;
        if (scenario === "open") run();
        else if (scenario === "rerender") {
          const root = app.element;
          app.element = null;
          await app._onRender({}, {});
          app.element = root;
        } else await app._onClose({});
        assert.equal(frames.size, 0, scenario);
        if (scenario !== "open") queued();
        assert.deepEqual(calls, scenario === "close-before" ? [] : scenario === "open"
          ? ["frame", "scroll", "frame", "scroll"] : ["frame", "scroll"], scenario);
      }
    } finally {
      globalThis.requestAnimationFrame = previousRaf;
      globalThis.cancelAnimationFrame = previousCancel;
    }
    const { NavigationEventDomain } = await import("../apps/domains/events/navigation-events.js");
    const { HoldingDomain } = await import("../apps/domains/holding-domain.js");
    const render = Handlebars.compile(readFileSync(new URL("../../templates/parts/skyhold-tab-overview.hbs", import.meta.url), "utf8"));
    const readiness = { alerts: ["food", "projects", "damage", "injured", "unknown"].map((key) => ({ key, title: key })) };
    for (const gm of [true, false]) {
      const tabs = HoldingDomain._prepareTabs(gm, { type: gm ? "settlement" : "ship" });
      const alerts = overviewAlerts(readiness, tabs);
      const html = render({ active: { overview: true }, overviewAlerts: alerts, tendayReadiness: readiness });
      assert.equal(html.match(/data-overview-alert=/g)?.length, 4);
      assert.ok(html.includes(gm ? "Жители" : "Экипаж"));
      assert.ok(html.includes(gm ? "Хранилище" : "Груз"));
      assert.ok(html.includes(gm ? "Здания" : "Узлы"));
      assert.equal(overviewAlerts(readiness, [])[0].target, undefined);
      assert.deepEqual(alerts.map(({ target }) => target?.id), ["storage", "buildings", "buildings", "people", undefined]);
      const session = { query: "old", filter: "active", client: {} };
      const app = {
        activeHoldingId: "home", activeTab: "overview", activePeopleTab: "ship-crew", activeStorageTab: "log",
        storageSearchQuery: "old", residentFilters: { search: "old", type: "worker" },
        _buildingSessions: new Map([["home", session]]), requestRender() { this.rendered = true; }
      };
      NavigationEventDomain._onTabClick.call(app, { preventDefault() {}, currentTarget: { dataset: { fblsTab: "people", overviewAlert: "food" } } });
      assert.equal(app.activeTab, "overview");
      assert.equal(app.rendered, undefined);
      for (const { key, target } of alerts.filter((alert) => alert.target)) {
        NavigationEventDomain._onTabClick.call(app, { preventDefault() {}, currentTarget: { dataset: { fblsTab: target.id, overviewAlert: key } } });
        assert.equal(app.activeTab, target.id);
        assert.equal(app._tabNavigationFocus.value, target.id);
        if (target.id === "buildings") assert.equal(app._buildingSessions.get("home").filter, key === "projects" ? "projects" : "all");
      }
      assert.equal(app.activeStorageTab, "resources");
      assert.equal(app.storageSearchQuery, "");
      assert.equal(app._buildingSessions.get("home"), session);
      assert.equal(session.query, "");
      assert.equal(app.residentFilters.search, "");
      assert.equal(app.residentFilters.type, "all");
      assert.equal(app.activePeopleTab, "living");
    }
    const calendarApp = new SkyholdApp();
    const internal = calendarApp._calendarHeaderContext({ gm: { calendaria: { lastQd: 17 } } });
    assert.match(internal.lastTitle, /17 QD/);
    assert.doesNotMatch(internal.currentTitle, /17 QD/);
    const legacy = calendarApp._calendarHeaderContext({ gm: { calendaria: { lastDateText: "1000-01-01" } } });
    assert.match(legacy.lastTitle, /1000-01-01/);
    for (const scenario of scenarios) {
      const app = new SkyholdApp();
      app.activeTab = scenario.tab;
      app.activeStorageTab = scenario.storageTab;
      const counts = {};
      app._getVisibleHoldings = () => data.holdings;
      app._resolveActiveHolding = () => holding;
      app._contextLabels = () => ({});
      app._prepareTabs = () => ["overview", "people", "buildings", "defense", "special", "storage", "gm"]
        .map((id) => ({ id, label: id, icon: "" }));
      app._calculateMorale = () => 0;
      app._moraleState = () => ({ value: 0, css: "", label: "", range: "", notes: "", icon: "" });
      app._developmentSummary = () => ({ labels: [], totals: { food: 0, technology: 0, culture: 0, war: 0 } });
      app._beliefSummary = () => ({ label: "", tooltip: "" });
      app._calendarHeaderContext = () => ({ available: false });
      app._reputationSummary = () => ({ total: 0, tooltip: "" });
      app._prepareRows = () => ({ people: [], buildings: [], special: [], cemetery: [], storage: [] });

      countCalls(app, counts, "_economyWorkerContext", {});
      countCalls(app, counts, "_prepareTotals", {
        salary: 1,
        salaryTenDay: 10,
        salaryMonth: 30,
        upkeepMonth: 2,
        incomeTenDay: 3,
        projectedBalanceMonth: -23,
        population: 1,
        peopleRows: 2,
        buildingsRows: 0,
        specialRows: 0,
        storageRows: 0
      });
      countCalls(app, counts, "_financeSummary", { population: 1, treasuryText: "0" });
      countCalls(app, counts, "_defenseSummary", { total: 0 });
      countCalls(app, counts, "_defenseContext", {});
      countCalls(app, counts, "_storageContext", {});
      countCalls(app, counts, "_prepareSpecialTabs", []);
      countCalls(app, counts, "_residentTransferContext", {});
      countCalls(app, counts, "_constructionCrew", null);
      countCalls(app, counts, "_prepareBuildingTabs", []);
      countCalls(app, counts, "_buildingTemplateContext", { rows: [] });
      countCalls(app, counts, "_buildingCategoryOptions", []);
      countCalls(app, counts, "_residentFilterOptions", { types: [], work: [], home: [], morale: [] });
      countCalls(app, counts, "_prepareGeneratorContext", {});
      countCalls(app, counts, "_resourceCatalogContext", { rows: [] });

      if (scenario.tab === "overview") app._tendayReadinessContext = async () => readiness;
      const context = await app._prepareContext({});
      if (scenario.tab === "overview") assert.equal(context.overviewAlerts[0].target.id, "storage");
      assert.equal(context.baseContext, true, `${scenario.label} must preserve the parent application context`);
      assert.equal(app._contextData, data, `${scenario.label} must preserve the prepared data cache`);
      assert.equal(app._contextHoldingIndex, 0, `${scenario.label} must preserve the holding index cache`);
      assert.equal(app._contextDevelopment, context.development, `${scenario.label} must preserve the development cache`);
      assert.equal(context.totals.population, 1, `${scenario.label} must preserve the header population`);
      for (const name of measured) {
        assert.equal(counts[name] ?? 0, scenario.expected[name] ?? 0, `${scenario.label} has an unexpected ${name} call count`);
      }
      if (scenario.tab === "people") {
        const { ResidentDomain } = await import("../apps/domains/resident-domain.js");
        const owner = structuredClone(holding);
        owner.people.list.push({ id: "hidden", visibility: "gm", workerType: "Тайный" },
          { id: "hidden-dead", visibility: "gm", dead: true }, { id: "sailor", visibility: "gm" });
        owner.special.ships = { list: [{ id: "ship", crewResidentIds: ["sailor"] }] };
        app._workerType = (person) => person.workerType;
        for (const isGM of [false, true]) {
          game.user.isGM = isGM;
          app._resolveActiveHolding = () => owner;
          const view = await app._prepareContext({});
          assert.equal(view.cemeteryCount, isGM ? 2 : 1);
          assert.deepEqual(view.peopleTabs.map((tab) => tab.count), isGM ? [2, 1] : [1]);
          const rows = ResidentDomain._prepareRows.call({
            _residentWorkOptionsContext: () => ({}), _preparePersonRows: (_owner, _canEdit, mode) => mode
          }, owner, false, "people", { activePeopleTab: "ship-crew" });
          assert.equal(rows.people, isGM ? "ship-crew" : "residents");
          assert.equal(ResidentDomain._residentFilterOptions.call(app, owner).types.some((row) => row.value === "Тайный"), isGM);
        }
        app._resolveActiveHolding = () => holding;
      }
    }
  } finally {
    SkyholdData.view = previousDataView;
    registerSkyholdAppClass(previousAppClass);
    HoldingService.getData = originalGetData;
    HoldingService.getDataView = originalGetDataView;
    restoreGlobal("foundry", previousFoundry, hadFoundry);
    restoreGlobal("game", previousGame, hadGame);
    restoreGlobal("ui", previousUi, hadUi);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await checkSkyholdContextCharacterization();
  console.log("FBL Skyhold context characterization passed.");
}
