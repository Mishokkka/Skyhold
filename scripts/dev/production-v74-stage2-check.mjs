import assert from "node:assert/strict";
import { DEFAULT_BUILDING_TEMPLATES, TEMPLATE_CATALOG_VERSION } from "../data/building-templates.js";
import { SKYHOLD_SCHEMA_VERSION } from "../data/schema-version.js";
import { BUILDING_CATALOG_V74, instantiateBuildingV74, LEGACY_BUILDING_FIELDS } from "../data/v74/building-catalog.js";
import { LAPUTA_IMPORT, RESTORATION_SETTLEMENT_PRESET, MAGNIFIC_PRESET } from "../data/v74/presets.js";
import { validateBuildingContentPackV74 } from "../data/v74/content-pack-validator.js";
import { describeBuildingWorkTargets } from "../engines/production/work-targets.js";
import { hasConfirmedWorkedFunction } from "../engines/production/building-queries.js";
import { planProductionLabor, buildProductionWorkSchedule } from "../engines/production/labor.js";
import { prepareTendaysV74 } from "../engines/production/tenday-v74.js";
import { projectTendayReportV74, projectPublicTendayChatV74, projectStorageLogV74 } from "../engines/production/projection.js";
import { planBuildingDemolitionV74 } from "../engines/production/demolition.js";
import { storeProductionOutput } from "../engines/production/storage.js";
import { normalizeAgricultureOperation, stepAgricultureOperation } from "../engines/production/agriculture.js";
import { forecastLivestockTenday } from "../engines/production/livestock.js";
import { advanceBuildingProject, buildingOperationalState, startBuildingRepair } from "../core/building-state.js";
import { constructionAttemptGate, constructionPeriodForHolding, resolveConstructionAttempt } from "../engines/economy/construction-stages.js";
import { planTransportChain } from "../engines/transport/planner.js";
import { bookTransportOrder } from "../engines/transport/runtime.js";
import { reserveProductionInputs, debitProductionInputs } from "../engines/production/craft.js";
import { applySettlementBattleDamage } from "../apps/mass-combat/damage.js";
import { applyRandomEventEffects } from "../engines/events/effect-executor.js";
import { traceFunctionQd } from "../engines/economy/building-service.js";
import { availableResourceRowQuantity, beginResourceBatchPeriod, cancelResourceBatchPeriod, setResourceBatchPeriodStep } from "../core/resource-batches.js";
import { stableDataHash } from "../data/storage-commit.js";
import { normalizeStorageRoomId } from "../engines/storage/capacity.js";
import { normalizeLivestockOperation, stepLivestockOperation } from "../engines/production/livestock.js";

const gm = { isGM: true }, player = { isGM: false };
const pack = (buildings) => ({ schema: "fbl-skyhold.content-pack", formatVersion: 1, id: "v74-test", content: { buildings } });
const solid = (id, operations = [], overrides = {}) => ({ id, name: id, lifecycle: "active", condition: "intact", visibility: "public",
  labor: { capacityQd: 100 }, functions: { production: true }, production: { version: 2, operations }, ...overrides });
const craft = (id, resourceId, inputs = [], recipe = {}, overrides = {}) => ({ id, kind: "craft", runLimit: null,
  recipe: { inputs, outputs: [{ resourceId, qty: 1 }], workQdTotal: 1, ...recipe }, ...overrides });
const stock = (resourceId, qty, overrides = {}) => ({ id: `row-${resourceId}`, resourceId, name: resourceId, roomId: "outdoors",
  qty, batches: [{ id: `lot-${resourceId}`, qty, ageQd: 0 }], ...overrides });
const worker = (id, sourceId, functionId, normalQd, options = {}) => ({ id, age: 30, name: id,
  workAllocations: [{ id: `${id}-task`, sourceId, functionId, normalQd, volunteer: true, ...options }] });
const holding = (buildings, people, resources = [], moneyCopper = 0) => ({ id: "test", name: "Fixture", visibility: "public",
  buildings: { list: buildings }, people: { list: people }, storage: { resources, moneyCopper }, gm: { calendaria: { lastQd: 0 } } });
const qty = (owner, id) => owner.storage.resources.filter((row) => row.resourceId === id).reduce((sum, row) => sum + row.qty, 0);
const run = (owner, qd = 40, deps, meta = {}) => prepareTendaysV74({ data: { holdings: [owner], meta }, holdingId: owner.id, qd, operationId: "test" }, deps);
const service = (id, extra = {}) => ({ id, kind: "service", minQd: 2, revenueMode: "fixed", fixedIncomeCopper: 3, ...extra });
const livestock = (id, extra = {}) => ({ id, kind: "livestock", speciesId: "goats", herd: { adults: 2 }, ...extra });
const constructionDependencies = {
  buildingOperationalState, advanceBuildingProject, constructionAttemptGate, constructionPeriodForHolding, resolveConstructionAttempt,
  safeNumber: (value, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback,
  constructionCrew: (_owner, id) => ({ id, count: 2, dice: 2, name: "Fixture crew" }), rollDice: () => [6, 1],
  planStorageCosts: (owner, costs) => ({ costs, ok: Boolean(reserveProductionInputs(owner, { inputs: costs, fuel: [] })) }),
  payStorageCosts: (owner, costs) => debitProductionInputs(reserveProductionInputs(owner, { inputs: costs, fuel: [] }).debits),
  appendLedger: (report, row) => report.ledger.push(row)
};
function assignFixtureCrew(owner, building) {
  owner.constructionCrews = [{ id: "crew", memberIds: ["builder-1", "builder-2"], leaderId: "foreman" }];
  owner.people.list.push({ id: "foreman", age: 30, traitsText: "Лидер", attributes: { wits: 4, empathy: 4 } },
    { id: "builder-1", age: 30 }, { id: "builder-2", age: 30 });
  building.constructionCrewId = "crew";
}

assert.equal(SKYHOLD_SCHEMA_VERSION, 73);
assert.equal(TEMPLATE_CATALOG_VERSION, 20);
assert.equal(BUILDING_CATALOG_V74.length, 126);
assert.deepEqual(BUILDING_CATALOG_V74.map((row) => row.id), DEFAULT_BUILDING_TEMPLATES.map((row) => row.id));
assert.equal(new Set(BUILDING_CATALOG_V74.map((row) => row.id)).size, 126);
for (const [index, template] of BUILDING_CATALOG_V74.entries()) {
  const original = DEFAULT_BUILDING_TEMPLATES[index];
  for (const field of ["requiredBuildingIds", "requiredAnyBuildingIds", "upgradesFromTemplateIds", "developmentStage", "primaryDev",
    "requirements", "materialCosts", "buildDifficulty", "workerProfile", "labor", "storage", "housing", "defense", "special"]) {
    assert.deepEqual(template[field], original[field], `${template.id}: ${field}`);
  }
  assert.ok(LEGACY_BUILDING_FIELDS.every((field) => !Object.hasOwn(template, field)));
  assert.ok(!template.img && /^fa-/.test(template.icon));
  const targets = describeBuildingWorkTargets(undefined, { ...template, lifecycle: "active" });
  assert.equal(targets.filter((target) => target.operationId).length, template.production.operations.length);
  const functions = targets.flatMap((target) => target.fulfillsFunctions);
  assert.equal(new Set(functions).size, functions.length);
}
for (const unique of ["fasti-shop", "laputa-excavated-crypt"]) {
  const template = BUILDING_CATALOG_V74.find((row) => row.id === unique);
  if (unique === "fasti-shop") assert.equal(template.special.kind, "fasti-shop");
  else assert.equal(template.functions.storage, true);
  assert.deepEqual(template.production.operations, []);
}
assert.ok(validateBuildingContentPackV74(pack(BUILDING_CATALOG_V74)).ok);
assert.match(validateBuildingContentPackV74(pack(DEFAULT_BUILDING_TEMPLATES.slice(0, 1))).errors[0], /устаревшие поля.*v74/);
assert.equal(validateBuildingContentPackV74(pack([solid("duplicates", [service("one", { fulfillsFunctions: ["income"] }),
  service("two", { fulfillsFunctions: ["income"] })])])).ok, false);
assert.equal(validateBuildingContentPackV74(pack([solid("bad", [livestock("one", { herd: { adults: 1, breedingMales: 2 } })])])).ok, false);
for (const preset of [LAPUTA_IMPORT.holding, RESTORATION_SETTLEMENT_PRESET, MAGNIFIC_PRESET]) {
  assert.ok(validateBuildingContentPackV74(pack(preset.buildings.list)).ok);
  assert.ok((await run(preset)).ok);
}
assert.equal(LAPUTA_IMPORT.holding.buildings.list.length, 12);
assert.ok(LAPUTA_IMPORT.holding.buildings.list.every((building) => building.lifecycle === "active"));

{
  const inn = instantiateBuildingV74("inn", { id: "inn-instance", lifecycle: "active" });
  const apothecary = instantiateBuildingV74("apothecary", { id: "apothecary-instance", lifecycle: "active" });
  assert.deepEqual([...new Set(inn.production.operations.map((op) => op.kind))], ["craft", "service"]);
  assert.deepEqual([...new Set(apothecary.production.operations.map((op) => op.kind))], ["craft", "service"]);
  const focus = apothecary.production.operations[0];
  apothecary.production.operations[1].visibility = "gm";
  const fixture = holding([inn, apothecary], [worker("apothecary", apothecary.id, `craft:${focus.id}`, 1),
    worker("pharmacist", apothecary.id, `craft:${apothecary.production.operations[1].id}`, 4)],
  [stock("herbs", 20), stock("cloth", 10), stock("chemicals-complex", 10)], 1000);
  fixture.workforcePlan = { productionGoals: [{ sourceId: apothecary.id, functionId: `craft:${focus.id}`, preparedUnits: 9 }] };
  const before = structuredClone(fixture);
  assert.equal(planProductionLabor(fixture, { user: player }).targets.find((row) => row.functionId === `craft:${focus.id}`).preparedUnits, 9);
  const first = await run(fixture);
  const two = await run(fixture, 80);
  assert.deepEqual(fixture, before);
  assert.deepEqual(two.report.production.periods[0], first.report.production);
  assert.equal(two.clock.after, 80);
  assert.equal(qty(two.preparedHolding, "medical-supplies"), 2);
  assert.equal(qty(two.preparedHolding, "medicines"), 2);
  const publicLog = projectStorageLogV74(two.preparedHolding, player);
  assert.ok(publicLog.length > 0);
  assert.ok(publicLog.every((row) => row.sourceId === apothecary.id && row.functionId === `craft:${focus.id}`));
  assert.equal(projectStorageLogV74(two.preparedHolding, gm).length, publicLog.length * 2);
  assert.ok(projectTendayReportV74(two.preparedHolding, two.report, gm).production.outputs.some((row) => row.visibility === "gm"));
  const chat = projectPublicTendayChatV74(two.preparedHolding, two.report);
  assert.ok(chat.production.outputs.length > 0);
  assert.ok(chat.production.outputs.every((row) => row.functionId === `craft:${focus.id}`));
  assert.ok(!JSON.stringify(chat).includes("craft:line-medicines"));
}

{
  const building = solid("hall", [service("host", { fulfillsFunctions: ["income", "culture"] }),
    service("other", { consumables: [{ resourceId: "medicines", qty: 1 }] })]);
  const prepared = await run(holding([building], [worker("host", "hall", "service:host", 2), worker("other", "hall", "service:other", 2)]));
  const host = prepared.preparedHolding.buildings.list[0];
  assert.deepEqual(host.serviceState.workedQdByFunction, { "service:host": 2 });
  assert.equal(traceFunctionQd(host.serviceState), 2);
  assert.ok(hasConfirmedWorkedFunction(prepared.preparedHolding, host, "culture"));
  assert.equal(prepared.preparedHolding.storage.moneyCopper, 3);
  assert.deepEqual(prepared.report.production.operations[1].warnings, ["consumables"]);
}

{
  const finance = (operatingUpkeepCopper) => ({ dailyRateCopper: 2, operatingUpkeepCopper });
  const building = solid("center", [service("a", { finance: finance(1) }), service("b", { finance: finance(100) })],
    { baseUpkeepMonthlyCopper: 4 });
  const fixture = holding([building], [worker("alpha", "center", "service:a", 2, { volunteer: false }),
    worker("beta", "center", "service:b", 2, { volunteer: false })], [], 6);
  const result = await run(fixture);
  const financeResult = result.report.finance;
  const wages = financeResult.currentObligations.filter((row) => row.kind === "wage");
  assert.deepEqual(wages.map((row) => row.paidCopper), [2, 2]);
  assert.equal(financeResult.currentObligations.filter((row) => row.kind === "building-base-upkeep").length, 1);
  assert.deepEqual(result.preparedHolding.buildings.list[0].serviceState.workedQdByFunction, { "service:a": 2 });
  assert.equal(financeResult.finance.buildingStates.center.upkeepAccrual.base.remainderThirds, 1);
  const two = await run(fixture, 80);
  assert.equal(two.preparedHolding.finance.buildingStates.center.upkeepAccrual.base.remainderThirds, 2);
}

{
  const dairy = solid("dairy", [livestock("goats", { profile: { milkPerHeadDay: 1, milkPerFullFlockDay: 0 }, herd: { adults: 2, breedingMales: 0 } })]);
  const cheese = solid("creamery", [craft("cheese", "cheese", [{ resourceId: "milk", qty: 1 }])]);
  const fixture = holding([dairy, cheese], [worker("herder", "dairy", "livestock:goats", 10), worker("maker", "creamery", "craft:cheese", 18)]);
  const slots = buildProductionWorkSchedule(planProductionLabor(fixture).workers);
  for (let day = 0; day < 10; day++) assert.equal(slots.slice(day * 4, day * 4 + 4).flatMap((slot) => [...slot.keys()])
    .filter((key) => key === "dairy::livestock:goats").length, 1);
  const result = await run(fixture);
  assert.equal(result.report.production.operations[0].caredDays, 10);
  const firstMilk = result.report.production.outputs.find((row) => row.resourceId === "milk");
  const firstCheese = result.report.production.outputs.find((row) => row.resourceId === "cheese");
  assert.equal(firstMilk.currentQd, 4);
  assert.ok(firstCheese.currentQd > 4 && firstCheese.currentQd < 40);
  const forecast = forecastLivestockTenday(dairy.production.operations[0], { seasonId: "spring", availableWorkQd: 10 });
  assert.equal(forecast.care.caredDays, 10);
  assert.equal(forecast.resourceChanges.find((row) => row.resourceId === "milk").qty,
    result.report.production.outputs.filter((row) => row.resourceId === "milk").reduce((sum, row) => sum + row.qty, 0));
  const concentrated = forecastLivestockTenday(dairy.production.operations[0], { seasonId: "spring", dailyWorkQd: [2, 2, 2, 2, 2, 0, 0, 0, 0, 0] });
  assert.equal(concentrated.care.caredDays, 5);
}

const crop = { id: "rye", resourceId: "grain", outputQty: 4, seeds: [{ resourceId: "grain", qty: 1 }],
  sowingSeasons: ["spring"], sowingWorkQd: 1, growingQd: 2, harvestWorkQd: 2, expiryRule: "qd", readyExpiryQd: 3 };
const fieldOp = (extra = {}) => ({ id: "crop", kind: "agriculture", crops: [crop], autoSow: true, ...extra });

{
  const field = solid("field", [fieldOp()]);
  const op = normalizeAgricultureOperation(field.production.operations[0]);
  const fixture = holding([field], [], [stock("grain", 1)]);
  const options = { seasonId: "spring", workQd: 1, excludedLotIds: ["lot-grain"] };
  const deps = { storeOutput: storeProductionOutput };
  assert.equal(stepAgricultureOperation(fixture, field, op, options, deps).workQdUsed, 0);
  assert.equal(op.phase, "empty");
  assert.equal(stepAgricultureOperation(fixture, field, op, { ...options, excludedLotIds: [] }, deps).workQdUsed, 1);
  assert.equal(qty(fixture, "grain"), 0);
  field.condition = "heavilyDamaged";
  for (let step = 0; step < 2; step++) stepAgricultureOperation(fixture, field, op, options, deps);
  assert.equal(op.phase, "ready", "growth proceeds under damage");
  for (let step = 0; step < 2; step++) assert.equal(stepAgricultureOperation(fixture, field, op, options, deps).workQdUsed, 0);
  assert.equal(stepAgricultureOperation(fixture, field, op, options, deps).spoiledQty, 4);
  assert.equal(op.phase, "empty");
}

{
  const mill = solid("mill", [craft("feed", "animal-feed", [{ resourceId: "grain", qty: 1 }])]);
  const pen = solid("pen", [livestock("goats", { feedingMode: "stored" })]);
  const builder = solid("project", [], { lifecycle: "planned", buildTarget: 1, materialCosts: [{ resourceId: "wood", qty: 1 }] });
  const seeder = solid("field", [fieldOp()]);
  const shop = solid("shop", [service("host", { revenueMode: "internal-demand", fixedIncomeCopper: 0,
    consumables: [{ resourceId: "cloth", qty: 1 }], fulfillsFunctions: ["income"],
    demandProfile: { throughputUnits: 100, sourceIds: ["population"] } }),
    service("trader", { revenueMode: "internal-demand", fixedIncomeCopper: 0,
      demandProfile: { throughputUnits: 100, sourceIds: ["population"] } })]);
  const fixture = holding([mill, pen, builder, seeder, shop], [worker("mill", "mill", "craft:feed", 18),
    worker("pen", "pen", "livestock:goats", 10), worker("field", "field", "agriculture:crop", 2), worker("sale", "shop", "service:host", 2)], [], 500);
  assignFixtureCrew(fixture, builder);
  fixture.people.list[3].workAllocations.push({ id: "trader-task", sourceId: "shop", functionId: "service:trader", normalQd: 2, volunteer: true });
  const transportV2 = { version: 2, clockQd: 0, runs: [] };
  for (const [arrivalQd, resources] of [[4, { grain: 25, wood: 2 }], [40, { "animal-feed": 10, "preserved-meat": 70, cloth: 2 }]]) {
    const cargo = Object.entries(resources).map(([resourceId, qty]) => ({ lotId: resourceId, resourceId, name: resourceId,
      qty, unitLoad: 1, unitCopper: 1, ageQd: 0, shelfLifeQd: resourceId === "preserved-meat" ? 720 : 0 }));
    const services = [{ id: `route-${arrivalQd}`, kind: "regular", from: "source", to: "test", firstQd: 1, intervalQd: 80,
      capacity: 100, loadingQd: 1, travelQd: arrivalQd - 2, unloadingQd: 1, dispatchCopper: 1, riskBps: 0 }];
    const plan = planTransportChain({ cargo, services, runs: transportV2.runs });
    assert.equal(plan.arrivalQd, arrivalQd);
    bookTransportOrder({ state: transportV2, holding: fixture, plan, services, id: `inbound-${arrivalQd}`, direction: "inbound" });
  }
  const deps = { constructionDependencies, transportWorkflow: { _storageAddWithOverflow: (owner, resource, amount) =>
    storeProductionOutput(owner, { ...resource, forSale: ["grain", "animal-feed"].includes(resource.resourceId) }, amount) } };
  const meta = { transportV2, sharedMarkets: { enabled: true, version: 1, clockTenday: 0, demand: {}, stock: {} } };
  const first = await run(fixture, 40, deps, meta);
  assert.equal(first.report.food.eaten, 70);
  assert.equal(first.report.construction.attempts, 1);
  assert.equal(first.report.construction.completed, 1);
  assert.equal(qty(first.preparedHolding, "wood"), 1);
  assert.equal(first.preparedHolding.storage.resources.find((row) => row.resourceId === "grain").batches[0].ageQd, 40);
  assert.equal(first.preparedSharedMarkets.clockTenday, 1);
  assert.equal(first.report.production.operations[0].started.length, 0);
  assert.equal(first.report.production.operations[1].feedConsumed, 0);
  assert.equal(first.preparedHolding.buildings.list[3].production.operations[0].phase, "empty");
  assert.deepEqual(first.report.production.operations[3].warnings, ["consumables"]);
  assert.deepEqual(first.report.production.services.map((row) => row.operationId), ["trader"]);
  assert.equal(first.report.trade.sold, 0);
  assert.equal(first.report.notices.length, 1);
  const next = await run(fixture, 80, deps, meta);
  const second = next.report.production.periods[1];
  assert.ok(second.operations[0].completed.length > 0);
  assert.ok(second.operations[1].feedConsumed > 0);
  assert.equal(qty(next.preparedHolding, "cloth"), 1);
  assert.ok(next.report.trade.sold > 0);
  assert.equal(next.preparedSharedMarkets.clockTenday, 2);
  const risky = [{ id: "late-incident", kind: "regular", from: "source", to: "test", firstQd: 45, intervalQd: 80,
    capacity: 100, loadingQd: 1, travelQd: 2, unloadingQd: 1, dispatchCopper: 1, riskBps: 10000 }];
  const lateCargo = [{ lotId: "late", resourceId: "wood", qty: 1, unitLoad: 1, unitCopper: 1 }];
  const latePlan = planTransportChain({ cargo: lateCargo, services: risky, runs: transportV2.runs });
  bookTransportOrder({ state: transportV2, holding: fixture, plan: latePlan, services: risky, id: "late", direction: "inbound" });
  const before = structuredClone({ fixture, meta });
  const stopped = await run(fixture, 80, deps, meta);
  assert.equal(stopped.blocked, true);
  assert.match(stopped.message, /2\/2/);
  assert.equal(stopped.preparedHolding, undefined);
  assert.deepEqual({ fixture, meta }, before);
}

{
  const seller = service("seller", { revenueMode: "internal-demand", fixedIncomeCopper: 0, fulfillsFunctions: ["income", "culture"],
    demandProfile: { throughputUnits: 1, sourceIds: ["population"], service: { enabled: true, units: 1,
      categoryTag: "service.inn", basePriceCopper: 1 } } });
  const market = solid("market", [seller], { templateId: "market", bonuses: { culture: 3 } });
  const fixture = holding([market], [worker("seller", "market", "service:seller", 2)], [stock("food-protein", 10)]);
  const seen = [];
  const result = await run(fixture, 40, { politicsContext(draft) {
    seen.push(hasConfirmedWorkedFunction(draft, draft.buildings.list[0], "culture"));
    return { available: true };
  } });
  assert.deepEqual(seen, [false, true], "final policy reads the sale at the settled index, before advancing the clock");
  assert.equal(result.report.trade.sold, 1);
  assert.equal(result.report.politics.rationFullySupplied, true);
  assert.ok(result.report.politics.afterFood);
  assert.deepEqual(result.preparedHolding.buildings.list[0].serviceState.workedQdByFunction, { "service:seller": 2 });
  assert.deepEqual(result.preparedHolding.buildings.list[0].serviceState.workedQdByWorkerAndFunction, { seller: { "service:seller": 2 } });
  assert.deepEqual(result.preparedHolding.buildings.list[0].serviceState.activeWorkerIdsByFunction, { "service:seller": ["seller"] });
  assert.deepEqual(result.preparedHolding.buildings.list[0].serviceState.meaningfulResultByFunction, { "service:seller": true });
  const withoutDemand = structuredClone(fixture);
  withoutDemand.gm.internalDemand = { populationBudgetPerResidentCopper: 0 };
  const noSale = await run(withoutDemand);
  assert.equal(noSale.report.production.services.length, 1);
  assert.equal(noSale.report.trade.sold, 0);
  assert.equal(noSale.preparedHolding.buildings.list[0].serviceState, undefined);
}

{
  const project = solid("workshop", [craft("slow", "planks", [{ resourceId: "wood", qty: 2 }], { workQdTotal: 2 }),
    fieldOp({ phase: "growing", crops: [{ ...crop, growingQd: 100 }] }), livestock("goats", { visibility: "gm" })], { functions: { production: true, storage: true } });
  const fixture = holding([project], [worker("carpenter", "workshop", "craft:slow", 1)], [stock("wood", 2, { roomId: "workshop" })]);
  fixture.workforcePlan = { productionGoals: [{ sourceId: "workshop", functionId: "livestock:goats", preparedUnits: 1 }] };
  const first = await run(fixture);
  assert.equal(qty(first.preparedHolding, "wood"), 0);
  const building = first.preparedHolding.buildings.list[0];
  assert.equal(building.production.operations[0].activeBatches[0].inputReceipt.refundableInputs[0].qty, 2);
  const draft = first.preparedHolding;
  const effect = applyRandomEventEffects({ holding: draft, effects: [{ type: "resource", resourceId: "wood", roomId: "workshop", amount: -1 }],
    dependencies: { safeNumber: (value) => Number(value) || 0, normalizeStorageRoomId, storageResourceIdentity: (row) => row.resourceId,
      isMoneyResource: () => false, storageQuantity: (owner, resource) => owner.storage.resources.filter((row) => row.resourceId === resource.resourceId)
        .reduce((sum, row) => sum + availableResourceRowQuantity(row, owner), 0),
      storageAdd: () => assert.fail("Delayed effect cannot spend reserved materials"), storageAddWithOverflow: storeProductionOutput,
      storageRoomLabel: (_owner, roomId) => roomId, formatNumber: String } });
  assert.ok(effect.blocked || effect.ok === false);
  assert.equal(building.production.operations[0].activeBatches[0].inputReceipt.refundableInputs[0].qty, 2);
  const demolition = planBuildingDemolitionV74(draft, building.id, { user: gm });
  assert.equal(demolition.craft[0].returned[0].qty, 2);
  assert.equal(demolition.craft[0].returned[0].roomId, "outdoors");
  assert.equal(demolition.crops.length, 1);
  assert.equal(demolition.herds[0].headcount, 2);
  assert.equal(demolition.requiresHerdDecision, true);
  assert.equal(demolition.labor.removedGoals.length, 1);
  assert.deepEqual(planBuildingDemolitionV74(draft, building.id, { user: player }), { ok: false, blocked: true });
  const hiddenEmpty = holding([solid("vault", [], { visibility: "gm" })], []);
  assert.deepEqual(planBuildingDemolitionV74(hiddenEmpty, "vault", { user: player }), { ok: false, blocked: true });
  const reserved = structuredClone(draft);
  reserved.storage.resources.push(stock("food-protein", 4, { roomId: building.id, batches: [{ id: "outbound-lot", qty: 4, ageQd: 50 }] }));
  reserved.storage.moneyCopper = 100;
  const transportState = { version: 2, clockQd: 40, runs: [] };
  const services = [{ id: "outbound", kind: "regular", from: reserved.id, to: "destination", firstQd: 41, intervalQd: 80,
    capacity: 10, loadingQd: 1, travelQd: 2, unloadingQd: 1, dispatchCopper: 1, riskBps: 0 }];
  const cargo = [{ lotId: "manifest", resourceId: "food-protein", rowId: "row-food-protein", batchId: "outbound-lot",
    qty: 2, unitLoad: 1, unitCopper: 1 }];
  const plan = planTransportChain({ cargo, services, startQd: 40 });
  bookTransportOrder({ state: transportState, holding: reserved, plan, services, id: "outbound", direction: "outbound" });
  transportState.runs[0].status = "travelling";
  transportState.runs[0].claims[0].manifestReady = true;
  const reservedBefore = structuredClone(reserved);
  const withReservation = planBuildingDemolitionV74(reserved, building.id, { transportState, user: gm });
  assert.equal(withReservation.confirmed.get("outbound").get("manifest"), 2);
  assert.equal(withReservation.spoiledQty, 2);
  assert.deepEqual(reserved, reservedBefore);
  assert.equal(applySettlementBattleDamage(draft, {}, 4, {}, { random: () => 0 }).damaged.length, 1);
  assert.equal(building.condition, "heavilyDamaged");
  const damaged = await run(draft);
  assert.equal(damaged.report.production.operations[0].workQd, 0);
  assert.equal(damaged.report.production.operations[2].caredDays, 0);
  assert.ok(damaged.report.production.operations[2].warnings.some((warning) => warning.includes("стадом")));
  const repairDraft = damaged.preparedHolding;
  const damagedBuilding = repairDraft.buildings.list[0];
  startBuildingRepair(damagedBuilding, 1);
  assignFixtureCrew(repairDraft, damagedBuilding);
  const restored = await run(repairDraft, 80, { constructionDependencies });
  assert.equal(restored.report.construction.completed, 1);
  assert.equal(restored.report.production.periods[0].operations[0].workQd, 0);
  assert.equal(restored.report.production.periods[1].operations[0].completed.length, 1);
}

{
  // CodeRabbit PR #35 regression checks
  // 1 & 2. No double aging during active period step (craft & livestock)
  const freshOwner = holding([solid("dairy", [normalizeLivestockOperation(livestock("goats", { feedingMode: "stored" }))])], [],
    [stock("milk", 2, { shelfLifeQd: 5 }), stock("animal-feed", 5, { shelfLifeQd: 5 })]);
  beginResourceBatchPeriod(freshOwner);
  setResourceBatchPeriodStep(freshOwner, 3);
  try {
    const reserved = reserveProductionInputs(freshOwner, { inputs: [{ resourceId: "milk", qty: 1 }], fuel: [] });
    assert.ok(reserved, "fresh batch at step 3 with shelfLifeQd 5 must not double-age to 6");
    assert.equal(reserved.receipt.refundableInputs[0].originalAgeQd, 3);
    const pen = freshOwner.buildings.list[0];
    const herdStep = stepLivestockOperation(freshOwner, pen, pen.production.operations[0],
      { seasonId: "winter", workQd: 1, careQd: 1 }, { storeOutput: storeProductionOutput });
    assert.ok(herdStep.feeding.feedConsumed > 0, "fresh feed at step 3 with shelfLifeQd 5 must not double-age");
  } finally {
    cancelResourceBatchPeriod(freshOwner);
  }

  // 3. Negative unusedLivestockExtraWork clamp
  const slaughterForecast = forecastLivestockTenday(
    livestock("goats", { profile: { careWorkQdPerDay: 2, slaughterWorkQdPerHead: 1 }, herd: { adults: 2 }, orders: { slaughterQty: 1 } }),
    { seasonId: "spring", dailyWorkQd: [1, 2, 0, 0, 0, 0, 0, 0, 0, 0] }
  );
  assert.equal(slaughterForecast.care.caredDays, 1, "day-1 slaughter shortfall must not reduce day-2 care budget");

  // 4. Agriculture phaseProgressQd validation against active phase duration
  const harvestCrop = { ...crop, harvestWorkQd: 4, outputQty: 10 };
  assert.throws(() => normalizeAgricultureOperation(fieldOp({ crops: [harvestCrop], phase: "harvesting", phaseProgressQd: 6, harvestTotalQty: 10 })), TypeError);
  const validHarvest = normalizeAgricultureOperation(fieldOp({ crops: [harvestCrop], phase: "harvesting", phaseProgressQd: 3, harvestTotalQty: 10 }));
  const harvestOwner = holding([solid("field", [validHarvest])], []);
  const harvestStep = stepAgricultureOperation(harvestOwner, harvestOwner.buildings.list[0], validHarvest,
    { seasonId: "spring", workQd: 1 }, { storeOutput: storeProductionOutput });
  assert.equal(harvestStep.harvestedQty, 10);

  // 5. Paid-off old operating debt does not allow free execution without current-period upkeep
  const upkeepBuilding = solid("hall", [service("paid", { finance: { dailyRateCopper: 0, operatingUpkeepCopper: 10 } })]);
  const debtOwner = holding([upkeepBuilding], [worker("clerk", "hall", "service:paid", 2)], [stock("preserved-meat", 100)], 0);
  const t1 = await prepareTendaysV74({ data: { holdings: [debtOwner], meta: {} }, holdingId: debtOwner.id, qd: 40, operationId: "debt-t1" });
  assert.equal(t1.preparedHolding.buildings.list[0].serviceState, undefined);
  const t2Input = structuredClone(t1.preparedHolding);
  t2Input.storage.moneyCopper = 50;
  const t2 = await prepareTendaysV74({ data: { holdings: [t2Input], meta: {} }, holdingId: t2Input.id, qd: 40, operationId: "debt-t2" });
  assert.equal(t2.preparedHolding.storage.moneyCopper, 40, "pays old debt only in debt-clearance tenday");
  assert.equal(t2.preparedHolding.buildings.list[0].serviceState, undefined, "does not run for free without current-period operating upkeep");
  const t3 = await prepareTendaysV74({ data: { holdings: [t2.preparedHolding], meta: {} }, holdingId: t2.preparedHolding.id, qd: 40, operationId: "debt-t3" });
  assert.equal(t3.preparedHolding.storage.moneyCopper, 33, "pays tenday 3 upkeep (-10) and earns fixed income (+3)");
  assert.deepEqual(t3.preparedHolding.buildings.list[0].serviceState.workedQdByFunction, { "service:paid": 2 });

  // 6. Ship voyage blocker stops tenday before production
  const shipOwner = holding([solid("hall", [service("paid")])], [worker("clerk", "hall", "service:paid", 2)], [], 10);
  shipOwner.special = { ships: { list: [{ id: "s1", name: "Bad Ship", status: "away",
    activeVoyage: { id: "v1", lastProcessedQd: -1, elapsedQd: 0, durationQd: 40, quote: { destination: "X", durationQd: 40, rewardCopper: 0 } } }] } };
  const blockedShip = await run(shipOwner);
  assert.equal(blockedShip.ok, false);
  assert.equal(blockedShip.blocked, true);
  assert.equal(blockedShip.shipsProjection.blocked.length, 1);

  // 7. sourceHash captured before first await
  const liveOwner = holding([solid("hall", [service("paid")])], [worker("clerk", "hall", "service:paid", 2)]);
  const expectedHash = stableDataHash(liveOwner);
  const hashed = await run(liveOwner, 40, { projectTransport: async () => { liveOwner.name = "Mutated During Await"; return null; } });
  assert.equal(hashed.ok, true);
  assert.equal(hashed.sourceHash, expectedHash);
}

console.log("Production v74 stage 2: catalog, presets, labor, seven phases, finance, repair, and visibility passed.");
