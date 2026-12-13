import assert from "node:assert/strict";
import { DEFAULT_BUILDING_TEMPLATES, TEMPLATE_CATALOG_VERSION } from "../data/building-templates.js";
import { normalizeSkyholdData, SKYHOLD_SCHEMA_VERSION } from "../data/normalizers.js";
import { productionLineEconomics } from "../engines/economy/production-economics.js";
import { planBuildingCatalogMigration } from "../workflows/buildings/catalog-migration.js";

function craftLineFromV74(op) {
  return {
    id: op.id,
    active: op.enabled !== false,
    source: "workers",
    resourceId: op.recipe?.outputs?.[0]?.resourceId ?? "",
    outputQty: op.recipe?.outputs?.[0]?.qty ?? 0,
    workQd: op.recipe?.workQdTotal ?? 1,
    agingQd: op.recipe?.agingQd ?? 0,
    expenses: [...(op.recipe?.inputs ?? []), ...(op.recipe?.fuel ?? [])]
      .map((row) => `${row.resourceId} ${row.qty}`).join(", "),
    wageDailyCopper: op.finance?.dailyRateCopper ?? 0
  };
}

export function checkProductionCapacityCatalog() {
  assert.equal(TEMPLATE_CATALOG_VERSION, 21);
  const expected = [
    ["cheesery", "aged-cheese", 80, 30, 30, [["milk", 2], ["fuel-solid", 1 / 8]], 1.375],
    ["brewery", "alcohol-brewed-cheap-weak", 32, 12, 10, [["grain", 3], ["hops", 1], ["fuel-solid", 1 / 8]], 3.375],
    ["brewery", "alcohol-brewed-fine-weak", 32, 28, 20,
      [["grain", 4], ["hops", 2], ["sugar", 1], ["spices", 1 / 2], ["fuel-solid", 1 / 8]], 2.875],
    ["winery", "alcohol-wine-cheap-weak", 20, 20, 30, [["grapes", 6]], 3],
    ["winery", "alcohol-wine-fine-weak", 20, 40, 90, [["grapes", 16]], 6],
    ["tannery", "leather", 30, 15, 30, [["pelt", 1]], 1.5],
    ["smokehouse", "dried-fruit", 24, 6, 1, [["fruits", 4 / 3], ["fuel-solid", 1 / 12]], 19 / 12],
    ["brickworks", "bricks", 40, 20, 5, [["fuel-solid", 1 / 4]], 1]
  ];
  for (const [id, resource, qty, labor, days, costs, margin] of expected) {
    const building = DEFAULT_BUILDING_TEMPLATES.find((b) => b.id === id);
    const op = (building.production?.operations ?? []).find((row) => row.kind === "craft" && row.recipe?.outputs?.[0]?.resourceId === resource);
    assert.ok(op, `${id}/${resource}: v74 craft operation must exist`);
    const line = craftLineFromV74(op);
    assert.deepEqual([line.outputQty, line.workQd, line.agingQd], [qty, labor, days * 4]);
    const actualCosts = [...(op.recipe?.inputs ?? []), ...(op.recipe?.fuel ?? [])].map((cost) => [cost.resourceId, cost.qty / qty]);
    assert.deepEqual(actualCosts, costs, `${id}/${resource}: approved bulk ingredient ratios`);
    assert.ok(Math.abs(productionLineEconomics(line, building).marginMin / qty - margin) < 1e-9, "Approved full-batch unit margin");
  }
  const templates = structuredClone(DEFAULT_BUILDING_TEMPLATES);
  const data = normalizeSkyholdData({ meta: { schemaVersion: SKYHOLD_SCHEMA_VERSION, templateCatalogVersion: TEMPLATE_CATALOG_VERSION, sharedMarkets: { enabled: true, version: 1, clockTenday: 0, demand: {}, stock: {} }, revision: 7 }, catalog: { buildings: templates },
    holdings: [{ id: "capacity-refresh", buildings: { list: templates.filter((b) => expected.some(([id]) => b.id === id))
      .map((b) => ({ ...structuredClone(b), id: `built-${b.id}`, templateId: b.id })) } }] });
  assert.throws(() => planBuildingCatalogMigration({ currentData: data, operationId: "capacity-v21-retired", replaceCatalog: true }),
    { code: "catalog-migration-retired" }, "legacy catalog migration workflow remains retired in v74");
}
