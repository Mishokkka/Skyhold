import { productionOperationFunctionId } from "../../data/access-guard.js";
import { buildingServiceBlockReasons } from "../economy/building-service.js";
import { buildingProductionStatus, hasOperationalBuildingFunction } from "./building-queries.js";
import { debitProductionInputs, reserveProductionInputs } from "./craft.js";
import { choice, ingredient, list, operationFields, text, whole } from "./operation-fields.js";

export const SERVICE_FUNCTIONS = Object.freeze(["income", "culture", "medical", "storage", "housing", "defense"]);
const DEMAND_KINDS = Object.freeze(["resource", "item", "service"]);
const PREREQUISITE_MODES = Object.freeze(["operational", "service"]);

function normalizePrerequisite(row) {
  const mode = choice(row?.mode ?? "operational", PREREQUISITE_MODES, "prerequisite mode");
  return {
    buildingId: text(row?.buildingId, "prerequisite buildingId"),
    functionId: row?.functionId == null ? null : text(row.functionId, "prerequisite functionId"),
    ...(mode === "service" ? { mode } : {})
  };
}

function nonNegativeNumber(value, field) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new TypeError(`Invalid ${field}`);
  return value;
}

function validateDemandProfile(profile) {
  if (typeof profile !== "object" || profile === null || Array.isArray(profile)) throw new TypeError("Invalid demandProfile");
  for (const field of ["sourceIds", "allowedTags", "allowedCategoryTags", "preferredTags"]) {
    if (profile[field] !== undefined) list(profile[field], `demandProfile.${field}`).forEach((id) => text(id, `demandProfile.${field}[]`));
  }
  if (profile.allowedKinds !== undefined) list(profile.allowedKinds, "demandProfile.allowedKinds").forEach((kind) => choice(kind, DEMAND_KINDS, "demandProfile.allowedKinds[]"));
  for (const field of ["throughputUnits", "throughputUnitsPerWorker", "demandBudgetBaseCopper", "demandBudgetPerWorkerCopper", "sellerEfficiency", "priority"]) {
    if (profile[field] !== undefined) nonNegativeNumber(profile[field], `demandProfile.${field}`);
  }
  if (profile.service !== undefined) {
    if (typeof profile.service !== "object" || profile.service === null || Array.isArray(profile.service)) throw new TypeError("Invalid demandProfile.service");
    if (profile.service.enabled !== undefined) choice(profile.service.enabled, [true, false], "demandProfile.service.enabled");
    for (const field of ["units", "unitsPerWorker", "basePriceCopper"]) {
      if (profile.service[field] !== undefined) nonNegativeNumber(profile.service[field], `demandProfile.service.${field}`);
    }
  }
  return structuredClone(profile);
}

export function normalizeServiceOperation(raw) {
  const op = operationFields(raw, "service");
  const fulfillsFunctions = list(raw.fulfillsFunctions ?? [], "fulfillsFunctions")
    .map((fn) => choice(fn, SERVICE_FUNCTIONS, "canonical function"));
  if (new Set(fulfillsFunctions).size !== fulfillsFunctions.length) throw new TypeError("Duplicate fulfillsFunctions");
  const prerequisites = list(raw.prerequisites ?? [], "prerequisites").map(normalizePrerequisite);
  const prerequisitesAny = list(raw.prerequisitesAny ?? [], "prerequisitesAny").map(normalizePrerequisite);
  const revenueMode = choice(raw.revenueMode, ["internal-demand", "fixed", "none"], "revenueMode");
  const demandProfile = validateDemandProfile(raw.demandProfile ?? {});
  const fixedIncomeCopper = whole(raw.fixedIncomeCopper ?? 0, "fixedIncomeCopper");
  if (revenueMode !== "fixed" && fixedIncomeCopper !== 0) throw new TypeError("Fixed income requires fixed revenue mode");
  return { ...op, functionId: productionOperationFunctionId(op), fulfillsFunctions, prerequisites, prerequisitesAny, revenueMode, fixedIncomeCopper,
    demandProfile, minQd: whole(raw.minQd ?? 1, "minQd", 1),
    consumables: list(raw.consumables ?? [], "consumables").map(ingredient), finance: op.finance ?? {} };
}

function prerequisiteMet(holding, { buildingId, functionId, mode }) {
  return (holding.buildings?.list ?? []).some((candidate) => {
    if (candidate.id !== buildingId && candidate.templateId !== buildingId) return false;
    if (!buildingProductionStatus(holding, candidate).operational) return false;
    if (mode === "service") return buildingServiceBlockReasons(holding, candidate, functionId || "").active;
    return functionId ? hasOperationalBuildingFunction(holding, candidate, functionId) : true;
  });
}

export function stepServiceOperation(holding, building, op, { workQd, workerQd = {}, funded = true, excludedLotIds, periodKey }) {
  if (!funded) return { blockedReason: "unfunded" };
  if (!op.enabled || !buildingProductionStatus(holding, building).operational) return { blockedReason: "unavailable" };
  if (workQd < op.minQd) return { blockedReason: "insufficientWork" };
  const missingAll = op.prerequisites.some((req) => !prerequisiteMet(holding, req));
  const missingAny = (op.prerequisitesAny?.length ?? 0) > 0 && !op.prerequisitesAny.some((req) => prerequisiteMet(holding, req));
  if (missingAll || missingAny) {
    return { blockedReason: "prerequisites" };
  }
  const payment = reserveProductionInputs(holding, { inputs: op.consumables, fuel: [] }, excludedLotIds);
  if (!payment) return { blockedReason: "consumables" };
  debitProductionInputs(payment.debits);
  const result = { sourceId: building.id, functionId: op.functionId, operationId: op.id, revenueMode: op.revenueMode,
    workQd, workerQd, fixedIncomeCopper: op.fixedIncomeCopper, demandProfile: op.demandProfile };
  if (op.revenueMode !== "internal-demand") recordServiceWork(building, result, periodKey);
  return result;
}

export function recordServiceWork(building, result, periodKey) {
  if (building.serviceState?.periodKey !== periodKey) building.serviceState = { periodKey, workedQdByFunction: {},
    workedQdByWorkerAndFunction: {}, activeWorkerIdsByFunction: {}, meaningfulResultByFunction: {} };
  const state = building.serviceState;
  const { functionId, workQd } = result;
  const workers = Object.entries(result.workerQd);
  state.workedQdByFunction[functionId] = workQd;
  state.activeWorkerIdsByFunction[functionId] = workers.map(([id]) => id);
  state.meaningfulResultByFunction[functionId] = true;
  for (const [id, qd] of workers) {
    if (!Object.hasOwn(state.workedQdByWorkerAndFunction, id)) Object.defineProperty(state.workedQdByWorkerAndFunction, id,
      { value: {}, enumerable: true, writable: true, configurable: true });
    state.workedQdByWorkerAndFunction[id][functionId] = qd;
  }
}
