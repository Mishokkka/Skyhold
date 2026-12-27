import { makeId } from "../../data/utils.js";
import { resourceBasePriceCopper, resourceLoadPoints } from "../../core/resources.js";

export const VISIBILITY_OPTIONS = [
  { value: "public", label: "Игрокам и GM" },
  { value: "gm", label: "Только GM" }
];
const KIND_OPTIONS = [
  { value: "material", label: "Материал" },
  { value: "resource", label: "Ресурс" },
  { value: "consumable", label: "Расходник" }
];
export const UBIQUITY_OPTIONS = [
  { value: "essential", label: "Повсеместный" },
  { value: "common", label: "Обычный" },
  { value: "ordinary", label: "Развитый рынок" },
  { value: "specialized", label: "Крупный рынок" },
  { value: "restricted", label: "Мировой узел / особый" }
];
const RULE_MODE_OPTIONS = [
  { value: "produce", label: "Производит: больше и дешевле" },
  { value: "consume", label: "Потребляет: меньше и дороже" },
  { value: "adjust", label: "Ручная корректировка" },
  { value: "restrict", label: "Исключает из ассортимента" }
];
export function selectedOptions(options, value) {
  return options.map((row) => ({ ...row, selected: row.value === String(value ?? "") }));
}

export function textList(value) {
  return (Array.isArray(value) ? value : String(value ?? "").split(","))
    .map((row) => String(row ?? "").trim())
    .filter(Boolean);
}

export function prepareOffer(offer = {}, resourcesById = new Map()) {
  const resource = resourcesById.get(String(offer.resourceId ?? "")) ?? {};
  const displayName = String(offer.name ?? "").trim() || String(resource.label ?? offer.resourceId ?? "Товар");
  const isItemOffer = offer.sourceType === "item";
  const canonicalPriceCopper = isItemOffer ? null : resourceBasePriceCopper(resource, offer.resourceId);
  const canonicalLoadPoints = isItemOffer ? null : resourceLoadPoints(resource, offer.resourceId);
  const hasPriceOverride = offer.priceOverrideCopper !== null && offer.priceOverrideCopper !== undefined && offer.priceOverrideCopper !== "";
  const hasLoadOverride = isItemOffer && offer.loadOverridePoints !== null && offer.loadOverridePoints !== undefined && offer.loadOverridePoints !== "";
  const priceFactor = Number(offer.priceFactor) > 0 ? Number(offer.priceFactor) : 1;
  const effectivePriceCopper = Math.max(1, Math.round((hasPriceOverride ? Number(offer.priceOverrideCopper) : Number(canonicalPriceCopper)) * priceFactor) || 1);
  const effectiveLoadPoints = Math.max(0, Math.round(hasLoadOverride ? Number(offer.loadOverridePoints) : Number(canonicalLoadPoints)) || 0);
  return {
    ...offer,
    displayName,
    displayIcon: String(offer.icon ?? "").trim() || String(resource.icon ?? "fa-solid fa-box"),
    tagsText: (offer.tags ?? []).join(", "),
    searchText: `${displayName} ${offer.id ?? ""} ${offer.resourceId ?? ""} ${offer.kind ?? ""} ${offer.ubiquity ?? ""} ${(offer.tags ?? []).join(" ")}`.toLocaleLowerCase("ru"),
    kindOptions: selectedOptions(KIND_OPTIONS, offer.kind),
    ubiquityOptions: selectedOptions(UBIQUITY_OPTIONS, offer.ubiquity),
    visibilityOptions: selectedOptions(VISIBILITY_OPTIONS, offer.visibility),
    isItemOffer,
    isResourceOffer: !isItemOffer,
    hasPriceOverride,
    hasLoadOverride,
    priceOverrideValue: hasPriceOverride ? offer.priceOverrideCopper : "",
    loadOverrideValue: hasLoadOverride ? offer.loadOverridePoints : "",
    canonicalPriceCopper,
    canonicalLoadPoints,
    canonicalLoadText: canonicalLoadPoints === null ? "—" : `${canonicalLoadPoints} п. (${canonicalLoadPoints / 4} нагрузки)`,
    effectivePriceCopper,
    effectiveLoadPoints,
    effectiveLoadText: `${effectiveLoadPoints} п. (${effectiveLoadPoints / 4} нагрузки)`
  };
}

export function prepareRule(rule = {}) {
  return {
    ...rule,
    targetTagsText: (rule.targetTags ?? []).join(", "),
    resourceIdsText: (rule.resourceIds ?? []).join(", "),
    modeOptions: selectedOptions(RULE_MODE_OPTIONS, rule.mode)
  };
}

export function defaultOffer(id = makeId("offer", 12)) {
  return {
    id,
    active: true,
    visibility: "public",
    sourceType: "resource",
    resourceId: "custom",
    name: "Новый товар",
    unit: "ед.",
    icon: "fa-solid fa-box",
    img: "",
    kind: "material",
    ubiquity: "common",
    forceAvailable: false,
    priceFactor: 1,
    priceOverrideCopper: null,
    loadOverridePoints: null,
    volatility: 0.2,
    baseStock: 10,
    accessDifficulty: 0,
    origin: "",
    tags: []
  };
}

export function defaultRule(id = makeId("rule", 12)) {
  return { id, label: "Новое правило", active: true, mode: "adjust", targetTags: [], resourceIds: [], stockFactor: 1, priceFactor: 1, volatilityFactor: 1, notes: "" };
}
export function setOfferResource(offer, resource) {
  const wasItemOffer = offer.sourceType === "item";
  offer.sourceType = "resource";
  offer.resourceId = String(resource.id ?? "custom");
  if (wasItemOffer) {
    offer.priceOverrideCopper = null;
    offer.loadOverridePoints = null;
    delete offer.basePriceCopper;
    delete offer.load;
  }
  if (!String(offer.name ?? "").trim() || offer.name === "Новый товар") offer.name = String(resource.label ?? "");
  offer.icon = String(resource.icon ?? offer.icon ?? "fa-solid fa-box");
  offer.img = String(resource.img ?? offer.img ?? "");
  offer.unit = "ед.";
  return true;
}
