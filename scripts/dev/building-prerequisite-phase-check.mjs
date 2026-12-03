import assert from "node:assert/strict";
import { buildingActiveWorkerSummary, buildingConstructionPrerequisitesMet, buildingServiceBlockReasons } from "../engines/economy/building-service.js";

export function checkBuildingPrerequisitePhases() {
  const provider = { id: "water", templateId: "waterworks", constructionStatus: "built", lifecycle: "active", condition: "intact",
    labor: { version: 2, capacityQd: 18 }, wageDailyCopper: 12,
    functions: { culture: true }, activation: { minWorkers: 1, minOperationalQd: 2 }, workerProfile: { source: "test", composition: [] } };
  const consumer = { id: "sewer", constructionStatus: "built", lifecycle: "active", condition: "intact", functions: { culture: true },
    requiredBuildingIds: ["waterworks"], prerequisiteModes: { waterworks: "service" } };
  const holding = { buildings: { list: [provider, consumer] }, people: { list: [
    { id: "operator", age: 30, workAllocations: [{ id: "op-water", sourceId: "water", functionId: "culture", normalQd: 2, overtimeQd: 0 }] }
  ] } };
  assert.equal(buildingConstructionPrerequisitesMet(holding, consumer), true);
  assert.equal(buildingServiceBlockReasons(holding, consumer).active, true);
  holding.people.list[0].workAllocations = [];
  assert.equal(buildingConstructionPrerequisitesMet(holding, consumer), false);
  assert.equal(buildingServiceBlockReasons(holding, consumer).active, false, "A standing but unstaffed provider cannot deliver an ongoing service");
  consumer.prerequisiteModes.waterworks = "construction";
  assert.equal(buildingConstructionPrerequisitesMet(holding, consumer), false);
  assert.equal(buildingServiceBlockReasons(holding, consumer).active, true, "A construction prerequisite cannot disable an existing building");
  delete consumer.prerequisiteModes;
  assert.equal(buildingServiceBlockReasons(holding, consumer).active, true, "Legacy presence dependencies retain their behavior");
  consumer.prerequisiteModes = { waterworks: "service" };
  holding.people.list[0].workAllocations = [{ id: "op-water", sourceId: "water", functionId: "culture", normalQd: 2, overtimeQd: 0 }];
  provider.requiredBuildingIds = ["sewer"];
  provider.prerequisiteModes = { sewer: "service" };
  assert.equal(buildingServiceBlockReasons(holding, consumer).active, false, "Cycles fail closed without recursion overflow");
  delete provider.requiredBuildingIds;
  consumer.requiredBuildingIds = [];
  consumer.requiredAnyBuildingIds = ["missing", "waterworks"];
  consumer.prerequisiteModes = { missing: "construction", waterworks: "construction" };
  assert.equal(buildingConstructionPrerequisitesMet(holding, consumer), true, "An active alternative satisfies an OR prerequisite");
  consumer.prerequisiteModes.waterworks = "service";
  holding.people.list[0] = { id: "operator", age: 30, workAllocations: [
    { id: "op-prod", sourceId: "water", functionId: "production", normalQd: 2, overtimeQd: 0 }
  ] };
  const cultureStaff = buildingActiveWorkerSummary(holding, provider, "culture");
  assert.equal(cultureStaff.count, 0, "Production work cannot staff the culture service");
  assert.equal(cultureStaff.qd, 0);
  assert.equal(buildingConstructionPrerequisitesMet(holding, consumer), false);
  return { construction: true, ongoingService: true, legacy: true, cycles: true, unrelatedAllocationExcluded: true };
}
