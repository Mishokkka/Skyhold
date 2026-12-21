import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { makeHolding } from "./economy-characterization-check.mjs";
import { DEFAULT_NORMAL_LABOR_QD } from "../data/labor-budget.js";
import { SkyholdData } from "../data/store.js";
import { SkyholdWorkflowService } from "../workflows/skyhold-workflow-service.js";
import { createWorkforceDraft, buildWorkforceModel, workforceCandidate } from "../apps/domains/workforce-planner.js";
import { runTendayCycleV74 } from "../engines/production/tenday-v74.js";

const quantity = (holding, id) => (holding.storage.resources ?? []).filter((row) => row.resourceId === id).reduce((sum, row) => sum + row.qty, 0);

function fixture({ normalQd = DEFAULT_NORMAL_LABOR_QD } = {}) {
  const holding = makeHolding();
  holding.id = "workcycle";
  holding.storage.moneyCopper = 10000;
  const person = {
    id: "worker-0", name: "Worker 0", age: 30,
    attributes: { strength: 3, agility: 3, wits: 3, empathy: 3 },
    workAssignment: "",
    workAllocations: [{ id: "w-0", sourceId: "workshop", functionId: "craft:main", normalQd, overtimeQd: 0 }]
  };
  holding.people.list = [person];
  const building = {
    id: "workshop", name: "Workshop", constructionStatus: "built", lifecycle: "active", condition: "intact", status: "Построено",
    labor: { version: 2, capacityQd: 180 }, wageDailyCopper: 12,
    functions: { production: true },
    production: {
      version: 2,
      operations: [{
        id: "main", kind: "craft", label: "Основная", enabled: true, visibility: "public", minQd: 0,
        finance: { dailyRateCopper: 12, operatingUpkeepCopper: 0 },
        recipe: { outputs: [{ resourceId: "wood", qty: 1 }], workQdTotal: 1 }
      }]
    }
  };
  holding.buildings.list = [building];
  holding.workforcePlan = { version: 2, locks: [], productionGoals: [] };
  const harness = new SkyholdWorkflowService();
  return { holding, harness, building, person };
}

async function run(f, id, deps = {}) {
  SkyholdData.view = () => ({ holdings: [f.holding], catalog: {} });
  const result = await runTendayCycleV74({ holdings: [f.holding], catalog: { resources: [] } }, f.holding, {
    operationId: id, rationUnitsPerResident: 0
  }, deps);
  assert.equal(result.ok, true, result.message);
  return result.report;
}

function fieldFixture() {
  const f = fixture();
  f.building.functions = { production: true, culture: true };
  f.building.production = {
    version: 2,
    operations: [
      {
        id: "culture", kind: "service", label: "Услуга", enabled: true, visibility: "public",
        fulfillsFunctions: ["culture"], minQd: 1, revenueMode: "none", consumables: [],
        finance: { dailyRateCopper: 12, operatingUpkeepCopper: 0 }
      },
      {
        id: "field", kind: "agriculture", label: "Поле", enabled: true, visibility: "public",
        finance: { dailyRateCopper: 12, operatingUpkeepCopper: 0 },
        crops: [{
          id: "grain", label: "Зерно", resourceId: "grain", outputQty: 8,
          sowingSeasons: ["spring"], sowingWorkQd: 1, growingQd: 12, harvestWorkQd: 1,
          expiryRule: "qd", readyExpiryQd: 120, annualHarvestLimit: 1, perennial: false, seeds: []
        }],
        cropId: "grain", autoSow: true, phase: "empty", phaseProgressQd: 0,
        readyAgeQd: 0, readySeasonKey: null, seedsPaid: false, harvestsThisYear: 0, harvestTotalQty: 0, harvestedQty: 0
      }
    ]
  };
  f.person.workAllocations = [
    { id: "c-0", sourceId: f.building.id, functionId: "service:culture", normalQd: 16, overtimeQd: 0 },
    { id: "a-0", sourceId: f.building.id, functionId: "agriculture:field", normalQd: 2, overtimeQd: 0 }
  ];
  return f;
}

export async function checkScheduledAgriculture() {
  const spring = () => ({ seasonId: "spring", seasonKey: "1:spring", yearKey: 1 });
  const f = fieldFixture();
  const report = await run(f, "late-sowing", { seasonAtQd: spring });
  const fieldOp = f.building.production.operations.find((op) => op.id === "field");
  assert.equal(quantity(f.holding, "grain"), 0, "QD on the last working day cannot sow and harvest at the beginning of the tenday");
  assert.equal(fieldOp.phase, "growing");
  assert.equal(fieldOp.phaseProgressQd, 7, "Growth starts after the actual sowing slot on day 9");
  assert.equal(report.production.operations.find((row) => row.operationId === "field").workQd, 1);
  assert.equal(f.holding.storage.moneyCopper, 9892, "18 scheduled QD at 12 MM/day cost 108 copper");

  const expired = fieldFixture();
  const expOp = expired.building.production.operations.find((op) => op.id === "field");
  expOp.crops[0].readyExpiryQd = 8;
  Object.assign(expOp, { phase: "ready", phaseProgressQd: 0, readyAgeQd: 0, readySeasonKey: "1:spring",
    harvestsThisYear: 1, harvestTotalQty: 8, harvestedQty: 0 });
  const loss = await run(expired, "late-harvest", { seasonAtQd: spring });
  assert.equal(quantity(expired.holding, "grain"), 0, "A future harvesting slot cannot save an already expired crop");
  assert.ok(loss.production.operations.find((row) => row.operationId === "field").warnings.some((row) => row.includes("Испорчено урожая: 8")));

  const season = fieldFixture();
  await run(season, "late-season", {
    seasonAtQd: (qd) => (qd <= 20
      ? { seasonId: "spring", seasonKey: "1:spring", yearKey: 1 }
      : { seasonId: "summer", seasonKey: "1:summer", yearKey: 1 })
  });
  const seasonOp = season.building.production.operations.find((op) => op.id === "field");
  assert.equal(seasonOp.phase, "empty", "Sowing must use the season of the scheduled labor");
  assert.equal(quantity(season.holding, "grain"), 0);
}

export function checkCapacityAndQualificationSources() {
  const f = fixture();
  f.building.workerProfile = { modifiers: { types: [{ match: "type:Разнорабочий", percent: 75 }], backgrounds: [], traits: [] } };
  f.holding.gm.food.hungerLevel = 8;
  f.holding.gm.efficiencyModifiers = { all: 0.1, production: 0.3 };
  f.building.functions.culture = true;
  f.building.production.operations.push({
    id: "culture", kind: "service", label: "Услуга", enabled: true, visibility: "public",
    fulfillsFunctions: ["culture"], minQd: 1, revenueMode: "none", consumables: [],
    finance: { dailyRateCopper: 12, operatingUpkeepCopper: 0 }
  });
  const model = buildWorkforceModel(f.holding, createWorkforceDraft(f.holding, f.harness), f.harness, { isGM: true });
  const craft = f.building.production.operations.find((op) => op.id === "main");
  for (const enabled of [true, false]) {
    craft.useWorkerQualification = enabled;
    const plan = buildWorkforceModel(f.holding, createWorkforceDraft(f.holding, f.harness), f.harness, { isGM: true });
    const candidate = workforceCandidate(plan, plan.people[0], plan.taskMap.get("workshop::craft:main"), f.harness);
    assert.equal(candidate.efficiencyText, enabled ? "175%" : "100%");
    assert.equal(candidate.effectiveLabor, enabled ? 1.75 : 1);
    assert.equal(candidate.effectiveLaborText, enabled ? "1,75 эфф. QD / QD" : "1 эфф. QD / QD");
    assert.equal(candidate.capacity.normalQd, 18);
  }
  const serviceCandidate = workforceCandidate(model, model.people[0], model.taskMap.get("workshop::service:culture"), f.harness);
  assert.equal(serviceCandidate.effectiveLabor, 1, "Production proficiency cannot manufacture institutional service hours");
}

export async function checkResidentWorkcycle(only = "") {
  const previous = { game: globalThis.game, view: SkyholdData.view };
  globalThis.game = { user: { isGM: true }, settings: { get: () => undefined } };
  try {
    if (!only || only === "agriculture") await checkScheduledAgriculture();
    if (!only || only === "qualification") checkCapacityAndQualificationSources();
    return { scheduledAgriculture: true, qualificationDisplay: true };
  } finally {
    globalThis.game = previous.game;
    SkyholdData.view = previous.view;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  console.log(JSON.stringify(await checkResidentWorkcycle(process.argv[2] ?? "")));
}
