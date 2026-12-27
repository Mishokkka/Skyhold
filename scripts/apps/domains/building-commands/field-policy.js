import { canReadHolding } from "../../../data/access-guard.js";

const description = Object.freeze(["notes", "description", "icon", "img"]);
const instance = Object.freeze(["name", ...description, "overtimeAllowed", "constructionCrewId", "hiringProfile", "operations"]);
const gmInstance = Object.freeze([
  ...instance, "visibility", "audio", "medical", "audioTrack", "contents", "repeatSettlementEffects",
  "lifecycle", "condition", "buildProgress", "buildTarget", "buildDifficulty", "materialCosts", "repair",
  "baseUpkeepMonthlyCopper", "operatingUpkeepMonthlyCopper", "wageDailyCopper", "bonuses", "requirements",
  "requiredBuildingIds", "requiredAnyBuildingIds", "prerequisiteModes", "defense", "storage", "housing",
  "functions", "activation", "workerProfile", "workerAdmissionOverrideIds", "special", "labor", "service"
]);
const development = Object.freeze({ food: "number", technology: "number", culture: "number", war: "number" });
const gmSections = Object.freeze({
  service: Object.freeze({ leisure: "leisure" }),
  bonuses: development,
  requirements: development,
  repair: Object.freeze({ active: "boolean", fromCondition: "condition", progress: "whole", target: "whole", startedAt: "string" }),
  defense: Object.freeze({ thresholdMode: "optionalThresholdMode", base: "number", perStep: "number", workerStep: "nonnegative", combatTag: "text" }),
  storage: Object.freeze({ profileId: "string", profileLabel: "string",
    shelfLifeMultiplier: "positive", capacity: "whole", security: "nonnegative", quality: "nonnegative",
    autoReceive: "boolean", profilePerishableFood: "boolean", profileRequiresStaff: "boolean",
    profileCapacityMultiplier: "capacityMultiplier", profileResourceIds: "idList",
    profileCategoryTags: "idList", profileMarketTags: "idList" }),
  housing: Object.freeze({ capacity: "whole", comfort: "number", staffedComfort: "number", quality: "nonnegative", notes: "string" }),
  functions: Object.freeze({ production: "boolean", income: "boolean", defense: "boolean", housing: "boolean",
    storage: "boolean", culture: "boolean", medical: "boolean" }),
  activation: Object.freeze({ thresholdMode: "thresholdMode", minWorkers: "whole", minOperationalQd: "whole", requiresMeaningfulResult: "boolean",
    anyWorkingFunction: "boolean", harmWhileOperational: "boolean" }),
  labor: Object.freeze({ capacityQd: "nullableWhole" }),
  medical: Object.freeze({ enabled: "boolean", patientsPerEfficiency: "nonnegative", maxPatients: "whole" }),
  audio: Object.freeze({ mode: "string", src: "string", playlistId: "string", soundId: "string", volume: "number", loop: "boolean" }),
  special: Object.freeze({ kind: "string", data: "record" })
});

const operation = Object.freeze({
  craft: Object.freeze(["enabled", "preferredRoomId", "recipeId", "runLimit", "drainOnly"]),
  agriculture: Object.freeze(["enabled", "preferredRoomId", "cropId", "autoSow"]),
  livestock: Object.freeze(["enabled", "preferredRoomId", "orders", "feedingMode", "feedPriority"]),
  service: Object.freeze(["enabled"])
});
const productionActions = Object.freeze({
  craft: Object.freeze(["configure", "setCraftMode", "cancelCraftBatch", "cancelAllCraftBatches"]),
  agriculture: Object.freeze(["configure", "startSowing"]),
  livestock: Object.freeze(["configure", "settleLivestock", "transferLivestock", "releaseLivestock"]),
  service: Object.freeze(["configure"])
});
const playerOrders = Object.freeze(["slaughterQty", "shearQty"]);
const commonActions = [Object.freeze({ type: "instance-edit", actions: Object.freeze(["patch", "reorder"]) }),
  Object.freeze({ type: "construction", actions: Object.freeze(["plan", "cancel", "roll"]) }),
  Object.freeze({ type: "demolition", actions: Object.freeze(["demolish"]) })];

export const BUILDING_FIELD_POLICY = Object.freeze({
  player: Object.freeze({ instance, operation, productionActions, livestockOrders: playerOrders,
    actions: Object.freeze(commonActions) }),
  gm: Object.freeze({ instance, gmInstance, gmSections,
    operation: Object.freeze({ ...operation,
      craft: Object.freeze([...operation.craft, "useWorkerQualification"]),
      agriculture: Object.freeze([...operation.agriculture, "useWorkerQualification"]) }), productionActions,
    livestockOrders: Object.freeze([...playerOrders, "slaughterBreedingMales"]),
    actions: Object.freeze([...commonActions, Object.freeze({ type: "construction", actions: Object.freeze(["startRepair"]) }),
      Object.freeze({ type: "gm-building-modify", actions: Object.freeze(["patch"]) })]) })
});

export function buildingFieldPolicy(holding, user) {
  if (!user || !canReadHolding(holding, user)) return null;
  if (user.isGM) return BUILDING_FIELD_POLICY.gm;
  return holding.gm?.playersCanEditBuildings === true ? BUILDING_FIELD_POLICY.player : null;
}
