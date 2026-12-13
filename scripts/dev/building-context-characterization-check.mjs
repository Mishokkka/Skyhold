import assert from "node:assert/strict";
import { confirmSocialWork } from "./social-effects-fixtures.mjs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { MODULE_ID, SETTING_CATALOG, SETTING_META } from "../data/constants.js";
import { makeLargeSettlementFixture, PERFORMANCE_SCENARIOS } from "./performance-fixtures.mjs";
import { SkyholdData } from "../data/store.js";
import { getSkyholdAppClass, registerSkyholdAppClass } from "../apps/registry.js";
import { describeBuildingsTabV74 } from "../apps/domains/building/tab-model-v74.js";
import { buildWorkAllocationTargets } from "../data/work-allocations.js";

function restoreGlobal(name, value, existed) {
  if (existed) globalThis[name] = value;
  else delete globalThis[name];
}

function jsonBytes(value) {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

export async function checkBuildingContextCharacterization() {
  const previousDataView = SkyholdData.view;
  const previousAppClass = getSkyholdAppClass();
  const data = makeLargeSettlementFixture(PERFORMANCE_SCENARIOS.find((row) => row.key === "large"));
  const testMeta = {
    ...data.meta,
    storageCommit: {
      ...data.meta?.storageCommit,
      catalogHash: "building-context-characterization",
      writeComplete: true
    }
  };
  const globals = ["foundry", "game", "ui"].map((name) => ({
    name,
    existed: Object.hasOwn(globalThis, name),
    value: globalThis[name]
  }));

  class ApplicationV2 {
    constructor(options = {}) {
      this.options = options;
    }

    async _prepareContext() {
      return {};
    }
  }

  globalThis.foundry = {
    applications: {
      api: {
        ApplicationV2,
        HandlebarsApplicationMixin: (Base) => class extends Base {}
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
    settings: {
      get(moduleId, key) {
        if (moduleId !== MODULE_ID) return null;
        if (key === SETTING_META) return testMeta;
        if (key === SETTING_CATALOG) return data.catalog;
        return null;
      }
    }
  };
  globalThis.ui = { notifications: { warn() {}, info() {}, error() {} } };

  try {
    const [{ SkyholdApp }] = await Promise.all([
      import("../apps/skyhold-app.js")
    ]);
    SkyholdData.view = () => data;
    registerSkyholdAppClass(SkyholdApp);
    const holding = data.holdings[0];
    const app = new SkyholdApp();
    app._contextData = data;
    app._contextHoldingId = holding.id;

    const workTargets = buildWorkAllocationTargets(holding);
    const started = performance.now();
    const gmTab = describeBuildingsTabV74({ holding, user: { id: "gm", isGM: true }, workTargets });
    const elapsedMs = performance.now() - started;
    const cardBytes = jsonBytes(gmTab.cards);

    assert.equal(gmTab.cards.length, holding.buildings.list.length, "v74 buildings tab must preserve every visible building card");
    const expectedCraftCards = holding.buildings.list.filter((row) =>
      row.production?.version === 2 && row.production.operations.some((op) => op.kind === "craft")).length;
    assert.ok(expectedCraftCards > 0, "large fixture must contain buildings with v74 production operations");
    const renderedCraftCards = gmTab.cards.filter((card) =>
      card.targets.some((target) => target.functionId.startsWith("craft:perf-production-"))).length;
    assert.equal(renderedCraftCards, expectedCraftCards,
      "v74 buildings tab cards must project every v74 craft operation target before measuring payload size");
    assert.ok(cardBytes < 5 * 1024 * 1024, `large building card context must stay below 5 MiB, got ${(cardBytes / 1024 / 1024).toFixed(2)} MiB`);
    for (const card of gmTab.cards) {
      assert.equal(Object.hasOwn(card, "workerSlots"), false, "v74 cards must omit retired workerSlots");
      assert.equal(Object.hasOwn(card, "productionLines"), false, "v74 cards must omit retired productionLines");
    }

    const hiddenBuilding = holding.buildings.list[2];
    hiddenBuilding.visibility = "gm";
    const playerStarted = performance.now();
    const playerTab = describeBuildingsTabV74({ holding, user: { id: "player", isGM: false }, workTargets });
    const filteredElapsedMs = performance.now() - playerStarted;
    const expectedPlayerIds = holding.buildings.list
      .filter((row) => row.visibility !== "gm")
      .map((row) => row.id);
    assert.deepEqual(playerTab.cards.map((row) => row.buildingId), expectedPlayerIds,
      "v74 buildings tab must hide GM-only buildings from players while preserving order");
    hiddenBuilding.visibility = "public";

    const { DEFAULT_BUILDING_TEMPLATES } = await import("../data/building-templates.js");
    const well = DEFAULT_BUILDING_TEMPLATES.find((row) => row.id === "well");
    const smallHolding = structuredClone(holding);
    smallHolding.people.list = ["a", "b"].map((id) => ({ id: `keeper-${id}`, volunteerLabor: true,
      attributes: { strength: 3, agility: 3, wits: 3, empathy: 3 } }));
    smallHolding.buildings.list = ["a", "b"].map((id) => ({ ...structuredClone(well), id, templateId: "well", name: `Колодец ${id}`, bonuses: { food: 0, technology: 1, culture: 0, war: 0 }, reputation: 2, moraleDelta: 1, constructionStatus: "built", lifecycle: "active", condition: "intact" }));
    for (const building of smallHolding.buildings.list) confirmSocialWork(smallHolding, building, [`keeper-${building.id}`], 2);
    const initialSnapshot = JSON.stringify(smallHolding);
    assert.equal(app._buildingMoraleSummary(smallHolding).total, 1, "uncredited repeated positive morale must not double-count");
    assert.equal(app._reputationSummary(smallHolding).total, 2, "uncredited repeated reputation must not double-count");
    assert.equal(JSON.stringify(smallHolding), initialSnapshot, "settlement summaries must not mutate stored bonuses");

    smallHolding.buildings.list[1].repeatSettlementEffects = true;
    assert.equal(app._buildingMoraleSummary(smallHolding).total, 2, "explicitly allowed repeats contribute morale");
    assert.equal(app._reputationSummary(smallHolding).total, 4, "explicitly allowed repeats contribute reputation");
    smallHolding.buildings.list[1].repeatSettlementEffects = false;
    for (const building of smallHolding.buildings.list) building.moraleDelta = -2;
    assert.equal(app._buildingMoraleSummary(smallHolding).total, -4, "negative morale repeats still contribute");
    smallHolding.buildings.list[0].lifecycle = "planned";
    smallHolding.buildings.list[0].constructionStatus = "building";
    assert.equal(app._buildingMoraleSummary(smallHolding).total, -2, "inactive building has no current contribution");
    assert.equal(app._reputationSummary(smallHolding).total, 2, "remaining active instance receives the contribution");

    const bath = DEFAULT_BUILDING_TEMPLATES.find((row) => row.id === "bathhouse");
    smallHolding.people.list = Array.from({ length: 150 }, (_, i) => ({ id: `person-${i}`, volunteerLabor: true, injuredDays: 0, attributes: { strength: 3, agility: 3, wits: 3, empathy: 3 } }));
    smallHolding.buildings.list = [
      { ...structuredClone(well), id: "well", templateId: "well", lifecycle: "active", constructionStatus: "built", condition: "intact" },
      ...["bath-a", "bath-b"].map((id, i) => ({ ...structuredClone(bath), id, templateId: "bathhouse", lifecycle: "active", constructionStatus: "built", condition: "intact", assignedWorkerIds: [`person-${2 * i}`, `person-${2 * i + 1}`] }))
    ];
    for (const building of smallHolding.buildings.list.slice(1)) confirmSocialWork(smallHolding, building, building.assignedWorkerIds);
    const morale = app._buildingMoraleSummary(smallHolding);
    const moraleById = new Map(morale.sources.map((source) => [source.id, source.value]));
    assert.equal(moraleById.get("bath-a"), 3, "pooled service coverage is shown on the credited source");
    assert.equal(moraleById.get("bath-b"), 0, "pooled repeats must not advertise another fixed morale bonus");
    assert.equal(morale.total, 4, "total settlement morale includes well + single pooled bathhouse bonus");

    return {
      rows: gmTab.cards.length,
      cardBytes,
      elapsedMs,
      filteredRows: playerTab.cards.length,
      filteredElapsedMs
    };
  } finally {
    SkyholdData.view = previousDataView;
    registerSkyholdAppClass(previousAppClass);
    for (const entry of globals) restoreGlobal(entry.name, entry.value, entry.existed);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const result = await checkBuildingContextCharacterization();
  console.log(`FBL Skyhold building context characterization passed: ${result.rows} v74 cards, ${(result.cardBytes / 1024 / 1024).toFixed(2)} MiB, ${result.elapsedMs.toFixed(2)} ms; player-visible ${result.filteredRows} in ${result.filteredElapsedMs.toFixed(2)} ms.`);
}
