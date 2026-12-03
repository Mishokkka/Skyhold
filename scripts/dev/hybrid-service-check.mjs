import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  buildingActiveWorkerSummary, buildingConfirmedSocialStatus, buildingServiceCapacity,
  buildingConfirmedServiceCapacity, buildingServiceEffectFactor, buildingConfirmedLeisureCapacity,
  buildingServiceFunctionId
} from "../engines/economy/building-service.js";
import { storageProfileEffectFactor } from "../engines/storage/specialization.js";
import { settlementControlSummary } from "../engines/settlement/control.js";
import { BuildingProductionDomain } from "../apps/domains/building/production-domain.js";
import { applyApprovedBuildingLaborProfile } from "../data/building-labor-catalog.js";

function fixture({ functionId = "culture", service = { capacityPerWorker: 100 }, threshold = 1, times = [18] } = {}) {
  const building = { id: "service", name: "Service", constructionStatus: "built", lifecycle: "active", condition: "intact",
    labor: { version: 2, capacityQd: 180 }, wageDailyCopper: 12,
    functions: { culture: true, production: true, storage: true, defense: true },
    productionLines: [{ id: "kitchen", active: true, source: "workers", resourceId: "bread", outputQty: 1, workQd: 1 }],
    activation: { minOperationalQd: threshold }, service };
  const people = times.map((normalQd, index) => ({ id: `worker-${index}`, age: 30,
    workAllocations: [{ id: `shift-${index}`, sourceId: building.id, functionId, normalQd, overtimeQd: 0 }] }));
  building.serviceState = { periodKey: "tenday:1", functionId, active: true,
    activeWorkerIdsByFunction: { [functionId]: people.map(({ id }) => id) },
    workedQdByFunction: { [functionId]: times.reduce((sum, qd) => sum + qd, 0) },
    workedQdByWorkerAndFunction: Object.fromEntries(people.map(({ id }, index) => [id, { [functionId]: times[index] }])) };
  const holding = { people: { list: people }, buildings: { list: [building] }, finance: {}, gm: { calendaria: { lastQd: 40 } } };
  return { holding, building, people };
}

export function checkHybridService() {
  {
    const { holding, building } = fixture({ threshold: 0, times: [], service: { capacity: 100 } });
    building.labor.capacityQd = 0;
    building.serviceState = { periodKey: "tenday:1", active: false, fuelBlocked: true };
    assert.equal(buildingServiceEffectFactor(holding, building), 1, "Passive infrastructure needs no workers or trace");
    assert.equal(buildingConfirmedSocialStatus(holding, building).active, true);
    building.condition = "damaged";
    assert.equal(buildingServiceEffectFactor(holding, building), 0, "Passive does not bypass physical condition");
  }
  {
    const { holding, building } = fixture({ times: [1] });
    assert.equal(buildingActiveWorkerSummary(holding, building, "culture").equivalentWorkers, 1 / 18);
    assert.equal(buildingConfirmedSocialStatus(holding, building).workforce.equivalentWorkers, 1 / 18);
    assert.equal(buildingServiceCapacity(holding, building), 5);
    assert.equal(buildingConfirmedServiceCapacity(holding, building), 5, "One QD cannot grant a full worker's capacity");
    building.activation.minOperationalQd = 2;
    assert.equal(buildingConfirmedServiceCapacity(holding, building), 0, "A confirmed QD cannot bypass the operational threshold");
  }
  {
    const half = fixture({ times: [9, 9], service: { capacityPerWorker: 10 } });
    assert.equal(buildingConfirmedServiceCapacity(half.holding, half.building), 10, "Two half-time people provide one worker-equivalent");
    const base = fixture({ times: [9], service: { capacityBase: 100, capacityPerWorker: 10 } });
    assert.equal(buildingConfirmedServiceCapacity(base.holding, base.building), 105, "An active base is granted once; extra capacity scales with actual work");
    const stepped = fixture({ threshold: 18, service: { capacityBase: 20, capacityPerWorkerStep: 10, workerStep: 1 } });
    assert.equal(buildingConfirmedServiceCapacity(stepped.holding, stepped.building), 20, "The operational QD minimum cannot also grant a free capacity step");
  }
  for (const unavailable of [{ dead: true }, { shipAssignment: { shipId: "ship", away: true } }, { injuredDays: 2 }]) {
    const { holding, building, people } = fixture({ times: [9, 9] });
    Object.assign(people[0], unavailable);
    const workforce = buildingActiveWorkerSummary(holding, building, "culture");
    assert.equal(workforce.count, 1);
    assert.equal(workforce.qd, 9, "Unavailable work cannot be borrowed by the remaining worker");
    assert.equal(buildingServiceCapacity(holding, building), 50);
    assert.equal(buildingConfirmedServiceCapacity(holding, building), 50);
    delete building.serviceState.workedQdByWorkerAndFunction;
    assert.equal(buildingConfirmedSocialStatus(holding, building).workforce.qd, 0, "An aggregate trace cannot identify the share of a removed worker");
    people[1].dead = true;
    assert.equal(buildingServiceEffectFactor(holding, building), 0);
    assert.equal(buildingConfirmedServiceCapacity(holding, building), 0);
  }
  {
    const { holding, building, people } = fixture({ functionId: "production:kitchen" });
    building.templateId = "inn";
    building.service.leisure = { kind: "drinking", capacity: 15, qdPerCapacity: 1, functionId: "culture" };
    building.serviceState.meaningfulResult = true;
    assert.equal(buildingServiceFunctionId(building), "culture");
    assert.equal(buildingConfirmedLeisureCapacity(holding, building), 0, "Kitchen work cannot run the inn's hall");
    assert.equal(applyApprovedBuildingLaborProfile(building).activation.anyWorkingFunction, false);
    people[0].workAllocations = [{ id: "hall-shift", sourceId: building.id, functionId: "culture", normalQd: 9 }];
    assert.equal(buildingConfirmedLeisureCapacity(holding, building), 0, "A hall allocation is not evidence that the shift ran");
    building.serviceState.activeWorkerIdsByFunction.culture = [people[0].id];
    building.serviceState.workedQdByWorkerAndFunction[people[0].id].culture = 9;
    assert.equal(buildingConfirmedLeisureCapacity(holding, building), 9, "Only confirmed culture QD run the hall");
  }
  {
    const { holding, building, people } = fixture({ functionId: "storage", times: [1] });
    building.storage = { profileRequiresStaff: true, capacity: 1000, profileCapacityMultiplier: 0.5 };
    assert.equal(buildingActiveWorkerSummary(holding, building, "storage").equivalentWorkers, 1 / 18);
    assert.equal(storageProfileEffectFactor(holding, building), 1, "A storage profile is active after its QD threshold");
    people[0].shipAssignment = { shipId: "ship", away: true };
    assert.equal(storageProfileEffectFactor(holding, building), 0);
    assert.equal(building.storage.capacity, 1000, "Loss of labor cannot delete physical storage");
  }
  {
    const { holding, building } = fixture({ times: [9, 9], service: {} });
    building.functions.defense = false;
    building.control = { generalPerWorker: 1, maximum: 10, capacity: 100 };
    assert.equal(settlementControlSummary(holding, { includePolitics: false }).generalControl, 1,
      "Control cannot count two half shifts as two full employees");
    const defense = fixture({ functionId: "defense", times: [1, 1] });
    defense.building.defense = { base: 2, perStep: 1, workerStep: 1 };
    const host = { ...BuildingProductionDomain, _buildingStatus: () => ({ value: "built" }),
      _safeNumber: (value, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback };
    assert.equal(host._buildingDefenseSummary(defense.building, defense.holding).total, 2,
      "Short defense work cannot manufacture a full staffed defense step");
  }
  return { scopedWork: true, partialCapacity: true, passive: true, absence: true, storageAndControl: true };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  console.log(JSON.stringify(checkHybridService()));
}
