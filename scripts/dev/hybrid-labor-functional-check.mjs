import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { makeHolding } from "./economy-characterization-check.mjs";
import { SkyholdData } from "../data/store.js";
import { DEFAULT_BUILDING_TEMPLATES } from "../data/building-templates.js";
import { buildingAcceptsWorkers } from "../data/labor-model.js";
import { buildWorkAllocationTargets } from "../data/work-allocations.js";
import { applyBuildingLaborWithdrawal, planBuildingLaborWithdrawal } from "../data/labor-mutations.js";
import { buildingHousingComfort } from "../engines/economy/building-service.js";
import { runTendayCycleV74 } from "../engines/production/tenday-v74.js";

const quantity = (holding, id) => (holding.storage.resources ?? []).filter((row) => row.resourceId === id).reduce((sum, row) => sum + row.qty, 0);
const template = (id) => structuredClone(DEFAULT_BUILDING_TEMPLATES.find((row) => row.id === id));

function runtimeFixture({ count = 1, normalQd = 18 } = {}) {
  const holding = makeHolding();
  holding.id = "labor-functional";
  holding.storage.moneyCopper = 10000;
  holding.people.list = Array.from({ length: count }, (_, index) => ({
    id: `worker-${index}`, name: `Worker ${index}`, age: 30,
    workAssignment: "",
    workAllocations: [{ id: `w-${index}`, sourceId: "workshop", functionId: "craft:main", normalQd, overtimeQd: 0 }]
  }));
  const op = (id, resourceId, dailyRateCopper) => ({
    id, kind: "craft", label: id, enabled: true, visibility: "public", minQd: 0,
    finance: { dailyRateCopper, operatingUpkeepCopper: 0 },
    recipe: { outputs: [{ resourceId, qty: 1 }], workQdTotal: 1 }
  });
  holding.buildings.list = [{
    id: "workshop", name: "Workshop", constructionStatus: "built", lifecycle: "active", condition: "intact", status: "Построено",
    labor: { version: 2, capacityQd: 180 }, wageDailyCopper: 12,
    functions: { production: true },
    production: { version: 2, operations: [op("main", "wood", 12), op("reserve", "stone", 12)] }
  }];
  holding.workforcePlan = { version: 2, locks: [], productionGoals: [] };
  return { holding, building: holding.buildings.list[0], person: holding.people.list[0] };
}

async function run(fixture, operationId, deps = {}) {
  SkyholdData.view = () => ({ holdings: [fixture.holding], catalog: {} });
  const result = await runTendayCycleV74({ holdings: [fixture.holding], catalog: { resources: [] } }, fixture.holding, {
    operationId, rationUnitsPerResident: 0
  }, deps);
  assert.equal(result.ok, true, result.message);
  return result.report;
}

export async function checkHybridLaborFunctional() {
  const prior = { game: globalThis.game, view: SkyholdData.view };
  globalThis.game = { settings: { get: () => undefined } };
  try {
    for (const row of DEFAULT_BUILDING_TEMPLATES) {
      if (!buildingAcceptsWorkers(row)) continue;
      const building = { ...structuredClone(row), constructionStatus: "built", lifecycle: "active", condition: "intact", status: "Построено" };
      assert.ok(buildWorkAllocationTargets({ buildings: { list: [building] } }).length,
        `${row.id}: an approved staffed building must expose at least one operational task`);
    }

    {
      const f = runtimeFixture();
      f.building.production = {
        version: 2,
        operations: [{
          id: "field", kind: "agriculture", label: "Поле", enabled: true, visibility: "public",
          finance: { dailyRateCopper: 12, operatingUpkeepCopper: 0 },
          crops: [{
            id: "grain", label: "Зерно", resourceId: "grain", outputQty: 8,
            sowingSeasons: ["spring"], sowingWorkQd: 1, growingQd: 8, harvestWorkQd: 2,
            expiryRule: "qd", readyExpiryQd: 120, annualHarvestLimit: 1, perennial: false, seeds: []
          }],
          cropId: "grain", autoSow: false, phase: "growing", phaseProgressQd: 7,
          readyAgeQd: 0, readySeasonKey: null, seedsPaid: true, harvestsThisYear: 0, harvestTotalQty: 0, harvestedQty: 0
        }]
      };
      f.person.workAllocations = [{ id: "ag", sourceId: f.building.id, functionId: "agriculture:field", normalQd: 18, overtimeQd: 0 }];
      await run(f, "mid-period-harvest", { seasonAtQd: () => ({ seasonId: "spring", seasonKey: "1:spring", yearKey: 1 }) });
      assert.equal(quantity(f.holding, "grain"), 8, "finance must retain the assigned harvest that becomes available inside the period");
      assert.equal(f.building.production.operations[0].phase, "empty");
      assert.equal(f.holding.storage.moneyCopper, 9892, "18 QD at 12 MM/day cost 108 copper");
    }

    for (const id of ["worker-dormitory", "mansion"]) {
      const f = runtimeFixture();
      Object.assign(f.building, template(id), { id: "workshop", templateId: id, constructionStatus: "built", lifecycle: "active", condition: "intact", status: "Построено" });
      const housingTarget = buildWorkAllocationTargets(f.holding).find((row) => row.fulfillsFunctions?.includes("housing") || row.functionId === "housing");
      assert.ok(housingTarget, `${id}: caretaker work must be assignable`);
      const qd = id === "worker-dormitory" ? 10 : 18;
      f.person.workAllocations = [{ id: "care", sourceId: f.building.id, functionId: housingTarget.functionId, normalQd: qd, overtimeQd: 0 }];
      if (id === "worker-dormitory") {
        assert.equal(buildingHousingComfort(f.holding, f.building), -1, "An assignment alone cannot grant confirmed comfort");
        await run(f, "caretaker-dorm");
        assert.equal(f.building.serviceState.workedQdByFunction[housingTarget.functionId], 10);
        assert.equal(buildingHousingComfort(f.holding, f.building), 0, "Ten funded caretaker QD grant the catalog's staffed comfort");
        f.person.workAllocations = [];
        assert.equal(buildingHousingComfort(f.holding, f.building), -1, "Releasing the caretaker invalidates the old service trace");
      } else {
        await run(f, "caretaker-mansion");
        assert.equal(f.building.serviceState.workedQdByFunction[housingTarget.functionId], 18);
      }
    }

    const qdPerson = { id: "qd-worker", age: 30, workAllocations: [
      { id: "r1", sourceId: "workshop", functionId: "craft:main", normalQd: 4, overtimeQd: 0 },
      { id: "r2", sourceId: "workshop", functionId: "craft:reserve", normalQd: 2, overtimeQd: 0 },
      { id: "r3", sourceId: "other", functionId: "craft:other", normalQd: 6, overtimeQd: 0 }
    ] };
    const mkOp = (id) => ({
      id, kind: "craft", label: id, enabled: true, visibility: "public", minQd: 0,
      finance: { dailyRateCopper: 12, operatingUpkeepCopper: 0 },
      recipe: { outputs: [{ resourceId: "wood", qty: 1 }], workQdTotal: 1 }
    });
    const qdHolding = {
      buildings: { list: [
        { id: "workshop", name: "Workshop", constructionStatus: "built", lifecycle: "active", condition: "intact",
          labor: { version: 2, capacityQd: 180 }, wageDailyCopper: 12, functions: { production: true },
          production: { version: 2, operations: [mkOp("main"), mkOp("reserve")] } },
        { id: "other", name: "Other", constructionStatus: "built", lifecycle: "active", condition: "intact",
          labor: { version: 2, capacityQd: 180 }, wageDailyCopper: 12, functions: { production: true },
          production: { version: 2, operations: [mkOp("other")] } }
      ] },
      people: { list: [qdPerson] },
      workforcePlan: { version: 2, locks: [{ personId: qdPerson.id, sourceId: "workshop", functionId: "craft:reserve" }], productionGoals: [] }
    };
    const plan = planBuildingLaborWithdrawal(qdHolding, "workshop", "craft:main");
    const applied = applyBuildingLaborWithdrawal(qdHolding, plan, { confirmed: true });
    assert.equal(applied.ok, true);
    assert.deepEqual(qdHolding.people.list[0].workAllocations.map((row) => [row.sourceId, row.functionId]),
      [["workshop", "craft:reserve"], ["other", "craft:other"]],
      "Withdrawing one function must preserve sibling locked tasks and external assignments");
  } finally { globalThis.game = prior.game; SkyholdData.view = prior.view; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await checkHybridLaborFunctional();
  console.log("Labor functional checks passed.");
}
