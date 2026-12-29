import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DEFAULT_BUILDING_TEMPLATES } from "../data/building-templates.js";
import {
  ECONOMY_RESOURCE_CATALOG_SIZE,
  ECONOMY_RESOURCE_CATALOG_VERSION,
  ECONOMY_RESOURCE_PRICE_COPPER,
  RESOURCE_BASE_DEFINITIONS
} from "../data/resources/resource-base-definitions.js";
import {
  LEGACY_LIVESTOCK_RESOURCE_IDS,
  LEGACY_RESOURCE_ID_MAP,
  isCanonicalResourceId,
  resourceMigrationTarget
} from "./market-pack-resource-ids.mjs";
import { HEAT_TIER_GROUP_IDS, materialGroup } from "../core/material-groups.js";
import { allResourceDefs, normalizeResourceCatalogRow, normalizeResourceRow } from "../core/resources.js";
import { normalizeStorageItemRow } from "../data/normalizers/storage.js";
import { normalizeMarketOffer } from "../data/market/market-catalog.js";
import { STANDARD_ITEM_ICON, STANDARD_RESOURCE_IMAGES } from "../data/resources/standard-resource-images.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PACK_PATHS = [
  "examples/content-packs/air-islands-materials-and-country-markets.json",
  "examples/content-packs/air-islands-trade-network-template.json"
];

function collectResourceIds(value, result = new Set()) {
  if (Array.isArray(value)) {
    for (const entry of value) collectResourceIds(entry, result);
    return result;
  }
  if (!value || typeof value !== "object") return result;
  for (const [key, entry] of Object.entries(value)) {
    if ((key === "resourceId" || key.endsWith("ResourceId")) && typeof entry === "string" && entry.trim()) {
      result.add(entry.trim());
    }
    collectResourceIds(entry, result);
  }
  return result;
}

export function checkEconomyResourceCatalogCharacterization() {
  assert.equal(ECONOMY_RESOURCE_CATALOG_VERSION, 5, "the approved labor-calibrated economy catalog must own an explicit version");
  assert.equal(RESOURCE_BASE_DEFINITIONS.length, ECONOMY_RESOURCE_CATALOG_SIZE);
  assert.equal(ECONOMY_RESOURCE_CATALOG_SIZE, 107);
  assert.equal(Object.keys(ECONOMY_RESOURCE_PRICE_COPPER).length, ECONOMY_RESOURCE_CATALOG_SIZE);

  const ids = RESOURCE_BASE_DEFINITIONS.map((row) => row.id);
  assert.equal(new Set(ids).size, ids.length, "canonical resource ids must be unique");
  const rows = RESOURCE_BASE_DEFINITIONS.map((row) => normalizeResourceCatalogRow(row));
  const byId = new Map(rows.map((row) => [row.id, row]));
  assert.equal(LEGACY_LIVESTOCK_RESOURCE_IDS.pigeons, "pigeons");
  for (const [species, price, load, tags] of [
    ["cattle", 1200, 40, "cattle dairy pasture"],
    ["horses", 3600, 40, "horse transport pasture"],
    ["pigs", 360, 16, "pig meat"],
    ["sheep", 240, 12, "sheep wool pasture"],
    ["goats", 180, 12, "goat dairy pasture"],
    ["poultry", 24, 1, "poultry eggs"],
    ["rabbits", 12, 1, "rabbit small-livestock"]
  ]) {
    const row = byId.get(`live-${species}`);
    assert.doesNotMatch(row.label, /[a-z]/i);
    assert.deepEqual([row.livestockSpeciesId, row.category, row.categoryTag, row.noAutoConsume, row.foodEdible,
      row.shelfLifeQd, row.basePriceCopper, row.loadPoints, row.marketAccessDifficulty],
    [species, "Живой скот", "", true, false, 0, price, load, Number(["cattle", "horses"].includes(species))]);
    assert.deepEqual(row.marketTags, ["livestock", ...tags.split(" ")]);
  }
  assert.ok(rows.every((row) => row.basePriceCopper === ECONOMY_RESOURCE_PRICE_COPPER[row.id]), "built-in rows must use the single approved wholesale price list");
  assert.equal(byId.get("wood").basePriceCopper, 4);
  assert.equal(byId.get("stone").basePriceCopper, 4);
  assert.equal(byId.get("food-grain").basePriceCopper, 7);
  assert.equal(byId.get("copper").basePriceCopper, 60);
  assert.equal(byId.get("armament-simple").basePriceCopper, 1200);
  assert.equal(byId.get("crystal-core").basePriceCopper, 100000);
  for (const row of rows) {
    const heatTiers = (row.materialGroups ?? []).filter((id) => HEAT_TIER_GROUP_IDS.includes(id));
    assert.ok(heatTiers.length <= 1, `${row.id} must carry at most one heat-tier group`);
  }
  assert.deepEqual(byId.get("wood").materialGroups, ["timber", "heat.wood", "fuel.hearth"]);
  assert.deepEqual(byId.get("fuel-solid").materialGroups, ["fuel", "heat.coal", "fuel.hearth"]);
  assert.deepEqual(byId.get("fuel-liquid").materialGroups, ["fuel", "heat.liquid"]);
  assert.ok(rows.every((row) => Number.isInteger(row.basePriceCopper) && row.basePriceCopper >= 0));
  assert.ok(rows.every((row) => Number.isInteger(row.loadPoints) && row.loadPoints >= 0));
  assert.ok(rows.every((row) => Number.isInteger(row.shelfLifeQd) && row.shelfLifeQd >= 0));
  assert.ok(rows.every((row) => Array.isArray(row.marketTags)), "broad market taxonomy must use marketTags");
  assert.ok(rows.every((row) => typeof row.categoryTag === "string"), "each resource owns at most one substitution tag");
  assert.deepEqual(rows.filter((row) => /[A-Za-z]/.test(row.label)).map((row) => row.id), [],
    "all built-in resource labels must be localized in Russian");

  assert.equal(byId.get("stone").categoryTag, "masonry");
  assert.equal(byId.get("bricks").categoryTag, "masonry");
  for (const id of ["wood", "glass", "straw", "rope", "marble", "rare-wood"]) {
    assert.equal(byId.get(id).categoryTag, "", `${id} must not substitute for masonry or another construction stock`);
  }

  for (const id of ["wood", "stone", "bricks", "glass", "straw", "rope", "marble", "rare-wood"]) {
    assert.ok(byId.get(id).marketTags.includes("construction"), `${id} must retain the construction marketTag`);
  }
  for (const id of ["iron-ore", "iron", "steel", "copper", "nonferrous-metals", "rare-earth-metals", "light-alloys", "complex-alloys", "silver", "gold"]) {
    assert.ok(byId.get(id).marketTags.includes("metal"), `${id} must retain the metal marketTag`);
  }

  const prepared = rows.filter((row) => row.foodEdible);
  assert.equal(prepared.length, 12, "the catalog includes cooked vegetables and three distinct canned foods");
  assert.deepEqual(new Set(prepared.map((row) => row.foodType)), new Set(["grain", "protein", "dairy", "fruit", "vegetable"]));
  for (const row of prepared) {
    assert.ok(row.marketTags.includes("food") && row.marketTags.includes("food.prepared") && row.marketTags.includes(row.foodType),
      `${row.id} must retain food, food.prepared and foodType (${row.foodType}) in marketTags`);
  }
  assert.equal(byId.get("eggs").foodEdible, false, "raw eggs cannot feed residents directly");
  assert.equal(byId.get("eggs").categoryTag, "ingredient.protein", "eggs share the protein input contract with meat and fish");
  assert.equal(byId.get("food-protein").foodType, "protein");

  const alcohol = rows.filter((row) => row.categoryTag === "alcohol");
  assert.equal(alcohol.length, 12, "brewed, wine and general alcohol require four quality/strength combinations each");
  for (const family of ["brewed", "wine", "general"]) {
    assert.equal(alcohol.filter((row) => row.marketTags.includes(family)).length, 4, `${family} must have four alcohol variants`);
  }

  const crystals = ["crystal-dust", "crystal-inert", "crystal-active", "crystal-core"].map((id) => byId.get(id));
  assert.ok(crystals.every((row) => row && row.categoryTag === ""), "crystal grades are not mutually substitutable");
  assert.ok(crystals.every((row) => row.noAutoConsume), "strategic crystals require an explicit action");

  for (const [tag, expected] of [["component", 3], ["tool", 2], ["chemical", 2]]) {
    assert.equal(rows.filter((row) => row.categoryTag === tag).length, expected, `${tag} tier count must remain intentional`);
  }
  assert.equal(rows.filter((row) => row.categoryTag === "armament").length, 3);
  assert.ok(rows.filter((row) => row.categoryTag === "armament").every((row) => /пяти человек/u.test(row.notes)), "one armament unit equips five people");

  for (const [sourceId, targetId] of Object.entries(LEGACY_RESOURCE_ID_MAP)) {
    assert.ok(sourceId && targetId, "legacy resource mappings must be explicit non-empty ids");
    assert.ok(byId.has(targetId), `legacy resource ${sourceId} must map to a canonical target`);
    assert.equal(resourceMigrationTarget(sourceId).kind, "resource");
  }
  assert.deepEqual(new Set(Object.values(LEGACY_LIVESTOCK_RESOURCE_IDS)), new Set(["cattle", "pigs", "sheep", "goats", "horses", "poultry", "rabbits", "pigeons"]));

  const buildingIds = collectResourceIds(DEFAULT_BUILDING_TEMPLATES);
  for (const resourceId of buildingIds) {
    const validGroup = resourceId.startsWith("group:") && Boolean(materialGroup(resourceId.slice(6)));
    assert.ok(isCanonicalResourceId(resourceId) || validGroup, `building templates must use canonical resource or material group ${resourceId} directly`);
  }
  const inn = DEFAULT_BUILDING_TEMPLATES.find((row) => row.id === "inn");
  const recipes = inn.production.operations.filter((row) => row.kind === "craft");
  const proteinLines = recipes.filter((row) => row.recipe.outputs.some(({ resourceId }) => resourceId === "food-protein"));
  const costs = ({ recipe }) => [...recipe.inputs, ...recipe.fuel].map(({ resourceId, qty }) => ({ resourceId, qty }));
  const flourGrainLine = recipes.find((row) => row.id === "line-4");
  const grainLine = recipes.find((row) => row.id === "line-grain-porridge");
  assert.deepEqual(
    proteinLines.map(costs),
    [
      [{ resourceId: "meat", qty: 12 }, { resourceId: "group:heat.wood", qty: 2 }, { resourceId: "group:heat.coal", qty: 1 }],
      [{ resourceId: "fish", qty: 12 }, { resourceId: "group:heat.wood", qty: 2 }, { resourceId: "group:heat.coal", qty: 1 }],
      [{ resourceId: "eggs", qty: 12 }, { resourceId: "group:heat.wood", qty: 2 }, { resourceId: "group:heat.coal", qty: 1 }]
    ],
    "the Inn must expose three explicit and mutually exclusive protein recipes with wood-first heat.wood OR heat.coal fuel"
  );
  for (const line of [...proteinLines, flourGrainLine, grainLine]) assert.equal(line.recipe.fuelMode, "or");
  // P08 explicitly replaces egg-and-flour meals with two simpler alternatives.
  assert.deepEqual(costs(flourGrainLine), [{ resourceId: "flour", qty: 8 }, { resourceId: "group:heat.wood", qty: 2 }, { resourceId: "group:heat.coal", qty: 1 }]);
  assert.deepEqual(costs(grainLine), [{ resourceId: "grain", qty: 12 }, { resourceId: "group:heat.wood", qty: 2 }, { resourceId: "group:heat.coal", qty: 1 }]);
  for (const line of [flourGrainLine, grainLine]) assert.deepEqual([line.recipe.outputs[0].resourceId, line.recipe.outputs[0].qty, line.recipe.workQdTotal], ["food-grain", 10, 2]);

  for (const relativePath of PACK_PATHS) {
    const raw = JSON.parse(readFileSync(path.join(root, relativePath), "utf8"));
    const packResourceIds = new Set((raw.content?.resources ?? []).map((row) => String(row.id ?? "").trim()).filter(Boolean));
    const referencedIds = collectResourceIds(raw);
    for (const resourceId of new Set([...packResourceIds, ...referencedIds])) {
      assert.ok(isCanonicalResourceId(resourceId), `${relativePath} must use canonical resource ${resourceId} directly`);
    }
  }

  assert.ok(ids.every((id) => isCanonicalResourceId(id)));
  const allDefs = allResourceDefs();
  assert.equal(allDefs.filter((row) => String(row.img ?? "").startsWith("3_F00L/")).length, 0,
    "built-in resources must not reference world-specific 3_F00L icon paths");
  const rasterImages = allDefs.map((row) => String(row.img ?? "")).filter(Boolean);
  assert.equal(rasterImages.length, Object.keys(STANDARD_RESOURCE_IMAGES).length,
    "every standard Foundry resource image must be assigned to a built-in resource");
  assert.ok(rasterImages.every((img) => img.startsWith("icons/") && /\.(?:webp|svg)$/i.test(img)),
    "every built-in resource raster image must use a standard Foundry icon");
  assert.equal(new Set(rasterImages).size, rasterImages.length,
    "built-in resource raster images must not contain duplicates");
  const resourceFaIcons = allDefs.map((row) => String(row.icon ?? "").trim());
  assert.ok(resourceFaIcons.every((icon) => /^fa-solid fa-[a-z0-9-]+$/.test(icon)),
    "every built-in resource must own a valid Font Awesome solid icon");
  assert.equal(new Set(resourceFaIcons).size, resourceFaIcons.length,
    "built-in resources must not share duplicate Font Awesome icons");
  const buildingFaIcons = DEFAULT_BUILDING_TEMPLATES.map((template) => String(template.icon ?? "").trim());
  assert.ok(buildingFaIcons.every((icon) => /^fa-solid fa-[a-z0-9-]+$/.test(icon)),
    "every built-in building template must own a valid Font Awesome solid icon");
  assert.equal(new Set(buildingFaIcons).size, buildingFaIcons.length,
    "built-in building templates must not share duplicate Font Awesome icons");
  const resourceFaSet = new Set(resourceFaIcons);
  const crossIconOverlap = DEFAULT_BUILDING_TEMPLATES.filter((template) => resourceFaSet.has(String(template.icon ?? "").trim())).map((t) => `${t.id}:${t.icon}`);
  assert.deepEqual(crossIconOverlap, [], "built-in building icons must not collide with built-in resource icons");
  assert.equal(normalizeResourceRow({ resourceId: "wood", name: "Wood", img: "3_F00L/Icons/Items/Regular/Wood.png", qty: 1 }).img,
    STANDARD_RESOURCE_IMAGES.wood, "legacy saved .png world resource icon paths must normalize to standard Foundry icons");
  assert.equal(normalizeResourceRow({ resourceId: "tallow", name: "Tallow", img: "3_F00L/Icons/Items/TradeGoods/Tallow.webp", qty: 1 }).img,
    "", "legacy 3_F00L icon paths for FA-primary resources must clear so the Font Awesome icon renders");
  assert.equal(normalizeResourceCatalogRow({ id: "wood", label: "Древесина", img: "3_F00L/Icons/Items/Regular/Wood.webp" }).img,
    STANDARD_RESOURCE_IMAGES.wood, "legacy saved .webp world resource catalog icon paths must normalize to standard Foundry icons");
  assert.equal(normalizeResourceCatalogRow({ id: "bricks", label: "Кирпич", img: "" }).img,
    STANDARD_RESOURCE_IMAGES.bricks, "empty built-in catalog resource icons must inherit their standard Foundry icon");
  const legacyItem = normalizeStorageItemRow({ id: "legacy-sword", name: "Меч", img: "3_F00L/Icons/Items/Weapons/Sword.webp", qty: 1 });
  assert.equal(legacyItem.img, STANDARD_ITEM_ICON, "legacy 3_F00L storage item icons must reset to the standard item icon");
  assert.equal(legacyItem.itemData.img, STANDARD_ITEM_ICON, "legacy 3_F00L itemData icons must reset to the standard item icon");
  const legacyTallowItem = normalizeStorageItemRow({ id: "legacy-tallow", name: "Tallow", img: "3_F00L/Icons/Items/TradeGoods/Tallow.webp", qty: 1 });
  assert.equal(legacyTallowItem.img, STANDARD_ITEM_ICON, "legacy 3_F00L FA-primary raw-material storage items must fall back to the standard item icon");
  const legacyRawItem = normalizeStorageItemRow({ id: "legacy-wood", name: "Wood", img: "3_F00L/Icons/Items/Regular/Wood.webp", qty: 2 });
  assert.equal(legacyRawItem.img, STANDARD_RESOURCE_IMAGES.wood, "known 3_F00L raw-material item icons must normalize to their standard resource icon");
  const legacyMarketOffer = normalizeMarketOffer({ id: "offer-item", sourceType: "item", itemUuid: "Item.abc", img: "3_F00L/Icons/Items/Custom.webp" });
  assert.equal(legacyMarketOffer.img, "", "legacy 3_F00L market item offer images must clear so standard fallback/document normalization applies");
  return {
    resources: rows.length,
    preparedFood: prepared.length,
    alcohol: alcohol.length,
    legacyMappings: Object.keys(LEGACY_RESOURCE_ID_MAP).length,
    livestockAliases: Object.keys(LEGACY_LIVESTOCK_RESOURCE_IDS).length
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  console.log("FBL Skyhold economy resource catalog characterization passed.", checkEconomyResourceCatalogCharacterization());
}
