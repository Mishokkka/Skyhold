import { prepareFinancePeriod } from "../economy/finance-period.js";
import { financeObligationBlockers, makeFinanceObligation } from "../economy/finance-obligations.js";
import { politicsTributeObligation } from "../politics/period.js";
import { productionTargetKey } from "./labor.js";

export function financeProductionPeriod(holding, labor, { periodKey, periodIndex, operationId }) {
  const period = { periodKey, periodIndex, operationId };
  const buildings = holding.buildings.list.map((building) => ({ id: building.id, name: building.name,
    built: building.lifecycle === "active" || building.built === true, baseUpkeepMonthlyCopper: building.baseUpkeepMonthlyCopper }));
  const priorBlockers = financeObligationBlockers({ finance: holding.finance, currentPeriodKey: periodKey,
    currentPeriodIndex: periodIndex, includeCurrent: false });
  const skippedTargets = new Set();
  const operating = [];
  for (const target of labor.targets) {
    if (!target.available || target.finance.upkeepScope !== "operation" || target.finance.operatingUpkeepCopper <= 0) continue;
    const buildingBlock = priorBlockers.buildings[target.sourceId];
    const hasOldDebt = (buildingBlock?.baseDebtCopper ?? 0) > 0
      || (buildingBlock?.operatingByFunction?.[target.functionId]?.debtCopper ?? 0) > 0
      || (buildingBlock?.operatingByFunction?.operation?.debtCopper ?? 0) > 0;
    if (hasOldDebt) {
      skippedTargets.add(productionTargetKey(target));
      continue;
    }
    operating.push(makeFinanceObligation({ ...period, kind: "building-operating-upkeep", sourceId: target.sourceId,
      functionId: target.functionId, recipientKind: "building", recipientId: target.sourceId, dueCopper: target.finance.operatingUpkeepCopper }));
  }
  const tribute = politicsTributeObligation(holding, period);
  const result = prepareFinancePeriod({ ...period, buildings, finance: holding.finance, treasuryCopper: holding.storage.moneyCopper,
    workers: labor.workers, additionalObligations: [...operating, ...(tribute ? [tribute] : [])] });
  if (!result.ok) throw new Error("Недействительный план финансирования v74");
  holding.finance = result.finance;
  holding.storage.moneyCopper = result.treasuryCopper;
  return { ...result, skippedTargets };
}
