import { craftSpeedPercent, productionWorkUnits, scaleWorkUnits, WORK_UNITS_PER_QD } from "../../engines/production/effective-work.js";
import { politicsRuntimeEffects } from "../../engines/politics/runtime-effects.js";
import { buildWorkAllocationTargets, buildPlannedWorkSlots } from "../../data/work-allocations.js";
import { buildingProductionOperations, canReadResident, canReadWorkTarget, hiddenBuildingIds, productionOperationFunctionId } from "../../data/access-guard.js";
import { isResidentInPopulation } from "../../data/resident-presence.js";
import { DEFAULT_NORMAL_LABOR_QD, normalLaborQdPerTenday } from "../../data/labor-budget.js";
import { isWorkforcePlanRowVisible, mergePublicWorkAllocations, normalizeProductionGoals, workforcePlan, workforceKey, workforceLockKey, workforceCapacity, workforceUnavailable, workforceChangeError } from "../../data/workforce-plan.js";
import { workerAdmission, buildingCompositionStatus } from "../../engines/workers/building-qualification.js";
import { financePeriodIdentity } from "../../engines/economy/finance-period.js";
import { calculatePlannedWorkerWage, financeObligationBlockers } from "../../engines/economy/finance-obligations.js";
import { findV74Operation, workforceTaskState, workforceOperationalMinimum, workforceProductionGoalState } from "./workforce-task-state.js";
import { buildingLaborCapacityQd, buildingWorkReservations, productionPreparationGoal } from "../../data/labor-model.js";

const clone = (value) => structuredClone(value);
const sum = (rows, field) => rows.reduce((total, row) => total + Number(row[field] || 0), 0);
const hasWork = (row) => Number(row?.normalQd ?? 0) > 0 || Number(row?.overtimeQd ?? 0) > 0;

export function createWorkforceDraft(holding) {
  const plan = clone(workforcePlan(holding));
  return {
    plan: {
      version: 2,
      locks: Array.isArray(plan?.locks) ? plan.locks : [],
      productionGoals: normalizeProductionGoals(plan?.productionGoals)
    },
    edited: [],
    allocations: Object.fromEntries((holding.people?.list ?? []).map((person) => [
      String(person.id),
      clone(person.workAllocations ?? [])
    ]))
  };
}

/** Touch only edited civilians. Preserve GM admission exceptions, ships, and all other assignments. */
export function applyWorkforceDraft(holding, draft, { isGM = true } = {}) {
  const hidden = hiddenBuildingIds(holding, isGM);
  const isHiddenRow = isGM ? hidden : (row) => !canReadWorkTarget(holding, row, { isGM: false });
  const plan = clone(draft.plan ?? {});
  holding.workforcePlan = {
    version: 2,
    locks: Array.isArray(plan.locks) ? plan.locks : [],
    productionGoals: normalizeProductionGoals(plan.productionGoals)
  };
  for (const id of draft.edited) {
    const person = (holding.people?.list ?? []).find((row) => String(row.id) === id);
    if (!person) throw new Error("Житель плана больше не существует.");
    const rows = clone(mergePublicWorkAllocations(person.workAllocations ?? [], draft.allocations[id] ?? [], isHiddenRow));
    if (rows.some(hasWork)) person.workAssignment = "";
    person.workAllocations = rows;
  }
  return holding;
}

export function workforceDraftError(holding, draft, { isGM = false } = {}) {
  let next;
  try { next = applyWorkforceDraft(clone(holding), draft, { isGM }); } catch (error) { return error.message; }
  return workforceChangeError(holding, next, { isGM });
}

export function buildWorkforceModel(holding, draft, service, { isGM = false, presenceHolding = holding, publicCraftMoralePercent = null } = {}) {
  const craftSpeed = resolveCraftSpeedPercent(holding, { isGM, publicCraftMoralePercent });
  const working = applyWorkforceDraft(clone(holding), draft, { isGM });
  const visibleAllocation = (row) => canReadWorkTarget(working, row, { isGM });
  const peopleMap = new Map((holding.people?.list ?? []).map((row) => [String(row.id), row]));
  const visiblePlanRow = (row) => visibleAllocation(row) && isWorkforcePlanRowVisible(row, { people: peopleMap, isGM });
  const projected = isGM ? working : {
    ...working,
    buildings: { ...working.buildings, list: (working.buildings?.list ?? [])
      .filter((row) => visibleAllocation({ sourceId: row.id }))
      .map((row) => row.production?.version !== 2 ? row : { ...row, production: { ...row.production,
        operations: buildingProductionOperations(row).filter((operation) => visibleAllocation({ sourceId: row.id,
          functionId: productionOperationFunctionId(operation) })) } }) },
    people: { ...working.people, list: (working.people?.list ?? []).filter((person) => canReadResident(person, { isGM }))
      .map((person) => ({ ...person, workAllocations: (person.workAllocations ?? []).filter(visibleAllocation) })) },
    workforcePlan: { ...working.workforcePlan, locks: working.workforcePlan.locks.filter(visiblePlanRow),
      productionGoals: working.workforcePlan.productionGoals.filter(visiblePlanRow) }
  };
  const identity = financePeriodIdentity(working, 40);
  const oldBlockers = financeObligationBlockers({
    finance: working.finance, currentPeriodKey: identity.periodKey, currentPeriodIndex: identity.periodIndex, includeCurrent: false
  });
  const buildingMap = new Map((projected.buildings?.list ?? []).map((row) => [String(row.id), row]));
  const locks = new Set(projected.workforcePlan.locks.map(workforceLockKey));
  const targets = buildWorkAllocationTargets(working).filter(visibleAllocation);
  const tasks = targets.map((target) => {
    const building = buildingMap.get(target.buildingId);
    const state = workforceTaskState(working, target, building, { isGM });
    const debt = oldBlockers.buildings[target.sourceId];
    const blocked = debt?.mothballed || debt?.baseDebtCopper > 0 || debt?.operatingByFunction?.operation?.debtCopper > 0
      || debt?.operatingByFunction?.[target.functionId]?.debtCopper > 0;
    const preparedUnits = productionPreparationGoal(projected, target.sourceId, target.functionId) ?? 0;
    const preparation = workforceProductionGoalState(building, target.functionId, preparedUnits);
    if (preparation.allowed && preparedUnits) state.effectiveNeed = Math.max(state.effectiveNeed, preparation.effectiveNeed);
    return {
      ...target,
      ...state,
      building,
      name: building?.name || "Поселение",
      functionName: target.functionName || target.label.split(" · ")[1] || "Работа",
      capacityQd: buildingLaborCapacityQd(building),
      preparedUnits,
      hasProductionGoal: preparation.allowed,
      preparationWarning: preparation.warning,
      preparationWorkQd: Math.round(preparation.effectiveNeed * 100) / 100,
      dailyRateCopper: target.dailyRateCopper,
      goal: 0,
      category: preparedUnits && state.category === "optional" ? "chosen" : state.category,
      blocked: target.available === false ? target.blockedReason : blocked ? "Работа остановлена финансовыми обязательствами" : "",
      assignable: target.available !== false && !blocked,
      normalQd: 0,
      overtimeQd: 0,
      effectiveQd: 0,
      assignments: [],
      daily: Array(10).fill(0),
      effectiveDaily: Array(10).fill(0),
      staff: 0,
      minimum: 0,
      warnings: []
    };
  });
  const taskMap = new Map(tasks.map((row) => [row.key, row]));
  const slotsByPerson = new Map();
  // A retained draft must not bring back residents who have since died or left.
  const presentPeople = new Map((presenceHolding.people?.list ?? []).filter((person) => isResidentInPopulation(person, presenceHolding))
    .map((person) => [String(person.id), person]));
  const coverage = new Map();
  const people = (holding.people?.list ?? []).filter((person) => canReadResident(person, { isGM }) && presentPeople.has(String(person.id))).map((person) => {
    const id = String(person.id);
    const unavailable = workforceUnavailable(presenceHolding, presentPeople.get(id))
      || (person.volunteerLabor !== true && oldBlockers.workers[id]?.blocked ? "Долг по оплате труда" : "");
    const capacity = workforceCapacity(person, working);
    const rows = (draft.allocations[id] ?? []).filter(visibleAllocation).map((row) => ({
      ...row,
      key: workforceKey(row),
      locked: locks.has(workforceLockKey({ ...row, personId: id })),
      label: taskMap.get(workforceKey(row))?.label || "Работа недоступна — снимите назначение",
      known: taskMap.has(workforceKey(row))
    }));
    const normalQd = sum(rows, "normalQd"), overtimeQd = sum(rows, "overtimeQd");
    const wagePlan = {
      id,
      volunteer: person.volunteerLabor === true,
      volunteerReason: String(person.volunteerReason ?? ""),
      wageOverrideCopper: person.wageDailyOverrideCopper,
      assignments: rows.filter(hasWork).map((row) => ({
        sourceId: row.sourceId,
        functionId: row.functionId,
        normalQd: row.normalQd,
        overtimeQd: row.overtimeQd,
        dailyRateCopper: taskMap.get(row.key)?.dailyRateCopper ?? 0,
        ...(row.volunteer === true ? { volunteer: true, volunteerReason: String(row.volunteerReason ?? "") } : {})
      }))
    };
    const priced = calculatePlannedWorkerWage(!unavailable && wagePlan || { id, assignments: [] });
    const candidate = {
      id,
      person,
      name: person.name || "Житель",
      capacity,
      normalQd,
      overtimeQd,
      allocations: rows,
      unavailable,
      free: unavailable ? 0 : Math.max(0, capacity.normalQd - normalQd),
      wage: priced.dueCopper,
      wageValid: priced.ok,
      wageIssue: priced.ok ? "" : "Проверьте ставку оплаты, QD или договорённость о бесплатной работе"
    };
    if (!unavailable) {
      // Daily windows are independent of the personal tenday budget.
      const child = capacity.overtimeQd === 0;
      const slots = buildPlannedWorkSlots(rows, 40, { normalQdPerDay: child ? 1 : 2,
        overtimeQdPerDay: child ? 0 : 1, workingDays: normalLaborQdPerTenday(working) / 2, coverage: priced.ok ? coverage : undefined });
      slotsByPerson.set(id, priced.ok ? slots : new Map());
      for (const row of rows) {
        const task = taskMap.get(row.key);
        if (!task || !hasWork(row)) continue;
        const qualification = priced.ok ? laborEfficiency(task, person) : 0;
        const effectiveLabor = priced.ok ? effectiveLaborEfficiency(task, person, craftSpeed) : 0;
        task.normalQd += row.normalQd;
        task.overtimeQd += row.overtimeQd;
        const productive = task.effectiveStartStep > 0
          ? [...slots].filter(([step, slot]) => step >= task.effectiveStartStep && workforceKey(slot) === row.key).length
          : row.normalQd + row.overtimeQd;
        task.effectiveQd = Number((task.effectiveQd + productive * effectiveLabor).toFixed(4));
        task.assignments.push({ ...row, personId: id, name: candidate.name, efficiency: qualification, effectiveLabor });
      }
      for (const [step, row] of slots) {
        const task = taskMap.get(workforceKey(row));
        if (task) {
          task.daily[Math.floor(step / 4)] += 1;
          if (priced.ok) task.effectiveDaily[Math.floor(step / 4)] += 1;
        }
      }
    }
    return candidate;
  });
  const staffByBuilding = new Map();
  for (const task of tasks) {
    if (!task.buildingId) continue;
    const ids = staffByBuilding.get(task.buildingId) ?? new Set();
    task.assignments.forEach((row) => ids.add(row.personId));
    staffByBuilding.set(task.buildingId, ids);
  }
  for (const task of tasks) {
    task.staff = staffByBuilding.get(task.buildingId)?.size ?? 0;
    task.remaining = Math.max(0, task.need - task.normalQd - task.overtimeQd);
    task.effectiveRemaining = Math.max(0, Number((task.effectiveNeed - task.effectiveQd).toFixed(4)));
    task.missedDays = task.dailyNeed ? task.effectiveDaily.filter((value) => Math.floor(value + 0.00001) < task.dailyNeed).length : 0;
    const periodicRequiredCare = task.category === "required" && !task.dailyNeed && task.effectiveNeed > 0;
    task.periodicCare = periodicRequiredCare;
    task.careGap = task.dailyNeed
      ? task.effectiveDaily.reduce((sum, value) => sum + Math.max(0, task.dailyNeed - Math.floor(value + 0.00001)), 0)
      : (periodicRequiredCare ? Math.max(0, Math.ceil(task.effectiveRemaining - 0.00001)) : 0);
    task.categoryLabel = { required: "Обязательный уход", chosen: "Выбранная задача", optional: "По желанию" }[task.category];
    if (task.blocked) task.warnings.push(task.blocked);
    if (task.preparationWarning) task.warnings.push(task.preparationWarning);
    if (task.inputBlocked && task.assignments.length) task.warnings.push("Нет сырья для запуска по текущим запасам");
    if (task.assignments.length && task.building) {
      const assignedPeople = task.building?.activation?.anyWorkingFunction === true
        ? people.filter((person) => staffByBuilding.get(task.buildingId)?.has(person.id)).map((row) => row.person)
        : task.assignments.map((row) => people.find((person) => person.id === row.personId)?.person).filter(Boolean);
      if (!buildingCompositionStatus(task.building, assignedPeople, { excludeGroups: ["ЧУДОТВОРЕЦ"] }).met) {
        task.warnings.push("Не выполнен обязательный состав специалистов");
      }
    }
    if (task.assignments.length && task.idle) task.warnings.push("Выделены QD, но сейчас работы нет; проверьте события десятника");
    if (task.missedDays) task.warnings.push(`Уход: не покрыто дней — ${task.missedDays} из 10`);
    else if (periodicRequiredCare && task.careGap > 0) {
      task.warnings.push(`Уход: выделено ${task.normalQd + task.overtimeQd} из ${task.effectiveNeed} QD за десятник`);
    }
    task.attention = Boolean(task.warnings.length || task.remaining > 0 || task.effectiveRemaining > 0);
    task.totalQd = task.normalQd + task.overtimeQd;
    const activation = task.building?.activation;
    const effectiveMinQd = Math.max(0, Number(task.minQd) || 0);
    if (effectiveMinQd > 0) {
      task.note += ` Порог активации: ${effectiveMinQd} QD (включается на 100%).`;
      const relevantTotal = task.building?.production?.version === 2
        ? (task.totalQd > 0 ? task.totalQd : null)
        : (activation?.anyWorkingFunction
          ? (task.staff > 0 ? tasks.filter((row) => row.buildingId === task.buildingId).reduce((sum, row) => sum + row.normalQd + row.overtimeQd, 0) : null)
          : (task.totalQd > 0 ? workforceOperationalMinimum(task.building, tasks.filter((row) => row.buildingId === task.buildingId), task.functionId)?.qd ?? 0 : null));
      if (relevantTotal !== null && relevantTotal < effectiveMinQd) {
        task.warnings.push(`Для эффекта здания выделено ${relevantTotal} из ${effectiveMinQd} QD`);
      }
    }
    task.attention ||= Boolean(task.warnings.length);
  }
  const reservedQdByBuilding = buildingWorkReservations(projected, { presentIds: presentPeople });
  for (const task of tasks) {
    const reserved = reservedQdByBuilding.get(task.buildingId) ?? 0;
    if (task.capacityQd !== null && reserved >= task.capacityQd) {
      task.capacityMessage = `Достигнут лимит здания: ${reserved}/${task.capacityQd} QD`;
    }
  }
  return { holding, draft, people, tasks, taskMap, staffByBuilding, reservedQdByBuilding, craftSpeedPercent: craftSpeed,
    free: sum(people, "free"), normalQd: sum(people.filter((row) => !row.unavailable), "normalQd"),
    overtimeQd: sum(people.filter((row) => !row.unavailable), "overtimeQd"), wage: sum(people.filter((row) => !row.unavailable), "wage"),
    requiredGap: sum(tasks.filter((row) => row.category === "required"), "careGap"),
    chosenGap: Number(sum(tasks.filter((row) => row.category === "chosen"), "effectiveRemaining").toFixed(4)),
    warnings: tasks.filter((row) => row.attention).length, invalidWages: people.filter((row) => !row.unavailable && !row.wageValid).length };
}

function resolveCraftSpeedPercent(holding, { isGM = false, publicCraftMoralePercent = null } = {}) {
  if (isGM) return craftSpeedPercent(holding);
  const publicMorale = Number.isFinite(Number(publicCraftMoralePercent)) && publicCraftMoralePercent !== null
    ? Number(publicCraftMoralePercent)
    : 0;
  const politics = Number(politicsRuntimeEffects(holding)?.productionPercent) || 0;
  return publicMorale + politics;
}

function laborEfficiency(task, person) {
  return productionWorkUnits(task.building, person, findV74Operation(task.building, task.functionId)) / WORK_UNITS_PER_QD;
}

function effectiveLaborEfficiency(task, person, speedPercent = 0) {
  const op = findV74Operation(task.building, task.functionId);
  const baseUnits = productionWorkUnits(task.building, person, op);
  const units = op?.kind === "craft" ? scaleWorkUnits(baseUnits, speedPercent) : baseUnits;
  return units / WORK_UNITS_PER_QD;
}

export function workforceCandidate(model, person, task, _service, { fromKey = "" } = {}) {
  const existing = person.allocations.find((row) => row.key === task.key);
  const sourceRow = fromKey ? person.allocations.find((row) => row.key === fromKey && !row.locked) : null;
  const releasedInSameBuilding = sourceRow && String(sourceRow.sourceId) === String(task.buildingId)
    ? Number(sourceRow.normalQd || 0) + Number(sourceRow.overtimeQd || 0)
    : 0;
  const effectiveReservedQd = Math.max(0, (model.reservedQdByBuilding?.get(task.buildingId) ?? 0) - releasedInSameBuilding);
  const admission = task.building
    ? workerAdmission(task.admissionProfile ? { ...task.building, workerProfile: task.admissionProfile } : task.building, person.person)
    : null;
  const efficiency = laborEfficiency(task, person.person);
  const effectiveLabor = effectiveLaborEfficiency(task, person.person, model.craftSpeedPercent ?? 0);
  const rate = calculatePlannedWorkerWage({
    id: person.id,
    volunteer: person.person.volunteerLabor,
    wageOverrideCopper: person.person.wageDailyOverrideCopper,
    assignments: [{ normalQd: 2, overtimeQd: 0, dailyRateCopper: task.dailyRateCopper, volunteer: existing?.volunteer === true }]
  });
  const reason = person.unavailable || (existing?.locked ? "Назначение закреплено" : "") || task.blocked
    || (!task.assignable ? "На этой линии нельзя назначить труд" : "")
    || (admission?.hard && !admission.eligible && !admission.overridden ? "Нет обязательного допуска" : "")
    || (task.capacityQd !== null && !existing
      && effectiveReservedQd >= task.capacityQd ? "Предел труда здания исчерпан" : "")
    || (!rate.ok ? "Нужна ставка или договорённость о бесплатной работе" : "");
  return { ...person, reason, efficiency, effectiveLabor, efficiencyText: `${Math.round(efficiency * 100)}%`,
    effectiveLaborText: `${effectiveLabor.toLocaleString("ru-RU", { maximumFractionDigits: 4 })} эфф. QD / QD`, dailyRate: rate.dueCopper,
    existingNormal: existing?.normalQd ?? 0, existingOvertime: existing?.overtimeQd ?? 0,
    assignmentText: person.allocations.filter(hasWork).map((row) => `${row.label.split(" · ").slice(0, 2).join(" · ")}: ${row.normalQd}+${row.overtimeQd}`).join("; ") };
}

export function setWorkforceAllocation(draft, personId, task, normalQd, overtimeQd = 0, { isGM = true } = {}) {
  if (![normalQd, overtimeQd].every((value) => Number.isSafeInteger(value) && value >= 0)) throw new Error("Введите целое неотрицательное число QD.");
  const rows = draft.allocations[personId] ?? [];
  const previous = rows.find((row) => workforceKey(row) === task.key);
  const existingLock = (draft.plan?.locks ?? []).find((row) => String(row.personId) === String(personId) && workforceKey(row) === task.key);
  if (existingLock) {
    throw new Error(!isGM && existingLock.visibility === "gm"
      ? "Назначение недоступно. Обновите окно или обратитесь к ГМу."
      : "Сначала снимите закрепление назначения.");
  }
  const row = { ...(previous ?? { schemaVersion: 1, id: `planner-${personId}-${task.key}`, sourceId: task.sourceId, functionId: task.functionId }), normalQd, overtimeQd };
  draft.allocations[personId] = previous ? rows.map((value) => value === previous ? row : value) : [...rows, row];
  draft.allocations[personId] = draft.allocations[personId].filter(hasWork);
  if (!draft.edited.includes(personId)) draft.edited.push(personId);
}

/** One reversible edit: move only the requested QD, validate the complete result. */
export function reviseWorkforceAssignment(holding, draft, service, { personId, targetKey, fromKey = "", normalQd, overtimeQd = 0, add = false, ...options }) {
  const next = clone(draft);
  const isGM = options.isGM === true;
  let model = buildWorkforceModel(holding, next, service, options);
  let person = model.people.find((row) => row.id === personId);
  if (!person) throw new Error("Житель недоступен для распределения.");
  if (person.unavailable) throw new Error(person.unavailable);
  if (![normalQd, overtimeQd].every((value) => Number.isSafeInteger(value) && value >= 0)) throw new Error("Введите целое неотрицательное число QD.");
  if (fromKey) {
    if (fromKey === targetKey) throw new Error("Для переноса выберите другую работу.");
    const source = person.allocations.find((row) => row.key === fromKey);
    const releasedQd = normalQd + overtimeQd;
    if (!source || normalQd > source.normalQd || overtimeQd > source.overtimeQd || !releasedQd) throw new Error("Для переноса не хватает QD в исходном назначении.");
    setWorkforceAllocation(next, personId, source, source.normalQd - normalQd, source.overtimeQd - overtimeQd, { isGM });
    model = buildWorkforceModel(holding, next, service, options);
    person = model.people.find((row) => row.id === personId);
  }
  const task = model.taskMap.get(targetKey);
  if (!task) throw new Error("Работа недоступна для назначения.");
  const candidate = workforceCandidate(model, person, task, service);
  if (candidate.reason) throw new Error(candidate.reason);
  setWorkforceAllocation(next, personId, task,
    normalQd + (fromKey || add ? candidate.existingNormal : 0),
    overtimeQd + (fromKey || add ? candidate.existingOvertime : 0), { isGM });
  const error = workforceDraftError(holding, next, options);
  if (error) throw new Error(error);
  return next;
}

/** Incremental, opt-in helper. It never removes existing work and never fills optional capacities. */
export function proposeWorkforceAssignments(holding, draft, service, { isGM = false, presenceHolding = holding, publicCraftMoralePercent = null, taskKeys = null, personIds = null, qd = null, useBuildingMinimum = false } = {}) {
  if (qd !== null && qd !== "all" && (!Number.isSafeInteger(qd) || qd < 1 || qd > DEFAULT_NORMAL_LABOR_QD)) throw new Error("Для массового назначения укажите от 1 до 18 обычных QD.");
  const proposed = clone(draft), changes = [], skipped = [];
  const modelOptions = { isGM, presenceHolding, publicCraftMoralePercent };
  let model = buildWorkforceModel(holding, proposed, service, modelOptions);
  const unavailableSummary = (task) => {
    const reasons = new Map();
    for (const person of model.people.filter((row) => !personIds || personIds.includes(row.id))) {
      const candidate = workforceCandidate(model, person, task, service);
      const reason = candidate.reason || (!candidate.free ? "все обычные QD заняты" : "");
      if (reason) reasons.set(reason, (reasons.get(reason) || 0) + 1);
    }
    return [...reasons].map(([reason, count]) => `${reason}: ${count}`).join("; ");
  };
  const chosen = model.tasks.filter((task) => taskKeys ? taskKeys.includes(task.key) : task.category !== "optional")
    .sort((a, b) => (a.category === "required" ? 0 : 1) - (b.category === "required" ? 0 : 1));
  if (!chosen.length) skipped.push("Нет обязательного ухода или задач подготовки. Выберите работу и задайте её объём.");
  for (const initial of chosen) {
    let task = model.taskMap.get(initial.key);
    const readMinimum = () => workforceOperationalMinimum(task.building,
      model.tasks.filter((row) => row.buildingId === task.buildingId), task.functionId);
    const minimum = useBuildingMinimum && taskKeys ? readMinimum() : null;
    const effectMinimum = minimum?.minQd > 0 && minimum.relevant.some((row) => row.key === task.key) ? minimum : null;
    const effectGap = () => effectMinimum ? readMinimum().gap : 0;
    if (!task?.assignable || task.idle || task.inputBlocked) { skipped.push(`${initial.name}: ${initial.blocked || (task.inputBlocked ? "нет сырья по текущим запасам" : "сейчас нет доступного труда")}`); continue; }
    if (qd === null && !task.need && !task.effectiveNeed && !effectMinimum) {
      skipped.push(`${task.name}: укажите количество QD или цель подготовки`); continue;
    }
    const candidates = model.people.filter((person) => !personIds || personIds.includes(person.id))
      .map((person) => workforceCandidate(model, person, task, service))
      .sort((a, b) => b.efficiency - a.efficiency || a.dailyRate - b.dailyRate || a.id.localeCompare(b.id));
    const isCraftTask = findV74Operation(task.building, task.functionId)?.kind === "craft";
    const eligibleFree = candidates.filter((c) => !c.reason && c.free > 0);
    if (qd === null && !task.need && (!effectMinimum || isCraftTask) && (task.effectiveNeed > 0 || (isCraftTask && effectMinimum))
      && eligibleFree.length > 0 && eligibleFree.every((c) => Math.round(c.effectiveLabor * WORK_UNITS_PER_QD) <= 0)) {
      skipped.push(`${task.name}: текущая эффективность труда 0% — назначение не продвинет задачу`);
      continue;
    }
    let coreIds = new Set();
    if (qd === null && task.building) {
      const existingTeam = task.building?.activation?.anyWorkingFunction === true
        ? model.people.filter((person) => model.staffByBuilding.get(task.buildingId)?.has(person.id)).map((row) => row.person)
        : task.assignments.map((row) => model.people.find((person) => person.id === row.personId)?.person).filter(Boolean);
      const composition = (team) => buildingCompositionStatus(task.building, team, { excludeGroups: ["ЧУДОТВОРЕЦ"] });
      let core = candidates.filter((person) => !person.reason && person.free > 0 && !existingTeam.some((row) => row.id === person.id));
      if (!composition([...existingTeam, ...core.map((row) => row.person)]).met) {
        skipped.push(`${task.name}: не хватает специалистов обязательного состава (${composition([]).text})`); continue;
      }
      for (const candidate of [...core].reverse()) {
        const without = core.filter((row) => row.id !== candidate.id);
        if (composition([...existingTeam, ...without.map((row) => row.person)]).met) core = without;
      }
      coreIds = new Set(core.map((row) => row.id));
      candidates.sort((a, b) => Number(coreIds.has(b.id)) - Number(coreIds.has(a.id)));
    }
    for (const person of candidates) {
      const livePerson = model.people.find((row) => row.id === person.id);
      const candidate = workforceCandidate(model, livePerson, task, service);
      if (candidate.reason || !candidate.free) { if (personIds) skipped.push(`${candidate.name}: ${candidate.reason || "нет свободных QD"}`); continue; }
      const hiddenOrLocked = (proposed.plan?.locks ?? []).find((row) => String(row.personId) === String(candidate.id) && workforceKey(row) === task.key);
      if (hiddenOrLocked) {
        if (personIds) skipped.push(`${candidate.name}: ${isGM || hiddenOrLocked.visibility !== "gm" ? "назначение закреплено" : "назначение недоступно"}`);
        continue;
      }
      const effectiveUnitsPerQd = Math.round(candidate.effectiveLabor * WORK_UNITS_PER_QD);
      const effectiveNeedQd = effectiveUnitsPerQd > 0
        ? Math.ceil(Math.round(task.effectiveRemaining * WORK_UNITS_PER_QD) / effectiveUnitsPerQd)
        : 0;
      const needed = qd === "all" ? candidate.free : qd !== null ? Number(qd)
        : Math.max(task.remaining, effectGap(), task.missedDays * task.dailyNeed, effectiveNeedQd, coreIds.size);
      if (!needed) continue;
      let add = Math.min(candidate.free, needed);
      if (task.capacityQd !== null) {
        const allocated = model.reservedQdByBuilding?.get(task.buildingId) ?? 0;
        add = Math.min(add, Math.max(0, task.capacityQd - allocated));
      }
      if (qd === null && !task.dailyNeed && coreIds.size > 0) add = Math.min(add, Math.max(1, Math.ceil(needed / coreIds.size)));
      if (qd === null && ((task.dailyNeed && task.careGap) || (task.effectiveStartStep > 0 && task.effectiveRemaining > 0))) {
        const metric = task.dailyNeed ? "careGap" : "effectiveRemaining";
        let bestGap = task[metric], bestAdd = 0;
        for (let amount = 1; amount <= candidate.free; amount += 1) {
          const trial = clone(proposed);
          setWorkforceAllocation(trial, candidate.id, task, candidate.existingNormal + amount, candidate.existingOvertime, { isGM });
          const gap = buildWorkforceModel(holding, trial, service, modelOptions).taskMap.get(task.key)[metric];
          if (gap < bestGap) { bestGap = gap; bestAdd = amount; }
          if (!gap) break;
        }
        const nonMetricNeed = Math.min(candidate.free, Math.max(task.remaining, effectGap(), coreIds.has(candidate.id) ? 1 : 0));
        if (!bestAdd && !nonMetricNeed) continue;
        add = Math.max(bestAdd, nonMetricNeed);
      }
      if (task.capacityQd !== null) {
        const allocated = model.reservedQdByBuilding?.get(task.buildingId) ?? 0;
        add = Math.min(add, Math.max(0, task.capacityQd - allocated));
      }
      if (!add) continue;
      const attempt = clone(proposed);
      setWorkforceAllocation(attempt, candidate.id, task, candidate.existingNormal + add, candidate.existingOvertime, { isGM });
      const error = workforceDraftError(holding, attempt, { isGM });
      if (error) { skipped.push(`${candidate.name}: ${error}`); continue; }
      Object.assign(proposed, attempt);
      coreIds.delete(candidate.id);
      changes.push({ personId: candidate.id, name: candidate.name, task: `${task.name} · ${task.functionName}`,
        reason: qd !== null ? "Ручное распределение" : task.careGap > 0 ? (task.dailyNeed ? "Не хватает ежедневного ухода" : "Не хватает периодического ухода")
          : effectGap() > 0 ? "Не достигнут порог службы"
          : task.preparedUnits > 0 ? "Подготовка к выпуску"
          : task.effectiveRemaining > 0 ? "Незавершённая работа" : "Не хватает рабочих QD",
        before: candidate.existingNormal, after: candidate.existingNormal + add, free: candidate.free - add });
      model = buildWorkforceModel(holding, proposed, service, modelOptions);
      task = model.taskMap.get(initial.key);
    }
    const left = Math.max(task.remaining, effectGap(), task.effectiveRemaining, task.careGap);
    if (qd === null && left > 0) {
      skipped.push(`${task.name} · ${task.functionName}: план не закрыт, остаток ${Number(left.toFixed(2))} QD. ${unavailableSummary(task) || "Оставшегося труда не хватает для этой задачи"}. Для переноса занятого времени откройте вкладку «Жители».`);
    }
  }
  if (!changes.length && !skipped.length) skipped.push("Выбранные задачи уже обеспечены трудом. Дополнительных назначений не требуется.");
  return { draft: proposed, changes, skipped, model };
}

export function proposeWorkforceIdleReview(holding, draft, service, { isGM = false, presenceHolding = holding, publicCraftMoralePercent = null } = {}) {
  const modelOptions = { isGM, presenceHolding, publicCraftMoralePercent };
  const proposed = clone(draft), model = buildWorkforceModel(holding, draft, service, modelOptions), changes = [], skipped = [];
  for (const task of model.tasks.filter((row) => row.certainIdle)) {
    for (const assignment of task.assignments) {
      const lockRow = (proposed.plan?.locks ?? []).find((row) => String(row.personId) === String(assignment.personId) && workforceKey(row) === task.key);
      if (assignment.locked || lockRow) {
        skipped.push(`${assignment.name}: ${assignment.locked ? "назначение закреплено" : "назначение недоступно"}`);
        continue;
      }
      const attempt = clone(proposed);
      setWorkforceAllocation(attempt, assignment.personId, task, 0, 0, { isGM });
      const error = workforceDraftError(holding, attempt, { isGM });
      if (error) { skipped.push(`${assignment.name}: ${error}`); continue; }
      Object.assign(proposed, attempt);
      changes.push({ name: assignment.name, task: `${task.name} · ${task.functionName}`, before: `${assignment.normalQd} + ${assignment.overtimeQd}`, after: "0 + 0 QD" });
    }
  }
  skipped.push("Сняты только назначения при ожидании дольше всего десятника. Конечные этапы, поставки и возможные поломки требуют проверки в расчёте; их QD автоматически не снимаются.");
  return { draft: proposed, changes, skipped, model: buildWorkforceModel(holding, proposed, service, modelOptions) };
}
