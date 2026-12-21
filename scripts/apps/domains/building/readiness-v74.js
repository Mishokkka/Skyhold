import { canReadWorkTarget } from "../../../data/access-guard.js";
import { CONSTRUCTION_CENTER_TEMPLATE_ID, buildingRequiresConstructionCenter } from "../../../data/building-development-tree.js";
import { toNumber } from "../../../data/utils.js";
import { buildingConstructionPrerequisitesMet } from "../../../engines/economy/building-service.js";
import { buildingProductionStatus } from "../../../engines/production/building-queries.js";

const developmentKeys = ["food", "technology", "culture", "war"];

export function constructionContext(holding) {
  const operational = holding.buildings.list.filter((building) => buildingProductionStatus(holding, building).operational);
  const has = (id) => operational.some((building) => [building.id, building.templateId, building.name].includes(id));
  const seen = new Set();
  const totals = Object.fromEntries(developmentKeys.map((key) => [key, toNumber(holding.gm?.modifiers?.[key])]));
  for (const building of operational) {
    if (!developmentKeys.some((key) => toNumber(building.bonuses?.[key]))) continue;
    const key = String(building.templateId || building.name || building.id).toLowerCase();
    if (seen.has(key) && building.repeatSettlementEffects !== true) continue;
    seen.add(key);
    for (const field of developmentKeys) totals[field] += toNumber(building.bonuses?.[field]);
  }
  return { holding, totals, has };
}


export function prerequisitesMet({ holding, totals, has }, template) {
  const required = (template.requiredBuildingIds ?? []).filter(Boolean);
  const alternatives = (template.requiredAnyBuildingIds ?? []).filter(Boolean);
  return required.every(has) && (!alternatives.length || alternatives.some(has))
    && (!buildingRequiresConstructionCenter(template) || has(CONSTRUCTION_CENTER_TEMPLATE_ID))
    && buildingConstructionPrerequisitesMet(holding, template)
    && developmentKeys.every((key) => totals[key] >= toNumber(template.requirements?.[key]));
}

export function readableTemplate(template, user) {
  return user?.isGM || (template.visibility !== "gm" && template.gmOnly !== true);
}

export function visibleConstructionContext({ holding, user, catalog }) {
  if (user?.isGM) return constructionContext(holding);
  const hidden = new Set((catalog?.buildings ?? []).filter((row) => !readableTemplate(row, user)).map((row) => row.id));
  const list = (holding.buildings?.list ?? []).filter((row) => !hidden.has(row.templateId)
    && canReadWorkTarget(holding, { sourceId: row.id }, user));
  return constructionContext({ ...holding, buildings: { ...holding.buildings, list } });
}

export const developmentLabels = { food: "Пища", technology: "Технологии", culture: "Культура", war: "Война" };
export const upkeep = (monthly) => Number((toNumber(monthly) / 3).toFixed(2)) + " ММ/дес.";
export const defenseText = (text) => text?.replace(/\bDR\b/g, "Оборона");

export function readiness(snapshot, template) {
  const context = visibleConstructionContext(snapshot);
  const development = developmentKeys.flatMap((key) => {
    const required = toNumber(template.requirements?.[key]);
    if (!required) return [];
    const current = context.totals[key];
    return [{ label: developmentLabels[key], current, required, met: current >= required }];
  });
  const rows = (ids = []) => ids.filter(Boolean).map((id) => {
    const plan = snapshot.catalog?.buildings?.find((row) => row.id === id);
    const center = id === CONSTRUCTION_CENTER_TEMPLATE_ID;
    if ((!plan && !center && !snapshot.user?.isGM) || (plan && !readableTemplate(plan, snapshot.user))) {
      return { label: "Особое требование (уточните у ГМа)", private: true };
    }
    const mode = template.prerequisiteModes?.[id];
    const met = context.has(id) && buildingConstructionPrerequisitesMet(context.holding,
      { requiredBuildingIds: [id], prerequisiteModes: template.prerequisiteModes });
    return { label: plan?.name || (center ? "Строительный центр" : id), met,
      stage: mode === "service" ? "работает служба" : mode === "construction" ? "при строительстве" : "построено",
      link: !met && plan?.production?.version === 2 ? id : null };
  });
  const all = new Set(template.requiredBuildingIds ?? []);
  if (buildingRequiresConstructionCenter(template)) all.add(CONSTRUCTION_CENTER_TEMPLATE_ID);
  const groups = [{ title: "Все", rows: rows([...all]) }, { title: "Один из", rows: rows(template.requiredAnyBuildingIds) }];
  const visibleGroups = groups.filter((group) => group.rows.length);
  return { development, groups: visibleGroups, hasRequirements: Boolean(development.length || visibleGroups.length), ready: prerequisitesMet(context, template) };
}
