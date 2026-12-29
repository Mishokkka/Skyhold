import { DECLARATIVE_BUILDING_TEMPLATES } from "../building-template-source.js";
import { TEMPLATE_CATALOG_VERSION } from "../building-template-version.js";
import { LEGACY_BUILDING_FIELDS } from "../building-legacy-fields.js";
import { normalizeBuildingLabor } from "../labor-model.js";
import { normalizeLivestockBuilding } from "../livestock.js";
import { normalizeAgricultureState } from "../agriculture.js";
import { normalizeBuildingOperationalState } from "../../core/building-state.js";
import { materialGroup } from "../../core/material-groups.js";
import { parseResourceCosts, resourceShelfLifeQd } from "../../core/resources.js";
import { normalizeBuildingProduction } from "../../engines/production/operations.js";

const MEDICAL_TEMPLATE_IDS = new Set(["lazaret", "hospital"]);
export { LEGACY_BUILDING_FIELDS };

function parseFuelSpec(spec) {
  if (!spec) return { rows: [], implicitOr: false };
  if (typeof spec === "string") {
    const parsed = parseResourceCosts(spec);
    if (parsed.length === 1 && Array.isArray(parsed[0].alternatives) && parsed[0].alternatives.length) {
      return { rows: parsed[0].alternatives, implicitOr: true };
    }
    return { rows: parsed, implicitOr: false };
  }
  if (!Array.isArray(spec)) return { rows: [], implicitOr: false };
  return {
    implicitOr: false,
    rows: spec.map((row) => {
      const rawId = String(row?.resourceId ?? "").trim();
      const qty = Math.max(1, Math.ceil(Number(row?.qty) || 0));
      if (rawId.startsWith("group:")) {
        const group = materialGroup(rawId.slice(6));
        return {
          ...(group ? { resourceGroup: group.id } : {}),
          resourceId: group ? `group:${group.id}` : rawId,
          name: row?.name || group?.label || rawId,
          qty
        };
      }
      return { resourceId: rawId, ...(row?.name ? { name: row.name } : {}), qty };
    })
  };
}

function fromCraft(line, finance, index) {
  const costs = parseResourceCosts(line.expenses || line.costsText);
  const isFuel = (row) => row.resourceId === "fuel-solid" || row.resourceId === "fuel-liquid"
    || row.resourceId === "group:fuel" || row.resourceId === "group:fuel.hearth"
    || row.resourceId.startsWith("group:heat.");
  const hasDeclarativeFuel = Array.isArray(line.fuel) || typeof line.fuel === "string";
  const inputs = hasDeclarativeFuel ? costs : costs.filter((row) => !isFuel(row));
  const parsedFuel = hasDeclarativeFuel ? parseFuelSpec(line.fuel) : { rows: costs.filter(isFuel), implicitOr: false };
  const fuel = parsedFuel.rows;
  const fuelMode = (line.fuelMode === "or" || parsedFuel.implicitOr) && fuel.length > 1 ? "or" : "and";
  return { id: line.id || `line-${index + 1}`, kind: "craft", label: line.name || line.mode,
    useWorkerQualification: line.useWorkerQualification ?? true, enabled: line.active !== false, visibility: line.visibility ?? "public", minQd: 0,
    preferredRoomId: line.storageRoomId,
    finance: { ...finance, dailyRateCopper: line.wageDailyCopper ?? finance.dailyRateCopper,
      operatingUpkeepCopper: Math.ceil((line.operatingUpkeepMonthlyCopper ?? 0) / 3) },
    recipe: { inputs, fuel, ...(fuelMode === "or" ? { fuelMode } : {}),
      outputs: [{ resourceId: line.resourceId, name: line.resource, qty: line.outputQty }],
      workQdTotal: line.workQd, agingQd: (line.waitDays ?? 0) * 4, shelfLifeQd: resourceShelfLifeQd(line.resourceId) } };
}

function fromAgriculture(agriculture, finance) {
  const state = normalizeAgricultureState(agriculture.state, { activeCropId: agriculture.activeCropId });
  return { id: "field", kind: "agriculture", label: "Земледелие", enabled: agriculture.enabled !== false,
    useWorkerQualification: agriculture.useWorkerQualification ?? true, visibility: agriculture.visibility ?? "public", finance, minQd: 0, crops: agriculture.crops,
    cropId: state.cropId || agriculture.activeCropId, autoSow: agriculture.operations?.sow !== false,
    phase: state.phase,
    phaseProgressQd: state.phase === "sowing" ? state.sowingProgressQd
      : state.phase === "growing" ? state.growingElapsedQd
        : state.phase === "harvesting" ? state.harvestProgressQd : 0,
    readyAgeQd: state.readyAgeQd, readySeasonKey: state.readySeasonKey || null, seedsPaid: state.sowingProgressQd > 0,
    harvestsThisYear: state.harvestsThisYear, harvestTotalQty: state.harvestTotalQty, harvestedQty: state.harvestedQty,
    preferredRoomId: agriculture.outputRoomId };
}

function fromLivestock(raw, finance) {
  const livestock = normalizeLivestockBuilding(raw);
  if (!livestock) throw new TypeError("Требуется явный вид скота");
  const { eggs, milk, slaughterQty, slaughterBreedingMales, shearQty, feedPriority } = livestock.operations;
  return { id: "herd", kind: "livestock", label: livestock.profile.label, enabled: livestock.enabled,
    visibility: raw.visibility ?? "public", finance, minQd: 0, speciesId: livestock.speciesId,
    speciesOptions: livestock.speciesOptions, profile: livestock.profile, herd: livestock.state, eggs, milk, feedPriority,
    preferredRoomId: livestock.outputRoomId, orders: { slaughterQty, slaughterBreedingMales, shearQty } };
}

function fromService(shell, income, finance) {
  const id = shell.templateId ?? shell.id;
  const medical = MEDICAL_TEMPLATE_IDS.has(id) || shell.medical?.enabled === true;
  if (!medical && !shell.functions?.income && !(shell.functions?.culture && (shell.activation?.minOperationalQd || id === "apothecary"))) return null;
  const trade = income?.trade;
  const fixedIncomeCopper = !trade?.enabled ? income?.base ?? 0 : 0;
  const modes = shell.prerequisiteModes ?? {};
  const operationalPrereq = (ids) => (ids ?? []).filter((reqId) => reqId && modes[reqId] !== "construction")
    .map((buildingId) => ({ buildingId, functionId: null, ...(modes[buildingId] === "service" ? { mode: "service" } : {}) }));
  const prerequisites = [
    ...operationalPrereq(shell.requiredBuildingIds),
    ...(shell.requiresConstructionCenter === true ? [{ buildingId: "construction-center", functionId: null }] : [])
  ];
  const prerequisitesAny = operationalPrereq(shell.requiredAnyBuildingIds);
  return { id: id === "inn" ? "inn-host" : medical ? "care" : "service", kind: "service", label: shell.workerRole || "Услуга",
    enabled: true, visibility: income?.visibility ?? "public",
    fulfillsFunctions: [...(shell.functions?.income ? ["income"] : []), ...(medical ? ["medical"] : []),
      ...(shell.functions?.culture ? ["culture"] : []), ...(id === "inn" && shell.functions?.housing ? ["housing"] : [])],
    prerequisites, prerequisitesAny,
    ...(income?.thresholdMode ? { thresholdMode: income.thresholdMode } : {}),
    minQd: Math.max(1, shell.activation?.minOperationalQd ?? 1),
    consumables: medical ? [{ resourceId: "medical-supplies", qty: 1 }] : [],
    revenueMode: trade?.enabled ? "internal-demand" : fixedIncomeCopper ? "fixed" : "none", fixedIncomeCopper,
    demandProfile: trade?.enabled ? { ...trade, priority: trade.gmPriority,
      allowedKinds: trade.kind === "resources" ? ["resource"] : trade.kind === "items" ? ["item"] : ["resource", "item", "service"] } : {},
    finance: { ...finance, dailyRateCopper: income?.wageDailyCopper ?? finance.dailyRateCopper,
      operatingUpkeepCopper: Math.ceil((income?.operatingUpkeepMonthlyCopper ?? 0) / 3) } };
}

export function convertBuildingToV74(building) {
  const { productionLines = [], agriculture, livestock, income, ...shell } = structuredClone(building);
  for (const field of LEGACY_BUILDING_FIELDS) delete shell[field];
  shell.labor = normalizeBuildingLabor(shell.labor, shell);
  const finance = { dailyRateCopper: shell.wageDailyCopper ?? 0, operatingUpkeepCopper: 0 };
  const operations = productionLines.map((line, index) => fromCraft(line, finance, index));
  if (agriculture) operations.push(fromAgriculture(agriculture, finance));
  if (livestock) operations.push(fromLivestock(livestock, finance));
  const service = fromService(shell, income, finance);
  if (service) operations.push(service);
  const result = { ...shell, overtimeAllowed: shell.overtimeAllowed === true, production: { version: 2, operations } };
  result.production = normalizeBuildingProduction(result);
  return result;
}

export const BUILDING_CATALOG_V74 = Object.freeze(DECLARATIVE_BUILDING_TEMPLATES.map((template) =>
  convertBuildingToV74({ ...template, templateVersion: TEMPLATE_CATALOG_VERSION })));
const byId = new Map(BUILDING_CATALOG_V74.map((template) => [template.id, template]));

export function instantiateBuildingV74(templateId, overrides = {}, catalogTemplates = null) {
  const custom = Array.isArray(catalogTemplates)
    ? catalogTemplates.find((row) => row && String(row.id) === String(templateId))
    : null;
  const template = custom ? (custom.production?.version === 2 ? custom : convertBuildingToV74(custom)) : byId.get(templateId);
  if (!template) throw new TypeError(`Неизвестный чертёж v74: ${templateId}`);
  const building = { ...structuredClone(template), ...structuredClone(overrides), templateId };
  if (!building.id) throw new TypeError("Требуется ID экземпляра здания");
  building.production = normalizeBuildingProduction(building);
  return normalizeBuildingOperationalState(building);
}
