import { prepareFinancePeriod } from "../economy/finance-period.js";
import { makeFinanceObligation } from "../economy/finance-obligations.js";
import { politicsTributeObligation } from "../politics/period.js";

export function financeProductionPeriod(holding, labor, { periodKey, periodIndex, operationId }) {
  const period = { periodKey, periodIndex, operationId };
  const buildings = holding.buildings.list.map((building) => ({ id: building.id, name: building.name,
    built: building.lifecycle === "active" || building.built === true, baseUpkeepMonthlyCopper: building.baseUpkeepMonthlyCopper }));
  const operating = labor.targets.filter((target) => target.available && target.finance.upkeepScope === "operation"
    && target.finance.operatingUpkeepCopper > 0 && !(holding.finance?.obligations ?? []).some((obligation) =>
      obligation.kind === "building-operating-upkeep" && obligation.sourceId === target.sourceId
      && obligation.functionId === target.functionId && obligation.periodKey !== periodKey && obligation.dueCopper > obligation.paidCopper))
    .map((target) => makeFinanceObligation({ ...period, kind: "building-operating-upkeep", sourceId: target.sourceId,
      functionId: target.functionId, recipientKind: "building", recipientId: target.sourceId, dueCopper: target.finance.operatingUpkeepCopper }));
  const tribute = politicsTributeObligation(holding, period);
  const result = prepareFinancePeriod({ ...period, buildings, finance: holding.finance, treasuryCopper: holding.storage.moneyCopper,
    workers: labor.workers, additionalObligations: [...operating, ...(tribute ? [tribute] : [])] });
  if (!result.ok) throw new Error("Недействительный план финансирования v74");
  holding.finance = result.finance;
  holding.storage.moneyCopper = result.treasuryCopper;
  return result;
}
