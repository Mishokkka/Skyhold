import { WORK_UNITS_PER_QD, workerProductionQualification } from "../workers/building-qualification.js";
import { whole } from "./operation-fields.js";

export { WORK_UNITS_PER_QD };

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

export function workBudget(operation, workSlots, workQd, result) {
  Object.assign(result, { workQdUsed: 0, workUnitsUsed: 0, usedWorkerIds: [] });
  const units = workSlots?.map((slot) => operation.useWorkerQualification === false
    ? WORK_UNITS_PER_QD : whole(slot.workUnits, "workUnits"));
  let remaining = whole(units ? units.reduce((sum, value) => sum + value, 0)
    : whole(workQd, "workQd") * WORK_UNITS_PER_QD, "work budget");
  let credited = 0, index = 0;
  return {
    get remaining() { return remaining; },
    spend(requested) {
      const used = Math.min(requested, remaining);
      remaining -= used;
      result.workUnitsUsed += used;
      if (!units) result.workQdUsed = Math.ceil(result.workUnitsUsed / WORK_UNITS_PER_QD);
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
