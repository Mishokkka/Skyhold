import assert from "node:assert/strict";
import { DEFAULT_BUILDING_TEMPLATES, TEMPLATE_CATALOG_VERSION } from "../data/building-templates.js";
import { cheapestResourceForGroup, resourceBasePriceCopper } from "../core/resources.js";

function primaryFuel(recipe) {
  const fuel = recipe?.fuel ?? [];
  return recipe?.fuelMode === "or" && fuel.length > 1 ? fuel.slice(0, 1) : fuel;
}

function unitCost(resourceId) {
  return String(resourceId ?? "").startsWith("group:")
    ? (cheapestResourceForGroup(resourceId)?.basePriceCopper ?? 0)
    : resourceBasePriceCopper(resourceId);
}

function craftMarginCopper(op, building) {
  const output = op.recipe?.outputs?.[0];
  const revenue = (output?.qty ?? 0) * resourceBasePriceCopper(output?.resourceId ?? "");
  const inputCost = [...(op.recipe?.inputs ?? []), ...primaryFuel(op.recipe)]
    .reduce((sum, row) => sum + (row.qty ?? 0) * unitCost(row.resourceId), 0);
  const dailyRate = op.finance?.dailyRateCopper ?? building.wageDailyCopper ?? 0;
  const laborCost = ((op.recipe?.workQdTotal ?? 1) * dailyRate) / 2;
  return revenue - inputCost - laborCost;
}

export function checkProductionCapacityCatalog() {
  assert.equal(TEMPLATE_CATALOG_VERSION, 22);
  const expected = [
    ["cheesery", "aged-cheese", 48, 18, 30, [["milk", 2], ["group:heat.wood", 1 / 4]], 1.625],
    ["brewery", "alcohol-brewed-cheap-weak", 24, 9, 10, [["grain", 3], ["hops", 1], ["group:heat.wood", 1 / 4]], 3.625],
    ["brewery", "alcohol-brewed-fine-weak", 32, 28, 20,
      [["grain", 4], ["hops", 2], ["sugar", 1], ["spices", 1 / 2], ["group:heat.wood", 1 / 4]], 3.125],
    ["brewery", "alcohol-general-cheap-weak", 8, 8, 10, [["honey", 1], ["group:heat.wood", 1 / 4]], 4],
    ["winery", "alcohol-wine-cheap-weak", 18, 18, 30, [["grapes", 6]], 3],
    ["winery", "alcohol-wine-fine-weak", 18, 36, 90, [["grapes", 16]], 6],
    ["tannery", "leather", 36, 18, 30, [["pelt", 1]], 1.5],
    ["smokehouse", "dried-fruit", 24, 6, 1, [["fruits", 4 / 3], ["group:heat.wood", 1 / 6]], 1.75],
    ["brickworks", "bricks", 36, 18, 5, [["group:heat.wood", 1 / 2]], 1.5]
  ];
  for (const [id, resource, qty, labor, days, costs, margin] of expected) {
    const building = DEFAULT_BUILDING_TEMPLATES.find((b) => b.id === id);
    const op = (building.production?.operations ?? []).find((row) => row.kind === "craft" && row.recipe?.outputs?.[0]?.resourceId === resource);
    assert.ok(op, `${id}/${resource}: v74 craft operation must exist`);
    assert.deepEqual([op.recipe.outputs[0].qty, op.recipe.workQdTotal, op.recipe.agingQd], [qty, labor, days * 4]);
    const actualCosts = [...(op.recipe?.inputs ?? []), ...primaryFuel(op.recipe)].map((cost) => [cost.resourceId, cost.qty / qty]);
    assert.deepEqual(actualCosts, costs, `${id}/${resource}: approved bulk ingredient ratios`);
    assert.ok(Math.abs(craftMarginCopper(op, building) / qty - margin) < 1e-9, `${id}/${resource}: approved full-batch unit margin`);
  }
}
