import { setResourceBatchPeriodStep } from "../../core/resource-batches.js";
import { buildProductionWorkSchedule, productionTargetKey } from "./labor.js";
import { stepCraftOperation } from "./craft.js";
import { stepAgricultureOperation } from "./agriculture.js";
import { stepLivestockOperation, unusedLivestockExtraWork } from "./livestock.js";
import { recordServiceWork, stepServiceOperation } from "./service.js";
import { canReadWorkTarget } from "../../data/access-guard.js";
import { holdingNormalLaborQd, serviceUnitQd } from "../../data/labor-budget.js";
import { workThreshold } from "./work-targets.js";

function creditProductionWork(state, ids, used) {
  state.workQd += used;
  if (!used || state.building.activation?.anyWorkingFunction !== true) return;
  for (const id of ids) {
    state.serviceWorkerQd.set(id, (state.serviceWorkerQd.get(id) ?? 0) + 1);
    if (--used === 0) break;
  }
}

export function runProductionCycleV74(holding, { startQd, periodKey, targets, workers, excludedLotIds = new Set(), funded }, deps) {
  const workingDays = Math.max(1, Math.min(10, Math.floor(holdingNormalLaborQd(holding) / 2)));
  const schedule = buildProductionWorkSchedule(workers, { workingDays });
  const planned = new Map();
  for (const person of holding.people?.list ?? []) {
    if (!person || person.dead || person.away) continue;
    for (const row of person.workAllocations ?? []) {
      const key = productionTargetKey(row);
      planned.set(key, (planned.get(key) ?? 0) + Math.max(0, Number(row.normalQd ?? 0)) + Math.max(0, Number(row.overtimeQd ?? 0)));
    }
  }
  const rows = new Map((holding.buildings?.list ?? []).map((building) => [building.id, building]));
  const states = targets.map((target) => {
    const building = rows.get(target.sourceId);
    const index = target.operationId === null ? -1 : building.production.operations.findIndex((op) => op.id === target.operationId);
    return { target, building, index, key: productionTargetKey(target), workQd: 0, dayWorkQd: 0, dayWorkers: [], extraWorkers: [],
      workerIds: new Set(), serviceWorkerQd: new Map(), warnings: new Set(), caredDays: 0, feedConsumed: 0, started: [], completed: [], spoiled: [], harvestedQty: 0, ready: null };
  });
  const outputs = [], inputs = [], losses = [];
  for (let step = 0; step < 40; step++) {
    const currentQd = startQd + step + 1;
    const season = deps.seasonAtQd(currentQd);
    setResourceBatchPeriodStep(holding, step);
    for (const state of states) {
      const { target, building, index, key } = state;
      const op = index >= 0 ? building.production.operations[index] : null;
      const slot = schedule[step].get(key);
      const workQd = slot?.workQd ?? 0;
      const isFunded = funded(target);
      if (!op) {
        if (!target.available) state.warnings.add(target.blockedReason);
        else if (!isFunded) state.warnings.add("unfunded");
        if (workQd) {
          for (const id of slot.workerIds) {
            state.workerIds.add(id);
            state.serviceWorkerQd.set(id, (state.serviceWorkerQd.get(id) ?? 0) + 1);
          }
          state.dayWorkQd += workQd;
        }
        continue;
      }
      const source = { sourceId: target.sourceId, functionId: target.functionId, visibility: target.visibility };
      const location = (roomId) => ({ ...source, roomId,
        visibility: canReadWorkTarget(holding, { ...source, sourceId: roomId }, { isGM: false }) ? source.visibility : "gm" });
      const operationDeps = { ...deps, user: { isGM: target.visibility === "gm" }, onConsume(receipt) {
        for (const row of [...receipt.refundableInputs, ...receipt.fuelConsumedOnStart]) {
          inputs.push({ ...location(row.sourceRoomId), resourceId: row.resourceId,
            ...(row.name ? { name: row.name } : {}), qty: -row.qty, currentQd });
        }
      }, storeRefund(draft, { batches, ...resource }, qty) {
        return deps.storeOutput(draft, { ...resource, ageQd: batches[0].ageQd }, qty);
      }, storeOutput(draft, resource, qty) {
        const input = resource.batches?.length === 1 && !resource.batches[0].id
          ? { ...resource, batches: undefined, ageQd: resource.batches[0].ageQd } : { ...resource };
        if (input.batches === undefined) delete input.batches;
        const placements = deps.storeOutput(draft, input, qty);
        for (const placement of placements) {
          if (placement.qty > 0) outputs.push({ ...location(placement.roomId), resourceId: resource.resourceId,
            ...(resource.name ? { name: resource.name } : {}), qty: placement.qty, currentQd });
        }
        return placements;
      } };
      if (workQd) for (const id of slot.workerIds) state.workerIds.add(id);
      const options = { ...season, currentQd, workQd, workSlots: slot?.workSlots, excludedLotIds, funded: isFunded, periodKey };
      if (!target.available) state.warnings.add(target.blockedReason);
      else if (!isFunded) state.warnings.add("unfunded");
      if (op.kind === "craft") {
        const result = stepCraftOperation(holding, building, op, { ...options, reservationQd: startQd + step }, operationDeps);
        building.production.operations[index] = result.operation;
        creditProductionWork(state, result.usedWorkerIds, result.workQdUsed);
        state.started.push(...result.started);
        state.completed.push(...result.completed);
        state.spoiled.push(...result.spoiled);
        for (const loss of result.losses) {
          const located = (row) => {
            const destination = location(row.roomId);
            if (location(row.sourceRoomId).visibility === "gm") destination.visibility = "gm";
            return { ...row, ...destination };
          };
          losses.push({ ...source, ...loss, label: target.label, currentQd,
            refunds: loss.refunds.map(located), spoiledRefunds: loss.spoiledRefunds.map(located) });
        }
        if (target.available && workQd && isFunded && (result.workUnitsAvailable ?? 1) > 0 && !result.workQdUsed && !op.drainOnly && op.runLimit !== 0) state.warnings.add("inputs");
      } else if (op.kind === "agriculture") {
        const result = stepAgricultureOperation(holding, building, op, options, operationDeps);
        creditProductionWork(state, result.usedWorkerIds, result.workQdUsed);
        state.harvestedQty += result.harvestedQty;
        if (result.blockedReason) state.warnings.add(result.blockedReason);
        if (result.spoiledQty) state.warnings.add(`Испорчено урожая: ${result.spoiledQty}`);
      } else if (op.kind === "livestock") {
        if (workQd) state.dayWorkers.push(...slot.workerIds);
        if ((step + 1) % 4) continue;
        const careQd = state.dayWorkers.length;
        const available = careQd + state.extraWorkers.length;
        const result = stepLivestockOperation(holding, building, op, { ...options, workQd: available, careQd }, operationDeps);
        const carry = result.care ? unusedLivestockExtraWork(op, available, careQd, result) : 0;
        const periodicCare = (op.profile.careWorkQdPerTenday ?? (op.profile.careWorkQdPerDay * 10)) < 10;
        const careUsed = result.care?.workQd ?? 0;
        const dayCareUsed = Math.min(state.dayWorkers.length, careUsed);
        creditProductionWork(state, state.dayWorkers, dayCareUsed);
        const unusedDayCare = periodicCare ? 0 : Math.max(0, Math.min(careQd, op.profile.careWorkQdPerDay) - careUsed);
        const carriedFromDay = state.dayWorkers.slice(Math.min(state.dayWorkers.length, dayCareUsed + unusedDayCare));
        state.extraWorkers.push(...carriedFromDay);
        const extraUsed = Math.max(0, result.workQdUsed - dayCareUsed);
        creditProductionWork(state, state.extraWorkers, extraUsed);
        state.extraWorkers = state.extraWorkers.slice(extraUsed, extraUsed + carry);
        state.dayWorkers.length = 0;
        state.caredDays += result.care?.caredDays ?? 0;
        state.feedConsumed += result.feeding?.feedConsumed ?? 0;
        for (const warning of result.warnings) state.warnings.add(warning);
      } else {
        state.dayWorkQd += workQd;
        for (const id of slot?.workerIds ?? []) state.serviceWorkerQd.set(id, (state.serviceWorkerQd.get(id) ?? 0) + 1);
        if (step !== 39) continue;
        const result = stepServiceOperation(holding, building, op, { ...options, workQd: state.dayWorkQd,
          workerQd: Object.fromEntries(state.serviceWorkerQd) }, operationDeps);
        if (result.blockedReason) state.warnings.add(result.blockedReason);
        else {
          state.ready = { ...result, ...source, workerIds: [...state.workerIds] };
          if (op.revenueMode !== "internal-demand") state.workQd = result.workQd;
        }
      }
    }
  }
  const shellOwnMinQd = (building, functionId) => {
    const raw = building?.[functionId]?.minQd;
    return Number.isSafeInteger(raw) && raw >= 0 ? workThreshold(holding, building, building[functionId]).minQd : null;
  };
  const buildingWorkedQd = new Map();
  for (const state of states) {
    const { target, building, index } = state;
    if (!target.available || !funded(target)) continue;
    let contributed = 0;
    if (index >= 0) contributed = state.workQd;
    else if (state.dayWorkQd > 0) {
      const ownMin = shellOwnMinQd(building, target.functionId);
      if (ownMin === null || state.dayWorkQd >= ownMin) contributed = state.dayWorkQd;
    }
    if (contributed > 0) buildingWorkedQd.set(target.sourceId, (buildingWorkedQd.get(target.sourceId) ?? 0) + contributed);
  }
  for (const state of states) {
    const { target, building, index } = state;
    if (!target.available || !funded(target)) continue;
    const aggregate = building?.activation?.anyWorkingFunction === true;
    const buildingThreshold = aggregate ? workThreshold(holding, building) : null;
    if (aggregate && (buildingWorkedQd.get(target.sourceId) ?? 0) < buildingThreshold.minQd) continue;
    let recordedMinQd = target.minQd;
    let recordedMode = target.thresholdMode;
    if (index >= 0) {
      if (!aggregate || target.kind === "service" || !state.workQd) continue;
      recordedMinQd = 0;
      recordedMode = target.thresholdMode;
    } else {
      const minimum = aggregate ? shellOwnMinQd(building, target.functionId) : target.minQd;
      if (!state.dayWorkQd || state.dayWorkQd < (minimum ?? 0)) continue;
      state.workQd = state.dayWorkQd;
      recordedMinQd = aggregate ? (minimum ?? 0) : target.minQd;
      recordedMode = target.thresholdMode;
    }
    recordServiceWork(building, {
      functionId: target.functionId,
      workQd: state.workQd,
      minQd: recordedMinQd,
      unitQd: serviceUnitQd(holding, recordedMode),
      ...(aggregate ? { buildingMinQd: buildingThreshold.minQd, buildingUnitQd: serviceUnitQd(holding, buildingThreshold.thresholdMode) } : {}),
      workerQd: Object.fromEntries(state.serviceWorkerQd)
    }, periodKey);
  }
  setResourceBatchPeriodStep(holding, null);
  const operations = states.map(({ target, workQd, workerIds, warnings, caredDays, feedConsumed, started, completed, spoiled, harvestedQty, ready }) => ({
    ...target, plannedQd: planned.get(productionTargetKey(target)) ?? 0, buildingName: rows.get(target.sourceId)?.name,
    workQd, workerIds: [...workerIds], warnings: [...warnings], caredDays, feedConsumed, started, completed, spoiled, harvestedQty, ready
  }));
  const services = operations.flatMap((row) => row.ready ? [row.ready] : []);
  return { outputs, inputs, operations, services, losses };
}
