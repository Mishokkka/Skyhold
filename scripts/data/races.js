import { clone, toNumber } from "./utils.js";

export const CANONICAL_RACE_IDS = Object.freeze([
  "human",
  "elf",
  "dwarf",
  "thinOrc",
  "goblin",
  "volkolak"
]);

const CANONICAL_RACE_SET = new Set(CANONICAL_RACE_IDS);

export const DEFAULT_RACES_CATALOG = Object.freeze([
  Object.freeze({
    id: "human",
    label: "Человек",
    subraces: Object.freeze({ "Гвирл": 90, "Конкист": 10 }),
    countrySharePct: 100,
    ownFaithWeights: Object.freeze({}),
    notes: "Основное население большинства стран; вероисповедание следует распределению государства.",
    contentVersion: 1,
    contentSource: ""
  }),
  Object.freeze({
    id: "elf",
    label: "Эльф",
    subraces: Object.freeze({ "Сенхедир": 75, "Аркандар": 25 }),
    countrySharePct: 60,
    ownFaithWeights: Object.freeze({ "Тримунэлия": 75, "Скепсис": 25 }),
    notes: "Частично перенимают местную веру, но часто сохраняют приверженность Тримунэлии.",
    contentVersion: 1,
    contentSource: ""
  }),
  Object.freeze({
    id: "dwarf",
    label: "Дварф",
    subraces: Object.freeze({ "Висверт": 80, "Галстер": 20 }),
    countrySharePct: 65,
    ownFaithWeights: Object.freeze({ "Рамбар": 80, "Народные святыни": 20 }),
    notes: "Значительная часть хранит культ Рамбара и ремесленные традиции независимо от страны.",
    contentVersion: 1,
    contentSource: ""
  }),
  Object.freeze({
    id: "thinOrc",
    label: "Орк (тонкий)",
    subraces: Object.freeze({}),
    countrySharePct: 50,
    ownFaithWeights: Object.freeze({ "Народные святыни": 70, "Скепсис": 30 }),
    notes: "Нередко держатся обособленных общинных обычаев или скепсиса.",
    contentVersion: 1,
    contentSource: ""
  }),
  Object.freeze({
    id: "goblin",
    label: "Гоблин",
    subraces: Object.freeze({}),
    countrySharePct: 45,
    ownFaithWeights: Object.freeze({ "Народные святыни": 65, "Скепсис": 35 }),
    notes: "Смешивают городские суеверия, народные святыни и прагматичный скепсис.",
    contentVersion: 1,
    contentSource: ""
  }),
  Object.freeze({
    id: "volkolak",
    label: "Волколак",
    subraces: Object.freeze({}),
    countrySharePct: 40,
    ownFaithWeights: Object.freeze({ "Народные святыни": 80, "Скепсис": 20 }),
    notes: "Чаще придерживаются старых общинных и природных почитаний.",
    contentVersion: 1,
    contentSource: ""
  })
]);

const DEFAULT_RACE_BY_ID = new Map(DEFAULT_RACES_CATALOG.map((row) => [row.id, row]));

function cleanText(value = "", maxLen = 120) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, maxLen);
}

export function normalizeWeightMap(source = null, { limit = 60, maxKeyLen = 120, allowedKeys = null, maxWeight = 10000 } = {}) {
  const result = {};
  if (!source || typeof source !== "object" || Array.isArray(source)) return result;
  let count = 0;
  for (const [rawKey, rawValue] of Object.entries(source)) {
    if (count >= limit) break;
    const key = cleanText(rawKey, maxKeyLen);
    if (!key) continue;
    if (allowedKeys && !allowedKeys.has(key)) continue;
    const parsed = Number(rawValue);
    if (!Number.isFinite(parsed) || parsed <= 0) continue;
    result[key] = Math.min(maxWeight, Math.round(parsed * 100) / 100);
    count += 1;
  }
  return result;
}

export function normalizeRaceEntry(row = {}, fallbackId = "") {
  const source = row && typeof row === "object" ? row : {};
  const id = String(source.id ?? fallbackId ?? "").trim();
  if (!CANONICAL_RACE_SET.has(id)) return null;
  const fallback = DEFAULT_RACE_BY_ID.get(id);
  const label = cleanText(source.label ?? source.name ?? fallback?.label ?? id, 120) || fallback?.label || id;
  const rawShare = source.countrySharePct;
  const parsedShare = rawShare === undefined || rawShare === null || rawShare === ""
    ? (fallback?.countrySharePct ?? 100)
    : Number(rawShare);
  const countrySharePct = Math.max(0, Math.min(100, Math.round(Number.isFinite(parsedShare) ? parsedShare : (fallback?.countrySharePct ?? 100))));
  const subraces = source.subraces && typeof source.subraces === "object" && !Array.isArray(source.subraces)
    ? normalizeWeightMap(source.subraces, { limit: 30, maxKeyLen: 80 })
    : clone(fallback?.subraces ?? {});
  const ownFaithWeights = source.ownFaithWeights && typeof source.ownFaithWeights === "object" && !Array.isArray(source.ownFaithWeights)
    ? normalizeWeightMap(source.ownFaithWeights, { limit: 60, maxKeyLen: 120 })
    : clone(fallback?.ownFaithWeights ?? {});
  return {
    id,
    label,
    subraces,
    countrySharePct,
    ownFaithWeights,
    notes: String(source.notes ?? source.description ?? fallback?.notes ?? "").trim().slice(0, 2000),
    contentVersion: Math.max(1, Math.floor(toNumber(source.contentVersion ?? source.version, 1))),
    contentSource: String(source.contentSource ?? source.source ?? "").trim().slice(0, 300)
  };
}

export function createDefaultRacesCatalog() {
  return DEFAULT_RACES_CATALOG.map((row) => normalizeRaceEntry(row, row.id));
}

export function normalizeRacesCatalog(source = null) {
  const byId = new Map();
  if (Array.isArray(source)) {
    for (const row of source) {
      const normalized = normalizeRaceEntry(row);
      if (normalized && !byId.has(normalized.id)) byId.set(normalized.id, normalized);
    }
  } else if (source && typeof source === "object") {
    const entries = Array.isArray(source.entries) ? source.entries : null;
    if (entries) {
      for (const row of entries) {
        const normalized = normalizeRaceEntry(row);
        if (normalized && !byId.has(normalized.id)) byId.set(normalized.id, normalized);
      }
    } else {
      for (const [id, row] of Object.entries(source)) {
        const normalized = normalizeRaceEntry(row, id);
        if (normalized && !byId.has(normalized.id)) byId.set(normalized.id, normalized);
      }
    }
  }
  return CANONICAL_RACE_IDS.map((id) => byId.get(id) ?? normalizeRaceEntry(DEFAULT_RACE_BY_ID.get(id), id));
}
