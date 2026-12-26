import { LIVESTOCK_PROFILES, LIVESTOCK_SPECIES_IDS } from "../../../data/livestock.js";
import { materialGroup } from "../../../core/material-groups.js";
import { resourceLabel } from "../../../core/resources.js";
import { buildingField, choices, visibilityChoices } from "./edit-fields-v74.js";

const kinds = { craft: "Ремесло", agriculture: "Земледелие", livestock: "Животноводство", service: "Служба" };
const species = choices(LIVESTOCK_SPECIES_IDS.map((id) => [id, LIVESTOCK_PROFILES[id].label]));
const seasons = choices([["spring", "Зарость I"], ["summer", "Зарость II"], ["autumn", "Ухудно I"], ["winter", "Ухудно II"]]);
const resourceDisplayName = (row = {}) => {
  const group = row.resourceGroup || row.resourceId?.match(/^group:(.+)$/)?.[1];
  if (group) return materialGroup(group)?.label || row.name || row.resourceId;
  if (!row.resourceId) return row.name || "";
  return resourceLabel({ resourceId: row.resourceId, name: row.name });
};
const recipe = () => ({ inputs: [], fuel: [], fuelMode: "and", outputs: [{ resourceId: "", qty: 1 }], workQdTotal: 1, agingQd: 0 });
const crop = (id) => ({ id, label: "Новая культура", resourceId: "", outputQty: 1, seeds: [], sowingSeasons: ["spring"],
  sowingWorkQd: 1, growingQd: 1, harvestWorkQd: 1, expiryRule: "never", readyExpiryQd: 0, annualHarvestLimit: 1 });

export function newLineRow(kind, id) {
  if (kind === "crop") return crop(id);
  if (kind === "recipe") return { id, name: "Новый рецепт", visibility: "public", ...recipe() };
  const common = { id, label: kinds[kind], kind, enabled: true, visibility: "public", minQd: 0, thresholdMode: "calendar",
    finance: { dailyRateCopper: 0, operatingUpkeepCopper: 0 } };
  if (kind === "craft") return { ...common, useWorkerQualification: true, recipe: recipe() };
  if (kind === "agriculture") return { ...common, useWorkerQualification: true, crops: [crop("crop-1")] };
  if (kind === "livestock") return { ...common, speciesId: "poultry", speciesOptions: ["poultry"], milk: false, eggs: true,
    feedingMode: "seasonal", feedPriority: "adults" };
  if (kind === "service") return { ...common, minQd: 1, fulfillsFunctions: [], revenueMode: "none", fixedIncomeCopper: 0, consumables: [] };
  throw new TypeError("Неизвестный вид работы");
}

export function multiField(path, label, values = [], options) {
  const labels = new Map(options.map(({ value, label }) => [value, label]));
  for (const id of values) if (!labels.has(id)) labels.set(id, id);
  return { path, label, type: "multiple", select: true, multiple: true,
    options: [...labels].map(([value, label]) => ({ value, label, selected: values.includes(value) })) };
}

export const addRow = (path, kind, label) => ({ path, kind, label });
const field = (path, label, value, kind = "string", options) => buildingField(path, value, { kind, label, options });
const amount = (path, label, value) => field(path, label, value ?? 0, "whole");
const flag = (path, label, value) => field(path, label, value, "boolean");
const pick = (path, label, value, options) => field(path, label, value, "string", options);

export function resourceRows(path, title, rows = [], groups = false) {
  return { title, add: [addRow(path, "resource", `Добавить: ${title}`)], rows: rows.map((row, index) => {
    const key = `${path}.${index}`;
    return { remove: key, fields: [{ path: `${key}.resourceId`, label: "Ресурс", resource: true, groups,
      value: row.resourceId, resourceName: resourceDisplayName(row) }, amount(`${key}.qty`, "Количество", row.qty)] };
  }) };
}

function recipeRows(path, row, alternative = false) {
  return { title: alternative ? row.name : "Основной рецепт", remove: alternative && path,
    fields: [...(alternative ? [field(`${path}.id`, "ID рецепта", row.id), field(`${path}.name`, "Название", row.name),
      pick(`${path}.visibility`, "Видимость", row.visibility, visibilityChoices)] : []),
    amount(`${path}.workQdTotal`, "Труд на партию, QD", row.workQdTotal), amount(`${path}.agingQd`, "Выдержка, QD", row.agingQd),
    pick(`${path}.fuelMode`, "Режим топлива", row.fuelMode === "or" ? "or" : "and",
      choices([["and", "Все указанные (И)"], ["or", "Любое из указанных (ИЛИ)"]]))],
    rows: [resourceRows(`${path}.inputs`, "Сырьё", row.inputs, true), resourceRows(`${path}.fuel`, "Топливо", row.fuel, true),
      resourceRows(`${path}.outputs`, "Продукция", row.outputs)] };
}

function cropRows(path, row) {
  return { title: row.label, remove: path, fields: [field(`${path}.id`, "ID культуры", row.id), field(`${path}.label`, "Культура", row.label),
    multiField(`${path}.sowingSeasons`, "Сезоны посева", row.sowingSeasons, seasons),
    amount(`${path}.sowingWorkQd`, "Посев, QD", row.sowingWorkQd), amount(`${path}.growingQd`, "Рост, QD", row.growingQd),
    amount(`${path}.harvestWorkQd`, "Сбор, QD", row.harvestWorkQd),
    { path: `${path}.resourceId`, resource: true, label: "Урожай", value: row.resourceId, resourceName: resourceDisplayName(row) },
    amount(`${path}.outputQty`, "Количество урожая", row.outputQty), amount(`${path}.annualHarvestLimit`, "Сборов в год", row.annualHarvestLimit),
    pick(`${path}.expiryRule`, "Срок сбора", row.expiryRule, choices([["never", "Без срока"], ["qd", "В QD"], ["season-end", "До конца сезона"]])),
    amount(`${path}.readyExpiryQd`, "Срок сбора, QD", row.readyExpiryQd)], rows: [resourceRows(`${path}.seeds`, "Семена", row.seeds)] };
}

export function lineEditor(operations) {
  return { title: "Конструктор линий", add: Object.entries(kinds).map(([kind, label]) => addRow("operations", kind, label)),
    rows: operations.map((op, index) => {
      const path = `operations.${index}`;
      const fields = [field(`${path}.id`, "ID линии", op.id), field(`${path}.label`, "Название", op.label),
        pick(`${path}.kind`, "Вид", op.kind, choices(Object.entries(kinds))), flag(`${path}.enabled`, "Включено", op.enabled),
        pick(`${path}.visibility`, "Видимость", op.visibility, visibilityChoices),
        pick(`${path}.thresholdMode`, "Порог", op.thresholdMode, choices([["calendar", "По календарю"], ["fixed", "Фиксированный"]])),
        amount(`${path}.minQd`, "Минимум QD", op.minQd), field(`${path}.maxQd`, "Максимум QD (пусто — без предела)", op.maxQd, "nullableWhole"),
        amount(`${path}.finance.dailyRateCopper`, "Ставка, ММ/день", op.finance?.dailyRateCopper),
        amount(`${path}.finance.operatingUpkeepCopper`, "Содержание, ММ/дес.", op.finance?.operatingUpkeepCopper)];
      const block = { title: op.label || kinds[op.kind], fields, remove: path };
      if (["craft", "agriculture"].includes(op.kind)) fields.push(flag(`${path}.useWorkerQualification`, "Учитывать квалификацию работников", op.useWorkerQualification !== false));
      if (op.kind === "craft") {
        block.rows = [recipeRows(`${path}.recipe`, op.recipe), ...(op.allowedRecipes ?? []).map((row, index) => recipeRows(`${path}.allowedRecipes.${index}`, row, true))];
        block.add = [addRow(`${path}.allowedRecipes`, "recipe", "Добавить доступный рецепт")];
      } else if (op.kind === "agriculture") {
        block.rows = op.crops.map((row, index) => cropRows(`${path}.crops.${index}`, row));
        block.add = [addRow(`${path}.crops`, "crop", "Добавить культуру")];
      } else if (op.kind === "livestock") {
        fields.push(pick(`${path}.speciesId`, "Вид скота", op.speciesId, species), multiField(`${path}.speciesOptions`, "Допустимые виды", op.speciesOptions, species),
          flag(`${path}.milk`, "Доение", op.milk), flag(`${path}.eggs`, "Сбор яиц", op.eggs),
          { ...buildingField("feedingMode", op.feedingMode), path: `${path}.feedingMode` }, { ...buildingField("feedPriority", op.feedPriority), path: `${path}.feedPriority` });
      } else if (op.kind === "service") {
        fields.push(pick(`${path}.revenueMode`, "Доход", op.revenueMode, choices([["none", "Нет"], ["internal-demand", "Внутренний спрос"], ["fixed", "Фиксированный"]])),
          amount(`${path}.fixedIncomeCopper`, "Фиксированный доход, ММ", op.fixedIncomeCopper),
          multiField(`${path}.fulfillsFunctions`, "Функции службы", op.fulfillsFunctions, choices([["income", "Доход"], ["culture", "Культура"],
            ["medical", "Медицина"], ["storage", "Склад"], ["housing", "Жильё"], ["defense", "Оборона"]])));
        block.rows = [resourceRows(`${path}.consumables`, "Расходники", op.consumables)];
      }
      return block;
    }) };
}
