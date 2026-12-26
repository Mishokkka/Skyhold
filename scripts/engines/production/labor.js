import { productionWorkUnits, WORK_UNITS_PER_QD } from "./effective-work.js";
import { residentLaborUnavailableReason, productionPreparationGoal } from "../../data/labor-model.js";
import { DEFAULT_NORMAL_LABOR_QD, residentLaborCapacity, holdingNormalLaborQd } from "../../data/labor-budget.js";
import { normalizeWorkAllocation, workAllocationTargetKey, workAllocationTotals } from "../../data/work-allocations.js";
import { financeObligationBlockers } from "../economy/finance-obligations.js";
import { laborWageRate } from "../economy/labor-wage-rate.js";
import { militaryDailyWage } from "../economy/military-wages.js";
import { workerAdmission } from "../workers/building-qualification.js";
import { describeBuildingWorkTargets } from "./work-targets.js";
import { constructionWageAssignmentsV74 } from "./construction.js";

export const productionTargetKey = ({ sourceId, functionId }) => workAllocationTargetKey(sourceId, functionId);

export function planProductionLabor(holding, options = {}) {
  const baseNormalQd = options.baseNormalQd ?? holdingNormalLaborQd(holding);
  const buildings = holding.buildings?.list ?? [];
  const buildingsById = new Map(buildings.map((building) => [building.id, building]));
  const targets = buildings.flatMap((building) => describeBuildingWorkTargets(holding, building, { ...options, baseNormalQd })
    .map((target) => ({ ...target, preparedUnits: productionPreparationGoal(holding, target.sourceId, target.functionId) })));
  const byKey = new Map(targets.map((target) => [productionTargetKey(target), target]));
  const buildingQd = new Map(buildings.map((building) => [building.id,
    targets.find((target) => target.sourceId === building.id)?.buildingCapacityQd ?? Infinity]));
  const priorBlockedWorkers = options.periodKey
    ? financeObligationBlockers({ finance: holding?.finance, currentPeriodKey: options.periodKey,
      currentPeriodIndex: options.periodIndex ?? 0, includeCurrent: false }).workers
    : {};
  const excludedWorkers = new Set(options.excludedWorkerIds ?? []);
  const debtBlockedWorkers = new Set(
    Object.entries(priorBlockedWorkers).filter(([, row]) => row?.blocked).map(([id]) => id)
  );
  const targetQd = new Map();
  const workers = [];
  const constructionWorkers = [];
  const roleWorkers = [];
  const construction = constructionWageAssignmentsV74(holding, { baseNormalQd });
  for (const person of holding.people?.list ?? []) {
    if (residentLaborUnavailableReason(holding, person)
      || excludedWorkers.has(String(person.id))
      || (person.volunteerLabor !== true && debtBlockedWorkers.has(String(person.id)))) continue;
    const worker = { id: person.id, name: person.name, recipientKind: "resident", wageOverrideCopper: person.wageDailyOverrideCopper,
      visibility: person.visibility === "gm" ? "gm" : "public",
      volunteer: person.volunteerLabor === true, volunteerReason: String(person.volunteerReason ?? ""), gmPriority: person.financePriority };
    if (construction.has(person.id)) {
      const assignment = construction.get(person.id);
      if (assignment.normalQd > 0) constructionWorkers.push({ ...worker, assignments: [assignment] });
      continue;
    }
    const post = String(person.workAssignment ?? "").trim();
    if (["soldier", "defenseCommander", "sheriff", "other"].includes(post)) {
      const normalQd = residentLaborCapacity(person, DEFAULT_NORMAL_LABOR_QD).normalQd;
      const dailyRateCopper = ["soldier", "defenseCommander"].includes(post)
        ? militaryDailyWage(holding, person)
        : (Number.isSafeInteger(person.wageDailyOverrideCopper) && person.wageDailyOverrideCopper > 0 ? person.wageDailyOverrideCopper : 0);
      if (normalQd > 0 && (dailyRateCopper > 0 || worker.volunteer)) {
        roleWorkers.push({
          ...worker,
          assignments: [{ sourceId: post, functionId: post, normalQd, overtimeQd: 0, dailyRateCopper, visibility: worker.visibility }]
        });
      }
      continue;
    }
    const assignments = [];
    const budget = residentLaborCapacity(person, baseNormalQd);
    const totals = workAllocationTotals(person.workAllocations);
    if (totals.normalQd > budget.normalQd || totals.overtimeQd > Math.min(budget.overtimeQd, Math.floor(totals.normalQd / 2))) {
      continue;
    }
    let normal = budget.normalQd;
    const candidates = (person.workAllocations ?? []).flatMap((raw, index) => {
      const assignment = normalizeWorkAllocation({ id: `slot-${index + 1}`, ...raw });
      const key = productionTargetKey(assignment);
      const target = byKey.get(key);
      if (!target?.available) return [];
      const admission = workerAdmission({ ...buildingsById.get(target.sourceId), workerProfile: target.admissionProfile }, person);
      if (admission.hard && !admission.eligible && !admission.overridden) return [];
      const wage = laborWageRate({
        volunteer: worker.volunteer || assignment.volunteer === true,
        wageOverrideCopper: worker.wageOverrideCopper,
        dailyRateCopper: target.finance.dailyRateCopper
      });
      if (!wage.ok) return [];
      return [{ assignment, key, target, normalQd: 0 }];
    });
    const allocate = ({ target, key }, requested) => {
      const used = targetQd.get(key) ?? 0;
      const room = buildingQd.get(target.sourceId);
      const qd = Math.min(requested, room, (target.maxQd ?? Infinity) - used);
      buildingQd.set(target.sourceId, room - qd);
      targetQd.set(key, used + qd);
      return qd;
    };
    for (const candidate of candidates) {
      candidate.normalQd = allocate(candidate, Math.min(normal, candidate.assignment.normalQd));
      normal -= candidate.normalQd;
    }
    let overtime = Math.min(budget.overtimeQd, Math.floor((budget.normalQd - normal) / 2));
    for (const candidate of candidates) {
      const { assignment, target, normalQd } = candidate;
      const overtimeQd = target.overtimeAllowed ? allocate(candidate, Math.min(overtime, assignment.overtimeQd)) : 0;
      overtime -= overtimeQd;
      if (normalQd || overtimeQd) assignments.push({ ...assignment, normalQd, overtimeQd,
        workUnitsPerQd: productionWorkUnits(buildingsById.get(target.sourceId), person, target),
        dailyRateCopper: target.finance.dailyRateCopper, scheduleMode: target.scheduleMode, visibility: target.visibility });
    }
    if (assignments.length) workers.push({ ...worker, normalQdPerDay: budget.normalQd < baseNormalQd ? 1 : 2, assignments });
  }
  return { targets, workers, constructionWorkers, roleWorkers };
}

export function buildProductionWorkSchedule(workers, { workingDays = 9 } = {}) {
  const schedule = Array.from({ length: 40 }, () => new Map());
  const coverage = new Map();
  for (const worker of workers) {
    const used = new Set();
    const ordered = [...worker.assignments].sort((first, second) =>
      Number(second.scheduleMode === "daily-4qd") - Number(first.scheduleMode === "daily-4qd"));
    for (const assignment of ordered) {
      const key = productionTargetKey(assignment);
      const daily = assignment.scheduleMode === "daily-4qd";
      if (!coverage.has(key)) coverage.set(key, Array(10).fill(0));
      const days = coverage.get(key);
      const normalWindows = worker.normalQdPerDay === 1 || worker.ageGroup === "Ре" ? [0] : [0, 1];
      for (const [qty, windows] of [[assignment.normalQd, normalWindows], [assignment.overtimeQd, [2]]]) {
        for (let count = 0; count < qty; count++) {
          const eligibleDays = Array.from({ length: daily ? 10 : workingDays }, (_, day) => day);
          if (daily) eligibleDays.sort((first, second) => days[first] - days[second] || first - second);
          const step = eligibleDays.flatMap((day) => windows.map((offset) => day * 4 + offset)).find((candidate) => !used.has(candidate));
          if (step === undefined) throw new Error(`No labor slot for ${worker.id}: ${key}`);
          used.add(step);
          days[Math.floor(step / 4)]++;
          const slot = schedule[step].get(key) ?? { workQd: 0, workerIds: new Set(), workSlots: [] };
          slot.workQd++;
          slot.workSlots.push({ workerId: worker.id, workUnits: assignment.workUnitsPerQd ?? WORK_UNITS_PER_QD });
          slot.workerIds.add(worker.id);
          schedule[step].set(key, slot);
        }
      }
    }
  }
  return schedule;
}
