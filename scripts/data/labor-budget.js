import { ageGroupFromAge, ageThresholdsFor, raceKeyFromResident } from "../generators/resident-rules.js";
import { buildingProductionOperations, productionOperationFunctionId } from "./access-guard.js";
import { allocationFunctionId, allocationSourceId, allocationNormalQd, allocationTotalQd } from "./labor-primitives.js";
import { isResidentAbsentForLabor } from "./resident-presence.js";

export const WORKING_DAYS_PER_TENDAY = 9;
export const DEFAULT_NORMAL_LABOR_QD = WORKING_DAYS_PER_TENDAY * 2;
export const MIN_SERVICE_WORKING_DAYS = 6;
export const MIN_SERVICE_UNIT_QD = MIN_SERVICE_WORKING_DAYS * 2;

export function effectiveServiceUnitQd(holding) {
  return Math.max(MIN_SERVICE_UNIT_QD, normalLaborQdPerTenday(holding));
}

export function normalizeThresholdMode(value, fallback = "calendar") {
  if (value === "fixed" || value === "calendar") return value;
  return fallback === "fixed" ? "fixed" : "calendar";
}

export function serviceUnitQd(holding, mode) {
  return mode === "fixed" ? DEFAULT_NORMAL_LABOR_QD : effectiveServiceUnitQd(holding);
}

export function resolveMinOperationalQd(holding, baseMinQd, { mode = "calendar", multiplier = 1 } = {}) {
  if (!Number.isFinite(baseMinQd) || baseMinQd <= 0) return 0;
  return Math.max(1, Math.ceil((baseMinQd * serviceUnitQd(holding, mode) / DEFAULT_NORMAL_LABOR_QD) * multiplier));
}

export const DEFAULT_DAYS_OFF_PER_TENDAY = 0;
export const MAX_DAYS_OFF_PER_TENDAY = 5;

/** A personal budget, not the length of a tenday or a change to the wage unit. */
export function normalLaborQdPerTenday(holding) {
  return (WORKING_DAYS_PER_TENDAY - holdingDaysOffPerTenday(holding)) * 2;
}

export function residentLaborCapacity(person = {}, normalQd = DEFAULT_NORMAL_LABOR_QD) {
  const child = String(person.ageGroup ?? ageGroupFromAge(person.age, person.race, person.subrace, person.raceId)) === "Ре";
  const threshold = Math.min(Math.max(0, Number(ageThresholdsFor(raceKeyFromResident(person))?.young ?? 18) - 1), 12);
  return {
    normalQd: child ? (Number(person.age ?? 0) >= threshold ? Math.floor(normalQd / 2) : 0) : normalQd,
    overtimeQd: child ? 0 : Math.floor(normalQd / 2)
  };
}

function daysOff(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.min(MAX_DAYS_OFF_PER_TENDAY, Math.floor(number))) : DEFAULT_DAYS_OFF_PER_TENDAY;
}

export function holdingDaysOffPerTenday(holding) {
  return daysOff(holding?.gm?.labor?.daysOffPerTenday ?? holding?.daysOffPerTenday);
}

export function holdingNormalLaborQd(holding, { workingDays = WORKING_DAYS_PER_TENDAY, baseNormalQd = null } = {}) {
  if (workingDays === WORKING_DAYS_PER_TENDAY && baseNormalQd === null) return normalLaborQdPerTenday(holding);
  const calendarQd = 2 * (Number.isSafeInteger(workingDays) && workingDays >= 0 ? workingDays : WORKING_DAYS_PER_TENDAY);
  const base = Number.isSafeInteger(baseNormalQd) && baseNormalQd >= 0 ? Math.min(baseNormalQd, calendarQd) : calendarQd;
  return Math.max(0, base - 2 * holdingDaysOffPerTenday(holding));
}

export function targetOvertimeKind(building, kind, config = {}, allowMedicalOvertime = true) {
  const medical = kind === "medical" || config.fulfillsFunctions?.includes("medical");
  const policy = config.overtimeKind ?? (medical ? "medical" : "standard");
  if (policy === "none" || config.overtimeAllowed === false) return "none";
  if (policy === "medical") return allowMedicalOvertime ? "medical" : "none";
  return config.overtimeAllowed === true || building.overtimeAllowed === true ? "standard" : "none";
}

export function daysOffConflictSummary(holding = {}, nextDaysOff = 0, options = {}) {
  const next = daysOff(nextDaysOff);
  const budget = holdingNormalLaborQd({ daysOffPerTenday: next }, options);
  const conflicts = [];
  for (const person of holding?.people?.list ?? []) {
    if (!person || person.dead || isResidentAbsentForLabor(holding, person)) continue;
    let normalQd = 0, overtimeQd = 0, overtimeDisabled = false;
    for (const row of Array.isArray(person.workAllocations) ? person.workAllocations : []) {
      const normal = allocationNormalQd(row);
      normalQd += normal;
      const extra = allocationTotalQd(row) - normal;
      overtimeQd += extra;
      if (extra <= 0) continue;
      const building = holding.buildings?.list?.find((entry) => entry.id === allocationSourceId(row));
      if (!building) continue;
      const fn = allocationFunctionId(row);
      const op = buildingProductionOperations(building).find((entry) => productionOperationFunctionId(entry) === fn);
      if (targetOvertimeKind(building, op?.kind ?? fn, op ?? building[fn], options.allowMedicalOvertime) === "none") overtimeDisabled = true;
    }
    const capacity = residentLaborCapacity(person, budget);
    const maxOvertimeQd = Math.min(capacity.overtimeQd, Math.floor(normalQd / 2));
    if (overtimeDisabled || normalQd > capacity.normalQd || overtimeQd > maxOvertimeQd) {
      conflicts.push({ personId: String(person.id ?? ""), name: String(person.name || person.id || "Житель"),
        normalQd, overtimeQd, overtimeDisabled, maxNormalQd: capacity.normalQd, maxOvertimeQd, budgetMaxOvertimeQd: capacity.overtimeQd });
    }
  }
  return { daysOff: next, conflicts, hasConflicts: conflicts.length > 0 };
}
