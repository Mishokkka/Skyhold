import { LAPUTA_IMPORT as LAPUTA_V73 } from "../presets/laputa.js";
import { MAGNIFIC_PRESET as MAGNIFIC_V73 } from "../presets/magnific.js";
import { RESTORATION_SETTLEMENT_PRESET as RESTORATION_V73 } from "../presets/restoration-settlement.js";
import { LEGACY_BUILDING_FIELDS } from "../building-legacy-fields.js";
import { instantiateBuildingV74 } from "./building-catalog.js";

function convertHolding(holding, catalogTemplates = null) {
  const result = structuredClone(holding);
  result.buildings.list = result.buildings.list.map(({ production, ...building }) => {
    for (const field of LEGACY_BUILDING_FIELDS) delete building[field];
    return instantiateBuildingV74(
      building.templateId,
      { ...building, lifecycle: building.lifecycle ?? (building.status === "Построено" ? "active" : undefined) },
      catalogTemplates
    );
  });
  return result;
}

export function buildLaputaHolding(catalogTemplates = null) {
  return convertHolding(LAPUTA_V73.holding, catalogTemplates);
}

export const LAPUTA_IMPORT = { ...structuredClone(LAPUTA_V73), holding: buildLaputaHolding() };
export const RESTORATION_SETTLEMENT_PRESET = convertHolding(RESTORATION_V73);
export const MAGNIFIC_PRESET = convertHolding(MAGNIFIC_V73);
