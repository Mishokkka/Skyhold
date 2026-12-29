import { BuildingProductionDomain } from "../apps/domains/building/production-domain.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { checkCatalogLoadBoundary } from "./building-catalog-load-boundary-check.mjs";
import { normalizeSkyholdData } from "../data/normalizers.js";
import { DEFAULT_BUILDING_TEMPLATES } from "../data/building-templates.js";
import { APPROVED_BUILDING_TEMPLATE_MANIFEST } from "../data/building-template-catalog/approved.js";
import { importLaputaHolding } from "../data/laputa-service.js";
import { LEGACY_BUILDING_FIELDS } from "../data/building-legacy-fields.js";

export function checkBuildingCatalogCharacterization() {
  checkCatalogLoadBoundary();
  const byId = new Map(DEFAULT_BUILDING_TEMPLATES.map((building) => [building.id, building]));
  const defense = BuildingProductionDomain._buildingDefenseSummary.call({ _safeNumber: Number },
    byId.get("barricade-line"), { people: { list: [] } }, null, { value: "built" });
  assert.deepEqual([defense.assigned, defense.fromWorkers, defense.total], [0, 0, 1]);
  for (const [id, comfort] of Object.entries({ "comfortable-house": 1, inn: 1, "family-house": 0, "common-house": 0,
    "boarding-house": 0, barracks: 0, bunkhouse: -1, mansion: 2, "worker-dormitory": -1 })) {
    assert.equal(byId.get(id).housing.comfort, comfort, id);
  }
  const dorm = byId.get("worker-dormitory");
  assert.deepEqual([dorm.housing.staffedComfort, dorm.activation.minOperationalQd], [0, 10]);
  assert.deepEqual(byId.get("greenhouse-complex").production.operations.filter((op) => op.kind === "craft")
    .map(({ recipe }) => [recipe.outputs[0].resourceId, recipe.outputs[0].qty, recipe.workQdTotal]),
  [["vegetables", 30, 9], ["fruits", 27, 9], ["herbs", 8, 9]]);
  assert.equal(byId.get("greenhouse-complex").workersMax, 6);
  assert.equal(byId.get("greenhouse-complex").operatingUpkeepMonthlyCopper, 108);
  assert.equal(byId.get("soapworks").production.operations[0].id, "line-1-soap");
  assert.equal(byId.get("soapworks").production.operations[0].label, "Мыло и средства ухода");
  assert.deepEqual(byId.get("cannery").production.operations.filter((op) => op.kind === "craft")
    .map((op) => [op.id, op.recipe.workQdTotal]),
  [["line-1-canned-meat", 4], ["line-2-canned-fish", 4], ["line-3-canned-fruit", 2], ["line-4-canned-vegetables", 3]]);
  assert.deepEqual(byId.get("military-factory").production.operations.filter((op) => op.kind === "craft")
    .map((op) => [op.recipe.outputs[0].resourceId, op.recipe.workQdTotal]),
  [["military-supplies-complex", 2], ["armament-complex", 17], ["armament-elite", 32]]);
  assert.deepEqual(byId.get("mine").production.operations.filter((op) => op.kind === "craft")
    .map((op) => [op.id, op.enabled, op.recipe.outputs[0].qty, op.recipe.workQdTotal]),
  [["line", true, 2, 1], ["mine-solid-fuel", false, 5, 4], ["mine-salt", false, 6, 1], ["mine-copper", false, 1, 5], ["mine-nonferrous", false, 1, 4]]);
  assert.deepEqual(byId.get("forge").production.operations[0].recipe.fuel.map(({ resourceId, qty }) => [resourceId, qty]),
    [["group:heat.coal", 1], ["group:heat.wood", 3]]);
  assert.equal(byId.get("forge").production.operations[0].recipe.fuelMode, "or");
  assert.deepEqual(byId.get("glassworks").production.operations[0].recipe.fuel.map(({ resourceId, qty }) => [resourceId, qty]),
    [["group:heat.coal", 2], ["group:heat.liquid", 1]]);
  assert.equal(byId.get("glassworks").production.operations[0].recipe.fuelMode, "or");
  assert.ok(byId.get("brewery").production.operations.some((op) => op.id === "line-3-mead" && op.recipe.outputs[0].resourceId === "alcohol-general-cheap-weak"));
  assert.ok(byId.get("tailor-shop").production.operations.some((op) => op.id === "line-3-leather-goods" && op.recipe.inputs.some((row) => row.resourceId === "leather")));
  for (const template of APPROVED_BUILDING_TEMPLATE_MANIFEST) {
    for (const line of template.productionLines ?? []) {
      assert.equal(line.costsText, line.expenses, `${template.id}:${line.id}`);
    }
    if (template.id === "inn") assert.equal(template.activation.anyWorkingFunction, false);
  }
  for (const template of DEFAULT_BUILDING_TEMPLATES) {
    assert.equal(template.baseUpkeepMonthlyCopper % 3, 0, template.id);
    assert.equal((template.operatingUpkeepMonthlyCopper ?? 0) % 3, 0, template.id);
    if (template.wageDailyCopper > 0) {
      for (const op of template.production.operations) {
        assert.ok(op.finance.dailyRateCopper > 0, `${template.id}:${op.id}`);
      }
    }
  }
  const greenhouse = DEFAULT_BUILDING_TEMPLATES.find((row) => row.id === "greenhouse-complex");
  assert.equal(greenhouse.activation.minOperationalQd, 0);
  assert.equal(greenhouse.activation.requiresMeaningfulResult, true);
  assert.match(greenhouse.activationConditionText, /содержательный результат.*Минимального порога QD нет/);
  const world = normalizeSkyholdData();
  assert.equal(world.meta.schemaVersion, 75);
  assert.equal(world.meta.templateCatalogVersion, 22);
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
    const expectedProduction = structuredClone(template.production);
    if (building.id === "laputa-building-pasture") {
      const herd = expectedProduction.operations.find((op) => op.kind === "livestock")?.herd;
      herd.adults = 6;
      herd.breedingMales = 1;
    }
    assert.deepEqual(building.production, expectedProduction, building.id);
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
  console.log("FBL Skyhold catalog v22: normal loading, Laputa import and no legacy Preview/Apply route.");
}
