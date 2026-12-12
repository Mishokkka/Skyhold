import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createEconomyHarness, makeHolding } from "./economy-characterization-check.mjs";
import { SkyholdData } from "../data/store.js";
import { DEFAULT_BUILDING_TEMPLATES } from "../data/building-templates.js";
import { normalizeAgricultureBuilding } from "../data/agriculture.js";
import { buildingAcceptsWorkers } from "../data/labor-model.js";
import { buildWorkAllocationTargets } from "../data/work-allocations.js";
import { applyBuildingLaborWithdrawal, planBuildingLaborWithdrawal } from "../data/labor-mutations.js";
import { buildingHousingComfort } from "../engines/economy/building-service.js";

const quantity = (holding, id) => (holding.storage.resources ?? []).filter((row) => row.resourceId === id).reduce((sum, row) => sum + row.qty, 0);
const template = (id) => structuredClone(DEFAULT_BUILDING_TEMPLATES.find((row) => row.id === id));

function runtimeFixture({ count = 1, normalQd = 18 } = {}) {
  const holding = makeHolding();
  holding.id = "labor-functional";
  holding.storage.moneyCopper = 10000;
  holding.people.list = Array.from({ length: count }, (_, index) => ({
    id: `worker-${index}`, name: `Worker ${index}`, age: 30,
    workAssignment: "",
    workAllocations: [{ id: `w-${index}`, sourceId: "workshop", functionId: "production:main", normalQd, overtimeQd: 0 }]
  }));
  const line = (id, resourceId, wageDailyCopper) => ({
    id, source: "workers", resourceId, outputQty: 1, workQd: 1, wageDailyCopper, active: true
  });
  holding.buildings.list = [{
    id: "workshop", name: "Workshop", constructionStatus: "built", lifecycle: "active", condition: "intact", status: "Построено",
    labor: { version: 2, capacityQd: 180 }, wageDailyCopper: 12,
    functions: { production: true },
    productionLines: [line("main", "wood", 12), line("reserve", "stone", 12)]
  }];
  holding.workforcePlan = { version: 2, locks: [], productionGoals: [] };
  const harness = createEconomyHarness();
  harness._runFoodConsumptionForQd = () => {};
  return { holding, harness, building: holding.buildings.list[0], person: holding.people.list[0] };
}

async function run(fixture, operationId) {
  SkyholdData.view = () => ({ holdings: [fixture.holding], catalog: {} });
  return fixture.harness._runEconomyForQd(fixture.holding, 40, { operationId });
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
      f.building.agriculture = normalizeAgricultureBuilding({
        kind: "field",
        enabled: true,
        crops: [{ id: "grain", resourceId: "grain", outputQty: 8, sowingSeasons: ["spring"], sowingWorkQd: 1,
          growingQd: 8, harvestWorkQd: 2, expiryRule: "qd", readyExpiryQd: 120, annualHarvestLimit: 1 }],
        activeCropId: "grain", operations: { sow: false, harvest: true },
        state: { phase: "growing", cropId: "grain", growingElapsedQd: 7, harvestYear: "1" }
      });
      f.person.workAllocations = [{ id: "ag", sourceId: f.building.id, functionId: "agriculture", normalQd: 18, overtimeQd: 0 }];
      f.harness._agricultureCalendarContext = () => ({ year: "1", seasonId: "spring", seasonKey: "1:spring" });
      await run(f, "mid-period-harvest");
      assert.equal(quantity(f.holding, "grain"), 8, "finance must retain the assigned harvest that becomes available inside the period");
      assert.equal(f.building.agriculture.state.phase, "empty");
      assert.equal(f.holding.storage.moneyCopper, 9892, "18 QD at 12 MM/day cost 108 copper");
    }

    for (const withMessage of [true, false]) {
      const f = runtimeFixture();
      f.building.agriculture = normalizeAgricultureBuilding({
        kind: "field",
        enabled: true,
        crops: [{ id: "grain", resourceId: "grain", outputQty: 8, sowingSeasons: ["spring"], sowingWorkQd: 1,
          growingQd: 8, harvestWorkQd: 2, expiryRule: "qd", readyExpiryQd: 120, annualHarvestLimit: 1 }],
        activeCropId: "grain", operations: { sow: false, harvest: true },
        state: { phase: "ready", cropId: "grain", growingElapsedQd: 8, harvestYear: "1" }
      });
      f.person.workAllocations = [{ id: "ag", sourceId: f.building.id, functionId: "agriculture", normalQd: 18, overtimeQd: 0 }];
      f.harness._agricultureCalendarContext = () => ({ year: "1", seasonId: "spring", seasonKey: "1:spring" });
      const apply = f.harness._applyAgriculturePeriodPlan;
      let rejections = 0;
      let failureMessage = "";
      let livestockSteps = 0;
      let flushes = 0;
      f.harness._applyAgriculturePeriodPlan = function (holding, plan) {
        if (!plan.entries.length) return apply.call(this, holding, plan);
        const stale = structuredClone(plan);
        stale.entries[0].stateBeforeSignature += ":stale";
        const result = apply.call(this, holding, stale);
        assert.equal(result.ok, false, "The real agriculture apply must reject the stale state signature");
        rejections += 1;
        failureMessage = result.message;
        return withMessage ? result : { ...result, message: "" };
      };
      f.harness._runLivestockForQd = () => { livestockSteps += 1; return { ok: true }; };
      f.harness._flushScheduledAgricultureReport = () => { flushes += 1; };
      await assert.rejects(() => run(f, `agriculture-rejection-${withMessage}`), (error) => {
        assert.equal(error.message, withMessage ? failureMessage : "Не удалось рассчитать сельскохозяйственные работы по плану.");
        return true;
      }, "A rejected scheduled agriculture plan must abort the real economy calculation");
      assert.equal(rejections, 1, "A failed agriculture step must not be silently retried on subsequent steps");
      assert.equal(livestockSteps, 0, "A failed agriculture step must not continue into livestock");
      assert.equal(flushes, 0, "A failed agriculture step must not flush scheduled agriculture reports");
      assert.equal(f.building.agriculture.state.phase, "ready", "A rejected agriculture step must leave field phase uncommitted");
      assert.equal(quantity(f.holding, "grain"), 0, "A rejected agriculture step must not commit harvest output");
    }

    for (const id of ["worker-dormitory", "mansion"]) {
      const f = runtimeFixture();
      Object.assign(f.building, template(id), { id: "workshop", templateId: id, constructionStatus: "built", lifecycle: "active", condition: "intact", status: "Построено" });
      assert.ok(buildWorkAllocationTargets(f.holding).some((row) => row.functionId === "housing"), `${id}: caretaker work must be assignable`);
      const qd = id === "worker-dormitory" ? 10 : 18;
      f.person.workAllocations = [{ id: "care", sourceId: f.building.id, functionId: "housing", normalQd: qd, overtimeQd: 0 }];
      if (id === "worker-dormitory") {
        assert.equal(buildingHousingComfort(f.holding, f.building), -1, "An assignment alone cannot grant confirmed comfort");
        await run(f, "caretaker-dorm"); f.holding.gm.calendaria.lastQd = 40;
        assert.equal(f.building.serviceState.workedQdByFunction.housing, 10);
        assert.equal(buildingHousingComfort(f.holding, f.building), 0, "Ten funded caretaker QD grant the catalog's staffed comfort");
        f.person.workAllocations = [];
        assert.equal(buildingHousingComfort(f.holding, f.building), -1, "Releasing the caretaker invalidates the old service trace");
      } else {
        await run(f, "caretaker-mansion");
        assert.equal(f.building.serviceState.workedQdByFunction.housing, 18);
      }
    }

    const qdPerson = { id: "qd-worker", age: 30, workAllocations: [
      { id: "r1", sourceId: "workshop", functionId: "production:main", normalQd: 4, overtimeQd: 0 },
      { id: "r2", sourceId: "workshop", functionId: "production:reserve", normalQd: 2, overtimeQd: 0 },
      { id: "r3", sourceId: "other", functionId: "production:other", normalQd: 6, overtimeQd: 0 }
    ] };
    const qdHolding = {
      buildings: { list: [
        { id: "workshop", name: "Workshop", constructionStatus: "built", lifecycle: "active", condition: "intact",
          labor: { version: 2, capacityQd: 180 }, wageDailyCopper: 12, functions: { production: true },
          productionLines: [{ id: "main", active: true, source: "workers" }, { id: "reserve", active: true, source: "workers" }] },
        { id: "other", name: "Other", constructionStatus: "built", lifecycle: "active", condition: "intact",
          labor: { version: 2, capacityQd: 180 }, wageDailyCopper: 12, functions: { production: true },
          productionLines: [{ id: "other", active: true, source: "workers" }] }
      ] },
      people: { list: [qdPerson] },
      workforcePlan: { version: 2, locks: [{ personId: qdPerson.id, sourceId: "workshop", functionId: "production:reserve" }], productionGoals: [] }
    };
    const plan = planBuildingLaborWithdrawal(qdHolding, "workshop", "production:main");
    const applied = applyBuildingLaborWithdrawal(qdHolding, plan, { confirmed: true });
    assert.equal(applied.ok, true);
    assert.deepEqual(qdHolding.people.list[0].workAllocations.map((row) => [row.sourceId, row.functionId]),
      [["workshop", "production:reserve"], ["other", "production:other"]],
      "Withdrawing one function must preserve sibling locked tasks and external assignments");
  } finally { globalThis.game = prior.game; SkyholdData.view = prior.view; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await checkHybridLaborFunctional();
  console.log("Labor functional checks passed.");
}
