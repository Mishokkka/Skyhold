import { prepareFinancePeriod } from "../economy/finance-period.js";
import { financeObligationBlockers, makeFinanceObligation } from "../economy/finance-obligations.js";
import { politicsTributeObligation } from "../politics/period.js";
import { productionTargetKey } from "./labor.js";

export function financeProductionPeriod(holding, labor, { periodKey, periodIndex, operationId }) {
  const period = { periodKey, periodIndex, operationId };
  const priorBlockers = financeObligationBlockers({ finance: holding.finance, currentPeriodKey: periodKey,
    currentPeriodIndex: periodIndex, includeCurrent: false });
  const activeTargetKeys = new Set();
  const activeBuildingIds = new Set();
  for (const worker of labor.workers ?? []) {
    if (priorBlockers.workers[worker.id]?.blocked) continue;
    for (const assignment of worker.assignments ?? []) {
      if ((assignment.normalQd ?? 0) + (assignment.overtimeQd ?? 0) <= 0) continue;
      activeTargetKeys.add(productionTargetKey(assignment));
      activeBuildingIds.add(String(assignment.sourceId));
    }
  }
  const skippedBuildings = new Set();
  const buildings = holding.buildings.list.map((building) => {
    const id = String(building.id);
    const hasOperating = Number(building.operatingUpkeepMonthlyCopper) > 0;
    const active = activeBuildingIds.has(id);
    const buildingBlock = priorBlockers.buildings[id];
    const hasOldBuildingDebt = (buildingBlock?.baseDebtCopper ?? 0) > 0
      || (buildingBlock?.operatingByFunction?.operation?.debtCopper ?? 0) > 0;
    if (hasOperating && active && hasOldBuildingDebt) skippedBuildings.add(id);
    return {
      id: building.id,
      name: building.name,
      built: building.lifecycle === "active" || building.built === true,
      baseUpkeepMonthlyCopper: building.baseUpkeepMonthlyCopper,
      functions: hasOperating ? [{ id: "operation", name: "Эксплуатация", active, operatingUpkeepMonthlyCopper: building.operatingUpkeepMonthlyCopper }] : []
    };
  });
  const skippedTargets = new Set();
  const operating = [];
  for (const target of labor.targets) {
    if (!target.available || target.finance.upkeepScope !== "operation" || target.finance.operatingUpkeepCopper <= 0) continue;
    const key = productionTargetKey(target);
    if (!activeTargetKeys.has(key)) continue;
    const buildingBlock = priorBlockers.buildings[target.sourceId];
    const hasOldDebt = (buildingBlock?.baseDebtCopper ?? 0) > 0
      || (buildingBlock?.operatingByFunction?.[target.functionId]?.debtCopper ?? 0) > 0
      || (buildingBlock?.operatingByFunction?.operation?.debtCopper ?? 0) > 0;
    if (hasOldDebt) {
      skippedTargets.add(key);
      continue;
    }
    operating.push(makeFinanceObligation({ ...period, kind: "building-operating-upkeep", sourceId: target.sourceId,
      functionId: target.functionId, recipientKind: "building", recipientId: target.sourceId, dueCopper: target.finance.operatingUpkeepCopper }));
  }
  const tribute = politicsTributeObligation(holding, period);
  const result = prepareFinancePeriod({ ...period, buildings, finance: holding.finance, treasuryCopper: holding.storage.moneyCopper,
    workers: labor.workers, additionalObligations: [...operating, ...(tribute ? [tribute] : [])] });
  if (!result.ok) throw new Error("Недействительный план финансирования v74");
  const skippedWorkers = new Set([
    ...Object.entries(priorBlockers.workers ?? {}).filter(([, row]) => row?.blocked).map(([id]) => id),
    ...(result.planned?.skipped ?? []).filter((row) => row.kind === "wage" && row.reason === "old-wage-debt").map((row) => row.recipientId)
  ]);
  holding.finance = result.finance;
  holding.storage.moneyCopper = result.treasuryCopper;
  return { ...result, skippedTargets, skippedBuildings, skippedWorkers };
}
