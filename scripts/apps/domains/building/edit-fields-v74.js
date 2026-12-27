import { canReadConstructionCrew } from "../../../data/access-guard.js";
import { HIRING_AGENCY_PROFILE_LABELS, HIRING_AGENCY_PROFILES, normalizeHiringProfile } from "../../../data/hiring-profiles.js";

const labels = Object.freeze({
  "audio.mode": "Режим звука", "audio.src": "Файл звука", "audio.playlistId": "Список воспроизведения",
  "audio.soundId": "Звук", "audio.volume": "Громкость", "audio.loop": "Повторять",
  "medical.enabled": "Лечение доступно", "medical.maxPatients": "Предел пациентов",
  "medical.patientsPerEfficiency": "Пациентов на единицу эффективности",
  name: "Название", notes: "Заметки", description: "Описание", icon: "Значок", img: "Изображение",
  visibility: "Видимость", audioTrack: "Звуковая дорожка", contents: "Содержимое", constructionCrewId: "Стройбригада",
  hiringProfile: "Профиль найма (кого искать)",
  overtimeAllowed: "Разрешить обычные переработки (двойная оплата, штраф морали)",
  "defense.thresholdMode": "Режим порога обороны",
  "activation.thresholdMode": "Режим порога службы",
  repeatSettlementEffects: "Повторять эффекты поселения", lifecycle: "Состояние", condition: "Повреждения",
  buildProgress: "Ход строительства", buildTarget: "Объём строительства", buildDifficulty: "Сложность строительства",
  materialCosts: "Материалы", baseUpkeepMonthlyCopper: "Основное содержание, ММ/дес.",
  operatingUpkeepMonthlyCopper: "Рабочее содержание, ММ/дес.", wageDailyCopper: "Оплата труда, медь в день",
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
  "functions.housing": "Жильё", "functions.storage": "Склад", "functions.culture": "Культура / Досуг",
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
  hiringProfile: choices(HIRING_AGENCY_PROFILES.map((value) => [value, HIRING_AGENCY_PROFILE_LABELS[value]])),
  lifecycle: choices([["planned", "Проект"], ["building", "Строится"], ["active", "Действует"], ["disabled", "Отключено"], ["abandoned", "Заброшено"]]),
  feedingMode: choices([["seasonal", "По сезону"], ["stored", "Из запасов"]]),
  feedPriority: choices([["adults", "Взрослые"], ["young", "Молодняк"]])
};
const booleanFields = new Set(["overtimeAllowed", "repeatSettlementEffects", "enabled", "autoSow", "useWorkerQualification"]);
const wholeFields = new Set(["buildProgress", "buildTarget", "baseUpkeepMonthlyCopper", "operatingUpkeepMonthlyCopper",
  "wageDailyCopper", "orders.slaughterQty", "orders.shearQty", "orders.slaughterBreedingMales"]);
const numericTypes = ["integer", "whole", "nullableWhole", "nullableNonnegative", "number", "nonnegative", "positive", "capacityMultiplier", "tenday"];

export function buildingField(path, value, { kind, options = fieldChoices[path], label = labels[path] ?? path, disabled = false, hint = "" } = {}) {
  const type = kind ?? (booleanFields.has(path) ? "boolean" : path === "buildDifficulty" ? "integer" : wholeFields.has(path) ? "whole" : "string");
  const number = numericTypes.includes(type);
  const multiline = ["notes", "description", "housing.notes"].includes(path);
  const selected = options?.some((choice) => choice.value === value);
  return {
    path, label, disabled, hint, type, multiline, checkbox: type === "boolean", checkboxValue: value === true,
    inputType: number ? "number" : "text",
    step: ["whole", "integer", "nullableWhole"].includes(type) ? "1" : "any",
    numeric: number, minZero: number && !["number", "integer"].includes(type),
    value: value ?? "",
    select: Boolean(options), options: options?.map((row, index) => ({ ...row, selected: selected ? value === row.value : index === 0 }))
  };
}


function crewOptions(holding, building, user) {
  const crews = (holding?.constructionCrews ?? []).filter((crew) => crew?.id && canReadConstructionCrew(holding, crew, user));
  const entries = [["", "Не назначена"], ...crews.map((crew, index) => [crew.id, crew.name || `Стройбригада ${index + 1}`])];
  if (user?.isGM && building?.constructionCrewId && !entries.some(([id]) => id === building.constructionCrewId)) {
    entries.push([building.constructionCrewId, `${building.constructionCrewId} (не найдена)`]);
  }
  return choices(entries);
}

export function describeInstanceFields(building, policy, { holding, user } = {}) {
  const allowed = policy?.gmInstance ?? policy?.instance ?? [];
  const fields = allowed.flatMap((field) => {
    if (field === "constructionCrewId") return [buildingField(field, building[field], { options: crewOptions(holding, building, user) })];
    if (field === "hiringProfile") {
      if (String(building.templateId || building.id) !== "hiring-agency") return [];
      return [buildingField(field, normalizeHiringProfile(building.hiringProfile), {
        hint: "Раз в месяц (каждый 3-й десятник) агентство подбирает 1–2 заявки по этому профилю в черновик ГМа."
      })];
    }
    if (policy.gmSections?.[field]) return Object.entries(policy.gmSections[field]).flatMap(([key, kind]) => {
      const path = `${field}.${key}`;
      if (["record", "leisure", "idList"].includes(kind) || path === "functions.medical") return [];
      const baseHint = key === "capacity" ? "0 = безлимит" : kind === "nullableWhole" ? "Пустое поле оставляет труд без общего предела." : "";
      const inactive = ["storage", "housing"].includes(field) && !building.functions?.[field];
      const hint = [baseHint, inactive && "Для сохранения включите соответствующую функцию здания."].filter(Boolean).join(" ");
      return [buildingField(path, building[field]?.[key], { kind, hint })];
    });
    if (["operations", "contents", "materialCosts", "workerProfile", "prerequisiteModes", "requiredBuildingIds",
      "requiredAnyBuildingIds", "workerAdmissionOverrideIds"].includes(field)) return [];
    if (field.endsWith("MonthlyCopper")) {
      const raw = building[field];
      const display = raw === "" ? "" : Number(((raw ?? 0) / 3).toFixed(2));
      return [buildingField(field, display, { kind: "tenday" })];
    }
    return [buildingField(field, building[field])];
  });
  return [{ fields }];
}

export function parseBuildingFields(entries) {
  const patch = {};
  for (const { path, type, value } of entries) {
    let parsed = type === "optionalThresholdMode" && value === "" ? null : value;
    if (numericTypes.includes(type)) {
      const nullable = type === "nullableWhole" || type === "nullableNonnegative";
      if (value === "" && !nullable) throw new TypeError("Заполните числовое поле.");
      parsed = value === "" ? null : Number(value);
      if (parsed !== null && !Number.isFinite(parsed)) throw new TypeError("Укажите число.");
      if (type === "tenday") parsed = Math.round(parsed * 3);
    }
    const [field, key] = path.split(".");
    if (key) (patch[field] ??= {})[key] = parsed;
    else patch[field] = parsed;
  }
  return patch;
}
