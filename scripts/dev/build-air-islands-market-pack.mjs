import { defaultAvailability } from "../data/market/default-market.js";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDefaultMarketEconomy, DEFAULT_MARKET_BASE_OFFERS, DEFAULT_MARKET_CONDITIONS, DEFAULT_MARKET_SIZE_PROFILES, DEFAULT_MARKET_SPECIALTIES } from "../data/market/economy.js";
import { createDefaultRacesCatalog } from "../data/races.js";
import { validateBankCatalog } from "../data/banks.js";
import { parseCurrencyCopper } from "../core/currency.js";
import { BUILTIN_RESOURCE_DEFS, normalizeResourceCatalogRow } from "../core/resources.js";
import { canonicalResourceId } from "./market-pack-resource-ids.mjs";
import {
  AIR_ISLANDS_COUNTRY_DEMOGRAPHICS,
  AIR_ISLANDS_LOCATION_META,
  AIR_ISLANDS_NODES,
  AIR_ISLANDS_ROUTES,
  buildAirIslandsBanks,
  buildAirIslandsOrganizations
} from "./air-islands-v17-world-data.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const libraryPath = path.join(root, "examples/content-packs/air-islands-materials-and-country-markets.json");
const networkPath = path.join(root, "examples/content-packs/air-islands-trade-network-template.json");
const library = JSON.parse(readFileSync(libraryPath, "utf8"));
const previousNetwork = JSON.parse(readFileSync(networkPath, "utf8"));
const LIBRARY_SOURCE = "fbl-skyhold.air-islands-market-library";
const NETWORK_SOURCE = "fbl-skyhold.air-islands-trade-template";
const CONTENT_VERSION = 17;
const KM_PER_PIXEL = 600 / 874;

const hasOwn = (row, key) => Object.prototype.hasOwnProperty.call(row ?? {}, key);
const optionalNumber = (value) => {
  if (value === undefined || value === null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};
const legacyOfferLoadPoints = (offer = {}) => {
  if (hasOwn(offer, "loadOverridePoints")) return optionalNumber(offer.loadOverridePoints);
  const unitLoad = optionalNumber(offer.load) ?? optionalNumber(offer.weight);
  return unitLoad === null ? null : Math.max(0, Math.round(unitLoad * 4));
};
const builtinResourcesById = new Map(BUILTIN_RESOURCE_DEFS.map((row) => {
  const normalized = normalizeResourceCatalogRow(row);
  return [normalized.id, normalized];
}));
const resourcesById = new Map([...builtinResourcesById]
  .filter(([id]) => id !== "money")
  .map(([id, row]) => [id, { ...row, contentSource: LIBRARY_SOURCE, contentVersion: CONTENT_VERSION }]));
library.content.resources = [...resourcesById.values()];

const historicSource = (resourceId) => {
  if (["crystal-core", "lift-crystal", "aether-crystal", "crystal-dust", "rare-wood"].includes(resourceId)) return "Фэнтезийный аналог отсутствует; цена выведена из редкости, стратегической роли и трудоёмкости.";
  if (["coal", "coke", "pig-iron", "wrought-iron", "steel", "copper", "lead", "zinc", "tin"].includes(resourceId)) return "NBER Macrohistory IV: coal, pig iron and non-ferrous metal price series, 1842–1916.";
  if (["rye", "rice", "barley", "oats", "potatoes", "wine", "grapes", "fish", "preserved-meat", "canned-food"].includes(resourceId)) return "NBER Macrohistory IV food and grain series; BLS historical wholesale-price framework, 1840–1901.";
  if (["cotton", "silk", "flax", "hemp", "linen-cloth", "cotton-cloth", "tsukami-fiber"].includes(resourceId)) return "NBER Macrohistory IV textile import/export and cotton-yarn price series, 1870–1913.";
  if (["machine-parts", "tools", "telegraph-components", "copper-wire", "electrical-parts", "cartridges"].includes(resourceId)) return "BLS Wholesale Prices 1840–1901 manufactured-goods framework; game-scaled industrial baseline.";
  return "NBER Macrohistory IV commodity-price series and BLS Wholesale Prices 1840–1901; game-scaled baseline.";
};

const ABSTRACT_PRICE_BASIS = "Цена указана за одну абстрактную ед. игрового ресурса.";
const abstractOfferUnit = (offer = {}) => ({ ...offer, unit: "ед.", priceBasis: ABSTRACT_PRICE_BASIS });

const canonicalResourcesById = new Map(builtinResourcesById);
for (const resource of resourcesById.values()) canonicalResourcesById.set(resource.id, resource);

const priceOf = (resourceId, fallback = 20) => {
  const resource = canonicalResourcesById.get(resourceId);
  const direct = optionalNumber(resource?.basePriceCopper);
  return direct === null ? parseCurrencyCopper(resource?.cost, fallback) : Math.max(0, Math.round(direct));
};
const RESOURCE_OFFER_TARGETS = new Map([
  ["specialty-crystal-ship-core", "crystal-core"]
]);
const mappedResourceId = (value) => canonicalResourceId(value);
const canonicalizeMarketOffer = (offer = {}, { baseOffer = false } = {}) => {
  const sourceType = offer.sourceType === "item" ? "item" : "resource";
  const resourceId = sourceType === "resource"
    ? mappedResourceId(RESOURCE_OFFER_TARGETS.get(String(offer.id ?? "")) ?? offer.resourceId)
    : offer.resourceId;
  const explicitPrice = hasOwn(offer, "priceOverrideCopper")
    ? optionalNumber(offer.priceOverrideCopper)
    : (optionalNumber(offer.basePriceCopper) ?? optionalNumber(offer.priceCopper));
  const explicitLoadPoints = hasOwn(offer, "loadOverridePoints")
    ? optionalNumber(offer.loadOverridePoints)
    : legacyOfferLoadPoints(offer);
  const result = abstractOfferUnit({
    ...offer,
    sourceType,
    resourceId,
    priceFactor: optionalNumber(offer.priceFactor) ?? 1
  });
  delete result.basePriceCopper;
  delete result.priceCopper;
  delete result.load;
  delete result.weight;
  delete result.loadPoints;
  delete result.priceOverrideCopper;
  delete result.loadOverridePoints;
  if (baseOffer) result.baseDemand = Math.max(0, Math.floor(optionalNumber(offer.baseDemand) ?? optionalNumber(offer.demand) ?? optionalNumber(offer.baseStock) ?? 0));

  if (sourceType === "item") {
    result.priceOverrideCopper = Math.max(1, Math.round(explicitPrice ?? 1));
    result.loadOverridePoints = Math.max(0, Math.round(explicitLoadPoints ?? 4));
    return result;
  }
  if (baseOffer) return result;

  const canonicalPrice = priceOf(result.resourceId, 0);
  if (explicitPrice !== null && Math.max(1, Math.round(explicitPrice)) !== canonicalPrice) {
    result.priceOverrideCopper = Math.max(1, Math.round(explicitPrice));
  }
  return result;
};
const offerTags = (resourceId) => {
  const canonicalId = mappedResourceId(resourceId);
  const resource = resourcesById.get(canonicalId);
  return [...new Set([canonicalId, resource?.categoryTag, ...(resource?.marketTags ?? [])].filter(Boolean))];
};
const offerKind = (resourceId) => {
  const resource = resourcesById.get(mappedResourceId(resourceId));
  if (resource?.foodEdible || resource?.marketTags?.some((tag) => ["medicine", "consumer", "alcohol"].includes(tag))) return "consumable";
  if (resource?.marketTags?.some((tag) => ["fuel", "ore", "food.raw"].includes(tag))) return "resource";
  return "material";
};
const makeOffer = (countryId, resourceId, options = {}) => canonicalizeMarketOffer({
  id: `${countryId}-${mappedResourceId(resourceId)}`,
  resourceId: mappedResourceId(resourceId),
  active: true,
  visibility: options.visibility ?? "public",
  sourceType: "resource",
  kind: options.kind ?? offerKind(resourceId),
  ubiquity: options.ubiquity ?? "ordinary",
  forceAvailable: options.forceAvailable ?? false,
  unit: "ед.",
  icon: resourcesById.get(mappedResourceId(resourceId))?.icon ?? "fa-solid fa-box",
  tags: options.tags ?? offerTags(resourceId),
  basePriceCopper: options.price ?? priceOf(resourceId),
  priceFactor: options.priceFactor ?? 1,
  baseStock: options.stock ?? 60,
  baseDemand: options.demand ?? options.stock ?? 60,
  volatility: options.volatility ?? 0.24,
  load: options.load ?? 1,
  priceBasis: ABSTRACT_PRICE_BASIS,
  historicalSource: options.historicalSource ?? historicSource(resourceId),
  availabilityNotes: options.notes ?? "Характерный товар государственного рынка; итоговый запас зависит от размера и специализации локации."
});

const preparedBaseOffersByResourceId = new Map();
for (const offer of DEFAULT_MARKET_BASE_OFFERS) {
  const prepared = canonicalizeMarketOffer({
    ...offer,
    contentSource: LIBRARY_SOURCE,
    contentVersion: CONTENT_VERSION,
    priceBasis: offer.priceBasis || "Одна стандартная рыночная партия.",
    historicalSource: offer.historicalSource || historicSource(offer.resourceId),
    availabilityNotes: offer.availabilityNotes || "Потенциально встречается на большинстве рынков; размер локации ограничивает редкость."
  }, { baseOffer: true });
  preparedBaseOffersByResourceId.set(prepared.resourceId, prepared);
}
for (const resource of resourcesById.values()) {
  if (preparedBaseOffersByResourceId.has(resource.id)) continue;
  const { ubiquity, baseStock: stock, volatility } = defaultAvailability(resource);
  const prepared = canonicalizeMarketOffer(makeOffer("market", resource.id, { ubiquity, stock, volatility }), { baseOffer: true });
  preparedBaseOffersByResourceId.set(resource.id, prepared);
}
const preparedBaseOffers = [...preparedBaseOffersByResourceId.values()];

const rule = (id, label, mode, targetTags, stockFactor, priceFactor, volatilityFactor = 1) => ({ id, label, mode, targetTags, resourceIds: [], stockFactor, priceFactor, volatilityFactor, active: true });
const countryMeta = {
  sirosten: {
    conditionId: "reconstruction", tradeRegime: "regulated-open", taxRate: 0.06, priceFactor: 1.02, stockFactor: 1.08, deliveryFactor: 0.95, timeFactor: 0.9, riskFactor: 0.95,
    description: "882 П.П.: восстановившаяся парламентская республика, крупнейший военный рынок Гристона. Регулярная армия массово закупает казнозарядное оружие, порох, металл и провиант.",
    rules: [rule("siro-arms", "Республиканские арсеналы", "produce", ["explosive", "ammunition", "steel", "military-supply"], 1.8, 0.86, 0.9)],
    extras: [["gunpowder", 28, 150], ["cartridges", 34, 130], ["steel", 42, 120], ["machine-parts", 68, 80], ["telegraph-components", 135, 45]]
  },
  izuaver: {
    conditionId: "stable", tradeRegime: "free-hub", taxRate: 0.08, priceFactor: 0.98, stockFactor: 1.3, deliveryFactor: 0.86, timeFactor: 0.82, riskFactor: 1.08,
    description: "Мировой торговый и банковский центр. Изуавер почти не кормит себя, зато перерабатывает кристаллы, хранит грузы и сводит покупателей со всех островов.",
    rules: [rule("izu-import-food", "Продовольственная зависимость мегаполиса", "consume", ["edible", "food"], 0.8, 1.12, 1.15), rule("izu-crystals", "Кристаллические мастерские", "produce", ["crystal", "glass", "luxury"], 1.55, 0.9, 0.9)],
    extras: [["crystal-dust", 42, 160], ["lift-crystal", 180, 35], ["silk", 85, 90], ["spices", 32, 150], ["gemstones", 195, 45]]
  },
  lezhnizem: {
    conditionId: "stable", tradeRegime: "feudal-customs", taxRate: 0.04, priceFactor: 0.94, stockFactor: 1.15, deliveryFactor: 1.04, timeFactor: 1.08, riskFactor: 1.05,
    description: "Лоскутная конфедерация полей, лесов и клановых рынков. Главные товары — рожь, лён, древесина, мёд, скот и изделия местных мастеров.",
    rules: [rule("lezh-fields", "Лоскутные поля", "produce", ["rye", "grain", "flax", "hemp", "organic", "sheep", "rabbit"], 1.7, 0.84, 0.9), rule("lezh-forest", "Лесные уделы", "produce", ["wood", "beeswax", "honey"], 1.45, 0.9, 0.9)],
    extras: [["rye", 5, 320], ["flax", 11, 200], ["linen-cloth", 26, 120], ["hardwood", 24, 180], ["beeswax", 18, 100], ["firewood", 7, 280]]
  },
  dihtbeir: {
    conditionId: "strained", tradeRegime: "theocratic-restrictions", taxRate: 0.03, priceFactor: 1.08, stockFactor: 0.72, deliveryFactor: 1.18, timeFactor: 1.2, riskFactor: 1.25,
    description: "Теократия ручного труда и технологических запретов. Допускает простую пищу, древесину, свечи и ремесленные изделия; механизмы, электричество и сложная химия запрещены.",
    rules: [rule("dih-simple", "Святость простого труда", "produce", ["edible", "wood", "candles", "cloth", "fish"], 1.2, 0.94, 0.9), rule("dih-machines", "Запрет кавтурской скверны", "restrict", ["technology", "machine-parts", "electrical", "chemical", "telegraph"], 0.02, 4, 1.8)],
    extras: [["barley", 7, 170], ["fish", 11, 150], ["candles", 12, 130], ["firewood", 8, 190], ["preserved-meat", 21, 65]]
  },
  tiribor: {
    conditionId: "stable", tradeRegime: "licensed-guilds", taxRate: 0.07, priceFactor: 1.06, stockFactor: 1.05, deliveryFactor: 1.1, timeFactor: 1.12, riskFactor: 0.9,
    description: "Закрытый клановый рынок руды, металлов, камня, драгоценностей и точного оружейного ремесла. Продажа иностранцам идёт через лицензированные гильдии.",
    rules: [rule("tir-metals", "Глубинные шахты", "produce", ["metal", "ore", "gem", "coal"], 1.8, 0.82, 0.8), rule("tir-guilds", "Гильдейская лицензия", "adjust", ["tools", "machine-parts", "explosive"], 0.75, 1.2, 0.8)],
    extras: [["pig-iron", 24, 240], ["wrought-iron", 38, 150], ["steel", 48, 90], ["coal", 9, 260], ["gemstones", 160, 55], ["tools", 48, 120]]
  },
  yaknizem: {
    conditionId: "war-mobilization", tradeRegime: "open-air-corridor", taxRate: 0.05, priceFactor: 1.04, stockFactor: 1.08, deliveryFactor: 0.84, timeFactor: 0.76, riskFactor: 1.14,
    description: "Воинственное ханство и свободный воздушный коридор. Рада Купаловых поддерживает перевалку грузов, пока уделы покупают оружие, картофель, мясо и спирт.",
    rules: [rule("yak-food", "Хуторской избыток", "produce", ["potatoes", "pork", "spirits", "meat"], 1.55, 0.86, 1)],
    extras: [["potatoes", 4, 340], ["pork", 15, 180], ["spirits", 20, 140], ["gunpowder", 34, 120], ["cartridges", 39, 90], ["rope", 24, 190]]
  },
  "horslia-ontakva": {
    conditionId: "thriving", tradeRegime: "dual-monarchy", taxRate: 0.07, priceFactor: 0.98, stockFactor: 1.2, deliveryFactor: 0.9, timeFactor: 0.88, riskFactor: 0.88,
    description: "Алмазная Корона: шахты Хорслии дополняются хлебными долинами и конными заводами Онтаквы. Электричество и телеграф уже используются в рудниках, тоннеле и столицах.",
    rules: [rule("ho-mines", "Алмазные Пики", "produce", ["precious", "metal", "gem", "copper"], 1.8, 0.8, 0.85), rule("ho-valleys", "Хлебные долины", "produce", ["grain", "wine", "edible", "cattle", "pig"], 1.35, 0.9, 0.9), rule("ho-electric", "Электрификация шахт", "produce", ["electrical", "telegraph", "conductor"], 1.25, 0.96, 1)],
    extras: [["gold", 620, 35], ["silver", 82, 95], ["gemstones", 150, 100], ["copper", 41, 140], ["copper-wire", 67, 80], ["wine", 19, 150]]
  },
  fletchenrand: {
    conditionId: "strained", tradeRegime: "patent-industrial", taxRate: 0.09, priceFactor: 1.06, stockFactor: 1.25, deliveryFactor: 0.92, timeFactor: 0.86, riskFactor: 1.08,
    description: "Промышленная и научная фабрика Островов. Экспортирует машины, химию, оружейные припасы, телеграф и электротехнику, но критически зависит от ввоза пищи и чистой воды.",
    rules: [rule("fletch-industry", "Патентная промышленность", "produce", ["technology", "machine-parts", "chemical", "electrical", "telegraph", "ammunition"], 2, 0.82, 0.8), rule("fletch-hunger", "Городская продовольственная зависимость", "consume", ["edible", "food", "water"], 0.48, 1.45, 1.45)],
    extras: [["coal", 7, 420], ["coke", 11, 300], ["machine-parts", 58, 220], ["sulfuric-acid", 22, 180], ["telegraph-components", 118, 100], ["electrical-parts", 98, 65], ["cartridges", 30, 200]]
  },
  sangren: {
    conditionId: "thriving", tradeRegime: "royal-ports", taxRate: 0.05, priceFactor: 0.95, stockFactor: 1.2, deliveryFactor: 0.88, timeFactor: 0.88, riskFactor: 0.82,
    description: "Стабильное традиционное королевство, крупный аграрный, винодельческий, художественный и кораблестроительный рынок с сильными портовыми гильдиями.",
    rules: [rule("sangren-farms", "Королевские земли", "produce", ["grain", "wine", "grapes", "olive-oil", "edible", "sheep", "goat", "horse"], 1.65, 0.82, 0.8), rule("sangren-ports", "Побережье Амальфи", "produce", ["shipbuilding", "rope", "sailcloth", "marble", "luxury"], 1.4, 0.9, 0.9)],
    extras: [["wine", 17, 260], ["grapes", 8, 260], ["olive-oil", 14, 190], ["marble", 35, 150], ["sailcloth", 29, 150], ["rope", 23, 210]]
  },
  novand: {
    conditionId: "systemic-collapse", tradeRegime: "fragmented-humanitarian-crisis", taxRate: 0.02, priceFactor: 1.05, stockFactor: 0.9, deliveryFactor: 1.08, timeFactor: 1.05, riskFactor: 1.15,
    description: "882 П.П.: две трети денег оказались магической фальшивкой; экономика рухнула. Зараза убила почти четверть населения, гражданская война продолжается. Вино и Риюдская верфь остаются главными источниками настоящего дохода.",
    rules: [rule("novand-wine", "Последний экспорт королей", "produce", ["wine", "grapes", "alcohol"], 1.65, 1.15, 1.6), rule("novand-shipyard", "Риюдская верфь", "produce", ["crystal-core", "crystal", "shipbuilding"], 0.8, 1.35, 1.45)],
    extras: [["wine", 26, 190], ["grapes", 12, 150], ["crystal-core", 1100, 8, 0.5, 8, "restricted"], ["canned-food", 38, 25], ["disinfectant", 65, 18], ["bandages", 32, 30], ["fish", 18, 80]]
  },
  kaldvelg: {
    conditionId: "stable", tradeRegime: "pirate-ports", taxRate: 0.03, priceFactor: 1.22, stockFactor: 0.65, deliveryFactor: 1.35, timeFactor: 1.25, riskFactor: 1.75,
    description: "Пиратское воеводство вечного холода. Продаёт железную древесину, горные материалы, услуги верфей и переменчивые партии захваченного груза; пища и топливо постоянно в дефиците.",
    rules: [rule("kald-ironwood", "Морозные леса", "produce", ["rare-wood", "stone", "ore", "shipbuilding"], 1.7, 0.88, 1.1), rule("kald-plunder", "Захваченные товары", "adjust", ["all"], 0.8, 1.05, 1.65), rule("kald-hunger", "Украденное тепло", "consume", ["edible", "fuel"], 0.28, 1.85, 1.5)],
    extras: [["ironwood", 68, 120], ["slate", 18, 140], ["machine-parts", 75, 70], ["preserved-meat", 34, 45], ["coal", 19, 60], ["fish", 16, 90]]
  },
  naerder: {
    conditionId: "permit-only-isolation", tradeRegime: "permit-or-smuggling", taxRate: 0.1, priceFactor: 1.06, stockFactor: 0.95, deliveryFactor: 1.1, timeFactor: 1.08, riskFactor: 1.05,
    description: "Изолированное жаркое княжество. Законная торговля требует особого разрешения; без него остаётся контрабанда. Экспортирует кристаллы, редкие минералы, специи и пустынные находки.",
    rules: [rule("naer-crystal", "Кристаллический лес", "produce", ["crystal", "rare", "medicine", "spices"], 1.5, 0.9, 1.35)],
    extras: [["crystal-dust", 55, 100], ["aether-crystal", 240, 22, 0.45, 3, "restricted"], ["spices", 28, 100], ["mercury", 58, 45], ["opium", 75, 28], ["glassware", 48, 35]]
  },
  boltrask: {
    conditionId: "thriving", tradeRegime: "industrial-mercantilist", taxRate: 0.07, priceFactor: 0.96, stockFactor: 1.35, deliveryFactor: 0.86, timeFactor: 0.82, riskFactor: 0.88,
    description: "Крупная индустриально-аграрная конституционная монархия. Экспортирует зерно, текстиль, уголь, металл, железнодорожное оборудование и массовые промышленные изделия.",
    rules: [rule("bolt-industry", "Стальной пояс", "produce", ["coal", "steel", "machine-parts", "textile", "technology"], 1.8, 0.82, 0.8), rule("bolt-grain", "Зерновые равнины", "produce", ["grain", "edible", "canned-food", "poultry", "pig"], 1.7, 0.8, 0.8)],
    extras: [["coal", 7, 440], ["steel", 39, 230], ["machine-parts", 56, 210], ["cotton-cloth", 23, 260], ["canned-food", 16, 180], ["telegraph-components", 125, 70]]
  },
  sarroyo: {
    conditionId: "stable", tradeRegime: "oligarchic-free-market", taxRate: 0.03, priceFactor: 0.94, stockFactor: 1.15, deliveryFactor: 1.02, timeFactor: 1, riskFactor: 1.38,
    description: "Бумажная и художественная республика под властью Пяти Семей. Дешёвое сырьё и культурные товары соседствуют с криминальными пошлинами, контрабандой и частной охраной.",
    rules: [rule("sar-paper", "Белые луга", "produce", ["paper", "tsukami", "art", "ink", "silk"], 1.9, 0.76, 0.85), rule("sar-syndicates", "Пять Семей", "adjust", ["luxury", "art", "spices"], 1.2, 1.12, 1.35)],
    extras: [["tsukami-fiber", 12, 340], ["tsukami-paper", 14, 420], ["paper", 19, 240], ["ink", 18, 190], ["art-pigments", 34, 120], ["silk", 78, 85]]
  },
  "royu-sageki": {
    conditionId: "sealed-borders", tradeRegime: "closed-sanctions", taxRate: 0.12, priceFactor: 1.04, stockFactor: 0.95, deliveryFactor: 1.1, timeFactor: 1.05, riskFactor: 1.15,
    description: "882 П.П.: границы закрыты. Государство угрожает возмездием перевозчикам и покупателям грузов из Ройу Мидеки. Внутренний рынок милитаризован и недоступен обычной внешней торговле.",
    rules: [rule("sageki-war", "Государственный военный заказ", "produce", ["steel", "explosive", "ammunition", "weapon", "military-supply"], 1.9, 0.9, 0.7), rule("sageki-closed", "Закрытые границы", "restrict", ["all"], 0, 5, 2)],
    extras: [["steel", 44, 180], ["gunpowder", 31, 220], ["cartridges", 31, 190], ["machine-parts", 62, 100], ["rice", 9, 280]]
  },
  "royu-mideki": {
    conditionId: "war-mobilization", tradeRegime: "decentralized-open", taxRate: 0.02, priceFactor: 1.04, stockFactor: 0.92, deliveryFactor: 1.22, timeFactor: 1.1, riskFactor: 1.55,
    description: "Децентрализованная каррия свободных семей. Торговля открыта, но война, частные заставы и угроза санкций Сагеки делают перевозки дорогими и опасными.",
    rules: [rule("mideki-farms", "Свободные коммуны", "produce", ["rice", "edible", "tea"], 1.45, 0.88, 1), rule("mideki-workshops", "Пороховой берег", "produce", ["explosive", "ammunition", "tools", "machine-parts"], 1.55, 0.92, 1.3)],
    extras: [["rice", 8, 320], ["gunpowder", 33, 160], ["cartridges", 35, 140], ["tools", 49, 130], ["machine-parts", 66, 90], ["tea", 18, 150]]
  }
};

const countryDemographics = AIR_ISLANDS_COUNTRY_DEMOGRAPHICS;

const oldCountries = new Map((library.content.marketEconomy?.countries ?? []).map((row) => [row.id, row]));
const countries = Object.entries(countryMeta).map(([id, meta]) => {
  const { extras, ...countryFields } = meta;
  const previous = oldCountries.get(id) ?? { id, label: id, offers: [] };
  const offers = new Map((previous.offers ?? []).map((offer) => {
    const resourceId = mappedResourceId(offer.resourceId);
    return [resourceId, canonicalizeMarketOffer({ ...offer, id: `${id}-${resourceId}`, resourceId, tags: offerTags(resourceId) })];
  }));
  for (const [resourceId, price, stock, volatility = 0.24, load = 1, ubiquity = "ordinary"] of extras) {
    const canonicalId = mappedResourceId(resourceId);
    offers.set(canonicalId, makeOffer(id, canonicalId, { price, stock, volatility, load, ubiquity, forceAvailable: ubiquity === "restricted" }));
  }
  const demographics = countryDemographics[id];
  return {
    ...previous,
    ...countryFields,
    id,
    active: true,
    visibility: "public",
    offers: [...offers.values()],
    tags: [...new Set([...(previous.tags ?? []), "air-islands", "year-882"])],
    population: demographics.population,
    arrivals: demographics.arrivals,
    contentSource: LIBRARY_SOURCE,
    contentVersion: CONTENT_VERSION
  };
});

const specialty = (id, label, category, description, rules) => ({
  id, label, category, description, active: true, rules, offers: [], contentSource: NETWORK_SOURCE, contentVersion: CONTENT_VERSION
});
const produce = (id, tags, stockFactor = 1.8, priceFactor = 0.88, volatilityFactor = 0.95) => ({ id: `${id}-output`, label: "Местная продукция", mode: "produce", targetTags: tags, resourceIds: [], stockFactor, priceFactor, volatilityFactor, active: true });
const consume = (id, tags, stockFactor = 0.72, priceFactor = 1.2, volatilityFactor = 1.15) => ({ id: `${id}-input`, label: "Местный спрос", mode: "consume", targetTags: tags, resourceIds: [], stockFactor, priceFactor, volatilityFactor, active: true });
const adjust = (id, tags, stockFactor = 1, priceFactor = 1, volatilityFactor = 1) => ({ id: `${id}-output`, label: "Рыночный режим", mode: "adjust", targetTags: tags, resourceIds: [], stockFactor, priceFactor, volatilityFactor, active: true });
const customSpecialties = [
  specialty("art-market", "Художественный рынок", "Культура", "Картины, пигменты, бумага и предметы роскоши.", [produce("art-market", ["art", "paper", "dye", "luxury"], 1.55, 0.92)]),
  specialty("artillery", "Артиллерийское производство", "Военная промышленность", "Орудия, боеприпасы и тяжёлая металлообработка.", [produce("artillery", ["weapon", "ammunition", "military-supply"], 1.7, 0.9), consume("artillery", ["metal", "fuel", "chemical"])]),
  specialty("bombed-capital", "Разбомбленный столичный рынок", "Кризис", "Руины дают лом, но жизненно важные товары и стройматериалы в дефиците.", [produce("bombed-capital", ["metalwork", "masonry"], 1.9, 0.78, 1.6), consume("bombed-capital", ["construction", "food", "edible", "medicine", "fuel"], 0.42, 1.45, 1.6)]),
  specialty("captured-goods", "Захваченные товары", "Нерегулярная торговля", "Трофеи и конфискованные грузы: дёшево, непредсказуемо и с правовым риском.", [produce("captured-goods", ["captured-goods", "salvage", "metal", "tools", "weapon"], 1.45, 0.82, 1.8)]),
  specialty("cartridges", "Патронное производство", "Военная промышленность", "Серийный выпуск унитарных патронов для казнозарядного оружия.", [produce("cartridges", ["ammunition"], 2.1, 0.82), consume("cartridges", ["nonferrous", "copper", "explosive", "metal"])]),
  specialty("electrical-industry", "Электротехническая промышленность", "Передовая технология", "Провод, элементы, изоляторы и редкие электрические приборы.", [produce("electrical-industry", ["electrical", "conductor", "telegraph"], 1.8, 0.88), consume("electrical-industry", ["copper", "glass", "chemical", "machine-parts"])]),
  specialty("fish-oil", "Вытапливание рыбьего жира", "Пищевая переработка", "Технический, ламповый и лекарственный рыбий жир.", [produce("fish-oil", ["fish-oil", "oil", "lamp-fuel"], 1.9, 0.84), consume("fish-oil", ["fish", "fuel", "barrel"])]),
  specialty("gem-mines", "Самоцветные копи", "Добыча", "Малые партии драгоценных и поделочных камней.", [produce("gem-mines", ["gem", "precious", "luxury"], 1.55, 0.9, 1.25), consume("gem-mines", ["tools", "fuel", "food"])]),
  specialty("geothermal", "Геотермальные промыслы", "Добыча", "Сера, тепло и минералы горячих разломов.", [produce("geothermal", ["sulfur", "chemical", "fuel", "mineral"], 1.7, 0.88, 1.2), consume("geothermal", ["tools", "metal"])]),
  specialty("humanitarian-depot", "Гуманитарный склад", "Кризис", "Защищённый, но маломощный канал пищи, лекарств и санитарных расходников.", [produce("humanitarian-depot", ["food", "edible", "medicine", "sanitation", "preserved-food"], 1.25, 0.92, 0.8)]),
  specialty("ironwood", "Промысел редкой древесины", "Редкое сырьё", "Заготовка и обработка редкой прочной древесины Кальдвельга.", [produce("ironwood", ["rare-wood", "wood"], 2.25, 0.78), consume("ironwood", ["tools", "food", "fuel"])]),
  specialty("marble", "Мраморные разработки", "Добыча", "Добыча, первичная разделка и художественная обработка мрамора.", [produce("marble", ["marble", "stone", "luxury"], 1.9, 0.84), consume("marble", ["tools", "fuel"])]),
  specialty("observatory", "Обсерватории и навигационные станции", "Наука", "Спрос на точные приборы, стекло, карты и бумагу.", [produce("observatory", ["paper", "writing", "technology"], 1.3, 0.95), consume("observatory", ["instrument", "glass", "paper", "electrical"])]),
  specialty("olive-groves", "Оливковые рощи", "Сельское хозяйство", "Масличные плоды для пищи, мыла и ламп.", [produce("olive-groves", ["olive", "organic", "oil"], 2, 0.84), consume("olive-groves", ["tools", "barrel"])]),
  specialty("olive-oil", "Маслобойни", "Пищевая переработка", "Пищевое, ламповое и мыловаренное масло.", [produce("olive-oil", ["olive-oil", "oil", "edible"], 1.8, 0.86), consume("olive-oil", ["olive", "glass", "barrel"])]),
  specialty("permit-market", "Лицензионный рынок", "Торговый режим", "Покупка возможна лишь через разрешённого фактора; ассортимент узок и дорог.", [adjust("permit-market", ["all"], 0.48, 1.28, 0.75)]),
  specialty("refugee-market", "Рынок беженцев", "Кризис", "Сильный спрос на дешёвую пищу, одежду, лекарства и временное жильё.", [consume("refugee-market", ["food", "edible", "cloth", "medicine", "construction"], 0.5, 1.32, 1.35)]),
  specialty("tea", "Чайные хозяйства", "Сельское хозяйство", "Чайный лист и сушёные смеси для внутреннего и внешнего рынка.", [produce("tea", ["tea"], 2, 0.84), consume("tea", ["paper", "wood", "tools"])]),
  specialty("telegraph", "Телеграфный узел", "Связь", "Распространённая сеть связи создаёт запас провода, реле и линейных инструментов.", [produce("telegraph", ["telegraph", "copper-wire"], 1.55, 0.91), consume("telegraph", ["copper", "glass", "electrical"])]),
  specialty("tsukami", "Плантации цуками", "Сельское хозяйство", "Волокно для дешёвой бумаги и ткани Сарройо.", [produce("tsukami", ["tsukami", "paper", "textile"], 2.25, 0.8), consume("tsukami", ["tools", "dye"])])
];

const specialtyAliases = {
  "coal-depot": "railway-junction", customs: "transshipment-port", dyes: "dyehouses", "fruit-district": "orchards",
  herbalism: "herb-gathering", hunting: "fur-trade", jewelers: "luxury-quarter", livestock: "livestock-market",
  "luxury-market": "luxury-quarter", "machine-tools": "machinery", mills: "mills-bakeries", monastery: "monastery-workshops",
  paper: "paper-parchment", peat: "peat-bogs", resins: "forestry", salvage: "salvage-yard", smithies: "forges",
  smuggling: "black-market", steelworks: "foundry-cluster", sulfur: "chemical-industry", textiles: "textile-district", "wool-market": "wool-center"
};

const countryLabels = Object.fromEntries(countries.map((row) => [row.id, row.label]));
const validSpecialtyIds = new Set([
  ...DEFAULT_MARKET_SPECIALTIES.map((row) => row.id),
  ...customSpecialties.map((row) => row.id)
]);
const validSizeIds = new Set(DEFAULT_MARKET_SIZE_PROFILES.map((row) => row.id));
const validConditionIds = new Set(["", ...DEFAULT_MARKET_CONDITIONS.map((row) => row.id)]);

const regions = AIR_ISLANDS_NODES.map(([id, label, countryId, marketMapX, marketMapY, marketSizeId, marketLandmassId, marketTransportModes, marketEnabled]) => {
  const meta = AIR_ISLANDS_LOCATION_META[id];
  if (!meta) throw new Error(`Missing AIR_ISLANDS_LOCATION_META for ${id}`);
  if (!validSizeIds.has(marketSizeId)) throw new Error(`Invalid marketSizeId ${marketSizeId} for ${id}`);
  if (!validConditionIds.has(meta.conditionId)) throw new Error(`Invalid marketConditionId ${meta.conditionId} for ${id}`);
  const marketSpecialtyIds = [...new Set(meta.specialties.map((specId) => specialtyAliases[specId] ?? specId))];
  for (const specId of marketSpecialtyIds) {
    if (!validSpecialtyIds.has(specId)) throw new Error(`Unknown specialtyId ${specId} for ${id}`);
  }
  return {
    id,
    value: id,
    label,
    aliases: [],
    countryId,
    countryLabel: countryLabels[countryId] ?? countryId,
    marketSizeId,
    marketSpecialtyIds,
    marketConditionId: meta.conditionId,
    marketTags: [countryId, ...marketSpecialtyIds],
    marketEnabled,
    marketLandmassId,
    marketAirshipOnly: marketTransportModes.length === 1 && marketTransportModes[0] === "airship",
    marketTransportModes,
    marketLinks: [],
    marketMapX,
    marketMapY,
    marketNotes: meta.notes,
    contentSource: NETWORK_SOURCE,
    contentVersion: CONTENT_VERSION
  };
});

const regionById = new Map(regions.map((row) => [row.value, row]));
for (const [fromId, toId, modes, ursCost, rawPathPoints = [], routeId = ""] of AIR_ISLANDS_ROUTES) {
  const from = regionById.get(fromId);
  const to = regionById.get(toId);
  if (!from || !to) throw new Error(`Invalid route endpoint: ${fromId} -> ${toId}`);
  for (const mode of modes) {
    if (!from.marketTransportModes.includes(mode) || !to.marketTransportModes.includes(mode)) {
      throw new Error(`Route ${fromId} -> ${toId} mode "${mode}" not enabled on both endpoints`);
    }
  }
  const pathPoints = rawPathPoints.map(([x, y]) => ({ x, y }));
  const polyline = [{ x: from.marketMapX, y: from.marketMapY }, ...pathPoints, { x: to.marketMapX, y: to.marketMapY }];
  let pixelLength = 0;
  for (let i = 1; i < polyline.length; i += 1) {
    pixelLength += Math.hypot(polyline[i].x - polyline[i - 1].x, polyline[i].y - polyline[i - 1].y);
  }
  const distanceKm = Math.max(1, Math.round(pixelLength * KM_PER_PIXEL));
  const link = {
    regionId: toId,
    ursCost,
    distanceKm,
    distanceMode: "scaled",
    pathPoints,
    modes,
    seasonalModifiers: {}
  };
  if (routeId) link.routeId = routeId;
  from.marketLinks.push(link);
}

const openCountries = Object.keys(countryMeta).filter((id) => id !== "royu-sageki");
const organizations = buildAirIslandsOrganizations(openCountries, { source: NETWORK_SOURCE, version: CONTENT_VERSION });
const libraryBanks = buildAirIslandsBanks({ source: LIBRARY_SOURCE, version: CONTENT_VERSION });
const networkBanks = buildAirIslandsBanks({ source: NETWORK_SOURCE, version: CONTENT_VERSION });
const bankValidationError = validateBankCatalog(networkBanks);
if (bankValidationError) throw new Error(`Invalid Air Islands banks: ${bankValidationError}`);

const routeMap = {
  background: "modules/fbl-skyhold/assets/maps/air-islands-world.jpg",
  backgroundOpacity: 0.78,
  worldWidth: 5000,
  worldHeight: 2750,
  centerX: 2500,
  centerY: 1375,
  zoom: 0.32,
  nodeMode: "compact",
  kmPerPixel: KM_PER_PIXEL,
  calibration: { pointA: { x: 3670, y: 2678 }, pointB: { x: 4544, y: 2678 }, distanceKm: 600 },
  contentSource: NETWORK_SOURCE,
  contentVersion: CONTENT_VERSION
};

const obsoleteRegionIds = ["sirosten", "izuaver", "pai-orgul", "lezhnizem", "dihtbeir", "tiribor", "yaknizem", "horslia-ontakva", "fletchenrand", "sangren", "novand", "kaldvelg", "naerder", "boltrask", "sarroyo", "royu-sageki", "royu-mideki", "kald-prize-port"];
const retire = [
  { kind: "market.countries", id: "pai-orgul", sources: [LIBRARY_SOURCE, "fbl-skyhold.air-islands-material-market-library"] },
  ...obsoleteRegionIds.map((id) => ({ kind: "regions", id, sources: [NETWORK_SOURCE] })),
  { kind: "market.organizations", id: "elbow-guilds", sources: [NETWORK_SOURCE] }
];

const marketSettings = createDefaultMarketEconomy().settings;
marketSettings.handlingLoadCopper = library.content.marketEconomy?.settings?.handlingLoadCopper ?? marketSettings.handlingLoadCopper;
const withSharedMetadata = (row) => ({ ...row, contentSource: LIBRARY_SOURCE, contentVersion: CONTENT_VERSION });
const sharedRaces = createDefaultRacesCatalog().map(withSharedMetadata);
const sharedConditions = DEFAULT_MARKET_CONDITIONS.map(withSharedMetadata);
const sharedSpecialties = [
  ...DEFAULT_MARKET_SPECIALTIES.filter((row) => !customSpecialties.some((specialty) => specialty.id === row.id)),
  ...customSpecialties
].map((row) => ({ ...withSharedMetadata(row), offers: (row.offers ?? []).map((offer) => canonicalizeMarketOffer(offer)) }));
const sharedSizeProfiles = DEFAULT_MARKET_SIZE_PROFILES.map(withSharedMetadata);

const totalLinks = regions.reduce((sum, row) => sum + row.marketLinks.length, 0);

library.id = "air-islands-materials-and-country-markets";
library.name = "Воздушные Острова: материалы и рынки 882 П.П.";
library.description = `Полный редактируемый каталог: ${library.content.resources.length} материалов, ${sharedRaces.length} рас мира, профили ${countries.length} государств (экономика и демография) и ${libraryBanks.length} банков. Пай Оргул исключён.`;
library.version = CONTENT_VERSION;
library.content.resources = library.content.resources;
library.content.races = sharedRaces;
library.content.banks = libraryBanks;
library.content.marketEconomy = {
  settings: marketSettings,
  baseOffers: preparedBaseOffers,
  countries,
  conditions: sharedConditions,
  specialties: sharedSpecialties,
  sizeProfiles: sharedSizeProfiles,
  organizations: []
};
library.content.retire = retire.filter((row) => row.kind === "market.countries");

const network = {
  ...previousNetwork,
  id: "air-islands-trade-network-template",
  name: "Воздушные Острова: торговая сеть 882 П.П.",
  description: `Чистая установка мира 882 года: ${sharedRaces.length} рас, ${countries.length} государств с экономикой и демографией, ${regions.length} рынков-локаций со ${totalLinks} торговыми маршрутами, ${organizations.length} организаций и ${networkBanks.length} банков.`,
  version: CONTENT_VERSION,
  install: { replaceMarket: true, replaceResources: true, overwriteResources: true, replaceRaces: true, replaceBanks: true },
  content: {
    ...previousNetwork.content,
    buildings: previousNetwork.content.buildings.map(({ marketAccessLevel, ...building }) => ({
      ...building, workersMin: 0, labor: { version: 2, capacityQd: building.id === "sky-dock" ? 18 : 0 },
      production: { version: 2, operations: [] }
    })),
    resources: library.content.resources,
    races: sharedRaces,
    banks: networkBanks,
    regions,
    marketRouteMap: routeMap,
    marketEconomy: {
      settings: marketSettings,
      baseOffers: preparedBaseOffers,
      countries,
      conditions: sharedConditions,
      organizations,
      specialties: sharedSpecialties,
      sizeProfiles: sharedSizeProfiles
    },
    retire: []
  }
};

const updatedLibrary = `${JSON.stringify(library, null, 2)}\n`;
if (JSON.stringify(library) !== JSON.stringify(JSON.parse(readFileSync(libraryPath, "utf8")))) {
  writeFileSync(libraryPath, updatedLibrary, "utf8");
}
writeFileSync(networkPath, `${JSON.stringify(network, null, 2)}\n`, "utf8");
console.log(`Built ${library.content.resources.length} resources, ${preparedBaseOffers.length} base offers, ${countries.length} countries, ${regions.length} locations, ${totalLinks} routes, ${sharedSpecialties.length} specialties, ${organizations.length} organizations and ${networkBanks.length} banks.`);
