// Extracted SkyholdApp domain methods. These functions are mixed into SkyholdApp.prototype.
import {
  buildingConfirmedHarmActive,
  buildingConfirmedSocialStatus,
  buildingServiceBlockReasons,
  scaleIntegerBuildingEffect
} from "../../../engines/economy/building-service.js";
import { politicsRuntimeEffects } from "../../../engines/politics/runtime-effects.js";
import { populationReputationBonus } from "../../../engines/settlement/reputation.js";
import { buildingWorkerIds } from "../../../data/work-allocations.js";

export const BuildingProductionDomain = {
_buildingDefenseSummary(building, holding = null, workerContext = null, statusArg = null, { publicOnly = false } = {}) {
  const status = statusArg ?? this._buildingStatus(building);
  if (status.value !== "built") return { base: 0, perStep: 0, workerStep: 0, assigned: 0, effectiveWorkers: 0, fromWorkers: 0, total: 0, hasDefense: false, detail: "не построено" };
  const defense = building?.defense && typeof building.defense === "object" ? building.defense : {};
  const base = this._safeNumber(defense.base, 0);
  const perStep = this._safeNumber(defense.perStep, 0);
  const workerStep = Math.max(0, this._safeNumber(defense.workerStep, 0));
  const scopedHolding = publicOnly && holding
    ? { ...holding, people: { ...(holding.people ?? {}), list: (holding.people?.list ?? []).filter((person) => person?.visibility !== "gm") } }
    : holding;
  const assigned = scopedHolding ? buildingWorkerIds(scopedHolding, building?.id, "defense").length : 0;
  const defenseStatus = scopedHolding && workerStep > 0 ? buildingServiceBlockReasons(scopedHolding, building, "defense") : null;
  const effectiveWorkers = defenseStatus?.active ? defenseStatus.workforce.equivalentWorkers : 0;
  const workerEff = assigned ? this._buildingEffectiveWorkers?.(scopedHolding, building, publicOnly ? null : workerContext, "defense") : null;
  const workerDetail = workerEff ? (publicOnly ? (workerEff.publicDetail ?? workerEff.detail) : workerEff.detail) : "";
  const structuralBase = Math.max(0, Math.floor(base));
  const fromWorkers = workerStep > 0 ? Math.floor(effectiveWorkers / workerStep) * perStep : 0;
  const total = Math.max(0, structuralBase + fromWorkers);
  const hasDefense = Boolean(base || perStep || workerStep);
  const effText = this._formatNumber ? this._formatNumber(effectiveWorkers) : String(Math.round(effectiveWorkers * 100) / 100);
  const detail = workerStep > 0
    ? `${structuralBase} структура + ${fromWorkers} за эфф. ${effText}/${workerStep} оплаченных раб. (${workerDetail || "нет деталей"})`
    : `${structuralBase} структурная защита`;
  return { base, structuralBase, perStep, workerStep, assigned, effectiveWorkers, fromWorkers, total, hasDefense, detail };
},

_reputationSummary(holding, _moraleStateArg = null) {
  const candidates = [];
  for (const [index, building] of (holding?.buildings?.list ?? []).entries()) {
    if (this._buildingStatus(building).value !== "built") continue;
    const rawValue = this._safeNumber(building?.reputation, 0);
    if (!rawValue) continue;
    const socialStatus = rawValue > 0 ? buildingConfirmedSocialStatus(holding, building) : null;
    if (rawValue > 0 && !socialStatus.active) continue;
    if (rawValue < 0 && !buildingConfirmedHarmActive(holding, building)) continue;
    const serviceFactor = rawValue > 0 ? (socialStatus.laborFactor ?? 1) : 1;
    const activeValue = scaleIntegerBuildingEffect(rawValue, serviceFactor);
    if (!activeValue) continue;
    const templateId = String(building?.templateId ?? "").trim().toLowerCase();
    const instanceId = String(building?.id ?? "").trim();
    candidates.push({
      building,
      index,
      rawValue,
      activeValue,
      serviceFactor,
      templateId,
      instanceId,
      groupKey: templateId ? `template:${templateId}` : `instance:${instanceId || "legacy"}:${index}`,
      stableKey: instanceId || `legacy-${String(index).padStart(8, "0")}`
    });
  }
  candidates.sort((left, right) => {
    if (left.groupKey < right.groupKey) return -1;
    if (left.groupKey > right.groupKey) return 1;
    if (left.stableKey < right.stableKey) return -1;
    if (left.stableKey > right.stableKey) return 1;
    return left.index - right.index;
  });

  let total = 0;
  let undiminishedTotal = 0;
  const buildings = [];
  const groupRanks = new Map();
  for (const candidate of candidates) {
    const rank = (groupRanks.get(candidate.groupKey) ?? 0) + 1;
    groupRanks.set(candidate.groupKey, rank);
    const repeated = Boolean(candidate.templateId) && rank > 1;
    const repeatAllowed = candidate.building?.repeatSettlementEffects === true;
    const value = repeated && !repeatAllowed ? 0 : candidate.activeValue;
    total += value;
    undiminishedTotal += candidate.rawValue;
    buildings.push({
      id: candidate.instanceId,
      name: candidate.building.name || "Здание",
      rawValue: candidate.rawValue,
      activeValue: candidate.activeValue,
      serviceFactor: candidate.serviceFactor,
      value,
      rank,
      repeated,
      repeatAllowed,
      templateId: candidate.templateId
    });
  }
  const population = populationReputationBonus(holding);
  const gmMod = this._gmSettlementModifiers(holding).reputation;
  const politicsMod = politicsRuntimeEffects(holding)?.reputation ?? 0;
  const moraleMod = 0;
  const adjusted = Math.max(0, total + population.bonus + gmMod + politicsMod);
  const modText = gmMod ? `ГМ ${gmMod > 0 ? "+" : ""}${gmMod}` : "";
  const populationText = population.bonus > 0
    ? `Население (${population.livingCount} жит., ${population.tierLabel}): +${population.bonus}`
    : "";
  const signed = (value) => `${value > 0 ? "+" : ""}${value}`;
  const buildingText = buildings.map((item) => {
    if (item.repeated && !item.repeatAllowed) return `${item.name}: ${signed(item.rawValue)} → 0 (повтор шаблона)`;
    if (item.value !== item.rawValue) return `${item.name}: ${signed(item.rawValue)} → ${signed(item.value)} (активность/обслуживание)`;
    return `${item.name}: ${signed(item.value)}${item.repeated ? " (повтор разрешён явно)" : ""}`;
  }).join("; ");
  const extras = [populationText, modText].filter(Boolean).join("; ");
  const tooltip = buildings.length
    ? `Репутация вычисляется от действующих зданий и масштаба населения. По умолчанию вклад даёт первый действующий экземпляр шаблона; повторы дают 0, если шаблон явно не разрешает исключение: ${buildingText}. База ${total}${extras ? `; ${extras}` : ""}. Итого ${adjusted}.`
    : `Построенные здания пока не дают репутацию.${extras ? ` ${extras}. Итого ${adjusted}.` : ""}`;
  return {
    base: 0,
    bonus: adjusted,
    total: adjusted,
    rawTotal: total,
    undiminishedTotal,
    populationBonus: population.bonus,
    populationCount: population.livingCount,
    populationTierLabel: population.tierLabel,
    gmMod,
    politicsMod,
    moraleMod,
    buildings,
    bonusText: "",
    tooltip: `${tooltip}${politicsMod ? ` Политика ${signed(politicsMod)}.` : ""}`
  };
},

_defenseSummary(holding, moraleStateArg = null, workerContext = null, options = {}) {
  const publicOnly = Boolean(options?.publicOnly ?? (typeof game !== "undefined" ? game?.user?.isGM !== true : false));
  const scopedHolding = publicOnly && holding
    ? {
      ...holding,
      buildings: { ...(holding.buildings ?? {}), list: (holding.buildings?.list ?? []).filter((building) => building?.visibility !== "gm") },
      people: { ...(holding.people ?? {}), list: (holding.people?.list ?? []).filter((person) => person?.visibility !== "gm") }
    }
    : holding;
  let total = 0;
  const buildings = [];
  for (const building of scopedHolding?.buildings?.list ?? []) {
    const summary = this._buildingDefenseSummary(building, scopedHolding, publicOnly ? null : workerContext, null, { publicOnly });
    if (!summary.total) continue;
    total += summary.total;
    buildings.push({ name: building.name || "Здание", value: summary.total, detail: summary.detail });
  }
  const gmMod = this._gmSettlementModifiers(holding).defense;
  const politicsMod = politicsRuntimeEffects(holding)?.defense ?? 0;
  const moraleState = moraleStateArg ?? this._moraleState(this._calculateMorale(holding));
  const moraleMod = moraleState.value < 0 ? -1 : 0;
  const adjusted = Math.max(0, total + gmMod + politicsMod + moraleMod);
  const modText = [gmMod ? `ГМ ${gmMod > 0 ? "+" : ""}${gmMod}` : "", moraleMod ? `довольство ${moraleMod}` : ""].filter(Boolean).join("; ");
  const baseTooltip = buildings.length ? buildings.map((item) => `${item.name}: +${item.value} (${item.detail})`).join("; ") : "Построенные оборонные здания пока не дают защищенность.";
  return { base: 0, bonus: adjusted, total: adjusted, rawTotal: total, gmMod, politicsMod, moraleMod, buildings, tooltip: `${baseTooltip}${modText ? ` Модификаторы: ${modText}.` : ""}${politicsMod ? ` Политика ${politicsMod > 0 ? "+" : ""}${politicsMod}.` : ""}` };
},

_isMoneyResource(value) {
  return /(деньг|монет|money|coin|coins|silver|gold|медн|серебр|золот)/i.test(String(value ?? ""));
}
};
