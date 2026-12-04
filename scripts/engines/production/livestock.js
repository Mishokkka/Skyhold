import { availableResourceBatchInventory } from "../../core/resource-batches.js";
import { storageResourceId } from "../../core/resources.js";
import { LIVESTOCK_SPECIES_IDS, livestockProfileForSpecies } from "../../data/livestock.js";
import { AGRICULTURE_SEASONS } from "../../data/agriculture.js";
import { normalizeStorageRoomId } from "../storage/capacity.js";
import { livestockHeadcount, normalizeLivestockState, planLivestockTenday } from "../economy/livestock.js";
import { storageExpiresInQd } from "../economy/perishable-storage.js";
import { buildingProductionStatus } from "./building-queries.js";
import { debitProductionInputs, productionOutputRoom, reserveProductionInputs } from "./craft.js";
import { choice, list, operationFields, text, whole } from "./operation-fields.js";

export function normalizeLivestockOperation(raw) {
  const op = operationFields(raw, "livestock");
  const speciesId = choice(raw.speciesId, LIVESTOCK_SPECIES_IDS, "speciesId");
  const defaults = livestockProfileForSpecies(speciesId);
  const profile = { ...structuredClone(defaults), ...op.profile, speciesId };
  const positiveFields = new Set(["capacity", "headsPerFeedUnit", "feedUnitsPerHead", "offspringDenominator", "maturityQd",
    "careWorkQdPerDay", "milkWorkQdPerHeadDay", "milkBatchWorkQdPerDay", "shearWorkQdPerHead", "shearBatchWorkQd", "slaughterWorkQdPerHead"]);
  for (const [field, value] of Object.entries(defaults)) {
    if (typeof value === "number") whole(profile[field], field, Number(positiveFields.has(field)));
    if (typeof value === "boolean") choice(profile[field], [true, false], field);
    if (field.endsWith("ResourceId")) text(profile[field], field);
  }
  profile.grazingSeasons = list(profile.grazingSeasons, "grazingSeasons").map((season) => choice(season, AGRICULTURE_SEASONS, "grazing season"));
  const herd = raw.herd ?? {};
  const adults = whole(herd.adults ?? 0, "adults");
  if (whole(herd.breedingMales ?? 0, "breedingMales") > adults) throw new TypeError("Invalid breedingMales");
  const young = list(herd.young ?? [], "young");
  for (const cohort of young) {
    whole(cohort.qty, "young qty", 1);
    whole(cohort.ageQd ?? 0, "young ageQd");
  }
  const capacity = whole(profile.capacity, "capacity", 1);
  if (capacity > 100_000 || adults > 100_000) throw new TypeError("Herd exceeds maximum head limit");
  if (adults + young.reduce((sum, cohort) => sum + cohort.qty, 0) > capacity) {
    throw new TypeError("Herd exceeds capacity");
  }
  const orders = Object.fromEntries(["slaughterQty", "slaughterBreedingMales", "shearQty"].map((field) => [field, whole(raw.orders?.[field] ?? 0, field)]));
  if (orders.slaughterBreedingMales > orders.slaughterQty) throw new TypeError("Invalid slaughterBreedingMales");
  return { ...op, speciesId, profile, herd: normalizeLivestockState({ ...herd, capacity: profile.capacity }, profile),
    orders, scheduleMode: "daily-4qd", preferredRoomId: normalizeStorageRoomId(raw.preferredRoomId),
    feedingMode: choice(raw.feedingMode ?? "seasonal", ["seasonal", "stored"], "feedingMode"),
    feedPriority: choice(raw.feedPriority ?? "adults", ["adults", "young"], "feedPriority") };
}

export function stepLivestockOperation(holding, building, op, {
  seasonId, seasonKey = seasonId, workQd = 0, careQd = workQd, excludedLotIds = new Set(), funded = true
}, deps) {
  if (!livestockHeadcount(op.herd)) return { workQdUsed: 0, warnings: [] };
  const status = buildingProductionStatus(holding, building);
  if (!op.enabled || !status.operational || !funded) {
    return { workQdUsed: 0, warnings: [`Уход за стадом остановлен: ${status.blockedReason || (funded ? "операция отключена" : "нет финансирования")}.`] };
  }
  const resourceId = op.profile.feedResourceId;
  const excluded = excludedLotIds instanceof Set ? excludedLotIds : new Set(excludedLotIds);
  const availableFeedUnits = (holding.storage?.resources ?? []).filter((row) => storageResourceId(row) === resourceId)
    .flatMap((row) => availableResourceBatchInventory(row, holding, { compact: false })
      .filter((lot) => !excluded.has(lot.id) && storageExpiresInQd(holding, row, lot.ageQd) > 0))
    .reduce((sum, lot) => sum + lot.qty, 0);
  const plan = livestockPlan(op, { seasonId, seasonKey, availableFeedUnits, availableWorkQd: workQd, availableCareQd: careQd, elapsedQd: 4 });
  if (plan.feeding.feedConsumed) {
    const payment = reserveProductionInputs(holding, { inputs: [{ resourceId, qty: plan.feeding.feedConsumed }], fuel: [] }, excluded);
    if (!payment) throw new Error("Livestock feed plan no longer matches FIFO stock");
    debitProductionInputs(payment.debits);
  }
  const user = deps.user ?? { isGM: building.visibility === "gm" || op.visibility === "gm" };
  for (const { resourceId: outputId, qty } of plan.resourceChanges) {
    if (qty > 0) deps.storeOutput(holding, { resourceId: outputId, roomId: productionOutputRoom(holding, op.preferredRoomId, { ...deps, user }) }, qty);
  }
  applyLivestockTick(op, plan);
  return plan;
}

function livestockPlan(op, options) {
  return planLivestockTenday({ ...options, state: op.herd, feedPriority: op.feedPriority,
    profile: op.feedingMode === "stored" ? { ...op.profile, grazingSeasons: [] } : op.profile,
    operations: { ...op.orders, eggs: op.eggs !== false, milk: op.milk !== false } });
}

function applyLivestockTick(op, plan) {
  op.herd = plan.stateAfter;
  op.orders.slaughterQty -= plan.slaughter.appliedQty;
  op.orders.slaughterBreedingMales = Math.min(op.orders.slaughterQty, op.orders.slaughterBreedingMales - plan.slaughter.breedingMales);
  op.orders.shearQty -= plan.wool.shearedHeads;
}

export function unusedLivestockExtraWork(op, workQd, careQd, result) {
  return Math.max(0, workQd - result.workQdUsed - Math.max(0, Math.min(careQd, op.profile.careWorkQdPerDay) - (result.care?.workQd ?? 0)));
}

export function forecastLivestockTenday(raw, { seasonId, seasonKey = seasonId, availableFeedUnits = 0, availableWorkQd = 0,
  dailyWorkQd, operational = true } = {}) {
  const op = normalizeLivestockOperation(raw);
  const days = dailyWorkQd ?? Array.from({ length: 10 }, (_, index) => Math.floor(availableWorkQd / 10) + Number(index < availableWorkQd % 10));
  if (!Array.isArray(days) || days.length !== 10) throw new TypeError("Ожидается расписание на 10 дней");
  const forecast = { feeding: { feedConsumed: 0 }, care: { caredDays: 0 }, workQdUsed: 0, resourceChanges: [], warnings: [] };
  let extraWorkQd = 0;
  const changes = new Map(), warnings = new Set();
  for (const workQd of days) {
    const careQd = whole(workQd, "dailyWorkQd");
    if (!livestockHeadcount(op.herd)) break;
    if (!op.enabled || !operational) { warnings.add("Уход за стадом остановлен."); break; }
    const total = careQd + extraWorkQd;
    const plan = livestockPlan(op, { seasonId, seasonKey, availableFeedUnits, availableWorkQd: total, availableCareQd: careQd, elapsedQd: 4 });
    applyLivestockTick(op, plan);
    availableFeedUnits -= plan.feeding.feedConsumed;
    extraWorkQd = unusedLivestockExtraWork(op, total, careQd, plan);
    forecast.feeding.feedConsumed += plan.feeding.feedConsumed;
    forecast.care.caredDays += plan.care.caredDays;
    forecast.workQdUsed += plan.workQdUsed;
    for (const warning of plan.warnings) warnings.add(warning);
    for (const change of plan.resourceChanges) {
      const key = `${change.resourceId}:${change.reason}`;
      const previous = changes.get(key);
      changes.set(key, { ...change, qty: (previous?.qty ?? 0) + change.qty });
    }
  }
  return { ...forecast, stateAfter: op.herd, ordersAfter: op.orders, resourceChanges: [...changes.values()], warnings: [...warnings] };
}
