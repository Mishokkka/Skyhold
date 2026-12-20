import { canReadConstructionCrew } from "../../../data/access-guard.js";

const labels = Object.freeze({
  "audio.mode": "Режим звука", "audio.src": "Файл звука", "audio.playlistId": "Список воспроизведения",
  "audio.soundId": "Звук", "audio.volume": "Громкость", "audio.loop": "Повторять",
  "medical.enabled": "Лечение доступно", "medical.maxPatients": "Предел пациентов",
  "medical.patientsPerEfficiency": "Пациентов на единицу эффективности",
  name: "Название", notes: "Заметки", description: "Описание", icon: "Значок", img: "Изображение",
  visibility: "Видимость", audioTrack: "Звуковая дорожка", contents: "Содержимое", constructionCrewId: "Стройбригада",
  overtimeAllowed: "Разрешить обычные переработки (двойная оплата, штраф морали)",
  "defense.thresholdMode": "Режим порога обороны",
  "activation.thresholdMode": "Режим порога службы",
  repeatSettlementEffects: "Повторять эффекты поселения", lifecycle: "Состояние", condition: "Повреждения",
  buildProgress: "Ход строительства", buildTarget: "Объём строительства", buildDifficulty: "Сложность строительства",
  materialCosts: "Материалы", baseUpkeepMonthlyCopper: "Основное содержание, медь в месяц",
  operatingUpkeepMonthlyCopper: "Рабочее содержание, медь в месяц", wageDailyCopper: "Оплата труда, медь в день",
  requiredBuildingIds: "Обязательные постройки", requiredAnyBuildingIds: "Достаточно одной из построек",
  prerequisiteModes: "Когда нужны постройки", workerProfile: "Требования к работникам",
  workerAdmissionOverrideIds: "Работники с особым допуском", operations: "Состав работ",
  "storage.capacity": "Вместимость склада", "housing.capacity": "Вместимость жилья", "labor.capacityQd": "Предел труда, QD",
  "storage.profileId": "Профиль хранения", "storage.profileLabel": "Название профиля хранения",
  "storage.shelfLifeMultiplier": "Множитель срока хранения",
  "storage.security": "Охрана склада", "storage.quality": "Качество склада", "storage.autoReceive": "Принимать автоматически",
  "storage.profilePerishableFood": "Профиль для скоропортящейся еды", "storage.profileRequiresStaff": "Профиль требует персонал",
  "storage.profileCapacityMultiplier": "Коэффициент нагрузки профиля", "storage.profileResourceIds": "Ресурсы профиля",
  "storage.profileCategoryTags": "Категории профиля", "storage.profileMarketTags": "Рыночные теги профиля",
  "housing.comfort": "Удобство", "housing.staffedComfort": "Удобство при обслуживании", "housing.quality": "Качество",
  "housing.notes": "Заметки по жилью",
  "defense.base": "Базовая оборона", "defense.perStep": "Бонус обороны за шаг", "defense.workerStep": "Шаг работников обороны",
  "defense.combatTag": "Боевой тег",
  "bonuses.food": "Бонус: Еда", "bonuses.technology": "Бонус: Технологии", "bonuses.culture": "Бонус: Культура", "bonuses.war": "Бонус: Война",
  "requirements.food": "Требование: Еда", "requirements.technology": "Требование: Технологии",
  "requirements.culture": "Требование: Культура", "requirements.war": "Требование: Война",
  "functions.production": "Функция: Производство", "functions.income": "Функция: Доход", "functions.defense": "Функция: Оборона",
  "functions.housing": "Функция: Жильё", "functions.storage": "Функция: Склад", "functions.culture": "Функция: Культура",
  "functions.medical": "Функция: Лечение",
  "activation.minWorkers": "Минимум работников", "activation.minOperationalQd": "Минимум труда для работы, QD",
  "activation.requiresMeaningfulResult": "Требуется значимый результат", "activation.anyWorkingFunction": "Достаточно любой рабочей функции",
  "activation.harmWhileOperational": "Вред при работе",
  "repair.active": "Идёт ремонт", "repair.fromCondition": "Повреждения до ремонта", "repair.progress": "Ход ремонта",
  "repair.target": "Объём ремонта", "repair.startedAt": "Начало ремонта",
  "special.kind": "Особый тип", "special.data": "Параметры особого типа",
  enabled: "Включено", preferredRoomId: "Куда складывать результат", recipeId: "Рецепт", cropId: "Культура",
  useWorkerQualification: "Учитывать квалификацию работников",
  autoSow: "Сеять автоматически", "orders.slaughterQty": "Голов к забою", "orders.shearQty": "Голов к стрижке",
  "orders.slaughterBreedingMales": "Племенных самцов к забою", feedingMode: "Кормление", feedPriority: "Кому корм в первую очередь"
});

export function choices(entries) {
  return entries.map(([value, label]) => ({ value, label }));
}

const conditions = choices([["intact", "Целое"], ["damaged", "Повреждено"], ["heavilyDamaged", "Сильно повреждено"], ["destroyed", "Разрушено"]]);
export const visibilityChoices = choices([["public", "Видно игрокам"], ["gm", "Только ГМу"]]);
const fieldChoices = {
  "defense.thresholdMode": choices([["", "Как у здания"], ["calendar", "По календарю"], ["fixed", "Фиксированный"]]),
  "activation.thresholdMode": choices([["calendar", "По календарю"], ["fixed", "Фиксированный"]]),
  visibility: visibilityChoices, condition: conditions, "repair.fromCondition": conditions,
  lifecycle: choices([["planned", "Проект"], ["building", "Строится"], ["active", "Действует"], ["disabled", "Отключено"], ["abandoned", "Заброшено"]]),
  feedingMode: choices([["seasonal", "По сезону"], ["stored", "Из запасов"]]),
  feedPriority: choices([["adults", "Взрослые"], ["young", "Молодняк"]])
};
const jsonFields = new Set(["operations", "contents", "materialCosts", "prerequisiteModes", "workerProfile"]);
const listFields = new Set(["requiredBuildingIds", "requiredAnyBuildingIds", "workerAdmissionOverrideIds"]);
const booleanFields = new Set(["overtimeAllowed", "repeatSettlementEffects", "enabled", "autoSow", "useWorkerQualification"]);
const wholeFields = new Set(["buildProgress", "buildTarget", "baseUpkeepMonthlyCopper", "operatingUpkeepMonthlyCopper",
  "wageDailyCopper", "orders.slaughterQty", "orders.shearQty", "orders.slaughterBreedingMales"]);
const jsonArrays = new Set(["operations", "contents", "materialCosts"]);
const numericTypes = ["integer", "whole", "nullableWhole", "number", "nonnegative", "positive", "capacityMultiplier"];

export function buildingField(path, value, { kind, options = fieldChoices[path], label = labels[path] ?? path, disabled = false, hint = "" } = {}) {
  const type = kind ?? (jsonFields.has(path) ? "record" : listFields.has(path) ? "idList"
    : booleanFields.has(path) ? "boolean" : path === "buildDifficulty" ? "integer" : wholeFields.has(path) ? "whole" : "string");
  const number = numericTypes.includes(type);
  const json = type === "record";
  const multiline = json || type === "idList" || ["notes", "description"].includes(path);
  const selected = options?.some((choice) => choice.value === value);
  return {
    path, label, disabled, hint, type, multiline, checkbox: type === "boolean", checkboxValue: value === true,
    inputType: number ? "number" : "text",
    step: ["whole", "integer", "nullableWhole"].includes(type) ? "1" : "any",
    numeric: number, minZero: number && !["number", "integer"].includes(type),
    value: json ? JSON.stringify(value ?? (jsonArrays.has(path) ? [] : {}), null, 2)
      : type === "idList" ? (value ?? []).join("\n") : value ?? "",
    select: Boolean(options), options: options?.map((row, index) => ({ ...row, selected: selected ? value === row.value : index === 0 }))
  };
}

const gmGroups = {
  public: { title: "Описание и доступ", fields: ["name", "notes", "description", "icon", "img", "visibility", "audioTrack", "audio"] },
  project: { title: "Строительство и ремонт", fields: ["lifecycle", "condition", "buildProgress", "buildTarget", "buildDifficulty",
    "materialCosts", "constructionCrewId", "repair"] },
  finance: { title: "Финансы", fields: ["baseUpkeepMonthlyCopper", "operatingUpkeepMonthlyCopper", "wageDailyCopper"] },
  work: { title: "Работа и допуск", fields: ["labor", "overtimeAllowed", "operations", "activation", "workerProfile", "workerAdmissionOverrideIds"] },
  site: { title: "Склад, жильё, лечение и оборона", fields: ["storage", "housing", "medical", "defense", "contents"] },
  effects: { title: "Функции и требования", fields: ["bonuses", "requirements", "requiredBuildingIds", "requiredAnyBuildingIds",
    "prerequisiteModes", "functions", "repeatSettlementEffects", "special"] }
};

function crewOptions(holding, building, user) {
  const crews = (holding?.constructionCrews ?? []).filter((crew) => crew?.id && canReadConstructionCrew(holding, crew, user));
  const entries = [["", "Не назначена"], ...crews.map((crew, index) => [crew.id, crew.name || `Стройбригада ${index + 1}`])];
  if (user?.isGM && building?.constructionCrewId && !entries.some(([id]) => id === building.constructionCrewId)) {
    entries.push([building.constructionCrewId, `${building.constructionCrewId} (не найдена)`]);
  }
  return choices(entries);
}

export function describeInstanceFields(building, policy, { holding, user } = {}) {
  const gm = Boolean(policy?.gmInstance);
  const allowed = policy?.gmInstance ?? policy?.instance ?? [];
  const fields = allowed.flatMap((field) => {
    if (!gm && field === "operations") return [];
    if (policy.gmSections?.[field]) return Object.entries(policy.gmSections[field]).map(([key, kind]) => {
      const path = `${field}.${key}`;
      const value = building[field]?.[key] ?? (kind === "thresholdMode" ? "calendar" : undefined);
      const inactiveNote = (field === "storage" && !building.functions?.storage) || (field === "housing" && !building.functions?.housing)
        ? "Для сохранения включите соответствующую функцию здания." : "";
      const baseHint = key === "capacity" ? "0 = безлимит" : kind === "nullableWhole" ? "Пустое поле оставляет труд без общего предела." : "";
      const hint = [baseHint, inactiveNote].filter(Boolean).join(" ");
      return buildingField(path, value, { kind, hint });
    });
    if (field === "constructionCrewId") {
      return [buildingField(field, building.constructionCrewId ?? "", { options: crewOptions(holding, building, user) })];
    }
    return [buildingField(field, field === "operations" ? building.production.operations : building[field])];
  });
  if (!gm) return [{ fields }];
  const groups = Object.values(gmGroups).map(({ title, fields: keys }) => ({ title,
    fields: fields.filter(({ path }) => keys.includes(path.split(".")[0])) }));
  const grouped = new Set(groups.flatMap(({ fields }) => fields.map(({ path }) => path)));
  const other = fields.filter(({ path }) => !grouped.has(path));
  if (other.length) groups.push({ title: "Дополнительные поля", fields: other });
  return groups;
}

export function parseBuildingFields(entries) {
  const patch = {};
  for (const { path, type, value } of entries) {
    let parsed = type === "optionalThresholdMode" && value === "" ? null : value;
    if (type === "record") parsed = JSON.parse(value);
    if (type === "idList") parsed = value.split(/[,\n]+/).map((id) => id.trim()).filter(Boolean);
    if (numericTypes.includes(type)) {
      if (value === "" && type !== "nullableWhole") throw new TypeError("Заполните числовое поле.");
      parsed = value === "" ? null : Number(value);
      if (parsed !== null && !Number.isFinite(parsed)) throw new TypeError("Укажите число.");
    }
    const [field, key] = path.split(".");
    if (key) (patch[field] ??= {})[key] = parsed;
    else patch[field] = parsed;
  }
  return patch;
}
