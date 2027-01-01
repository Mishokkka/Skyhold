import { canReadHolding, canReadWorkTarget, productionOperationFunctionId } from "../../../data/access-guard.js";
import { inferBuildingSpecialKind, specialWindowLabel } from "../../../core/building-specials.js";
import { formatCopperCurrency } from "../../../core/currency.js";
import { materialGroup } from "../../../core/material-groups.js";
import { resourceLabel } from "../../../core/resources.js";
import { holdingNormalLaborQd } from "../../../data/labor-budget.js";
import { buildingLaborCapacityQd } from "../../../data/labor-model.js";
import { describeBuildingWorkTargets } from "../../../engines/production/work-targets.js";
import { buildingFieldPolicy } from "../building-commands/field-policy.js";
import { buildingField, choices, visibilityChoices } from "./edit-fields-v74.js";
import { editorTabs, nativeEditor } from "./native-editor.js";
import { describeProductionSections, visibleBuildingProduction } from "./building-window-model-v74.js";

import { formatRecipeFlow } from "./production-view-v74.js";
import { defenseText, prerequisitesMet, readableTemplate, readiness, upkeep, visibleConstructionContext } from "./readiness-v74.js";

const availableFilters = choices([["all", "Все"], ["available", "Доступен в каталоге"], ["ready", "Можно строить"], ["locked", "Закрыто"], ["built", "Построено"]]);
const hiddenFilter = { value: "hidden", label: "Скрыто" };

export function findVisibleBlueprint(snapshot, templateId) {
  const { catalog, holding, user } = snapshot;
  if (!canReadHolding(holding, user ?? {})) return undefined;
  return catalog?.buildings?.find((row) => row.id === templateId && row.production?.version === 2 && readableTemplate(row, user));
}

export function describeTemplateBrowserV74(snapshot, { filter = "all", query = "" } = {}) {
  const { holding, catalog, user } = snapshot;
  if (!canReadHolding(holding, user ?? {})) return { unavailable: true };
  const isGM = user?.isGM === true;
  const context = visibleConstructionContext(snapshot);
  const built = new Set((holding.buildings?.list ?? []).filter((row) => row.lifecycle === "active"
    && canReadWorkTarget(holding, { sourceId: row.id, visibility: row.visibility }, user)).map((row) => row.templateId));
  const filters = isGM ? [...availableFilters, hiddenFilter] : availableFilters;
  const active = filters.some((entry) => entry.value === filter) ? filter : "all";
  const text = query.trim().toLocaleLowerCase("ru");
  const templates = (catalog?.buildings ?? []).flatMap((template) => {
    if (template.production?.version !== 2 || !readableTemplate(template, user)) return [];
    const hidden = template.visibility === "gm" || template.gmOnly === true;
    const unlocked = template.unlocked !== false;
    const completed = built.has(template.id);
    const ready = unlocked && prerequisitesMet(context, template);
    const status = hidden ? "Скрыто" : completed ? "Построено" : !unlocked ? "Закрыто" : ready ? "Можно строить" : "Нужны условия";
    if (active === "ready" && (!ready || hidden || completed)) return [];
    if (text && !template.name.toLocaleLowerCase("ru").includes(text)) return [];
    if ((active === "hidden" && !hidden) || (active === "built" && !completed)
      || (active === "locked" && unlocked)
      || (active === "available" && (!unlocked || hidden))) return [];
    return [{ id: template.id, name: template.name, icon: template.icon || "fa-solid fa-drafting-compass", status }];
  });
  return { isGM, filters: filters.map((entry) => ({ ...entry, selected: entry.value === active })), query, templates };
}

const development = { food: "П", technology: "Т", culture: "К", war: "В" };

function developmentText(values, bonuses = false) {
  const labels = bonuses ? { ...development, reputation: "Репутация", morale: "Мораль", defense: "Оборона" } : development;
  return Object.entries(labels).flatMap(([key, label]) => {
    const value = values?.[key];
    return value ? [`${label} ${bonuses && value > 0 ? "+" : ""}${value}`] : [];
  }).join(", ");
}

function passportSummary(template, { catalog, user }) {
  const summary = [];
  const add = (title, items) => {
    const details = items.filter(Boolean);
    if (details.length) summary.push({ title, details });
  };
  const materials = (template.materialCosts ?? []).filter(({ qty }) => qty > 0).map((cost) => {
    const group = cost.resourceGroup || cost.resourceId?.match(/^group:(.+)$/)?.[1];
    return `${materialGroup(group)?.label || resourceLabel(cost)} × ${cost.qty}`;
  });
  add("Строительство", [template.buildTarget && `Объём: ${template.buildTarget}`,
    template.buildDifficulty != null && `Сложность: ${template.buildDifficulty}`,
    materials.length && `Материалы: ${materials.join(", ")}`]);
  add("Содержание", [template.baseUpkeepMonthlyCopper && `Основное: ${upkeep(template.baseUpkeepMonthlyCopper)}`,
    template.operatingUpkeepMonthlyCopper && `Рабочее: ${upkeep(template.operatingUpkeepMonthlyCopper)}`,
    template.wageDailyCopper && `Оплата труда: ${formatCopperCurrency(template.wageDailyCopper)} в день`]);
  const bonuses = developmentText({ ...template.bonuses, reputation: template.reputation ?? template.bonuses?.reputation,
    morale: template.moraleDelta ?? template.bonuses?.morale, defense: template.defense?.base ?? template.bonuses?.defense }, true);
  add("Развитие", [bonuses && `Бонусы: ${bonuses}`]);

  const normalizeWhitespace = (value) => String(value).trim().replace(/\s+/gu, " ");
  const hidden = new Set();
  if (!user?.isGM) {
    for (const row of catalog?.buildings ?? []) {
      if (readableTemplate(row, user)) continue;
      if (row?.id) hidden.add(normalizeWhitespace(row.id));
      if (row?.name) hidden.add(normalizeWhitespace(row.name));
    }
  }
  for (const id of [...(template.requiredBuildingIds ?? []), ...(template.requiredAnyBuildingIds ?? [])]) {
    if (!user?.isGM && id && !catalog?.buildings?.some((row) => row.id === id)) hidden.add(normalizeWhitespace(id));
  }
  const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const hiddenPatterns = [...hidden].filter(Boolean).map((token) =>
    new RegExp(`(?<![\\p{L}\\p{N}_-])${escapeRegExp(token)}(?![\\p{L}\\p{N}_-])`, "iu"));
  const readableText = (text) => {
    const normalized = normalizeWhitespace(text ?? "");
    return !hiddenPatterns.some((pattern) => pattern.test(normalized));
  };
  const conditions = [template.siteCondition, template.siteRequirementsText, template.specialRequirements]
    .filter((text) => typeof text === "string" && text.trim())
    .map((text) => readableText(text) ? defenseText(text) : "Особое требование (уточните у ГМа)");
  add("Условие места (решение ГМа)", [...new Set(conditions)]);
  return { summary, description: readableText(template.description) ? defenseText(template.description) : "" };
}

const thresholdModeLabel = (mode) => mode === "fixed" ? "фиксированный" : "по календарю";
const shellRoleLabels = Object.freeze({
  defense: "Оборона", storage: "Склад", housing: "Жильё", medical: "Лечение", culture: "Культура"
});

export function describeBlueprintPassportV74(snapshot, templateId) {
  const { holding, user } = snapshot;
  const template = findVisibleBlueprint(snapshot, templateId);
  if (!template) return { unavailable: true };
  const shell = { ...template, lifecycle: "active", condition: "intact" };
  const sample = { ...holding, buildings: { list: [shell] } };
  const operations = visibleBuildingProduction(sample, shell, user);
  const options = { baseNormalQd: holdingNormalLaborQd(holding) };
  const laborCapacity = buildingLaborCapacityQd(shell, options);
  const targets = new Map(describeBuildingWorkTargets(sample, shell, options).filter((row) => canReadWorkTarget(sample, row, user)).map((row) => [row.functionId, row]));
  const isGM = user?.isGM === true;
  const uniqueKind = inferBuildingSpecialKind(template);
  const instance = uniqueKind && (holding.buildings?.list ?? []).find((row) => row.lifecycle === "active"
    && row.templateId === templateId && inferBuildingSpecialKind(row) === uniqueKind
    && canReadWorkTarget(holding, { sourceId: row.id, visibility: row.visibility }, user));
  const requirements = readiness(snapshot, template);
  const showPlan = buildingFieldPolicy(holding, user)?.actions
    .some(({ type, actions }) => type === "construction" && actions.includes("plan")) && template.unlocked !== false;
  return {
    id: template.id, name: template.name, icon: template.icon || "fa-solid fa-drafting-compass",
    ...passportSummary(template, snapshot),
    sections: describeProductionSections(operations, (op) => {
      const { label, baseMinQd: minQd, thresholdMode, maxQd } = targets.get(productionOperationFunctionId(op));
      return { title: label === productionOperationFunctionId(op) ? "" : label,
        work: !minQd && ["craft", "agriculture"].includes(op.kind) ? (maxQd == null ? "" : `До ${maxQd} QD`) : maxQd == null ? `От ${minQd} QD` : `${minQd}–${maxQd} QD`,
        detail: [minQd && `Базовый порог: ${minQd} QD (${thresholdModeLabel(thresholdMode)})`,
          op.kind === "craft" ? `Партия — ${op.recipe.workQdTotal} QD` : op.kind === "livestock" ? "Ежедневный уход" : "",
          op.kind === "craft" ? formatRecipeFlow(op.recipe) : "",
          op.finance?.operatingUpkeepCopper && `Содержание: ${op.finance.operatingUpkeepCopper} ММ/дес.`,
          op.finance?.dailyRateCopper && `Ставка: ${formatCopperCurrency(op.finance.dailyRateCopper)} в день`].filter(Boolean).join(" · ") };
    }),
    labor: [laborCapacity === null ? "Без общего предела труда" : `Предел труда — ${laborCapacity} QD`,
      ...[...targets.values()].filter((row) => !row.operationId && row.baseMinQd)
        .map((row) => `${shellRoleLabels[row.label] ?? row.label}: базовый порог ${row.baseMinQd} QD (${thresholdModeLabel(row.thresholdMode)})`)].join(" · "),
    requirements, showPlan, canPlan: Boolean(showPlan && requirements.ready), isGM, uniqueKind, uniqueBuildingId: instance?.id,
    uniqueLabel: specialWindowLabel(uniqueKind, templateId),
    unlockLabel: template.unlocked === false ? "Открыть чертёж" : "Закрыть чертёж",
    unlockNext: template.unlocked === false,
    visibility: buildingField("visibility", template.visibility ?? "public", { options: visibilityChoices })
  };
}

export function describeTemplateEditorV74(snapshot, templateId, tab = "overview", draft) {
  if (!snapshot.user?.isGM || !canReadHolding(snapshot.holding, snapshot.user)) return { unavailable: true };
  const template = templateId ? findVisibleBlueprint(snapshot, templateId) : null;
  if (templateId && !template) return { unavailable: true };
  const source = template ?? { production: { version: 2, operations: [] } };
  const tabs = [["overview", "Основное"], ["construction", "Строительство"], ["production", "Производство"], ...editorTabs(snapshot, source)];
  return { id: templateId, creating: !templateId, tabs: tabs.map(([id, label]) => ({ id, label, selected: id === tab })),
    native: nativeEditor(snapshot, source, tab, draft, true) };
}
