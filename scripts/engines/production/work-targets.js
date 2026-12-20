import { normalizeThresholdMode, resolveMinOperationalQd, serviceUnitQd, targetOvertimeKind } from "../../data/labor-budget.js";
import { buildingOperationalState } from "../../core/building-state.js";
import { buildingProductionOperations, canReadWorkTarget, productionOperationFunctionId } from "../../data/access-guard.js";
import { buildingLaborCapacityQd, buildingMinOperationalQd } from "../../data/labor-model.js";

export const SHELL_WORK_FUNCTIONS = Object.freeze(["defense", "storage", "housing", "medical", "culture"]);

const whole = (value, fallback = 0) => Number.isSafeInteger(value) && value >= 0 ? value : fallback;

export function workThreshold(holding, building, config = {}) {
  const baseMinQd = whole(config?.minQd, buildingMinOperationalQd(building));
  const thresholdMode = normalizeThresholdMode(config?.thresholdMode, building.activation?.thresholdMode);
  return { baseMinQd, thresholdMode, minQd: resolveMinOperationalQd(holding, baseMinQd, { mode: thresholdMode }) };
}

export function recordedWorkThreshold(holding, building, functionId, config = {}, { periodKey } = {}) {
  const fallback = workThreshold(holding, building, config);
  const fallbackUnit = serviceUnitQd(holding, fallback.thresholdMode);
  const state = building?.serviceState;
  if (!state || (periodKey && state.periodKey !== periodKey)) {
    return { ...fallback, unitQd: fallbackUnit };
  }
  const recordedMin = functionId
    ? (state.minQdByFunction && Object.hasOwn(state.minQdByFunction, functionId) ? state.minQdByFunction[functionId] : null)
    : (Object.hasOwn(state, "buildingMinQd") ? state.buildingMinQd : null);
  const recordedUnit = functionId
    ? (state.unitQdByFunction && Object.hasOwn(state.unitQdByFunction, functionId) ? state.unitQdByFunction[functionId] : null)
    : (Object.hasOwn(state, "buildingUnitQd") ? state.buildingUnitQd : null);
  return {
    ...fallback,
    minQd: Number.isSafeInteger(recordedMin) && recordedMin >= 0 ? recordedMin : fallback.minQd,
    unitQd: Number.isSafeInteger(recordedUnit) && recordedUnit > 0 ? recordedUnit : fallbackUnit
  };
}

export function canonicalFunctionProviders(building) {
  const providers = new Map();
  for (const operation of buildingProductionOperations(building)) {
    if (operation.kind !== "service") continue;
    for (const fn of new Set(operation.fulfillsFunctions ?? [])) {
      if (providers.has(fn)) throw new TypeError(`Duplicate provider for building function ${fn}.`);
      providers.set(fn, operation);
    }
  }
  return providers;
}

export function buildingProductionStatus(holding, building) {
  const state = buildingOperationalState(building);
  const mothballed = holding?.finance?.buildingStates?.[building.id]?.mothballed === true;
  return { ...state, mothballed, operational: state.operational && !mothballed,
    blockedReason: mothballed ? "mothballed" : state.operational ? "" : state.repairActive ? "repairActive" : state.value };
}

export function describeBuildingWorkTargets(holding, building, { user, baseNormalQd, allowMedicalOvertime = true } = {}) {
  if (!building?.id) return [];
  const sourceId = String(building.id);
  const capacity = buildingLaborCapacityQd(building, { baseNormalQd });
  const state = buildingProductionStatus(holding, building);
  const providers = canonicalFunctionProviders(building);
  const operations = buildingProductionOperations(building);
  const shell = SHELL_WORK_FUNCTIONS.filter((fn) => building.functions?.[fn] === true && !providers.has(fn));
  const buildingMinQd = workThreshold(holding, building).minQd;
  const describe = (kind, functionId, config, operationId = null) => {
    const { minQd, baseMinQd, thresholdMode } = workThreshold(holding, building, config);
    const limit = whole(config.maxQd, capacity);
    const maxQd = capacity === null ? limit : Math.min(capacity, limit);
    const fulfills = [...new Set(config.fulfillsFunctions ?? [])];
    const overtimeKind = targetOvertimeKind(building, kind, config, allowMedicalOvertime);
    const blockedReason = state.blockedReason || (config.enabled === false ? "disabled" : maxQd === 0 ? "noCapacity"
      : maxQd !== null && minQd > maxQd ? "insufficientCapacity" : "");
    return { sourceId, functionId, operationId, kind,
      ...(["craft", "agriculture"].includes(kind) ? { useWorkerQualification: config.useWorkerQualification !== false } : {}),
      label: config.label || functionId, maxQd, minQd, buildingMinQd, buildingCapacityQd: capacity,
      baseMinQd, thresholdMode, overtimeAllowed: overtimeKind !== "none", overtimeKind,
      admissionProfile: config.admissionProfile ?? building.workerProfile ?? null,
      scheduleMode: kind === "livestock" || config.scheduleMode === "daily-4qd" ? "daily-4qd" : "tenday",
      fulfillsFunctions: fulfills,
      visibility: building.visibility === "gm" || config.visibility === "gm" ? "gm" : "public",
      enabled: config.enabled !== false, available: !blockedReason, blockedReason,
      finance: {
        dailyRateCopper: whole(config.finance?.dailyRateCopper ?? config.dailyRateCopper, whole(building.wageDailyCopper)),
        operatingUpkeepCopper: whole(config.finance?.operatingUpkeepCopper ?? config.operatingUpkeepCopper),
        upkeepScope: operationId === null ? "building" : "operation"
      }
    };
  };
  const targets = [
    ...operations.map((operation) => describe(operation.kind, productionOperationFunctionId(operation), operation, operation.id)),
    ...shell.map((fn) => describe(fn, fn, building[fn] ?? {}))
  ];
  return user === undefined ? targets : targets.filter((target) => canReadWorkTarget(holding, target, user));
}
