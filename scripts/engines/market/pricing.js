import { economyDayIndex } from "../../core/economy-calendar.js";

const KIND_LABELS = {
  material: "Материалы",
  resource: "Ресурсы",
  consumable: "Расходники"
};

export const MARKET_EXPRESS_SURCHARGE_RATE = 0.2;
export const MARKET_EXPRESS_ETA_FACTOR = 0.7;
export const MARKET_STANDARD_ETA_FACTOR = 1.25;
export const MARKET_CHARTER_ETA_FACTOR = 0.85;

export const MARKET_DELIVERY_SERVICES = Object.freeze({
  standard: Object.freeze({ id: "standard", label: "Попутный груз", capacityFactor: 0.2, etaFactor: MARKET_STANDARD_ETA_FACTOR, intervalFactor: 0.25, fullFixedFare: false, operatingLegFactor: 1, surchargeRate: 0 }),
  express: Object.freeze({ id: "express", label: "Ускоренная доставка", capacityFactor: 0.1, etaFactor: MARKET_EXPRESS_ETA_FACTOR, intervalFactor: 0.1, fullFixedFare: false, operatingLegFactor: 1, surchargeRate: MARKET_EXPRESS_SURCHARGE_RATE }),
  charter: Object.freeze({ id: "charter", label: "Выделенный рейс", capacityFactor: 1, etaFactor: MARKET_CHARTER_ETA_FACTOR, intervalFactor: 0.1, fullFixedFare: true, operatingLegFactor: 2, surchargeRate: 0 })
});

const FREIGHT_TRANSPORT_FACTORS = Object.freeze({
  rail: 0.8,
  caravan: 1,
  airship: 1.15,
  multimodal: 1.1
});
export const marketTransportFreightFactor = (mode) => FREIGHT_TRANSPORT_FACTORS[String(mode ?? "")] ?? 1;

function finiteNumber(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function optionalFinite(value) {
  if (value === undefined || value === null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function resolveMarketOfferEconomics(offer = {}, resource = {}) {
  const sourceType = offer.sourceType === "item" ? "item" : "resource";
  const explicitPrice = Object.hasOwn(offer, "priceOverrideCopper")
    ? optionalFinite(offer.priceOverrideCopper)
    : optionalFinite(offer.basePriceCopper);
  const canonicalPrice = sourceType === "item" ? 0 : (optionalFinite(resource.basePriceCopper) ?? 0);
  const priceFactor = Math.max(0, optionalFinite(offer.priceFactor) ?? 1);
  const basePriceCopper = Math.max(1, Math.round((explicitPrice ?? canonicalPrice) * priceFactor));
  const legacyLoad = (optionalFinite(offer.load) === null ? null : optionalFinite(offer.load) * 4)
    ?? (optionalFinite(offer.weight) === null ? null : optionalFinite(offer.weight) * 4);
  const explicitLoadPoints = Object.hasOwn(offer, "loadOverridePoints")
    ? optionalFinite(offer.loadOverridePoints)
    : legacyLoad;
  const canonicalLoadPoints = sourceType === "item"
    ? 4
    : (optionalFinite(resource.loadPoints) ?? (resource.isMoney ? 0 : 4));
  const loadPoints = Math.max(0, Math.round(sourceType === "item" ? (explicitLoadPoints ?? canonicalLoadPoints) : canonicalLoadPoints));
  return {
    ...offer,
    basePriceCopper,
    loadPoints,
    load: loadPoints / 4,
    economicsResolved: true,
    priceSource: explicitPrice === null ? (sourceType === "item" ? "item-default" : "resource") : "offer-override",
    loadSource: sourceType !== "item" ? "resource" : (explicitLoadPoints === null ? "item-default" : "offer-override")
  };
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function marketSeed(value = "") {
  let hash = 2166136261;
  for (const char of String(value ?? "")) {
    hash ^= char.codePointAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function marketRandomUnit(seed = "") {
  let value = marketSeed(seed) || 1;
  value ^= value << 13;
  value ^= value >>> 17;
  value ^= value << 5;
  return (value >>> 0) / 4294967295;
}

export function marketLocationText(holding = {}) {
  return String(holding?.overview?.region ?? "").trim() || "Регион не указан";
}

export function resolveMarketLocation(holding = {}, profiles = []) {
  const haystack = marketLocationText(holding).toLocaleLowerCase("ru");
  const rows = Array.isArray(profiles) ? profiles : [];
  return rows.find((profile) => (profile.match ?? []).some((token) => haystack.includes(String(token).toLocaleLowerCase("ru"))))
    ?? rows.find((profile) => profile.id === "standard")
    ?? rows[rows.length - 1]
    ?? { id: "standard", label: "Обычный маршрут", priceFactor: 1, availabilityFactor: 1, deliveryFlatCopper: 8, deliverySubtotalRate: 0.02, deliveryLoadCopper: 1, deliveryQdFactor: 1, categoryFactors: {} };
}

export function marketQuotePeriodKey(holding = {}, { now = new Date(), quotePeriodDays = 10 } = {}) {
  const periodDays = Math.max(1, Math.floor(finiteNumber(quotePeriodDays, 10)));
  const gameDay = economyDayIndex(holding);
  if (gameDay !== null) return `game:${Math.floor(gameDay / periodDays)}:${periodDays}`;
  const calendaria = String(holding?.gm?.calendaria?.lastDateKey ?? holding?.gm?.calendaria?.lastDateText ?? "").trim();
  if (calendaria) return `calendaria:${calendaria}`;
  const period = String(holding?.overview?.period ?? "").trim();
  if (period) return `holding:${period}`;
  const day = Math.floor(new Date(now).getTime() / 86400000);
  return `utc:${Math.floor(day / Math.max(1, Math.floor(finiteNumber(quotePeriodDays, 10))))}`;
}

function quoteOffer(offer, { location, quoteKey, resource, logistics = {} } = {}) {
  const volatility = clamp(finiteNumber(offer.volatility, 0.2), 0, 0.8);
  const movement = 1 + ((marketRandomUnit(`${quoteKey}|${location.id}|${offer.id}|price`) * 2) - 1) * volatility;
  const categoryFactor = finiteNumber(location?.categoryFactors?.[offer.kind], 1);
  const unitPriceCopper = Math.max(1, Math.round(finiteNumber(offer.basePriceCopper, 1) * finiteNumber(location.priceFactor, 1) * finiteNumber(logistics.priceFactor, 1) * categoryFactor * movement));
  const stockMovement = 0.65 + marketRandomUnit(`${quoteKey}|${location.id}|${offer.id}|stock`) * 0.7;
  const stock = Math.max(0, Math.floor(finiteNumber(offer.baseStock, 0) * finiteNumber(location.availabilityFactor, 1) * finiteNumber(logistics.stockFactor, 1) * stockMovement));
  return {
    ...offer,
    configuredName: String(offer.name ?? "").trim(),
    configuredImg: String(offer.img ?? "").trim(),
    name: String(offer.name ?? "").trim() || String(resource?.label ?? offer.resourceId ?? "Товар"),
    unit: "ед.",
    icon: String(offer.icon ?? "").trim() || String(resource?.icon ?? "fa-solid fa-box"),
    img: String(offer.img ?? "").trim() || String(resource?.img ?? ""),
    kindLabel: KIND_LABELS[offer.kind] ?? "Товары",
    unitPriceCopper,
    stock,
    movementPercent: Math.round((movement - 1) * 100),
    movementClass: movement > 1.015 ? "up" : (movement < 0.985 ? "down" : "stable")
  };
}

function quoteOutboundOffer(offer, { location, quoteKey, resource, logistics = {}, inboundPriceCopper = 0 } = {}) {
  const volatility = clamp(finiteNumber(offer.volatility, 0.2), 0, 0.8);
  const movement = 1 + ((marketRandomUnit(`${quoteKey}|${location.id}|${offer.id}|outbound-price`) * 2) - 1) * volatility;
  const categoryFactor = finiteNumber(location?.categoryFactors?.[offer.kind], 1);
  const directionalPriceFactor = finiteNumber(logistics.outboundPriceFactor, finiteNumber(logistics.priceFactor, 1));
  let unitPriceCopper = Math.max(1, Math.round(finiteNumber(offer.basePriceCopper, 1) * finiteNumber(location.priceFactor, 1) * directionalPriceFactor * categoryFactor * movement));
  if (logistics.sameRegion && finiteNumber(inboundPriceCopper, 0) > 0) unitPriceCopper = Math.min(unitPriceCopper, Math.floor(finiteNumber(inboundPriceCopper, 1)));
  const demandMovement = 0.65 + marketRandomUnit(`${quoteKey}|${location.id}|${offer.id}|outbound-demand`) * 0.7;
  const demand = Math.max(0, Math.floor(finiteNumber(offer.baseDemand, 0) * finiteNumber(location.demandFactor, 1) * finiteNumber(logistics.demandFactor, 1) * demandMovement));
  return {
    ...offer,
    configuredName: String(offer.name ?? "").trim(),
    configuredImg: String(offer.img ?? "").trim(),
    name: String(offer.name ?? "").trim() || String(resource?.label ?? offer.resourceId ?? "Товар"),
    unit: "ед.",
    icon: String(offer.icon ?? "").trim() || String(resource?.icon ?? "fa-solid fa-box"),
    img: String(offer.img ?? "").trim() || String(resource?.img ?? ""),
    kindLabel: KIND_LABELS[offer.kind] ?? "Товары",
    unitPriceCopper,
    demand,
    movementPercent: Math.round((movement - 1) * 100),
    movementClass: movement > 1.015 ? "up" : (movement < 0.985 ? "down" : "stable")
  };
}

export function prepareMarketQuote({ holding = {}, market = {}, resources = [], location: locationOverride = null, logistics = null, offerAccessCost = null } = {}) {
  const location = locationOverride ?? resolveMarketLocation(holding, market.locationProfiles);
  const quoteKey = marketQuotePeriodKey(holding, { quotePeriodDays: market.quotePeriodDays });
  const marketQuoteKey = `${quoteKey}|market:${String(market.id ?? "external-market")}`;
  const resourceById = new Map((resources ?? []).map((row) => [String(row.id ?? row.resourceId ?? ""), row]));
  const routeAccessCost = Math.max(0, Math.floor(finiteNumber(offerAccessCost ?? logistics?.routeAccessLevel ?? logistics?.routeAccessCost, finiteNumber(logistics?.hops, 0))));
  const accessLevel = Math.max(0, Math.floor(finiteNumber(logistics?.accessLevel, 0)));
  const enforceAccess = Boolean(logistics && Object.hasOwn(logistics, "accessLevel"));
  const activeOffers = (market.offers ?? []).filter((offer) => offer?.active !== false);
  const accessibleOffers = activeOffers.map((offer) => {
    const resource = resourceById.get(String(offer.resourceId ?? ""));
    const effectiveOffer = offer.economicsResolved ? offer : resolveMarketOfferEconomics(offer, resource ?? {});
    const accessDifficulty = Math.max(0, Math.floor(finiteNumber(effectiveOffer.accessDifficulty, 0)), Math.floor(finiteNumber(resource?.marketAccessDifficulty, 0)));
    const requiredUrs = routeAccessCost + accessDifficulty;
    return { offer: { ...effectiveOffer, accessDifficulty, requiredUrs }, resource, requiredUrs };
  }).filter((row) => !enforceAccess || row.requiredUrs <= accessLevel);
  const offers = accessibleOffers.map(({ offer, resource }) => quoteOffer(offer, {
    holding,
    location,
    quoteKey: marketQuoteKey,
    resource,
    logistics: logistics ?? {}
  }));
  const deliveryMode = String(market.deliveryMode ?? "instant") === "scheduled" ? "scheduled" : "instant";
  const deliveryBaseQd = finiteNumber(market.baseDeliveryQd, 2) * Math.max(0.1, finiteNumber(location.deliveryQdFactor, 1));
  const deliveryQd = deliveryMode === "scheduled"
    ? Math.max(1, Math.ceil(deliveryBaseQd + Math.max(0, finiteNumber(logistics?.travelQd, 0))))
    : 0;
  return { marketId: String(market.id ?? "external-market"), marketLabel: String(market.label ?? "Внешний рынок"), quoteKey, location, locationText: marketLocationText(holding), deliveryMode, deliveryBaseQd, deliveryQd, logistics: logistics ?? null, offers, hiddenOfferCount: Math.max(0, activeOffers.length - accessibleOffers.length) };
}

export function prepareMarketOutboundQuote({ holding = {}, market = {}, resources = [], location: locationOverride = null, logistics = null, inboundOffers = [] } = {}) {
  const location = locationOverride ?? resolveMarketLocation(holding, market.locationProfiles);
  const quoteKey = marketQuotePeriodKey(holding, { quotePeriodDays: market.quotePeriodDays });
  const marketQuoteKey = `${quoteKey}|market:${String(market.id ?? "external-market")}`;
  const resourceById = new Map((resources ?? []).map((row) => [String(row.id ?? row.resourceId ?? ""), row]));
  const inboundPriceByResource = new Map();
  for (const offer of inboundOffers ?? []) {
    const resourceId = String(offer?.resourceId ?? "");
    const price = Math.max(0, Math.floor(finiteNumber(offer?.unitPriceCopper, 0)));
    if (!resourceId || !price) continue;
    const current = inboundPriceByResource.get(resourceId);
    if (!current || price < current) inboundPriceByResource.set(resourceId, price);
  }
  const routeAccessCost = Math.max(0, Math.floor(finiteNumber(logistics?.routeAccessLevel ?? logistics?.routeAccessCost, finiteNumber(logistics?.hops, 0))));
  const accessLevel = Math.max(0, Math.floor(finiteNumber(logistics?.accessLevel, 0)));
  const enforceAccess = Boolean(logistics && Object.hasOwn(logistics, "accessLevel"));
  const activeOffers = (market.outboundOffers ?? []).filter((offer) => offer?.active !== false && offer?.sourceType !== "item");
  const accessibleOffers = activeOffers.map((offer) => {
    const resource = resourceById.get(String(offer.resourceId ?? ""));
    const effectiveOffer = offer.economicsResolved ? offer : resolveMarketOfferEconomics(offer, resource ?? {});
    const accessDifficulty = Math.max(0, Math.floor(finiteNumber(effectiveOffer.accessDifficulty, 0)), Math.floor(finiteNumber(resource?.marketAccessDifficulty, 0)));
    const requiredUrs = routeAccessCost + accessDifficulty;
    return { offer: { ...effectiveOffer, accessDifficulty, requiredUrs }, resource, requiredUrs };
  }).filter((row) => !enforceAccess || row.requiredUrs <= accessLevel);
  const offers = accessibleOffers.map(({ offer, resource }) => quoteOutboundOffer(offer, {
    holding,
    location,
    quoteKey: marketQuoteKey,
    resource,
    logistics: logistics ?? {},
    inboundPriceCopper: inboundPriceByResource.get(String(offer.resourceId ?? "")) ?? 0
  }));
  return {
    marketId: String(market.id ?? "external-market"),
    marketLabel: String(market.label ?? "Внешний рынок"),
    quoteKey,
    location,
    locationText: marketLocationText(holding),
    logistics: logistics ?? null,
    offers,
    hiddenOfferCount: Math.max(0, activeOffers.length - accessibleOffers.length)
  };
}

/**
 * Select available goods and their value without choosing transport or mutating stock.
 */
export function selectMarketPurchaseCargo({ quote = {}, quantities = {}, targetRoomId = "outdoors" } = {}) {
  const lines = [];
  let subtotalCopper = 0, totalLoad = 0;
  for (const offer of quote.offers ?? []) {
    const requested = Math.max(0, Math.floor(finiteNumber(quantities?.[offer.id], 0)));
    const qty = Math.min(requested, Math.max(0, Math.floor(finiteNumber(offer.stock, 0))));
    if (!qty) continue;
    const lineCopper = qty * Math.max(1, Math.floor(finiteNumber(offer.unitPriceCopper, 1)));
    subtotalCopper += lineCopper;
    totalLoad += qty * Math.max(0, finiteNumber(offer.load, 1));
    lines.push({ ...offer, qty, lineCopper, targetRoomId: String(targetRoomId || "outdoors") });
  }
  return { lines, subtotalCopper, totalLoad };
}
