import { workFunctionMatches, workFunctionScope } from "../../data/work-allocations.js";
import { buildingProductionOperations, canReadStorageRow, hiddenStorageRoomIds, productionOperationFunctionId } from "../../data/access-guard.js";
import { buildingServiceFunctionId } from "../../engines/economy/building-service.js";
import { buildingAcceptsWorkers, buildingMinOperationalQd } from "../../data/labor-model.js";
import { reserveProductionInputs } from "../../engines/production/craft.js";

export function findV74Operation(building, functionId) {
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
    const agingOut = (op.activeBatches ?? []).reduce((sum, batch) => sum + (batch.finishedAtQd !== null
      ? Number(batch.recipeSnapshot?.outputs?.[0]?.qty) || outQty : 0), 0);
    const remainingUnits = Math.max(0, preparedUnits - ongoingOut - agingOut);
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
  return { allowed: false, effectiveNeed: 0, warning: "" };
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
  const minQd = anyWorking && !operation
    ? (relevant[0]?.buildingMinQd ?? buildingMinOperationalQd(building))
    : (relevant[0]?.minQd ?? operation?.minQd ?? buildingMinOperationalQd(building));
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
export function workforceTaskState(holding, target, building, user = null) {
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
        state.effectiveStartStep = remainingGrow;
        state.effectiveNeed = Math.max(0, Number(crop?.harvestWorkQd) || 0);
        state.note = `Предстоящий сбор: ${Number(state.effectiveNeed.toFixed(2))} QD. Урожай созреет в течение этого десятника.`;
        return state;
      }
      if (phase === "ready" || phase === "harvesting") {
        state.category = "chosen";
        state.finite = true;
        state.effectiveNeed = Math.max(0, (Number(crop?.harvestWorkQd) || 0) - (Number(v74Op.phaseProgressQd) || 0));
        state.note = `Сбор урожая: осталось ${Number(state.effectiveNeed.toFixed(2))} QD.`;
        return state;
      }
      if (phase === "sowing" || (phase === "empty" && v74Op.autoSow !== false)) {
        state.category = "chosen";
        state.finite = true;
        state.effectiveNeed = Math.max(0, (Number(crop?.sowingWorkQd) || 0) - (phase === "sowing" ? (Number(v74Op.phaseProgressQd) || 0) : 0));
        state.note = `Посев: осталось ${Number(state.effectiveNeed.toFixed(2))} QD. Сезонность уточняется при расчёте десятника.`;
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
      const dailyCare = Math.max(1, Number(v74Op.profile?.careWorkQdPerDay) || 1);
      const tendayCare = Math.max(1, Number(v74Op.profile?.careWorkQdPerTenday) || (dailyCare * 10));
      state.effectiveNeed = tendayCare;
      if (tendayCare < 10) {
        state.dailyNeed = 0;
        state.note = `${heads} животных; периодический уход ${tendayCare} QD за десятник. Нужны корм и исправное здание.`;
      } else {
        state.dailyNeed = dailyCare;
        state.note = `${heads} животных; уход ежедневно по ${state.dailyNeed} QD (включая день тени). Нужны корм и исправное здание.`;
      }
      return state;
    }
    if (v74Op.kind === "craft") {
      const open = (v74Op.activeBatches ?? []).find((batch) => batch.finishedAtQd === null);
      const aging = (v74Op.activeBatches ?? []).filter((batch) => batch.finishedAtQd !== null);
      if (open) {
        state.category = "chosen";
        state.effectiveNeed = Math.max(0, (Number(open.recipeSnapshot?.workQdTotal) || 1) - (Number(open.workQdDone) || 0));
        state.note = `В работе партия: осталось ${Number(state.effectiveNeed.toFixed(2))} QD.`;
        return state;
      }
      if (v74Op.drainOnly || v74Op.runLimit === 0) {
        state.idle = true;
        state.certainIdle = true;
        state.note = aging.length ? "Партия на выдержке; новые запуски остановлены." : "Новые запуски остановлены.";
        return state;
      }
      state.note = `Рецепт: ${Number(v74Op.recipe?.workQdTotal) || 1} QD за партию.`;
      if (holding?.storage?.resources && v74Op.recipe) {
        const hiddenRooms = user && !user.isGM ? hiddenStorageRoomIds(holding) : null;
        const canUseRow = user ? (row) => canReadStorageRow(holding, row, user, hiddenRooms) : null;
        if (!reserveProductionInputs(holding, {
          inputs: v74Op.recipe.inputs ?? [],
          fuel: v74Op.recipe.fuel ?? [],
          ...(v74Op.recipe.fuelMode === "or" ? { fuelMode: "or" } : {})
        }, undefined, undefined, { canUseRow })) {
          state.inputBlocked = true;
          state.note += " Сейчас на складе не хватает сырья / топлива для старта.";
        }
      }
      return state;
    }
    const minQd = Math.max(0, Number(target.minQd) || 0);
    state.note = minQd > 0
      ? `Служба по выбору поселения. Активируется на 100% при достижении порога ${minQd} QD.`
      : "Служба по выбору поселения.";
    return state;
  }
  state.note = "Служба по выбору поселения. Активируется на 100% сразу при достижении минимального порога QD.";
  return state;
}
