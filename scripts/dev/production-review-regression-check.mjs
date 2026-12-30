import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULT_BUILDING_TEMPLATES } from "../data/building-templates.js";
import { DEFAULT_SKYHOLD_DATA } from "../data/defaults/default-skyhold-data.js";
import { mergeHoldingDefaults } from "../data/normalizers.js";
import { SkyholdData } from "../data/store.js";
import { SkyholdWorkflowService } from "../workflows/skyhold-workflow-service.js";
import { cheapestResourceForGroup, resourceBasePriceCopper, resourceDef } from "../core/resources.js";
import { inferBuildingSpecialKind } from "../core/building-specials.js";
import { workerBackgroundGroupMembers } from "../engines/workers/building-qualification.js";
import { beginPerishableStoragePeriod, finishPerishableStoragePeriod } from "../engines/economy/perishable-storage.js";
import { addResourceBatches, setResourceBatchPeriodStep, takeResourceBatches } from "../core/resource-batches.js";
import { cancelCraftBatch, reserveProductionInputs, stepCraftOperation } from "../engines/production/craft.js";
import { storeProductionOutput } from "../engines/production/storage.js";
import { prepareSingleTendayV74 } from "../engines/production/tenday-v74.js";
import { checkProductionHerdBalance } from "./production-herd-balance-check.mjs";
import { prepareResourceCatalogEditor } from "../data/resources/resource-editor.js";

const quantity = (holding, id) => holding.storage.resources.filter((row) => row.resourceId === id).reduce((sum, row) => sum + row.qty, 0);
const report = () => ({ periodQd: 40, periodLabel: "проверка", produced: [], consumed: [], skipped: [], income: [], formulas: [], work: [], ledger: [], treasury: { spent: 0, deficit: 0, lines: [] } });
const craftOps = (building) => (building?.production?.operations ?? []).filter((op) => op.kind === "craft");

function resolvedCostPrice(resourceId) {
  if (String(resourceId ?? "").startsWith("group:")) {
    return cheapestResourceForGroup(resourceId)?.basePriceCopper ?? 0;
  }
  return resourceBasePriceCopper(resourceId);
}

function craftMarginCopper(op, building) {
  const output = op.recipe?.outputs?.[0];
  const revenue = (output?.qty ?? 0) * resourceBasePriceCopper(output?.resourceId ?? "");
  const allCosts = [...(op.recipe?.inputs ?? []), ...(op.recipe?.fuel ?? [])];
  for (const cost of allCosts) {
    if (!Number.isFinite(resolvedCostPrice(cost.resourceId)) || resolvedCostPrice(cost.resourceId) <= 0) {
      return { available: false, marginMin: 0 };
    }
  }
  const fuelRows = op.recipe?.fuel ?? [];
  const fuelCost = op.recipe?.fuelMode === "or" && fuelRows.length > 1
    ? (fuelRows[0].qty ?? 0) * resolvedCostPrice(fuelRows[0].resourceId)
    : fuelRows.reduce((sum, cost) => sum + (cost.qty ?? 0) * resolvedCostPrice(cost.resourceId), 0);
  const inputCost = (op.recipe?.inputs ?? []).reduce((sum, cost) => sum + (cost.qty ?? 0) * resolvedCostPrice(cost.resourceId), 0) + fuelCost;
  const dailyRate = op.finance?.dailyRateCopper ?? building.wageDailyCopper ?? 0;
  const laborCost = ((op.recipe?.workQdTotal ?? 1) * dailyRate) / 2;
  return { available: true, marginMin: revenue - inputCost - laborCost };
}

function fixture(id, opId) {
  const building = structuredClone(DEFAULT_BUILDING_TEMPLATES.find((row) => row.id === id));
  assert.ok(building, id);
  Object.assign(building, { templateId: id, id: "building", constructionStatus: "built", lifecycle: "active", condition: "intact", buildProgress: building.buildTarget });
  for (const op of building.production.operations) {
    if (op.kind === "craft") op.enabled = op.id === opId;
  }
  const op = building.production.operations.find((row) => row.id === opId);
  assert.ok(op, `${id}/${opId}`);
  const backgrounds = (building.workerProfile?.composition ?? []).flatMap((row) => Array.from({ length: row.count }, () => workerBackgroundGroupMembers(row.group)[0]));
  const people = Array.from({ length: Math.max(building.workersMin || 0, backgrounds.length, 1) }, (_, index) => ({
    id: `worker-${index}`, name: `Работник ${index}`, age: 30, attributes: { strength: 5, agility: 5, wits: 5, empathy: 5 },
    background: backgrounds[index] ?? "", traits: ["Храбрец"],
    workAllocations: [{ id: `work-${index}`, sourceId: "building", functionId: `${op.kind}:${op.id}`, normalQd: 18, overtimeQd: 0 }]
  }));
  const inputs = [...(op.recipe?.inputs ?? []), ...(op.recipe?.fuel ?? [])];
  const uniqueIds = [...new Set(inputs.map((cost) => (
    String(cost.resourceId ?? "").startsWith("group:")
      ? (cheapestResourceForGroup(cost.resourceId)?.id ?? cost.resourceId)
      : cost.resourceId
  )))];
  const holding = mergeHoldingDefaults({ id: "production-review", people: { list: people }, buildings: { list: [building] },
    storage: { moneyCopper: 10_000_000, resources: uniqueIds.map((resourceId) => ({
      id: resourceId, resourceId, qty: 10_000, roomId: "outdoors", batches: [{ id: `raw-${resourceId}`, qty: 10_000, ageQd: 0 }]
    })) } });
  SkyholdData.view = () => ({ ...DEFAULT_SKYHOLD_DATA, holdings: [holding] });
  return holding;
}

async function runV74(holding, { operationId = "production-review", seasonId = "summer", seasonKey = "1:summer" } = {}) {
  const result = await prepareSingleTendayV74({
    data: { holdings: [holding], catalog: { resources: [] } },
    holdingId: holding.id,
    operationId,
    preparedAt: "2026-10-11"
  }, {
    seasonForStep: () => ({ seasonId, seasonKey })
  });
  assert.equal(result.ok, true, result.message || "v74 tenday must succeed");
  Object.assign(holding, result.preparedHolding);
  return result;
}

export async function checkProductionReview() {
  const previousGame = globalThis.game;
  const previousView = SkyholdData.view;
  globalThis.game = { user: { id: "test-gm", isGM: true }, settings: { get: () => undefined }, modules: new Map(), i18n: { localize: (key) => key } };
  try {
    const app = new SkyholdWorkflowService();
    assert.equal(inferBuildingSpecialKind({ id: "custom-craft", name: "Медицинская мастерская", notes: "Для лечения больных" }), "");
    assert.equal(inferBuildingSpecialKind({ special: { kind: "medical" } }), "medical");
    assert.equal(inferBuildingSpecialKind({ templateId: "hospital" }), "medical");
    for (const op of craftOps(DEFAULT_BUILDING_TEMPLATES.find((row) => row.id === "apothecary"))) {
      const holding = fixture("apothecary", op.id);
      await runV74(holding, { operationId: `apothecary-${op.id}` });
      assert.ok(quantity(holding, op.recipe.outputs[0].resourceId) > 0, `Pharmacy produces ${op.recipe.outputs[0].resourceId}`);
    }

    // v74 craft batch cancellation: spoiled inputs are discarded, fresh inputs preserve their exact age.
    {
      const recipe = { outputs: [{ resourceId: "aged-cheese", qty: 1 }], inputs: [{ resourceId: "milk", qty: 2 }], fuel: [], workQdTotal: 4, agingQd: 40, shelfLifeQd: 120 };
      const op = { id: "cheese", kind: "craft", enabled: true, visibility: "public", recipe, activeBatches: [] };
      const spoiledHolding = {
        gm: { calendaria: { lastQd: 0 } }, buildings: { list: [] },
        storage: { resources: [{ id: "milk-row", resourceId: "milk", roomId: "outdoors", qty: 2, batches: [{ id: "raw", qty: 2, ageQd: 0 }] }] }
      };
      const started = stepCraftOperation(spoiledHolding, { id: "b" }, op, { currentQd: 1, workQd: 1, funded: true, reservationQd: 0 });
      assert.equal(started.started.length, 1);
      const batchId = started.operation.activeBatches[0].batchId;
      const spoiledResult = cancelCraftBatch(spoiledHolding, started.operation, batchId, { currentQd: 40 }, { storeOutput: storeProductionOutput });
      assert.equal(spoiledResult.ok, true);
      assert.equal(spoiledResult.refunds.length, 0, "Cancellation cannot restore spoiled raw milk");
      assert.equal(spoiledResult.discardedQty, 2);

      const freshHolding = {
        gm: { calendaria: { lastQd: 40 } }, buildings: { list: [] },
        storage: { resources: [{ id: "milk-row", resourceId: "milk", roomId: "outdoors", qty: 2, batches: [{ id: "fresh", qty: 2, ageQd: 1 }] }] }
      };
      const freshStarted = stepCraftOperation(freshHolding, { id: "b" }, op, { currentQd: 41, workQd: 1, funded: true, reservationQd: 40 });
      const freshBatchId = freshStarted.operation.activeBatches[0].batchId;
      const freshResult = cancelCraftBatch(freshHolding, freshStarted.operation, freshBatchId, { currentQd: 40 }, { storeOutput: storeProductionOutput });
      assert.equal(freshResult.ok, true);
      assert.equal(freshResult.refunds.length, 1);
      const restoredMilk = freshResult.holding.storage.resources.find((row) => row.resourceId === "milk" && row.qty > 0);
      assert.equal(restoredMilk?.batches?.[0]?.ageQd, 1, "Fresh cancellation preserves raw ingredient age");
      assert.equal(freshResult.operation.activeBatches.length, 0);
    }

    const stock = { storage: { resources: [{ id: "milk", resourceId: "milk", qty: 0, batches: [] }] } };
    const milk = stock.storage.resources[0];
    beginPerishableStoragePeriod(stock);
    setResourceBatchPeriodStep(stock, 3);
    addResourceBatches(milk, { qty: 2 }, { holding: stock });
    setResourceBatchPeriodStep(stock, 7);
    addResourceBatches(milk, { qty: 3 }, { holding: stock });
    setResourceBatchPeriodStep(stock, 20);
    const reserveMilk = (qty) => reserveProductionInputs(stock, { inputs: [{ resourceId: "milk", qty }], fuel: [] });
    assert.ok(reserveMilk(3), "day-two milk is available before period close");
    assert.equal(reserveMilk(4), null, "day-one milk is already expired before period close");
    assert.equal(milk.qty, 5, "reservation checks do not consume stock");
    const losses = finishPerishableStoragePeriod({ holding: stock, elapsedQd: 20, report: report() });
    assert.equal(losses.expiredQty, 2);
    assert.equal(milk.qty, 3, "Day-one milk expires before later shifts, day-two milk remains usable");
    assert.equal(milk.batches[0].ageQd, 12, "Daily output ages from its production day exactly once");
    assert.ok(reserveMilk(3), "the next shift can reserve all day-two milk");
    assert.equal(reserveMilk(4), null, "the next shift cannot reserve expired day-one milk");
    milk.qty = 0;
    milk.batches = [];
    beginPerishableStoragePeriod(stock);
    setResourceBatchPeriodStep(stock, 3);
    addResourceBatches(milk, { qty: 1 }, { holding: stock, makeId: () => "z-older" });
    setResourceBatchPeriodStep(stock, 7);
    addResourceBatches(milk, { qty: 1 }, { holding: stock, makeId: () => "a-newer" });
    const taken = takeResourceBatches(milk, 1, { holding: stock });
    assert.equal(taken.batches[0].id, "z-older", "Daily FIFO follows production time, not equal stored ages or random IDs");
    assert.equal(taken.batches[0].ageQd, 0, "Virtual FIFO age must not be persisted early and then aged twice");
    finishPerishableStoragePeriod({ holding: stock, elapsedQd: 8 });

    const shortShift = fixture("cannery", "line-1-canned-meat");
    const specialists = shortShift.people.list.filter((person) => person.background);
    assert.equal(specialists.length, 2);
    for (const person of specialists) person.workAllocations[0].normalQd = 3;
    const fullShift = structuredClone(shortShift);
    for (const person of fullShift.people.list.filter((person) => person.background)) person.workAllocations[0].normalQd = 18;
    await runV74(shortShift, { operationId: "cannery-short" });
    await runV74(fullShift, { operationId: "cannery-full" });
    assert.ok(quantity(shortShift, "canned-protein") > 0, "A short shift still produces");
    assert.ok(quantity(fullShift, "canned-protein") > quantity(shortShift, "canned-protein"), "Longer shifts produce more canned protein");

    const chain = fixture("cheesery", "line-1-food-dairy");
    chain.storage.resources = chain.storage.resources.filter((row) => row.resourceId !== "milk");
    const pasture = structuredClone(DEFAULT_BUILDING_TEMPLATES.find((row) => row.id === "pasture"));
    Object.assign(pasture, { id: "pasture", templateId: "pasture", constructionStatus: "built", lifecycle: "active", condition: "intact", buildProgress: pasture.buildTarget });
    const herdOp = pasture.production.operations.find((op) => op.kind === "livestock");
    herdOp.herd = { ...herdOp.herd, adults: 12, breedingMales: 1 };
    herdOp.milk = true;
    chain.buildings.list.push(pasture);
    chain.people.list.push(
      { id: "herder", name: "Пастух", age: 30, attributes: { strength: 3, agility: 3, wits: 3, empathy: 3 },
        workAllocations: [{ id: "care", sourceId: "pasture", functionId: "livestock:herd", normalQd: 18, overtimeQd: 0 }] },
      { id: "milker", name: "Дояр", age: 30, attributes: { strength: 3, agility: 3, wits: 3, empathy: 3 },
        workAllocations: [{ id: "milk-care", sourceId: "pasture", functionId: "livestock:herd", normalQd: 18, overtimeQd: 0 }] }
    );
    const normalizedChain = mergeHoldingDefaults(chain);
    await runV74(normalizedChain, { operationId: "pasture-cheesery-chain", seasonId: "summer", seasonKey: "1:summer" });
    assert.ok(quantity(normalizedChain, "food-dairy") > 0, "Current period milk reaches the cheesery in v74");
    assert.ok(normalizedChain.storage.resources.filter((row) => row.resourceId === "milk").every((row) => row.batches.every((batch) => batch.ageQd < 16)));

    const inn = fixture("inn", "line-grain-porridge");
    await runV74(inn, { operationId: "inn-kitchen" });
    inn.gm.calendaria.lastQd = 40;
    assert.equal(app._buildingMoraleSummary(inn).total, 0, "Kitchen work alone cannot run the inn's hall without service:inn-host QD");
    const innHall = fixture("inn", "line-grain-porridge");
    innHall.people.list.push({ ...structuredClone(innHall.people.list[0]), id: "worker-1", name: "Работник 2" });
    for (const [index, person] of innHall.people.list.entries()) {
      person.workAllocations = [{ id: `hall-${index}`, sourceId: innHall.buildings.list[0].id, functionId: "service:inn-host", normalQd: 18, overtimeQd: 0 }];
    }
    await runV74(innHall, { operationId: "inn-hall" });
    innHall.gm.calendaria.lastQd = 40;
    assert.equal(app._buildingMoraleSummary(innHall).total, 6, "Confirmed service:inn-host QD supplies inn hall morale");
    innHall.buildings.list[0].lifecycle = "disabled";
    assert.equal(app._buildingMoraleSummary(innHall).total, 0, "Disabled inn cannot retain its previous social activity");
    innHall.buildings.list[0].lifecycle = "active";
    for (const person of innHall.people.list) person.workAllocations = [];
    assert.equal(app._buildingMoraleSummary(innHall).total, 0, "Unstaffed inn does not retain morale");

    assert.equal(resourceDef("food-vegetables").foodType, resourceDef("canned-vegetables").foodType);
    const override = { ...resourceDef("grain"), notes: "My campaign note" };
    for (const canEdit of [true, false]) {
      const editorRow = prepareResourceCatalogEditor([override], { canEdit }).rows.find((row) => row.id === "grain");
      assert.equal(editorRow.notes, override.notes, "Unit explanations never overwrite the GM's notes");
      assert.match(editorRow.unitExplanation, /Смысл 1 ЕД/);
    }
    const mill = DEFAULT_BUILDING_TEMPLATES.find((row) => row.id === "mill");
    const feedOp = craftOps(mill).find((row) => row.recipe?.outputs?.[0]?.resourceId === "animal-feed");
    const feedMargin = craftMarginCopper(feedOp, mill).marginMin;
    assert.ok(20 / feedOp.recipe.workQdTotal * feedMargin - (mill.baseUpkeepMonthlyCopper + mill.operatingUpkeepMonthlyCopper) / 3 > 0,
      "One ordinary feed worker covers materials, wages, and mill overhead");

    for (const building of DEFAULT_BUILDING_TEMPLATES) for (const op of craftOps(building)) {
      const result = craftMarginCopper(op, building);
      assert.ok(result.available, `${building.id}/${op.id}: all shipped v74 recipes have priced inputs`);
      if (building.id !== "greenhouse-complex") assert.ok(result.marginMin >= 0, `${building.id}/${op.id}: covers raw inputs and ordinary production labor at base prices`);
    }
    checkProductionHerdBalance();
  } finally {
    globalThis.game = previousGame;
    SkyholdData.view = previousView;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await checkProductionReview();
  console.log("FBL Skyhold production review regression checks passed.");
}
