import { serviceUnitQd } from "../../data/labor-budget.js";
import { buildingCompositionStatus } from "../workers/building-qualification.js";
import { workThreshold } from "./work-targets.js";
import { buildingActiveWorkerSummary, buildingServiceBlockReasons, serviceFuelBlockReason } from "../economy/building-service.js";
import { buildingProductionStatus, hasOperationalBuildingFunction } from "./building-queries.js";
import { debitProductionInputs, reserveProductionInputs } from "./craft.js";
import { normalizeServiceOperation } from "./service-normalizer.js";

export { normalizeServiceOperation };

function prerequisiteMet(holding, { buildingId, functionId, mode }) {
  return (holding.buildings?.list ?? []).some((candidate) => {
    if (candidate.id !== buildingId && candidate.templateId !== buildingId) return false;
    if (!buildingProductionStatus(holding, candidate).operational) return false;
    if (mode === "service") return buildingServiceBlockReasons(holding, candidate, functionId || "").active;
    return functionId ? hasOperationalBuildingFunction(holding, candidate, functionId) : true;
  });
}

export function stepServiceOperation(holding, building, op, { workQd, workerQd = {}, funded = true, excludedLotIds, periodKey }, deps = {}) {
  if (!funded) return { blockedReason: "unfunded" };
  if (!op.enabled || !buildingProductionStatus(holding, building).operational) return { blockedReason: "unavailable" };
  const { minQd, thresholdMode } = workThreshold(holding, building, op);
  if (workQd < minQd) return { blockedReason: "insufficientWork" };
  const workers = building.activation?.anyWorkingFunction === true
    ? buildingActiveWorkerSummary(holding, building).workers
    : (holding.people?.list ?? []).filter((person) => Object.hasOwn(workerQd, person.id) && workerQd[person.id] > 0);
  if (!buildingCompositionStatus(building, workers, { excludeGroups: ["ЧУДОТВОРЕЦ"] }).met) {
    return { blockedReason: "composition-missing" };
  }
  const missingAll = op.prerequisites.some((req) => !prerequisiteMet(holding, req));
  const missingAny = (op.prerequisitesAny?.length ?? 0) > 0 && !op.prerequisitesAny.some((req) => prerequisiteMet(holding, req));
  if (missingAll || missingAny) {
    return { blockedReason: "prerequisites" };
  }
  const payment = reserveProductionInputs(holding, { inputs: op.consumables, fuel: [] }, excludedLotIds);
  if (!payment) {
    const existing = building.serviceState?.periodKey === periodKey ? building.serviceState : {
      periodKey: String(periodKey ?? ""),
      workedQdByFunction: {},
      workedQdByWorkerAndFunction: {},
      activeWorkerIdsByFunction: {},
      meaningfulResultByFunction: {}
    };
    const reason = "не хватает расходников активной услуги";
    const previousReason = existing.functionId && serviceFuelBlockReason(existing, existing.functionId);
    const blocked = existing.fuelBlockedByFunction ?? (previousReason ? { [existing.functionId]: previousReason } : {});
    building.serviceState = {
      ...existing,
      functionId: op.functionId,
      fuelBlocked: true,
      reason,
      fuelBlockedByFunction: { ...blocked, [op.functionId]: reason }
    };
    return { blockedReason: "consumables" };
  }
  debitProductionInputs(payment.debits);
  deps.onConsume?.(payment.receipt);
  const result = { sourceId: building.id, functionId: op.functionId, operationId: op.id, revenueMode: op.revenueMode,
    workQd, workerQd, minQd, unitQd: serviceUnitQd(holding, thresholdMode), thresholdMode,
    fixedIncomeCopper: op.fixedIncomeCopper, demandProfile: op.demandProfile };
  if (op.revenueMode !== "internal-demand") recordServiceWork(building, result, periodKey);
  return result;
}

export function recordServiceWork(building, result, periodKey) {
  if (building.serviceState?.periodKey !== periodKey) building.serviceState = { periodKey, workedQdByFunction: {},
    workedQdByWorkerAndFunction: {}, activeWorkerIdsByFunction: {}, meaningfulResultByFunction: {},
    minQdByFunction: {}, unitQdByFunction: {} };
  const state = building.serviceState;
  const { functionId, workQd } = result;
  if (state.fuelBlockedByFunction || serviceFuelBlockReason(state, functionId)) {
    delete state.fuelBlockedByFunction?.[functionId];
    const remaining = Object.keys(state.fuelBlockedByFunction ?? {});
    if (remaining.length) {
      if (!remaining.includes(state.functionId)) state.functionId = remaining.at(-1);
      state.fuelBlocked = true;
      state.reason = state.fuelBlockedByFunction[state.functionId];
    } else {
      delete state.fuelBlockedByFunction;
      delete state.fuelBlocked;
      delete state.functionId;
      delete state.reason;
    }
  }
  const workers = Object.entries(result.workerQd);
  state.workedQdByFunction[functionId] = workQd;
  state.activeWorkerIdsByFunction[functionId] = workers.map(([id]) => id);
  state.meaningfulResultByFunction[functionId] = true;
  if (Number.isSafeInteger(result.minQd) && result.minQd >= 0) {
    state.minQdByFunction ??= {};
    state.minQdByFunction[functionId] = result.minQd;
  }
  if (Number.isSafeInteger(result.unitQd) && result.unitQd > 0) {
    state.unitQdByFunction ??= {};
    state.unitQdByFunction[functionId] = result.unitQd;
  }
  if (Number.isSafeInteger(result.buildingMinQd) && result.buildingMinQd >= 0) state.buildingMinQd = result.buildingMinQd;
  if (Number.isSafeInteger(result.buildingUnitQd) && result.buildingUnitQd > 0) state.buildingUnitQd = result.buildingUnitQd;
  for (const [id, qd] of workers) {
    if (!Object.hasOwn(state.workedQdByWorkerAndFunction, id)) Object.defineProperty(state.workedQdByWorkerAndFunction, id,
      { value: {}, enumerable: true, writable: true, configurable: true });
    state.workedQdByWorkerAndFunction[id][functionId] = qd;
  }
}
