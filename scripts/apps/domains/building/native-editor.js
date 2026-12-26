import { readableWorkBuilding, hasHiddenServiceFunction } from "../../../data/access-guard.js";
import { allResourceDefs } from "../../../core/resources.js";
import { MATERIAL_GROUPS } from "../../../core/material-groups.js";
import { normalizeBuildingWorkerProfile, workerBackgroundGroupNames, workerProfileSummary } from "../../../engines/workers/building-qualification.js";
import { SOCIAL_BACKGROUND_OPTIONS } from "../../../generators/resident-rules.js";
import { TRAIT_DEFINITIONS } from "../../../generators/trait-definitions.js";
import { BUILDING_FIELD_POLICY } from "../building-commands/field-policy.js";
import { buildingField, choices, describeInstanceFields } from "./edit-fields-v74.js";
import { addRow, lineEditor, multiField, resourceRows } from "./line-editor.js";

const profiles = { housing: "Жильё", storage: "Склад", defense: "Оборона", culture: "Культура / Досуг" };
const leisureKindLabels = Object.freeze({
  hospitality: "Гостеприимство", drinking: "Таверна", gathering: "Собрания", games: "Игры",
  performance: "Представления", museum: "Музей", promenade: "Прогулки", music: "Музыка"
});
const options = (values) => choices(values.map((value) => [value, value]));
const attributes = choices([["strength", "СИЛ"], ["agility", "ЛОВ"], ["wits", "РАЗ"], ["empathy", "ЭМП"]]);
const types = options(["РР*", ...attributes.flatMap(({ label }, index) => [label,
  ...attributes.slice(index + 1).map((other) => `${label}&${other.label}`)])]);
const groups = options(workerBackgroundGroupNames());
const traits = options(TRAIT_DEFINITIONS.map(({ name }) => name));
const backgrounds = options(SOCIAL_BACKGROUND_OPTIONS);
const field = (path, label, value, kind = "string", options) => buildingField(path, value, { kind, label, options });

export function editorTabs(snapshot, building) {
  const visible = readableWorkBuilding(snapshot.holding, building, snapshot.user);
  const tabs = [["workers", "Работники"]];
  for (const [key, title] of Object.entries(profiles)) {
    if (snapshot.user.isGM || (visible.functions?.[key] && !(key === "culture" && hasHiddenServiceFunction(visible, visible.service?.leisure?.functionId ?? "culture")))) tabs.push([key, title]);
  }
  if (snapshot.user.isGM) tabs.push(["rules", "Правила ГМа"]);
  return tabs;
}

function workerBlocks(building, holding, blueprint) {
  const profile = building.workerProfile;
  const admission = profile.admission;
  const blocks = [{ title: "Допуск · достаточно одного набора условий", fields: [
    field("workerProfile.admission.hard", "Строгий допуск", admission.hard, "boolean"),
    field("workerProfile.admission.text", "Описание допуска", admission.text)],
  add: [addRow("workerProfile.admission.clauses", "clause", "Добавить набор")], rows: admission.clauses.map((clause, index) => {
    const path = `workerProfile.admission.clauses.${index}`;
    return { title: "Все условия", remove: path, add: [addRow(path, "rule", "Добавить условие")], rows: clause.map((rule, position) => ({
      remove: `${path}.${position}`, fields: [field(`${path}.${position}.attribute`, "Характеристика", rule.attribute, "string", attributes),
        field(`${path}.${position}.minimum`, "Минимум", rule.minimum, "whole")] })) };
  }) }, { title: "Обязательный состав", add: [addRow("workerProfile.composition", "group", "Группа"),
    addRow("workerProfile.composition", "backgrounds", "Предыстории")], rows: profile.composition.map((row, index) => {
    const path = `workerProfile.composition.${index}`;
    return { remove: path, fields: [field(`${path}.count`, "Количество", row.count, "whole"), row.backgrounds
      ? multiField(`${path}.backgrounds`, "Предыстории", row.backgrounds, backgrounds) : field(`${path}.group`, "Группа", row.group, "string", groups)] };
  }) }];
  if (profile.modifiers) {
    for (const [key, label, matches] of [["types", "Типы (+25% / +50%)", types], ["backgrounds", "Предыстории (+10%)",
      [...backgrounds, ...groups.map((row) => ({ ...row, value: `group:${row.value}` }))]], ["traits", "Черты (±10%)", traits]]) {
      const path = `workerProfile.modifiers.${key}`;
      blocks.push({ title: label, add: [addRow(path, key === "backgrounds" ? "modifierBackground" : key, "Добавить бонус")], rows: profile.modifiers[key].map((row, index) => ({
        remove: `${path}.${index}`, fields: [field(`${path}.${index}.match`, label, row.match, "string",
          matches.some(({ value }) => value === row.match) ? matches : [...matches, { value: row.match, label: row.match }]),
        field(`${path}.${index}.percent`, "Бонус, %", row.percent, "integer")] })) });
    }
  } else blocks.push({ title: "Квалификация", fields: [
    multiField("workerProfile.suitableSelectors", "Подходящие типы (+25%)", profile.suitableSelectors, types),
    multiField("workerProfile.optimalSelectors", "Оптимальные типы (+50%)", profile.optimalSelectors, types),
    multiField("workerProfile.production.backgroundGroups", "Предпочтительные группы (+10%)", profile.production?.backgroundGroups, groups),
    multiField("workerProfile.production.positiveTraits", "Положительные черты (+10%)", profile.production?.positiveTraits, traits),
    multiField("workerProfile.production.negativeTraits", "Отрицательные черты (−10%)", profile.production?.negativeTraits, traits)] });
  if (!blueprint) blocks.push({ title: "Исключения ГМа", fields: [multiField("workerAdmissionOverrideIds", "Особый допуск",
    building.workerAdmissionOverrideIds, choices((holding.people?.list ?? []).map(({ id, name }) => [id, name || id])))] });
  return blocks;
}

function constructionBlocks(building, catalog) {
  const plans = choices((catalog.buildings ?? []).filter(({ id }) => id !== (building.templateId ?? building.id)).map(({ id, name }) => [id, name || id]));
  const all = building.requiredBuildingIds ?? [];
  const any = building.requiredAnyBuildingIds ?? [];
  return [resourceRows("materialCosts", "Материалы", building.materialCosts, true), { title: "Необходимые здания", fields: [
    multiField("requiredBuildingIds", "Все обязательны", all, plans), multiField("requiredAnyBuildingIds", "Достаточно одного", any, plans),
    ...[...new Set([...all, ...any])].map((id) => field(`prerequisiteModes.${id}`, plans.find((row) => row.value === id)?.label ?? id,
      building.prerequisiteModes?.[id] ?? "built", "string", choices([["built", "Построено"], ["construction", "Строится"], ["service", "Работает"]])))] }];
}

function storageBlocks(building, catalog) {
  const resources = allResourceDefs({ includeHidden: true, catalogRows: catalog.resources ?? [] });
  const tags = (key) => options([...new Set(resources.flatMap((row) => row[key] ?? []).filter(Boolean))].sort());
  return [{ title: "Специализация", fields: [multiField("storage.profileResourceIds", "Ресурсы", building.storage?.profileResourceIds,
    choices(resources.map(({ id, label, name }) => [id, label || name || id]))),
  multiField("storage.profileCategoryTags", "Категории", building.storage?.profileCategoryTags, tags("categoryTag")),
  multiField("storage.profileMarketTags", "Рыночные теги", building.storage?.profileMarketTags, tags("marketTags"))] },
  { title: "Содержимое", add: [addRow("contents", "content", "Добавить предмет")], rows: (building.contents ?? []).map((row, index) => ({
    remove: `contents.${index}`, fields: [field(`contents.${index}.name`, "Предмет", row.name), field(`contents.${index}.qty`, "Количество", row.qty, "whole"),
      field(`contents.${index}.capacity`, "Объём", row.capacity, "nonnegative"), field(`contents.${index}.notes`, "Заметки", row.notes)] })) }];
}

function leisureBlock(building) {
  const leisure = building.service?.leisure ?? {};
  const links = choices([["culture", "Культура"], ["income", "Доход"], ["production", "Производство"], ["defense", "Оборона"], ["storage", "Склад"]]);
  for (const op of building.operations.filter(({ kind }) => kind === "service")) {
    for (const link of links) if (op.fulfillsFunctions?.includes(link.value)) link.label += ` · ${op.label || op.id}`;
  }
  return { title: profiles.culture, fields: [field("service.leisure.functionId", "Связанная служба", leisure.functionId, "string", links),
    field("service.leisure.kind", "Вид досуга", leisure.kind), field("service.leisure.capacity", "Мест", leisure.capacity, "whole"),
    field("service.leisure.qdPerCapacity", "QD на место", leisure.qdPerCapacity ?? 1, "positive"),
    field("service.leisure.minWorkers", "Минимум работников", leisure.minWorkers, "whole"),
    buildingField("service.leisure.maxBonus", leisure.maxBonus, { kind: "nullableNonnegative", label: "Максимальный бонус", hint: "Пустое поле — потолок по умолчанию." })] };
}

export function nativeEditor(snapshot, source, tab, draft, blueprint = false) {
  const { holding, catalog = {}, user } = snapshot;
  if (!user.isGM) {
    if (tab === "workers") {
      const { admission, composition, bonuses } = workerProfileSummary(source);
      return { summary: [`Допуск: ${admission}`, `Состав: ${composition}`, `Бонусы: ${bonuses}`] };
    }
    if (!Object.hasOwn(profiles, tab)) return null;
    if (tab === "defense") {
      const defense = source.defense ?? {};
      return { summary: [`Базовая оборона: ${defense.base ?? 0}`, `Бонус за шаг: ${defense.perStep ?? 0}`] };
    }
    if (tab === "housing") {
      const housing = source.housing ?? {};
      return { summary: [`Вместимость: ${housing.capacity ?? 0}`, `Удобство: ${housing.comfort ?? 0}`,
        ...(Number.isFinite(housing.staffedComfort) ? [`При обслуживании: ${housing.staffedComfort}`] : []),
        ...(housing.quality ? [`Качество: ${housing.quality}`] : [])] };
    }
    if (tab === "storage") {
      const storage = source.storage ?? {};
      return { summary: [`Вместимость: ${storage.capacity ? storage.capacity : "безлимит"}`,
        ...(storage.shelfLifeMultiplier && storage.shelfLifeMultiplier !== 1 ? [`Множитель срока хранения: ×${storage.shelfLifeMultiplier}`] : []),
        ...(storage.profileLabel ? [`Профиль: ${storage.profileLabel}`] : [])] };
    }
    const leisure = source.service?.leisure ?? {};
    const leisureKind = leisureKindLabels[leisure.kind] ?? leisure.kind;
    return { summary: [...(leisureKind ? [`Вид досуга: ${leisureKind}`] : []), `Мест: ${leisure.capacity ?? 0}`,
      ...(Number.isFinite(leisure.maxBonus) ? [`Макс. бонус: +${leisure.maxBonus}`] : [])] };
  }
  const building = { ...source, operations: source.production?.operations ?? [], ...Object.fromEntries(draft ?? []) };
  const fields = describeInstanceFields(building, BUILDING_FIELD_POLICY.gm, { holding, user })[0].fields;
  const group = (title, ...keys) => ({ title, fields: fields.filter(({ path }) => keys.includes(path.split(".")[0])) });
  const blocks = [];
  if (tab === "overview") {
    const info = group("Описание", "name", "description", "notes", "hiringProfile", "img", "icon");
    if (blueprint && !source.id) info.fields.unshift(field("id", "ID чертежа", building.id));
    blocks.push(info, group("Роли здания", "functions"), group("Финансы", "baseUpkeepMonthlyCopper", "operatingUpkeepMonthlyCopper", "wageDailyCopper"));
  } else if (tab === "construction") blocks.push(...constructionBlocks(building, catalog));
  else if (tab === "workers") {
    if (!draft?.has("workerProfile")) {
      building.workerProfile = normalizeBuildingWorkerProfile(building.workerProfile, building) ?? normalizeBuildingWorkerProfile({}, building);
    }
    blocks.push(...workerBlocks(building, holding, blueprint));
  } else if (tab === "production") blocks.push(lineEditor(building.operations));
  else if (tab === "culture") blocks.push(leisureBlock(building));
  else if (tab === "rules") {
    blocks.push(group("Состояние", "visibility", "lifecycle", "condition", "buildProgress", "buildTarget", "buildDifficulty", "repair"),
      group("Поселение", "bonuses", "requirements", "repeatSettlementEffects"), group("Работа", "activation", "labor", ...(blueprint ? ["overtimeAllowed"] : [])),
      group("Особые правила", "special", "medical"), group("Звук", "audio", "audioTrack"));
  } else {
    blocks.push(group(profiles[tab], tab));
    if (tab === "storage") blocks.push(...storageBlocks(building, catalog));
  }
  return { blocks, materialGroups: MATERIAL_GROUPS, audioButton: !blueprint && tab === "rules",
    formKey: blueprint ? `template:${source.id ?? "new"}` : "native-instance", blueprint };
}
