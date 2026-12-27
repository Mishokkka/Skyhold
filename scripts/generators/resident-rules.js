import { toNumber } from "../data/utils.js";

export const ATTRIBUTE_META = {
  strength: { short: "С", label: "Сила", color: "var(--fbls-worker-strength)" },
  agility: { short: "Л", label: "Ловкость", color: "var(--fbls-worker-agility)" },
  wits: { short: "Р", label: "Разум", color: "var(--fbls-worker-wits)" },
  empathy: { short: "Э", label: "Эмпатия", color: "var(--fbls-worker-empathy)" }
};

export const ATTRIBUTE_ORDER = ["strength", "agility", "wits", "empathy"];
export const RESIDENT_ATTRIBUTE_MIN = 1;
export const RESIDENT_ATTRIBUTE_MAX = 6;
export const GENERATED_ATTRIBUTE_CAP = 5;

export const AGE_GROUP_ATTRIBUTE_BUDGETS = Object.freeze({
  "Ре": 10,
  "Мл": 15,
  "Вз": 14,
  "Ст": 13
});

export function normalizeResidentAttribute(value, fallback = 3) {
  const missing = value === null || value === undefined || String(value).trim() === "";
  const parsed = missing ? Number.NaN : Number(value);
  const safeFallback = Number.isFinite(Number(fallback)) ? Number(fallback) : 3;
  const numeric = Number.isFinite(parsed) ? parsed : safeFallback;
  return Math.max(RESIDENT_ATTRIBUTE_MIN, Math.min(RESIDENT_ATTRIBUTE_MAX, Math.floor(numeric)));
}

export function adjustResidentAttributesForAgeTransition(attrs = {}, fromGroup = "", toGroup = "", { random = Math.random } = {}) {
  const fromBudget = Number(AGE_GROUP_ATTRIBUTE_BUDGETS[fromGroup]);
  const toBudget = Number(AGE_GROUP_ATTRIBUTE_BUDGETS[toGroup]);
  const next = Object.fromEntries(ATTRIBUTE_ORDER.map((key) => [key, normalizeResidentAttribute(attrs?.[key], 3)]));
  if (!Number.isFinite(fromBudget) || !Number.isFinite(toBudget) || fromGroup === toGroup) return { attributes: next, changes: [] };

  const changeByKey = new Map();
  let remaining = Math.abs(toBudget - fromBudget);
  const direction = Math.sign(toBudget - fromBudget);
  while (remaining > 0 && direction !== 0) {
    const candidates = ATTRIBUTE_ORDER.filter((key) => (
      direction > 0 ? next[key] < GENERATED_ATTRIBUTE_CAP : next[key] > RESIDENT_ATTRIBUTE_MIN
    ));
    if (!candidates.length) break;
    const rolled = Number(typeof random === "function" ? random() : Math.random());
    const bounded = Number.isFinite(rolled) ? Math.max(0, Math.min(0.999999999, rolled)) : 0;
    const key = candidates[Math.floor(bounded * candidates.length)];
    next[key] += direction;
    changeByKey.set(key, (changeByKey.get(key) ?? 0) + direction);
    remaining -= 1;
  }

  return {
    attributes: next,
    changes: ATTRIBUTE_ORDER.filter((key) => changeByKey.has(key)).map((key) => ({ key, delta: changeByKey.get(key) }))
  };
}

export const AGE_THRESHOLDS = {
  human: { young: 18, adult: 30, old: 55, max: 70 },
  elf: { young: 18, adult: 30, old: 90, max: 200 },
  halfElf: { young: 16, adult: 26, old: 80, max: 85 },
  dwarf: { young: 30, adult: 60, old: 100, max: 140 },
  thinOrc: { young: 10, adult: 20, old: 30, max: 40 },
  goblin: { young: 10, adult: 20, old: 30, max: 40 },
  volkolak: { young: 15, adult: 25, old: 40, max: 55 },
  halfling: { young: 18, adult: 30, old: 55, max: 70 },
  mortar: { young: 0, adult: 0, old: 120, max: 200 }
};

export function detectRaceKeyFromText(race = "", subrace = "") {
  const exact = String(race ?? "").trim();
  if (exact && Object.hasOwn(AGE_THRESHOLDS, exact)) return exact;
  const raw = `${race} ${subrace}`.toLowerCase();
  if (raw.includes("полуэльф") || raw.includes("halfelf") || raw.includes("half-elf")) return "halfElf";
  if (raw.includes("эльф") || /\belf\b/.test(raw)) return "elf";
  if (raw.includes("дварф") || raw.includes("дворф") || /\bdwarf\b/.test(raw)) return "dwarf";
  if (raw.includes("гоблин") || /\bgoblin\b/.test(raw)) return "goblin";
  if (raw.includes("волколак") || /\bvolkolak\b/.test(raw)) return "volkolak";
  if (raw.includes("орк") || /\borc\b/.test(raw)) return "thinOrc";
  if (raw.includes("полурослик") || raw.includes("halfling")) return "halfling";
  if (raw.includes("мортар") || raw.includes("mortar")) return "mortar";
  if (raw.includes("человек") || raw.includes("люди") || /\bhuman\b/.test(raw)) return "human";
  return "";
}

export function resolveCatalogRaceId(race = "", subrace = "", racesCatalog = null) {
  const query = String(race ?? "").trim().toLowerCase();
  if (query && Array.isArray(racesCatalog)) {
    const matched = racesCatalog.find((entry) => entry && (
      String(entry.id ?? "").trim().toLowerCase() === query
      || String(entry.label ?? "").trim().toLowerCase() === query
    ));
    if (matched?.id && Object.hasOwn(AGE_THRESHOLDS, matched.id)) return matched.id;
  }
  return detectRaceKeyFromText(race, subrace);
}

export function raceKeyFromResident(person = {}) {
  return raceKeyFromRace(person?.race, person?.subrace, person?.raceId);
}

export function raceKeyFromRace(race = "", subrace = "", raceId = "") {
  const canonical = String(raceId ?? "").trim();
  if (canonical && Object.hasOwn(AGE_THRESHOLDS, canonical)) return canonical;
  const detected = detectRaceKeyFromText(race, subrace);
  if (detected) return detected;
  return "human";
}

export function ageThresholdsFor(raceKey = "human") {
  return AGE_THRESHOLDS[raceKey] ?? AGE_THRESHOLDS.human;
}

export function clampAgeForRace(age, race = "", subrace = "", raceId = "") {
  const key = raceKeyFromRace(race, subrace, raceId);
  const t = ageThresholdsFor(key);
  const parsed = Number(age);
  if (!Number.isFinite(parsed)) return t.adult;
  return Math.max(0, Math.min(t.max, Math.floor(parsed)));
}

export function normalizeStoredAge(age, race = "", subrace = "", raceId = "") {
  const key = raceKeyFromRace(race, subrace, raceId);
  const t = ageThresholdsFor(key);
  const parsed = Number(age);
  if (!Number.isFinite(parsed)) return t.adult;
  return Math.max(0, Math.min(10000, Math.floor(parsed)));
}

export function ageGroupFromAge(age, race = "", subrace = "", raceId = "") {
  const key = raceKeyFromRace(race, subrace, raceId);
  const t = ageThresholdsFor(key);
  const value = normalizeStoredAge(age, race, subrace, raceId);
  if (value < t.young) return "Ре";
  if (value < t.adult) return "Мл";
  if (value < t.old) return "Вз";
  return "Ст";
}

export function representativeAgeForGroup(group = "Вз", race = "", subrace = "", raceId = "") {
  const key = raceKeyFromRace(race, subrace, raceId);
  const t = ageThresholdsFor(key);
  if (group === "Ре") return Math.max(0, Math.floor(t.young * 0.65));
  if (group === "Мл") return t.young;
  if (group === "Ст") return t.old;
  return t.adult;
}

export function attributeSummary(attrs = {}) {
  const rawValues = ATTRIBUTE_ORDER.map((key) => toNumber(attrs[key], 0));
  if (rawValues.every((value) => value <= 0)) return "Характеристики не заданы";
  return ATTRIBUTE_ORDER.map((key) => `${ATTRIBUTE_META[key].short}${toNumber(attrs[key], 0)}`).join(" · ");
}

export function outstandingAttributeKeys(attrs = {}) {
  return ATTRIBUTE_ORDER.filter((key) => toNumber(attrs[key], 0) >= 5);
}

export function workerTypeFromAttributes(attrs = {}) {
  const keys = outstandingAttributeKeys(attrs);
  if (!keys.length) return "Разнорабочий";

  const id = keys.join("+");
  const labels = {
    strength: "Силач",
    agility: "Ловкач",
    wits: "Умелец",
    empathy: "Переговорщик",
    "strength+agility": "Строитель",
    "strength+wits": "Механик",
    "strength+empathy": "Бригадир",
    "agility+wits": "Ремесленник",
    "agility+empathy": "Посыльный",
    "wits+empathy": "Управленец",
    "strength+agility+wits": "Мастеровой",
    "agility+wits+empathy": "Агент",
    "strength+wits+empathy": "Старшина",
    "strength+agility+empathy": "Полевой вожак",
    "strength+agility+wits+empathy": "Мастер на все руки"
  };
  return labels[id] ?? "Универсал";
}


export const SOCIAL_BACKGROUND_OPTIONS = [
  "крестьянин", "батрак", "пастух", "садовник", "огородник", "виноградарь", "рыбак", "охотник", "сборщик", "пчеловод", "травник", "водонос", "молочник", "сыровар", "скотник", "коновал",
  "мельник", "пекарь", "повар", "кок", "трактирщик", "пивовар", "мясник", "коптильщик", "солильщик", "кладовщик припасов",
  "лесоруб", "плотник", "столяр", "каменщик", "землекоп", "строитель", "кровельщик", "печник", "чернорабочий", "грузчик", "возчик", "такелажник", "канатчик", "дорожник", "мостовщик",
  "шахтер", "рудокоп", "каменотес", "карьерщик", "плавильщик", "углежог", "кузнец", "оружейник", "бронник", "слесарь", "жестянщик", "литейщик", "кожевник", "сапожник", "портной", "ткач", "красильщик", "гончар", "стеклодув", "ювелир", "резчик", "переплетчик",
  "ремесленник", "мастеровой", "механик", "инженер", "часовщик", "приборист", "чертежник", "ученик", "подмастерье", "лаборант", "изобретатель-самоучка",
  "писарь", "счетовод", "архивист", "картограф", "учитель", "гувернер", "переводчик", "вестовой", "почтальон", "лавочник", "мелкий торговец", "торговец", "коммивояжер", "меняла", "ростовщик", "оценщик", "аукционист",
  "банщик", "лекарь", "цирюльник", "повитуха", "аптекарь", "костоправ", "сиделка", "санитар", "гробовщик", "жрец", "сакердот", "паломник", "могильщик", "певчий", "храмовый служка", "еретик",
  "солдат", "ветеран", "наемник", "сторож", "дозорный", "егерь", "дезертир", "канонир", "сапер", "тюремщик", "палач", "телохранитель", "ополченец", "мушкетер", "разведчик",
  "матрос", "моряк", "рулевой", "боцман", "навигатор", "лоцман", "юнга", "портовый рабочий", "крановщик", "контрабандист", "корабельный плотник", "корабельный лекарь",
  "слуга", "дворецкий", "горничная", "кучер", "садовый сторож", "прачка", "няня", "домоправитель", "курьер", "посыльный", "ночной сторож",
  "нищий", "сирота", "вдовец", "погорелец", "беженец", "изгнанник", "беглый должник", "разоренный лавочник", "бывший каторжник", "амнистированный", "безземельный дворянин", "разжалованный чиновник",
  "вор", "карманник", "мошенник", "скупщик краденого", "бродяга", "игрок", "артист", "музыкант", "актер", "фокусник", "акробат", "шут", "уличный рассказчик"
];

export function socialBackgroundOptions(current = "") {
  const selected = String(current ?? "").trim();
  const collator = new Intl.Collator("ru", { sensitivity: "base" });
  const sorted = [...SOCIAL_BACKGROUND_OPTIONS].sort((a, b) => collator.compare(a, b));
  const options = ["", ...sorted].map((value) => ({
    value,
    label: value || "Не указано",
    selected: value === selected
  }));
  if (selected && !options.some((item) => item.value === selected)) options.push({ value: selected, label: `${selected} (свое)`, selected: true });
  return options;
}

export function workerTypeStyleFromAttributes(attrs = {}) {
  const keys = outstandingAttributeKeys(attrs);
  if (!keys.length) return "";
  if (keys.length === 1) return `background: ${ATTRIBUTE_META[keys[0]].color}; color: var(--fbls-text-strong);`;

  const stops = keys.map((key, index) => {
    const pct = keys.length === 1 ? 0 : Math.round((index / (keys.length - 1)) * 100);
    return `${ATTRIBUTE_META[key].color} ${pct}%`;
  }).join(", ");

  return `background: linear-gradient(90deg, ${stops}); color: var(--fbls-text-strong);`;
}

export const CANONICAL_BELIEFS = Object.freeze([
  "Стальная Вера (Ржавый)",
  "Стальная Вера (Младой)",
  "Багровая Щука (Янтарная)",
  "Багровая Щука (Андриаты)",
  "Тримунэлия",
  "Рамбар",
  "Фаэлиранство",
  "Критики",
  "Прочие религии",
  "Замуд"
]);

const EXACT_BELIEF_ALIASES = Object.freeze({
  "стальная вера (ржавый)": "Стальная Вера (Ржавый)",
  "ржавый": "Стальная Вера (Ржавый)",
  "стальная вера": "Стальная Вера (Ржавый)",
  "стальная вера (младой)": "Стальная Вера (Младой)",
  "младой": "Стальная Вера (Младой)",
  "багровая щука (янтарная)": "Багровая Щука (Янтарная)",
  "багровая щука": "Багровая Щука (Янтарная)",
  "багровая щука (андриаты)": "Багровая Щука (Андриаты)",
  "тримунэлия": "Тримунэлия",
  "рамбар": "Рамбар",
  "фаэлиранство": "Фаэлиранство",
  "критики": "Критики",
  "скепсис": "Критики",
  "прочие религии": "Прочие религии",
  "замуд": "Замуд"
});

export function normalizeBelief(value = "") {
  const raw = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!raw) return "";
  const key = raw.toLowerCase();
  return Object.hasOwn(EXACT_BELIEF_ALIASES, key) ? EXACT_BELIEF_ALIASES[key] : raw;
}
