import { STANDARD_ITEM_ICON, STANDARD_RESOURCE_IMAGES, standardResourceImage } from "./standard-resource-images.js";

function compendiumBinding(label, aliases, itemId, cost) {
  return {
    aliases: [...aliases, label, `raw material ${label}`, `raw material: ${label}`],
    itemUuid: `Compendium.world.resursy.Item.${itemId}`,
    itemId,
    itemType: "rawMaterial",
    cost
  };
}

export const WORLD_RESOURCE_BINDINGS = {
  money: {
    aliases: ["money", "coin", "coins", "монеты", "деньги", "медь", "медные", "серебро", "золото"]
  },
  "animal-feed": {
    aliases: ["animal feed", "feed", "fodder", "корм", "корм для животных", "фураж"]
  },
  "fuel-solid": compendiumBinding("Black Coal", ["black coal", "уголь", "черный уголь", "blackcoal", "coal", "charcoal", "coke"], "iozYnXMjzPo0PCRd", "5C"),
  bread: compendiumBinding("Bread", ["bread", "хлеб", "пища", "еда", "food"], "lcKETIyM67KGLIzy", "4C"),
  silk: compendiumBinding("Cloth, Silk", ["silk cloth", "cloth silk", "шелк", "шелковая ткань"], "5CxK93RSJXmBLZ2p", "1 G"),
  cloth: compendiumBinding("Cloth, Wool", ["wool cloth", "cloth wool", "шерстяная ткань", "сукно", "ткань", "cloth"], "Qf3zJ6Ike2yuhVwP", "8 C"),
  copper: compendiumBinding("Copper", ["copper", "медь", "медный слиток"], "vfI8j55tsEWUVDrh", "2 S"),
  flour: compendiumBinding("Flour", ["flour", "мука"], "PbQFuw2JzCsc8CeL", "3C"),
  fruits: compendiumBinding("Fruits", ["fruits", "fruit", "фрукты", "плоды", "пища", "еда"], "Ypo2tVoRr60eTFRW", "4C"),
  glass: compendiumBinding("Glass", ["glass", "стекло"], "fWh8rUd5kothZV5B", "8 S"),
  gold: compendiumBinding("Gold", ["gold", "золото", "золотой слиток"], "GoI2DCVtPLKpjobj", "10 G"),
  grain: compendiumBinding("Grain", ["grain", "зерно", "злаки", "пища", "еда"], "6xhdtrjnnRwx6Cab", "2 C"),
  herbs: compendiumBinding("Herbs", ["herbs", "травы", "трава", "лекарственные травы"], "SupoqycbuiyAHUL1", "2 S"),
  honey: compendiumBinding("Honey", ["honey", "мед", "мёд", "пища", "еда"], "XLmcnqeYFQXlbaJQ", "40C"),
  iron: compendiumBinding("Iron", ["iron", "железо", "металл", "слитки", "metal"], "CQpPmttjTUiT3NKM", "1 S"),
  "iron-ore": compendiumBinding("Iron Ore", ["iron ore", "ore", "руда", "железная руда"], "0gwozD4R4pn9Got9", "4 C"),
  leather: compendiumBinding("Leather", ["leather", "кожа"], "5E4IQjsvA1sJ8Fns", "12 C"),
  meat: compendiumBinding("Meat", ["meat", "мясо", "пища", "еда", "food"], "wwCjXxxnTd2YpJ0s", "6C"),
  milk: compendiumBinding("Milk", ["milk", "молоко", "пища", "еда"], "lTu15CSlUJ6nGjZS", "3C"),
  parchment: { aliases: ["parchment", "пергамент"] },
  pelt: compendiumBinding("Pelt", ["pelt", "шкура", "шкуры", "мех"], "B85XQAx3hVinQbLq", "8 C"),
  silver: compendiumBinding("Silver", ["silver", "серебро", "серебряный слиток"], "cjJeJAW8O7A3JlRw", "1 G"),
  stone: compendiumBinding("Stone", ["stone", "камень", "камни", "валун", "каменья"], "aKdiGkyLV3sUQIRr", "2 C"),
  straw: { aliases: ["straw", "солома"] },
  tallow: compendiumBinding("Tallow", ["tallow", "жир", "сало"], "x4b1cSnctu3G3yBD", "6 C"),
  vegetables: compendiumBinding("Vegetables", ["vegetables", "veggie", "овощи", "овощ", "пища", "еда"], "Vi0DphgtkOLLFm6c", "4C"),
  wood: compendiumBinding("Wood", ["wood", "дерево", "древесина", "лес", "бревна", "доски"], "zSA7X1QooILVS69A", "3 C"),
  wool: compendiumBinding("Wool", ["wool", "шерсть"], "0jaPgPUC0NcJjT66", "4 C"),
  water: { aliases: ["water", "вода"] }
};

const LEGACY_WORLD_IMAGE_RESOURCE_IDS = Object.freeze({
  "3_f00l/icons/items/smith/blackcoal": "fuel-solid",
  "3_f00l/icons/items/tradegoods/bread": "bread",
  "3_f00l/icons/items/tradegoods/clothsilk": "silk",
  "3_f00l/icons/items/tradegoods/clothwool": "cloth",
  "3_f00l/icons/items/tradegoods/copperingot": "copper",
  "3_f00l/icons/items/tradegoods/flour": "flour",
  "3_f00l/icons/items/kitchen/fruits": "fruits",
  "3_f00l/icons/items/tradegoods/glass": "glass",
  "3_f00l/icons/items/tradegoods/gold": "gold",
  "3_f00l/icons/items/regular/grain": "grain",
  "3_f00l/icons/items/tradegoods/herbs": "herbs",
  "3_f00l/icons/items/kitchen/honey": "honey",
  "3_f00l/icons/items/tradegoods/iron": "iron",
  "3_f00l/icons/items/tradegoods/ironore": "iron-ore",
  "3_f00l/icons/items/tradegoods/leather": "leather",
  "3_f00l/icons/items/kitchen/meat": "meat",
  "3_f00l/icons/items/kitchen/milk": "milk",
  "3_f00l/icons/items/tradegoods/pelt": "pelt",
  "3_f00l/icons/items/tradegoods/silver": "silver",
  "3_f00l/icons/items/tradegoods/stone": "stone",
  "3_f00l/icons/items/tradegoods/tallow": "tallow",
  "3_f00l/icons/items/kitchen/veggie": "vegetables",
  "3_f00l/icons/items/regular/wood": "wood",
  "3_f00l/icons/items/tradegoods/wool": "wool"
});

export { STANDARD_ITEM_ICON, STANDARD_RESOURCE_IMAGES, standardResourceImage };

export function normalizeWorldResourceImage(img, { resourceId = "", fallback = "" } = {}) {
  const normalized = String(img ?? "").trim();
  const standardForId = standardResourceImage(resourceId);
  if (!normalized) return standardForId || fallback;
  const canonicalPath = normalized.replace(/^\/+/, "").toLowerCase();
  const basePath = canonicalPath.replace(/\.(?:webp|png|jpg|jpeg|svg)$/i, "");
  if (Object.hasOwn(LEGACY_WORLD_IMAGE_RESOURCE_IDS, basePath)) {
    return standardResourceImage(LEGACY_WORLD_IMAGE_RESOURCE_IDS[basePath]) || standardForId || fallback;
  }
  if (canonicalPath.startsWith("3_f00l/icons/")) {
    return standardForId || fallback;
  }
  return normalized;
}
