import { WORK_UNITS_PER_QD, workerProductionQualification } from "../workers/building-qualification.js";
import { politicsRuntimeEffects } from "../politics/runtime-effects.js";
import { frozenYieldPercent } from "./morale-yield.js";
import { whole } from "./operation-fields.js";

export { WORK_UNITS_PER_QD };

export function craftSpeedPercent(holding) {
  if (!holding || typeof holding !== "object") return 0;
  const morale = frozenYieldPercent(holding);
  const politics = Number(politicsRuntimeEffects(holding)?.productionPercent) || 0;
  return morale + politics;
}

export function scaleWorkUnits(units, speedPercent = 0) {
  const raw = whole(units, "workUnits");
  const pct = Number.isFinite(Number(speedPercent)) ? Number(speedPercent) : 0;
  if (!pct || !raw) return raw;
  const factorBps = Math.max(0, 10_000 + Math.round(pct * 100));
  return Math.floor((raw * factorBps) / 10_000);
}

export function productionWorkUnits(building, person, operation) {
  if (!["craft", "agriculture"].includes(operation?.kind) || operation.useWorkerQualification === false) {
    return WORK_UNITS_PER_QD;
  }
  const effectiveBuilding = operation.admissionProfile
    ? { ...building, workerProfile: operation.admissionProfile }
    : building;
  return workerProductionQualification(effectiveBuilding, person).workUnits;
}

export function progressUnits(units, qd, field) {
  if (units !== undefined) return whole(units, field);
  if (!Number.isFinite(qd) || qd < 0) throw new TypeError(`Invalid ${field}`);
  return whole(Math.round(qd * WORK_UNITS_PER_QD), field);
}

export function workBudget(operation, workSlots, workQd, result, { speedPercent = 0 } = {}) {
  Object.assign(result, { workQdUsed: 0, workUnitsUsed: 0, usedWorkerIds: [] });
  const units = workSlots?.map((slot) => scaleWorkUnits(
    operation.useWorkerQualification === false ? WORK_UNITS_PER_QD : whole(slot.workUnits, "workUnits"),
    speedPercent
  ));
  const unitPerQd = units ? WORK_UNITS_PER_QD : scaleWorkUnits(WORK_UNITS_PER_QD, speedPercent);
  let remaining = whole(units ? units.reduce((sum, value) => sum + value, 0)
    : whole(workQd, "workQd") * unitPerQd, "work budget");
  let credited = 0, index = 0;
  return {
    get remaining() { return remaining; },
    spend(requested) {
      const used = Math.min(requested, remaining);
      remaining -= used;
      result.workUnitsUsed += used;
      if (!units) result.workQdUsed = unitPerQd > 0 ? Math.ceil(result.workUnitsUsed / unitPerQd) : 0;
      else while (credited < result.workUnitsUsed) {
        if (units[index]) {
          result.usedWorkerIds.push(workSlots[index].workerId);
          result.workQdUsed++;
        }
        credited += units[index++];
      }
      return used;
    }
  };
}
