function normalized(value = "") {
  return String(value ?? "")
    .trim()
    .toLocaleLowerCase("ru")
    .replace(/ё/g, "е")
    .replace(/[._-]+/g, " ")
    .replace(/\s+/g, " ");
}

export const HEAT_TIER_GROUP_IDS = Object.freeze(["heat.wood", "heat.coal", "heat.liquid"]);

export const MATERIAL_GROUPS = [
  {
    id: "masonry",
    label: "Кладочные материалы",
    aliases: ["кладка", "каменная кладка", "кирпич или камень", "masonry"],
    resourceIds: ["stone", "bricks"]
  },
  {
    id: "timber",
    label: "Строительная древесина",
    aliases: ["строительная древесина", "timber"],
    resourceIds: ["wood", "rare-wood"]
  },
  {
    id: "ferrous",
    label: "Чёрные металлы",
    aliases: ["железо или сталь", "черные металлы", "чёрные металлы", "ferrous"],
    resourceIds: ["iron", "steel"]
  },
  {
    id: "nonferrous",
    label: "Цветные металлы",
    aliases: ["медь или цветные металлы", "цветной металл", "nonferrous"],
    resourceIds: ["copper", "nonferrous-metals"]
  },
  {
    id: "precious",
    label: "Драгоценные металлы",
    aliases: ["золото или серебро", "драгоценный металл", "precious"],
    resourceIds: ["silver", "gold"]
  },
  {
    id: "textile",
    label: "Обычный текстиль",
    aliases: ["ткань или волокно", "текстиль", "textile"],
    resourceIds: ["wool", "plant-fiber", "cloth", "pelt", "leather"]
  },
  {
    id: "ingredient.grain",
    label: "Зерновое сырьё",
    aliases: ["зерновой ингредиент", "зерно или мука", "grain ingredient"],
    resourceIds: ["grain", "flour"]
  },
  {
    id: "ingredient.protein",
    label: "Белковое сырьё",
    aliases: ["белковый ингредиент", "мясо рыба или яйца", "protein ingredient"],
    resourceIds: ["meat", "fish", "eggs"]
  },
  {
    id: "ingredient.fruit",
    label: "Плодовое сырьё",
    aliases: ["плодовый ингредиент", "овощи или фрукты", "fruit ingredient"],
    resourceIds: ["vegetables", "fruits"]
  },
  {
    id: "ingredient.sweet",
    label: "Подсластитель",
    aliases: ["сладкий ингредиент", "мед или сахар", "sweetener"],
    resourceIds: ["honey", "sugar"]
  },
  {
    id: "food.prepared",
    label: "Готовая пища",
    aliases: ["рацион", "готовая еда", "prepared food"],
    resourceIds: [
      "bread", "food-grain", "food-protein", "food-dairy", "food-fruit", "food-vegetables",
      "preserved-meat", "aged-cheese", "dried-fruit", "canned-protein", "canned-fruit", "canned-vegetables"
    ]
  },
  {
    id: "alcohol",
    label: "Алкоголь",
    aliases: ["алкогольный напиток", "alcohol"],
    resourceIds: [
      "alcohol-brewed-cheap-weak", "alcohol-brewed-fine-weak", "alcohol-brewed-cheap-strong", "alcohol-brewed-fine-strong",
      "alcohol-wine-cheap-weak", "alcohol-wine-fine-weak", "alcohol-wine-cheap-strong", "alcohol-wine-fine-strong",
      "alcohol-general-cheap-weak", "alcohol-general-fine-weak", "alcohol-general-cheap-strong", "alcohol-general-fine-strong"
    ]
  },
  {
    id: "component",
    label: "Компоненты",
    aliases: ["детали", "components"],
    resourceIds: ["components-simple", "components-complex", "components-high-tech"]
  },
  {
    id: "tool",
    label: "Инструменты",
    aliases: ["инструмент", "tools"],
    resourceIds: ["tools-simple", "tools-complex"]
  },
  {
    id: "fuel",
    label: "Промышленное топливо",
    aliases: ["топливо", "fuel"],
    resourceIds: ["fuel-solid", "fuel-liquid"]
  },
  {
    id: "heat.wood",
    label: "Печное древесное топливо",
    aliases: ["древесное топливо", "дрова для печи", "heat wood"],
    resourceIds: ["wood"]
  },
  {
    id: "heat.coal",
    label: "Угольное топливо",
    aliases: ["угольное топливо", "heat coal"],
    resourceIds: ["fuel-solid"]
  },
  {
    id: "heat.liquid",
    label: "Высококалорийное жидкое топливо",
    aliases: ["высококалорийное жидкое топливо", "heat liquid"],
    resourceIds: ["fuel-liquid"]
  },
  {
    id: "fuel.hearth",
    label: "Печное топливо (уголь или дрова)",
    aliases: ["печное топливо", "бытовое топливо", "дрова или уголь", "hearth fuel"],
    resourceIds: ["wood", "fuel-solid"]
  },
  {
    id: "chemical",
    label: "Химические материалы",
    aliases: ["химикаты", "chemical"],
    resourceIds: ["chemicals-simple", "chemicals-complex"]
  },
  {
    id: "military",
    label: "Военные припасы",
    aliases: ["боеприпасы", "military supplies"],
    resourceIds: ["military-supplies-simple", "military-supplies-complex"]
  },
  {
    id: "armament",
    label: "Вооружение отряда",
    aliases: ["вооружение", "armament"],
    resourceIds: ["armament-simple", "armament-complex", "armament-elite"]
  },
  {
    id: "medicine",
    label: "Медицинские товары",
    aliases: ["медицина", "medicine"],
    resourceIds: ["medical-supplies", "medicines"]
  },
  {
    id: "medicine.raw",
    label: "Лекарственное сырьё",
    aliases: ["лекарственные травы", "medicine raw"],
    resourceIds: ["herbs"]
  },
  {
    id: "consumer",
    label: "Бытовые товары",
    aliases: ["товары быта", "consumer goods"],
    resourceIds: ["household-goods-simple", "household-goods-fine"]
  },
  {
    id: "luxury",
    label: "Предметы роскоши",
    aliases: ["роскошь", "luxury"],
    resourceIds: ["silk", "tea", "coffee", "cocoa", "tobacco", "gemstones", "art-goods"]
  },
  {
    id: "animal.feed",
    label: "Корм для животных",
    aliases: ["корм", "фураж", "animal feed"],
    resourceIds: ["animal-feed"]
  }
];

const GROUP_BY_ID = new Map(MATERIAL_GROUPS.map((group) => [group.id, group]));
const GROUP_BY_ALIAS = new Map();
for (const group of MATERIAL_GROUPS) {
  for (const alias of [group.id, group.label, ...(group.aliases ?? [])]) GROUP_BY_ALIAS.set(normalized(alias), group);
}

export function materialGroup(value = "") {
  if (value && typeof value === "object") return GROUP_BY_ID.get(String(value.id ?? value.resourceGroup ?? "")) ?? null;
  return GROUP_BY_ID.get(String(value ?? "")) ?? GROUP_BY_ALIAS.get(normalized(value)) ?? null;
}

function explicitGroups(resource = {}) {
  const values = resource.materialGroups ?? resource.groups ?? [];
  return (Array.isArray(values) ? values : String(values ?? "").split(/[,;\n]/))
    .map((value) => materialGroup(String(value).trim())?.id ?? String(value).trim())
    .filter(Boolean);
}

const HEAT_TIER_SET = new Set(HEAT_TIER_GROUP_IDS);

export function resourceMatchesMaterialGroup(resource = {}, groupValue = "", definition = null) {
  const group = materialGroup(groupValue);
  if (!group) return false;
  const id = String(resource?.resourceId ?? resource?.id ?? definition?.id ?? "");
  const rowTag = normalized(resource?.categoryTag);
  const defTag = normalized(definition?.categoryTag);
  const rowGroups = explicitGroups(resource);
  const defGroups = explicitGroups(definition ?? {});
  const hasExplicitTaxonomy = Boolean(
    rowTag || defTag || rowGroups.length || defGroups.length
    || (definition && Array.isArray(definition.materialGroups))
  );
  if (hasExplicitTaxonomy) {
    const effectiveTag = rowTag || defTag;
    const rawEffectiveGroups = rowGroups.length ? rowGroups : defGroups;
    // Enforce one effective heat tier across row categoryTag + catalog materialGroups.
    const tagHeatTier = HEAT_TIER_GROUP_IDS.find((tier) => normalized(tier) === effectiveTag) ?? "";
    let seenHeatTier = tagHeatTier;
    const effectiveGroups = rawEffectiveGroups.filter((groupId) => {
      if (!HEAT_TIER_SET.has(groupId)) return true;
      if (seenHeatTier && seenHeatTier !== groupId) return false;
      seenHeatTier = groupId;
      return true;
    });
    if (effectiveTag && effectiveTag === normalized(group.id)) return true;
    return effectiveGroups.includes(group.id);
  }
  return (group.resourceIds ?? []).includes(id);
}
