import { LAPUTA_IMPORT as LAPUTA_V73 } from "../presets/laputa.js";
import { MAGNIFIC_PRESET as MAGNIFIC_V73 } from "../presets/magnific.js";
import { RESTORATION_SETTLEMENT_PRESET as RESTORATION_V73 } from "../presets/restoration-settlement.js";
import { instantiateBuildingV74 } from "./building-catalog.js";

function convertHolding(holding) {
  const result = structuredClone(holding);
  result.buildings.list = result.buildings.list.map(({ production, ...building }) => instantiateBuildingV74(building.templateId,
    { ...building, lifecycle: building.lifecycle ?? (building.status === "Построено" ? "active" : undefined) }));
  return result;
}

export const LAPUTA_IMPORT = { ...structuredClone(LAPUTA_V73), holding: convertHolding(LAPUTA_V73.holding) };
export const RESTORATION_SETTLEMENT_PRESET = convertHolding(RESTORATION_V73);
export const MAGNIFIC_PRESET = convertHolding(MAGNIFIC_V73);
