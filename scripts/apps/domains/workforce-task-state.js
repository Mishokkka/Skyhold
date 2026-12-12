import { remainingCollectionQd, workFunctionMatches, workFunctionScope } from "../../data/work-allocations.js";
import { buildingProductionOperations, productionOperationFunctionId } from "../../data/access-guard.js";
import { normalizeAgricultureBuilding } from "../../data/agriculture.js";
import { normalizeLivestockBuilding } from "../../data/livestock.js";
import { livestockHeadcount } from "../../engines/economy/livestock.js";
import { productionTiming, productionTimingText, PRODUCTION_WORK_UNITS } from "../../engines/economy/production-timing.js";
import { productionCapacity, productionOccupiedQty, waitingProductionBatches, productionBatchCosts, affordableProductionBatch } from "../../engines/economy/production-capacity.js";
import { buildingServiceFunctionId } from "../../engines/economy/building-service.js";
import { buildingAcceptsWorkers, buildingMinOperationalQd } from "../../data/labor-model.js";
import { reserveProductionInputs } from "../../engines/production/craft.js";

function findV74Operation(building, functionId) {
  if (building?.production?.version !== 2) return null;
  return buildingProductionOperations(building).find((op) => productionOperationFunctionId(op) === functionId) ?? null;
}

/** Deterministic estimate for worker selection; execution owns actual starts and results. */
export function workforceProductionGoalState(building, functionId, preparedUnits = 0) {
  const op = findV74Operation(building, functionId);
  if (op) {
    const outQty = Number(op.recipe?.outputs?.[0]?.qty) || 0;
    const workPerBatch = Number(op.recipe?.workQdTotal) || 0;
    const allowed = buildingAcceptsWorkers(building) && op.kind === "craft" && op.enabled !== false && !op.drainOnly
      && Number.isSafeInteger(outQty) && outQty > 0 && Number.isSafeInteger(workPerBatch) && workPerBatch > 0;
    if (!allowed || !preparedUnits) return { allowed, effectiveNeed: 0, warning: "" };
    const open = (op.activeBatches ?? []).find((batch) => batch.finishedAtQd === null);
    const ongoingOut = open ? (Number(open.recipeSnapshot?.outputs?.[0]?.qty) || outQty) : 0;
    const ongoingWork = open ? Math.max(0, (Number(open.recipeSnapshot?.workQdTotal) || workPerBatch) - (Number(open.workQdDone) || 0)) : 0;
    const remainingUnits = Math.max(0, preparedUnits - ongoingOut);
    const newBatches = remainingUnits > 0 ? Math.ceil(remainingUnits / outQty) : 0;
    const limited = op.runLimit !== null && op.runLimit !== undefined && newBatches > op.runLimit;
    const allowedBatches = limited ? Math.max(0, op.runLimit) : newBatches;
    return {
      allowed,
      effectiveNeed: ongoingWork + allowedBatches * workPerBatch,
      warning: limited ? `Лимит запусков (${op.runLimit}) меньше требуемых ${newBatches} партий.`
        : ongoingOut > preparedUnits ? `Начатая партия на ${ongoingOut} ЕД. превышает цель; она будет завершена целиком.` : ""
    };
  }
  const line = (building?.productionLines ?? []).find((row) => `production:${row.id}` === functionId);
  const formula = String(line?.formula ?? "").trim();
  const fullQty = formula ? /^\d+$/.test(formula) ? Number(formula) : 0 : Number(line?.outputQty ?? line?.output ?? line?.quantity ?? 1);
  const allowed = buildingAcceptsWorkers(building)
    && line?.source === "workers" && Number.isSafeInteger(fullQty) && fullQty > 0;
  if (!allowed || !preparedUnits) return { allowed, effectiveNeed: 0, warning: "" };
  const timing = productionTiming(line);
  const ongoing = line.workInputsReserved && timing?.phase !== "waiting" ? Math.max(0, Number(line.workReservedOutputQty) || 0) : 0;
  const remaining = Math.max(0, preparedUnits - ongoing);
  const currentWork = ongoing ? Math.max(0, (timing?.workTargetUnits ?? Number(line.workQd) * 10000) - Number(line.workProgressUnits || 0)) / 10000 : 0;
  const partial = productionCapacity(line) > 0;
  const minimum = partial ? Math.max(1, Number(line.batchStartQty) || 1) : fullQty;
  const maximum = partial ? Math.min(fullQty, productionCapacity(line)) : fullQty;
  if (remaining && maximum < minimum) return { allowed, effectiveNeed: currentWork,
    warning: `Максимальная загрузка ${maximum} ЕД. меньше порога запуска ${minimum} ЕД.; новая партия не запустится.` };
  const residual = remaining % maximum;
  const unsupportedRemainder = residual > 0 && residual < minimum;
  const targetUnits = Math.max(1, Math.ceil(Number(line.workQd) || 1)) * PRODUCTION_WORK_UNITS;
  const fullBatches = Math.floor(remaining / maximum);
  const workUnits = fullBatches * Math.ceil(targetUnits * maximum / fullQty)
    + (residual && !unsupportedRemainder ? Math.ceil(targetUnits * residual / fullQty) : 0);
  return { allowed, effectiveNeed: currentWork + workUnits / PRODUCTION_WORK_UNITS,
    warning: unsupportedRemainder ? `Остаток цели ${residual} ЕД. меньше допустимой загрузки ${minimum} ЕД.; новая партия для него не запустится.`
      : ongoing > preparedUnits ? `Начатая партия на ${ongoing} ЕД. превышает цель; она будет завершена целиком.` : "" };
}

/** Share the effect's scope between its display and opt-in worker selection. */
export function workforceOperationalMinimum(building, tasks, targetFunctionId = "") {
  if (!building) return null;
  const anyWorking = building?.activation?.anyWorkingFunction === true;
  const requested = String(targetFunctionId ?? "").trim();
  const assignable = tasks.filter((task) => task.assignable);
  const candidate = requested ? findV74Operation(building, requested) : buildingProductionOperations(building).find((op) =>
    op.kind === "service" && op.enabled !== false && op.minQd > 0
    && assignable.some((task) => task.functionId === productionOperationFunctionId(op)));
  const operation = candidate?.minQd > 0 ? candidate : null;
  const functionId = operation ? productionOperationFunctionId(operation)
    : anyWorking ? "" : (requested ? workFunctionScope(requested) : buildingServiceFunctionId(building));
  const relevant = assignable.filter((task) => operation ? task.functionId === functionId : workFunctionMatches(task.functionId, functionId));
  const minQd = operation?.minQd ?? buildingMinOperationalQd(building);
  const qd = relevant.reduce((sum, task) => sum + Number(task.normalQd || 0) + Number(task.overtimeQd || 0), 0);
  return {
    minQd,
    minWorkers: 0,
    functionId,
    relevant,
    qd,
    workers: new Set(relevant.flatMap((task) => task.assignments.map((row) => row.personId))).size,
    gap: Math.max(0, minQd - qd)
  };
}

/** Describe present work, not a promise that all inputs or future daily events will cooperate. */
export function workforceTaskState(holding, target, building, service, availableFunction) {
  const state = {
    category: "optional",
    need: 0,
    effectiveNeed: 0,
    dailyNeed: 0,
    idle: false,
    note: "Работа по желанию. Свободные места не создают потребность в труде.",
    finite: false
  };
  const v74Op = findV74Operation(building, target.functionId);
  if (v74Op) {
    if (v74Op.enabled === false) {
      state.idle = true;
      state.certainIdle = true;
      state.note = "Операция приостановлена. Назначение сохранено; работа возобновится после включения.";
      return state;
    }
    if (v74Op.kind === "agriculture") {
      const crop = (v74Op.crops ?? []).find((row) => row.id === v74Op.cropId) ?? v74Op.crops?.[0];
      const phase = v74Op.phase ?? "empty";
      if (phase === "growing") {
        const remainingGrow = Math.max(0, (Number(crop?.growingQd) || 0) - (Number(v74Op.phaseProgressQd) || 0));
        if (remainingGrow >= 40) {
          state.idle = true;
          state.certainIdle = true;
          state.note = "Растёт; сейчас труд не нужен.";
          return state;
        }
        state.category = "chosen";
        state.finite = true;
        state.effectiveNeed = Math.max(0, Number(crop?.harvestWorkQd) || 0);
        state.note = `Предстоящий сбор: ${state.effectiveNeed} QD. Урожай созреет в течение этого десятника.`;
        return state;
      }
      if (phase === "ready" || phase === "harvesting") {
        state.category = "chosen";
        state.finite = true;
        state.effectiveNeed = Math.max(0, (Number(crop?.harvestWorkQd) || 0) - (Number(v74Op.phaseProgressQd) || 0));
        state.note = `Сбор урожая: осталось ${state.effectiveNeed} QD.`;
        return state;
      }
      if (phase === "sowing" || (phase === "empty" && v74Op.autoSow !== false)) {
        state.category = "chosen";
        state.finite = true;
        state.effectiveNeed = Math.max(0, (Number(crop?.sowingWorkQd) || 0) - (phase === "sowing" ? (Number(v74Op.phaseProgressQd) || 0) : 0));
        state.note = `Посев: осталось ${state.effectiveNeed} QD. Сезонность уточняется при расчёте десятника.`;
        return state;
      }
      state.idle = true;
      state.note = "Поле пусто, автопосев выключен.";
      return state;
    }
    if (v74Op.kind === "livestock") {
      const adults = Math.max(0, Number(v74Op.herd?.adults) || 0);
      const young = (v74Op.herd?.young ?? []).reduce((sum, row) => sum + Math.max(0, Number(row?.qty) || 0), 0);
      const heads = adults + young;
      if (!heads) { state.note = "Стадо пусто: обязательного ухода нет."; return state; }
      state.category = "required";
      state.dailyNeed = Math.max(1, Number(v74Op.profile?.careWorkQdPerDay) || 1);
      state.effectiveNeed = state.dailyNeed * 10;
      state.note = `${heads} животных; уход ежедневно по ${state.dailyNeed} QD (включая день тени). Нужны корм и исправное здание.`;
      return state;
    }
    if (v74Op.kind === "craft") {
      const open = (v74Op.activeBatches ?? []).find((batch) => batch.finishedAtQd === null);
      const aging = (v74Op.activeBatches ?? []).filter((batch) => batch.finishedAtQd !== null);
      if (open) {
        state.category = "chosen";
        state.effectiveNeed = Math.max(0, (Number(open.recipeSnapshot?.workQdTotal) || 1) - (Number(open.workQdDone) || 0));
        state.note = `В работе партия: осталось ${state.effectiveNeed} QD.`;
        return state;
      }
      if (v74Op.drainOnly || v74Op.runLimit === 0) {
        state.idle = true;
        state.certainIdle = true;
        state.note = aging.length ? "Партия на выдержке; новые запуски остановлены." : "Новые запуски остановлены.";
        return state;
      }
      state.note = `Рецепт: ${Number(v74Op.recipe?.workQdTotal) || 1} QD за партию.`;
      if (holding?.storage?.resources && v74Op.recipe && !reserveProductionInputs(holding, {
        inputs: v74Op.recipe.inputs ?? [],
        fuel: v74Op.recipe.fuel ?? []
      })) {
        state.inputBlocked = true;
        state.note += " Сейчас на складе не хватает сырья / топлива для старта.";
      }
      return state;
    }
    const minQd = Math.max(0, Number(v74Op.minQd) || 0);
    state.note = minQd > 0
      ? `Служба по выбору поселения. Активируется на 100% при достижении порога ${minQd} QD.`
      : "Служба по выбору поселения.";
    return state;
  }
  if (target.kind === "agriculture") {
    const agriculture = normalizeAgricultureBuilding(building.agriculture, { building });
    const crop = agriculture.crops.find((row) => row.id === (agriculture.state.cropId || agriculture.activeCropId));
    const phase = agriculture.state.phase;
    if (!availableFunction) {
      state.idle = true;
      state.certainIdle = phase === "growing" && Number(crop?.growingQd) - agriculture.state.growingElapsedQd > 40;
      state.note = phase === "growing" ? "Растёт; сейчас труд не нужен. В течение десятника может созреть."
        : "Нет активного этапа: проверьте культуру, сезон и переключатели посева / сбора.";
      return state;
    }
    state.category = "chosen"; state.finite = true;
    if (phase === "growing") {
      state.effectiveNeed = Math.max(0, Number(crop?.harvestWorkQd) || 0);
      state.note = `Предстоящий сбор: ${state.effectiveNeed} эффективных QD. Урожай созревает в течение десятника; ранние слоты до созревания не выполняют сбор. Подбор оценивает объём труда, точные сроки проверяет расчёт десятника.`;
      return state;
    }
    state.effectiveNeed = ["ready", "harvesting"].includes(phase)
      ? Math.max(0, agriculture.state.harvestWorkQdTotal - agriculture.state.harvestProgressQd)
      : Math.max(0, Number(crop?.sowingWorkQd ?? 0) - agriculture.state.sowingProgressQd);
    state.note = `${["ready", "harvesting"].includes(phase) ? "Сбор" : "Посев"}: осталось ${state.effectiveNeed} эффективных QD. Проверяется текущий этап; смена сезона и созревание уточняются в расчёте десятника.`;
    return state;
  }
  if (target.kind === "livestock") {
    const livestock = normalizeLivestockBuilding(building.livestock, { building });
    const heads = livestockHeadcount(livestock.state);
    if (!heads) { state.note = "Стадо пусто: обязательного ухода нет."; return state; }
    state.category = "required";
    state.dailyNeed = Math.max(1, Number(livestock.profile.careWorkQdPerDay) || 1);
    state.effectiveNeed = state.dailyNeed * 10;
    state.note = `${heads} животных; уход ежедневно по ${state.dailyNeed} эффективных QD. Фактическое время зависит от производительности работников. Доение / яйца следуют правилам ухода; стрижка и убой требуют дополнительного труда. Нужны также корм и исправное здание.`;
    return state;
  }
  if (target.kind === "production") {
    const line = (building.productionLines ?? []).find((row, index) => target.functionId === `production:${row.id || `line-${index + 1}`}`);
    if (!line) return state;
    if (target.paused) {
      state.idle = !target.collectionAvailable;
      state.certainIdle = state.idle;
      state.category = target.collectionAvailable ? "chosen" : "optional";
      const remainingCollect = remainingCollectionQd(line);
      state.need = target.collectionAvailable ? Math.max(1, remainingCollect) : 0;
      state.note = target.collectionAvailable ? `Линия приостановлена; готово к сбору ${line.pendingQty} ЕД., сбор требует ${state.need} QD.`
        : "Линия приостановлена. Назначение сохранено; подготовка возобновится после включения линии.";
      return state;
    }
    const timing = productionTiming(line), capacity = productionCapacity(line), occupied = productionOccupiedQty(line);
    const waiting = waitingProductionBatches(line);
    const waitingDays = [...waiting.map((batch) => productionTiming(batch)), timing]
      .filter((row) => row?.phase === "waiting").map((row) => Math.max(0, row.waitQd - row.elapsedQd) / 4);
    state.note = productionTimingText(line) || "Повторяемая линия: объём зависит от сырья, вместимости и выделенного труда.";
    if (timing?.phase === "work" || line.workInputsReserved && timing?.phase !== "waiting") {
      state.category = "chosen";
      state.effectiveNeed = Math.max(0, ((timing?.workTargetUnits ?? Number(line.workQd) * 10000) - Number(line.workProgressUnits || 0)) / 10000);
      state.note += ` До завершения текущей подготовки: ${state.effectiveNeed} эффективных QD; затем возможна следующая партия.`;
    }
    if (capacity > 0) state.note += ` Занято ${occupied} из ${capacity} ед.; запуск от ${line.batchStartQty || 1} ед.`;
    if (waitingDays.length) state.note += ` Ближайшая выдержка: ${Math.min(...waitingDays)} дн. Ожидание не расходует рабочие QD.`;
    if ((capacity > 0 && capacity - occupied < Math.max(1, Number(line.batchStartQty) || 1) || waiting.length && (!capacity || line.repeat === false)) && timing?.phase !== "work") {
      state.idle = true;
      state.certainIdle = waitingDays.length > 0 && Math.min(...waitingDays) > 10 && !line.pendingQty;
      state.note += " Сейчас нет места для подготовки. Освобождение вместимости может вернуть работу в этом десятнике.";
    }
    const formula = String(line.formula ?? "").trim();
    const fullQty = formula ? (/^\d+(?:\.\d+)?$/.test(formula) ? Math.floor(Number(formula)) : null)
      : Math.floor(Number(line.outputQty ?? line.output ?? line.quantity ?? 1));
    if (!line.workInputsReserved && !state.idle && fullQty > 0) {
      const costsFor = (qty) => productionBatchCosts(line, service._parseResourceCosts(line.expenses), service._parseResourceCosts(line.fixedExpenses), qty, fullQty);
      const free = capacity ? Math.min(fullQty, capacity - occupied) : fullQty;
      const affordable = capacity ? affordableProductionBatch(free, costsFor, (costs) => service._storageCanPay(holding, costs))
        : service._storageCanPay(holding, costsFor(fullQty)).ok ? fullQty : 0;
      const minimum = capacity ? Math.max(1, Number(line.batchStartQty) || 1) : fullQty;
      if (affordable < minimum) {
        state.inputBlocked = true;
        state.note += " Сейчас на складе не хватает сырья / денег для старта. Помощник пропустит эту задачу; запланированные поставки учитываются при расчёте десятника.";
      }
    }
    return state;
  }
  state.note = "Служба по выбору поселения. Активируется на 100% сразу при достижении минимального порога QD.";
  return state;
}
