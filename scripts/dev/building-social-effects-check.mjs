import assert from "node:assert/strict";
import { ResidentDomain } from "../apps/domains/resident-domain.js";
import { BuildingProductionDomain } from "../apps/domains/building/production-domain.js";
import { planProductionLabor } from "../engines/production/labor.js";
import { runProductionCycleV74 } from "../engines/production/cycle.js";
import { productionSeasonAtQd } from "../engines/production/agriculture.js";
import { storeProductionOutput } from "../engines/production/storage.js";
import { normalizeBuildingProduction } from "../engines/production/operations.js";
import { buildingConfirmedSocialStatus, buildingConfirmedLeisureCapacity, buildingConfirmedHarmActive } from "../engines/economy/building-service.js";
import { confirmSocialWork } from "./social-effects-fixtures.mjs";

export function checkBuildingSocialEffects() {
  const app = { ...ResidentDomain, ...BuildingProductionDomain,
    _safeNumber: (value, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback,
    _buildingStatus: (building) => ({ value: building.constructionStatus }),
    _gmSettlementModifiers: () => ({ morale: 0, reputation: 0 }) };
  const people = Array.from({ length: 60 }, (_, i) => ({ id: `p${i}`, volunteerLabor: true,
    attributes: { strength: 3, agility: 3, wits: 3, empathy: 3 } }));
  const venue = (id, kind = "drinking", capacity = 15) => ({ id, templateId: "tavern", name: id,
    constructionStatus: "built", lifecycle: "active", condition: "intact", moraleDelta: capacity, reputation: 1,
    labor: { version: 2, capacityQd: 72 }, wageDailyCopper: 12,
    functions: { culture: true }, workersMax: 4, activation: { minWorkers: 1, minOperationalQd: 4 },
    service: { leisure: { kind, capacity, qdPerCapacity: 1, minWorkers: 1 } } });
  const holding = { people: { list: people }, buildings: { list: [] }, finance: {}, gm: { calendaria: { lastQd: 40 } } };
  for (const [count, expected] of [[1, 1.5], [2, 2.625], [4, 3.75], [10, 6]]) {
    holding.buildings.list = Array.from({ length: count }, (_, i) => venue(`venue${i}`));
    for (const [i, b] of holding.buildings.list.entries()) confirmSocialWork(holding, b, [people[i].id]);
    const before = structuredClone(holding);
    const result = app._buildingMoraleSummary(holding);
    assert.equal(result.total, expected);
    assert.equal(result.sources.reduce((sum, row) => sum + row.value, 0), expected);
    const reputation = app._reputationSummary(holding);
    assert.equal(reputation.rawTotal, 1, "Leisure repeats do not repeat building reputation");
    assert.equal(reputation.populationBonus, 2, "60 living residents contribute the +2 population reputation tier");
    assert.equal(reputation.total, 3, "Leisure repeats do not increase total reputation");
    holding.buildings.list.reverse();
    assert.equal(app._buildingMoraleSummary(holding).total, expected, "Card order cannot change the total");
    holding.buildings.list.reverse();
    assert.deepEqual(holding, before, "Social calculations are read-only");
    if (count === 2) {
      holding.buildings.list[1].service.leisure.maxBonus = 8;
      assert.equal(app._buildingMoraleSummary(holding).total, 3.5, "Highest active kind maximum applies to pooled seats");
    }
  }
  holding.buildings.list = [venue("a", "drinking", 15), venue("b", "gathering", 10), venue("c", "games", 20), venue("d", "performance", 30)];
  for (const [i, b] of holding.buildings.list.entries()) confirmSocialWork(holding, b, [people[2 * i].id, people[2 * i + 1].id]);
  assert.equal(app._buildingMoraleSummary(holding).total, 7.5, "Each kind scales independently against 60 residents");
  holding.gm = { ...holding.gm, moraleCaps: { leisureCap: 4 } };
  assert.equal(app._buildingMoraleSummary(holding).leisure, 4);
  holding.gm.moraleCaps = { leisureCap: 0 };
  assert.equal(app._buildingMoraleSummary(holding).leisure, 0);
  delete holding.gm.moraleCaps;
  const building = holding.buildings.list[0];
  delete building.serviceState;
  assert.equal(buildingConfirmedLeisureCapacity(holding, building), 0, "Assignments are only a forecast");
  confirmSocialWork(holding, building, [people[0].id], 10);
  assert.equal(buildingConfirmedLeisureCapacity(holding, building), 10, "Partial work yields partial capacity");
  building.serviceState.periodKey = "tenday:0";
  assert.equal(buildingConfirmedLeisureCapacity(holding, building), 0, "Stale work cannot keep a service active");
  confirmSocialWork(holding, building, [people[0].id, people[1].id], 10);
  people[1].workAllocations = [];
  assert.equal(buildingConfirmedLeisureCapacity(holding, building), 10, "Departed workers cannot lend their old QD to the remaining worker");
  people[0].shipAssignment = { shipId: "ship", away: true };
  assert.equal(buildingConfirmedLeisureCapacity(holding, building), 0, "Away workers cannot keep a service active");
  delete people[0].shipAssignment;
  confirmSocialWork(holding, building, [people[0].id], 18, "production");
  assert.equal(buildingConfirmedLeisureCapacity(holding, building), 0, "Kitchen work cannot satisfy culture staffing or QD");
  confirmSocialWork(holding, building, [people[0].id], 18);
  people[0].workAllocations = [{ sourceId: building.id, functionId: "production", normalQd: 18 }];
  assert.equal(buildingConfirmedLeisureCapacity(holding, building), 0, "Switching a current allocation away from culture invalidates its earlier leisure trace");
  people[0].workAllocations = [{ sourceId: building.id, functionId: "culture", normalQd: 18 }];
  assert.equal(buildingConfirmedLeisureCapacity(holding, building), 15);
  building.lifecycle = "disabled";
  assert.equal(buildingConfirmedSocialStatus(holding, building).active, false);
  building.lifecycle = "active";
  holding.finance = { obligations: [{ id: "debt", kind: "building-base-upkeep", recipientId: building.id,
    status: "unpaid", dueCopper: 10, paidCopper: 0, periodIndex: 1 }] };
  assert.equal(buildingConfirmedSocialStatus(holding, building).active, false, "Unpaid upkeep blocks the positive service");
  assert.equal(buildingConfirmedHarmActive(holding, building), true, "Debt does not erase actual harmful work");
  holding.finance = {};
  const noStaff = { ...venue("passive"), service: undefined, labor: { version: 2, capacityQd: 0 }, workersMax: 0, activation: { minWorkers: 0, minOperationalQd: 0 },
    serviceState: { periodKey: "tenday:1", functionId: "culture", workedQd: 18, activeWorkerIds: [] } };
  assert.equal(buildingConfirmedSocialStatus(holding, noStaff).active, true, "Passive infrastructure with capacityQd 0 stays active when operational");
  const inactive = venue("first-but-closed");
  holding.buildings.list = [inactive, building];
  assert.equal(app._buildingMoraleSummary(holding).total, 1.5, "Inactive venues never occupy repeat ranks");
  const industry = { ...venue("factory"), moraleDelta: -2, service: undefined };
  confirmSocialWork(holding, industry, [people[2].id]);
  const industry2 = structuredClone(industry); industry2.id = "factory2";
  holding.buildings.list = [industry, industry2];
  assert.equal(app._buildingMoraleSummary(holding).total, -4, "Harmful repeats are not diminished");
  // Exercise the live v74 production trace writer: per-function service staff and
  // per-worker QD must originate in real execution, keeping craft separate from culture.
  const mixed = {
    ...venue("mixed"),
    functions: { production: true, culture: true },
    production: {
      version: 2,
      operations: [
        {
          id: "food", kind: "craft", label: "Кухня", enabled: true, visibility: "public", minQd: 0,
          finance: { dailyRateCopper: 12, operatingUpkeepCopper: 0 },
          recipe: { outputs: [{ resourceId: "bread", qty: 1 }], workQdTotal: 2 }
        },
        {
          id: "culture", kind: "service", label: "Зал", enabled: true, visibility: "public",
          fulfillsFunctions: ["culture"], minQd: 4, revenueMode: "none",
          finance: { dailyRateCopper: 12, operatingUpkeepCopper: 0 }, prerequisites: [], prerequisitesAny: [], consumables: []
        }
      ]
    }
  };
  mixed.production = normalizeBuildingProduction(mixed);
  const traceHolding = {
    storage: { moneyCopper: 1000, resources: [] },
    people: { list: [
      { id: "cook", name: "Повар", age: 30, volunteerLabor: true, attributes: { strength: 3, agility: 3, wits: 3, empathy: 3 },
        workAllocations: [{ id: "w-cook", sourceId: "mixed", functionId: "craft:food", normalQd: 18, overtimeQd: 0 }] },
      { id: "host", name: "Хозяин", age: 30, volunteerLabor: true, attributes: { strength: 3, agility: 3, wits: 3, empathy: 3 },
        workAllocations: [{ id: "w-host", sourceId: "mixed", functionId: "service:culture", normalQd: 10, overtimeQd: 0 }] }
    ] },
    buildings: { list: [mixed] },
    finance: {},
    gm: { calendaria: { lastQd: 40 } }
  };
  const labor = planProductionLabor(traceHolding, { periodKey: "tenday:1", periodIndex: 1 });
  const cycle = runProductionCycleV74(traceHolding, {
    startQd: 0, periodKey: "tenday:1", targets: labor.targets, workers: labor.workers, funded: () => true
  }, { seasonAtQd: productionSeasonAtQd, storeOutput: storeProductionOutput });
  const kitchenOp = cycle.operations.find((row) => row.sourceId === "mixed" && row.functionId === "craft:food");
  assert.equal(kitchenOp?.workQd, 18, "kitchen craft operation must execute the cook's 18 QD");
  assert.deepEqual(kitchenOp?.workerIds, ["cook"], "kitchen craft operation must attribute work to the cook");
  const breadQty = traceHolding.storage.resources
    .filter((row) => row.resourceId === "bread")
    .reduce((sum, row) => sum + row.qty, 0);
  assert.equal(breadQty, 9, "18 QD at 2 QD/batch must produce 9 bread");
  assert.deepEqual(mixed.serviceState.activeWorkerIdsByFunction["service:culture"], ["host"]);
  assert.equal(mixed.serviceState.workedQdByWorkerAndFunction.host["service:culture"], 10);
  assert.equal(mixed.serviceState.workedQdByWorkerAndFunction.cook, undefined, "craft work must not leak into serviceState");
  return { leisure: [1.5, 2.625, 3.75, 6], diverse: 7.5, confirmedWork: true };
}
