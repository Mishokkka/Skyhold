import assert from "node:assert/strict";
import { daysOffConflictSummary, effectiveServiceUnitQd, resolveMinOperationalQd } from "../data/labor-budget.js";
import { calculatePlannedWorkerWage } from "../engines/economy/finance-obligations.js";
import { FinanceTreasuryDomain } from "../apps/domains/finance/treasury-domain.js";
import { BuildingMetaDomain } from "../apps/domains/building/meta-domain.js";
import { buildWorkforceModel, createWorkforceDraft } from "../apps/domains/workforce-planner.js";
import { workforceOperationalMinimum } from "../apps/domains/workforce-task-state.js";
import { DEFAULT_BUILDING_TEMPLATES, TEMPLATE_CATALOG_VERSION } from "../data/building-templates.js";
import { DECLARATIVE_BUILDING_TEMPLATES } from "../data/building-template-source.js";
import { assertSupportedWorldData } from "../data/storage-format.js";
import { SKYHOLD_SCHEMA_VERSION } from "../data/schema-version.js";
import { BUILDING_CATALOG_V74, instantiateBuildingV74, LEGACY_BUILDING_FIELDS } from "../data/v74/building-catalog.js";
import { LAPUTA_IMPORT, RESTORATION_SETTLEMENT_PRESET, MAGNIFIC_PRESET } from "../data/v74/presets.js";
import { normalizeBuilding } from "../data/normalizers/building.js";
import { validateBuildingContentPackV74 } from "../data/v74/content-pack-validator.js";
import { describeBuildingWorkTargets } from "../engines/production/work-targets.js";
import { hasConfirmedWorkedFunction } from "../engines/production/building-queries.js";
import { planProductionLabor, buildProductionWorkSchedule } from "../engines/production/labor.js";
import { prepareTendaysV74 } from "../engines/production/tenday-v74.js";
import { tendayProductionReportRows, projectTendayReportV74, projectPublicTendayChatV74, projectStorageLogV74 } from "../engines/production/projection.js";
import { planBuildingDemolitionV74 } from "../engines/production/demolition.js";
import { storeProductionOutput } from "../engines/production/storage.js";
import { normalizeAgricultureOperation, stepAgricultureOperation } from "../engines/production/agriculture.js";
import { forecastLivestockTenday } from "../engines/production/livestock.js";
import { advanceBuildingProject, buildingOperationalState, startBuildingRepair } from "../core/building-state.js";
import { constructionAttemptGate, constructionPeriodForHolding, resolveConstructionAttempt } from "../engines/economy/construction-stages.js";
import { planTransportChain } from "../engines/transport/planner.js";
import { bookTransportOrder } from "../engines/transport/runtime.js";
import { stepCraftOperation, normalizeCraftOperation, reserveProductionInputs, debitProductionInputs, cancelCraftBatch } from "../engines/production/craft.js";
import { runProductionCycleV74 } from "../engines/production/cycle.js";
import { applySettlementBattleDamage } from "../apps/mass-combat/damage.js";
import { applyRandomEventEffects } from "../engines/events/effect-executor.js";
import { buildingActiveWorkerSummary, buildingConfirmedSocialStatus, buildingServiceBlockReasons, traceFunctionQd } from "../engines/economy/building-service.js";
import { productionWorkUnits } from "../engines/production/effective-work.js";
import { economyLedgerTotals } from "../engines/economy/ledger.js";
import { applyBuildingDemolition } from "../data/building-demolition.js";
import { tendayDependencySnapshot } from "../apps/domains/events/tenday-preview.js";
import { availableResourceRowQuantity, beginResourceBatchPeriod, cancelResourceBatchPeriod, setResourceBatchPeriodStep } from "../core/resource-batches.js";
import { stableDataHash } from "../data/storage-commit.js";
import { normalizeStorageRoomId } from "../engines/storage/capacity.js";
import { normalizeLivestockOperation, stepLivestockOperation } from "../engines/production/livestock.js";
import { normalizeServiceOperation, stepServiceOperation } from "../engines/production/service.js";
import { EconomyEventDomain } from "../apps/domains/events/economy-events.js";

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
const run = (owner, qd = 40, deps, meta = {}, operationId = "test") => prepareTendaysV74({ data: { holdings: [owner], meta }, holdingId: owner.id, qd, operationId }, deps);
const service = (id, extra = {}) => ({ id, kind: "service", minQd: 2, revenueMode: "fixed", fixedIncomeCopper: 3, ...extra });
for (const [daysOffPerTenday, unit] of [18, 16, 14, 12, 12, 12].entries()) {
  const owner = { daysOffPerTenday };
  assert.equal(effectiveServiceUnitQd(owner), unit);
  assert.equal(resolveMinOperationalQd(owner, 18), unit);
  assert.equal(resolveMinOperationalQd(owner, 10), Math.ceil(10 * unit / 18));
  assert.equal(resolveMinOperationalQd(owner, 10, { mode: "fixed" }), 10);
  assert.equal(resolveMinOperationalQd(owner, NaN), 0);
}
assert.equal(resolveMinOperationalQd({ daysOffPerTenday: 3 }, 2, { multiplier: 1.5 }), 2);

{
  const fixed = new Set(`lazaret hospital watch-post sheriff-post guard-tower guard-house guard-precinct dungeon signal-tower
    field-fort gatehouse artillery-platform militia-headquarters garrison-administration bastion main-headquarters citadel arsenal
    guarded-storehouse powder-magazine barricade-line lighthouse fire-station waterworks gasworks sewer-system industrial-icehouse`.split(/\s+/));
  const seen = new Set();
  for (const building of BUILDING_CATALOG_V74) {
    assert.equal(building.overtimeAllowed, false);
    for (const target of describeBuildingWorkTargets({ daysOffPerTenday: 2 }, building)) {
      if (target.overtimeKind !== "medical") assert.equal(target.overtimeAllowed, false, building.id);
      if (!target.baseMinQd && target.kind !== "service") continue;
      seen.add(building.id);
      const continuous = fixed.has(building.id) || target.kind === "defense";
      assert.equal(target.thresholdMode, continuous ? "fixed" : "calendar", `${building.id}:${target.functionId}`);
      assert.equal(target.minQd, continuous ? target.baseMinQd : Math.ceil(target.baseMinQd * 14 / 18));
    }
  }
  for (const id of fixed) assert.ok(seen.has(id), id);
  for (const id of ["town-hall", "court", "military-academy"]) {
    const targets = describeBuildingWorkTargets({ daysOffPerTenday: 4 }, instantiateBuildingV74(id));
    assert.equal(targets.find((row) => row.kind === "service").thresholdMode, "calendar");
    assert.equal(targets.find((row) => row.kind === "defense").thresholdMode, "fixed");
  }
}

for (const daysOffPerTenday of [2, 4]) {
  const unit = daysOffPerTenday === 2 ? 14 : 12;
  const place = solid("mixed", [service("hall", { minQd: 18, fulfillsFunctions: ["income"] })], {
    functions: { income: true, defense: true }, activation: { minOperationalQd: 18 }, defense: { thresholdMode: "fixed" }
  });
  const people = ["service:hall", "defense"].flatMap((fn) => [worker(`${fn}-a`, place.id, fn, unit / 2), worker(`${fn}-b`, place.id, fn, unit / 2)]);
  const owner = holding([place], people);
  owner.gm.labor = { daysOffPerTenday };
  const { tasks } = buildWorkforceModel(owner, createWorkforceDraft(owner), {}, { isGM: true });
  assert.equal(workforceOperationalMinimum(place, tasks, "service:hall").minQd, unit);
  assert.equal(workforceOperationalMinimum(place, tasks, "defense").minQd, 18);
  assert.equal(buildingServiceBlockReasons(owner, place, "income").active, true);
  assert.equal(buildingServiceBlockReasons(owner, place, "defense").active, false);
  const treasury = FinanceTreasuryDomain._canonicalFinanceProjection.call({ _moneyCopper: () => 0, _safeNumber: (value) => value ?? 0 }, owner);
  assert.equal(treasury.incomeTenDayCopper, 3);
  const settled = (await run(owner)).preparedHolding;
  const result = settled.buildings.list[0];
  assert.equal(hasConfirmedWorkedFunction(settled, result, "income"), true);
  assert.equal(hasConfirmedWorkedFunction(settled, result, "defense"), false);
  assert.equal(buildingConfirmedSocialStatus(settled, result, "income").workforce.equivalentWorkers, 1);
  owner.people.list.push(worker("reinforcement", place.id, "defense", 18 - unit));
  const reinforced = (await run(owner)).preparedHolding;
  assert.equal(hasConfirmedWorkedFunction(reinforced, reinforced.buildings.list[0], "defense"), true);
}

for (const thresholdMode of ["calendar", "fixed"]) {
  const seller = service("seller", { minQd: 2, thresholdMode, revenueMode: "internal-demand", fixedIncomeCopper: 0,
    fulfillsFunctions: ["income"], demandProfile: { throughputUnitsPerWorker: 1, sourceIds: ["population"],
      service: { enabled: true, unitsPerWorker: 1, categoryTag: "service.inn", basePriceCopper: 1 } } });
  const owner = holding([solid("market", [seller])], [worker("seller", "market", "service:seller", 14)], [stock("food-protein", 10)]);
  owner.gm.labor = { daysOffPerTenday: 2 };
  assert.equal((await run(owner)).report.trade.sold, thresholdMode === "calendar" ? 1 : 0);
}

for (let daysOff = 0; daysOff <= 5; daysOff++) {
  const workingDays = 9 - daysOff;
  const place = solid("shop", [service("work")], { overtimeAllowed: true });
  const adult = worker("staff", place.id, "service:work", workingDays * 2, { overtimeQd: workingDays });
  const owner = holding([place], [adult]);
  owner.gm.labor = { daysOffPerTenday: daysOff };
  if (!daysOff) {
    const extended = holding([place], [worker("extended", place.id, "service:work", 20, { overtimeQd: 10 })]);
    extended.gm.labor = { daysOffPerTenday: 0 };
    const full = planProductionLabor(extended, { baseNormalQd: 20 });
    assert.equal(buildProductionWorkSchedule(full.workers, { workingDays: 10 }).filter(slot => slot.size).length, 30);
    assert.equal(planProductionLabor(extended).workers.length, 0, "standard calendar rejects excess QD before scheduling");
    assert.doesNotThrow(() => run(extended));
  }
  const schedule = buildProductionWorkSchedule(planProductionLabor(owner).workers, { workingDays });
  assert.equal(schedule.filter(slot => slot.size).length, workingDays * 3);
  assert.doesNotThrow(() => run(owner));
  const child = { ...worker("child", place.id, "service:work", workingDays), age: 12, ageGroup: "Ре" };
  owner.people.list = [child];
  const childSlots = buildProductionWorkSchedule(planProductionLabor(owner).workers, { workingDays });
  assert.deepEqual(childSlots.flatMap((slot, step) => slot.size ? [step] : []), Array.from({ length: workingDays }, (_, day) => day * 4));
}

for (const overtimeQd of [2, 6]) {
  const place = solid("shop", [service("work")]);
  const staff = worker("staff", place.id, "service:work", 12, { overtimeQd, volunteer: false, dailyRateCopper: 2 });
  const owner = holding([place], [staff]);
  assert.equal(daysOffConflictSummary(owner).conflicts[0].overtimeDisabled, true);
  place.overtimeAllowed = true;
  assert.equal(daysOffConflictSummary(owner).hasConflicts, false);
  assert.equal(calculatePlannedWorkerWage({ id: staff.id, assignments: staff.workAllocations }).dueCopper, 12 + 2 * overtimeQd);
  assert.equal(BuildingMetaDomain._workMoraleForPeriod.call({ _safeNumber: (value) => value ?? 0 }, staff, owner).overtime, overtimeQd === 6 ? -2 : -1);
}

{
  // Audit fix 1: changing daysOffPerTenday after a completed tenday must not retroactively invalidate confirmed status.
  const inn = instantiateBuildingV74("inn", { id: "inn-audit", lifecycle: "active" });
  const people = ["h1", "h2", "h3"].map((id) => worker(id, inn.id, "service:inn-host", 8));
  const owner = holding([inn], people, [stock("food-grain", 500, { forSale: true })], 5000);
  owner.gm.labor = { daysOffPerTenday: 4 };
  const ran = await run(owner);
  const after = ran.preparedHolding, innAfter = after.buildings.list[0];
  assert.equal(buildingConfirmedSocialStatus(after, innAfter, "culture").active, true);
  assert.equal(hasConfirmedWorkedFunction(after, innAfter, "culture"), true);
  after.gm.labor.daysOffPerTenday = 0;
  assert.equal(buildingConfirmedSocialStatus(after, innAfter, "culture").active, true,
    "completed tenday status must stay confirmed against recorded period threshold");
  assert.equal(hasConfirmedWorkedFunction(after, innAfter, "culture"), true);

  // Audit fix 2 & CodeRabbit PR #49: buildingActiveWorkerSummary keeps normalQd when overtime is disallowed and enforces target.admissionProfile.
  const lm = instantiateBuildingV74("lumbermill", { id: "lm-ot-audit", lifecycle: "active" });
  const fn = `craft:${lm.production.operations[0].id}`;
  const otOwner = holding([lm], [{ ...worker("w1", lm.id, fn, 6, { overtimeQd: 2 }), attributes: { strength: 3 } }]);
  assert.equal(buildingActiveWorkerSummary(otOwner, lm, fn).qd, 6);
  const gatedOp = craft("heavy", "wood", [], { workQdTotal: 1 }, {
    admissionProfile: { source: "custom", admission: { hard: true, clauses: [[{ attribute: "strength", minimum: 4 }]] } }
  });
  const gatedShop = solid("gated-shop", [gatedOp]);
  const weak = { ...worker("weak", gatedShop.id, "craft:heavy", 6), attributes: { strength: 2 } };
  assert.equal(buildingActiveWorkerSummary(holding([gatedShop], [weak]), gatedShop, "craft:heavy").qd, 0);
  gatedShop.workerAdmissionOverrideIds = ["weak"];
  assert.equal(buildingActiveWorkerSummary(holding([gatedShop], [weak]), gatedShop, "craft:heavy").qd, 6);

  // Audit fix 4 & CodeRabbit PR #49: workforceOperationalMinimum uses buildingMinQd for aggregate buildings without inflating from sibling shell mins.
  const aggInn = instantiateBuildingV74("inn", { id: "inn-agg", lifecycle: "active" });
  aggInn.activation.anyWorkingFunction = true;
  const aggOwner = holding([aggInn], []);
  const aggModel = buildWorkforceModel(aggOwner, createWorkforceDraft(aggOwner), {}, { isGM: true });
  const aggTasks = aggModel.tasks.filter((t) => t.buildingId === aggInn.id);
  assert.equal(workforceOperationalMinimum(aggInn, aggTasks, `craft:${aggInn.production.operations[0].id}`).minQd, 36);
  const mixedAgg = solid("mixed-agg", [], {
    functions: { defense: true, housing: true },
    activation: { minOperationalQd: 18, anyWorkingFunction: true },
    defense: { minQd: 18 },
    housing: { minQd: 36 }
  });
  const mixedAggOwner = holding([mixedAgg], []);
  const mixedAggModel = buildWorkforceModel(mixedAggOwner, createWorkforceDraft(mixedAggOwner), {}, { isGM: true });
  assert.equal(workforceOperationalMinimum(mixedAgg, mixedAggModel.tasks.filter((t) => t.buildingId === mixedAgg.id), "defense").minQd, 18);

  // CodeRabbit PR #49: aggregate building confirms individual craft line (2 QD + 2 QD = 4 QD >= 4) and preserves buildingMinQd snapshot across daysOff change.
  const aggWork = solid("agg-work", [craft("line", "wood", [], { workQdTotal: 1 })], {
    functions: { production: true, storage: true },
    activation: { minOperationalQd: 6, thresholdMode: "calendar", anyWorkingFunction: true }
  });
  const aggWorkOwner = holding([aggWork], [worker("c1", aggWork.id, "craft:line", 2), worker("s1", aggWork.id, "storage", 2)]);
  aggWorkOwner.gm.labor = { daysOffPerTenday: 4 };
  const aggRan = await run(aggWorkOwner);
  const aggAfter = aggRan.preparedHolding, aggBuildingAfter = aggAfter.buildings.list[0];
  assert.equal(hasConfirmedWorkedFunction(aggAfter, aggBuildingAfter, "craft:line"), true);
  assert.equal(buildingConfirmedSocialStatus(aggAfter, aggBuildingAfter, "").active, true);
  aggAfter.gm.labor.daysOffPerTenday = 0;
  assert.equal(hasConfirmedWorkedFunction(aggAfter, aggBuildingAfter, "craft:line"), true);
  assert.equal(buildingConfirmedSocialStatus(aggAfter, aggBuildingAfter, "").active, true);

  // Audit fix 6b: productionWorkUnits respects operation-level admissionProfile.
  const customOp = { kind: "craft", useWorkerQualification: true, admissionProfile: { production: {}, optimalSelectors: ["ЛОВ"] } };
  const agile = { id: "ag", attributes: { strength: 2, agility: 5, wits: 2, empathy: 2 } };
  assert.equal(productionWorkUnits(lm, agile, customOp), 15000);
}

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

assert.equal(SKYHOLD_SCHEMA_VERSION, 75);
{
  const owner = holding([], [], [stock("stone", 1), stock("bricks", 1)]);
  const payment = reserveProductionInputs(owner, { inputs: [{ resourceId: "group:masonry", qty: 1 }], fuel: [{ resourceId: "stone", qty: 1 }] });
  assert.equal(payment.receipt.refundableInputs[0].resourceId, "bricks");
  assert.equal(payment.receipt.fuelConsumedOnStart[0].resourceId, "stone");
  assert.equal(reserveProductionInputs(owner, { inputs: [{ resourceId: "group:masonry", qty: 3 }], fuel: [] }), null);
  const protectedOwner = holding([], [], [stock("marble", 5), stock("rare-wood", 5)]);
  assert.equal(reserveProductionInputs(protectedOwner, { inputs: [{ resourceId: "group:masonry", qty: 1 }], fuel: [] }), null,
    "craft group inputs must not auto-consume noAutoConsume marble");
  assert.equal(reserveProductionInputs(protectedOwner, { inputs: [{ resourceId: "group:timber", qty: 1 }], fuel: [] }), null,
    "craft group inputs must not auto-consume noAutoConsume rare-wood");
  assert.ok(reserveProductionInputs(protectedOwner, { inputs: [{ resourceId: "marble", qty: 1 }], fuel: [] }),
    "explicit resourceId craft input may still consume marble");
}
assert.equal(TEMPLATE_CATALOG_VERSION, 22);
assert.throws(() => assertSupportedWorldData({ meta: { schemaVersion: 73, templateCatalogVersion: 20, sharedMarkets: { enabled: true } },
  holdings: [], catalog: {} }), { code: "unsupported-world-data" });
assert.equal(BUILDING_CATALOG_V74.length, 126);
assert.equal(BUILDING_CATALOG_V74, DEFAULT_BUILDING_TEMPLATES);
assert.deepEqual(BUILDING_CATALOG_V74.map((row) => row.id), DECLARATIVE_BUILDING_TEMPLATES.map((row) => row.id));
assert.equal(new Set(BUILDING_CATALOG_V74.map((row) => row.id)).size, 126);
for (const [index, template] of BUILDING_CATALOG_V74.entries()) {
  const original = DECLARATIVE_BUILDING_TEMPLATES[index];
  assert.equal(template.templateVersion, TEMPLATE_CATALOG_VERSION);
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
assert.match(validateBuildingContentPackV74(pack(DECLARATIVE_BUILDING_TEMPLATES.slice(0, 1))).errors[0], /устаревшие поля.*v74/);
assert.equal(validateBuildingContentPackV74(pack([solid("duplicates", [service("one", { fulfillsFunctions: ["income"] }),
  service("two", { fulfillsFunctions: ["income"] })])])).ok, false);
assert.equal(validateBuildingContentPackV74(pack([solid("bad", [livestock("one", { herd: { adults: 1, breedingMales: 2 } })])])).ok, false);
for (const preset of [LAPUTA_IMPORT.holding, RESTORATION_SETTLEMENT_PRESET, MAGNIFIC_PRESET]) {
  assert.ok(validateBuildingContentPackV74(pack(preset.buildings.list)).ok);
  assert.ok((await run(preset)).ok);
}
assert.equal(LAPUTA_IMPORT.holding.buildings.list.length, 17);
assert.equal(LAPUTA_IMPORT.holding.buildings.list.filter((building) => building.lifecycle === "active").length, 15);
assert.equal(LAPUTA_IMPORT.holding.storage.moneyCopper, 15000, "Laputa starts with 150 gold");
assert.equal(LAPUTA_IMPORT.holding.storage.resources.find((row) => row.resourceId === "wood")?.qty, 100, "Laputa starts with 100 wood");
assert.equal(LAPUTA_IMPORT.holding.storage.resources.find((row) => row.resourceId === "stone")?.qty, 80, "Laputa starts with 80 stone");
assert.equal(LAPUTA_IMPORT.holding.storage.resources.find((row) => row.resourceId === "preserved-meat")?.qty, 60, "Laputa starts with 60 preserved-meat");
assert.equal(LAPUTA_IMPORT.holding.storage.resources.find((row) => row.resourceId === "dried-fruit")?.qty, 60, "Laputa starts with 60 dried-fruit");
assert.equal(LAPUTA_IMPORT.holding.storage.resources.find((row) => row.resourceId === "animal-feed")?.qty, 12, "Laputa starts with 12 animal-feed");
{
  const pasture = LAPUTA_IMPORT.holding.buildings.list.find((entry) => entry.id === "laputa-building-pasture");
  const herd = pasture?.production?.operations?.find((op) => op.kind === "livestock")?.herd;
  assert.deepEqual([herd?.adults, herd?.breedingMales], [6, 1], "Laputa pasture starts with 5 cows and 1 bull");
  const ship = LAPUTA_IMPORT.holding.special?.ships?.list?.find((entry) => entry.id === "laputa-ship-magnifique");
  assert.equal(ship?.name, "Магнифик");
  assert.equal(ship?.navigationMode, "world");
  assert.equal(ship?.location?.kind, "home");
  assert.equal(ship?.onboardCopper, 55000, "Magnifique starts with 550 gold (55000 copper) onboard");
  assert.equal(ship?.crewResidentIds?.length, 36, "Magnifique starts in Laputa with its full 36-person crew");
  const resting = LAPUTA_IMPORT.holding.people.list.filter((person) => person.shipAssignment?.shipId === ship.id);
  assert.equal(resting.length, 36);
  const shoreLiving = LAPUTA_IMPORT.holding.people.list.filter((person) => !person.dead && !person.shipAssignment);
  assert.equal(shoreLiving.length, 12, "Laputa retains its 12 settlement residents on shore");
  // PR #68: with 16-QD milk shelf life, Laputa's 5 cows + Tavern dairy line (12 milk/batch) cook food-dairy cleanly.
  const dairyHolding = structuredClone(LAPUTA_IMPORT.holding);
  const tavern = dairyHolding.buildings.list.find((entry) => entry.id === "laputa-building-tavern");
  const dairyOp = tavern?.production?.operations?.find((op) => op.recipe?.outputs?.some((out) => out.resourceId === "food-dairy"));
  assert.ok(dairyOp, "Laputa Tavern must expose the dairy craft operation");
  dairyHolding.storage.resources.push(
    { id: "fuel-test", resourceId: "fuel-solid", name: "Топливо", qty: 20, roomId: "outdoors" },
    { id: "food-test", resourceId: "canned-vegetables", name: "Консервы", qty: 240, roomId: "outdoors" }
  );
  const cook = dairyHolding.people.list.find((person) => !person.dead && !person.shipAssignment && !person.workAllocations?.length);
  assert.ok(cook, "Laputa must have an available shore resident for dairy cooking");
  cook.workAllocations = [{ id: "cook-dairy", sourceId: tavern.id, functionId: `craft:${dairyOp.id}`, normalQd: 9, overtimeQd: 0 }];
  const dairyT1 = await prepareTendaysV74({ data: { holdings: [dairyHolding], meta: {} }, holdingId: dairyHolding.id, qd: 40, operationId: "dairy-t1", pendingEventsCollected: true });
  assert.equal(dairyT1.ok, true, dairyT1.message);
  const dairyT2 = await prepareTendaysV74({ data: { holdings: [dairyT1.preparedHolding], meta: {} }, holdingId: dairyHolding.id, qd: 40, operationId: "dairy-t2", pendingEventsCollected: true });
  assert.equal(dairyT2.ok, true, dairyT2.message);
  const producedT1 = (dairyT1.report?.production?.outputs ?? []).filter((row) => row.resourceId === "food-dairy").reduce((sum, row) => sum + row.qty, 0);
  const producedT2 = (dairyT2.report?.production?.outputs ?? []).filter((row) => row.resourceId === "food-dairy").reduce((sum, row) => sum + row.qty, 0);
  assert.ok(producedT1 >= 12, `Laputa 5 cows + Tavern dairy line must cook food-dairy in tenday 1 (got ${producedT1})`);
  assert.ok(producedT2 >= 24, `Carryover fresh milk must let 9-QD cook produce at least 2 batches in tenday 2 (got ${producedT2})`);

  // PR #68: hearth fuelMode "or" lets Laputa Tavern cook on starting wood with zero fuel-solid, prefers fuel-solid when present,
  // and never double-spends wood already reserved by recipe inputs.
  const woodOnlyHolding = structuredClone(LAPUTA_IMPORT.holding);
  woodOnlyHolding.storage.resources.push({ id: "food-wood-test", resourceId: "canned-vegetables", name: "Консервы", qty: 240, roomId: "outdoors" });
  const woodCook = woodOnlyHolding.people.list.find((person) => !person.dead && !person.shipAssignment && !person.workAllocations?.length);
  woodCook.workAllocations = [{ id: "cook-dairy-wood", sourceId: tavern.id, functionId: `craft:${dairyOp.id}`, normalQd: 9, overtimeQd: 0 }];
  const woodDairyT1 = await prepareTendaysV74({ data: { holdings: [woodOnlyHolding], meta: {} }, holdingId: woodOnlyHolding.id, qd: 40, operationId: "dairy-wood-only", pendingEventsCollected: true });
  assert.equal(woodDairyT1.ok, true, woodDairyT1.message);
  const woodDairyOut = (woodDairyT1.report?.production?.outputs ?? []).filter((row) => row.resourceId === "food-dairy").reduce((sum, row) => sum + row.qty, 0);
  const tavernWoodBurned = (woodDairyT1.report?.production?.inputs ?? [])
    .filter((row) => row.sourceId === tavern.id && row.resourceId === "wood")
    .reduce((sum, row) => sum + Math.abs(row.qty), 0);
  assert.ok(woodDairyOut >= 12, `Laputa Tavern must cook dairy using starting wood when fuel-solid is absent (got ${woodDairyOut})`);
  assert.ok(tavernWoodBurned >= 2, `Tavern must burn wood as fallback fuel when fuel-solid is absent (got ${tavernWoodBurned})`);

  const orRecipe = { inputs: [{ resourceId: "wood", qty: 4 }], fuel: [{ resourceId: "fuel-solid", qty: 1 }, { resourceId: "wood", qty: 2 }], fuelMode: "or" };
  const bothStock = { storage: { resources: [
    { id: "w", resourceId: "wood", roomId: "outdoors", qty: 6, batches: [{ id: "w1", qty: 6, ageQd: 0 }] },
    { id: "f", resourceId: "fuel-solid", roomId: "outdoors", qty: 1, batches: [{ id: "f1", qty: 1, ageQd: 0 }] }
  ] } };
  const preferSolid = reserveProductionInputs(bothStock, orRecipe);
  assert.deepEqual(preferSolid?.receipt?.fuelConsumedOnStart.map((r) => [r.resourceId, r.qty]), [["fuel-solid", 1]], "fuelMode or prefers first available fuel option");
  const woodOnlyShort = { storage: { resources: [{ id: "w", resourceId: "wood", roomId: "outdoors", qty: 5, batches: [{ id: "w1", qty: 5, ageQd: 0 }] }] } };
  assert.equal(reserveProductionInputs(woodOnlyShort, orRecipe), null, "fuelMode or must not double-spend wood already reserved by inputs (4 + 2 > 5)");
  const woodOnlyEnough = { storage: { resources: [{ id: "w", resourceId: "wood", roomId: "outdoors", qty: 6, batches: [{ id: "w1", qty: 6, ageQd: 0 }] }] } };
  const fallbackWood = reserveProductionInputs(woodOnlyEnough, orRecipe);
  assert.deepEqual(fallbackWood?.receipt?.fuelConsumedOnStart.map((r) => [r.resourceId, r.qty]), [["wood", 2]], "fuelMode or falls back to wood when fuel-solid is missing");
  const andRecipe = { ...orRecipe, fuelMode: "and" };
  assert.equal(reserveProductionInputs(woodOnlyEnough, andRecipe), null, "fuelMode and still requires every listed fuel row");
}
// Volunteer labor can still work to recover from bankruptcy even while an old unpaid wage debt remains on the ledger.
{
  const lumber = instantiateBuildingV74("lumbermill", { id: "lumber-debt", lifecycle: "active", baseUpkeepMonthlyCopper: 0, operatingUpkeepMonthlyCopper: 0 });
  const craftOp = lumber.production.operations.find((op) => op.kind === "craft");
  craftOp.finance = { ...(craftOp.finance ?? {}), operatingUpkeepCopper: 0 };
  const baseWorker = worker("debtor", lumber.id, `craft:${craftOp.id}`, 8, { volunteer: false });
  const makeDebtHolding = (volunteerLabor) => {
    const h = holding([lumber], [{ ...structuredClone(baseWorker), attributes: { strength: 3 }, volunteerLabor }], [], 0);
    h.gm.calendaria = { lastQd: 40 };
    h.finance = {
      version: 1,
      obligations: [{
        id: "old-wage-1", kind: "wage", recipientKind: "resident", recipientId: "debtor", sourceId: "debtor",
        periodKey: "tenday:1", periodIndex: 1, dueCopper: 20, paidCopper: 0, outstandingCopper: 20, status: "unpaid",
        priorityGroup: 1, createdAt: "2026-01-01T00:00:00Z", meta: { recipientName: "debtor" }
      }],
      settlementRuns: []
    };
    return h;
  };
  const blockedRes = await run(makeDebtHolding(false));
  assert.equal(blockedRes.ok, true);
  assert.equal(blockedRes.report.production.outputs.length, 0, "paid worker with old wage debt remains blocked");
  const volunteerRes = await run(makeDebtHolding(true));
  assert.equal(volunteerRes.ok, true);
  assert.ok(volunteerRes.report.production.outputs.length > 0, "explicit volunteer worker can still work despite old wage debt");
  assert.equal(volunteerRes.preparedHolding.finance.obligations.find((row) => row.id === "old-wage-1")?.outstandingCopper, 20,
    "old unpaid wage debt stays recorded on the ledger until paid");
}
for (const [id, lifecycle, constructionStatus, status, progress] of [
  ["laputa-building-lazaret", "building", "building", "Строится", 3],
  ["laputa-building-warehouse", "planned", "planned", "Проект", 0],
  ["laputa-building-quarry", "active", "built", "Построено"]
]) {
  const building = LAPUTA_IMPORT.holding.buildings.list.find((entry) => entry.id === id);
  assert.ok(building, id);
  assert.equal(building.lifecycle, lifecycle, id);
  assert.equal(building.constructionStatus, constructionStatus, id);
  assert.equal(building.status, status, id);
  if (progress !== undefined) assert.deepEqual([building.buildProgress, building.buildTarget], [progress, 4], id);
}
{
  const building = { lifecycle: "disabled", status: "Построено" };
  normalizeBuilding(building);
  assert.deepEqual([building.constructionStatus, building.status], ["paused", "Не действует"]);
  building.lifecycle = "active";
  building.condition = "damaged";
  normalizeBuilding(building);
  assert.deepEqual([building.constructionStatus, building.status], ["damaged", "Повреждено"]);
  startBuildingRepair(building, 1);
  assert.deepEqual([building.constructionStatus, building.status], ["building", "Ремонт"]);
  advanceBuildingProject(building, 1);
  assert.deepEqual([building.constructionStatus, building.status], ["built", "Построено"]);
}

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
  const culture = normalizeServiceOperation(service("culture", { fulfillsFunctions: ["culture"], consumables: [{ resourceId: "wood", qty: 1 }] }));
  const side = normalizeServiceOperation(service("side", { consumables: [{ resourceId: "medicines", qty: 1 }] }));
  const school = solid("school", [culture, side], { functions: { culture: true } });
  const teacher = { ...worker("teacher", "school", "service:culture", 2), traitsText: "Грамотный", attributes: { wits: 3 } };
  const owner = holding([school], [teacher]);
  const work = { periodKey: "tenday:1", workQd: 2, workerQd: { teacher: 2 } };
  const stopped = (fnId) => buildingServiceBlockReasons(owner, school, fnId).reasons.some((reason) => reason.code === "service-stopped");
  const education = () => EconomyEventDomain._schoolEducationContext.call({ _safeNumber: Number }, owner, work.periodKey);

  assert.equal(stepServiceOperation(owner, school, side, work).blockedReason, "consumables");
  assert.equal(stepServiceOperation(owner, school, culture, work).blockedReason, "consumables");
  assert.deepEqual(Object.keys(school.serviceState.fuelBlockedByFunction).sort(), ["service:culture", "service:side"]);
  assert.equal(stopped("service:culture"), true);
  assert.equal(stopped("service:side"), true);

  owner.storage.resources.push(stock("wood", 1));
  assert.equal(stepServiceOperation(owner, school, culture, work).functionId, "service:culture");
  assert.equal(stopped("service:culture"), false, "a successful retry in the same period clears its own consumable block");
  assert.equal(stopped("service:side"), true, "the sibling service remains blocked");
  assert.equal(school.serviceState.functionId, "service:side");
  assert.deepEqual(education(), { active: true, teacherCount: 1, publicSchool: true }, "the sibling's failure does not stop school education");

  owner.storage.resources.push(stock("medicines", 1));
  assert.equal(stepServiceOperation(owner, school, side, work).functionId, "service:side");
  for (const field of ["fuelBlockedByFunction", "fuelBlocked", "reason", "functionId"]) assert.ok(!Object.hasOwn(school.serviceState, field));
  assert.equal(traceFunctionQd(school.serviceState, "service:culture"), 2);

  assert.equal(stepServiceOperation(owner, school, culture, work).blockedReason, "consumables");
  assert.equal(education().active, false, "the school's own consumable block suppresses education despite earlier work");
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

for (const useWorkerQualification of [true, false]) {
  const line = craft("line", "wood", [], { workQdTotal: 3 }, { runLimit: 1, useWorkerQualification });
  const workshop = solid("shop", [line], { workerProfile: { production: {}, optimalSelectors: ["СИЛ"] } });
  const expert = { ...worker("master", "shop", "craft:line", 4), attributes: { strength: 5 } };
  const owner = holding([workshop], [expert]);
  const schedule = buildProductionWorkSchedule(planProductionLabor(owner).workers);
  assert.deepEqual(schedule[0].get("shop::craft:line").workSlots, [{ workerId: "master", workUnits: useWorkerQualification ? 15000 : 10000 }]);
  const report = (await run(owner)).report.production.operations[0];
  assert.equal(report.completed.length, 1);
  assert.equal(report.workQd, useWorkerQualification ? 2 : 3);
}
{
  const line = craft("line", "wood", [], { workQdTotal: 1, agingQd: 4 }, { runLimit: 2 });
  const workshop = solid("shop", [line]);
  const owner = holding([workshop], []);
  const slot = { workerId: "master", workUnits: 15000 };
  const first = stepCraftOperation(owner, workshop, line, { currentQd: 1, workSlots: [slot] });
  assert.deepEqual([first.workQdUsed, first.workUnitsUsed, first.usedWorkerIds], [1, 15000, ["master"]]);
  assert.deepEqual(first.operation.activeBatches.map((batch) => [batch.workUnitsDone, batch.workQdDone, batch.finishedAtQd]),
    [[10000, 1, 1], [5000, 0.5, null]]);
  const next = stepCraftOperation(owner, workshop, first.operation, { currentQd: 2, workSlots: [slot, { ...slot, workerId: "idle" }] });
  assert.deepEqual([next.workQdUsed, next.workUnitsUsed, next.usedWorkerIds, next.completed], [1, 5000, ["master"], []]);
  assert.equal(stepCraftOperation(owner, workshop, next.operation, { currentQd: 5 }, { storeOutput: storeProductionOutput }).completed.length, 1);
}

const crop = { id: "rye", resourceId: "grain", outputQty: 4, seeds: [{ resourceId: "grain", qty: 1 }],
  sowingSeasons: ["spring"], sowingWorkQd: 1, growingQd: 2, harvestWorkQd: 2, expiryRule: "qd", readyExpiryQd: 3 };
const fieldOp = (extra = {}) => ({ id: "crop", kind: "agriculture", crops: [crop], autoSow: true, ...extra });
for (const [rawMorale, expected, carry] of [[30, 12, 65], [-30, 8, -30], [undefined, 11, 0]]) {
  const owner = holding([], [{ id: "active" }]);
  owner.gm.modifiers = { morale: -30 };
  if (rawMorale !== undefined) owner.gm.moraleSnapshot = { rawMorale };
  // Craft morale modifies labor speed inside workBudget instead of printing or destroying output without raw materials.
  const line = craft("line", "wood", [{ resourceId: "stone", qty: 2 }], { outputs: [{ resourceId: "wood", qty: 11 }], workQdTotal: 2 });
  const workshop = solid("shop", [line]);
  owner.buildings.list = [workshop];
  owner.storage.resources = [stock("stone", 10)];
  const result = stepCraftOperation(owner, workshop, line, { currentQd: 1, workQd: 1 }, { storeOutput: storeProductionOutput });
  const expectedSpeed = rawMorale === 30 ? 15 : rawMorale === -30 ? -30 : 0;
  const expectedUnits = 10_000 * (100 + expectedSpeed) / 100;
  assert.equal(result.workUnitsUsed, expectedUnits, "craft morale must scale workUnits inside workBudget");
  assert.equal(qty(owner, "wood"), 0, "1 QD on a 2-QD craft batch stays in progress without premature output");
  assert.equal(qty(owner, "stone"), 8, "inputs are reserved once per started batch");
  const finished = stepCraftOperation(owner, workshop, result.operation, { currentQd: 2, workQd: 2 }, { storeOutput: storeProductionOutput });
  assert.equal(qty(owner, "wood"), 11, "completed craft batch yields exact recipe output with zero phantom printing or raw loss");
  assert.equal(finished.operation.activeBatches.length, 1,
    "surplus workUnits carry cleanly into the next started batch without rounding away progress");
  assert.equal(finished.operation.activeBatches[0].workUnitsDone, expectedUnits * 3 - 20_000,
    "carried workUnits match exact integer speed math across ticks");
  const op = normalizeAgricultureOperation(fieldOp({ crops: [{ ...crop, outputQty: 22 }], phase: "harvesting", harvestTotalQty: 22 }));
  const field = solid("field", [op]);
  owner.buildings.list = [field];
  const step = stepAgricultureOperation(owner, field, op, { seasonId: "spring", workQd: 1 }, { storeOutput: storeProductionOutput });
  assert.deepEqual([step.harvestedQty, op.harvestedQty, qty(owner, "grain")], [11, 11, expected]);
  assert.equal(normalizeAgricultureOperation(op).moraleYieldRemainder?.["crop:rye"] ?? 0, carry);
  if (rawMorale === 30) {
    const protoOwner = holding([], [{ id: "active" }]);
    protoOwner.gm.moraleSnapshot = { rawMorale: 30 };
    const protoOp = normalizeAgricultureOperation(fieldOp({
      crops: [{ ...crop, id: "__proto__", outputQty: 7, harvestWorkQd: 7, readyExpiryQd: 20 }], phase: "harvesting", harvestTotalQty: 7
    }));
    const protoField = solid("proto-field", [protoOp]);
    protoOwner.buildings.list = [protoField];
    for (let i = 0; i < 7; i++) {
      stepAgricultureOperation(protoOwner, protoField, protoOp, { seasonId: "spring", workQd: 1 }, { storeOutput: storeProductionOutput });
    }
    assert.equal(qty(protoOwner, "grain"), 8, "prefixed crop remainder key survives special IDs such as __proto__");
    assert.equal(normalizeAgricultureOperation(protoOp).moraleYieldRemainder?.["crop:__proto__"], 5);
  }
  for (const [speciesId, product] of [["goats", "milk"], ["poultry", "eggs"]]) {
    const herd = normalizeLivestockOperation(livestock("herd", { speciesId, herd: { adults: 8 } }));
    const pen = solid("pen", [herd]);
    const farm = holding([pen], owner.people.list, [stock("animal-feed", 200)]);
    farm.gm = owner.gm;
    const control = structuredClone(farm);
    control.gm = {};
    const tick = (target) => stepLivestockOperation(target, target.buildings.list[0], target.buildings.list[0].production.operations[0],
      { seasonId: "winter", workQd: 4, careQd: 4 }, { storeOutput: storeProductionOutput });
    for (let day = 0; day < 10; day++) {
      const base = tick(control), adjusted = tick(farm);
      assert.deepEqual([adjusted.feeding, adjusted.stateAfter, adjusted.workQdUsed], [base.feeding, base.stateAfter, base.workQdUsed]);
    }
    const base = qty(control, product);
    assert.ok(base >= 7, product);
    const units = base * (rawMorale === 30 ? 15 : rawMorale ?? 0);
    assert.equal(qty(farm, product), base + Math.trunc(units / 100));
    assert.equal(normalizeLivestockOperation(herd).moraleYieldRemainder?.[product] ?? 0, units % 100 || 0);
  }
}

for (const useWorkerQualification of [true, false]) {
  const field = solid("field");
  const owner = holding([field], [], [stock("grain", 1)]);
  let op = normalizeAgricultureOperation(fieldOp({ useWorkerQualification,
    crops: [{ ...crop, outputQty: 7, sowingWorkQd: 4, harvestWorkQd: 4, readyExpiryQd: 8 }] }));
  const step = () => {
    op = normalizeAgricultureOperation(op);
    return stepAgricultureOperation(owner, field, op, { seasonId: "spring",
      workSlots: [{ workerId: "master", workUnits: 15000 }] }, { storeOutput: storeProductionOutput });
  };
  const count = useWorkerQualification ? 3 : 4;
  for (let index = 0; index < count; index++) assert.deepEqual(step().usedWorkerIds, ["master"]);
  assert.deepEqual([op.phase, op.phaseProgressQd, op.phaseWorkUnits], ["growing", 0, 0]);
  assert.equal(step().workQdUsed, 0);
  assert.equal(op.phaseProgressQd, 1);
  assert.equal(step().workUnitsUsed, 0);
  assert.equal(op.phase, "ready");
  assert.deepEqual(Array.from({ length: count }, () => step().harvestedQty), useWorkerQualification ? [2, 3, 2] : [1, 2, 2, 2]);
  assert.equal(qty(owner, "grain"), 7);
  assert.equal(op.phase, "empty");
}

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
  const damaged = await run(draft, 40, undefined, {}, "damaged");
  assert.equal(damaged.report.production.operations[0].workQd, 0);
  assert.equal(damaged.report.production.operations[2].caredDays, 0);
  assert.ok(damaged.report.production.operations[2].warnings.some((warning) => warning.includes("стадом")));
  const repairDraft = damaged.preparedHolding;
  const damagedBuilding = repairDraft.buildings.list[0];
  startBuildingRepair(damagedBuilding, 1);
  assignFixtureCrew(repairDraft, damagedBuilding);
  const restored = await run(repairDraft, 80, { constructionDependencies }, {}, "restored");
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

  // 4. Agriculture phaseProgressQd validation against active phase duration + consistent partial harvest
  const harvestCrop = { ...crop, harvestWorkQd: 4, outputQty: 10 };
  assert.throws(() => normalizeAgricultureOperation(fieldOp({ crops: [harvestCrop], phase: "harvesting", phaseProgressQd: 6, harvestTotalQty: 10 })), TypeError);
  const validHarvest = normalizeAgricultureOperation(fieldOp({ crops: [harvestCrop], phase: "harvesting", phaseProgressQd: 3, harvestTotalQty: 10, harvestedQty: 7 }));
  const harvestOwner = holding([solid("field", [validHarvest])], []);
  const harvestStep = stepAgricultureOperation(harvestOwner, harvestOwner.buildings.list[0], validHarvest,
    { seasonId: "spring", workQd: 1 }, { storeOutput: storeProductionOutput });
  assert.equal(harvestStep.harvestedQty, 3);
  assert.equal(qty(harvestOwner, "grain"), 3);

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

{
  // Independent audit regression checks (PR #35)
  // A. Public workshop taking wood from hidden GM room: player demolition must return neutral block
  const gmRoom = solid("gm-vault", [], { visibility: "gm", functions: { storage: true }, storage: { capacity: 100 } });
  const pubShop = solid("pub-shop", [craft("beam", "planks", [{ resourceId: "wood", qty: 2 }], { workQdTotal: 2 }),
    fieldOp({ phase: "growing", crops: [{ ...crop, growingQd: 100 }] })]);
  const hiddenRoomFixture = holding([gmRoom, pubShop], [worker("carp", "pub-shop", "craft:beam", 1)],
    [stock("wood", 2, { roomId: "gm-vault" })]);
  const ranHidden = await run(hiddenRoomFixture);
  assert.deepEqual(planBuildingDemolitionV74(ranHidden.preparedHolding, "pub-shop", { user: player }), { ok: false, blocked: true });
  const gmDem = planBuildingDemolitionV74(ranHidden.preparedHolding, "pub-shop", { user: gm });
  assert.equal(gmDem.ok, true);
  assert.equal(gmDem.craft[0].returned[0].roomId, "gm-vault");
  assert.equal(gmDem.crops[0].expectedQty, 4);
  assert.equal(gmDem.crops[0].lostQty, 4);
  const pubOnly = holding([solid("pub-only", [fieldOp({ phase: "growing", crops: [{ ...crop, growingQd: 100 }] })])], []);
  const playerDem = planBuildingDemolitionV74(pubOnly, "pub-only", { user: player });
  assert.equal(playerDem.ok, true);
  assert.equal(playerDem.building, undefined);
  assert.equal(playerDem.crops[0].lostQty, 4);

  // B. Old wage debt: paid in T2 without accruing T2 wage -> worker stays blocked in T2, works in T3
  const wageHall = solid("hall", [service("paid", { finance: { dailyRateCopper: 10, operatingUpkeepCopper: 0 } })]);
  const wageOwner = holding([wageHall], [worker("clerk", "hall", "service:paid", 2, { volunteer: false })],
    [stock("preserved-meat", 100)], 0);
  const w1 = await prepareTendaysV74({ data: { holdings: [wageOwner], meta: {} }, holdingId: wageOwner.id, qd: 40, operationId: "wage-t1" });
  assert.equal(w1.preparedHolding.buildings.list[0].serviceState, undefined);
  const w2Input = structuredClone(w1.preparedHolding);
  w2Input.storage.moneyCopper = 30;
  const w2 = await prepareTendaysV74({ data: { holdings: [w2Input], meta: {} }, holdingId: w2Input.id, qd: 40, operationId: "wage-t2" });
  assert.equal(w2.preparedHolding.storage.moneyCopper, 20, "pays only old 10-copper wage debt in T2");
  assert.equal(w2.preparedHolding.buildings.list[0].serviceState, undefined, "worker stays blocked during debt-clearance tenday");
  const w3 = await prepareTendaysV74({ data: { holdings: [w2.preparedHolding], meta: {} }, holdingId: w2.preparedHolding.id, qd: 40, operationId: "wage-t3" });
  assert.equal(w3.preparedHolding.storage.moneyCopper, 13, "pays T3 wage (-10) and earns fixed income (+3)");
  assert.deepEqual(w3.preparedHolding.buildings.list[0].serviceState.workedQdByFunction, { "service:paid": 2 });

  // C. Internal demand excludes expired perishable stock at +40 boundary
  const stall = solid("stall", [service("sell", { revenueMode: "internal-demand", fixedIncomeCopper: 0,
    fulfillsFunctions: ["income"], demandProfile: { throughputUnits: 100, sourceIds: ["population"] } })]);
  const perishableOwner = holding([stall], [worker("clerk", "stall", "service:sell", 2)],
    [stock("food-protein", 100, { shelfLifeQd: 5, forSale: true, basePriceCopper: 1 }), stock("preserved-meat", 50)]);
  const expiredSale = await run(perishableOwner);
  assert.equal(expiredSale.report.trade.sold, 0, "expired meat at +40 must not be sold by internal demand");
  assert.equal(qty(expiredSale.preparedHolding, "food-protein"), 0, "all 100 expired meat units spoil at period end");

  // D. Catalog operating upkeep on inn: 0 when empty, single 12-copper charge when 1 or 2 operations work
  const emptyInn = instantiateBuildingV74("inn", { id: "inn-1", lifecycle: "active" });
  const innEmptyRun = await run(holding([emptyInn], [], [stock("preserved-meat", 20)], 500));
  assert.equal(innEmptyRun.report.finance.currentObligations.filter((o) => o.kind === "building-operating-upkeep").length, 0);
  const innOneOp = emptyInn.production.operations[0];
  assert.equal(emptyInn.activation.anyWorkingFunction, false);
  for (const functionId of ["craft:line-grain-porridge", "service:inn-host"]) {
    const staff = ["first", "second"].map((id) => worker(id, "inn-1", functionId, 18));
    const result = await run(holding([structuredClone(emptyInn)], staff, [stock("grain", 240), stock("fuel-solid", 20)], 500));
    const owner = result.preparedHolding, inn = owner.buildings.list[0];
    assert.equal(result.report.production.operations.find((op) => op.functionId === functionId).workQd, 36, functionId);
    assert.equal(buildingConfirmedSocialStatus(owner, inn, "culture").active, functionId === "service:inn-host", functionId);
  }
  const innOneRun = await run(holding([structuredClone(emptyInn)], [worker("cook", "inn-1", `craft:${innOneOp.id}`, 4)],
    [stock("preserved-meat", 20)], 500));
  const oneOpObls = innOneRun.report.finance.currentObligations.filter((o) => o.kind === "building-operating-upkeep");
  assert.equal(oneOpObls.length, 1);
  assert.equal(oneOpObls[0].dueCopper, 12);
  const innTwoCrafts = await run(holding([structuredClone(emptyInn)], [
    worker("cook1", "inn-1", `craft:${innOneOp.id}`, 4),
    worker("cook2", "inn-1", `craft:${emptyInn.production.operations[1].id}`, 4)
  ], [stock("preserved-meat", 50)], 500));
  const twoCraftObls = innTwoCrafts.report.finance.currentObligations.filter((o) => o.kind === "building-operating-upkeep");
  assert.equal(twoCraftObls.length, 1);
  assert.equal(twoCraftObls[0].dueCopper, 12);
  const innTwoRun = await run(holding([structuredClone(emptyInn)], [
    worker("cook", "inn-1", `craft:${innOneOp.id}`, 4),
    worker("host", "inn-1", "service:inn-host", 4)
  ], [stock("preserved-meat", 50)], 500));
  const twoOpObls = innTwoRun.report.finance.currentObligations.filter((o) => o.kind === "building-operating-upkeep");
  assert.equal(twoOpObls.length, 2, "building shared operation (12) + inn-host service upkeep (12), matching v73");
  assert.equal(twoOpObls.reduce((sum, o) => sum + o.dueCopper, 0), 24);

  // E. buildingConfirmedSocialStatus parity & fire-station requiredAnyBuildingIds prerequisites
  const sellerOp = service("seller", { revenueMode: "internal-demand", fixedIncomeCopper: 0, fulfillsFunctions: ["income", "culture"],
    demandProfile: { throughputUnits: 1, sourceIds: ["population"], service: { enabled: true, units: 1, categoryTag: "service.inn", basePriceCopper: 1 } } });
  const marketBld = solid("market", [sellerOp], { templateId: "market", bonuses: { culture: 3 } });
  const marketFixture = holding([marketBld], [worker("seller", "market", "service:seller", 2)], [stock("preserved-meat", 100)]);
  const marketTwo = await run(marketFixture, 80);
  const confirmedSocial = buildingConfirmedSocialStatus(marketTwo.preparedHolding, marketTwo.preparedHolding.buildings.list[0], "culture");
  assert.equal(confirmedSocial.active, true);
  assert.equal(confirmedSocial.functionId, "service:seller");
  assert.equal(confirmedSocial.workforce.qd, 2);
  assert.equal(marketTwo.report.trade.sold, 2);
  assert.equal(marketTwo.report.trade.sales.length, 2, "multi-tenday report merges trade.sales across all periods");

  assert.match(tendayProductionReportRows({ production: { outputs: [{ resourceId: "eggs", name: "eggs", qty: 3 }] } }).produced[0], /Яйца/);
  for (const qualified of [false, true]) {
    const clinic = instantiateBuildingV74("lazaret", { id: "clinic", lifecycle: "active" });
    const doctor = worker("doctor", clinic.id, "service:care", 18);
    doctor.background = qualified ? "лекарь" : "плотник";
    const owner = holding([clinic], [doctor], [stock("medical-supplies", 2), stock("preserved-meat", 20)], 200);
    const status = buildingServiceBlockReasons(owner, clinic, "medical");
    assert.equal(status.active, qualified);
    if (!qualified) assert.match(status.reasons.find((row) => row.code === "composition-missing").text, /МЕДИЦИНА/);
    const result = await run(owner);
    const operation = result.report.production.operations[0];
    assert.equal(operation.workQd, qualified ? 18 : 0);
    assert.deepEqual(operation.warnings, qualified ? [] : ["composition-missing"]);
    assert.equal(qty(result.preparedHolding, "medical-supplies"), qualified ? 1 : 2);
    assert.equal(Boolean(operation.ready), qualified);
  }
  const fireStation = instantiateBuildingV74("fire-station", { id: "fire-1", lifecycle: "active" });
  const cc = instantiateBuildingV74("construction-center", { id: "cc-1", lifecycle: "active" });
  const fireWorker = { id: "firefighter", traitsText: "Храбрец", age: 30, name: "firefighter", attributes: { strength: 4, agility: 4, wits: 4, empathy: 4 },
    skills: { endurance: 3, move: 3, scouting: 3 },
    workAllocations: [{ id: "ff-task", sourceId: "fire-1", functionId: "service:service", normalQd: 18, volunteer: true }] };
  const fireNoWater = await run(holding([structuredClone(fireStation), structuredClone(cc)], [structuredClone(fireWorker)], [stock("preserved-meat", 20)], 200));
  assert.deepEqual(fireNoWater.report.production.operations[0].warnings, ["prerequisites"]);
  assert.equal(fireNoWater.report.production.operations[0].workQd, 0);
  const well = instantiateBuildingV74("well", { id: "well-1", lifecycle: "active" });
  const fireWithWell = await run(holding([structuredClone(fireStation), structuredClone(cc), well], [structuredClone(fireWorker)], [stock("preserved-meat", 20)], 200));
  assert.equal(fireWithWell.report.production.operations[0].workQd, 18);

  // F. dependencyHash includes catalog snapshot (matches tendayDependencySnapshot)
  const depDataA = { holdings: [holding([solid("hall", [service("paid")])], [])], meta: {}, catalog: { resources: [{ id: "r1", name: "A" }] } };
  const depDataB = { holdings: [holding([solid("hall", [service("paid")])], [])], meta: {}, catalog: { resources: [{ id: "r1", name: "B" }] } };
  const depResA = await prepareTendaysV74({ data: depDataA, holdingId: "test", qd: 40, operationId: "dep-a" });
  const depResB = await prepareTendaysV74({ data: depDataB, holdingId: "test", qd: 40, operationId: "dep-b" });
  const depDataRace = { ...depDataA, catalog: { ...depDataA.catalog, races: [{ id: "elf", countrySharePct: 40 }] } };
  const depResRace = await prepareTendaysV74({ data: depDataRace, holdingId: "test", qd: 40, operationId: "dep-race" });
  assert.equal(depResA.dependencyHash, stableDataHash(tendayDependencySnapshot(depDataA, "test")));
  assert.notEqual(depResA.dependencyHash, depResB.dependencyHash);
  assert.notEqual(depResA.dependencyHash, depResRace.dependencyHash, "editing catalog.races must invalidate tenday dependencyHash");

  // G. Strict v74 content-pack validation
  assert.equal(validateBuildingContentPackV74(pack([solid("neg-cap", [], { labor: { version: 2, capacityQd: -30 } })])).ok, false);
  assert.equal(validateBuildingContentPackV74(pack([solid("bad-ref", [], { requiredBuildingIds: ["nonexistent-building"] })])).ok, false);
  assert.equal(validateBuildingContentPackV74(pack([solid("bad-src", [service("s", { revenueMode: "internal-demand", fixedIncomeCopper: 0,
    demandProfile: { sourceIds: [123] } })])])).ok, false);

  // H. Politics influenceGained matches actual holding gain
  const townHall = instantiateBuildingV74("town-hall", { id: "th-1", lifecycle: "active" });
  const polHolding = holding([townHall], [worker("rep", "th-1", "service:service", 18)], [stock("preserved-meat", 50)], 500);
  polHolding.politics = { version: 1, influence: 0, lastProcessedPeriodIndex: 0 };
  const polRun = await run(polHolding, 40, { politicsContext: () => ({ available: true, culture: 30 }) });
  assert.equal(polRun.preparedHolding.politics.influence, polRun.report.politics.influenceGained);
  assert.ok(polRun.report.politics.influenceGained >= 1);

  const paidService = (money) => holding([solid("hall", [service("secret", { visibility: "gm", fixedIncomeCopper: 0,
    finance: { operatingUpkeepCopper: 4 } })])], [worker("clerk", "hall", "service:secret", 2)], [stock("preserved-meat", 50)], money);
  const double = await run(paidService(8), 80);
  assert.equal(double.report.finance.planned, 2);
  assert.equal(double.report.finance.paidCopper, 8);
  assert.equal(double.report.finance.payments.length, 2);
  assert.deepEqual(double.report.finance.obligations.map((row) => row.id), double.report.finance.payments.map((row) => row.obligationId));
  for (const money of [4, 0]) {
    const first = await run(paidService(money));
    const owner = first.preparedHolding;
    owner.buildings.list[0].production.operations = [];
    owner.people.list[0].workAllocations = [];
    owner.storage.moneyCopper = 4;
    const { report } = money ? first : await run(owner, 40, undefined, {}, "settle-secret");
    assert.equal(report.finance.obligations[0].id, first.report.finance.currentObligations[0].id);
    assert.equal(report.finance.obligations[0].paidCopper, 4);
    const projected = projectTendayReportV74(owner, report, player);
    assert.doesNotMatch(JSON.stringify(projected), /service:secret/);
    assert.ok(!projected.ledger.some((row) => row.qty === -4));
    assert.ok(projectTendayReportV74(owner, report, gm).ledger.some((row) => row.functionId === "service:secret" && row.qty === -4));
  }

  const dairy = solid("dairy", [craft("cheese", "cheese", [{ resourceId: "milk", qty: 1 }], { workQdTotal: 50 })]);
  const aged = await run(holding([dairy], [worker("maker", "dairy", "craft:cheese", 18)],
    [stock("milk", 2, { shelfLifeQd: 40 }), stock("preserved-meat", 50)]));
  const cheese = aged.preparedHolding.buildings.list[0].production.operations[0];
  const [batch] = cheese.activeBatches;
  assert.equal(batch.startedAtQd, 0);
  assert.equal(batch.inputReceipt.refundableInputs[0].originalAgeQd, 0);
  assert.equal(qty(aged.preparedHolding, "milk"), 0);
  const cancelled = cancelCraftBatch(aged.preparedHolding, cheese, batch.batchId, { currentQd: 40 });
  assert.equal(cancelled.discardedQty, 1);
  assert.equal(qty(cancelled.holding, "milk"), 0);

  // I. Pure D1 transitive chain: grain (+4) -> mill -> animal-feed -> herd (no pre-existing feed)
  const d1Mill = solid("mill", [craft("feed", "animal-feed", [{ resourceId: "grain", qty: 1 }])]);
  const d1Pen = solid("pen", [livestock("goats", { feedingMode: "stored" })]);
  const d1Owner = holding([d1Mill, d1Pen], [worker("miller", "mill", "craft:feed", 18), worker("herder", "pen", "livestock:goats", 10)],
    [stock("preserved-meat", 100)], 200);
  const d1Transport = { version: 2, clockQd: 0, runs: [] };
  const d1Svc = [{ id: "grain-4", kind: "regular", from: "src", to: "test", firstQd: 1, intervalQd: 80,
    capacity: 100, loadingQd: 1, travelQd: 2, unloadingQd: 1, dispatchCopper: 1, riskBps: 0 }];
  const d1Plan = planTransportChain({ cargo: [{ lotId: "grain", resourceId: "grain", name: "grain", qty: 10, unitLoad: 1, unitCopper: 1 }],
    services: d1Svc, runs: d1Transport.runs });
  bookTransportOrder({ state: d1Transport, holding: d1Owner, plan: d1Plan, services: d1Svc, id: "grain-in", direction: "inbound" });
  const d1Two = await run(d1Owner, 80, undefined, { transportV2: d1Transport });
  assert.equal(d1Two.report.notices.filter((line) => line.includes("Грузы, прибывшие")).length, 1);
  assert.equal(d1Two.report.production.periods[0].operations[0].started.length, 0);
  assert.equal(d1Two.report.production.periods[0].operations[1].feedConsumed, 0);
  assert.ok(d1Two.report.production.periods[1].operations[0].completed.length > 0);
  assert.ok(d1Two.report.production.periods[1].operations[1].feedConsumed > 0);
}

{
  // Root-cause audit regression checks (PR #35 round 2)
  // 1. Operation upkeep depends on base upkeep + old base debt blocks building even with 0 operating upkeep
  const baseDepBld = solid("hall", [service("paid", { finance: { dailyRateCopper: 0, operatingUpkeepCopper: 3 } })],
    { baseUpkeepMonthlyCopper: 30 });
  const baseDepRes = await prepareTendaysV74({
    data: { holdings: [holding([baseDepBld], [worker("clerk", "hall", "service:paid", 2)], [stock("preserved-meat", 50)], 3)], meta: {} },
    holdingId: "test", qd: 40, operationId: "base-dep-1"
  });
  const baseObl = baseDepRes.report.finance.currentObligations.find((o) => o.kind === "building-base-upkeep");
  const opObl = baseDepRes.report.finance.currentObligations.find((o) => o.kind === "building-operating-upkeep");
  assert.equal(baseObl.paidCopper, 0, "base upkeep (10) cannot be paid from 3 copper");
  assert.equal(opObl.paidCopper, 0, "dependent operation upkeep (3) must not be paid while base upkeep is unpaid");
  assert.equal(baseDepRes.preparedHolding.storage.moneyCopper, 3, "treasury keeps all 3 copper instead of paying blocked operation");
  assert.equal(baseDepRes.preparedHolding.buildings.list[0].serviceState, undefined);

  const zeroOpBld = solid("hall", [service("paid", { finance: { dailyRateCopper: 0, operatingUpkeepCopper: 0 } })],
    { baseUpkeepMonthlyCopper: 3 });
  const b1 = await prepareTendaysV74({
    data: { holdings: [holding([zeroOpBld], [worker("clerk", "hall", "service:paid", 2)], [stock("preserved-meat", 100)], 0)], meta: {} },
    holdingId: "test", qd: 40, operationId: "base-debt-1"
  });
  assert.equal(b1.preparedHolding.buildings.list[0].serviceState, undefined);
  const b2In = structuredClone(b1.preparedHolding);
  b2In.storage.moneyCopper = 10;
  const b2 = await prepareTendaysV74({ data: { holdings: [b2In], meta: {} }, holdingId: "test", qd: 40, operationId: "base-debt-2" });
  assert.equal(b2.preparedHolding.buildings.list[0].serviceState, undefined, "building with old base debt stays blocked during clearance tenday");
  const b3 = await prepareTendaysV74({ data: { holdings: [b2.preparedHolding], meta: {} }, holdingId: "test", qd: 40, operationId: "base-debt-3" });
  assert.deepEqual(b3.preparedHolding.buildings.list[0].serviceState.workedQdByFunction, { "service:paid": 2 });

  // 2. Resident wageDailyOverrideCopper, volunteerLabor, financePriority
  const wageBld = solid("hall", [service("a", { finance: { dailyRateCopper: 10, operatingUpkeepCopper: 0 } }),
    service("b", { finance: { dailyRateCopper: 10, operatingUpkeepCopper: 0 } })]);
  const wCustom = { ...worker("w-override", "hall", "service:a", 2, { volunteer: false }), wageDailyOverrideCopper: 30, financePriority: 20 };
  const wVol = { ...worker("w-vol", "hall", "service:a", 2, { volunteer: false }), volunteerLabor: true };
  const wHighPrio = { ...worker("w-prio", "hall", "service:b", 2, { volunteer: false }), financePriority: 5 };
  const wageRes = await prepareTendaysV74({
    data: { holdings: [holding([wageBld], [wCustom, wVol, wHighPrio], [stock("preserved-meat", 100)], 10)], meta: {} },
    holdingId: "test", qd: 40, operationId: "wage-prio"
  });
  const obls = wageRes.report.finance.currentObligations.filter((o) => o.kind === "wage");
  assert.equal(obls.find((o) => o.recipientId === "w-vol"), undefined, "resident volunteerLabor pays 0 wage");
  assert.equal(obls.find((o) => o.recipientId === "w-override").dueCopper, 30, "personal wageDailyOverrideCopper respected");
  assert.equal(obls.find((o) => o.recipientId === "w-prio").paidCopper, 10, "higher financePriority paid first");
  assert.equal(obls.find((o) => o.recipientId === "w-override").paidCopper, 0);

  // 3. Demolition shared draft (1-slot room) + pre-check blocks bad clock on hidden craft op
  const tinyStore = solid("tiny-store", [], { functions: { storage: true }, storage: { capacity: 1 } });
  const twoCraftShop = solid("two-craft", [
    craft("c1", "planks", [{ resourceId: "wood", qty: 1 }], { workQdTotal: 2 }),
    craft("c2", "planks", [{ resourceId: "wood", qty: 1 }], { workQdTotal: 2 })
  ]);
  const sharedDemOwner = holding([tinyStore, twoCraftShop], [
    worker("c1w", "two-craft", "craft:c1", 1),
    worker("c2w", "two-craft", "craft:c2", 1)
  ], [stock("wood", 2, { roomId: "tiny-store" })]);
  const ranShared = await run(sharedDemOwner);
  const sharedDem = planBuildingDemolitionV74(ranShared.preparedHolding, "two-craft", { user: gm });
  assert.equal(sharedDem.craft[0].returned[0].roomId, "tiny-store");
  assert.equal(sharedDem.craft[1].returned[0].roomId, "outdoors", "second refund spills to outdoors on shared draft");

  const badClockHidden = solid("pub-bad-clock", [craft("secret", "planks", [{ resourceId: "wood", qty: 1 }], { workQdTotal: 2 }, {
    visibility: "gm",
    activeBatches: [{ batchId: "secret:999:1", startedAtQd: 999, workQdDone: 1, finishedAtQd: null,
      recipeSnapshot: { outputs: [{ resourceId: "planks", qty: 1 }], workQdTotal: 2, agingQd: 0, shelfLifeQd: null },
      inputReceipt: { refundableInputs: [{ resourceId: "wood", qty: 1, lotId: "lot-wood", sourceRoomId: "outdoors", originalAgeQd: 0, shelfLifeQd: null }], fuelConsumedOnStart: [] } }]
  })]);
  assert.deepEqual(planBuildingDemolitionV74(holding([badClockHidden], []), "pub-bad-clock", { user: player, currentQd: 40 }), { ok: false, blocked: true });

  // 4. Fire-station with unstaffed waterworks (mode: "service") vs staffed waterworks
  const fs = instantiateBuildingV74("fire-station", { id: "fs-1", lifecycle: "active" });
  const cc2 = instantiateBuildingV74("construction-center", { id: "cc-2", lifecycle: "active" });
  const ww = instantiateBuildingV74("waterworks", { id: "ww-1", lifecycle: "active" });
  const ff = { id: "ff", traitsText: "Храбрец", age: 30, name: "ff", attributes: { strength: 4, agility: 4, wits: 4, empathy: 4 },
    workAllocations: [{ id: "ff-t", sourceId: "fs-1", functionId: "service:service", normalQd: 18, volunteer: true }] };
  const fsUnstaffedWw = await run(holding([structuredClone(fs), structuredClone(cc2), structuredClone(ww)], [structuredClone(ff)], [stock("preserved-meat", 50)], 200));
  assert.deepEqual(fsUnstaffedWw.report.production.operations[0].warnings, ["prerequisites"]);
  assert.equal(fsUnstaffedWw.report.production.operations[0].workQd, 0);
  const wwWorker = { id: "ww-w", age: 30, name: "ww-w", traitsText: "Мастеровой", attributes: { strength: 4, agility: 4, wits: 4, empathy: 4 },
    skills: { crafting: 3 },
    workAllocations: [{ id: "ww-t", sourceId: "ww-1", functionId: "service:service", normalQd: 18, volunteer: true }] };
  const fsStaffedWw = await run(holding([structuredClone(fs), structuredClone(cc2), structuredClone(ww)], [structuredClone(ff), wwWorker], [stock("preserved-meat", 50)], 200));
  assert.equal(fsStaffedWw.report.production.operations[0].workQd, 18);

  // 5. Catalog resource in snapshot preserved (not degraded to "custom")
  const catCraft = solid("lab", [craft("kit", "audit-kit", [{ resourceId: "wood", qty: 1 }])]);
  const catData = {
    holdings: [holding([catCraft], [worker("tech", "lab", "craft:kit", 1)], [stock("wood", 2), stock("preserved-meat", 20)])],
    meta: {},
    catalog: { resources: [{ id: "audit-kit", label: "Набор аудита", category: "materials", unitLoad: 1, basePriceCopper: 5 }] }
  };
  const catRes = await prepareTendaysV74({ data: catData, holdingId: "test", qd: 40, operationId: "cat-kit" });
  assert.equal(catRes.preparedHolding.storage.resources.some((r) => r.resourceId === "audit-kit" && r.qty === 1), true);
  assert.equal(catRes.preparedHolding.storage.resources.some((r) => r.resourceId === "custom"), false);

  // 6. Food already expired on entry (mothballed cellar) is not eaten
  const cellar = solid("cellar", [], { functions: { storage: true }, storage: { capacity: 100, profileId: "food", shelfLifeMultiplier: 2 } });
  const staleFoodOwner = holding([cellar], [worker("eater", "cellar", "storage", 0)],
    [stock("bread", 30, { roomId: "cellar", batches: [{ id: "stale-bread", qty: 30, ageQd: 60 }] })], 0);
  staleFoodOwner.finance = { buildingStates: { cellar: { mothballed: true } } };
  const staleFoodRes = await run(staleFoodOwner);
  assert.equal(staleFoodRes.report.food.eaten, 0, "bread already expired on entry in mothballed cellar must not be eaten");
  assert.equal(qty(staleFoodRes.preparedHolding, "bread"), 0);

  // 7. Strict validator checks + agriculture consistent harvestedQty
  assert.equal(validateBuildingContentPackV74(pack([solid("neg-st", [], { storage: { capacity: -5 } })])).ok, false);
  assert.equal(validateBuildingContentPackV74(pack([solid("neg-hs", [], { housing: { capacity: -1 } })])).ok, false);
  assert.equal(validateBuildingContentPackV74(pack([solid("bad-op-req", [service("s", { prerequisites: [{ buildingId: "ghost-bld" }] })])])).ok, false);
  assert.equal(validateBuildingContentPackV74(pack([solid("bad-tags", [service("s", { revenueMode: "internal-demand", fixedIncomeCopper: 0, demandProfile: { allowedTags: [123] } })])])).ok, false);
  assert.equal(validateBuildingContentPackV74(pack([solid("bad-res", [craft("c", "typo-wood", [])])])).ok, false);
  assert.equal(validateBuildingContentPackV74({
    schema: "fbl-skyhold.content-pack", formatVersion: 1, id: "pack-with-res",
    content: { resources: [{ id: "sky-crystal", label: "Небесный кристалл", category: "materials" }], buildings: [solid("ok-res", [craft("c", "sky-crystal", [])])] }
  }).ok, true);
  assert.throws(() => normalizeAgricultureOperation(fieldOp({ crops: [{ ...crop, harvestWorkQd: 4, outputQty: 10 }],
    phase: "harvesting", phaseProgressQd: 3, harvestTotalQty: 10, harvestedQty: 0 })), TypeError);
}

{
  // CodeRabbit PR #35 round-2 regression checks (10 findings)
  // 1. Standalone D1 direct inbound feed (without mill or initial feed)
  const directPen = solid("pen", [livestock("goats", { feedingMode: "stored" })]);
  const directOwner = holding([directPen], [worker("herder", "pen", "livestock:goats", 10)], [stock("preserved-meat", 100)], 200);
  const directTransport = { version: 2, clockQd: 0, runs: [] };
  const directSvc = [{ id: "feed-40", kind: "regular", from: "src", to: "test", firstQd: 1, intervalQd: 80,
    capacity: 100, loadingQd: 1, travelQd: 38, unloadingQd: 1, dispatchCopper: 1, riskBps: 0 }];
  const directPlan = planTransportChain({ cargo: [{ lotId: "feed", resourceId: "animal-feed", name: "animal-feed", qty: 10, unitLoad: 1, unitCopper: 1 }],
    services: directSvc, runs: directTransport.runs });
  bookTransportOrder({ state: directTransport, holding: directOwner, plan: directPlan, services: directSvc, id: "feed-in", direction: "inbound" });
  const directTwo = await run(directOwner, 80, undefined, { transportV2: directTransport });
  assert.equal(directTwo.report.production.periods[0].operations[0].feedConsumed, 0);
  assert.ok(directTwo.report.production.periods[1].operations[0].feedConsumed > 0);

  // 2 & 3. building-service: anyWorkingFunction confirms craft op + mode:"service" dependency enforced for resolved service:rite
  const anyBld = solid("any-bld", [craft("tools", "iron-ingot", []), service("host", { fulfillsFunctions: ["culture"], minQd: 2 })], {
    functions: { production: true, culture: true }, activation: { anyWorkingFunction: true, minOperationalQd: 2 },
    serviceState: { periodKey: "tenday:1", workedQdByFunction: { "craft:tools": 2 },
      workedQdByWorkerAndFunction: { smith: { "craft:tools": 2 } }, activeWorkerIdsByFunction: { "craft:tools": ["smith"] } }
  });
  const anyOwner = holding([anyBld], [worker("smith", "any-bld", "craft:tools", 2)]);
  anyOwner.gm.calendaria.lastQd = 40;
  assert.equal(buildingConfirmedSocialStatus(anyOwner, anyBld, "").active, true);

  const riteBld = solid("rite-bld", [service("rite", { fulfillsFunctions: ["culture"], minQd: 2 })], {
    functions: { culture: true }, requiredBuildingIds: ["well"], prerequisiteModes: { well: "service" }
  });
  const riteOwner = holding([riteBld], [worker("priest", "rite-bld", "service:rite", 2)]);
  assert.equal(buildingServiceBlockReasons(riteOwner, riteBld, "culture").active, false, "missing service-mode well must block culture");

  // 4. Agriculture phase="ready" without harvestTotalQty preserves total across partial harvest + re-normalization
  const readyOp = normalizeAgricultureOperation(fieldOp({ crops: [{ ...crop, harvestWorkQd: 4, outputQty: 10 }], phase: "ready" }));
  assert.equal(readyOp.harvestTotalQty, 10);
  const readyOwner = holding([solid("field", [readyOp])], []);
  const partialStep = stepAgricultureOperation(readyOwner, readyOwner.buildings.list[0], readyOp,
    { seasonId: "spring", workQd: 1 }, { storeOutput: storeProductionOutput });
  assert.equal(partialStep.harvestedQty, 2);
  assert.doesNotThrow(() => normalizeAgricultureOperation(readyOp));

  // 5. Demand excludes ship crew resting on ship (holding passed to isResidentInPopulation)
  const crewShop = solid("shop", [service("sell", { revenueMode: "internal-demand", fixedIncomeCopper: 0, fulfillsFunctions: ["income"],
    demandProfile: { throughputUnits: 100, sourceIds: ["population"] } })]);
  const crewOwner = holding([crewShop], [
    worker("clerk", "shop", "service:sell", 2),
    { id: "sailor", age: 30, name: "sailor", workAllocations: [] }
  ], [stock("wood", 50, { forSale: true, basePriceCopper: 10 }), stock("preserved-meat", 50)]);
  crewOwner.special = { ships: { list: [{ id: "ship-1", name: "Skiff", status: "docked", crewResidentIds: ["sailor"] }] } };
  const crewRes = await run(crewOwner);
  assert.equal(crewRes.report.trade.sold, 1, "only the 1 non-crew resident contributes 10 copper (buying 1 wood, not 2)");
  assert.equal(economyLedgerTotals(crewRes.report.ledger.filter((row) => row.domain === "trade")).resourcesOut, 1, "resource sale records negative inventory ledger row");
  assert.equal(economyLedgerTotals(crewRes.report.ledger.filter((row) => row.domain === "food")).resourcesOut, 10, "food consumption records negative inventory ledger row");

  // 6. Labor excludes worker with old wage debt BEFORE consuming maxQd so worker B gets the slot
  const capShop = solid("cap-shop", [service("job", { maxQd: 2, minQd: 2, finance: { dailyRateCopper: 5, operatingUpkeepCopper: 0 } })]);
  const capOwner = holding([capShop], [
    worker("a-debtor", "cap-shop", "service:job", 2, { volunteer: false }),
    worker("b-clean", "cap-shop", "service:job", 2, { volunteer: false })
  ], [stock("preserved-meat", 100)], 20);
  capOwner.finance = { obligations: [{ id: "old-a", kind: "wage", recipientKind: "resident", recipientId: "a-debtor",
    sourceId: "a-debtor", periodKey: "tenday:0", periodIndex: 0, dueCopper: 5, paidCopper: 0, waivedCopper: 0, status: "unpaid" }] };
  const capRes = await prepareTendaysV74({ data: { holdings: [capOwner], meta: {} }, holdingId: "test", qd: 40, operationId: "cap-debt" });
  assert.deepEqual(capRes.preparedHolding.buildings.list[0].serviceState.activeWorkerIdsByFunction["service:job"], ["b-clean"]);
  assert.equal(economyLedgerTotals(capRes.report.ledger).moneyOut, 10, "actual finance payments (5 old + 5 new) recorded in report.ledger");

  // 7. Livestock rejects capacity/adults > 100000 before normalization, accepts 100000
  assert.throws(() => normalizeLivestockOperation(livestock("goats", { profile: { capacity: 100_001 }, herd: { adults: 100_001 } })), TypeError);
  assert.equal(normalizeLivestockOperation(livestock("goats", { profile: { capacity: 100_000 }, herd: { adults: 100_000 } })).herd.adults, 100_000);

  // 8. Demolishing a hidden GM building keeps all move/spoilage log entries hidden from players, while public demolition stays visible
  const hiddenVault = solid("gm-vault-del", [], { name: "Тайный бункер", visibility: "gm", functions: { storage: true } });
  const publicBarn = solid("pub-barn-del", [], { name: "Открытый амбар", visibility: "public", functions: { storage: true } });
  const demLogOwner = holding([hiddenVault, publicBarn], [], [
    stock("wood", 5, { roomId: "gm-vault-del" }),
    stock("wood", 4, { id: "row-wood-2", roomId: "pub-barn-del", batches: [{ id: "lot-wood-2", qty: 4, ageQd: 0 }] })
  ]);
  const hiddenDemPlan = planBuildingDemolitionV74(demLogOwner, "gm-vault-del", { user: gm });
  assert.equal(applyBuildingDemolition(demLogOwner, hiddenDemPlan, { confirmed: true }).ok, true);
  const pubDemPlan = planBuildingDemolitionV74(demLogOwner, "pub-barn-del", { user: gm });
  assert.equal(applyBuildingDemolition(demLogOwner, pubDemPlan, { confirmed: true }).ok, true);
  const playerDemLog = projectStorageLogV74(demLogOwner, player);
  const gmDemLog = projectStorageLogV74(demLogOwner, gm);
  assert.ok(playerDemLog.length > 0 && gmDemLog.length > playerDemLog.length);
  assert.ok(!JSON.stringify(playerDemLog).includes("Тайный бункер"));
  assert.ok(!JSON.stringify(playerDemLog).includes("gm-vault-del"));
  assert.ok(JSON.stringify(playerDemLog).includes("Открытый амбар"));
}

{
  // CodeRabbit PR #39 R2 regression: same-step produced perishable lot reserved alongside a pre-existing lot in craft
  // retains its exact 1-QD younger age on cancel at QD 40 (pre-existing discarded at 40, same-step refunded at 39).
  const eggShelfLife = 40;
  const producer = solid("coop", [craft("gather", "eggs", [], { outputs: [{ resourceId: "eggs", qty: 1 }], workQdTotal: 1, shelfLifeQd: eggShelfLife })]);
  const consumer = solid("bakery", [craft("bake", "bread", [{ resourceId: "eggs", qty: 2 }], { workQdTotal: 2 })]);
  const mixedOwner = holding([producer, consumer], [
    worker("gatherer", "coop", "craft:gather", 1),
    worker("baker", "bakery", "craft:bake", 1)
  ], [
    stock("eggs", 1, { id: "row-eggs", batches: [{ id: "old-eggs", qty: 1, ageQd: 0 }] }),
    stock("preserved-meat", 100)
  ]);
  const mixedRes = await run(mixedOwner);
  const openOp = mixedRes.preparedHolding.buildings.list[1].production.operations[0];
  assert.equal(openOp.activeBatches.length, 1, "consumer batch must remain open after 1 of 2 workQd");
  const normalizedOp = normalizeCraftOperation(openOp);
  const receiptInputs = normalizedOp.activeBatches[0].inputReceipt.refundableInputs;
  assert.equal(receiptInputs.length, 2, "batch reserved both the pre-existing lot and the same-step lot");
  assert.equal(receiptInputs.filter((lot) => lot.ageDelayQd === 1).length, 1, "only the same-step produced lot carries ageDelayQd=1");
  assert.equal(receiptInputs.filter((lot) => !Object.hasOwn(lot, "ageDelayQd")).length, 1, "pre-existing lot omits ageDelayQd");
  const cancelled = cancelCraftBatch(mixedRes.preparedHolding, normalizedOp, normalizedOp.activeBatches[0].batchId, { currentQd: 40 },
    { storeOutput: storeProductionOutput });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.discardedQty, 1, "pre-existing eggs lot reaches age 40 and spoils");
  assert.equal(cancelled.refunds.length, 1, "same-step produced eggs lot survives at age 39");
  assert.equal(cancelled.refunds[0].qty, 1);
  const refundedEggs = cancelled.holding.storage.resources.find((row) => row.resourceId === "eggs" && row.qty > 0);
  assert.equal(refundedEggs?.batches?.[0]?.ageQd, 39);

  // Next-step reservation of a lot born on step 0 omits ageDelayQd and still refunds at age 39 on cancel at QD 40.
  const nextStepOwner = holding([
    solid("bakery2", [craft("bake", "bread", [{ resourceId: "eggs", qty: 1 }], { workQdTotal: 2 })])
  ], [], []);
  beginResourceBatchPeriod(nextStepOwner);
  try {
    setResourceBatchPeriodStep(nextStepOwner, 0);
    storeProductionOutput(nextStepOwner, { resourceId: "eggs", name: "eggs", qty: 1, roomId: "outdoors", shelfLifeQd: eggShelfLife, ageQd: 0 }, 1);
    setResourceBatchPeriodStep(nextStepOwner, 1);
    const nextOp = normalizeCraftOperation(nextStepOwner.buildings.list[0].production.operations[0]);
    const reserved = reserveProductionInputs(nextStepOwner, nextOp.recipe);
    debitProductionInputs(reserved.debits);
    assert.equal(reserved.receipt.refundableInputs.length, 1);
    assert.equal(Object.hasOwn(reserved.receipt.refundableInputs[0], "ageDelayQd"), false, "next-step reservation needs no ageDelayQd");
    const legacyOp = normalizeCraftOperation({
      ...nextOp,
      activeBatches: [{ batchId: "b:2:1", startedAtQd: 1, workQdDone: 1, finishedAtQd: null,
        recipeSnapshot: { outputs: [{ resourceId: "bread", qty: 1 }], workQdTotal: 2, agingQd: 0, shelfLifeQd: null },
        inputReceipt: reserved.receipt }]
    });
    const nextCancel = cancelCraftBatch(nextStepOwner, legacyOp, "b:2:1", { currentQd: 40 }, { storeOutput: storeProductionOutput });
    assert.equal(nextCancel.discardedQty, 0);
    assert.equal(nextCancel.refunds[0].qty, 1);
    assert.equal(nextCancel.holding.storage.resources.find((r) => r.resourceId === "eggs" && r.qty > 0)?.batches?.at(-1)?.ageQd, 39);
  } finally {
    cancelResourceBatchPeriod(nextStepOwner);
  }
}

{
  // PR #68 Astra audit finding #3: exact fuel retains priority over grouped inputs regardless of FIFO batch age (AND & OR modes),
  // and OR mode falls back cleanly when option 1 would starve a grouped input.
  const olderStoneNewerBricks = holding([], [], [
    stock("stone", 1, { id: "row-stone", batches: [{ id: "lot-stone-old", qty: 1, ageQd: 20 }] }),
    stock("bricks", 1, { id: "row-bricks", batches: [{ id: "lot-bricks-new", qty: 1, ageQd: 0 }] })
  ]);
  const olderBricksNewerStone = holding([], [], [
    stock("stone", 1, { id: "row-stone", batches: [{ id: "lot-stone-new", qty: 1, ageQd: 0 }] }),
    stock("bricks", 1, { id: "row-bricks", batches: [{ id: "lot-bricks-old", qty: 1, ageQd: 20 }] })
  ]);
  const andRecipe = { inputs: [{ resourceId: "group:masonry", qty: 1 }], fuel: [{ resourceId: "stone", qty: 1 }], fuelMode: "and" };
  const orRecipe = { inputs: [{ resourceId: "group:masonry", qty: 1 }], fuel: [{ resourceId: "stone", qty: 1 }, { resourceId: "wood", qty: 2 }], fuelMode: "or" };

  for (const owner of [olderStoneNewerBricks, olderBricksNewerStone]) {
    const andReserved = reserveProductionInputs(owner, andRecipe);
    assert.ok(andReserved, "AND recipe reserves exact fuel stone before grouped masonry input regardless of batch age");
    assert.equal(andReserved.receipt.fuelConsumedOnStart[0].resourceId, "stone");
    assert.equal(andReserved.receipt.refundableInputs[0].resourceId, "bricks");

    const orReserved = reserveProductionInputs(owner, orRecipe);
    assert.ok(orReserved, "OR recipe reserves exact fuel stone before grouped masonry input regardless of batch age");
    assert.equal(orReserved.receipt.fuelConsumedOnStart[0].resourceId, "stone");
    assert.equal(orReserved.receipt.refundableInputs[0].resourceId, "bricks");
  }

  // Only stone + wood available (no bricks): OR option 1 (stone fuel) would starve group:masonry, so option 2 (wood fuel) must succeed.
  const fallbackOwner = holding([], [], [
    stock("stone", 1, { id: "row-stone", batches: [{ id: "lot-stone-only", qty: 1, ageQd: 10 }] }),
    stock("wood", 2, { id: "row-wood", batches: [{ id: "lot-wood", qty: 2, ageQd: 0 }] })
  ]);
  const orFallback = reserveProductionInputs(fallbackOwner, orRecipe);
  assert.ok(orFallback, "OR recipe falls back to wood fuel when primary fuel option would starve grouped input");
  assert.equal(orFallback.receipt.refundableInputs[0].resourceId, "stone");
  assert.equal(orFallback.receipt.fuelConsumedOnStart[0].resourceId, "wood");
  assert.equal(orFallback.receipt.fuelConsumedOnStart[0].qty, 2);
}

{
  // PR #84 CodeRabbit #4 regression: custom livestock profile with careWorkQdPerDay >= 2 still credits worker QD used on slaughter.
  const pigPen = instantiateBuildingV74("pigsty", { id: "pig-custom-care", status: "built", lifecycle: "active", constructionStatus: "built", condition: "intact" });
  pigPen.activation = { minOperationalQd: 1, anyWorkingFunction: true };
  const op = pigPen.production.operations.find((row) => row.kind === "livestock");
  op.profile.careWorkQdPerDay = 2;
  op.profile.careWorkQdPerTenday = 20;
  op.herd.adults = 3;
  op.orders.slaughterQty = 1;
  const owner = holding([pigPen], [worker("butcher", "pig-custom-care", "livestock:herd", 1)], [stock("animal-feed", 50)]);
  const cycle = runProductionCycleV74(owner, {
    startQd: 0, periodKey: "tenday:1",
    targets: [{ sourceId: "pig-custom-care", buildingId: "pig-custom-care", operationId: "herd", functionId: "livestock:herd",
      kind: "livestock", label: "Свиньи", available: true, visibility: "public", minQd: 0, thresholdMode: "calendar" }],
    workers: [{ id: "butcher", normalQd: 18, overtimeQd: 0,
      assignments: [{ sourceId: "pig-custom-care", functionId: "livestock:herd", normalQd: 1, overtimeQd: 0, scheduleMode: "daily-4qd" }] }],
    funded: () => true
  }, {
    seasonAtQd: () => ({ seasonId: "summer", seasonKey: "y1:summer" }),
    storeOutput: storeProductionOutput
  });
  assert.equal(cycle.operations[0].workQd, 1);
  assert.deepEqual(pigPen.serviceState?.activeWorkerIdsByFunction?.["livestock:herd"], ["butcher"],
    "worker QD spent on slaughter must be recorded in activeWorkerIdsByFunction even when careWorkQdPerDay >= 2 prevents daily care");
  assert.equal(pigPen.serviceState?.workedQdByWorkerAndFunction?.butcher?.["livestock:herd"], 1,
    "worker QD spent on slaughter must be recorded in workedQdByWorkerAndFunction exactly once");

  // PR #84 Dot smoke T6 regression: 6 rabbits with 3 QD (2 care + 1 slaughter) complete all 6 slaughters on Day 1
  // without leaving a stale Day 0 "0 из 6" warning; partial slaughter (6 of 10) reports accurate tenday total "6 из 10".
  const rabbitPen = instantiateBuildingV74("animal-pen", { id: "rab-t6", status: "built", lifecycle: "active", constructionStatus: "built", condition: "intact" });
  const rabOp = rabbitPen.production.operations.find((row) => row.kind === "livestock");
  rabOp.speciesId = "rabbits";
  rabOp.profile = { ...rabOp.profile, speciesId: "rabbits", label: "Кролики", capacity: 24, grazingSeasons: [],
    breedingSeasons: ["spring", "summer", "autumn", "winter"], maturityQd: 120, headsPerFeedUnit: 18,
    offspringNumerator: 4, offspringDenominator: 1, careWorkQdPerDay: 1, careWorkQdPerTenday: 2,
    producesEggs: false, meatPerAdult: 2, slaughterWorkQdPerHead: 1, slaughterHeadsPerQd: 6 };
  rabOp.herd = { ...rabOp.herd, speciesId: "rabbits", adults: 6, breedingMales: 1, young: [] };
  rabOp.orders = { slaughterQty: 6, slaughterBreedingMales: 1, shearQty: 0 };
  const rabHolding = holding([rabbitPen], [worker("rab-worker", "rab-t6", "livestock:herd", 3)], [stock("animal-feed", 12)]);
  const rabCycle = runProductionCycleV74(rabHolding, {
    startQd: 0, periodKey: "tenday:1",
    targets: [{ sourceId: "rab-t6", buildingId: "rab-t6", operationId: "herd", functionId: "livestock:herd",
      kind: "livestock", label: "Кролики", available: true, visibility: "public", minQd: 0, thresholdMode: "calendar" }],
    workers: [{ id: "rab-worker", normalQd: 18, overtimeQd: 0,
      assignments: [{ sourceId: "rab-t6", functionId: "livestock:herd", normalQd: 3, overtimeQd: 0, scheduleMode: "daily-4qd" }] }],
    funded: () => true
  }, { seasonAtQd: () => ({ seasonId: "summer", seasonKey: "y1:summer" }), storeOutput: storeProductionOutput });
  assert.equal(rabCycle.operations[0].caredDays, 10, "rabbits receive full 10/10 cared days");
  assert.equal(rabOp.orders.slaughterQty, 0, "all 6 ordered rabbits are slaughtered");
  assert.equal(rabCycle.operations[0].warnings.some((w) => w.includes("На забой выделено труда")), false,
    "completed tenday slaughter must not retain stale Day 0 '0 из 6' warning");

  const partialForecast = forecastLivestockTenday({
    ...rabOp,
    herd: { ...rabOp.herd, adults: 12, breedingMales: 1, young: [] },
    orders: { slaughterQty: 10, slaughterBreedingMales: 0, shearQty: 0 }
  }, { seasonId: "summer", seasonKey: "y1:summer", availableFeedUnits: 12, dailyWorkQd: [1, 1, 0, 0, 0, 1, 0, 0, 0, 0] });
  assert.equal(partialForecast.ordersAfter.slaughterQty, 4);
  assert.ok(partialForecast.warnings.includes("На забой выделено труда только для 6 из 10 голов."),
    "partial tenday slaughter reports accurate aggregate shortfall (6 of 10), not stale Day 0 '0 из 10'");
  assert.equal(partialForecast.warnings.some((w) => w.includes("0 из 10")), false);
}

console.log("Production v74 stage 2: catalog, presets, labor, seven phases, finance, repair, and visibility passed.");
