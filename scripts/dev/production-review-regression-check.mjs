import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
// These existing-world recipe and service regressions keep their pre-transition labor contracts.
// Hybrid staff/QD behavior is exercised separately by the hybrid-labor suite.
import { DEFAULT_BUILDING_TEMPLATES } from "../data/building-templates.js";
import { DEFAULT_SKYHOLD_DATA } from "../data/defaults/default-skyhold-data.js";
import { mergeHoldingDefaults } from "../data/normalizers.js";
import { SkyholdData } from "../data/store.js";
import { SkyholdWorkflowService } from "../workflows/skyhold-workflow-service.js";
import { resourceBasePriceCopper, resourceDef } from "../core/resources.js";
import { inferBuildingSpecialKind } from "../core/building-specials.js";
import { workerBackgroundGroupMembers } from "../engines/workers/building-qualification.js";
import { cancelProductionBatch } from "../engines/economy/production-cancellation.js";
import { productionBatchLife } from "../engines/economy/production-batch-life.js";
import { beginPerishableStoragePeriod, expireProductionIngredients, finishPerishableStoragePeriod } from "../engines/economy/perishable-storage.js";
import { addResourceBatches, setResourceBatchPeriodStep, takeResourceBatches } from "../core/resource-batches.js";
import { productionLineEconomics } from "../engines/economy/production-economics.js";
import { planBuildingCatalogMigration } from "../workflows/buildings/catalog-migration.js";
import { prepareSingleTendayV74 } from "../engines/production/tenday-v74.js";
import { checkProductionHerdBalance } from "./production-herd-balance-check.mjs";
import { prepareResourceCatalogEditor } from "../data/resources/resource-editor.js";

const quantity = (holding, id) => holding.storage.resources.filter((row) => row.resourceId === id).reduce((sum, row) => sum + row.qty, 0);
const report = () => ({ periodQd: 40, periodLabel: "проверка", produced: [], consumed: [], skipped: [], income: [], formulas: [], work: [], ledger: [], treasury: { spent: 0, deficit: 0, lines: [] } });
const craftOps = (building) => (building?.production?.operations ?? []).filter((op) => op.kind === "craft");
const craftLineView = (op) => ({
  id: op.id,
  active: op.enabled !== false,
  source: "workers",
  resourceId: op.recipe?.outputs?.[0]?.resourceId ?? "",
  outputQty: op.recipe?.outputs?.[0]?.qty ?? 0,
  workQd: op.recipe?.workQdTotal ?? 1,
  expenses: [...(op.recipe?.inputs ?? []), ...(op.recipe?.fuel ?? [])]
    .map((cost) => `${cost.resourceId} ${cost.qty}`).join(", "),
  wageDailyCopper: op.finance?.dailyRateCopper ?? 0
});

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
  const uniqueIds = [...new Set(inputs.map((cost) => cost.resourceId))];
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

    const expired = fixture("cheesery", "line-2-aged-cheese");
    const expiredLine = { resourceId: "aged-cheese", active: true, workInputsReserved: true,
      workReservedInputs: { version: 1, openedAtQd: 0, processingShelfLifeQd: 120, entries: [] } };
    expired.gm.calendaria.lastQd = 960;
    assert.equal(cancelProductionBatch(expired, expiredLine, {}).expired, true);
    assert.equal(productionBatchLife(expired, { ...expiredLine, resourceId: "wood", workInputsReserved: true }).expired, false);

    const processing = { resourceId: "aged-cheese", active: true, workInputsReserved: true,
      workReservedInputs: { version: 1, openedAtQd: 0, processingShelfLifeQd: 120, entries: [
        { kind: "resource", qty: 2, resource: { resourceId: "milk" }, batches: [{ id: "raw", ageQd: 40, qty: 2 }] }
      ] } };
    const processingHolding = { gm: { calendaria: { lastQd: 40 } } };
    assert.equal(productionBatchLife(processingHolding, processing).expired, false, "Working cheese has its own deadline, not raw-milk shelf life");
    assert.equal(cancelProductionBatch(processingHolding, processing).discardedQty, 2, "Cancellation cannot restore spoiled raw milk");
    const resin = { resourceId: "wood", active: true, workInputsReserved: true,
      workReservedInputs: { version: 1, openedAtQd: 0, entries: [{
        kind: "resource", qty: 2, resource: { resourceId: "custom", name: "Смола", categoryTag: "luxury", shelfLifeQd: 8 },
        batches: [{ id: "raw-resin", ageQd: 8, qty: 2 }]
      }] } };
    assert.equal(cancelProductionBatch(processingHolding, resin, { addResource: assert.fail }).discardedQty, 2,
      "an explicit deadline also applies to non-food ingredients");
    const freshRefunds = [];
    const fresh = { resourceId: "food-dairy", workInputsReserved: true, workReservedInputs: { version: 1, openedAtQd: 40, entries: [
      { kind: "resource", qty: 2, resource: { resourceId: "milk" }, batches: [{ id: "fresh", ageQd: 1, qty: 2 }] }
    ] } };
    assert.equal(cancelProductionBatch(processingHolding, fresh, { addResource: (_holding, row, qty) => freshRefunds.push({ row, qty }) }).ok, true);
    assert.equal(freshRefunds[0].row.batches[0].ageQd, 1, "Fresh cancellation preserves raw ingredient age");
    const malformed = { resourceId: "food-dairy", workInputsReserved: true, workReservedInputs: { version: 1, openedAtQd: 40, entries: [
      { kind: "resource", qty: 3, resource: { resourceId: "milk" }, batches: [{ id: "partial", ageQd: 1, qty: 1 }] }
    ] } };
    assert.throws(() => cancelProductionBatch(processingHolding, malformed), /receipt is incomplete/, "Spoilage handling cannot conceal an incomplete refund receipt");

    const stock = { storage: { resources: [{ id: "milk", resourceId: "milk", qty: 0, batches: [] }] } };
    const milk = stock.storage.resources[0];
    beginPerishableStoragePeriod(stock);
    setResourceBatchPeriodStep(stock, 3);
    addResourceBatches(milk, { qty: 2 }, { holding: stock });
    setResourceBatchPeriodStep(stock, 7);
    addResourceBatches(milk, { qty: 3 }, { holding: stock });
    expireProductionIngredients(stock, 12, report());
    assert.equal(milk.qty, 3, "Day-one milk expires before later shifts, day-two milk remains usable");
    finishPerishableStoragePeriod({ holding: stock, elapsedQd: 12 });
    assert.equal(milk.batches[0].ageQd, 4, "Daily output ages from its production day exactly once");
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

    const shortShift = fixture("cannery", "line-1-preserved-meat");
    const specialists = shortShift.people.list.filter((person) => person.background);
    assert.equal(specialists.length, 2);
    for (const person of specialists) person.workAllocations[0].normalQd = 2;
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
    assert.ok(normalizedChain.storage.resources.filter((row) => row.resourceId === "milk").every((row) => row.batches.every((batch) => batch.ageQd < 8)));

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
    assert.equal(app._buildingMoraleSummary(innHall).total, 15, "Confirmed service:inn-host QD supplies inn hall morale");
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
    const feed = craftLineView(craftOps(mill).find((row) => row.recipe?.outputs?.[0]?.resourceId === "animal-feed"));
    const margin = feed.outputQty * resourceBasePriceCopper("animal-feed") - 6 * resourceBasePriceCopper("grain") - feed.workQd * mill.wageDailyCopper / 2;
    assert.ok(20 / feed.workQd * margin - (mill.baseUpkeepMonthlyCopper + mill.operatingUpkeepMonthlyCopper) / 3 > 0,
      "One ordinary feed worker covers materials, wages, and mill overhead");

    const bakery = DEFAULT_BUILDING_TEMPLATES.find((row) => row.id === "bakery");
    const bread = craftLineView(craftOps(bakery)[0]);
    const base = productionLineEconomics(bread, bakery);
    const sale = productionLineEconomics(bread, bakery, { channel: "ordinary" });
    assert.ok(base.marginMin > 0 && sale.marginMin < 0, "Preview distinguishes recipe margin from ordinary-seller losses");
    assert.equal(productionLineEconomics(bread, bakery, { channel: "seller", sellerEfficiency: 2 }).revenue, base.revenue);
    assert.equal(productionLineEconomics(bread, bakery, { channel: "contract", unitPrice: 7 }).revenue, bread.outputQty * 7);
    assert.equal(productionLineEconomics({ ...bread, formula: "1d6" }, bakery).available, false);
    const protein = productionLineEconomics({ ...bread, expenses: "Белковое сырьё 2" }, bakery);
    assert.ok(protein.available && protein.inputMax > protein.inputMin, "Material groups expose a real price range");

    for (const building of DEFAULT_BUILDING_TEMPLATES) for (const op of craftOps(building)) {
      const line = craftLineView(op);
      const result = productionLineEconomics(line, building);
      assert.ok(result.available, `${building.id}/${line.id}: all shipped v74 recipes have priced inputs`);
      if (building.id !== "greenhouse-complex") assert.ok(result.marginMin >= 0, `${building.id}/${line.id}: covers raw inputs and ordinary production labor at base prices`);
    }
    assert.throws(() => planBuildingCatalogMigration({ currentData: { meta: { templateCatalogVersion: 21 }, holdings: [] }, operationId: "retired-check", replaceCatalog: true }),
      { code: "catalog-migration-retired" }, "legacy catalog migration remains retired in v74");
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
