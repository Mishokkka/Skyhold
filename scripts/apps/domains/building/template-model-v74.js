import { canReadHolding, canReadWorkTarget, productionOperationFunctionId } from "../../../data/access-guard.js";
import { inferBuildingSpecialKind } from "../../../core/building-specials.js";
import { holdingNormalLaborQd } from "../../../data/labor-budget.js";
import { buildingLaborCapacityQd } from "../../../data/labor-model.js";
import { describeBuildingWorkTargets } from "../../../engines/production/work-targets.js";
import { buildingFieldPolicy } from "../building-commands/field-policy.js";
import { buildingField, choices, visibilityChoices } from "./edit-fields-v74.js";
import { describeProductionSections, visibleBuildingProduction } from "./building-window-model-v74.js";

const availableFilters = choices([["all", "Все"], ["available", "Доступно"], ["locked", "Закрыто"], ["built", "Построено"]]);
const hiddenFilter = { value: "hidden", label: "Скрыто" };

function readableTemplate(template, user) {
  return user?.isGM || (template.visibility !== "gm" && template.gmOnly !== true);
}

export function findVisibleBlueprint(snapshot, templateId) {
  const { catalog, holding, user } = snapshot;
  if (!canReadHolding(holding, user ?? {})) return undefined;
  return catalog?.buildings?.find((row) => row.id === templateId && row.production?.version === 2 && readableTemplate(row, user));
}

export function describeTemplateBrowserV74(snapshot, { filter = "all", query = "" } = {}) {
  const { holding, catalog, user } = snapshot;
  if (!canReadHolding(holding, user ?? {})) return { unavailable: true };
  const isGM = user?.isGM === true;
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
    const status = hidden ? "Скрыто" : completed ? "Построено" : unlocked ? "Доступно" : "Закрыто";
    if (text && !template.name.toLocaleLowerCase("ru").includes(text)) return [];
    if ((active === "hidden" && !hidden) || (active === "built" && !completed)
      || (active === "locked" && unlocked)
      || (active === "available" && (!unlocked || hidden))) return [];
    return [{ id: template.id, name: template.name, icon: template.icon || "fa-solid fa-drafting-compass", status }];
  });
  return { isGM, filters: filters.map((entry) => ({ ...entry, selected: entry.value === active })), query, templates };
}

export function describeBlueprintPassportV74(snapshot, templateId) {
  const { holding, user } = snapshot;
  const template = findVisibleBlueprint(snapshot, templateId);
  if (!template) return { unavailable: true };
  const shell = { ...template, lifecycle: "active", condition: "intact" };
  const sample = { ...holding, buildings: { list: [shell] } };
  const operations = visibleBuildingProduction(sample, shell, user);
  const options = { baseNormalQd: holdingNormalLaborQd(holding) };
  const laborCapacity = buildingLaborCapacityQd(shell, options);
  const targets = new Map(describeBuildingWorkTargets(sample, shell, options).map((row) => [row.functionId, row]));
  const isGM = user?.isGM === true;
  const uniqueKind = inferBuildingSpecialKind(template);
  const instance = uniqueKind && (holding.buildings?.list ?? []).find((row) => row.lifecycle === "active"
    && (row.templateId === templateId || inferBuildingSpecialKind(row) === uniqueKind)
    && canReadWorkTarget(holding, { sourceId: row.id, visibility: row.visibility }, user));
  const canPlan = buildingFieldPolicy(holding, user)?.actions
    .some(({ type, actions }) => type === "construction" && actions.includes("plan")) && template.unlocked !== false;
  return {
    id: template.id, name: template.name, description: template.description, icon: template.icon || "fa-solid fa-drafting-compass",
    sections: describeProductionSections(operations, (op) => {
      const { label, minQd, maxQd } = targets.get(productionOperationFunctionId(op));
      return { title: label === productionOperationFunctionId(op) ? "" : label,
        work: maxQd == null ? `От ${minQd} QD` : `${minQd}–${maxQd} QD`,
        detail: op.kind === "craft" ? `Партия — ${op.recipe.workQdTotal} QD` : op.kind === "livestock" ? "Ежедневный уход" : "" };
    }),
    labor: laborCapacity === null ? "Без общего предела труда" : `Предел труда — ${laborCapacity} QD`,
    canPlan, isGM, uniqueKind, uniqueBuildingId: instance?.id,
    unlockLabel: template.unlocked === false ? "Открыть чертёж" : "Закрыть чертёж",
    unlockNext: template.unlocked === false,
    visibility: buildingField("visibility", template.visibility ?? "public", { options: visibilityChoices })
  };
}

export function describeTemplateEditorV74(snapshot, templateId) {
  if (!snapshot.user?.isGM || !canReadHolding(snapshot.holding, snapshot.user)) return { unavailable: true };
  const template = templateId ? findVisibleBlueprint(snapshot, templateId) : null;
  if (templateId && !template) return { unavailable: true };
  const { id, name, description, unlocked, visibility, ...mechanics } = template ?? { production: { version: 2, operations: [] } };
  return { id, formKey: `template:${templateId ?? "new"}`, creating: !templateId, fields: [
    ...(templateId ? [] : [buildingField("id", "", { label: "ID чертежа" })]),
    buildingField("name", name), buildingField("description", description),
    buildingField("mechanics", mechanics, { kind: "record", label: "Параметры чертежа (JSON)" })
  ] };
}
