import { productionOperationFunctionId } from "../../data/access-guard.js";
import { findHoldingOperation } from "../../data/operations.js";
import { prepareFinancePeriod } from "../economy/finance-period.js";
import { financeObligationBlockers, financeObligationOutstandingCopper, reconcileFinanceObligationOrphans } from "../economy/finance-obligations.js";
import { personnelOfficeCashback } from "../economy/personnel-office.js";
import { politicsTributeObligation } from "../politics/period.js";
import { resolveCanonicalFunctionProvider } from "./building-queries.js";
import { productionTargetKey } from "./labor.js";

export function hasProductionPeriodReceipt(holding, operationId) {
  return Boolean(findHoldingOperation(holding, operationId) || holding.finance?.settlementRuns?.some((run) =>
    run.operationId === `${operationId}:settlement`));
}

export function buildingBaseUpkeepMonthlyCopper(holding, building = {}) {
  const templateId = String(building?.templateId ?? building?.id ?? "").trim();
  if (templateId !== "laputa-excavated-crypt") {
    return Math.max(0, Math.floor(Number(building?.baseUpkeepMonthlyCopper) || 0));
  }
  const roomId = String(building?.id ?? "").trim();
  const occupied = [...(holding?.storage?.resources ?? []), ...(holding?.storage?.items ?? [])].some((row) => (
    String(row?.roomId ?? row?.storageRoomId ?? "") === roomId
    && Math.max(0, Number(row?.qty ?? row?.quantity ?? row?.count) || 0) > 0
  ));
  return occupied ? 18 : 0;
}

export function buildProductionFinanceInputs(holding, labor, { periodKey, periodIndex } = {}) {
  const priorBlockers = financeObligationBlockers({ finance: holding.finance, currentPeriodKey: periodKey,
    currentPeriodIndex: periodIndex, includeCurrent: false });
  const activeTargetKeys = new Set();
  const activeBuildingIds = new Set();
  for (const worker of labor.workers ?? []) {
    if (worker.volunteer !== true && priorBlockers.workers[worker.id]?.blocked) continue;
    for (const assignment of worker.assignments ?? []) {
      if ((assignment.normalQd ?? 0) + (assignment.overtimeQd ?? 0) <= 0) continue;
      activeTargetKeys.add(productionTargetKey(assignment));
      activeBuildingIds.add(String(assignment.sourceId));
    }
  }
  const targetsByBuilding = new Map();
  for (const target of labor.targets ?? []) {
    if (!target.available || target.finance.upkeepScope !== "operation" || target.finance.operatingUpkeepCopper <= 0) continue;
    const key = productionTargetKey(target);
    if (!activeTargetKeys.has(key)) continue;
    const list = targetsByBuilding.get(String(target.sourceId)) ?? [];
    list.push(target);
    targetsByBuilding.set(String(target.sourceId), list);
  }
  const skippedBuildings = new Set();
  const skippedTargets = new Set();
  const buildings = (holding.buildings?.list ?? []).map((building) => {
    const id = String(building.id);
    const buildingBlock = priorBlockers.buildings[id];
    const hasOldBaseDebt = (buildingBlock?.baseDebtCopper ?? 0) > 0;
    const hasOldOperationDebt = (buildingBlock?.operatingByFunction?.operation?.debtCopper ?? 0) > 0;
    if (hasOldBaseDebt || hasOldOperationDebt) skippedBuildings.add(id);
    for (const [fnId, debt] of Object.entries(buildingBlock?.operatingByFunction ?? {})) {
      if ((debt?.debtCopper ?? 0) > 0 && fnId !== "operation") skippedTargets.add(productionTargetKey({ sourceId: id, functionId: fnId }));
    }
    const functions = [];
    if (Number(building.operatingUpkeepMonthlyCopper) > 0) {
      functions.push({ id: "operation", name: "Эксплуатация", active: activeBuildingIds.has(id),
        operatingUpkeepMonthlyCopper: building.operatingUpkeepMonthlyCopper });
    }
    for (const target of targetsByBuilding.get(id) ?? []) {
      functions.push({ id: target.functionId, name: target.label, active: true, visibility: target.visibility,
        operatingUpkeepMonthlyCopper: target.finance.operatingUpkeepCopper * 3 });
    }
    return {
      id: building.id,
      name: building.name,
      visibility: building.visibility ?? "public",
      built: building.lifecycle === "active" || building.built === true,
      baseUpkeepMonthlyCopper: buildingBaseUpkeepMonthlyCopper(holding, building),
      functions
    };
  });
  const workers = [...(labor.workers ?? []), ...(labor.constructionWorkers ?? []), ...(labor.roleWorkers ?? [])];
  return { priorBlockers, oldBlockers: priorBlockers, workers, buildings, skippedBuildings, skippedTargets };
}

export function financeProductionPeriod(holding, labor, { periodKey, periodIndex, operationId, createdAt = "" }) {
  const period = { periodKey, periodIndex, operationId, createdAt };
  const reconciled = reconcileFinanceObligationOrphans({
    finance: holding.finance,
    recipientIdsByKind: {
      resident: (holding.people?.list ?? []).map((person) => String(person?.id ?? "")).filter(Boolean),
      building: (holding.buildings?.list ?? []).map((building) => String(building?.id ?? "")).filter(Boolean)
    },
    reconciledAt: createdAt,
    operationId: `${operationId}:orphans`
  });
  holding.finance = reconciled.finance;
  const { priorBlockers, workers, buildings, skippedBuildings, skippedTargets } = buildProductionFinanceInputs(holding, labor, period);
  const tribute = politicsTributeObligation(holding, period);
  const result = prepareFinancePeriod({ ...period, buildings, finance: holding.finance, treasuryCopper: holding.storage.moneyCopper,
    workers, additionalObligations: tribute ? [tribute] : [] });
  if (!result.ok) throw new Error("Недействительный план финансирования v74");
  if (result.allocation.replay) throw new Error("Операция финансирования десятника уже проведена.");
  for (const row of [...(result.upkeep?.skipped ?? []), ...(result.planned?.skipped ?? [])]) {
    if (!row?.functionId) continue;
    const buildingId = String(row.buildingId ?? row.recipientId ?? "");
    if (!buildingId) continue;
    if (row.functionId === "operation") skippedBuildings.add(buildingId);
    else skippedTargets.add(productionTargetKey({ sourceId: buildingId, functionId: row.functionId }));
  }
  const volunteerWorkerIds = new Set(workers.filter((worker) => worker?.volunteer === true).map((worker) => String(worker.id)));
  const skippedWorkers = new Set([
    ...Object.entries(priorBlockers.workers ?? {}).filter(([id, row]) => row?.blocked && !volunteerWorkerIds.has(String(id))).map(([id]) => id),
    ...(result.planned?.skipped ?? []).filter((row) => row.kind === "wage" && row.reason === "old-wage-debt" && !volunteerWorkerIds.has(String(row.recipientId))).map((row) => row.recipientId)
  ]);
  holding.finance = result.finance;
  holding.storage.moneyCopper = result.treasuryCopper;
  const payments = result.allocation.payments;
  const currentOutstandingCopper = result.currentObligations.reduce((sum, row) => sum + financeObligationOutstandingCopper(row), 0);
  const reportedIds = new Set([
    ...result.currentObligations.map((row) => row.id),
    ...payments.map((row) => row.obligationId),
    ...(result.allocation.skipped ?? []).map((row) => row.obligationId),
    ...(reconciled.orphanedIds ?? [])
  ].filter(Boolean));
  return { ...result, planning: result.planned, planned: result.currentObligations.length, payments, currentOutstandingCopper,
    orphanedIds: reconciled.orphanedIds ?? [],
    obligations: result.finance.obligations.filter((row) => reportedIds.has(row.id)), skippedTargets, skippedBuildings, skippedWorkers };
}

export function creditPersonnelOfficeV74(holding, finance, operations) {
  const offices = holding.buildings.list.filter((building) => (building.templateId ?? building.id) === "personnel-office");
  const active = offices.some((building) => {
    const operation = resolveCanonicalFunctionProvider(building, "income");
    return operation && operations.some((row) => row.sourceId === building.id
      && row.functionId === productionOperationFunctionId(operation) && row.workQd > 0);
  });
  const cashback = personnelOfficeCashback(finance, offices.map(({ id }) => id), active);
  holding.storage.moneyCopper += cashback.copper;
  finance.personnelOfficeCashbackCopper = cashback.copper;
  finance.personnelOfficeCashbackBaseCopper = cashback.baseCopper;
  finance.personnelOfficeCostCopper = cashback.officePaidCopper ?? 0;
  finance.personnelOfficeNetSavingCopper = cashback.copper - finance.personnelOfficeCostCopper;
  return cashback;
}
