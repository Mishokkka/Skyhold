import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createEconomyHarness, makeHolding } from "./economy-characterization-check.mjs";
import { DEFAULT_NORMAL_LABOR_QD } from "../data/labor-budget.js";
import { mergeHoldingDefaults } from "../data/normalizers.js";
import { runTendayCycleV74 } from "../engines/production/tenday-v74.js";
import { SkyholdData } from "../data/store.js";
import { validateHoldingWorkAllocations } from "../data/work-allocations.js";
import { productionBatchStates, productionOccupiedQty } from "../engines/economy/production-capacity.js";
import { productionTiming, validProductionTiming } from "../engines/economy/production-timing.js";
import { workforceProductionGoalState } from "../apps/domains/workforce-task-state.js";
import { DEFAULT_BUILDING_TEMPLATES } from "../data/building-templates.js";
import { allResourceDefs } from "../core/resources.js";

const quantity = (holding, resourceId) => (holding.storage.resources ?? [])
  .filter((row) => row.resourceId === resourceId).reduce((sum, row) => sum + row.qty, 0);

function fixture({ goal = null, count = 1, normalQd = DEFAULT_NORMAL_LABOR_QD, reverse = false } = {}) {
  const holding = makeHolding();
  holding.id = "labor-prod";
  holding.storage.moneyCopper = 10000;
  holding.people.list = Array.from({ length: count }, (_, index) => ({
    id: `worker-${index}`, name: `Worker ${index}`, age: 30,
    workAssignment: "",
    workAllocations: [{ id: `w-${index}`, sourceId: "workshop", functionId: "production:main", normalQd, overtimeQd: 0 }]
  }));
  const line = (id, resourceId) => ({
    id, source: "workers", resourceId, outputQty: 1, workQd: 1, wageDailyCopper: 12, active: true
  });
  holding.buildings.list = [{
    id: "workshop", name: "Workshop", constructionStatus: "built", lifecycle: "active", condition: "intact", status: "Построено",
    labor: { version: 2, capacityQd: 360 }, wageDailyCopper: 12,
    functions: { production: true },
    productionLines: [line("main", "wood"), line("reserve", "stone")]
  }];
  if (reverse) holding.buildings.list[0].productionLines.reverse();
  holding.workforcePlan = {
    version: 2,
    locks: [],
    productionGoals: goal === null ? [] : [{ sourceId: "workshop", functionId: "production:main", preparedUnits: goal }]
  };
  const harness = createEconomyHarness();
  harness._runFoodConsumptionForQd = () => {};
  return { holding, harness, building: holding.buildings.list[0], person: holding.people.list[0] };
}

async function withRuntime(check) {
  const previous = { game: globalThis.game, view: SkyholdData.view };
  globalThis.game = { settings: { get: () => undefined } };
  try { return await check(); }
  finally { globalThis.game = previous.game; SkyholdData.view = previous.view; }
}

async function run(f, operationId) {
  SkyholdData.view = () => ({ holdings: [f.holding], catalog: {} });
  return f.harness._runEconomyForQd(f.holding, 40, { operationId });
}

export async function checkHybridProductionCollection() {
  return withRuntime(async () => {
    for (const autoCollect of ["none", "building", "worker"]) {
      const f = fixture();
      f.building.productionLines.splice(1);
      Object.assign(f.building.productionLines[0], { requiresCollection: true, collectQd: 2, autoCollect });
      const report = await run(f, `collection-${autoCollect}`);
      assert.equal(quantity(f.holding, "wood"), 6, `${autoCollect}: 18 QD split into 1+2 QD preparation/collection cycles yields 6 wood`);
      assert.equal(f.building.productionLines[0].pendingQty, 0);
      assert.equal(f.building.serviceState.workedQd, 18, "Service state records all 18 spent preparation and collection QD");
      assert.equal(f.holding.storage.moneyCopper, 9892, "18 QD at 12 MM/day cost 108 copper once");
      assert.deepEqual(report.skipped, [], "Completed collection must not leave a false shortage warning");
    }
  });
}

function addSupplier(f, { resourceId = "stone", resource = "", pendingQty = 2, collectQd = 1 } = {}) {
  const line = { id: "stock", source: "workers", active: false, resourceId, resource,
    requiresCollection: true, pendingQty, collectQd, autoCollect: "worker" };
  f.holding.buildings.list.push({ id: `supplier-${f.holding.buildings.list.length}`, constructionStatus: "built",
    lifecycle: "active", condition: "intact", labor: { version: 2, capacityQd: 36 },
    functions: { production: true }, productionLines: [line] });
  return line;
}

export async function checkHybridProductionInputs() {
  return withRuntime(async () => {
    for (const [expenses, pendingQty, expected] of [
      ["wood 1 ИЛИ stone 1", 2, 2], ["masonry 1", 2, 2], ["wood 1 ИЛИ stone 1; stone 1", 2, 1]
    ]) {
      const f = fixture();
      f.building.productionLines.splice(1);
      Object.assign(f.building.productionLines[0], { resourceId: "iron", expenses });
      const supplier = addSupplier(f, { pendingQty });
      await run(f, `inputs-${expenses}`);
      assert.equal(quantity(f.holding, "iron"), expected, `${expenses}: eligible pending input must make the complete recipe executable`);
      assert.equal(supplier.pendingQty, 0);
      assert.equal(quantity(f.holding, "stone"), 0);
    }
    {
      const f = fixture();
      f.building.productionLines.splice(1);
      Object.assign(f.building.productionLines[0], { resourceId: "iron", expenses: "Special ore 1" });
      const wrong = addSupplier(f, { resourceId: "custom", resource: "Other ore" });
      const right = addSupplier(f, { resourceId: "custom", resource: "Special ore" });
      await run(f, "custom-input");
      assert.equal(quantity(f.holding, "iron"), 2, "Custom ingredients keep their name during collection");
      assert.equal(wrong.pendingQty, 2, "Collecting one custom ingredient must not spend QD on a different resource");
      assert.equal(right.pendingQty, 0);
    }
  });
}

export async function checkHybridProductionGoalEstimates() {
  return withRuntime(async () => {
    const f = fixture({ goal: 5, normalQd: 18 });
    f.building.productionLines.splice(1);
    const line = f.building.productionLines[0];
    Object.assign(line, { outputQty: 10, workQd: 10, batchCapacity: 3, batchStartQty: 3 });
    const estimate = workforceProductionGoalState(f.building, "production:main", 5);
    assert.equal(estimate.effectiveNeed, 3, "A capacity of three cannot start the last two units below a three-unit threshold");
    assert.match(estimate.warning, /2 ЕД.*3 ЕД/);
    await run(f, "capacity-goal-estimate");
    assert.equal(quantity(f.holding, "wood"), 3);

    Object.assign(line, { active: true, outputQty: 3, workQd: 2, batchCapacity: 2, batchStartQty: 1 });
    const rounded = workforceProductionGoalState(f.building, "production:main", 3);
    assert.equal(rounded.effectiveNeed, 2.0001, "Each partial batch rounds its work target up to a whole work unit");
    line.batchStartQty = 3;
    const impossible = workforceProductionGoalState(f.building, "production:main", 3);
    assert.equal(impossible.effectiveNeed, 0);
    assert.match(impossible.warning, /Максимальная загрузка 2 ЕД.*порога запуска 3 ЕД/);
  });
}

async function checkHybridFundedProductionReload() {
  return withRuntime(async () => {
    const f = fixture({ normalQd: 18 });
    delete f.building.productionLines;
    f.building.production = {
      version: 2,
      operations: [{
        id: "main",
        kind: "craft",
        enabled: true,
        visibility: "public",
        finance: { dailyRateCopper: 12, operatingUpkeepCopper: 0 },
        recipe: {
          outputs: [{ resourceId: "wood", qty: 10 }],
          inputs: [{ resourceId: "stone", qty: 2 }],
          workQdTotal: 30
        },
        runLimit: 1
      }]
    };
    f.person.workAllocations = [{ id: "w-0", sourceId: "workshop", functionId: "craft:main", normalQd: 18, overtimeQd: 0 }];
    f.holding.storage.resources.push({ id: "inputs", resourceId: "stone", qty: 6, roomId: "outdoors" });
    const holding = mergeHoldingDefaults(f.holding);
    const opOf = (state) => state.buildings.list[0].production.operations[0];
    await runTendayCycleV74({ holdings: [holding], catalog: {} }, holding, { operationId: "funded-before-reload", rationUnitsPerResident: 0 });
    const partial = opOf(holding);
    assert.equal(partial.activeBatches.length, 1);
    assert.equal(partial.activeBatches[0].workQdDone, 18);
    assert.equal(quantity(holding, "wood"), 0);
    assert.equal(quantity(holding, "stone"), 4, "First tenday deducts one recipe's inputs");
    assert.equal(holding.storage.moneyCopper, 9892);

    const reloaded = mergeHoldingDefaults(JSON.parse(JSON.stringify(holding)));
    assert.equal(validateHoldingWorkAllocations(reloaded).ok, true);
    assert.deepEqual(reloaded.people.list[0].workAllocations, holding.people.list[0].workAllocations);
    assert.deepEqual(opOf(reloaded).activeBatches[0].inputReceipt, partial.activeBatches[0].inputReceipt, "Reload keeps the paid inputs and timing");
    assert.equal(opOf(reloaded).activeBatches[0].workQdDone, partial.activeBatches[0].workQdDone);
    reloaded.gm.calendaria.lastQd = 40;
    await runTendayCycleV74({ holdings: [reloaded], catalog: {} }, reloaded, { operationId: "funded-after-reload", rationUnitsPerResident: 0 });
    assert.equal(quantity(reloaded, "wood"), 10, "The next tenday completes the funded batch after reload");
    assert.equal(quantity(reloaded, "stone"), 4, "Completing the batch must not charge its inputs twice");
    assert.equal(opOf(reloaded).activeBatches.length, 0);
    assert.equal(reloaded.storage.moneyCopper, 9784, "Each tenday charges its allocated QD once across reload");
  });
}

export async function checkHybridProductionFormulaContext() {
  return withRuntime(async () => {
    const f = fixture({ count: 2 });
    f.building.productionLines.splice(1);
    Object.assign(f.building.productionLines[0], { outputQty: 3, workQd: 2, repeat: false,
      formula: "@base + @workers + @workqd + @eff + @cycles + @qd" });
    const contexts = [];
    f.harness._rollFormulaTotal = async function (formula, context) {
      contexts.push(context);
      const total = this._expectedFormulaTotal(formula, context);
      return { total, result: String(total) };
    };
    const report = await run(f, "formula-context");
    assert.equal(quantity(f.holding, "wood"), 10, "Formula context is shared by the whole funded batch");
    assert.equal(contexts.length, 1, "Formula is rolled once when opening the batch");
    assert.deepEqual(contexts[0], { eff: 1, workers: 2, cycles: 1, qd: 1, workqd: 2, base: 3 });
    assert.equal(report.formulas.length, 1);
  });
}

export async function checkHybridPeriodicProductionSources() {
  return withRuntime(async () => {
    let cases = 0;
    for (const source of ["time", "content"]) {
      for (const period of ["qd", "day", "tenday"]) for (const workQd of [1, 2]) for (const repeat of [true, false]) {
        const f = fixture();
        f.building.productionLines.splice(1);
        f.building.contents = [{ id: "herd", qty: 2 }];
        const line = f.building.productionLines[0];
        Object.assign(line, { source, period, workQd, repeat, contentId: "herd", outputQty: 3,
          requiresCollection: true, collectQd: 1, expenseMode: "unit", expenses: "iron 1" });
        f.holding.storage.resources = [{ id: "raw", resourceId: "iron", name: "Iron", roomId: "outdoors", qty: 1000 }];
        await run(f, `periodic-source-${cases++}`);
        const duration = workQd * (period === "qd" ? 1 : period === "day" ? 4 : 40);
        const cycles = repeat ? Math.floor(40 / duration) : Math.min(1, Math.floor(40 / duration));
        const output = cycles * 3 * (source === "content" ? 2 : 1);
        assert.equal(quantity(f.holding, "wood") + (line.pendingQty || 0), output, `${source}/${period}/${workQd}/${repeat}: output follows the source clock`);
        const fundedOutput = productionBatchStates(line).reduce((sum, batch) => sum + batch.workReservedOutputQty, 0);
        assert.equal(1000 - quantity(f.holding, "iron"), output + fundedOutput, "Only emitted or started batches reserve raw inputs");
        if (source === "content") assert.equal(fundedOutput, 0, "Content harvesting has no invented work phase");
        if (!repeat && cycles) assert.equal(line.active, false);
      }
    }
    return { periodicCases: cases };
  });
}

export async function checkHybridCatalogRecipes() {
  return withRuntime(async () => {
    let cases = 0;
    for (const template of DEFAULT_BUILDING_TEMPLATES) for (const recipe of template.productionLines ?? []) {
      const f = fixture();
      f.building.productionLines = [{ ...structuredClone(recipe), active: true }];
      f.building.wageDailyCopper = 12;
      f.person.workAllocations[0].functionId = `production:${recipe.id}`;
      f.holding.storage.resources = allResourceDefs().filter((resource) => !resource.isMoney).map((resource, index) => ({
        id: `raw-${index}`, resourceId: resource.id, name: resource.label, roomId: "outdoors", qty: 10000
      }));
      f.holding.storage.moneyCopper = 1000000;
      f.harness._lineSeasonAllowed = () => true;
      await run(f, `catalog-recipe-${cases++}`);
      const workQd = f.building.serviceState?.workedQdByFunction?.[`production:${recipe.id}`] ?? 0;
      assert.ok(workQd > 0 && workQd <= DEFAULT_NORMAL_LABOR_QD, `${template.id}/${recipe.id}: a funded shipped recipe must use its labor allocation`);
    }
    return { catalogRecipeCases: cases };
  });
}

export async function checkHybridProductionFoodProjection() {
  return withRuntime(async () => {
    for (const funded of [true, false]) {
      const f = fixture({ goal: null, normalQd: 3 });
      delete f.building.productionLines;
      f.building.production = {
        version: 2,
        operations: [{
          id: "main",
          kind: "craft",
          enabled: true,
          visibility: "public",
          finance: { dailyRateCopper: 12, operatingUpkeepCopper: 0 },
          recipe: { outputs: [{ resourceId: "food-dairy", qty: 1 }], workQdTotal: 1 }
        }]
      };
      f.holding.buildings.list.push({
        id: "cellar", name: "Cellar", constructionStatus: "built", lifecycle: "active", condition: "intact", status: "Построено",
        functions: { storage: true }, storage: { capacity: 100, shelfLifeMultiplier: 2, autoReceive: true },
        production: { version: 2, operations: [] }
      });
      f.person.workAllocations = [{ id: "w-0", sourceId: "workshop", functionId: "craft:main", normalQd: 3, overtimeQd: 0 }];
      if (!funded) f.holding.storage.moneyCopper = 0;
      SkyholdData.view = () => ({ holdings: [f.holding], catalog: {} });
      const before = structuredClone(f.holding);
      const projection = await f.harness._projectTendayFood(f.holding);
      assert.deepEqual(f.holding, before, "Readiness projection must leave the source and finance untouched");
      const executed = await runTendayCycleV74({ holdings: [f.holding], catalog: {} }, f.holding, {
        operationId: `food-projection-${funded}`
      });
      const expected = funded ? 3 : 0;
      assert.equal(executed.report.food.availableBeforeConsumption, expected);
      assert.equal(projection.available, expected, `${funded}: forecast uses the same labor plan and funding gate as execution`);
    }
  });
}

export async function checkHybridProductionMatrix() {
  return withRuntime(async () => {
    let cases = 0;
    for (const efficiency of [0.5, 1, 2.25]) {
      for (const capacity of [0, 5]) for (const waitDays of [0, 0.5, 20]) for (const goal of [null, 5]) {
        const f = fixture({ goal, count: 2 });
        f.building.productionLines.splice(1);
        const line = f.building.productionLines[0];
        Object.assign(line, { outputQty: 3, workQd: 2, batchCapacity: capacity, batchStartQty: 1,
          waitDays, expenseMode: "unit", expenses: "iron 1" });
        f.holding.storage.resources = [{ id: "raw", resourceId: "iron", name: "Iron", roomId: "outdoors", qty: 1000 }];
        f.harness._personBuildingEfficiency = () => efficiency;
        await run(f, `matrix-${cases++}`);
        const actualProductionQd = f.building.serviceState?.workedQdByFunction?.["production:main"] ?? 0;
        const batches = productionBatchStates(line);
        const fundedOutput = batches.reduce((sum, batch) => sum + batch.workReservedOutputQty, 0);
        const committedOutput = quantity(f.holding, "wood") + (line.pendingQty || 0) + fundedOutput;
        assert.equal(1000 - quantity(f.holding, "iron"), committedOutput, "Every emitted or funded output has exactly one unit of reserved raw material");
        assert.ok(actualProductionQd >= 0 && actualProductionQd <= 36, "Two workers cannot spend more than their total funded QD (36)");
        if (goal !== null) assert.ok(committedOutput <= goal, "A shared preparation goal must not multiply with workers or efficiency");
        if (capacity) assert.ok(productionOccupiedQty(line) <= capacity, "Working and waiting batches share equipment capacity");
        for (const batch of batches) assert.equal(validProductionTiming(productionTiming(batch)), true);
        if (productionTiming(line)?.phase === "work") assert.ok(line.workProgressUnits < productionTiming(line).workTargetUnits);
        if (!waitDays && goal === null && !capacity) assert.equal(quantity(f.holding, "wood"), Math.floor(36 * efficiency / 2) * 3,
          "Unconstrained labor throughput follows effective QD, not the count of assigned residents");
      }
    }
    return { matrixCases: cases };
  });
}

export async function checkHybridProductionLines() {
  await checkHybridProductionCollection();
  await checkHybridProductionInputs();
  await checkHybridFundedProductionReload();
  await checkHybridProductionFoodProjection();
  await checkHybridProductionGoalEstimates();
  await checkHybridProductionFormulaContext();
  return { ...await checkHybridProductionMatrix(), ...await checkHybridPeriodicProductionSources(), ...await checkHybridCatalogRecipes() };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  console.log(JSON.stringify(await checkHybridProductionLines()));
}
