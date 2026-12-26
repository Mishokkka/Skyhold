import { LAPUTA_IMPORT as LAPUTA_V73 } from "../presets/laputa.js";
import { MAGNIFIC_PRESET as MAGNIFIC_V73 } from "../presets/magnific.js";
import { RESTORATION_SETTLEMENT_PRESET as RESTORATION_V73 } from "../presets/restoration-settlement.js";
import { LEGACY_BUILDING_FIELDS } from "../building-legacy-fields.js";
import { installMagnifiqueCrewRoster, isMagnifiqueShip } from "../../engines/ships/crew-roster.js";
import { instantiateBuildingV74 } from "./building-catalog.js";

function convertHolding(holding, catalogTemplates = null) {
  const result = structuredClone(holding);
  result.buildings.list = result.buildings.list.map(({ production, initialHerd, ...building }) => {
    for (const field of LEGACY_BUILDING_FIELDS) delete building[field];
    const instance = instantiateBuildingV74(
      building.templateId,
      { ...building, lifecycle: building.lifecycle ?? (building.status === "Построено" ? "active" : undefined) },
      catalogTemplates
    );
    if (initialHerd && instance.production?.operations) {
      const op = instance.production.operations.find((entry) => entry.kind === "livestock");
      if (op?.herd) {
        op.herd.adults = Math.min(op.herd.capacity ?? 12, Math.max(0, Math.floor(Number(initialHerd.adults) || 0)));
        op.herd.breedingMales = Math.min(op.herd.adults, Math.max(0, Math.floor(Number(initialHerd.breedingMales) || 0)));
      }
    }
    return instance;
  });
  for (const ship of result.special?.ships?.list ?? []) {
    if (isMagnifiqueShip(ship) && !(ship.crewResidentIds?.length)) {
      installMagnifiqueCrewRoster(result, ship, { clockQd: Number(result.gm?.calendaria?.lastQd ?? 0) });
    }
  }
  return result;
}

export function buildLaputaHolding(catalogTemplates = null) {
  return convertHolding(LAPUTA_V73.holding, catalogTemplates);
}

export const LAPUTA_IMPORT = { ...structuredClone(LAPUTA_V73), holding: buildLaputaHolding() };
export const RESTORATION_SETTLEMENT_PRESET = convertHolding(RESTORATION_V73);
export const MAGNIFIC_PRESET = convertHolding(MAGNIFIC_V73);
