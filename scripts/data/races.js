import { clone, toNumber } from "./utils.js";

export const CANONICAL_RACE_IDS = Object.freeze([
  "human",
  "elf",
  "halfElf",
  "dwarf",
  "thinOrc",
  "goblin",
  "volkolak",
  "halfling",
  "mortar"
]);

const CANONICAL_RACE_SET = new Set(CANONICAL_RACE_IDS);
const VALID_SEX_MODES = new Set(["binary", "neutral"]);

export const DEFAULT_RACES_CATALOG = Object.freeze([
  Object.freeze({
    id: "human",
    label: "Человек",
    sexMode: "binary",
    subraces: Object.freeze({ "Гвирл": 88, "Конкист": 12 }),
    countrySharePct: 100,
    ownFaithWeights: Object.freeze({}),
    notes: "Основное население большинства стран; вероисповедание следует распределению государства.",
    contentVersion: 1,
    contentSource: ""
  }),
  Object.freeze({
    id: "elf",
    label: "Эльф",
    sexMode: "binary",
    subraces: Object.freeze({ "Сенхедир": 80, "Аркандар": 20 }),
    countrySharePct: 50,
    ownFaithWeights: Object.freeze({ "Тримунэлия": 50, "Критики": 35, "Фаэлиранство": 15 }),
    notes: "Половина следует вере страны, остальные чаще сохраняют Тримунэлию, Критику или Фаэлиранство.",
    contentVersion: 1,
    contentSource: ""
  }),
  Object.freeze({
    id: "halfElf",
    label: "Полуэльф",
    sexMode: "binary",
    subraces: Object.freeze({}),
    countrySharePct: 65,
    ownFaithWeights: Object.freeze({ "Тримунэлия": 55, "Критики": 30, "Фаэлиранство": 15 }),
    notes: "Составляют примерно треть от эльфийской доли стран; после 80 лет стареют ускоренно.",
    contentVersion: 1,
    contentSource: ""
  }),
  Object.freeze({
    id: "dwarf",
    label: "Дварф",
    sexMode: "neutral",
    subraces: Object.freeze({ "Висверт": 80, "Галстер": 20 }),
    countrySharePct: 15,
    ownFaithWeights: Object.freeze({ "Рамбар": 92, "Критики": 8 }),
    notes: "Дварфидитизм (нейтральный пол Н); подавляющее большинство хранит культ Рамбара (Фильминда).",
    contentVersion: 1,
    contentSource: ""
  }),
  Object.freeze({
    id: "thinOrc",
    label: "Орк (тонкий)",
    sexMode: "binary",
    subraces: Object.freeze({}),
    countrySharePct: 40,
    ownFaithWeights: Object.freeze({ "Прочие религии": 65, "Тримунэлия": 25, "Критики": 10 }),
    notes: "Цивилизованные «тонкие» орки: караванщики, матросы и земледельцы.",
    contentVersion: 1,
    contentSource: ""
  }),
  Object.freeze({
    id: "goblin",
    label: "Гоблин",
    sexMode: "binary",
    subraces: Object.freeze({}),
    countrySharePct: 45,
    ownFaithWeights: Object.freeze({ "Прочие религии": 55, "Тримунэлия": 30, "Критики": 15 }),
    notes: "Охотники, проводники караванов и редкие городские ремесленники.",
    contentVersion: 1,
    contentSource: ""
  }),
  Object.freeze({
    id: "volkolak",
    label: "Волколак",
    sexMode: "binary",
    subraces: Object.freeze({}),
    countrySharePct: 25,
    ownFaithWeights: Object.freeze({ "Багровая Щука (Янтарная)": 55, "Прочие религии": 45 }),
    notes: "Священные братья Янтарной Щуки и почитатели Этты (Дети Подшёрстка).",
    contentVersion: 1,
    contentSource: ""
  }),
  Object.freeze({
    id: "halfling",
    label: "Полурослик",
    sexMode: "binary",
    subraces: Object.freeze({}),
    countrySharePct: 95,
    ownFaithWeights: Object.freeze({ "Критики": 100 }),
    notes: "Очень редкая раса, встречающаяся малыми общинами преимущественно в Нованде, Изуавере и Сиростьене.",
    contentVersion: 1,
    contentSource: ""
  }),
  Object.freeze({
    id: "mortar",
    label: "Мортар",
    sexMode: "neutral",
    subraces: Object.freeze({}),
    countrySharePct: 10,
    ownFaithWeights: Object.freeze({ "Критики": 70, "Прочие религии": 30 }),
    notes: "Гипер-редкие разумные конструкты (нейтральный пол Н, не бывают детьми); чаще встречаются во Флеченранде и Наэрдэре.",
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
    Object.defineProperty(result, key, {
      value: Math.min(maxWeight, Math.round(parsed * 100) / 100),
      enumerable: true, configurable: true, writable: true
    });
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
  const rawSexMode = String(source.sexMode ?? "").trim();
  const sexMode = VALID_SEX_MODES.has(rawSexMode) ? rawSexMode : (fallback?.sexMode ?? "binary");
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
    sexMode,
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
