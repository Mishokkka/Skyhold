import { DEFAULT_RACES_CATALOG } from "../data/races.js";
import { CULTURE_NAMES, CULTURE_PROFILES } from "./name-pools.js";
import {
  TRAIT_BY_NAME,
  TRAIT_POOLS,
  WONDERWORKER_TRAIT_CHANCE_PERCENT,
  WONDERWORKER_TRAIT_NAME
} from "./trait-definitions.js";
import { makeId } from "../utils/id.js";
import {
  ageGroupFromAge,
  ageThresholdsFor,
  normalizeBelief,
  SOCIAL_BACKGROUND_OPTIONS
} from "./resident-rules.js";

export const RESIDENT_GENERATOR_OPTIONS = {
  cultures: [
    { value: "current", label: "Текущая зона владения" },
    { value: "random", label: "Случайно" },
    ...CULTURE_NAMES.map((name) => ({ value: name, label: name }))
  ],
  arrivals: [
    { value: "settlers", label: "Переселенцы" },
    { value: "workers", label: "Рабочие" },
    { value: "refugees", label: "Беженцы" },
    { value: "specialists", label: "Специалисты" },
    { value: "crew", label: "Команда корабля" },
    { value: "random", label: "Случайно" }
  ],
  ageModes: [
    { value: "normal", label: "Обычный разброс" },
    { value: "adults", label: "Только взрослые" },
    { value: "families", label: "С семьями" },
    { value: "young", label: "Молодые" }
  ],
  traitModes: [
    { value: "normal", label: "Обычные" },
    { value: "soft", label: "Мягкие" },
    { value: "danger", label: "Опасные" },
    { value: "none", label: "Без черт" }
  ]
};

const BACKGROUNDS = {
  settlers: ["крестьянин", "батрак", "пастух", "садовник", "огородник", "рыбак", "охотник", "сборщик", "пчеловод", "мельник", "пекарь", "повар", "возчик", "лавочник", "слуга", "ученик", "вдовец", "безземельный дворянин"],
  workers: ["каменщик", "плотник", "столяр", "лесоруб", "землекоп", "строитель", "кровельщик", "печник", "грузчик", "такелажник", "шахтер", "рудокоп", "карьерщик", "кузнец", "кожевник", "портной", "водонос", "чернорабочий"],
  refugees: ["беженец", "погорелец", "вдовец", "сирота", "разоренный лавочник", "дезертир", "изгнанник", "беглый должник", "паломник", "нищий", "бывший каторжник", "разжалованный чиновник", "прачка", "горничная"],
  specialists: ["писарь", "счетовод", "архивист", "лекарь", "аптекарь", "механик", "инженер", "чертежник", "учитель", "картограф", "мастеровой", "сакердот", "оружейник", "бронник", "ювелир", "оценщик", "переводчик", "повитуха"],
  crew: ["матрос", "моряк", "канонир", "рулевой", "боцман", "навигатор", "лоцман", "юнга", "кок", "корабельный плотник", "корабельный лекарь", "портовый рабочий", "контрабандист", "дозорный"],
  random: SOCIAL_BACKGROUND_OPTIONS
};

const FACE_BITS = [
  "узкое лицо", "широкое лицо", "резкие скулы", "мягкие черты лица", "крупный нос", "тонкий нос",
  "глубоко посаженные глаза", "прищуренные глаза", "бледное лицо", "смуглая кожа", "веснушки на щеках",
  "выступающий подбородок", "тонкие губы", "сломанный нос", "тяжелые веки", "круглые щеки"
];

const HAIR_BITS = [
  "темные прямые волосы", "светлые волнистые волосы", "рыжие волосы", "седые пряди", "короткие жесткие волосы",
  "густые вьющиеся волосы", "редеющие волосы", "выбритые виски", "густые брови", "тонкие брови",
  "черные спутанные волосы", "светлые редкие волосы", "длинные прямые волосы", "жесткая щетина", "аккуратная борода"
];

const BUILD_BITS = [
  "сухощавое телосложение", "коренастое телосложение", "широкие плечи", "узкие плечи", "высокий рост",
  "низкий рост", "жилистые руки", "крепкие запястья", "сутулая спина", "прямая осанка",
  "мощная шея", "тонкие пальцы", "тяжелая походка", "легкая походка", "непропорционально длинные руки"
];

const MARK_BITS = [
  "шрам на щеке", "шрам над бровью", "родимое пятно у глаза", "следы старых ожогов на руке", "выбитый зуб",
  "сбитые костяшки пальцев", "хромота после старой травмы", "кривоватая улыбка", "рассеченная губа", "слегка мутный глаз",
  "царапины на шее", "неровные ногти", "сломанный палец", "частые синяки на предплечьях", "шероховатая кожа ладоней"
];

export function generateResidents({ quantity = 3, culture = "current", arrival = "settlers", ageMode = "normal", traitMode = "normal", holding = null } = {}) {
  const count = clampNumber(quantity, 1, 20);
  const resolvedCulture = resolveCulture(culture, holding);
  const result = [];

  for (let i = 0; i < count; i += 1) {
    const arrivalKind = arrival === "random" ? pick(["settlers", "workers", "refugees", "specialists", "crew"]) : arrival;
    const actualCulture = resolvedCulture === "random" ? randomCulture() : resolvedCulture;
    result.push(generateResident({ culture: actualCulture, arrival: arrivalKind, ageMode, traitMode }));
  }

  return result;
}

export function generatorOptionSets(config = {}) {
  const withSelected = (items, selected) => items.map((item) => ({ ...item, selected: item.value === selected }));
  return {
    cultures: withSelected(RESIDENT_GENERATOR_OPTIONS.cultures, config.culture ?? "current"),
    arrivals: withSelected(RESIDENT_GENERATOR_OPTIONS.arrivals, config.arrival ?? "settlers"),
    ageModes: withSelected(RESIDENT_GENERATOR_OPTIONS.ageModes, config.ageMode ?? "normal"),
    traitModes: withSelected(RESIDENT_GENERATOR_OPTIONS.traitModes, config.traitMode ?? "normal")
  };
}

function generateResident({ culture, arrival, ageMode, traitMode }) {
  const profile = CULTURE_PROFILES[culture] ?? CULTURE_PROFILES["Нованд"];
  const raceData = rollRace(profile.raceWeights);
  const sex = raceData.sexMode === "neutral" ? "Н" : (chance(50) ? "М" : "Ж");
  const namePool = sex === "Н"
    ? [...(profile.male ?? []), ...(profile.female ?? [])]
    : (sex === "М" ? profile.male : profile.female);
  const firstName = pick(namePool);
  const surname = pick(profile.surnames);
  const age = rollAge(ageMode, raceData.race, arrival);
  const ageGroup = ageGroupFromAge(age, raceData.label, raceData.subrace);
  const attributes = rollAttributes(ageGroup, arrival);
  const background = pick(BACKGROUNDS[arrival] ?? BACKGROUNDS.settlers);
  const traits = rollTraits(traitMode, { ordinaryTraits: ageGroup !== "Ре" });
  const traitNames = traits.map((trait) => trait.name);
  const belief = normalizeBelief(rollBelief(profile, raceData.race));
  const moraleFromTraits = traits.reduce((sum, trait) => sum + Number(trait.morale || 0), 0);
  const id = makeId("person");

  return {
    id,
    name: `${firstName} ${surname}`,
    role: arrival === "crew" ? "Свободный член команды" : "Свободен",
    sex,
    age,
    ageGroup,
    culture,
    belief,
    background,
    race: raceData.label,
    subrace: raceData.subrace,
    militarySalaryModifier: 0,
    wageDailyOverrideCopper: null,
    volunteerLabor: false,
    volunteerReason: "",
    moraleBase: -1,
    moraleWork: 0,
    moraleHome: 0,
    moraleManual: 0,
    moraleDelta: -1 + moraleFromTraits,
    home: "Без жилья",
    attributes,
    traitsText: traitNames.join(", "),
    appearance: buildAppearance(raceData, ageGroup),
    status: "",
    notes: `Сгенерирован: ${arrivalLabel(arrival)}. Возраст: ${age}. Прошлое: ${background}. Верование: ${belief}.`
  };
}

function resolveCulture(culture, holding) {
  if (culture && culture !== "current") return culture;
  const region = String(holding?.overview?.region ?? "").trim();
  const found = CULTURE_NAMES.find((key) => region.toLowerCase().includes(key.toLowerCase()));
  if (found) return found;
  return "Нованд";
}

function randomCulture() {
  return pick(CULTURE_NAMES);
}

const DEFAULT_RACE_BY_ID = new Map(DEFAULT_RACES_CATALOG.map((row) => [row.id, row]));

function rollRace(weights = {}) {
  const source = weights && typeof weights === "object" ? weights : {};
  const hasExplicit = Object.keys(source).some((key) => Number(source[key]) > 0);
  const pool = hasExplicit
    ? source
    : { human: 79, elf: 7.7, halfElf: 3.3, dwarf: 6, thinOrc: 1, goblin: 1.2, volkolak: 0.6, halfling: 1, mortar: 0.2 };
  const pickKey = weightedPick(pool);
  const raceKey = pickKey === "other"
    ? pick(["thinOrc", "goblin", "volkolak", "halfling"])
    : (DEFAULT_RACE_BY_ID.has(pickKey) ? pickKey : "human");
  const def = DEFAULT_RACE_BY_ID.get(raceKey) ?? DEFAULT_RACE_BY_ID.get("human");
  const subraceEntries = Object.entries(def?.subraces ?? {}).filter(([, weight]) => Number(weight) > 0);
  const subrace = subraceEntries.length ? weightedPick(def.subraces) : "-";
  return {
    race: def.id,
    label: def.label,
    subrace,
    sexMode: def.sexMode === "neutral" ? "neutral" : "binary"
  };
}

function rollAge(mode, raceKey, arrival) {
  const t = ageThresholdsFor(raceKey);
  if (t.adult <= 0 && t.young <= 0) {
    const group = (mode === "adults" || mode === "young") ? "Вз" : weightedPick({ "Вз": 75, "Ст": 25 });
    return group === "Ст" ? randomInt(t.old, t.max) : randomInt(1, Math.max(1, t.old - 1));
  }
  const group = rollAgeGroup(mode, raceKey, arrival);
  if (group === "Ре") return randomInt(0, Math.max(0, t.young - 1));
  if (group === "Мл") return randomInt(t.young, Math.max(t.young, t.adult - 1));
  if (group === "Ст") return randomInt(t.old, t.max);
  return randomInt(t.adult, Math.max(t.adult, t.old - 1));
}

function rollAgeGroup(mode, raceKey, arrival) {
  if (mode === "adults") return "Вз";
  if (mode === "young") return "Мл";
  if (mode === "families") return weightedPick({ "Ре": 18, "Мл": 20, "Вз": 52, "Ст": 10 });
  if (["workers", "specialists", "crew"].includes(arrival)) return weightedPick({ "Мл": 25, "Вз": 62, "Ст": 13 });
  return weightedPick({ "Ре": 5, "Мл": 20, "Вз": 60, "Ст": 15 });
}

function rollAttributes(ageGroup, arrival) {
  const total = ageGroup === "Мл" ? 15 : ageGroup === "Ст" ? 13 : ageGroup === "Ре" ? 10 : 14;
  const minimum = ageGroup === "Ре" ? 1 : 2;
  const attrs = {
    strength: minimum,
    agility: minimum,
    wits: minimum,
    empathy: minimum
  };

  const preferred = preferredAttributes(arrival);
  const rareSixKey = chance(8) ? pick(["strength", "agility", "wits", "empathy"]) : null;
  let remaining = total - (minimum * 4);
  let guard = 0;

  while (remaining > 0 && guard < 100) {
    guard += 1;
    const key = pickWeightedAttribute(preferred);
    const cap = key === rareSixKey ? 6 : 5;
    if (attrs[key] >= cap) continue;
    attrs[key] += 1;
    remaining -= 1;
  }

  // Если предпочтения слишком часто уперлись в потолок, добиваем любой доступной характеристикой.
  while (remaining > 0) {
    const available = Object.keys(attrs).filter((key) => attrs[key] < (key === rareSixKey ? 6 : 5));
    if (!available.length) break;
    const key = pick(available);
    attrs[key] += 1;
    remaining -= 1;
  }

  return attrs;
}

function preferredAttributes(arrival) {
  if (arrival === "workers") return { strength: 5, agility: 2, wits: 1, empathy: 1 };
  if (arrival === "specialists") return { wits: 5, empathy: 2, agility: 1, strength: 1 };
  if (arrival === "crew") return { agility: 5, strength: 2, wits: 2, empathy: 1 };
  if (arrival === "refugees") return { empathy: 3, agility: 2, wits: 2, strength: 1 };
  return { strength: 1, agility: 1, wits: 1, empathy: 1 };
}

function pickWeightedAttribute(weights) {
  return weightedPick(weights);
}

function rollTraits(mode, { ordinaryTraits = true } = {}) {
  if (mode === "none") return [];

  const exceptional = chance(WONDERWORKER_TRAIT_CHANCE_PERCENT)
    ? [TRAIT_BY_NAME[WONDERWORKER_TRAIT_NAME.toLowerCase()]]
    : [];
  if (!ordinaryTraits) return exceptional.filter(Boolean);
  const count = weightedPickNumber({ 0: 45, 1: 44, 2: 10, 3: 1 });
  if (count <= 0) return exceptional.filter(Boolean);

  let names = [...TRAIT_POOLS.soft, ...TRAIT_POOLS.neutral];
  if (mode === "soft") names = [...TRAIT_POOLS.soft, ...TRAIT_POOLS.soft, ...TRAIT_POOLS.neutral.filter((name) => Number(TRAIT_BY_NAME[name.toLowerCase()]?.morale ?? 0) >= 0)];
  if (mode === "danger") names = [...TRAIT_POOLS.soft, ...TRAIT_POOLS.neutral, ...TRAIT_POOLS.dangerous, ...TRAIT_POOLS.dangerous];
  if (mode === "normal") names = [...TRAIT_POOLS.soft, ...TRAIT_POOLS.neutral, ...TRAIT_POOLS.dangerous];

  const result = [];
  const used = new Set();
  while (result.length < count && used.size < names.length) {
    const name = pick(names);
    if (used.has(name)) continue;
    used.add(name);
    const def = TRAIT_BY_NAME[name.toLowerCase()];
    if (def) result.push(def);
  }
  return [...result, ...exceptional.filter((trait) => trait && !used.has(trait.name))];
}

function rollBelief(profile, race) {
  const def = DEFAULT_RACE_BY_ID.get(race);
  const ownFaiths = def?.ownFaithWeights ?? {};
  const hasOwnFaiths = Object.values(ownFaiths).some((weight) => Number(weight) > 0);
  const countrySharePct = Number.isFinite(Number(def?.countrySharePct)) ? Number(def.countrySharePct) : 100;
  if (hasOwnFaiths && !chance(countrySharePct)) {
    return weightedPick(ownFaiths);
  }
  return weightedPick(profile.beliefs ?? { "Стальная Вера (Ржавый)": 60, "Прочие религии": 20, "Критики": 20 });
}

const MORTAR_APPEARANCE_BITS = [
  "потёртые латунные пластины корпуса", "тёмный воронёный панцирь со следами ремонта",
  "ровный матовый металлический корпус", "узкие световые прорези вместо глаз",
  "гравированные номера на плечевых щитках", "тихий мерный шорох сочленений"
];

function buildAppearance(raceData, ageGroup) {
  if (raceData.race === "mortar") {
    const bits = [pick(MORTAR_APPEARANCE_BITS), pick(MORTAR_APPEARANCE_BITS), "механическая выправка"];
    if (ageGroup === "Ст") bits.push("следы многовековой патины и латок");
    return Array.from(new Set(bits)).join(", ");
  }
  const bits = [pick(FACE_BITS), pick(HAIR_BITS), pick(BUILD_BITS)];
  if (chance(70)) bits.push(pick(MARK_BITS));
  if (raceData.race === "elf") bits.push("удлиненные черты лица");
  if (raceData.race === "halfElf") bits.push("чуть заостренные уши и мягкие черты");
  if (raceData.race === "dwarf") bits.push("плотная посадка корпуса");
  if (raceData.race === "thinOrc") bits.push("сухая жилистая фигура");
  if (raceData.race === "goblin") bits.push("маленький рост и крупные глаза");
  if (raceData.race === "volkolak") bits.push("звериная пластика и густые волосы");
  if (raceData.race === "halfling") bits.push("невысокий рост и живой взгляд");
  if (ageGroup === "Ст") bits.push("глубокие морщины");
  if (ageGroup === "Ре") bits.push("детские округлые черты");
  return Array.from(new Set(bits)).join(", ");
}

function arrivalLabel(value) {
  return RESIDENT_GENERATOR_OPTIONS.arrivals.find((item) => item.value === value)?.label ?? value;
}

function chance(percent) {
  return Math.random() * 100 < percent;
}

function pick(list) {
  return list[Math.floor(Math.random() * list.length)];
}

function weightedPick(weights) {
  const entries = Object.entries(weights).filter(([, weight]) => Number(weight) > 0);
  const total = entries.reduce((sum, [, weight]) => sum + Number(weight), 0);
  let roll = Math.random() * total;
  for (const [key, weight] of entries) {
    roll -= Number(weight);
    if (roll <= 0) return key;
  }
  return entries.at(-1)?.[0];
}

function weightedPickNumber(weights) {
  return Number(weightedPick(weights));
}

function clampNumber(value, min, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return min;
  return Math.max(min, Math.min(max, Math.floor(parsed)));
}

function randomInt(min, max) {
  const low = Math.ceil(min);
  const high = Math.floor(max);
  return Math.floor(Math.random() * (high - low + 1)) + low;
}
