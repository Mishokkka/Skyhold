import { constructionDependenciesV74 } from "../../../engines/production/construction.js";
import { WORK_UNITS_PER_QD } from "../../../engines/production/effective-work.js";
import { planProductionLabor } from "../../../engines/production/labor.js";
import { buildingProductionOperations, canReadResident, canReadWorkTarget, productionOperationFunctionId } from "../../../data/access-guard.js";
import { holdingNormalLaborQd } from "../../../data/labor-budget.js";
import { productionPreparationGoal } from "../../../data/labor-model.js";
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
  plannedUnits: "Запланировано", allocatedQd: "Выделено QD", worked: "Сработало", missingQd: "Не хватает"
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

function idleReason(target, operation, last, missingQd, allocatedQd) {
  if (Object.hasOwn(reasons, target.blockedReason)) return reasons[target.blockedReason];
  if (operation?.kind === "craft" && !activeWork(operation)) {
    if (operation.drainOnly) return "Все начатые партии завершены";
    if (operation.runLimit === 0) return "Запланированное число партий выполнено";
  }
  if (operation?.kind === "agriculture" && operation.phase === "empty" && !operation.autoSow) return reasons.noSowingPlan;
  if (operation?.kind === "livestock" && !operation.herd.adults && !operation.herd.young.length) return "В загоне нет животных";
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
    return action === "roll" && Boolean(building.constructionCrewId)
      && (state.repairActive || ["planned", "building"].includes(state.lifecycle));
  }).map((action) => {
    const entry = { type, action };
    if (action !== "roll") return entry;
    const crewId = building.constructionCrewId;
    const deps = constructionDependenciesV74(holding);
    const crew = deps.constructionCrew(holding, crewId);
    if (!crew || [...crew.members, crew.leader].some((person) => person && !canReadResident(person, user))) return entry;
    const gate = deps.constructionAttemptGate({ holding, crewId, crew });
    return gate.replay ? { ...entry, disabledReason: gate.message } : entry;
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
  const allocated = new Map(), effective = new Map();
  for (const worker of (labor ?? buildingCardLabor(holding)).workers) {
    const person = personById.get(String(worker.id ?? ""));
    if (!person || !canReadResident(person, user ?? {})) continue;
    for (const row of worker.assignments) {
      if (!visible(row)) continue;
      const id = row.functionId;
      const qd = row.normalQd + row.overtimeQd;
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
      const missingWork = workNeededQd - (effective.get(functionId) ?? 0) / WORK_UNITS_PER_QD;
      const missingQd = passiveStage ? 0 : Math.max(0, target.minQd - allocatedQd, Number(missingWork.toFixed(2)));
      const running = activeWork(operation);
      const scheduled = !running && target.available && (plannedUnits > 0 || allocatedQd > 0);
      return [{
        functionId, label: target.label === functionId ? labels[target.kind] ?? "Работа" : target.label || labels[target.kind],
        minQd: target.minQd, plannedUnits, allocatedQd, worked: last ? Boolean(last.workQd || last.completed?.length
          || last.completedCount || last.harvestedQty || last.caredDays || last.ready && operation?.revenueMode !== "internal-demand") : null,
        workedQd: last?.workQd ?? null, hasLastResult: Boolean(last), missingQd,
        activity: activityLabel(operation, target, scheduled),
        nextDeadline: nextDeadline(operation, currentQd, target.available && (running || scheduled)),
        idleReason: idleReason(target, operation, last, missingQd, allocatedQd), actions: targetActions(policy, operation, target)
      }];
    });
  return { buildingId, name: building.name, status, badges, metricLabels, targets,
    idleReason: reasons[state.blockedReason] ?? "", actions: cardActions(policy, state, building, holding, user) };
}
