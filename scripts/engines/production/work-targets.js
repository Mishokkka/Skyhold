import { productionOperationFunctionId } from "../../data/access-guard.js";
import { buildingLaborCapacityQd, buildingMinOperationalQd } from "../../data/labor-model.js";
import { buildingProductionOperations, buildingProductionStatus, canReadWorkTarget, canonicalFunctionProviders,
  SHELL_WORK_FUNCTIONS } from "./building-queries.js";

const whole = (value, fallback = 0) => Number.isSafeInteger(value) && value >= 0 ? value : fallback;

export function describeBuildingWorkTargets(holding, building, { user, baseNormalQd, allowMedicalOvertime = true } = {}) {
  if (!building?.id) return [];
  const sourceId = String(building.id);
  const capacity = buildingLaborCapacityQd(building, { baseNormalQd });
  const state = buildingProductionStatus(holding, building);
  const providers = canonicalFunctionProviders(building);
  const operations = buildingProductionOperations(building);
  const shell = SHELL_WORK_FUNCTIONS.filter((fn) => building.functions?.[fn] === true && !providers.has(fn));
  const describe = (kind, functionId, config, operationId = null) => {
    const minQd = whole(config.minQd, buildingMinOperationalQd(building));
    const limit = whole(config.maxQd, capacity);
    const maxQd = capacity === null ? limit : Math.min(capacity, limit);
    const fulfills = [...new Set(config.fulfillsFunctions ?? [])];
    const configuredOvertime = config.overtimeKind ?? (kind === "medical" || fulfills.includes("medical") ? "medical" : "standard");
    const overtimeAllowed = configuredOvertime !== "none" && (configuredOvertime === "medical"
      ? allowMedicalOvertime && config.overtimeAllowed !== false : config.overtimeAllowed === true);
    const blockedReason = state.blockedReason || (config.enabled === false ? "disabled" : maxQd === 0 ? "noCapacity"
      : maxQd !== null && minQd > maxQd ? "insufficientCapacity" : "");
    return { sourceId, functionId, operationId, kind, label: config.label || functionId, maxQd, minQd, buildingCapacityQd: capacity,
      overtimeAllowed, overtimeKind: overtimeAllowed ? configuredOvertime : "none",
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
