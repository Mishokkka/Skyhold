import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { checkCatalogLoadBoundary } from "./building-catalog-load-boundary-check.mjs";
import { normalizeSkyholdData } from "../data/normalizers.js";
import { DEFAULT_BUILDING_TEMPLATES } from "../data/building-templates.js";
import { importLaputaHolding } from "../data/laputa-service.js";
import { LEGACY_BUILDING_FIELDS } from "../data/building-legacy-fields.js";

export function checkBuildingCatalogCharacterization() {
  checkCatalogLoadBoundary();
  const world = normalizeSkyholdData();
  assert.equal(world.meta.schemaVersion, 74);
  assert.equal(world.meta.templateCatalogVersion, 21);
  for (const route of ["templates/parts/skyhold-tab-gm.hbs", "scripts/apps/skyhold-app.js",
    "scripts/apps/domains/child-window-domain.js", "scripts/apps/lazy-apps.js", "scripts/apps/domains/events/building-events.js"]) {
    const source = readFileSync(new URL(`../../${route}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /open-building-catalog-migration|BuildingCatalogMigration|catalog-migration\.js/, route);
  }
  const { imported } = importLaputaHolding(world);
  assert.equal(imported.buildings.list.length, 17);
  for (const building of imported.buildings.list) {
    const template = DEFAULT_BUILDING_TEMPLATES.find((row) => row.id === building.templateId);
    assert.deepEqual(building.labor, template.labor, building.id);
    assert.deepEqual(building.production, template.production, building.id);
    assert.ok(LEGACY_BUILDING_FIELDS.every((field) => !Object.hasOwn(building, field)), building.id);
  }
  const rebalancedWorld = normalizeSkyholdData();
  const customQuarry = rebalancedWorld.catalog.buildings.find((row) => row.id === "quarry");
  customQuarry.labor = { version: 2, capacityQd: 144 };
  const { imported: rebalancedLaputa } = importLaputaHolding(rebalancedWorld);
  assert.equal(
    rebalancedLaputa.buildings.list.find((row) => row.id === "laputa-building-quarry")?.labor?.capacityQd,
    144,
    "Laputa import must pull rebalanced building stats from the active catalog"
  );
  return true;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  checkBuildingCatalogCharacterization();
  console.log("FBL Skyhold catalog v21: normal loading, Laputa import and no legacy Preview/Apply route.");
}
