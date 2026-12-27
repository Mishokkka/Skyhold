import { normalizeEventRegionOption, normalizeRandomEventRow, normalizeRandomEventTables } from "./random-events.js";
import { clone, toNumber } from "./utils.js";
import { normalizeMarketOffer } from "./market/market-catalog.js";
import {
  COUNTRY_ARRIVAL_KEYS,
  DEFAULT_COUNTRY_ARRIVALS,
  DEFAULT_MARKET_CONDITIONS,
  normalizeCountryArrivals,
  normalizeCountryPopulation,
  normalizeMarketCondition,
  normalizeMarketCountry,
  normalizeMarketEconomy,
  normalizeMarketOrganization,
  normalizeMarketSizeProfile,
  normalizeMarketSpecialty
} from "./market/economy.js";
import { normalizeMarketRouteMap } from "./market/route-map.js";
import { normalizeRaceEntry, normalizeRacesCatalog } from "./races.js";
import { normalizeBank } from "./banks.js";
import { normalizeResourceCatalogRow } from "../core/resources.js";
import { validateBuildingContentPackV74 } from "./v74/content-pack-validator.js";
import { stableDataHash } from "./storage-commit.js";
import { removedCatalogDependencies } from "./catalog-dependencies.js";

export const CONTENT_PACK_SCHEMA = "fbl-skyhold.content-pack";
export const CONTENT_PACK_FORMAT_VERSION = 1;
const CONTENT_KINDS = new Set(["buildings", "resources", "events.general", "events.external", "regions", "races", "banks", "market.routeMap", "market.baseOffers", "market.countries", "market.specialties", "market.organizations", "market.sizeProfiles", "market.conditions", "doctrines"]);
const RETIRABLE_CONTENT_KINDS = new Set([...CONTENT_KINDS].filter((kind) => !["market.routeMap", "races"].includes(kind)));
const ROUTE_MAP_CONTENT_ID = "world-market-route-map";
const MAX_CONTENT_PACK_ROWS = 500;

function hasExplicitCountryPopulation(country = {}) {
  const pop = country?.population;
  if (!pop || typeof pop !== "object") return false;
  return Object.keys(pop.cultures ?? {}).length > 0
    || Object.keys(pop.races ?? {}).length > 0
    || Object.keys(pop.faiths ?? {}).length > 0;
}

function hasExplicitCountryArrivals(country = {}) {
  const arrivals = country?.arrivals;
  if (!arrivals || typeof arrivals !== "object") return false;
  if (arrivals.localSharePct !== DEFAULT_COUNTRY_ARRIVALS.localSharePct) return true;
  if (arrivals.neighborSharePct !== DEFAULT_COUNTRY_ARRIVALS.neighborSharePct) return true;
  return COUNTRY_ARRIVAL_KEYS.some((key) => arrivals.arrivalWeights?.[key] !== DEFAULT_COUNTRY_ARRIVALS.arrivalWeights[key]);
}

function boundedVersion(value, fallback = 1) {
  return Math.max(1, Math.min(1_000_000, Math.floor(toNumber(value, fallback))));
}

function contentMetadata(row = {}, source = "", fallbackVersion = 1) {
  return {
    contentVersion: boundedVersion(row?.contentVersion ?? row?.version ?? row?.templateVersion, fallbackVersion),
    contentSource: String(row?.contentSource ?? row?.source ?? source).trim().slice(0, 300)
  };
}

function normalizeBuildingEntry(row = {}, source = "", version = 1) {
  const id = String(row?.id ?? row?.templateId ?? "").trim();
  if (!id) return null;
  const labor = row.labor;
  if (labor?.version !== 2 || Object.keys(labor).some((key) => !["version", "capacityQd"].includes(key))
    || !(labor.capacityQd === null || Number.isSafeInteger(labor.capacityQd) && labor.capacityQd >= 0)
    || Object.hasOwn(row, "assignedWorkerIds") || (row.workersMin ?? 0) !== 0
    || (row.activation?.minWorkers ?? 0) !== 0 || (row.workerProfile?.workersMin ?? 0) !== 0) {
    throw new Error(`FBL Skyhold | Building ${id} requires labor v2 (capacityQd: nonnegative integer or null).`);
  }
  return { ...clone(row), id, ...contentMetadata(row, source, version) };
}

function normalizeEventEntry(row = {}, source = "", version = 1) {
  const normalized = normalizeRandomEventRow(row);
  return normalized ? { ...normalized, ...contentMetadata(row, source, version) } : null;
}

function normalizeResourceEntry(row = {}, source = "", version = 1) {
  const normalized = normalizeResourceCatalogRow(row);
  return normalized?.id ? { ...normalized, ...contentMetadata(row, source, version) } : null;
}

function normalizeRegionEntry(row = {}, index = 0, source = "", version = 1) {
  const normalized = normalizeEventRegionOption(row, index);
  return { ...normalized, ...contentMetadata(row, source, version) };
}

function normalizeRacePackEntry(row = {}, source = "", version = 1) {
  const normalized = normalizeRaceEntry(row);
  return normalized ? { ...normalized, ...contentMetadata(row, source, version) } : null;
}

function normalizeBankPackEntry(row = {}, source = "", version = 1) {
  const normalized = normalizeBank(row);
  return normalized?.id ? { ...normalized, ...contentMetadata(row, source, version) } : null;
}

function normalizeDoctrineEntry(row = {}, source = "", version = 1) {
  const id = String(row?.id ?? row?.key ?? "").trim();
  if (!id) return null;
  return {
    ...clone(row),
    id,
    name: String(row?.name ?? row?.label ?? id).slice(0, 300),
    description: String(row?.description ?? "").slice(0, 4000),
    ...contentMetadata(row, source, version)
  };
}

function normalizeMarketEconomyEntry(kind = "", row = {}, index = 0, source = "", version = 1) {
  const normalizers = {
    baseOffers: normalizeMarketOffer,
    countries: normalizeMarketCountry,
    specialties: normalizeMarketSpecialty,
    organizations: normalizeMarketOrganization,
    sizeProfiles: normalizeMarketSizeProfile,
    conditions: normalizeMarketCondition
  };
  const normalized = normalizers[kind]?.(row, index);
  return normalized?.id ? { ...normalized, ...contentMetadata(row, source, version) } : null;
}

function normalizeRouteMapEntry(row = null, source = "", version = 1) {
  if (!row || typeof row !== "object") return null;
  return {
    id: ROUTE_MAP_CONTENT_ID,
    ...normalizeMarketRouteMap(row),
    ...contentMetadata(row, source, version)
  };
}

function normalizeRetirementEntry(row = null) {
  if (!row || typeof row !== "object") return null;
  const kind = String(row.kind ?? "").trim();
  const id = String(row.id ?? "").trim();
  if (!RETIRABLE_CONTENT_KINDS.has(kind) || !id) return null;
  if (kind === "market.conditions" && id === "stable") return null;
  return {
    kind,
    id,
    sources: [...new Set((Array.isArray(row.sources) ? row.sources : [row.source]).map((value) => String(value ?? "").trim()).filter(Boolean))]
  };
}

function assertContentPackRowLimits(content = {}) {
  if (Array.isArray(content.buildings) && content.buildings.length > MAX_CONTENT_PACK_ROWS) {
    throw new Error(`FBL Skyhold | Content pack exceeds maximum of ${MAX_CONTENT_PACK_ROWS} buildings.`);
  }
  if (Array.isArray(content.resources) && content.resources.length > MAX_CONTENT_PACK_ROWS) {
    throw new Error(`FBL Skyhold | Content pack exceeds maximum of ${MAX_CONTENT_PACK_ROWS} resources.`);
  }
}

function validatedBuildingRows(pack, data) {
  const rows = pack.content?.buildings;
  if (rows === undefined || Array.isArray(rows) && rows.length === 0) return [];
  const result = validateBuildingContentPackV74(pack, {
    knownTemplateIds: data?.catalog?.buildings?.map((row) => row.id),
    knownResourceIds: pack.install?.replaceResources === true ? [] : data?.catalog?.resources?.map((row) => row.id)
  });
  if (!result.ok) throw new Error(result.errors.join("\n"));
  return result.buildings;
}

export function normalizeContentPack(raw = {}, { data } = {}) {
  if (!raw || typeof raw !== "object") throw new TypeError("FBL Skyhold | Content pack must be an object.");
  const schema = String(raw.schema ?? "");
  if (schema !== CONTENT_PACK_SCHEMA) throw new Error(`FBL Skyhold | Unsupported content pack schema: ${schema || "missing"}.`);
  const formatVersion = boundedVersion(raw.formatVersion, CONTENT_PACK_FORMAT_VERSION);
  if (formatVersion !== CONTENT_PACK_FORMAT_VERSION) throw new Error(`FBL Skyhold | Unsupported content pack format version: ${formatVersion}.`);
  const id = String(raw.id ?? "").trim();
  const source = String(raw.source ?? id).trim();
  if (!id || !source) throw new Error("FBL Skyhold | Content pack id and source are required.");
  const version = boundedVersion(raw.version, 1);
  const content = raw.content && typeof raw.content === "object" ? raw.content : {};
  assertContentPackRowLimits(content);
  const buildings = validatedBuildingRows({ ...raw, schema, formatVersion, id, content }, data);
  const installSource = raw.install && typeof raw.install === "object" ? raw.install : {};
  const events = content.events && typeof content.events === "object" ? content.events : {};
  const marketEconomy = content.marketEconomy && typeof content.marketEconomy === "object" ? content.marketEconomy : {};
  const normalizedEconomySettings = normalizeMarketEconomy({
    settings: marketEconomy.settings,
    baseOffers: [],
    countries: [],
    specialties: [],
    organizations: [],
    sizeProfiles: [],
    conditions: []
  }, { locations: [] }).settings;
  const mapRows = (rows, normalizer) => (Array.isArray(rows) ? rows : []).slice(0, MAX_CONTENT_PACK_ROWS).map(normalizer).filter(Boolean);
  return {
    schema: CONTENT_PACK_SCHEMA,
    formatVersion,
    id,
    source,
    version,
    name: String(raw.name ?? id).slice(0, 300),
    description: String(raw.description ?? "").slice(0, 4000),
    install: {
      replaceMarket: installSource.replaceMarket === true,
      replaceResources: installSource.replaceResources === true,
      overwriteResources: installSource.overwriteResources === true,
      replaceRaces: installSource.replaceRaces === true,
      replaceBanks: installSource.replaceBanks === true
    },
    content: {
      buildings: mapRows(buildings, (row) => normalizeBuildingEntry(row, source, version)),
      resources: mapRows(content.resources, (row) => normalizeResourceEntry(row, source, version)),
      events: {
        general: mapRows(events.general, (row) => normalizeEventEntry(row, source, version)),
        external: mapRows(events.external, (row) => normalizeEventEntry(row, source, version))
      },
      regions: mapRows(content.regions, (row, index) => normalizeRegionEntry(row, index, source, version)),
      races: mapRows(content.races, (row) => normalizeRacePackEntry(row, source, version)),
      banks: mapRows(content.banks, (row) => normalizeBankPackEntry(row, source, version)),
      marketRouteMap: normalizeRouteMapEntry(content.marketRouteMap ?? content.routeMap, source, version),
      marketEconomy: {
        settings: normalizedEconomySettings,
        baseOffers: mapRows(marketEconomy.baseOffers, (row, index) => normalizeMarketEconomyEntry("baseOffers", row, index, source, version)),
        countries: mapRows(marketEconomy.countries, (row, index) => normalizeMarketEconomyEntry("countries", row, index, source, version)),
        specialties: mapRows(marketEconomy.specialties, (row, index) => normalizeMarketEconomyEntry("specialties", row, index, source, version)),
        organizations: mapRows(marketEconomy.organizations, (row, index) => normalizeMarketEconomyEntry("organizations", row, index, source, version)),
        sizeProfiles: mapRows(marketEconomy.sizeProfiles, (row, index) => normalizeMarketEconomyEntry("sizeProfiles", row, index, source, version)),
        conditions: mapRows(marketEconomy.conditions, (row, index) => normalizeMarketEconomyEntry("conditions", row, index, source, version))
      },
      doctrines: mapRows(content.doctrines, (row) => normalizeDoctrineEntry(row, source, version)),
      retire: mapRows(content.retire, (row) => normalizeRetirementEntry(row))
    }
  };
}

function existingRows(data, holding, kind) {
  if (kind === "buildings") return data?.catalog?.buildings ?? [];
  if (kind === "resources") return data?.catalog?.resources ?? [];
  if (kind === "regions") return data?.catalog?.eventRegions ?? [];
  if (kind === "races") return data?.catalog?.races ?? [];
  if (kind === "banks") return data?.catalog?.banks ?? [];
  if (kind === "market.routeMap") {
    const routeMap = data?.catalog?.marketRouteMap;
    return routeMap && typeof routeMap === "object" ? [{ id: ROUTE_MAP_CONTENT_ID, ...routeMap }] : [];
  }
  if (kind.startsWith("market.")) {
    const collection = kind.slice(7);
    const storedEconomy = data?.catalog?.marketEconomy;
    return storedEconomy && Array.isArray(storedEconomy[collection]) ? storedEconomy[collection] : [];
  }
  if (kind === "doctrines") return data?.catalog?.combatDoctrines ?? [];
  const tables = normalizeRandomEventTables(holding?.gm?.eventTables);
  return kind === "events.external" ? tables.external.rows : tables.general.rows;
}

function incomingRows(pack, kind) {
  if (kind === "buildings") return pack.content.buildings;
  if (kind === "resources") return pack.content.resources;
  if (kind === "regions") return pack.content.regions;
  if (kind === "races") return pack.content.races;
  if (kind === "banks") return pack.content.banks;
  if (kind === "market.routeMap") return pack.content.marketRouteMap ? [pack.content.marketRouteMap] : [];
  if (kind.startsWith("market.")) return pack.content.marketEconomy[kind.slice(7)] ?? [];
  if (kind === "doctrines") return pack.content.doctrines;
  return kind === "events.external" ? pack.content.events.external : pack.content.events.general;
}

function rowId(row = {}, kind = "") {
  return String(kind === "regions" ? row?.value ?? row?.id ?? "" : row?.id ?? "");
}

function changeFor(existing, incoming) {
  if (!existing) return { status: "add", reason: "Новый id" };
  const incomingVersion = boundedVersion(incoming?.contentVersion, 1);
  const existingVersion = boundedVersion(existing?.contentVersion ?? existing?.version ?? existing?.templateVersion, 1);
  const incomingSource = String(incoming?.contentSource ?? "");
  const existingSource = String(existing?.contentSource ?? existing?.source ?? "");
  if (incomingSource && existingSource && incomingSource !== existingSource) return { status: "conflict", reason: `Другой source: ${existingSource}` };
  if (!existingSource && incomingSource) return { status: "conflict", reason: "Существующая запись не имеет source" };
  if (incomingVersion > existingVersion) return { status: "update", reason: `${existingVersion} → ${incomingVersion}` };
  return { status: "skip", reason: incomingVersion === existingVersion ? "Та же версия" : `Установлена более новая версия ${existingVersion}` };
}

export function planContentPackImport({ data, holdingId = "", rawPack } = {}) {
  const pack = normalizeContentPack(rawPack, { data });
  const holding = holdingId
    ? (data?.holdings ?? []).find((row) => String(row?.id ?? "") === String(holdingId))
    : data?.holdings?.[0];
  if (!holding) throw new Error("FBL Skyhold | Content pack target holding was not found.");
  const changes = [];
  if (pack.install.replaceMarket) {
    changes.push({
      key: "reset:market",
      kind: "market.reset",
      id: "market-reset",
      label: "Текущая экономика, локации и маршруты",
      status: "remove",
      reason: "Полная чистая установка этого пакета",
      resetScope: "market",
      existing: null,
      incoming: null
    });
  }
  if (pack.install.replaceResources) {
    changes.push({
      key: "reset:resources",
      kind: "resources.reset",
      id: "resources-reset",
      label: "Текущий пользовательский каталог материалов",
      status: "remove",
      reason: "Полная чистая установка материалов этого пакета",
      resetScope: "resources",
      existing: null,
      incoming: null
    });
  }
  if (pack.install.replaceRaces) {
    changes.push({
      key: "reset:races",
      kind: "races.reset",
      id: "races-reset",
      label: "Текущие настройки рас мира",
      status: "remove",
      reason: "Полная чистая установка рас этого пакета",
      resetScope: "races",
      existing: null,
      incoming: null
    });
  }
  if (pack.install.replaceBanks) {
    changes.push({
      key: "reset:banks",
      kind: "banks.reset",
      id: "banks-reset",
      label: "Текущий каталог банков",
      status: "remove",
      reason: "Полная чистая установка банков этого пакета",
      resetScope: "banks",
      existing: null,
      incoming: null
    });
  }
  const isKindReplaced = (kind) => (pack.install.replaceMarket && (kind === "regions" || kind === "market.routeMap" || kind.startsWith("market.")))
    || (pack.install.replaceResources && kind === "resources")
    || (pack.install.replaceRaces && kind === "races")
    || (pack.install.replaceBanks && kind === "banks");
  for (const kind of CONTENT_KINDS) {
    const replaceKind = isKindReplaced(kind);
    const existing = replaceKind ? [] : existingRows(data, holding, kind);
    const byId = new Map(existing.map((row) => [rowId(row, kind), row]).filter(([id]) => Boolean(id)));
    for (const incoming of incomingRows(pack, kind)) {
      const id = rowId(incoming, kind);
      if (!id) continue;
      const current = byId.get(id) ?? null;
      const decision = kind === "resources" && pack.install.overwriteResources && current
        ? { status: "update", reason: "Пакет заменяет одноимённый ресурс своей версией" }
        : changeFor(current, incoming);
      changes.push({
        key: `${kind}:${id}`,
        kind,
        id,
        label: String(incoming?.name ?? incoming?.title ?? incoming?.label ?? id),
        ...decision,
        incoming: clone(incoming),
        existing: current ? clone(current) : null
      });
    }
  }
  for (const retirement of pack.content.retire ?? []) {
    if (isKindReplaced(retirement.kind)) continue;
    const existing = existingRows(data, holding, retirement.kind);
    const current = existing.find((row) => rowId(row, retirement.kind) === retirement.id) ?? null;
    if (!current) {
      changes.push({ key: `retire:${retirement.kind}:${retirement.id}`, kind: retirement.kind, id: retirement.id, label: retirement.id, status: "skip", reason: "Запись уже отсутствует", retire: true, existing: null, incoming: null });
      continue;
    }
    const existingSource = String(current?.contentSource ?? current?.source ?? "").trim();
    const sourceAllowed = retirement.sources.length === 0 || retirement.sources.includes(existingSource);
    changes.push({
      key: `retire:${retirement.kind}:${retirement.id}`,
      kind: retirement.kind,
      id: retirement.id,
      label: String(current?.name ?? current?.title ?? current?.label ?? retirement.id),
      status: sourceAllowed ? "remove" : "conflict",
      reason: sourceAllowed ? "Устаревшая запись пакета" : `Другой source: ${existingSource || "без source"}`,
      retire: true,
      existing: clone(current),
      incoming: null
    });
  }
  const counts = changes.reduce((result, row) => ({ ...result, [row.status]: (result[row.status] ?? 0) + 1 }), { add: 0, update: 0, remove: 0, skip: 0, conflict: 0 });
  return {
    pack,
    holdingId: String(holding.id),
    baseRevision: Math.max(0, toNumber(data?.meta?.revision, 0)),
    changes,
    counts,
    hasChanges: counts.add + counts.update + counts.remove + counts.conflict > 0
  };
}

function targetRows(data, holding, kind) {
  if (!data.catalog || typeof data.catalog !== "object") data.catalog = {};
  if (kind === "buildings") return data.catalog.buildings ??= [];
  if (kind === "resources") return data.catalog.resources ??= [];
  if (kind === "regions") return data.catalog.eventRegions ??= [];
  if (kind === "races") return data.catalog.races ??= [];
  if (kind === "banks") return data.catalog.banks ??= [];
  if (kind.startsWith("market.")) {
    data.catalog.markets = [];
    data.catalog.marketEconomy = normalizeMarketEconomy(data.catalog.marketEconomy);
    return data.catalog.marketEconomy[kind.slice(7)] ??= [];
  }
  if (kind === "doctrines") return data.catalog.combatDoctrines ??= [];
  if (!holding.gm || typeof holding.gm !== "object") holding.gm = {};
  holding.gm.eventTables = normalizeRandomEventTables(holding.gm.eventTables);
  return kind === "events.external" ? holding.gm.eventTables.external.rows : holding.gm.eventTables.general.rows;
}

const MARKET_ECONOMY_DICTIONARY_LABELS = Object.freeze({
  countries: "Государства",
  organizations: "Организации",
  specialties: "Специализации",
  sizeProfiles: "Размеры рынков",
  conditions: "Состояния рынков",
  locations: "Рыночные локации",
  routes: "Маршруты",
  links: "Связи"
});

const DEPENDENCY_TAIL_LABELS = Object.freeze({
  region: "Регион",
  regions: "Регионы",
  regionId: "Регион",
  marketId: "Рынок",
  countryId: "Государство",
  resourceId: "Материал",
  bankId: "Банк"
});

function formatDependencyTail(segments = []) {
  if (!segments.length) return "";
  if (segments.length === 1 && DEPENDENCY_TAIL_LABELS[segments[0]]) {
    return ` → ${DEPENDENCY_TAIL_LABELS[segments[0]]}`;
  }
  return ` → ${segments.join(".")}`;
}

function formatEventDependencyTail(segments = [], row = null) {
  if (!segments.length) return "";
  if ((segments[0] === "boosts" || segments[0] === "requirements") && segments[1] === "rules" && /^\d+$/.test(segments[2] ?? "")) {
    const idx = Number(segments[2]);
    const rule = row?.[segments[0]]?.rules?.[idx];
    const sectionLabel = segments[0] === "boosts" ? "Повышение шанса" : "Условие";
    const field = segments.slice(3);
    if (rule?.type === "region" && (!field.length || (field.length === 1 && field[0] === "value"))) {
      return ` → ${sectionLabel} (регион)`;
    }
    const extra = field.length && !(field.length === 1 && field[0] === "value") ? formatDependencyTail(field) : "";
    return ` → ${sectionLabel} → правило #${idx + 1}${extra}`;
  }
  if (segments[0] === "effects" && /^\d+$/.test(segments[1] ?? "")) {
    return ` → Эффект #${Number(segments[1]) + 1}${formatDependencyTail(segments.slice(2))}`;
  }
  return formatDependencyTail(segments);
}

function namedEntryLabel(row, fallbackIndex, fallbackNoun = "запись") {
  const title = String(row?.title ?? row?.name ?? row?.label ?? row?.value ?? row?.id ?? "").trim();
  return title ? `«${title}»` : `${fallbackNoun} #${fallbackIndex + 1}`;
}

export function contentPackDependencyLabel(data, path) {
  const raw = String(path ?? "");
  const parts = raw.split(".").filter(Boolean);
  if (!parts.length) return raw;

  if (parts[0] === "holdings" && /^\d+$/.test(parts[1] ?? "")) {
    const holdingIndex = Number(parts[1]);
    const holding = data?.holdings?.[holdingIndex];
    const holdingLabel = `«${holding?.name || "Поселение"}»`;
    const rest = parts.slice(2);
    if (rest.length === 2 && rest[0] === "overview" && rest[1] === "region") {
      return `${holdingLabel} → Обзор → Регион`;
    }
    if (rest[0] === "gm" && rest[1] === "eventTables" && rest[2] && rest[3] === "rows" && /^\d+$/.test(rest[4] ?? "")) {
      const tableId = rest[2];
      const rowIndex = Number(rest[4]);
      const tableLabel = tableId === "external"
        ? "Внешние события"
        : tableId === "general" ? "Общие события" : `Таблица событий (${tableId})`;
      const row = holding?.gm?.eventTables?.[tableId]?.rows?.[rowIndex];
      return `${holdingLabel} → ${tableLabel} → ${namedEntryLabel(row, rowIndex, "событие")}${formatEventDependencyTail(rest.slice(5), row)}`;
    }
    if (rest[0] === "buildings" && rest[1] === "list" && /^\d+$/.test(rest[2] ?? "")) {
      const idx = Number(rest[2]);
      const row = holding?.buildings?.list?.[idx];
      return `${holdingLabel} → Здания → ${namedEntryLabel(row, idx, "здание")}${formatDependencyTail(rest.slice(3))}`;
    }
    if (rest[0] === "storage" && rest[1] === "resources" && /^\d+$/.test(rest[2] ?? "")) {
      const idx = Number(rest[2]);
      const row = holding?.storage?.resources?.[idx];
      return `${holdingLabel} → Склад → ${namedEntryLabel(row, idx, "запас")}${formatDependencyTail(rest.slice(3))}`;
    }
    if (rest[0] === "special" && rest[1] === "ships" && rest[2] === "list" && /^\d+$/.test(rest[3] ?? "")) {
      const idx = Number(rest[3]);
      const row = holding?.special?.ships?.list?.[idx];
      return `${holdingLabel} → Корабли → ${namedEntryLabel(row, idx, "корабль")}${formatDependencyTail(rest.slice(4))}`;
    }
    return rest.length ? `${holdingLabel} → ${rest.join(".")}` : holdingLabel;
  }

  if (parts[0] === "catalog") {
    const rest = parts.slice(1);
    const simpleCatalog = {
      eventRegions: ["Каталог регионов", "регион"],
      races: ["Каталог рас", "раса"],
      banks: ["Каталог банков", "банк"],
      markets: ["Каталог рынков", "рынок"],
      buildings: ["Каталог чертежей", "чертёж"],
      resources: ["Каталог материалов", "материал"]
    };
    if (simpleCatalog[rest[0]] && /^\d+$/.test(rest[1] ?? "")) {
      const [sectionLabel, noun] = simpleCatalog[rest[0]];
      const idx = Number(rest[1]);
      const row = data?.catalog?.[rest[0]]?.[idx];
      return `${sectionLabel} → ${namedEntryLabel(row, idx, noun)}${formatDependencyTail(rest.slice(2))}`;
    }
    if (rest[0] === "marketEconomy" && rest[1] && /^\d+$/.test(rest[2] ?? "")) {
      const dictKey = rest[1];
      const idx = Number(rest[2]);
      const dictLabel = MARKET_ECONOMY_DICTIONARY_LABELS[dictKey] ?? dictKey;
      const row = data?.catalog?.marketEconomy?.[dictKey]?.[idx];
      return `Экономика рынков → ${dictLabel} → ${namedEntryLabel(row, idx)}${formatDependencyTail(rest.slice(3))}`;
    }
    return rest.length ? `Каталог → ${rest.join(".")}` : raw;
  }

  return raw;
}

export function applyContentPackImport({ data, plan, resolutions = {} } = {}) {
  const draft = clone(data);
  const result = applyContentPackToDraft({ data: draft, plan, resolutions });
  if (!result.ok) return result;
  const dependencies = removedCatalogDependencies(data, draft);
  if (dependencies.length) return { ok: false, dependencies,
    message: `Импорт удаляет используемые записи: ${dependencies.slice(0, 5).map((row) => `${row.id} (${contentPackDependencyLabel(draft, row.path)})`).join("; ")}. Сначала замените ссылки или используйте пакет без полной замены.` };
  Object.assign(data, draft);
  return result;
}

function applyContentPackToDraft({ data, plan, resolutions = {} } = {}) {
  if (!data || typeof data !== "object" || !plan?.pack) throw new TypeError("FBL Skyhold | A current data root and import plan are required.");
  const currentRevision = Math.max(0, toNumber(data?.meta?.revision, 0));
  if (currentRevision !== Math.max(0, toNumber(plan.baseRevision, 0))) return { ok: false, stale: true, message: "Данные изменились после предпросмотра импорта." };
  try {
    assertContentPackRowLimits(plan.pack.content);
    const buildings = validatedBuildingRows(plan.pack, data);
    const knownRows = new Map(buildings.map((row) => [row.id, row]));
    for (const change of plan.changes ?? []) {
      if (change.kind !== "buildings" || change.retire) continue;
      if (!knownRows.has(change.id) || stableDataHash(knownRows.get(change.id)) !== stableDataHash(change.incoming)) {
        return { ok: false, message: "Чертёж изменился после предпросмотра импорта. Повторите предпросмотр." };
      }
    }
  } catch (error) {
    return { ok: false, message: error.message };
  }
  const holding = (data?.holdings ?? []).find((row) => String(row?.id ?? "") === String(plan.holdingId ?? ""));
  if (!holding) return { ok: false, message: "Целевое владение не найдено." };
  const applied = [];
  const preservedCountryDemographics = new Map();
  let racesTouched = false;
  let marketConditionsTouched = false;
  for (const change of plan.changes ?? []) {
    const resolution = change.status === "conflict" ? String(resolutions[change.key] ?? "existing") : change.status;
    if (["skip", "existing"].includes(resolution)) continue;
    if (change.resetScope === "market") {
      for (const country of data.catalog?.marketEconomy?.countries ?? []) {
        if (!country?.id) continue;
        const hasPopulation = hasExplicitCountryPopulation(country);
        const hasArrivals = hasExplicitCountryArrivals(country);
        if (hasPopulation || hasArrivals) {
          preservedCountryDemographics.set(String(country.id), {
            hasPopulation,
            population: hasPopulation ? normalizeCountryPopulation(country.population) : null,
            hasArrivals,
            arrivals: hasArrivals ? normalizeCountryArrivals(country.arrivals) : null
          });
        }
      }
      data.catalog ??= {};
      data.catalog.markets = [];
      data.catalog.eventRegions = [];
      delete data.catalog.marketRouteMap;
      data.catalog.marketEconomy = {
        schemaVersion: 3,
        settings: clone(plan.pack.content.marketEconomy.settings),
        baseOffers: [],
        countries: [],
        specialties: [],
        organizations: [],
        sizeProfiles: [],
        conditions: []
      };
      marketConditionsTouched = true;
      applied.push({ key: change.key, kind: change.kind, id: change.id, resolution: "remove" });
      continue;
    }
    if (change.resetScope === "resources") {
      data.catalog ??= {};
      data.catalog.resources = [];
      applied.push({ key: change.key, kind: change.kind, id: change.id, resolution: "remove" });
      continue;
    }
    if (change.resetScope === "races") {
      data.catalog ??= {};
      data.catalog.races = [];
      racesTouched = true;
      applied.push({ key: change.key, kind: change.kind, id: change.id, resolution: "remove" });
      continue;
    }
    if (change.resetScope === "banks") {
      data.catalog ??= {};
      data.catalog.banks = [];
      applied.push({ key: change.key, kind: change.kind, id: change.id, resolution: "remove" });
      continue;
    }
    if (change.retire) {
      if (!["remove", "incoming"].includes(resolution)) continue;
      if (change.kind === "market.conditions" && change.id === "stable") continue;
      const rows = targetRows(data, holding, change.kind);
      const index = rows.findIndex((row) => rowId(row, change.kind) === change.id);
      if (index >= 0) rows.splice(index, 1);
      if (change.kind === "market.conditions") marketConditionsTouched = true;
      applied.push({ key: change.key, kind: change.kind, id: change.id, resolution: "remove" });
      continue;
    }
    if (!["add", "update", "incoming"].includes(resolution)) continue;
    if (change.kind === "market.routeMap") {
      data.catalog ??= {};
      data.catalog.marketRouteMap = { ...normalizeMarketRouteMap(change.incoming), ...contentMetadata(change.incoming, plan.pack.source, plan.pack.version) };
      applied.push({ key: change.key, kind: change.kind, id: change.id, resolution });
      continue;
    }
    const rows = targetRows(data, holding, change.kind);
    const index = rows.findIndex((row) => rowId(row, change.kind) === change.id);
    const nextRow = clone(change.incoming);
    if (change.kind === "races") racesTouched = true;
    if (change.kind === "market.conditions") marketConditionsTouched = true;
    if (change.kind === "market.countries") {
      const existing = index >= 0 ? rows[index] : null;
      const saved = preservedCountryDemographics.get(change.id) ?? null;
      if (!hasExplicitCountryPopulation(nextRow)) {
        if (existing && hasExplicitCountryPopulation(existing)) nextRow.population = normalizeCountryPopulation(existing.population);
        else if (saved?.hasPopulation) nextRow.population = clone(saved.population);
      }
      if (!hasExplicitCountryArrivals(nextRow)) {
        if (existing && hasExplicitCountryArrivals(existing)) nextRow.arrivals = normalizeCountryArrivals(existing.arrivals);
        else if (saved?.hasArrivals) nextRow.arrivals = clone(saved.arrivals);
      }
    }
    if (index >= 0) rows[index] = nextRow;
    else rows.push(nextRow);
    applied.push({ key: change.key, kind: change.kind, id: change.id, resolution });
  }
  if (racesTouched) {
    data.catalog ??= {};
    data.catalog.races = normalizeRacesCatalog(data.catalog.races);
  }
  if (marketConditionsTouched && data.catalog?.marketEconomy) {
    const conditions = Array.isArray(data.catalog.marketEconomy.conditions) ? data.catalog.marketEconomy.conditions : [];
    if (!conditions.some((entry) => entry?.id === "stable")) {
      const defaultStable = DEFAULT_MARKET_CONDITIONS.find((entry) => entry.id === "stable");
      conditions.unshift(normalizeMarketCondition(defaultStable ?? { id: "stable", label: "Стабильно" }));
      data.catalog.marketEconomy.conditions = conditions;
    }
  }
  return { ok: true, applied, count: applied.length, packId: plan.pack.id, packVersion: plan.pack.version };
}

export function normalizeContentDoctrines(rows = []) {
  return (Array.isArray(rows) ? rows : []).map((row) => normalizeDoctrineEntry(row, String(row?.contentSource ?? row?.source ?? ""), row?.contentVersion ?? row?.version ?? 1)).filter(Boolean).slice(0, 500);
}
