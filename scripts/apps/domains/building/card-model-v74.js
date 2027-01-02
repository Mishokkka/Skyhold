import { buildPlannedWorkSlots } from "../../../data/work-allocations.js";
import { constructionDependenciesV74 } from "../../../engines/production/construction.js";
import { WORK_UNITS_PER_QD } from "../../../engines/production/effective-work.js";
import { planProductionLabor } from "../../../engines/production/labor.js";
import { canReadStorageRow, buildingProductionOperations, canReadResident, canReadWorkTarget, productionOperationFunctionId } from "../../../data/access-guard.js";
import { holdingNormalLaborQd } from "../../../data/labor-budget.js";
import { buildingLaborCapacityQd, productionPreparationGoal } from "../../../data/labor-model.js";
import { canReadConstructionCrew } from "../../../data/access-guard.js";
import { buildingCompositionStatus } from "../../../engines/workers/building-qualification.js";
import { developmentLabels, upkeep } from "./readiness-v74.js";
import { financeObligationBlockers } from "../../../engines/economy/finance-obligations.js";
import { buildingBaseUpkeepMonthlyCopper } from "../../../engines/production/finance.js";
import { buildingProductionStatus, canonicalFunctionProviders, describeBuildingWorkTargets } from "../../../engines/production/work-targets.js";
import { buildingFieldPolicy } from "../building-commands/field-policy.js";

const labels = Object.freeze({
  craft: "Рецепты и партии", agriculture: "Поле и урожай", livestock: "Стадо и уход", service: "Услуги и доход",
  production: "Производство", income: "Доход", defense: "Оборона", storage: "Склад", housing: "Жильё",
  medical: "Лечение", culture: "Культура"
});
const reasons = Object.freeze({
  planned: "Строительство ещё не началось", building: "Здание ещё строится", paused: "Здание отключено",
  abandoned: "Здание заброшено", damaged: "Здание повреждено", heavilyDamaged: "Здание сильно повреждено",
  destroyed: "Здание разрушено", repairActive: "Идёт ремонт", mothballed: "Здание на консервации",
  disabled: "Работа приостановлена", noCapacity: "Труд в здании не выделен",
  insufficientCapacity: "В здании не хватает места для работы", unfunded: "Не оплачено содержание",
  inputs: "Не хватает сырья или топлива", seeds: "На складе не хватает семян",
  season: "Сейчас неподходящий сезон для посева", harvestLimit: "Годовой сбор уже завершён",
  noSowingPlan: "Посев не запланирован", prerequisites: "Условия для работы не выполнены",
  "composition-missing": "Не выполнен обязательный состав специалистов",
  consumables: "Не хватает расходных материалов", insufficientWork: "Не хватило выделенного труда"
});
const metricLabels = Object.freeze({
  plannedUnits: "Запланировано", allocatedQd: "Выделено QD", worked: "Работа в прошлом десятнике", missingQd: "Не хватает"
});

function activeWork(operation) {
  if (operation?.kind === "craft") return operation.activeBatches.length > 0;
  return operation?.kind === "agriculture" && operation.phase !== "empty";
}

function requiredWorkQd(operation, plannedUnits) {
  if (operation?.kind === "craft") {
    let remainingQd = 0, pendingUnits = 0;
    for (const batch of operation.activeBatches) {
      remainingQd += batch.recipeSnapshot.workQdTotal - batch.workQdDone;
      pendingUnits += batch.recipeSnapshot.outputs[0]?.qty ?? 0;
    }
    const unitsPerBatch = operation.recipe.outputs[0].qty;
    return remainingQd + Math.ceil(Math.max(0, plannedUnits - pendingUnits) / unitsPerBatch) * operation.recipe.workQdTotal;
  }
  if (operation?.kind !== "agriculture") return 0;
  const crop = operation.crops.find((row) => row.id === operation.cropId);
  if (operation.phase === "sowing" || (operation.phase === "empty" && operation.autoSow)) {
    return crop.sowingWorkQd - operation.phaseProgressQd;
  }
  if (operation.phase === "growing" && crop.growingQd - operation.phaseProgressQd < 40) return crop.harvestWorkQd;
  return ["ready", "harvesting"].includes(operation.phase) ? crop.harvestWorkQd - operation.phaseProgressQd : 0;
}

function activityLabel(operation, target, scheduled) {
  if (operation?.kind === "agriculture" && operation.phase === "ready") return "Ожидает уборки";
  if (activeWork(operation)) {
    const awaitingTime = operation.kind === "agriculture" ? operation.phase === "growing"
      : operation.activeBatches.some((batch) => batch.finishedAtQd != null);
    return awaitingTime || target.available ? "Выполняется сейчас" : "Начатая работа приостановлена";
  }
  return scheduled ? "В плане на десятник" : "";
}

function nextDeadline(operation, currentQd, available) {
  if (operation?.kind === "craft") {
    const finishes = operation.activeBatches.filter((batch) => batch.finishedAtQd != null)
      .map((batch) => batch.finishedAtQd + batch.recipeSnapshot.agingQd);
    if (finishes.length) return { qd: Math.min(...finishes), label: "Партия созреет" };
  } else if (operation?.kind === "agriculture") {
    const crop = operation.crops.find((row) => row.id === operation.cropId);
    if (operation.phase === "growing") return { qd: currentQd + crop.growingQd - operation.phaseProgressQd, label: "Урожай созреет" };
    if (["ready", "harvesting"].includes(operation.phase)) {
      if (crop.expiryRule === "qd") return { kind: "harvest", qd: currentQd + crop.readyExpiryQd - operation.readyAgeQd, label: "Срок уборки" };
      if (crop.expiryRule === "season-end" && /^\d+$/.test(operation.readySeasonKey ?? "")) {
        return { kind: "harvest", qd: (Number(operation.readySeasonKey) + 1) * 240, label: "Срок уборки" };
      }
    }
  }
  if (!available) return null;
  return operation?.kind === "livestock"
    ? { qd: currentQd + 4, label: "Следующий уход" }
    : { qd: currentQd + 40, label: "Итоги следующего десятника" };
}

function hasLiveHerd(operation) {
  return Number(operation.herd?.adults) > 0 || (operation.herd?.young ?? []).some((row) => Number(row?.qty) > 0);
}

function livestockGap(operation, daily, effectiveQd) {
  const perDay = Math.max(1, Number(operation.profile?.careWorkQdPerDay) || 1);
  const perTenday = Math.max(1, Number(operation.profile?.careWorkQdPerTenday) || perDay * 10);
  if (perTenday < 10) return Math.max(0, Math.ceil(perTenday - effectiveQd - 0.00001));
  return (daily ?? Array(10).fill(0)).reduce((gap, qd) => gap + Math.max(0, perDay - Math.floor(qd + 0.00001)), 0);
}

function idleReason(target, operation, last, missingQd, allocatedQd, compositionMet) {
  if (Object.hasOwn(reasons, target.blockedReason)) return reasons[target.blockedReason];
  if (operation?.kind === "craft" && !activeWork(operation)) {
    if (operation.drainOnly) return "Все начатые партии завершены";
    if (operation.runLimit === 0) return "Запланированное число партий выполнено";
  }
  if (operation?.kind === "agriculture" && operation.phase === "empty" && !operation.autoSow) return reasons.noSowingPlan;
  if (operation?.kind === "livestock" && !hasLiveHerd(operation)) return "В загоне нет животных";
  if (operation?.kind === "service" && allocatedQd > 0 && !compositionMet) return reasons["composition-missing"];
  if (missingQd > 0) return `Не хватает ${missingQd} QD`;
  if (last && last.workQd === 0) {
    const warning = last.warnings?.find((key) => Object.hasOwn(reasons, key));
    if (warning) return reasons[warning];
    if (last.ready?.revenueMode === "internal-demand") return "В прошлом десятнике не было продаж";
  }
  if (!allocatedQd && !activeWork(operation) && ["craft", "livestock"].includes(operation?.kind)) return "Работники не назначены";
  return "";
}

function cardActions(policy, state, building, holding, user) {
  return (policy?.actions ?? []).flatMap(({ type, actions }) => actions.filter((action) => {
    if (type !== "construction") return true;
    if (action === "startRepair") return state.lifecycle === "active" && !state.repairActive && state.condition !== "intact";
    if (action === "cancel") return !state.repairActive && ["planned", "building"].includes(state.lifecycle);
    return action === "roll" && Boolean(building.constructionCrewId) && (user.isGM || holding.constructionCrews?.some((crew) =>
      crew.id === building.constructionCrewId && canReadConstructionCrew(holding, crew, user)))
      && (state.repairActive || ["planned", "building"].includes(state.lifecycle));
  }).map((action) => {
    const entry = { type, action };
    if (action !== "roll") return entry;
    const crewId = building.constructionCrewId;
    const deps = constructionDependenciesV74(holding);
    const crew = deps.constructionCrew(holding, crewId);
    if (!crew || [...crew.members, crew.leader].some((person) => person && !canReadResident(person, user))) {
      return { ...entry, disabledReason: "Выберите доступную бригаду" };
    }
    const gate = deps.constructionAttemptGate({ holding, crewId, crew });
    return !gate.ok || !crew.dice ? { ...entry, disabledReason: gate.message || "Бригада не допущена" } : entry;
  }));
}

function targetActions(policy, operation, target) {
  return (policy?.productionActions[operation?.kind] ?? []).filter((action) => {
    if (action === "settleLivestock" || action === "transferLivestock") return target.available;
    if (action === "startSowing") return target.available && operation.phase === "empty";
    if (action === "cancelCraftBatch" || action === "cancelAllCraftBatches") return operation.activeBatches.length > 0;
    return true;
  }).map((action) => ({ type: "production", action, operationId: operation.id }));
}

export function buildingCardLabor(holding) {
  if (!holding) return { workers: [] };
  const periodIndex = Math.floor((holding.gm?.calendaria?.lastQd ?? 0) / 40) + 1;
  return planProductionLabor(holding, { periodIndex, periodKey: `tenday:${periodIndex}` });
}

export function describeBuildingCardV74(holding, building, user, { workTargets, lastReport, labor } = {}) {
  const buildingId = building?.id;
  if (!buildingId || !canReadWorkTarget(holding, { sourceId: buildingId, visibility: building.visibility }, user)) return null;
  const state = buildingProductionStatus(holding, building);
  const status = { value: state.mothballed ? "mothballed" : state.value,
    label: state.mothballed ? "На консервации" : state.label, operational: state.operational };
  const policy = buildingFieldPolicy(holding, user);
  const visible = (row) => row.sourceId === buildingId && canReadWorkTarget(holding, row, user);
  const operations = new Map(buildingProductionOperations(building).flatMap((op) =>
    visible({ sourceId: buildingId, functionId: productionOperationFunctionId(op), visibility: op.visibility })
      ? [[productionOperationFunctionId(op), op]] : []));
  const providers = canonicalFunctionProviders(building);
  const badges = [status.label];
  for (const [kind, on] of Object.entries(building.functions ?? {})) {
    if (on !== true || !Object.hasOwn(labels, kind)) continue;
    const provider = providers.get(kind);
    if (provider && !operations.has(productionOperationFunctionId(provider))) continue;
    if (kind === "production" && ![...operations.values()].some((op) => op.kind !== "service")) continue;
    badges.push(labels[kind]);
  }

  const rawTargets = (workTargets ?? describeBuildingWorkTargets(holding, building, { baseNormalQd: holdingNormalLaborQd(holding) }))
    .filter(visible);
  const personById = new Map((holding.people?.list ?? []).map((person) => [String(person?.id ?? ""), person]));
  const hasLivestock = [...operations.values()].some((operation) => operation.kind === "livestock");
  const coverage = new Map(), care = new Map();
  const allocated = new Map(), effective = new Map(), assignedPeople = new Map();
  for (const worker of (labor ?? buildingCardLabor(holding)).workers) {
    const person = personById.get(String(worker.id ?? ""));
    if (!person || !canReadResident(person, user ?? {})) continue;
    if (hasLivestock) {
      // Earlier workers in other pens influence which days a shared worker can cover here.
      const slots = buildPlannedWorkSlots(worker.assignments.filter((entry) => canReadWorkTarget(holding, entry, user)),
        40, { coverage, normalQdPerDay: worker.normalQdPerDay, workingDays: holdingNormalLaborQd(holding) / 2 });
      for (const [step, slot] of slots) {
        if (slot.sourceId !== buildingId || operations.get(slot.functionId)?.kind !== "livestock") continue;
        if (!care.has(slot.functionId)) care.set(slot.functionId, Array(10).fill(0));
        care.get(slot.functionId)[Math.floor(step / 4)] += 1;
      }
    }
    for (const row of worker.assignments) {
      if (!visible(row)) continue;
      const id = row.functionId;
      const qd = row.normalQd + row.overtimeQd;
      if (qd > 0) {
        if (!assignedPeople.has(id)) assignedPeople.set(id, new Set());
        assignedPeople.get(id).add(person);
      }
      allocated.set(id, (allocated.get(id) ?? 0) + qd);
      effective.set(id, (effective.get(id) ?? 0) + qd * row.workUnitsPerQd);
    }
  }
  const goals = holding.workforcePlan?.productionGoals;
  const visibleGoals = Array.isArray(goals) ? goals.filter(visible) : Object.fromEntries(
    Object.entries(goals ?? {}).filter(([key, row]) => {
      const [sourceId, functionId] = key.split("::");
      return visible({ sourceId, functionId, visibility: row?.visibility });
    })
  );
  const planned = { workforcePlan: { productionGoals: visibleGoals } };
  const lastPeriod = lastReport?.production?.periods?.at(-1) ?? lastReport?.production;
  const lastByTarget = new Map((lastPeriod?.operations ?? []).filter(visible).map((row) => [row.functionId, row]));
  const currentQd = holding.gm?.calendaria?.lastQd ?? 0;
  const targets = rawTargets.flatMap((target) => {
      const { functionId } = target;
      const operation = operations.get(functionId);
      if (target.operationId && !operation) return [];
      const last = lastByTarget.get(functionId);
      const plannedUnits = productionPreparationGoal(planned, buildingId, functionId);
      const allocatedQd = allocated.get(functionId) ?? 0;
      const workNeededQd = requiredWorkQd(operation, plannedUnits);
      const passiveStage = (operation?.kind === "agriculture" && operation.phase === "growing" && !workNeededQd)
        || (operation?.kind === "craft" && operation.activeBatches.length > 0 && workNeededQd === 0);
      const effectiveQd = (effective.get(functionId) ?? 0) / WORK_UNITS_PER_QD;
      const missingWork = workNeededQd - effectiveQd;
      const needsCare = operation?.kind === "livestock" && operation.enabled !== false && target.available && hasLiveHerd(operation);
      const missingQd = operation?.kind === "livestock"
        ? (needsCare ? livestockGap(operation, care.get(functionId), effectiveQd) : 0)
        : passiveStage ? 0 : Math.max(0, target.minQd - allocatedQd, Number(missingWork.toFixed(2)));
      const running = activeWork(operation);
      const scheduled = !running && target.available && (plannedUnits > 0 || allocatedQd > 0);
      const deadline = nextDeadline(operation, currentQd, target.available && (running || scheduled));
      const staff = building.activation?.anyWorkingFunction ? new Set([...assignedPeople.values()].flatMap((people) => [...people])) : assignedPeople.get(functionId);
      const compositionMet = operation?.kind !== "service" || buildingCompositionStatus(building, [...(staff ?? [])], { excludeGroups: ["ЧУДОТВОРЕЦ"] }).met;
      return [{
        functionId, label: target.label === functionId ? labels[target.kind] ?? "Работа" : target.label || labels[target.kind],
        enabled: target.enabled, thresholdMode: target.thresholdMode, available: target.available, compositionMet,
        minQd: target.minQd, plannedUnits, allocatedQd, worked: last ? Boolean(last.workQd || last.completed?.length
          || last.completedCount || last.harvestedQty || last.caredDays || last.ready && operation?.revenueMode !== "internal-demand") : null,
        workedQd: last?.workQd ?? null, hasLastResult: Boolean(last), missingQd,
        activity: activityLabel(operation, target, scheduled),
        nextDeadline: deadline,
        deadlineText: deadline && operation?.kind !== "craft" && operation?.phase !== "growing"
          ? deadline.label + " · через " + Math.ceil(Math.max(0, deadline.qd - currentQd) / 4) + " дн." : "",
        idleReason: idleReason(target, operation, last, missingQd, allocatedQd, compositionMet), actions: targetActions(policy, operation, target)
      }];
    });
  const project = state.repairActive || ["planned", "building"].includes(state.lifecycle);
  const progress = (state.repairActive ? building.repair?.progress : building.buildProgress) ?? 0;
  const total = (state.repairActive ? building.repair?.target : building.buildTarget) || 1;
  const crew = project && holding.constructionCrews?.find((row) => row.id === building.constructionCrewId && canReadConstructionCrew(holding, row, user));
  const statusLine = project ? [status.label, progress + "/" + total, crew?.name || "Без бригады"].join(" · ") : status.label;
  const conditionLabel = { intact: "Целое", damaged: "Повреждено", heavilyDamaged: "Сильно повреждено", destroyed: "Разрушено" }[state.condition];
  const lifecycleLabel = { active: "Построено", planned: "Проект", building: "Строится", disabled: "Остановлено", abandoned: "Заброшено" }[state.lifecycle];
  const heroStatus = [...new Set([lifecycleLabel, conditionLabel, state.mothballed && "На консервации", project && statusLine].filter(Boolean))].join(" · ");
  const roles = ["Производство", "Доход", "Оборона", "Жильё", "Склад", "Культура"].filter((label) => badges.includes(label))
    .map((label) => label === "Культура" ? "Культура / Досуг" : label);
  const signed = (label, value) => value ? [label + (value > 0 ? " +" : " ") + value] : [];
  const effects = Object.entries(developmentLabels).flatMap(([key, label]) => signed(label, building.bonuses?.[key]));
  effects.push(...signed("Довольство", building.moraleDelta ?? building.bonuses?.morale), ...signed("Репутация", building.reputation ?? building.bonuses?.reputation));
  const limit = buildingLaborCapacityQd(building, { baseNormalQd: holdingNormalLaborQd(holding) });
  const minimum = targets.reduce((sum, row) => sum + (row.minQd || 0), 0);
  const assigned = targets.reduce((sum, row) => sum + row.allocatedQd, 0);
  const laborText = limit === 0 ? "Без работников" : assigned + " / " + (limit ?? (minimum ? "мин. " + minimum : "∞")) + " QD";
  const storageView = user?.isGM ? holding : {
    ...holding,
    storage: {
      ...holding.storage,
      resources: (holding.storage?.resources ?? []).filter((row) => canReadStorageRow(holding, row, user)),
      items: (holding.storage?.items ?? []).filter((row) => canReadStorageRow(holding, row, user))
    }
  };
  const operationUpkeepMonthly = rawTargets.reduce((sum, target) => {
    if (!target.available || target.finance?.upkeepScope !== "operation") return sum;
    if ((allocated.get(target.functionId) ?? 0) <= 0) return sum;
    if (target.operationId && !operations.has(target.functionId)) return sum;
    return sum + Math.max(0, Number(target.finance.operatingUpkeepCopper) || 0) * 3;
  }, 0);
  const cost = upkeep(buildingBaseUpkeepMonthlyCopper(storageView, building)
    + Number(building.operatingUpkeepMonthlyCopper || 0) + operationUpkeepMonthly);
  const block = financeObligationBlockers({ finance: holding.finance }).buildings[buildingId];
  const debt = Object.entries(block?.operatingByFunction ?? {}).reduce((sum, [id, row]) =>
    sum + (id === "operation" || targets.some((target) => target.functionId === id) ? row.debtCopper : 0), block?.baseDebtCopper ?? 0);
  const enabledTargets = limit === 0 ? [] : targets.filter((row) => row.enabled !== false);
  const idleTarget = enabledTargets.find((row) => row.available && row.idleReason) ?? enabledTargets.find((row) => row.idleReason);
  const idleProblem = idleTarget ? (targets.length > 1 && idleTarget.label ? `${idleTarget.label}: ${idleTarget.idleReason}` : idleTarget.idleReason) : "";
  const buildingProblem = reasons[state.blockedReason] || (debt ? "Долг: " + debt + " ММ" : "");
  const problem = buildingProblem || idleProblem;
  const planTarget = (!buildingProblem && idleTarget) || enabledTargets[0]
    || (limit !== 0 ? targets.find((row) => row.allocatedQd > 0) ?? targets[0] : undefined);
  const states = { projects: project, active: state.operational, stopped: !state.operational && !project,
    attention: Boolean(debt || (project ? !crew : problem)), hidden: building.visibility === "gm" };
  return { buildingId, name: building.name, status, badges, metricLabels, targets, roles, effects, laborText, cost, debt,
    project, progress, total, statusLine, heroStatus, problem, acceptsWorkers: limit !== 0, planTarget, states, repair: state.repairActive, lifecycle: state.lifecycle, condition: state.condition,
    idleReason: reasons[state.blockedReason] ?? "", actions: cardActions(policy, state, building, holding, user) };
}
