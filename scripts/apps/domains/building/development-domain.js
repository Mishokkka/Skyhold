// Extracted SkyholdApp domain methods. These functions are mixed into SkyholdApp.prototype.
import { buildingOperationalState } from "../../../core/building-state.js";

export const BuildingDevelopmentDomain = {
_buildingDevelopmentKey(building = {}) {
  const templateId = String(building?.templateId ?? "").trim();
  if (templateId) return `template:${templateId.toLowerCase()}`;
  const name = String(building?.name ?? "").trim().toLowerCase();
  return name ? `name:${name}` : `id:${String(building?.id ?? "")}`;
},

_developmentSummary(holding) {
  const totals = { food: 0, technology: 0, culture: 0, war: 0 };
  const contributors = { food: [], technology: [], culture: [], war: [] };
  const duplicates = [];
  const seen = new Set();
  for (const building of holding?.buildings?.list ?? []) {
    if (!buildingOperationalState(building).operational) continue;
    const b = this._devObject(building?.bonuses);
    const hasBonus = ["food", "technology", "culture", "war"].some((key) => this._safeNumber(b[key], 0) !== 0);
    if (!hasBonus) continue;
    const devKey = this._buildingDevelopmentKey(building);
    if (seen.has(devKey) && building?.repeatSettlementEffects !== true) {
      duplicates.push(building.name || "Здание");
      continue;
    }
    seen.add(devKey);
    for (const key of ["food", "technology", "culture", "war"]) {
      const value = this._safeNumber(b[key], 0);
      if (!value) continue;
      totals[key] += value;
      contributors[key].push(`${building.name || "Здание"}: ${value > 0 ? "+" : ""}${value}`);
    }
  }
  const gm = this._gmSettlementModifiers(holding);
  for (const key of ["food", "technology", "culture", "war"]) {
    const mod = this._safeNumber(gm[key], 0);
    if (!mod) continue;
    totals[key] += mod;
    contributors[key].push(`ГМ: ${mod > 0 ? "+" : ""}${mod}`);
  }
  const base = { food: 0, technology: 0, culture: 0, war: 0 };
  const bonus = { ...totals };
  const duplicateText = duplicates.length ? ` Дубликаты без повторного вклада: ${duplicates.join(", ")}.` : "";
  const tooltip = (key, label) => contributors[key].length
    ? `${label} считается только от уникальных построенных зданий: ${contributors[key].join("; ")}. Итого ${totals[key]}.${duplicateText}`
    : `${label}: уникальные построенные здания пока не дают вклад.${duplicateText}`;
  return {
    base,
    bonus,
    totals,
    duplicateText,
    labels: [
      { key: "food", label: "Еда", icon: "fa-solid fa-utensils", css: "food", value: totals.food, base: 0, bonus: totals.food, tooltip: tooltip("food", "Еда") },
      { key: "technology", label: "Технология", icon: "fa-solid fa-wrench", css: "technology", value: totals.technology, base: 0, bonus: totals.technology, tooltip: tooltip("technology", "Технология") },
      { key: "culture", label: "Культура", icon: "fa-solid fa-music", css: "culture", value: totals.culture, base: 0, bonus: totals.culture, tooltip: tooltip("culture", "Культура") },
      { key: "war", label: "Война", icon: "fa-solid fa-shield-halved", css: "war", value: totals.war, base: 0, bonus: totals.war, tooltip: tooltip("war", "Война") }
    ]
  };
}
};
