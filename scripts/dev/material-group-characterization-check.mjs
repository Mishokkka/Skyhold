import assert from "node:assert/strict";
import { checkProductionExpenses } from "./production-expenses-check.mjs";
checkProductionExpenses();
import { FinanceDomain } from "../apps/domains/finance-domain.js";
import { HEAT_TIER_GROUP_IDS, MATERIAL_GROUPS, materialGroup, resourceMatchesMaterialGroup } from "../core/material-groups.js";
import { parseCurrencyCopper } from "../core/currency.js";
import {
  BUILTIN_RESOURCE_DEFS,
  cheapestResourceForGroup,
  normalizeResourceCatalogRow,
  parseResourceCosts,
  resourceBasePriceCopper,
  resourceCategoryTag,
  resourceLoadPoints,
  resourceUnitLoad
} from "../core/resources.js";
import { normalizeCraftOperation, previewNextCraftConsumption, reserveProductionInputs } from "../engines/production/craft.js";
import { productionDetails } from "../apps/domains/building/production-view-v74.js";
import { convertBuildingToV74 } from "../data/v74/building-catalog.js";
import { planStorageCosts } from "../engines/storage/group-payment.js";

const parsed = parseResourceCosts("Кладочные материалы 2; Белковое сырьё 1");
assert.deepEqual(parsed.map(({ resourceGroup, qty }) => ({ resourceGroup, qty })), [
  { resourceGroup: "masonry", qty: 2 },
  { resourceGroup: "ingredient.protein", qty: 1 }
]);
assert.equal(parseResourceCosts("Wood 1.2")[0]?.qty, 2, "positive recipe costs must round up to a whole unit");
assert.equal(parseResourceCosts("Wood 0.1")[0]?.qty, 1, "a positive fractional recipe cost must never become free");
assert.deepEqual(parseResourceCosts("Wood -1.8"), [], "non-positive recipe costs must be discarded");
assert.equal(materialGroup("Топливо")?.id, "fuel");
assert.equal(resourceMatchesMaterialGroup({ resourceId: "fuel-solid", name: "Твёрдое топливо" }, "fuel"), true, "legacy rows without a category tag may use the canonical resource ID fallback");
assert.equal(resourceMatchesMaterialGroup({ resourceId: "wood", name: "Wood" }, "fuel"), false, "broad market traits must not make Wood substitutable for industrial fuel");
assert.equal(resourceMatchesMaterialGroup({ resourceId: "custom", name: "Старая ткань", materialGroups: ["textile"] }, "textile"), true, "legacy rows without a category tag may use explicit materialGroups");
assert.equal(resourceMatchesMaterialGroup({ resourceId: "copper", name: "Медь" }, "ingredient.protein"), false, "resource names must not trigger keyword group matching");
assert.equal(resourceMatchesMaterialGroup({ resourceId: "custom", name: "Metal Honey" }, "nonferrous"), false, "custom resource names must not trigger keyword group matching");
assert.equal(resourceMatchesMaterialGroup({ resourceId: "stone", name: "Stone" }, "ingredient.protein"), false);
assert.equal(resourceMatchesMaterialGroup(
  { resourceId: "copper", categoryTag: " nonferrous ", materialGroups: ["ingredient.protein"] },
  "nonferrous"
), true, "a canonical category tag must match its exact normalized group ID");
assert.equal(resourceMatchesMaterialGroup(
  { resourceId: "copper", categoryTag: " nonferrous ", materialGroups: ["ingredient.protein"] },
  "ingredient.protein"
), true, "explicit materialGroups must participate alongside categoryTag for multi-functional resources");
assert.equal(resourceMatchesMaterialGroup(
  { resourceId: "honey" },
  "nonferrous",
  { id: "honey", label: "Metal Honey", categoryTag: "ingredient.sweet", materialGroups: [] }
), false, "canonical substitution tags must not fall back to misleading labels or unrelated groups");
assert.equal(resourceMatchesMaterialGroup(
  { resourceId: "wood" },
  "heat.wood",
  { id: "wood", categoryTag: "", materialGroups: ["timber"] }
), false, "explicit non-empty materialGroups removes omitted groups from a normalized definition");
assert.equal(FinanceDomain._storageResourceMatchesGroup({ resourceId: "fuel-solid", noAutoConsume: true }, "fuel"), false, "row-level noAutoConsume must exclude stock from group auto-selection");

{
  const previousGame = globalThis.game;
  globalThis.game = {
    settings: {
      get(_moduleId, key) {
        if (key === "skyholdMeta") return { revision: 1, storageCommit: { catalogHash: "protected-group-resource", writeComplete: true } };
        if (key === "skyholdCatalog") return {
          resources: [{ id: "protected-fuel", label: "Protected Fuel", categoryTag: "fuel", noAutoConsume: true }]
        };
        return {};
      }
    }
  };
  try {
    assert.equal(
      FinanceDomain._storageResourceMatchesGroup({ resourceId: "protected-fuel", name: "Protected Fuel" }, "fuel"),
      false,
      "definition-level noAutoConsume must exclude stock from group auto-selection"
    );
  } finally {
    if (previousGame === undefined) delete globalThis.game;
    else globalThis.game = previousGame;
  }
}

const tagged = normalizeResourceCatalogRow({ id: "peat", label: "Торф", materialGroups: "fuel, industrial" });
assert.deepEqual(tagged.materialGroups, ["fuel", "industrial"], "custom catalog resources must preserve legacy metadata without making it canonical taxonomy");
assert.equal(tagged.categoryTag, "fuel", "the first legacy material group must seed the single canonical category tag");

assert.equal(parseCurrencyCopper("3 C"), 3);
assert.equal(parseCurrencyCopper("2 S"), 20);
assert.equal(parseCurrencyCopper("1 G 2 S 3 C"), 123);
assert.equal(parseCurrencyCopper("1 ЗМ 2 СМ 3 ММ"), 123);
assert.equal(parseCurrencyCopper("20"), 0, "a denomination-free legacy number must not be guessed as copper");

const canonical = normalizeResourceCatalogRow({
  id: "preserved-rations",
  label: "Пайки",
  basePriceCopper: 17,
  cost: "9 G",
  loadPoints: 3,
  load: 9,
  categoryTag: "ingredient.protein",
  materialGroups: ["food.raw", "organic"],
  noAutoConsume: true,
  shelfLifeQd: 41,
  shelfLifeDays: 99,
  shelfLife: "12 months",
  foodEdible: true,
  foodType: "MEAT"
});
assert.equal(canonical.basePriceCopper, 17, "canonical price must override legacy cost text");
assert.equal(canonical.loadPoints, 3, "canonical integer load points must override legacy decimal load");
assert.equal(canonical.categoryTag, "ingredient.protein", "known canonical category tags must preserve their exact key");
assert.deepEqual(canonical.materialGroups, ["food.raw", "organic"], "legacy material groups must remain inert and lossless during safe normalization");
assert.equal(canonical.noAutoConsume, true);
assert.equal(canonical.shelfLifeQd, 41, "canonical shelf life must override legacy day and text fields");
assert.equal(canonical.foodType, "protein", "legacy meat food type must migrate to the approved protein type");
assert.equal(canonical.cost, "9 G");
assert.equal(canonical.shelfLife, "12 months");

assert.equal(normalizeResourceCatalogRow({ id: "legacy-price", cost: "4 СМ" }).basePriceCopper, 40);
assert.equal(normalizeResourceCatalogRow({ id: "legacy-load", load: 0.6 }).loadPoints, 2, "legacy decimal load must round once into quarter-load points");
assert.equal(normalizeResourceCatalogRow({ id: "default-load" }).loadPoints, 4);
assert.equal(normalizeResourceCatalogRow({ id: "money", isMoney: true }).loadPoints, 0);
assert.equal(normalizeResourceCatalogRow({ id: "days", shelfLifeDays: 2.5 }).shelfLifeQd, 10);
assert.equal(normalizeResourceCatalogRow({ id: "months", shelfLife: "2 months" }).shelfLifeQd, 240);
assert.equal(normalizeResourceCatalogRow({ id: "legacy-days", shelfLife: "10 дней" }).shelfLifeQd, 40);
assert.equal(normalizeResourceCatalogRow({ id: "legacy-tenday", shelfLife: "1 десятник" }).shelfLifeQd, 40);
assert.equal(normalizeResourceCatalogRow({ id: "legacy-year", shelfLife: "1 год" }).shelfLifeQd, 1440);
assert.equal(normalizeResourceCatalogRow({ id: "unbounded", shelfLife: "не ограничен" }).shelfLifeQd, 0, "free-form shelf-life prose must not be guessed");
assert.equal(normalizeResourceCatalogRow({ id: "raw-food", foodEdible: false, foodType: "grain" }).foodType, "", "non-edible resources must not retain a ready-food type");
assert.equal(normalizeResourceCatalogRow({ id: "invalid-food", foodEdible: true, foodType: "luxury" }).foodType, "", "unknown food types must be discarded");

assert.equal(resourceBasePriceCopper({ id: "inline", cost: "5 S" }), 50);
assert.equal(resourceLoadPoints({ id: "inline", load: 0.5 }), 2);
assert.equal(resourceUnitLoad({ id: "inline", loadPoints: 1 }), 0.25);
assert.equal(resourceCategoryTag({ id: "inline", materialGroups: ["Топливо", "organic"] }), "fuel");
assert.equal(resourceBasePriceCopper("wood"), 4, "built-in definitions must expose the labor-calibrated canonical wholesale price");
assert.equal(resourceLoadPoints("wood"), 4, "built-in definitions must expose canonical default load points");
assert.equal(resourceUnitLoad({ resourceId: "stone", weight: 99 }), 1, "a storage-row weight must not override the catalog definition");

const dependencies = {
  safeNumber: (value, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback,
  isMoneyResource: (resourceId) => resourceId === "money",
  storageResourceMatches: (row, cost) => row.resourceId === cost.resourceId && (row.resourceId !== "custom" || row.name === cost.name),
  resourceMatchesGroup: (row, groupId) => FinanceDomain._storageResourceMatchesGroup(row, groupId),
  normalizeRoomId: (value) => String(value ?? "outdoors") || "outdoors"
};

const holding = {
  storage: {
    moneyCopper: 100,
    resources: [
      { resourceId: "wood", name: "Wood", roomId: "warehouse", qty: 1 },
      { resourceId: "fuel-solid", name: "Твёрдое топливо", roomId: "warehouse", qty: 3 },
      { resourceId: "fuel-liquid", name: "Жидкое топливо", roomId: "warehouse", qty: 1 },
      { resourceId: "wood", name: "Protected Wood", roomId: "warehouse", qty: 10, noAutoConsume: true },
      { resourceId: "milk", name: "Milk", roomId: "pantry", qty: 2 }
    ]
  }
};
const fuelPlan = planStorageCosts({
  holding,
  costs: [{ resourceGroup: "fuel", resourceId: "group:fuel", name: "Промышленное топливо", qty: 4 }],
  dependencies
});
assert.equal(fuelPlan.ok, true);
assert.deepEqual(fuelPlan.costs.map(({ resourceId, qty }) => ({ resourceId, qty })), [
  { resourceId: "fuel-solid", qty: 3 },
  { resourceId: "fuel-liquid", qty: 1 }
], "a worker must preserve FIFO row order for equally aged suitable stock and may split a group cost");

const overlapPlan = planStorageCosts({
  holding,
  costs: [
    { resourceGroup: "fuel", name: "Промышленное топливо", qty: 4 },
    { resourceGroup: "fuel", name: "Ещё топливо", qty: 1 }
  ],
  dependencies
});
assert.equal(overlapPlan.ok, false, "one inventory unit must not pay two overlapping group costs");
assert.equal(overlapPlan.missing[0].have, 0);

const foodPlan = planStorageCosts({
  holding,
  costs: [{ resourceGroup: "food.prepared", name: "Готовая пища", qty: 3 }],
  dependencies
});
assert.equal(foodPlan.ok, false);
assert.equal(foodPlan.missing[0].have, 0, "raw milk must not satisfy the prepared-food substitution group");

const explicitProtectedPlan = planStorageCosts({
  holding,
  costs: [{ resourceId: "wood", name: "Wood", qty: 10 }],
  dependencies
});
assert.equal(explicitProtectedPlan.ok, true, "noAutoConsume must not block an explicit resourceId expense");
assert.equal(explicitProtectedPlan.costs.reduce((sum, row) => sum + row.qty, 0), 10);

const fractionalCostPlan = planStorageCosts({
  holding: {
    storage: {
      moneyCopper: 0,
      resources: [{ resourceId: "wood", name: "Wood", roomId: "warehouse", qty: 2 }]
    }
  },
  costs: [{ resourceId: "wood", name: "Wood", qty: 1.2 }],
  dependencies
});
assert.equal(fractionalCostPlan.ok, true);
assert.equal(fractionalCostPlan.costs[0]?.qty, 2, "a positive fractional runtime cost must round up");

// PR #68 + 3-tier heat architecture: multi-group membership, mutual heat-tier exclusion, collision safety, cheapest-first, visibility-safe preview.
assert.equal(materialGroup("Печное топливо")?.id, "fuel.hearth");
assert.equal(resourceMatchesMaterialGroup({ resourceId: "wood", name: "Древесина" }, "timber"), true);
assert.equal(resourceMatchesMaterialGroup({ resourceId: "wood", name: "Древесина" }, "heat.wood"), true);
assert.equal(resourceMatchesMaterialGroup({ resourceId: "wood", name: "Древесина" }, "fuel.hearth"), true);
assert.equal(resourceMatchesMaterialGroup({ resourceId: "wood", name: "Древесина" }, "fuel"), false);
assert.equal(resourceMatchesMaterialGroup({ resourceId: "wood", name: "Древесина" }, "heat.coal"), false);
assert.equal(resourceMatchesMaterialGroup({ resourceId: "fuel-solid", name: "Твёрдое топливо" }, "fuel.hearth", { id: "fuel-solid", categoryTag: "fuel", materialGroups: ["fuel", "heat.coal", "fuel.hearth"] }), true);
assert.equal(resourceMatchesMaterialGroup({ resourceId: "fuel-solid", name: "Твёрдое топливо" }, "heat.coal", { id: "fuel-solid", categoryTag: "fuel", materialGroups: ["fuel", "heat.coal", "fuel.hearth"] }), true);
assert.equal(resourceMatchesMaterialGroup({ resourceId: "fuel-solid", name: "Твёрдое топливо" }, "heat.wood", { id: "fuel-solid", categoryTag: "fuel", materialGroups: ["fuel", "heat.coal", "fuel.hearth"] }), false);
assert.equal(resourceMatchesMaterialGroup({ resourceId: "fuel-liquid", name: "Жидкое топливо" }, "heat.liquid", { id: "fuel-liquid", categoryTag: "fuel", materialGroups: ["fuel", "heat.liquid"] }), true);
assert.equal(resourceMatchesMaterialGroup({ resourceId: "fuel-liquid", name: "Жидкое топливо" }, "fuel.hearth", { id: "fuel-liquid", categoryTag: "fuel", materialGroups: ["fuel", "heat.liquid"] }), false);
for (const foodId of ["food-vegetables", "canned-protein", "canned-fruit", "canned-vegetables"]) {
  assert.equal(resourceMatchesMaterialGroup({ resourceId: foodId }, "food.prepared"), true, `${foodId} must match food.prepared`);
}

// Heat-tier mutual exclusion in normalization: at most one of heat.wood / heat.coal / heat.liquid.
assert.deepEqual(
  normalizeResourceCatalogRow({ id: "dual-fuel", label: "Смесь", materialGroups: ["fuel", "heat.wood", "heat.coal", "heat.liquid"] }).materialGroups,
  ["fuel", "heat.wood"],
  "normalizeResourceCatalogRow must retain at most one heat-tier group"
);
assert.deepEqual(
  normalizeResourceCatalogRow({ id: "coal-tag", label: "Уголь+", categoryTag: "heat.coal", materialGroups: ["fuel", "heat.wood", "heat.coal"] }).materialGroups,
  ["fuel", "heat.coal"],
  "categoryTag heat tier must exclude conflicting heat tiers in materialGroups"
);

// C1 contract: no heat-tier group id/label/alias may collide after normalization with any built-in resource id/label/alias,
// and exact canonical resource IDs in parseResourceCosts always resolve to the resource itself.
{
  const norm = (value = "") => String(value ?? "").trim().toLocaleLowerCase("ru").replace(/ё/g, "е").replace(/[._-]+/g, " ").replace(/\s+/g, " ");
  const resourceKeys = new Set();
  for (const res of BUILTIN_RESOURCE_DEFS) {
    for (const alias of [res.id, res.label, ...(res.aliases ?? [])]) resourceKeys.add(norm(alias));
  }
  for (const group of MATERIAL_GROUPS.filter((g) => HEAT_TIER_GROUP_IDS.includes(g.id))) {
    for (const alias of [group.id, group.label, ...(group.aliases ?? [])]) {
      assert.equal(resourceKeys.has(norm(alias)), false, `heat-tier group ${group.id} alias "${alias}" must not collide with any built-in resource`);
    }
  }
  assert.deepEqual(parseResourceCosts("group:heat.wood 2")[0], { resourceGroup: "heat.wood", resourceId: "group:heat.wood", name: "Печное древесное топливо", qty: 2 });
  assert.equal(parseResourceCosts("fuel-solid 1")[0]?.resourceId, "fuel-solid", "exact resource ID fuel-solid must never be hijacked by a group");
  assert.equal(parseResourceCosts("fuel-liquid 1")[0]?.resourceId, "fuel-liquid", "exact resource ID fuel-liquid must never be hijacked by a group");
  assert.equal(parseResourceCosts("animal-feed 1")[0]?.resourceId, "animal-feed", "exact resource ID animal-feed must resolve to animal-feed");
  assert.equal(parseResourceCosts("wood 2 | stone 1")[0]?.alternatives?.length, 2, "pipe | must split OR alternatives");
  assert.equal(cheapestResourceForGroup("group:heat.wood")?.id, "wood");
  assert.equal(cheapestResourceForGroup("group:heat.coal")?.id, "fuel-solid");
  assert.equal(cheapestResourceForGroup("group:heat.liquid")?.id, "fuel-liquid");
  assert.equal(cheapestResourceForGroup("group:masonry")?.id, "stone");
}

// Craft normalizer rejects unknown group:* and unresolved alternatives instead of silently making dead custom costs.
assert.throws(() => normalizeCraftOperation({
  id: "bad-group", kind: "craft",
  recipe: { inputs: [{ resourceId: "group:nonexistent", qty: 1 }], fuel: [], outputs: [{ resourceId: "wood", qty: 1 }], workQdTotal: 1 }
}), TypeError);
assert.throws(() => normalizeCraftOperation({
  id: "bad-alt", kind: "craft",
  recipe: { inputs: [{ resourceId: "custom", name: "wood 1 ИЛИ stone 1", qty: 1, alternatives: [{ resourceId: "wood", qty: 1 }] }], fuel: [], outputs: [{ resourceId: "bricks", qty: 1 }], workQdTotal: 1 }
}), TypeError);

// Cheapest-first inside craft groups + noAutoConsume protection + player-safe visibility filtering in fuel preview.
{
  const masonryHolding = {
    storage: {
      resources: [
        { id: "r-bricks", resourceId: "bricks", name: "Кирпич", roomId: "outdoors", qty: 5, batches: [{ id: "b1", qty: 5, ageQd: 20 }] },
        { id: "r-stone", resourceId: "stone", name: "Камень", roomId: "outdoors", qty: 5, batches: [{ id: "s1", qty: 5, ageQd: 0 }] }
      ]
    }
  };
  const cheapPick = reserveProductionInputs(masonryHolding, { inputs: [{ resourceId: "group:masonry", qty: 2 }], fuel: [] });
  assert.equal(cheapPick?.receipt?.refundableInputs?.[0]?.resourceId, "stone", "craft group reservation prefers cheaper stone (4 MM) over bricks (8 MM)");

  const protectedWoodHolding = {
    storage: {
      resources: [
        { id: "r-wood", resourceId: "wood", name: "Древесина", roomId: "outdoors", qty: 10, noAutoConsume: true, batches: [{ id: "w1", qty: 10, ageQd: 0 }] },
        { id: "r-coal", resourceId: "fuel-solid", name: "Твёрдое топливо", roomId: "outdoors", qty: 2, batches: [{ id: "c1", qty: 2, ageQd: 0 }] }
      ]
    }
  };
  const hearthRecipe = {
    inputs: [],
    fuel: [{ resourceId: "group:heat.wood", qty: 2 }, { resourceId: "group:heat.coal", qty: 1 }],
    fuelMode: "or"
  };
  const protectedHearth = reserveProductionInputs(protectedWoodHolding, hearthRecipe);
  assert.equal(protectedHearth?.receipt?.fuelConsumedOnStart?.[0]?.resourceId, "fuel-solid",
    "noAutoConsume wood must not be burned by group:heat.wood, falling back to coal");
  const exactWoodUse = reserveProductionInputs(protectedWoodHolding, { inputs: [{ resourceId: "wood", qty: 4 }], fuel: [] });
  assert.equal(exactWoodUse?.receipt?.refundableInputs?.[0]?.resourceId, "wood",
    "noAutoConsume must still allow explicit exact-resource wood carpentry/construction");

  const secretRoomHolding = {
    buildings: { list: [{ id: "gm-vault", name: "Тайник ГМа", visibility: "gm", functions: { storage: true } }] },
    storage: {
      resources: [
        { id: "r-secret-wood", resourceId: "wood", name: "Древесина", roomId: "gm-vault", qty: 10, batches: [{ id: "sw1", qty: 10, ageQd: 0 }] }
      ]
    }
  };
  const op = { recipe: hearthRecipe };
  assert.equal(previewNextCraftConsumption(secretRoomHolding, op, { user: { isGM: true } }).ok, true, "GM preview sees GM-only room stock");
  assert.equal(previewNextCraftConsumption(secretRoomHolding, op, { user: { isGM: false } }).ok, false, "player preview must never leak GM-only room stock");

  // Astra review regressions:
  // 1. Conflicting storage row categoryTag vs catalog materialGroups must resolve to at most one effective heat tier.
  const woodDef = BUILTIN_RESOURCE_DEFS.find((row) => row.id === "wood");
  assert.equal(resourceMatchesMaterialGroup({ resourceId: "wood", categoryTag: "heat.coal" }, "heat.coal", woodDef), true);
  assert.equal(resourceMatchesMaterialGroup({ resourceId: "wood", categoryTag: "heat.coal" }, "heat.wood", woodDef), false,
    "row-level heat.coal override must suppress catalog heat.wood so a row never matches two heat tiers");
  assert.equal(resourceMatchesMaterialGroup({ resourceId: "wood", categoryTag: "heat.coal" }, "timber", woodDef), true,
    "non-heat functional groups remain intact when row overrides heat tier");

  // 2. Overlapping grouped input + grouped fuel must find a feasible assignment instead of greedily starving the narrower group.
  const overlapGroupedHolding = {
    storage: {
      resources: [
        { id: "r-wood", resourceId: "wood", name: "Древесина", roomId: "outdoors", qty: 1, batches: [{ id: "w1", qty: 1, ageQd: 0 }] },
        { id: "r-coal", resourceId: "fuel-solid", name: "Твёрдое топливо", roomId: "outdoors", qty: 1, batches: [{ id: "c1", qty: 1, ageQd: 0 }] }
      ]
    }
  };
  const overlapGroupedRes = reserveProductionInputs(overlapGroupedHolding, {
    inputs: [{ resourceId: "group:fuel.hearth", qty: 1 }],
    fuel: [{ resourceId: "group:heat.wood", qty: 1 }]
  });
  assert.ok(overlapGroupedRes, "feasible overlapping grouped input (fuel.hearth) + grouped fuel (heat.wood) must succeed");
  assert.equal(overlapGroupedRes.receipt.refundableInputs[0].resourceId, "fuel-solid");
  assert.equal(overlapGroupedRes.receipt.fuelConsumedOnStart[0].resourceId, "wood");

  // 3. Same resourceId with different row-level heat tags must allocate feasible group:timber + group:heat.wood regardless of lot ages.
  for (const [woodAge, coalAge] of [[20, 0], [0, 20]]) {
    const sameIdDiffTags = {
      storage: {
        resources: [
          { id: "wood-hearth", resourceId: "wood", name: "Древесина", categoryTag: "heat.wood", roomId: "outdoors", qty: 1, batches: [{ id: "lot-hw", qty: 1, ageQd: woodAge }] },
          { id: "wood-coal", resourceId: "wood", name: "Древесина", categoryTag: "heat.coal", roomId: "outdoors", qty: 1, batches: [{ id: "lot-hc", qty: 1, ageQd: coalAge }] }
        ]
      }
    };
    const sameIdRes = reserveProductionInputs(sameIdDiffTags, {
      inputs: [{ resourceId: "group:timber", qty: 1 }],
      fuel: [{ resourceId: "group:heat.wood", qty: 1 }]
    });
    assert.ok(sameIdRes, `same-ID different-tier lots (ages ${woodAge}/${coalAge}) must satisfy group:timber + group:heat.wood`);
    assert.equal(sameIdRes.receipt.refundableInputs[0].lotId, "lot-hc", "timber takes the heat.coal-tagged wood lot");
    assert.equal(sameIdRes.receipt.fuelConsumedOnStart[0].lotId, "lot-hw", "heat.wood takes the heat.wood-tagged wood lot");
  }

  // PR #84 deep audit regressions:
  // 4. Pre-PR saved resource overrides with empty categoryTag & materialGroups must keep canonical group fallback.
  const legacyWoodOverride = normalizeResourceCatalogRow({ id: "wood", label: "Древесина", categoryTag: "", materialGroups: [] });
  assert.equal(resourceMatchesMaterialGroup({ resourceId: "wood" }, "timber", legacyWoodOverride), true);
  assert.equal(resourceMatchesMaterialGroup({ resourceId: "wood" }, "heat.wood", legacyWoodOverride), true);
  assert.equal(resourceMatchesMaterialGroup({ resourceId: "wood" }, "fuel.hearth", legacyWoodOverride), true);
  const explicitTimberOnly = normalizeResourceCatalogRow({ id: "wood", label: "Древесина", categoryTag: "", materialGroups: ["timber"] });
  assert.equal(resourceMatchesMaterialGroup({ resourceId: "wood" }, "timber", explicitTimberOnly), true);
  assert.equal(resourceMatchesMaterialGroup({ resourceId: "wood" }, "heat.wood", explicitTimberOnly), false,
    "non-empty explicit materialGroups still overrides default group membership");

  // 5. String fuel specifications with | / ИЛИ alternatives flatten cleanly and enable fuelMode: "or".
  const convertedStringFuel = convertBuildingToV74({
    id: "custom-string-fuel", name: "Печь",
    productionLines: [{ id: "bake", resourceId: "bread", outputQty: 2, workQd: 1, fuel: "group:heat.wood 2 | group:heat.coal 1", fuelMode: "or" }]
  });
  const stringFuelRecipe = convertedStringFuel.production.operations[0].recipe;
  assert.equal(stringFuelRecipe.fuelMode, "or");
  assert.deepEqual(stringFuelRecipe.fuel.map(({ resourceId, qty }) => [resourceId, qty]), [["group:heat.wood", 2], ["group:heat.coal", 1]]);

  // 6. Multi-unit overlapping grouped demands (qty >= 2) must backtrack across bucket combinations when skipping the cheapest bucket is required.
  const multiUnitHolding = {
    storage: {
      resources: [
        { id: "r1", resourceId: "wood", name: "Древесина", roomId: "outdoors", qty: 1, batches: [{ id: "b1", qty: 1, ageQd: 100 }] },
        { id: "r2", resourceId: "stone", name: "Камень", categoryTag: "timber", roomId: "outdoors", qty: 1, batches: [{ id: "b2", qty: 1, ageQd: 0 }] },
        { id: "r3", resourceId: "bricks", name: "Кирпич", categoryTag: "timber", roomId: "outdoors", qty: 1, batches: [{ id: "b3", qty: 1, ageQd: 0 }] },
        { id: "r4", resourceId: "fuel-solid", name: "Уголь", roomId: "outdoors", qty: 1, batches: [{ id: "b4", qty: 1, ageQd: 0 }] },
        { id: "r5", resourceId: "iron", name: "Железо", categoryTag: "fuel.hearth", roomId: "outdoors", qty: 1, batches: [{ id: "b5", qty: 1, ageQd: 0 }] }
      ]
    }
  };
  const multiUnitRes = reserveProductionInputs(multiUnitHolding, {
    inputs: [{ resourceId: "group:timber", qty: 2 }],
    fuel: [{ resourceId: "group:fuel.hearth", qty: 3 }]
  });
  assert.ok(multiUnitRes, "multi-unit overlapping grouped demands must find the unique feasible bucket combination");
  assert.deepEqual(multiUnitRes.receipt.refundableInputs.map((r) => r.resourceId).sort(), ["bricks", "stone"]);
  assert.deepEqual(multiUnitRes.receipt.fuelConsumedOnStart.map((r) => r.resourceId).sort(), ["fuel-solid", "iron", "wood"]);

  // 7. Astra scaled regression: min-cost max-flow solves larger multi-unit overlapping groups (12 timber + 18 hearth fuel)
  // without state-cap exhaustion, and keeps primary OR fuel option instead of falsely falling back.
  const scaledHolding = {
    storage: {
      resources: [
        { id: "s1", resourceId: "wood", name: "Древесина", roomId: "outdoors", qty: 6, batches: [{ id: "sb1", qty: 6, ageQd: 100 }] },
        { id: "s2", resourceId: "stone", name: "Камень", categoryTag: "timber", roomId: "outdoors", qty: 6, batches: [{ id: "sb2", qty: 6, ageQd: 0 }] },
        { id: "s3", resourceId: "bricks", name: "Кирпич", categoryTag: "timber", roomId: "outdoors", qty: 6, batches: [{ id: "sb3", qty: 6, ageQd: 0 }] },
        { id: "s4", resourceId: "fuel-solid", name: "Уголь", roomId: "outdoors", qty: 6, batches: [{ id: "sb4", qty: 6, ageQd: 0 }] },
        { id: "s5", resourceId: "iron", name: "Железо", categoryTag: "fuel.hearth", roomId: "outdoors", qty: 6, batches: [{ id: "sb5", qty: 6, ageQd: 0 }] }
      ]
    }
  };
  const scaledAnd = previewNextCraftConsumption(scaledHolding, {
    recipe: { inputs: [{ resourceId: "group:timber", qty: 12 }], fuel: [{ resourceId: "group:fuel.hearth", qty: 18 }] }
  }, { user: { isGM: true } });
  assert.equal(scaledAnd.ok, true, "scaled 12-timber + 18-hearth-fuel overlap must succeed via min-cost max-flow");
  assert.deepEqual(scaledAnd.inputs.map((r) => [r.resourceId, r.qty]).sort(), [["bricks", 6], ["stone", 6]]);
  assert.deepEqual(scaledAnd.fuel.map((r) => [r.resourceId, r.qty]).sort(), [["fuel-solid", 6], ["iron", 6], ["wood", 6]]);
  const scaledOr = previewNextCraftConsumption(scaledHolding, {
    recipe: {
      inputs: [{ resourceId: "group:timber", qty: 12 }],
      fuel: [{ resourceId: "group:fuel.hearth", qty: 18 }, { resourceId: "iron", qty: 1 }],
      fuelMode: "or"
    }
  }, { user: { isGM: true } });
  assert.equal(scaledOr.ok, true);
  assert.equal(scaledOr.fuel.reduce((sum, r) => sum + r.qty, 0), 18, "OR mode must use primary feasible fuel option instead of falsely falling back");

  // 8. CodeRabbit Minor regressions:
  // 8a. Equal-price resources preserve per-lot FIFO across resources (meat 5 QD + fish 3 QD, not meat 5 QD + meat 0 QD).
  const equalPriceFifo = {
    storage: {
      resources: [
        { id: "p-meat", resourceId: "meat", name: "Мясо", roomId: "outdoors", qty: 2, batches: [{ id: "meat-old", qty: 1, ageQd: 5 }, { id: "meat-new", qty: 1, ageQd: 0 }] },
        { id: "p-fish", resourceId: "fish", name: "Рыба", roomId: "outdoors", qty: 1, batches: [{ id: "fish-mid", qty: 1, ageQd: 3 }] }
      ]
    }
  };
  const fifoPick = reserveProductionInputs(equalPriceFifo, { inputs: [{ resourceId: "group:ingredient.protein", qty: 2 }], fuel: [] });
  assert.ok(fifoPick);
  assert.deepEqual(fifoPick.receipt.refundableInputs.map((r) => r.lotId).sort(), ["fish-mid", "meat-old"],
    "per-lot FIFO across equal-price meat/fish must pick meat(5 QD) + fish(3 QD) ahead of meat(0 QD)");

  // 8b. Exact + grouped demands jointly respect noAutoConsume rows so an exact demand uses the protected row and leaves the normal row for the group.
  const exactVsGroupNoAuto = {
    storage: {
      resources: [
        { id: "w-normal", resourceId: "wood", name: "Древесина", roomId: "outdoors", qty: 1, batches: [{ id: "wood-old-normal", qty: 1, ageQd: 20 }] },
        { id: "w-protected", resourceId: "wood", name: "Древесина", roomId: "outdoors", qty: 1, noAutoConsume: true, batches: [{ id: "wood-new-prot", qty: 1, ageQd: 0 }] }
      ]
    }
  };
  const jointRes = reserveProductionInputs(exactVsGroupNoAuto, {
    inputs: [{ resourceId: "wood", qty: 1 }],
    fuel: [{ resourceId: "group:heat.wood", qty: 1 }]
  });
  assert.ok(jointRes, "exact wood + grouped heat.wood must assign noAutoConsume lot to exact input and normal lot to grouped fuel");
  assert.equal(jointRes.receipt.refundableInputs[0].lotId, "wood-new-prot");
  assert.equal(jointRes.receipt.fuelConsumedOnStart[0].lotId, "wood-old-normal");

  // 9. Dot smoke T3 regression: wood-protection hint points to the Resource Catalog (not non-existent storage-row toggle) for both GM and player.
  const woodHintHolding = {
    buildings: { list: [] },
    storage: { resources: [{ id: "w1", resourceId: "wood", name: "Древесина", roomId: "outdoors", qty: 6, batches: [{ id: "wb1", qty: 6, ageQd: 0 }] }] }
  };
  const hearthOp = {
    id: "bake", kind: "craft", enabled: true, drainOnly: false, runLimit: null,
    recipe: { inputs: [], fuel: [{ resourceId: "group:heat.wood", qty: 2 }, { resourceId: "group:heat.coal", qty: 1 }], fuelMode: "or", outputs: [{ resourceId: "bread", qty: 4 }], workQdTotal: 1 }
  };
  const gmDetails = productionDetails({ holding: woodHintHolding, user: { isGM: true } }, {}, hearthOp, null);
  const playerDetails = productionDetails({ holding: woodHintHolding, user: { isGM: false } }, {}, hearthOp, null);
  assert.match(gmDetails.consumptionHint, /в каталоге ресурсов/);
  assert.doesNotMatch(gmDetails.consumptionHint, /на строке склада/);
  assert.match(playerDetails.consumptionHint, /попросите ГМа.*в каталоге ресурсов/);
}

console.log("FBL Skyhold material groups: parsing, multi-group catalog tags, 3-tier fuel, collision safety, cheapest-first and visibility preview passed.");
