import { normalizeEventRegionOptions } from "../../data/random-events.js";
import { COUNTRY_ARRIVAL_KEYS, marketConditionStatusTone, normalizeMarketEconomy } from "../../data/market/economy.js";
import { marketDirectionalFactors } from "../../engines/market/logistics.js";
import { composeMarketLocation, marketLocationFactors, resolveEffectiveMarketCondition } from "../../engines/market/composition.js";
import { allResourceDefs } from "../../core/resources.js";
import { formatCopperCurrencyCompact } from "../../core/currency.js";
import { CULTURE_NAMES } from "../../generators/name-pools.js";
import { collectFaithSuggestions, computeCountryDemographics, resolveHoldingCountryContext } from "../../engines/demographics/resolver.js";
import { regionCatalogGroups } from "./region-catalog-order.js";
import { formatFaithBars, formatFaiths, weightGroup } from "./demographic-fields.js";
import { prepareOffer, prepareRule, selectedOptions, UBIQUITY_OPTIONS, VISIBILITY_OPTIONS } from "./market-editor-fields.js";

const SPECIALTY_ICONS = {
  "Сельское хозяйство": "fa-wheat-awn",
  "Промыслы": "fa-fish",
  "Добыча": "fa-gem",
  "Пищевая переработка": "fa-bread-slice",
  "Промышленность": "fa-industry",
  "Кораблестроение": "fa-ship",
  "Логистика": "fa-route",
  "Город и институты": "fa-building-columns",
  "Торговый режим": "fa-scale-balanced"
};

export const MARKET_TRANSPORT_MODES = [
  { value: "caravan", label: "Караван", icon: "fa-solid fa-cart-flatbed" },
  { value: "rail", label: "Железная дорога", icon: "fa-solid fa-train" },
  { value: "airship", label: "Воздушный корабль", icon: "fa-solid fa-ship" }
];

const TAB_META = [
  { key: "general", label: "Общее", hint: "состояние и режим", icon: "fa-solid fa-flag" },
  { key: "economy", label: "Экономика", hint: "правила и рынок", icon: "fa-solid fa-scale-balanced" },
  { key: "locations", label: "Локации", hint: "рынки страны", icon: "fa-solid fa-map-location-dot" },
  { key: "population", label: "Население", hint: "расы и веры", icon: "fa-solid fa-people-group" },
  { key: "arrivals", label: "Прибытия", hint: "доли и архетипы", icon: "fa-solid fa-person-walking-luggage" }
];

const TAB_KEYS = new Set(TAB_META.map((row) => row.key));
const REGIME_SUGGESTIONS = ["open", "regulated-open", "licensed", "restricted", "closed"];
const ARCHETYPES = {
  settlers: { label: "Поселенцы", icon: "fa-solid fa-house-user" },
  workers: { label: "Рабочие", icon: "fa-solid fa-hammer" },
  refugees: { label: "Беженцы", icon: "fa-solid fa-person-walking" },
  specialists: { label: "Специалисты", icon: "fa-solid fa-compass-drafting" },
  crew: { label: "Экипаж", icon: "fa-solid fa-anchor" }
};

export const presets = [
  { label: "Сбалансированный", weights: [30, 25, 15, 15, 15] },
  { label: "Торговый узел", weights: [15, 35, 5, 30, 15] },
  { label: "Прифронтовой", weights: [10, 15, 60, 10, 5] },
  { label: "Воздушная гавань", weights: [10, 20, 5, 20, 45] }
];

function regionCatalogRows(regionOptions = [], economySource = null, selectedId = "") {
  const normalizedRegions = normalizeEventRegionOptions(regionOptions, { fallback: false });
  const economy = economySource;
  const countriesById = new Map(economy.countries.map((row) => [row.id, row]));
  const sizesById = new Map(economy.sizeProfiles.map((row) => [row.id, row]));
  const conditionsById = new Map(economy.conditions.map((row) => [row.id, row]));
  const specialtiesById = new Map(economy.specialties.map((row) => [row.id, row]));
  return normalizedRegions.map((option, index) => {
    const country = countriesById.get(option.countryId) ?? null;
    const countryCondition = conditionsById.get(country?.conditionId) ?? conditionsById.get("stable") ?? null;
    const explicitCondition = option.marketConditionId ? (conditionsById.get(option.marketConditionId) ?? null) : null;
    const { condition } = resolveEffectiveMarketCondition(option, country ?? {}, economy);
    const inheritConditionLabel = countryCondition ? `— как у страны (${countryCondition.label})` : "— как у страны";
    const size = sizesById.get(option.marketSizeId) ?? null;
    const specialtyIds = new Set(option.marketSpecialtyIds ?? []);
    const specialtyLabels = [...specialtyIds].map((id) => specialtiesById.get(id)?.label).filter(Boolean);
    const modes = new Set(option.marketTransportModes ?? []);
    return {
      ...option,
      _index: index,
      selected: String(option.value) === String(selectedId),
      aliasesText: Array.isArray(option.aliases) ? option.aliases.join(", ") : String(option.aliases ?? ""),
      marketTagsText: Array.isArray(option.marketTags) ? option.marketTags.join(", ") : "",
      countryLabel: country?.label ?? "Государство не назначено",
      countryOptions: [
        ...(!country ? [{ value: option.countryId, label: "Государство не назначено", selected: true }] : []),
        ...economy.countries.map((row) => ({ value: row.id, label: row.label, selected: row.id === option.countryId }))
      ],
      marketSizeLabel: size?.label ?? "Размер не найден",
      marketSizeOptions: economy.sizeProfiles.filter((row) => row.active !== false).map((row) => ({ value: row.id, label: row.label, selected: row.id === option.marketSizeId })),
      marketConditionLabel: explicitCondition ? explicitCondition.label : `${countryCondition?.label ?? "Стабильно"} (страна)`,
      marketConditionTone: marketConditionStatusTone(condition?.id),
      marketConditionOptions: [
        { value: "", label: inheritConditionLabel, selected: !option.marketConditionId },
        ...economy.conditions
          .filter((row) => row.active !== false || row.id === option.marketConditionId)
          .map((row) => ({ value: row.id, label: row.active === false ? `${row.label} (откл.)` : row.label, selected: row.id === option.marketConditionId }))
      ],
      marketSpecialtyOptions: economy.specialties.filter((row) => row.active !== false).map((row) => ({ ...row, selected: specialtyIds.has(row.id) })),
      marketSpecialtyLabels: specialtyLabels,
      marketSpecialtyText: specialtyLabels.join(" · ") || "Без специализации",
      marketSpecialtyCount: specialtyLabels.length,
      marketLinkCount: Array.isArray(option.marketLinks) ? option.marketLinks.length : 0,
      marketTransportOptions: MARKET_TRANSPORT_MODES.map((row) => ({ ...row, selected: modes.has(row.value) })),
      searchText: [option.value, option.label, option.catalogFolder, country?.label, size?.label, condition?.label, ...specialtyLabels, ...(option.aliases ?? [])].filter(Boolean).join(" ").toLocaleLowerCase("ru")
    };
  });
}

function locationContext(data, economy, state, country) {
  const allLocations = state.allLocations || !country;
  const locations = data.catalog.eventRegions ?? [];
  const visible = locations.filter((row) => allLocations || row.countryId === country.id);
  const regionId = visible.find((row) => row.value === state.regionId)?.value ?? visible[0]?.value ?? "";
  const rows = regionCatalogRows(visible, economy, regionId);
  const selectedRegion = rows.find((row) => row.selected) ?? null;
  if (selectedRegion) {
    const groups = new Map();
    for (const row of selectedRegion.marketSpecialtyOptions) {
      const category = row.category || "Прочее";
      if (!groups.has(category)) groups.set(category, { label: category, key: `region-specialties:${category}`, rows: [] });
      groups.get(category).rows.push({ ...row, icon: `fa-solid ${SPECIALTY_ICONS[category] ?? "fa-industry"}` });
    }
    selectedRegion.marketSpecialtyGroups = [...groups.values()];
  }
  return {
    allLocations,
    regionId,
    rows,
    groups: regionCatalogGroups(rows),
    folderListId: `${state.id ?? "region-catalog"}-folders`,
    folders: [...new Set(locations.map((row) => row.catalogFolder).filter(Boolean))],
    selectedRegion,
    search: state.search,
    specialtySearch: state.specialtySearch,
    hasRows: rows.length > 0,
    section: {
      overview: state.activeSection === "overview",
      economy: state.activeSection === "economy",
      logistics: state.activeSection === "logistics"
    }
  };
}

function economyContext(data, economy, country, state) {
  const resources = allResourceDefs({ catalogRows: data.catalog.resources });
  const byId = new Map(resources.map((row) => [row.id, row]));
  const locations = data.catalog.eventRegions ?? [];
  const local = locations.filter((row) => row.countryId === country.id);
  const location = local.find((row) => row.value === state.previewId) ?? local[0];
  const market = location && composeMarketLocation({ location, economy, resources, locations, normalizedEconomy: true });
  const factors = location ? marketDirectionalFactors(marketLocationFactors(location, economy, locations, { normalizedEconomy: true })) : null;
  const inbound = new Map(market?.offers.map((offer) => [offer.id, offer]));
  const outbound = new Map(market?.outboundOffers.map((offer) => [offer.id, offer]));
  const previewRows = [...new Set([...inbound.keys(), ...outbound.keys()])].map((id) => {
    const sale = inbound.get(id);
    const purchase = outbound.get(id);
    const offer = sale ?? purchase;
    const price = sale && factors ? Math.max(1, Math.round(sale.basePriceCopper * factors.priceFactor)) : null;
    const stock = sale && factors ? Math.floor(sale.baseStock * factors.stockFactor) : 0;
    const demand = purchase && factors ? Math.floor(purchase.baseDemand * factors.demandFactor) : 0;
    return {
      resourceId: offer.resourceId,
      label: offer.name || byId.get(offer.resourceId)?.label || id,
      mode: UBIQUITY_OPTIONS.find((row) => row.value === offer.ubiquity)?.label ?? offer.ubiquity,
      accessDifficulty: offer.accessDifficulty,
      price: price ?? "—",
      priceText: price ? formatCopperCurrencyCompact(price) : "—",
      priceTitle: price ? `${price} ММ` : "Только скупка",
      stock,
      demand
    };
  }).sort((a, b) => a.label.localeCompare(b.label, "ru"));
  const roles = [
    { key: "merchant", label: "Продавец", icon: "fa-solid fa-store" },
    { key: "buyer", label: "Покупатель", icon: "fa-solid fa-basket-shopping" },
    { key: "carrier", label: "Перевозчик", icon: "fa-solid fa-truck-fast" }
  ];
  const organizations = economy.organizations.filter((row) => row.active).flatMap((org) => {
    const roleChips = roles.flatMap(({ key, label, icon }) => {
      const role = org[key];
      const row = role?.countryShares?.find((item) => item.countryId === country.id && item.active);
      return role?.enabled !== false && row ? [{ label, icon, sharePct: row.sharePct }] : [];
    });
    return roleChips.length ? [{
      id: org.id,
      label: org.label,
      hidden: org.visibility === "gm",
      roleChips,
      shares: roleChips.map((chip) => `${chip.label}: ${chip.sharePct}%`).join(" · ")
    }] : [];
  });
  return {
    organizations,
    previewRows,
    previewCount: previewRows.length,
    previewSearch: state.previewSearch,
    hasPreviewLocations: local.length > 0,
    previewLocations: local.map((row) => ({ ...row, selected: row === location })),
    selectedCountry: { ...country, rules: country.rules.map(prepareRule), offers: country.offers.map((row) => prepareOffer(row, byId)) }
  };
}

export function countryHubContext(data, state) {
  const locations = data.catalog.eventRegions ?? [];
  const economy = normalizeMarketEconomy(data.catalog.marketEconomy, { locations });
  const conditionsById = new Map(economy.conditions.map((row) => [row.id, row]));
  const locationCountByCountry = new Map();
  for (const loc of locations) {
    if (!loc?.countryId) continue;
    locationCountByCountry.set(loc.countryId, (locationCountByCountry.get(loc.countryId) ?? 0) + 1);
  }
  const country = economy.countries.find((row) => row.id === state.countryId) ?? economy.countries[0] ?? null;
  const tab = country && TAB_KEYS.has(state.tab) ? state.tab : "locations";
  const selectedCondition = country ? (conditionsById.get(country.conditionId) ?? conditionsById.get("stable") ?? null) : null;
  const selectedLocationCount = country ? (locationCountByCountry.get(country.id) ?? 0) : 0;
  const result = {
    canEdit: true,
    countryId: country?.id ?? "",
    countryCount: economy.countries.length,
    selectedCountry: country,
    selectedConditionLabel: selectedCondition?.label ?? "Стабильно",
    selectedConditionTone: marketConditionStatusTone(selectedCondition?.id),
    selectedCountryHidden: country?.visibility === "gm",
    selectedCountryActive: country?.active !== false,
    selectedLocationCount,
    countrySearch: state.countrySearch,
    countries: economy.countries.map((row) => {
      const cond = conditionsById.get(row.conditionId) ?? conditionsById.get("stable");
      return {
        ...row,
        selected: row === country,
        hidden: row.visibility === "gm",
        conditionLabel: cond?.label ?? "Стабильно",
        conditionTone: marketConditionStatusTone(cond?.id),
        locationCount: locationCountByCountry.get(row.id) ?? 0,
        searchText: [row.label, row.id, cond?.label, ...row.tags].filter(Boolean).join(" ")
      };
    }),
    tabs: TAB_META.map((row) => ({
      ...row,
      hint: row.key === "locations" ? `${selectedLocationCount} лок.` : row.hint,
      selected: row.key === tab
    })),
    page: { [tab]: true }
  };
  if (tab === "locations") return { ...result, ...locationContext(data, economy, state, country) };
  if (!country) return result;
  if (tab === "economy") return { ...result, ...economyContext(data, economy, country, state) };
  if (tab === "general") {
    const regimeSuggestions = [...new Set([
      ...REGIME_SUGGESTIONS,
      ...economy.countries.map((row) => String(row.tradeRegime ?? "").trim()).filter(Boolean)
    ])];
    return {
      ...result,
      regimeListId: `${state.id ?? "country-hub"}-regimes`,
      regimeSuggestions,
      selectedCountry: {
        ...country,
        tagsText: country.tags.join(", "),
        visibilityOptions: selectedOptions(VISIBILITY_OPTIONS, country.visibility),
        conditionOptions: economy.conditions
          .filter((row) => row.active || row.id === country.conditionId)
          .map((row) => ({ value: row.id, label: row.active ? row.label : `${row.label} (откл.)`, selected: row.id === country.conditionId, disabled: !row.active }))
      }
    };
  }
  const profile = computeCountryDemographics({ data, country });
  if (tab === "arrivals") {
    const archetypeTotal = COUNTRY_ARRIVAL_KEYS.reduce((sum, key) => sum + Number(profile.arrivals.arrivalWeights[key] ?? 0), 0);
    return {
      ...result,
      presets,
      arrivals: profile.arrivals,
      maxNeighborSharePct: Math.max(0, 100 - profile.arrivals.localSharePct),
      neighbors: resolveHoldingCountryContext({ data, countryId: country.id, isGM: true }).neighborCountries,
      archetypes: COUNTRY_ARRIVAL_KEYS.map((key) => {
        const weight = Number(profile.arrivals.arrivalWeights[key] ?? 0);
        const pct = archetypeTotal > 0 ? (weight / archetypeTotal) * 100 : 0;
        return {
          key,
          label: ARCHETYPES[key].label,
          icon: ARCHETYPES[key].icon,
          weight,
          shareText: `${pct.toFixed(0)}%`
        };
      })
    };
  }
  const hasExplicitRaces = Object.values(country.population?.races ?? {}).some((value) => Number(value) > 0);
  return {
    ...result,
    beliefListId: `${state.id}-faiths`,
    suggestions: collectFaithSuggestions({ data, isGM: true }),
    hasExplicitRaces,
    weightGroups: [
      weightGroup("cultures", "Культуры страны", country.population.cultures, CULTURE_NAMES, { emptyText: "Не заданы — определяется по названию страны.", draft: state._weightDrafts?.[`${country.id}:cultures`] }),
      weightGroup("faiths", "Верования страны", country.population.faiths, [], { placeholder: "Выберите или введите верование…", emptyText: "Не заданы — берутся из профилей культур.", draft: state._weightDrafts?.[`${country.id}:faiths`] })
    ],
    overallFaiths: formatFaiths(profile.overallFaiths),
    overallFaithBars: formatFaithBars(profile.overallFaiths),
    races: profile.raceCatalog.map(({ id, label, sexMode }) => {
      const explicitWeight = Number(country.population.races[id] ?? 0);
      const effectiveShare = profile.races[id] ?? 0;
      return {
        id,
        label,
        sexLabel: sexMode === "neutral" ? "Н" : "М/Ж",
        weight: explicitWeight,
        hasWeight: effectiveShare > 0,
        share: effectiveShare ? `${(effectiveShare * 100).toFixed(1)}%` : "0%",
        faiths: formatFaiths(profile.faithsByRace[id]),
        faithBars: formatFaithBars(profile.faithsByRace[id]).slice(0, 4)
      };
    })
  };
}
