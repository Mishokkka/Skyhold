import { normalizeBuildingProduction } from "../../engines/production/operations.js";
import { LEGACY_BUILDING_FIELDS } from "./building-catalog.js";

const object = (value) => value != null && typeof value === "object" && !Array.isArray(value);
const identifier = (value) => typeof value === "string" && Boolean(value.trim()) && value === value.trim();

export function validateBuildingContentPackV74(pack) {
  if (!object(pack) || pack.schema !== "fbl-skyhold.content-pack" || pack.formatVersion !== 1 || !identifier(pack.id) || !object(pack.content)) {
    return { ok: false, errors: ["Некорректная структура контент-пака Skyhold."] };
  }
  if (pack.content.buildings === undefined) return { ok: true, errors: [], buildings: [] };
  if (!Array.isArray(pack.content.buildings)) return { ok: false, errors: ["Ожидался список зданий контент-пака."] };
  const ids = new Set(), buildings = [], errors = [];
  for (const [index, row] of pack.content.buildings.entries()) {
    const position = `Здание ${index + 1}${identifier(row?.id) ? ` (${row.id})` : ""}`;
    try {
      if (!object(row) || !identifier(row.id) || !identifier(row.name)) throw new TypeError("требуются ID и название");
      if (ids.has(row.id)) throw new TypeError("повторяющийся ID здания");
      ids.add(row.id);
      const legacy = LEGACY_BUILDING_FIELDS.filter((field) => Object.hasOwn(row, field));
      if (legacy.length) throw new TypeError(`устаревшие поля ${legacy.join(", ")}; нужен чистый контент-пак v74 с production.version: 2`);
      for (const field of ["requiredBuildingIds", "requiredAnyBuildingIds", "upgradesFromTemplateIds"]) {
        if (row[field] !== undefined && (!Array.isArray(row[field]) || !row[field].every(identifier))) throw new TypeError(`неверное поле ${field}`);
      }
      buildings.push({ ...structuredClone(row), production: normalizeBuildingProduction(row) });
    } catch (error) {
      errors.push(`${position}: ${error.message}.`);
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true, errors: [], buildings };
}
