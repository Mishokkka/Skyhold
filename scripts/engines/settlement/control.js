import { financeWorkerBlockState } from "../economy/finance-obligations.js";
import {
  buildingActiveWorkerSummary,
  buildingServiceBlockReasons,
  buildingServiceFunctionId
} from "../economy/building-service.js";
import { isResidentInPopulation } from "../../data/resident-presence.js";
import { buildingProductionOperations, hasHiddenServiceFunction, productionOperationFunctionId } from "../../data/access-guard.js";
import { resolveCanonicalFunctionProvider } from "../production/building-queries.js";
import { politicsRuntimeEffects } from "../politics/runtime-effects.js";
import { isSheriffAppointment } from "../../data/control-appointments.js";

function text(value = "") {
  return String(value ?? "").trim();
}

function whole(value, fallback = 0) {
  const parsed = Number(value);
  return Math.max(0, Math.floor(Number.isFinite(parsed) ? parsed : fallback));
}

function signedRound(value = 0) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || !parsed) return 0;
  return Math.sign(parsed) * Math.round(Math.abs(parsed));
}

function standaloneSheriff(holding = {}) {
  const candidates = (holding?.people?.list ?? []).filter((person) => {
    if (!isResidentInPopulation(person, holding) || whole(person?.injuredDays) > 0) return false;
    if (!isSheriffAppointment(person)) return false;
    return person?.volunteerLabor === true || !financeWorkerBlockState({ finance: holding?.finance, workerId: text(person?.id) }).blocked;
  });
  return candidates[0] ?? null;
}

function controlValue(control = {}, workforce = {}, kind = "general", factor = 1, laborFactor = 1) {
  const flat = whole(control?.[`${kind}Flat`]);
  const perWorker = whole(control?.[`${kind}PerWorker`]);
  const maximum = whole(control?.maximum);
  const workers = Math.max(0, Number(workforce?.equivalentWorkers) || 0);
  let value = flat * laborFactor + perWorker * workers;
  if (maximum > 0) value = Math.min(value, maximum);
  return Math.max(0, signedRound(value * Math.max(0, Math.min(1, Number(factor) || 0))));
}

/** Control effects belong to defense whenever present, falling back to the primary service function (e.g. meeting-house). */
export function controlServiceFunctionId(building = {}) {
  if (building?.production?.version === 2) {
    if (hasHiddenServiceFunction(building, "defense")) return null;
    const defenseProvider = resolveCanonicalFunctionProvider(building, "defense");
    if (defenseProvider) return productionOperationFunctionId(defenseProvider);
    const primary = buildingServiceFunctionId(building);
    if (hasHiddenServiceFunction(building, primary)) return null;
    const primaryProvider = resolveCanonicalFunctionProvider(building, primary)
      ?? (hasHiddenServiceFunction(building, "culture") ? null : resolveCanonicalFunctionProvider(building, "culture"))
      ?? (hasHiddenServiceFunction(building) ? null : buildingProductionOperations(building).find((op) => op.kind === "service"));
    if (primaryProvider) return productionOperationFunctionId(primaryProvider);
    if (hasHiddenServiceFunction(building)) return null;
  }
  return building?.functions?.defense === true ? "defense" : buildingServiceFunctionId(building);
}

export function controlTier(ceiling) {
  const value = Number(ceiling);
  if (!text(ceiling) || !Number.isFinite(value)) return null;
  if (value >= 0) return { tier: "IV", tierProtection: 20 };
  if (value >= -2) return { tier: "III", tierProtection: 15 };
  if (value >= -5) return { tier: "II", tierProtection: 10 };
  return { tier: "I", tierProtection: 5 };
}

function riskPercent(dice) {
  return dice > 0 ? Math.round((1 - (5 / 6) ** dice) * 100) : 0;
}

/**
 * Control is derived state. It is deliberately never persisted as a settlement
 * total: workers, debts, maintenance and population can all change it.
 */
export function settlementControlSummary(holding = {}, { rawMorale = 0, includePolitics = true } = {}) {
  const population = (holding?.people?.list ?? []).filter((person) => isResidentInPopulation(person, holding)).length;
  const sources = [];
  let generalControl = 0;
  let unrestOnlyControl = 0;

  const sheriff = standaloneSheriff(holding);
  if (sheriff) {
    sources.push({
      id: `sheriff:${text(sheriff.id)}`,
      name: sheriff.name || "Шериф",
      general: 1,
      unrestOnly: 0,
      ...controlTier(-10),
      effectiveCapacity: 10,
      sourceKind: "appointment"
    });
    generalControl += 1;
  }

  for (const building of holding?.buildings?.list ?? []) {
    const control = building?.control;
    if (!control || typeof control !== "object") continue;
    const controlFn = controlServiceFunctionId(building);
    if (!controlFn) continue;
    const status = buildingServiceBlockReasons(holding, building, controlFn);
    if (!status.active) continue;
    const workforce = buildingActiveWorkerSummary(holding, building, status.functionId);
    const general = controlValue(control, workforce, "general", status.active ? 1 : 0, status.laborFactor);
    const unrestOnly = controlValue(control, workforce, "unrestOnly", status.active ? 1 : 0, status.laborFactor);
    const institution = controlTier(control.ceiling);
    const rawCapacity = whole(control.capacity);
    const effectiveCapacity = control.generalPerWorker > 0
      ? Math.min(rawCapacity, Math.floor(10 * workforce.equivalentWorkers + 1e-9)) : rawCapacity;
    if (!general && !unrestOnly && !(institution && effectiveCapacity)) continue;
    sources.push({
      id: text(building.id),
      templateId: text(building.templateId),
      name: building.name || "Здание",
      general,
      unrestOnly,
      tier: institution?.tier ?? null,
      tierProtection: institution?.tierProtection ?? 0,
      effectiveCapacity,
      sourceKind: "building",
      workers: workforce.count,
      qd: workforce.qd
    });
    generalControl += general;
    unrestOnlyControl += unrestOnly;
  }

  const politics = includePolitics ? politicsRuntimeEffects(holding) : null;
  if (politics?.control || politics?.unrestControl) {
    sources.push({ id: "politics", name: "Политика", general: politics.control ?? 0,
      unrestOnly: politics.unrestControl ?? 0, tier: null, tierProtection: 0, effectiveCapacity: 0, sourceKind: "politics" });
    generalControl = Math.max(0, generalControl + (politics.control ?? 0));
    unrestOnlyControl += politics.unrestControl ?? 0;
  }

  let remaining = population;
  let protectionSum = 0;
  sources.sort((left, right) => right.tierProtection - left.tierProtection);
  for (const source of sources) {
    source.usedCoverage = source.tier ? Math.min(remaining, source.effectiveCapacity) : 0;
    protectionSum += source.usedCoverage * source.tierProtection;
    remaining -= source.usedCoverage;
  }
  const institutionalProtection = population ? Math.round(protectionSum / population) : 0;
  const morale = Number.isFinite(Number(rawMorale)) ? Number(rawMorale) : 0;
  const disorderMorale = morale >= 0 ? morale : Math.min(0, morale + institutionalProtection);
  const orderRequirement = Math.ceil(population / 10);
  const crimeDeficit = Math.max(0, orderRequirement - generalControl);
  const unrestPressure = population && morale < 0 ? Math.ceil(Math.max(0, -disorderMorale) / 5) : 0;
  const unrestDeficit = population ? Math.max(0, unrestPressure - unrestOnlyControl) : 0;
  const unrestDice = !population || morale >= 0 ? 0 : morale <= -30 ? Math.max(1, unrestDeficit) : unrestDeficit;
  return {
    population, orderRequirement, generalControl, unrestOnlyControl,
    orderReserve: Math.max(0, generalControl - orderRequirement),
    crimeDeficit, crimeDice: crimeDeficit, crimeRiskPercent: riskPercent(crimeDeficit),
    rawMorale: morale, disorderMorale, institutionalProtection, institutionalCoverage: population - remaining,
    unrestPressure, unrestDeficit, unrestDice, unrestRiskPercent: riskPercent(unrestDice), sources
  };
}

export function controlIncidentSeverity(control = {}) {
  const morale = Number(control.disorderMorale ?? control.rawMorale ?? 0);
  if (control.rawMorale <= -30 && morale <= -25) return { level: 2, id: "riot", label: "открытый бунт" };
  if (morale <= -15) return { level: 1, id: "sabotage", label: "саботаж" };
  return { level: 0, id: "protest", label: "протест или локальный конфликт" };
}
