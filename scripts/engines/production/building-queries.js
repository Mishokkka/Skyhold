import { buildingProductionOperations, canReadWorkTarget, productionOperationFunctionId } from "../../data/access-guard.js";
import { recordedWorkThreshold } from "./work-targets.js";
import { completedTendayIndex } from "../economy/building-service.js";
import { buildingProductionStatus, canonicalFunctionProviders } from "./work-targets.js";

export { buildingProductionOperations, canReadWorkTarget };
export { buildingProductionStatus, canonicalFunctionProviders, SHELL_WORK_FUNCTIONS } from "./work-targets.js";

export function resolveCanonicalFunctionProvider(building, canonicalFn) {
  return canonicalFunctionProviders(building).get(canonicalFn) ?? null;
}

export function buildingHasProduction(building) {
  if (building?.production?.version === 2) return buildingProductionOperations(building).length > 0;
  return Boolean(building?.productionLines?.length || building?.agriculture?.enabled || building?.livestock?.enabled || building?.functions?.income);
}

function exactFunction(building, fn) {
  const provider = resolveCanonicalFunctionProvider(building, fn) ?? buildingProductionOperations(building)
    .find((operation) => productionOperationFunctionId(operation) === fn);
  if (provider) return { functionId: productionOperationFunctionId(provider), enabled: provider.enabled !== false, config: provider };
  if (building.functions?.[fn] === true) return { functionId: fn, enabled: true, config: building[fn] };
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
    && Number(byFunction[target.functionId]) >= Math.max(1, minQd ?? recordedWorkThreshold(holding, building, target.functionId, target.config, { periodKey: expectedPeriod }).minQd));
}

export function buildingProductionSummary(building) {
  return buildingProductionOperations(building).map((operation) => ({
    operationId: operation.id, functionId: productionOperationFunctionId(operation), kind: operation.kind,
    label: operation.label || operation.id, visibility: building.visibility === "gm" || operation.visibility === "gm" ? "gm" : "public",
    enabled: operation.enabled !== false, activeBatches: operation.activeBatches?.length ?? 0
  }));
}
