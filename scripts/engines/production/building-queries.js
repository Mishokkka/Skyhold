import { buildingOperationalState } from "../../core/building-state.js";
import { buildingProductionOperations, canReadWorkTarget, productionOperationFunctionId } from "../../data/access-guard.js";
import { buildingMinOperationalQd } from "../../data/labor-model.js";
import { completedTendayIndex } from "../economy/building-service.js";

export { buildingProductionOperations, canReadWorkTarget };

export const SHELL_WORK_FUNCTIONS = Object.freeze(["defense", "storage", "housing", "medical", "culture"]);

export function canonicalFunctionProviders(building) {
  const providers = new Map();
  for (const operation of buildingProductionOperations(building)) {
    if (operation.kind !== "service") continue;
    for (const fn of new Set(operation.fulfillsFunctions ?? [])) {
      if (providers.has(fn)) throw new Error(`Duplicate provider for building function ${fn}.`);
      providers.set(fn, operation);
    }
  }
  return providers;
}

export function resolveCanonicalFunctionProvider(building, canonicalFn) {
  return canonicalFunctionProviders(building).get(canonicalFn) ?? null;
}

export function buildingProductionStatus(holding, building) {
  const state = buildingOperationalState(building);
  const mothballed = holding?.finance?.buildingStates?.[building.id]?.mothballed === true;
  return { ...state, mothballed, operational: state.operational && !mothballed,
    blockedReason: mothballed ? "mothballed" : state.operational ? "" : state.repairActive ? "repairActive" : state.value };
}

export function buildingHasProduction(building) {
  if (building?.production?.version === 2) return buildingProductionOperations(building).length > 0;
  return Boolean(building?.productionLines?.length || building?.agriculture?.enabled || building?.livestock?.enabled || building?.functions?.income);
}

function exactFunction(building, fn) {
  const provider = resolveCanonicalFunctionProvider(building, fn) ?? buildingProductionOperations(building)
    .find((operation) => productionOperationFunctionId(operation) === fn);
  if (provider) return { functionId: productionOperationFunctionId(provider), enabled: provider.enabled !== false, minQd: provider.minQd };
  if (building.functions?.[fn] === true) return { functionId: fn, enabled: true, minQd: building[fn]?.minQd };
  return null;
}

export function hasOperationalBuildingFunction(holding, building, fn) {
  if (fn === "production" && building?.production?.version === 2) {
    return buildingProductionStatus(holding, building).operational
      && buildingProductionOperations(building).some((op) => op.kind !== "service" && op.enabled !== false);
  }
  return Boolean(building && exactFunction(building, fn)?.enabled && buildingProductionStatus(holding, building).operational);
}

export function isAvailableProductionStorageRoom(holding, room, user) {
  if (!hasOperationalBuildingFunction(holding, room, "storage")) return false;
  if (user === undefined) return true;
  const provider = resolveCanonicalFunctionProvider(room, "storage");
  return canReadWorkTarget(holding, { sourceId: room.id }, user) && (!provider
    || canReadWorkTarget(holding, { sourceId: room.id, functionId: productionOperationFunctionId(provider) }, user));
}

export function hasConfirmedWorkedFunction(holding, building, fn, { periodKey, minQd } = {}) {
  if (!building) return false;
  const target = exactFunction(building, fn);
  if (!target?.enabled || !buildingProductionStatus(holding, building).operational) return false;
  const state = building.serviceState;
  const lastPeriod = completedTendayIndex(holding);
  const expectedPeriod = periodKey ?? (lastPeriod > 0 ? `tenday:${lastPeriod}` : null);
  const byFunction = state?.workedQdByFunction ?? {};
  return Boolean(expectedPeriod && state?.periodKey === expectedPeriod && Object.hasOwn(byFunction, target.functionId)
    && Number(byFunction[target.functionId]) >= Math.max(1, minQd ?? target.minQd ?? buildingMinOperationalQd(building)));
}

export function buildingProductionSummary(building) {
  return buildingProductionOperations(building).map((operation) => ({
    operationId: operation.id, functionId: productionOperationFunctionId(operation), kind: operation.kind,
    label: operation.label || operation.id, visibility: building.visibility === "gm" || operation.visibility === "gm" ? "gm" : "public",
    enabled: operation.enabled !== false, activeBatches: operation.activeBatches?.length ?? 0
  }));
}
