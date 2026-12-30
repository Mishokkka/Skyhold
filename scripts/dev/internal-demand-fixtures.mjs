const MONEY_FLOW_SCALE_V2 = 6;

export function internalDemandTradeDefaults(building = {}) {
  const templateId = String(building.templateId ?? building.id ?? "").trim();
  if (templateId === "inn") {
    return {
      sourceIds: ["population", "inn-visitors"],
      allowedTags: ["food.prepared", "alcohol", "beverage", "service.inn"],
      demandSource: "inn-visitors",
      demandBudgetBaseCopper: 40 * MONEY_FLOW_SCALE_V2,
      demandBudgetPerWorkerCopper: 10 * MONEY_FLOW_SCALE_V2,
      throughputUnitsPerWorker: 5,
      service: { enabled: true, categoryTag: "service.inn", basePriceCopper: 5 * MONEY_FLOW_SCALE_V2, unitsPerWorker: 2 }
    };
  }
  if (templateId === "market") {
    return {
      sourceIds: ["population", "market-flow"],
      allowedTags: ["all"],
      demandSource: "market-flow",
      demandBudgetBaseCopper: 80 * MONEY_FLOW_SCALE_V2,
      demandBudgetPerWorkerCopper: 15 * MONEY_FLOW_SCALE_V2,
      throughputUnitsPerWorker: 8,
      service: { enabled: false, categoryTag: "", basePriceCopper: 0, unitsPerWorker: 0 }
    };
  }
  return {
    sourceIds: ["population"],
    allowedTags: ["all"],
    demandSource: "",
    demandBudgetBaseCopper: 0,
    demandBudgetPerWorkerCopper: 0,
    throughputUnitsPerWorker: 5,
    service: { enabled: false, categoryTag: "", basePriceCopper: 0, unitsPerWorker: 0 }
  };
}
