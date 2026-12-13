import { productionOperationFunctionId } from "../../data/access-guard.js";
import { choice, ingredient, list, operationFields, text, whole } from "./operation-fields.js";

const SERVICE_FUNCTIONS = Object.freeze(["income", "culture", "medical", "storage", "housing", "defense"]);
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
