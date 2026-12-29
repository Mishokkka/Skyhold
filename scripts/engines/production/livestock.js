import { applyMoraleYield } from "./morale-yield.js";
import { availableResourceBatchInventory } from "../../core/resource-batches.js";
import { storageResourceId } from "../../core/resources.js";
import { livestockHeadcount, planLivestockTenday } from "../economy/livestock.js";
import { storageExpiresInQd } from "../economy/perishable-storage.js";
import { buildingProductionStatus } from "./building-queries.js";
import { debitProductionInputs, productionOutputRoom, reserveProductionInputs } from "./craft.js";
import { whole } from "./operation-fields.js";
import { normalizeLivestockOperation } from "./livestock-normalizer.js";

export { normalizeLivestockOperation };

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
  const periodicCare = (op.profile.careWorkQdPerTenday ?? (op.profile.careWorkQdPerDay * 10)) < 10;
  const effectiveCareQd = periodicCare ? workQd : careQd;
  const plan = livestockPlan(op, { seasonId, seasonKey, availableFeedUnits, availableWorkQd: workQd, availableCareQd: effectiveCareQd, elapsedQd: 4 });
  if (plan.feeding.feedConsumed) {
    const payment = reserveProductionInputs(holding, { inputs: [{ resourceId, qty: plan.feeding.feedConsumed }], fuel: [] }, excluded);
    if (!payment) throw new Error("Livestock feed plan no longer matches FIFO stock");
    debitProductionInputs(payment.debits);
    deps.onConsume?.(payment.receipt);
  }
  const user = deps.user ?? { isGM: building.visibility === "gm" || op.visibility === "gm" };
  for (const change of plan.resourceChanges) {
    if (change.reason === "livestock-milk" || change.reason === "livestock-eggs") {
      const product = change.reason === "livestock-milk" ? "milk" : "eggs";
      change.qty = applyMoraleYield(holding, op, product, change.qty);
      plan[product].outputQty = change.qty;
    }
    const { resourceId: outputId, qty } = change;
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
  if (op.orders.slaughterQty <= 0) delete op.orders.allowZeroYieldSlaughter;
  op.orders.shearQty -= plan.wool.shearedHeads;
}

export function unusedLivestockExtraWork(op, workQd, careQd, result) {
  if ((op.profile.careWorkQdPerTenday ?? (op.profile.careWorkQdPerDay * 10)) < 10) {
    return Math.max(0, workQd - result.workQdUsed);
  }
  return Math.max(0, workQd - result.workQdUsed - Math.max(0, Math.min(careQd, op.profile.careWorkQdPerDay) - (result.care?.workQd ?? 0)));
}

const DAILY_ORDER_WARNING_RE = /^(?:На забой выделено труда только для |Удалось остричь )/u;

export function createLivestockWarningTracker() {
  return { slaughterDone: 0, slaughterLaborShortfall: false, shearedDone: 0, shearShortfall: false };
}

export function recordLivestockTickWarnings(tracker, result, warnings) {
  const list = result?.warnings ?? [];
  if (result?.slaughter) {
    tracker.slaughterDone += result.slaughter.appliedQty ?? 0;
    if (list.some((w) => w.startsWith("На забой выделено труда только для "))) tracker.slaughterLaborShortfall = true;
  }
  if (result?.wool) {
    tracker.shearedDone += result.wool.shearedHeads ?? 0;
    if (list.some((w) => w.startsWith("Удалось остричь "))) tracker.shearShortfall = true;
  }
  for (const warning of list) {
    if (!DAILY_ORDER_WARNING_RE.test(warning)) warnings.add(warning);
  }
}

export function finalizeLivestockTendayWarnings(tracker, op, warnings) {
  const adults = Number(op?.herd?.adults) || 0;
  const males = Number(op?.herd?.breedingMales) || 0;
  const allowedMales = Math.min(males, Number(op?.orders?.slaughterBreedingMales) || 0);
  const slaughterableAdults = Math.max(0, adults - males) + allowedMales;
  const remainingSlaughter = Math.min(Number(op?.orders?.slaughterQty) || 0, slaughterableAdults);
  if (tracker.slaughterLaborShortfall && remainingSlaughter > 0) {
    warnings.add(`На забой выделено труда только для ${tracker.slaughterDone} из ${tracker.slaughterDone + remainingSlaughter} голов.`);
  }
  const remainingShear = Number(op?.orders?.shearQty) || 0;
  if (tracker.shearShortfall && remainingShear > 0) {
    warnings.add(`Удалось остричь ${tracker.shearedDone} из ${tracker.shearedDone + remainingShear} запрошенных голов.`);
  }
}

export function forecastLivestockTenday(raw, { seasonId, seasonKey = seasonId, availableFeedUnits = 0, availableWorkQd = 0,
  dailyWorkQd, operational = true } = {}) {
  const op = normalizeLivestockOperation(raw);
  const days = dailyWorkQd ?? Array.from({ length: 10 }, (_, index) => Math.floor(availableWorkQd / 10) + Number(index < availableWorkQd % 10));
  if (!Array.isArray(days) || days.length !== 10) throw new TypeError("Ожидается расписание на 10 дней");
  const forecast = { feeding: { feedConsumed: 0 }, care: { caredDays: 0 }, workQdUsed: 0, resourceChanges: [], warnings: [] };
  let extraWorkQd = 0;
  const changes = new Map(), warnings = new Set(), tracker = createLivestockWarningTracker();
  for (const workQd of days) {
    const careQd = whole(workQd, "dailyWorkQd");
    if (!livestockHeadcount(op.herd)) break;
    if (!op.enabled || !operational) { warnings.add("Уход за стадом остановлен."); break; }
    const total = careQd + extraWorkQd;
    const periodicCare = (op.profile.careWorkQdPerTenday ?? (op.profile.careWorkQdPerDay * 10)) < 10;
    const plan = livestockPlan(op, { seasonId, seasonKey, availableFeedUnits, availableWorkQd: total, availableCareQd: periodicCare ? total : careQd, elapsedQd: 4 });
    applyLivestockTick(op, plan);
    availableFeedUnits -= plan.feeding.feedConsumed;
    extraWorkQd = unusedLivestockExtraWork(op, total, careQd, plan);
    forecast.feeding.feedConsumed += plan.feeding.feedConsumed;
    forecast.care.caredDays += plan.care.caredDays;
    forecast.workQdUsed += plan.workQdUsed;
    recordLivestockTickWarnings(tracker, plan, warnings);
    for (const change of plan.resourceChanges) {
      const key = `${change.resourceId}:${change.reason}`;
      const previous = changes.get(key);
      changes.set(key, { ...change, qty: (previous?.qty ?? 0) + change.qty });
    }
  }
  finalizeLivestockTendayWarnings(tracker, op, warnings);
  return { ...forecast, stateAfter: op.herd, ordersAfter: op.orders, resourceChanges: [...changes.values()], warnings: [...warnings] };
}
