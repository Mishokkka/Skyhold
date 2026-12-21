import { allResourceDefs } from "../../core/resources.js";
import { MATERIAL_GROUPS } from "../../core/material-groups.js";
import { normalizeBuildingProduction } from "../../engines/production/operations.js";
import { BUILDING_CATALOG_V74, LEGACY_BUILDING_FIELDS } from "./building-catalog.js";

const object = (value) => value != null && typeof value === "object" && !Array.isArray(value);
const identifier = (value) => typeof value === "string" && Boolean(value.trim()) && value === value.trim();
const REF_FIELDS = Object.freeze(["requiredBuildingIds", "requiredAnyBuildingIds", "upgradesFromTemplateIds"]);

function validateLaborShell(labor) {
  if (labor === undefined) return;
  if (!object(labor)) throw new TypeError("неверное поле labor");
  if (labor.version !== undefined && labor.version !== 2) throw new TypeError("неверное поле labor.version");
  if (labor.capacityQd !== undefined && labor.capacityQd !== null
    && (!Number.isSafeInteger(labor.capacityQd) || labor.capacityQd < 0)) {
    throw new TypeError("неверное поле labor.capacityQd");
  }
}

function validateShellNumbers(row) {
  for (const field of ["baseUpkeepMonthlyCopper", "operatingUpkeepMonthlyCopper", "wageDailyCopper"]) {
    if (row[field] !== undefined && (typeof row[field] !== "number" || !Number.isFinite(row[field]) || row[field] < 0)) {
      throw new TypeError(`неверное поле ${field}`);
    }
  }
  for (const section of ["storage", "housing"]) {
    if (row[section] === undefined) continue;
    if (!object(row[section])) throw new TypeError(`неверное поле ${section}`);
    if (row[section].capacity !== undefined && (!Number.isSafeInteger(row[section].capacity) || row[section].capacity < 0)) {
      throw new TypeError(`неверное поле ${section}.capacity`);
    }
  }
}

function referencedResourceIds(production) {
  const refs = [];
  for (const op of production?.operations ?? []) {
    if (op.kind === "craft") {
      for (const recipe of [op.recipe, ...(op.allowedRecipes ?? [])]) {
        for (const row of [...(recipe.inputs ?? []), ...(recipe.fuel ?? [])]) {
          if (!MATERIAL_GROUPS.some(({ id }) => row.resourceId === `group:${id}`)) refs.push({ resourceId: row.resourceId, field: `operation ${op.id}` });
        }
        for (const row of recipe.outputs ?? []) refs.push({ resourceId: row.resourceId, field: `operation ${op.id}` });
      }
    } else if (op.kind === "agriculture") {
      for (const crop of op.crops ?? []) {
        refs.push({ resourceId: crop.resourceId, field: `operation ${op.id}` });
        for (const seed of crop.seeds ?? []) refs.push({ resourceId: seed.resourceId, field: `operation ${op.id}` });
      }
    } else if (op.kind === "livestock") {
      for (const [key, value] of Object.entries(op.profile ?? {})) {
        if (key.endsWith("ResourceId") && value) refs.push({ resourceId: value, field: `operation ${op.id}.${key}` });
      }
    } else if (op.kind === "service") {
      for (const row of op.consumables ?? []) refs.push({ resourceId: row.resourceId, field: `operation ${op.id}` });
    }
  }
  return refs;
}

export function validateBuildingContentPackV74(pack, { knownTemplateIds, knownResourceIds } = {}) {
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
      validateLaborShell(row.labor);
      validateShellNumbers(row);
      for (const field of REF_FIELDS) {
        if (row[field] !== undefined && (!Array.isArray(row[field]) || !row[field].every(identifier))) throw new TypeError(`неверное поле ${field}`);
      }
      const production = normalizeBuildingProduction(row);
      for (const op of production.operations) {
        if (op.kind !== "craft") continue;
        if (op.allowedRecipes !== undefined && !Array.isArray(op.allowedRecipes)) {
          throw new TypeError(`операция ${op.id}: allowedRecipes должен быть списком`);
        }
        for (const recipe of op.allowedRecipes ?? []) {
          if (!object(recipe)) throw new TypeError(`операция ${op.id}: некорректный альтернативный рецепт`);
        }
      }
      buildings.push({ ...structuredClone(row), production });
    } catch (error) {
      errors.push(`${position}: ${error.message}.`);
    }
  }
  const knownIds = new Set([...(knownTemplateIds ?? BUILDING_CATALOG_V74.map((template) => template.id)), ...ids]);
  const packResources = Array.isArray(pack.content.resources) ? pack.content.resources : [];
  const validResources = new Set([
    "custom",
    ...allResourceDefs({ includeHidden: true, catalogRows: packResources }).map((res) => res.id),
    ...(knownResourceIds ?? [])
  ]);
  for (const [index, row] of pack.content.buildings.entries()) {
    if (!object(row)) continue;
    const position = `Здание ${index + 1}${identifier(row?.id) ? ` (${row.id})` : ""}`;
    for (const field of REF_FIELDS) {
      if (!Array.isArray(row[field])) continue;
      for (const refId of row[field]) {
        if (identifier(refId) && !knownIds.has(refId)) {
          errors.push(`${position}: поле ${field} ссылается на неизвестный шаблон "${refId}".`);
        }
      }
    }
  }
  for (const [index, building] of buildings.entries()) {
    const position = `Здание ${index + 1} (${building.id})`;
    for (const op of building.production?.operations ?? []) {
      if (op.kind !== "service") continue;
      for (const field of ["prerequisites", "prerequisitesAny"]) {
        for (const req of op[field] ?? []) {
          if (!knownIds.has(req.buildingId)) {
            errors.push(`${position}: операция ${op.id} (${field}) ссылается на неизвестный шаблон "${req.buildingId}".`);
          }
        }
      }
    }
    for (const { resourceId, field } of referencedResourceIds(building.production)) {
      if (!validResources.has(resourceId)) {
        errors.push(`${position}: ${field} ссылается на неизвестный ресурс "${resourceId}".`);
      }
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true, errors: [], buildings };
}
