import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { checkCatalogLoadBoundary } from "./building-catalog-load-boundary-check.mjs";
import { normalizeSkyholdData } from "../data/normalizers.js";
import { DEFAULT_BUILDING_TEMPLATES } from "../data/building-templates.js";
import { importLaputaHolding } from "../data/laputa-service.js";
import { LEGACY_BUILDING_FIELDS } from "../data/building-legacy-fields.js";
import { applyBuildingCatalogMigration, planBuildingCatalogMigration } from "../workflows/buildings/catalog-migration.js";

export function checkBuildingCatalogMigrationCharacterization() {
  checkCatalogLoadBoundary();
  const world = normalizeSkyholdData();
  const snapshot = structuredClone(world);
  assert.equal(world.meta.schemaVersion, 74);
  assert.equal(world.meta.templateCatalogVersion, 21);
  const retired = { code: "catalog-migration-retired" };
  for (const replaceCatalog of [false, true]) {
    assert.throws(() => planBuildingCatalogMigration({ currentData: world, operationId: "retired", replaceCatalog }), retired);
    assert.throws(() => applyBuildingCatalogMigration({ currentData: world, plan: { canApply: true, replaceCatalog }, operationId: "retired" }), retired);
  }
  assert.deepEqual(world, snapshot, "Neither retired Preview nor Apply may change current world data");
  for (const route of ["templates/parts/skyhold-tab-gm.hbs", "scripts/apps/skyhold-app.js",
    "scripts/apps/domains/child-window-domain.js", "scripts/apps/lazy-apps.js", "scripts/apps/domains/events/building-events.js"]) {
    const source = readFileSync(new URL(`../../${route}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /open-building-catalog-migration|BuildingCatalogMigration|catalog-migration\.js/, route);
  }
  const { imported } = importLaputaHolding(world);
  assert.equal(imported.buildings.list.length, 12);
  for (const building of imported.buildings.list) {
    const template = DEFAULT_BUILDING_TEMPLATES.find((row) => row.id === building.templateId);
    assert.deepEqual(building.labor, template.labor, building.id);
    assert.deepEqual(building.production, template.production, building.id);
    assert.ok(LEGACY_BUILDING_FIELDS.every((field) => !Object.hasOwn(building, field)), building.id);
  }
  return true;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  checkBuildingCatalogMigrationCharacterization();
  console.log("FBL Skyhold catalog v21: normal loading, Laputa import and no legacy Preview/Apply route.");
}
