import { COUNTRY_ARRIVAL_KEYS, normalizeCountryArrivals, normalizeCountryPopulation } from "../../data/market/economy.js";
import { normalizeRacesCatalog } from "../../data/races.js";
import { CULTURE_NAMES, CULTURE_PROFILES } from "../../generators/name-pools.js";
import { CANONICAL_BELIEFS, normalizeBelief } from "../../generators/resident-rules.js";

const fold = (value) => String(value ?? "").trim().toLowerCase();
const empty = (weights) => !Object.keys(weights).length;

function distribution(weights, canonical = (key) => key.trim()) {
  if (!weights || typeof weights !== "object" || Array.isArray(weights)) return {};
  const entries = [];
  let max = 0;
  for (const [raw, value] of Object.entries(weights)) {
    const key = canonical(raw);
    const weight = typeof value === "string" ? Number(value) : value;
    if (!key || !Number.isFinite(weight) || weight <= 0) continue;
    entries.push([key, weight]);
    max = Math.max(max, weight);
  }
  if (!entries.length || max <= 0) return {};
  const merged = Object.create(null);
  let total = 0;
  for (const [key, weight] of entries) {
    const scaled = weight / max;
    merged[key] = (merged[key] ?? 0) + scaled;
    total += scaled;
  }
  return Object.fromEntries(Object.entries(merged).map(([key, weight]) => [key, weight / total]));
}

function mix(parts) {
  const result = Object.create(null);
  for (const [share, weights] of parts) {
    if (!share || !weights) continue;
    for (const [key, probability] of Object.entries(weights)) {
      result[key] = (result[key] ?? 0) + share * probability;
    }
  }
  return distribution(result);
}

function pick(weights, random) {
  const entries = Object.entries(weights ?? {});
  if (!entries.length) return "";
  const raw = Number(typeof random === "function" ? random() : Math.random());
  let roll = Number.isFinite(raw) ? Math.max(0, Math.min(0.999999999999, raw)) : 0;
  for (const [key, probability] of entries) {
    roll -= probability;
    if (roll < 0) return key;
  }
  return entries.at(-1)[0];
}

function regionLinksOf(region) {
  const raw = region?.marketLinks ?? region?.links ?? [];
  return Array.isArray(raw) ? raw : [];
}

function linkTargetId(link) {
  return typeof link === "string" ? link : (link?.regionId ?? link?.to ?? link?.targetId ?? "");
}

function cultureName(value) {
  const raw = String(value ?? "").trim();
  const low = fold(raw);
  if (!low || low === "current" || low === "random") return "";
  const normalized = low.replaceAll("наэрдэр", "наэрдер");
  return CULTURE_NAMES.find((key) => fold(key) === normalized) ?? raw;
}

function labelCultures(label) {
  const name = fold(label).replaceAll("наэрдэр", "наэрдер");
  if (!name) return {};
  return distribution(Object.fromEntries(CULTURE_NAMES.filter((key) => name.includes(fold(key))).map((key) => [key, 1])));
}

function profileMix(cultures, field) {
  return mix(Object.entries(cultures).map(([name, share]) => [share,
    Object.hasOwn(CULTURE_PROFILES, name) ? distribution(CULTURE_PROFILES[name][field]) : {}
  ]));
}

export function resolveRaceFaithDistribution({ countryFaithWeights, race } = {}) {
  const country = distribution(countryFaithWeights, normalizeBelief);
  const own = distribution(race?.ownFaithWeights, normalizeBelief);
  if (empty(own)) return country;
  if (empty(country)) return own;
  const pct = Number(race?.countrySharePct);
  const share = Number.isFinite(pct) ? Math.min(100, Math.max(0, pct)) / 100 : 1;
  return mix([[share, country], [1 - share, own]]);
}

export function resolveHoldingCountryContext({ data, holding, regionId, countryId, isGM = false } = {}) {
  const countries = (data?.catalog?.marketEconomy?.countries ?? []).filter((country) =>
    country && country.active !== false && (isGM || country.visibility !== "gm"));
  const active = new Map(countries.map((country) => [country.id, country]));
  const regions = data?.catalog?.eventRegions ?? [];
  const query = fold(regionId || holding?.overview?.region);
  const region = query && (regions.find((row) => fold(row.value) === query)
    ?? regions.find((row) => [row.label, ...(row.aliases ?? [])].some((alias) => fold(alias) === query)));
  const homeId = countryId || region?.countryId;
  const localCountry = active.get(homeId) ?? null;
  if (!localCountry) {
    return {
      region: homeId ? null : (region ?? null),
      hiddenHome: Boolean(homeId),
      localCountry,
      neighborCountries: [],
      distantCountries: homeId ? [] : countries
    };
  }

  const visible = regions.filter((row) => active.has(row.countryId));
  const byId = new Map(visible.map((row) => [row.value, row]));
  const home = region?.countryId === homeId ? region : null;
  const direct = new Set();
  const national = new Set();
  for (const from of visible) {
    for (const link of regionLinksOf(from)) {
      const to = byId.get(linkTargetId(link));
      if (!to || from.countryId === to.countryId) continue;
      const [inside, outside] = from.countryId === homeId ? [from, to] : [to, from];
      if (inside.countryId !== homeId) continue;
      national.add(outside.countryId);
      if (inside === home) direct.add(outside.countryId);
    }
  }
  const neighbors = direct.size ? direct : national;
  if (!neighbors.size) {
    const localRegions = home?.marketLandmassId ? [home] : visible.filter((row) => row.countryId === homeId);
    const land = new Set(localRegions.map((row) => row.marketLandmassId).filter(Boolean));
    for (const row of visible) {
      if (row.countryId !== homeId && land.has(row.marketLandmassId)) neighbors.add(row.countryId);
    }
  }
  return {
    region: home,
    hiddenHome: false,
    localCountry,
    neighborCountries: countries.filter((row) => neighbors.has(row.id)),
    distantCountries: countries.filter((row) => row.id !== homeId && !neighbors.has(row.id))
  };
}

export function computeCountryDemographics({ data, country, raceCatalog } = {}) {
  const catalog = normalizeRacesCatalog(raceCatalog ?? data?.catalog?.races);
  const population = normalizeCountryPopulation(country?.population);
  const cultures = empty(population.cultures) ? labelCultures(country?.label) : distribution(population.cultures, cultureName);
  const races = empty(population.races) ? profileMix(cultures, "raceWeights") : distribution(population.races);
  const faiths = empty(population.faiths) ? profileMix(cultures, "beliefs") : distribution(population.faiths, normalizeBelief);
  const faithsByRace = Object.fromEntries(catalog.map((race) => [race.id,
    resolveRaceFaithDistribution({ countryFaithWeights: faiths, race })
  ]));
  const effectiveRaces = empty(races) ? { human: 1 } : races;
  const overallFaiths = mix(Object.entries(effectiveRaces).map(([id, share]) => [share, faithsByRace[id] ?? {}]));
  const arrivals = normalizeCountryArrivals(country?.arrivals);
  arrivals.distantSharePct = Math.max(0, 100 - arrivals.localSharePct - arrivals.neighborSharePct);
  return { cultures, races, faiths, faithsByRace, overallFaiths, arrivals, raceCatalog: catalog };
}

export function resolveArrivalOriginPools(options = {}) {
  const context = resolveHoldingCountryContext(options);
  const { localCountry, neighborCountries, distantCountries } = context;
  const { localSharePct, neighborSharePct } = normalizeCountryArrivals(localCountry?.arrivals);
  const groups = [
    ["local", localCountry ? [localCountry] : [], localSharePct],
    ["neighbor", neighborCountries, neighborSharePct],
    ["distant", distantCountries, 100 - localSharePct - neighborSharePct]
  ];
  const origins = groups.flatMap(([originTier, countries, share]) => countries.map((country) => ({
    originTier, country, weight: share / countries.length
  })));
  const total = origins.reduce((sum, row) => sum + row.weight, 0);
  for (const row of origins) row.weight = total ? row.weight / total : Number(row.country === localCountry);
  return { ...context, origins: origins.filter((row) => row.weight > 0) };
}

function visibleCountries(data, isGM) {
  return (data?.catalog?.marketEconomy?.countries ?? []).filter((country) =>
    country && country.active !== false && (isGM || country.visibility !== "gm"));
}

function matchCountryForCulture(data, requestedCulture, isGM) {
  const target = fold(requestedCulture);
  if (!target) return null;
  let best = null;
  let bestScore = 0;
  for (const country of visibleCountries(data, isGM)) {
    const popCultures = distribution(normalizeCountryPopulation(country.population).cultures, cultureName);
    const matched = Object.entries(popCultures).find(([name]) => fold(name) === target);
    const score = matched ? matched[1] : (labelCultures(country.label)[requestedCulture] ?? 0);
    if (score > bestScore) {
      bestScore = score;
      best = country;
    }
  }
  return best;
}

export function sampleResidentDemographics({ data, holding, regionId, countryId, culture, raceId, isGM = false, random = Math.random } = {}) {
  const rawCulture = fold(culture);
  const requested = cultureName(culture);
  let origin = null;
  let country = null;
  let hiddenHome = false;

  if (rawCulture === "random" && !countryId && !regionId) {
    const pool = visibleCountries(data, isGM);
    if (pool.length) {
      const weights = Object.fromEntries(pool.map((_, position) => [position, 1 / pool.length]));
      country = pool[pick(weights, random)] ?? null;
      if (country) origin = { originTier: "distant", country, weight: 1 / pool.length };
    } else {
      const randomCulture = pick(Object.fromEntries(CULTURE_NAMES.map((name) => [name, 1 / CULTURE_NAMES.length])), random);
      const profile = computeCountryDemographics({ data, country: { label: randomCulture } });
      const id = profile.raceCatalog.some((row) => row.id === raceId) ? raceId : pick(profile.races, random) || "human";
      const race = profile.raceCatalog.find((row) => row.id === id);
      return {
        countryId: "", countryLabel: "", originTier: "fallback",
        culture: randomCulture, raceId: id, raceLabel: race.label, sexMode: race.sexMode,
        subrace: pick(distribution(race.subraces), random), belief: pick(profile.faithsByRace[id], random)
      };
    }
  } else if (requested && !countryId) {
    country = matchCountryForCulture(data, requested, isGM);
    if (country) origin = { originTier: "local", country, weight: 1 };
  } else {
    const pools = resolveArrivalOriginPools({ data, holding, regionId, countryId, isGM });
    hiddenHome = pools.hiddenHome;
    const index = pick(Object.fromEntries(pools.origins.map((row, position) => [position, row.weight])), random);
    origin = pools.origins[index] ?? null;
    country = origin?.country ?? null;
  }

  const fallbackLabel = requested || (hiddenHome ? "" : (regionId || holding?.overview?.region || ""));
  const hasFallbackCultures = !country && !empty(labelCultures(fallbackLabel));
  const profile = computeCountryDemographics({ data, country: country ?? { label: fallbackLabel } });
  const id = profile.raceCatalog.some((row) => row.id === raceId) ? raceId : pick(profile.races, random) || "human";
  const race = profile.raceCatalog.find((row) => row.id === id);
  return {
    countryId: country?.id ?? "",
    countryLabel: country?.label ?? "",
    originTier: origin?.originTier ?? (hasFallbackCultures ? "fallback" : ""),
    culture: requested || pick(profile.cultures, random),
    raceId: id,
    raceLabel: race.label,
    sexMode: race.sexMode,
    subrace: pick(distribution(race.subraces), random),
    belief: pick(profile.faithsByRace[id], random)
  };
}

export function sampleFamilyDemographics(options = {}) {
  return sampleResidentDemographics(options);
}

function moraleArrivalMultipliers(morale = 0) {
  const value = Number.isFinite(Number(morale)) ? Number(morale) : 0;
  if (value <= -15) return { settlers: 0.3, workers: 0.4, refugees: 3.5, specialists: 0.15, crew: 0.4 };
  if (value < 0) return { settlers: 0.6, workers: 0.7, refugees: 2.2, specialists: 0.3, crew: 0.7 };
  if (value >= 15) return { settlers: 1.3, workers: 1.0, refugees: 0.4, specialists: 1.4, crew: 1.1 };
  return { settlers: 1.1, workers: 1.1, refugees: 0.7, specialists: 1.0, crew: 1.0 };
}

export function combineArrivalWeights({ baseWeights, countryArrivals, morale = 0 } = {}) {
  const clean = (value) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : 0);
  const base = baseWeights ?? moraleArrivalMultipliers(morale);
  const rawCountry = countryArrivals?.arrivalWeights;
  const hasExplicitCountry = Boolean(rawCountry && typeof rawCountry === "object" && !Array.isArray(rawCountry));
  const countryWeights = hasExplicitCountry ? rawCountry : normalizeCountryArrivals(countryArrivals).arrivalWeights;
  const result = Object.fromEntries(COUNTRY_ARRIVAL_KEYS.map((key) => [
    key,
    clean(base[key]) * clean(hasExplicitCountry ? (countryWeights[key] ?? 0) : countryWeights[key])
  ]));
  if (Object.values(result).some(Boolean)) return result;
  const fallback = COUNTRY_ARRIVAL_KEYS.some((key) => clean(base[key])) ? base : normalizeCountryArrivals(countryArrivals).arrivalWeights;
  return Object.fromEntries(COUNTRY_ARRIVAL_KEYS.map((key) => [key, clean(fallback[key])]));
}

export function collectFaithSuggestions({ data, holding, isGM = false } = {}) {
  const canonicalSet = new Set(CANONICAL_BELIEFS);
  const extra = new Set();
  const add = (value) => {
    const normalized = normalizeBelief(value);
    if (normalized && !canonicalSet.has(normalized)) extra.add(normalized);
  };
  const addMap = (weights) => Object.keys(distribution(weights, normalizeBelief)).forEach(add);
  for (const country of data?.catalog?.marketEconomy?.countries ?? []) {
    if (country && (isGM || country.visibility !== "gm")) addMap(country.population?.faiths);
  }
  for (const race of normalizeRacesCatalog(data?.catalog?.races)) addMap(race.ownFaithWeights);
  for (const person of holding?.people?.list ?? []) {
    if (person && (isGM || person.visibility !== "gm")) add(person.belief);
  }
  return [...CANONICAL_BELIEFS, ...[...extra].sort((a, b) => a.localeCompare(b, "ru"))];
}
