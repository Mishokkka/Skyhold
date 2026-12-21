import { applyMoraleYield } from "./morale-yield.js";
import { progressUnits, workBudget, WORK_UNITS_PER_QD } from "./effective-work.js";
import { AGRICULTURE_SEASONS } from "../../data/agriculture.js";
import { buildingProductionStatus } from "./building-queries.js";
import { debitProductionInputs, productionOutputRoom, reserveProductionInputs } from "./craft.js";

export { normalizeAgricultureOperation } from "./agriculture-normalizer.js";

export function productionSeasonAtQd(qd) {
  const season = Math.floor(Math.max(0, qd - 1) / 240);
  return { seasonId: AGRICULTURE_SEASONS[season % 4], seasonKey: String(season), yearKey: Math.floor(season / 4) };
}

export function startAgricultureSowing(holding, op, crop, { excludedLotIds, acceptPayment = () => true, onConsume } = {}) {
  const payment = reserveProductionInputs(holding, { inputs: crop.seeds, fuel: [] }, excludedLotIds);
  if (!payment || !acceptPayment(payment)) return false;
  debitProductionInputs(payment.debits);
  onConsume?.(payment.receipt);
  Object.assign(op, { phase: "sowing", phaseProgressQd: 0, phaseWorkUnits: 0, seedsPaid: true });
  return true;
}

export function stepAgricultureOperation(holding, building, op, {
  workQd = 0, workSlots, seasonId, seasonKey = seasonId, yearKey, excludedLotIds, funded = true
}, deps) {
  const crop = op.crops.find((row) => row.id === op.cropId);
  const working = funded && op.enabled && buildingProductionStatus(holding, building).operational;
  const result = { harvestedQty: 0, spoiledQty: 0 };
  const budget = workBudget(op, workSlots, workQd, result);
  const advance = (goal) => {
    const done = progressUnits(op.phaseWorkUnits, op.phaseProgressQd ?? 0, "phaseWorkUnits");
    op.phaseWorkUnits = done + budget.spend(Math.max(0, goal * WORK_UNITS_PER_QD - done));
    op.phaseProgressQd = op.phaseWorkUnits / WORK_UNITS_PER_QD;
  };
  const enter = (phase) => Object.assign(op, { phase, phaseProgressQd: 0, phaseWorkUnits: 0 });
  const clearHarvest = () => Object.assign(op, { readyAgeQd: 0, harvestTotalQty: 0, harvestedQty: 0, readySeasonKey: null });
  if (yearKey != null && op.harvestYearKey !== yearKey) {
    op.harvestYearKey = yearKey;
    op.harvestsThisYear = 0;
  }
  if (op.phase === "growing") {
    if (++op.phaseProgressQd >= crop.growingQd) {
      enter("ready");
      op.readySeasonKey = seasonKey;
      op.harvestTotalQty = crop.outputQty;
    }
    return result;
  }
  if (["ready", "harvesting"].includes(op.phase)) {
    op.readySeasonKey ??= seasonKey;
    op.readyAgeQd++;
    if ((crop.expiryRule === "qd" && op.readyAgeQd >= crop.readyExpiryQd)
      || (crop.expiryRule === "season-end" && op.readySeasonKey !== seasonKey)) {
      result.spoiledQty = op.harvestTotalQty - op.harvestedQty;
      clearHarvest();
      enter(crop.perennial ? "growing" : "empty");
      return result;
    }
    if (!working || !budget.remaining || op.harvestsThisYear >= crop.annualHarvestLimit) return result;
    if (op.phase === "ready") enter("harvesting");
    advance(crop.harvestWorkQd);
    const grown = op.harvestTotalQty || (op.harvestTotalQty = crop.outputQty);
    result.harvestedQty = Math.max(0, Math.floor(grown * op.phaseWorkUnits / (crop.harvestWorkQd * WORK_UNITS_PER_QD)) - op.harvestedQty);
    if (result.harvestedQty) {
      const user = deps.user ?? { isGM: building.visibility === "gm" || op.visibility === "gm" };
      result.outputQty = applyMoraleYield(holding, op, `crop:${crop.id}`, result.harvestedQty);
      if (result.outputQty) deps.storeOutput(holding, { resourceId: crop.resourceId, name: crop.name,
        roomId: productionOutputRoom(holding, op.preferredRoomId, { ...deps, user }) }, result.outputQty);
    }
    op.harvestedQty += result.harvestedQty;
    if (op.phaseWorkUnits >= crop.harvestWorkQd * WORK_UNITS_PER_QD) {
      op.harvestsThisYear++;
      clearHarvest();
      enter(crop.perennial ? "growing" : "empty");
    }
    return result;
  }
  if (!working) return result;
  if (op.phase === "empty" && !op.autoSow) return result;
  if (!crop.sowingSeasons.includes(seasonId)) return { ...result, blockedReason: "season" };
  if (op.harvestsThisYear >= crop.annualHarvestLimit) return { ...result, blockedReason: "harvestLimit" };
  if (op.phase === "empty" || (op.phase === "sowing" && !op.seedsPaid && !op.phaseProgressQd)) {
    if (!budget.remaining && crop.sowingWorkQd) return result;
    if (!startAgricultureSowing(holding, op, crop, { excludedLotIds, onConsume: deps.onConsume })) return { ...result, blockedReason: "seeds" };
  }
  advance(crop.sowingWorkQd);
  if (op.phaseWorkUnits >= crop.sowingWorkQd * WORK_UNITS_PER_QD) {
    op.seedsPaid = false;
    enter("growing");
  }
  return result;
}
