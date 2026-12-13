import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createEconomyHarness, makeHolding } from "./economy-characterization-check.mjs";
import { DEFAULT_NORMAL_LABOR_QD } from "../data/labor-budget.js";
import { mergeHoldingDefaults } from "../data/normalizers.js";
import { runTendayCycleV74 } from "../engines/production/tenday-v74.js";
import { SkyholdData } from "../data/store.js";
import { validateHoldingWorkAllocations } from "../data/work-allocations.js";
import { DEFAULT_BUILDING_TEMPLATES } from "../data/building-templates.js";
import { allResourceDefs } from "../core/resources.js";

const quantity = (holding, resourceId) => (holding.storage.resources ?? [])
  .filter((row) => row.resourceId === resourceId).reduce((sum, row) => sum + row.qty, 0);

function fixture({ normalQd = DEFAULT_NORMAL_LABOR_QD } = {}) {
  const holding = makeHolding();
  holding.id = "labor-prod";
  holding.storage.moneyCopper = 10000;
  holding.people.list = [{
    id: "worker-0", name: "Worker 0", age: 30,
    workAssignment: "",
    workAllocations: [{ id: "w-0", sourceId: "workshop", functionId: "craft:main", normalQd, overtimeQd: 0 }]
  }];
  holding.buildings.list = [{
    id: "workshop", name: "Workshop", constructionStatus: "built", lifecycle: "active", condition: "intact", status: "Построено",
    labor: { version: 2, capacityQd: 360 }, wageDailyCopper: 12,
    functions: { production: true },
    production: { version: 2, operations: [] }
  }];
  const harness = createEconomyHarness();
  return { holding, harness, building: holding.buildings.list[0], person: holding.people.list[0] };
}

async function withRuntime(check) {
  const previous = { game: globalThis.game, view: SkyholdData.view };
  globalThis.game = { settings: { get: () => undefined } };
  try { return await check(); }
  finally { globalThis.game = previous.game; SkyholdData.view = previous.view; }
}

async function checkHybridFundedProductionReload() {
  return withRuntime(async () => {
    const f = fixture({ normalQd: 18 });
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

export async function checkHybridCatalogRecipes() {
  return withRuntime(async () => {
    let cases = 0;
    const stock = allResourceDefs().filter((resource) => !resource.isMoney).map((resource, index) => ({
      id: `raw-${index}`, resourceId: resource.id, name: resource.label, roomId: "outdoors", qty: 10000
    }));
    for (const template of DEFAULT_BUILDING_TEMPLATES) {
      for (const op of (template.production?.operations ?? []).filter((row) => row.kind === "craft")) {
        const f = fixture();
        const clonedOp = structuredClone(op);
        clonedOp.enabled = true;
        clonedOp.finance = { ...(clonedOp.finance ?? {}), dailyRateCopper: clonedOp.finance?.dailyRateCopper || 12 };
        f.building.production = { version: 2, operations: [clonedOp] };
        f.person.workAllocations = [{ id: "w-0", sourceId: "workshop", functionId: `craft:${op.id}`, normalQd: DEFAULT_NORMAL_LABOR_QD, overtimeQd: 0 }];
        f.holding.storage.resources = structuredClone(stock);
        f.holding.storage.moneyCopper = 1000000;
        const holding = mergeHoldingDefaults(f.holding);
        const result = await runTendayCycleV74({ holdings: [holding], catalog: { resources: [] } }, holding, {
          operationId: `catalog-recipe-${cases++}`, rationUnitsPerResident: 0
        });
        assert.equal(result.ok, true);
        const opReport = result.report.production.operations.find((row) => row.operationId === op.id);
        assert.ok(opReport.workQd > 0 && opReport.workQd <= DEFAULT_NORMAL_LABOR_QD,
          `${template.id}/${op.id}: a funded shipped v74 craft recipe must use its labor allocation`);
      }
    }
    return { catalogRecipeCases: cases };
  });
}

export async function checkHybridProductionFoodProjection() {
  return withRuntime(async () => {
    for (const funded of [true, false]) {
      const f = fixture({ normalQd: 3 });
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

export async function checkHybridProductionLines() {
  await checkHybridFundedProductionReload();
  await checkHybridProductionFoodProjection();
  return checkHybridCatalogRecipes();
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  console.log(JSON.stringify(await checkHybridProductionLines()));
}
