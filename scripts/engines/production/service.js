import { productionOperationFunctionId } from "../../data/access-guard.js";
import { buildingProductionStatus, hasOperationalBuildingFunction } from "./building-queries.js";
import { debitProductionInputs, reserveProductionInputs } from "./craft.js";
import { choice, ingredient, list, operationFields, text, whole } from "./operation-fields.js";

export const SERVICE_FUNCTIONS = Object.freeze(["income", "culture", "medical", "storage", "housing", "defense"]);

export function normalizeServiceOperation(raw) {
  const op = operationFields(raw, "service");
  const fulfillsFunctions = list(raw.fulfillsFunctions ?? [], "fulfillsFunctions")
    .map((fn) => choice(fn, SERVICE_FUNCTIONS, "canonical function"));
  if (new Set(fulfillsFunctions).size !== fulfillsFunctions.length) throw new TypeError("Duplicate fulfillsFunctions");
  const prerequisites = list(raw.prerequisites ?? [], "prerequisites").map((row) => ({
    buildingId: text(row.buildingId, "prerequisite buildingId"),
    functionId: row.functionId == null ? null : text(row.functionId, "prerequisite functionId")
  }));
  const revenueMode = choice(raw.revenueMode, ["internal-demand", "fixed", "none"], "revenueMode");
  const demandProfile = raw.demandProfile ?? {};
  if (typeof demandProfile !== "object" || Array.isArray(demandProfile)) throw new TypeError("Invalid demandProfile");
  const fixedIncomeCopper = whole(raw.fixedIncomeCopper ?? 0, "fixedIncomeCopper");
  if (revenueMode !== "fixed" && fixedIncomeCopper !== 0) throw new TypeError("Fixed income requires fixed revenue mode");
  return { ...op, functionId: productionOperationFunctionId(op), fulfillsFunctions, prerequisites, revenueMode, fixedIncomeCopper,
    demandProfile: structuredClone(demandProfile), minQd: whole(raw.minQd ?? 1, "minQd", 1),
    consumables: list(raw.consumables ?? [], "consumables").map(ingredient), finance: op.finance ?? {} };
}

export function stepServiceOperation(holding, building, op, { workQd, workerQd = {}, funded = true, excludedLotIds, periodKey }) {
  if (!funded) return { blockedReason: "unfunded" };
  if (!op.enabled || !buildingProductionStatus(holding, building).operational) return { blockedReason: "unavailable" };
  if (workQd < op.minQd) return { blockedReason: "insufficientWork" };
  if (op.prerequisites.some(({ buildingId, functionId }) => !(holding.buildings?.list ?? []).some((candidate) =>
    (candidate.id === buildingId || candidate.templateId === buildingId) &&
    (functionId ? hasOperationalBuildingFunction(holding, candidate, functionId) : buildingProductionStatus(holding, candidate).operational)))) {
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
