import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { daysOffConflictSummary, normalLaborQdPerTenday, residentLaborCapacity } from "../data/labor-budget.js";
import { workforceCapacity, workforceChangeError } from "../data/workforce-plan.js";
import { buildPlannedWorkSlots, validateHoldingWorkAllocations } from "../data/work-allocations.js";
import { plannedWorkerQd, financePeriodIdentity } from "../engines/economy/finance-period.js";
import { planProductionLabor } from "../engines/production/labor.js";
import { calculatePlannedWorkerWage } from "../engines/economy/finance-obligations.js";
import { buildingActiveWorkerSummary } from "../engines/economy/building-service.js";
import { tendayDependencySnapshot } from "../apps/domains/events/tenday-preview.js";
import { createWorkforceDraft, buildWorkforceModel, proposeWorkforceAssignments, workforceDraftError } from "../apps/domains/workforce-planner.js";
import { getSkyholdWorkflowService } from "../workflows/skyhold-workflow-service.js";
import { mergeHoldingDefaults } from "../data/normalizers.js";

export function checkLaborBudget() {
  const adult = { id: "adult", age: 30, ageGroup: "Вз", race: "Человек", visibility: "public" };
  const child = { ...adult, age: 12, ageGroup: "Ре" };
  const service = getSkyholdWorkflowService();
  const holding = mergeHoldingDefaults({ id: "budget", visibility: "public", gm: { playersCanEditBuildings: true },
    people: { list: [adult, { ...adult, id: "second" }] }, buildings: { list: [{ id: "wood", name: "Wood workshop",
      labor: { version: 2, capacityQd: 36 }, constructionStatus: "built", wageDailyCopper: 12,
      functions: { production: true },
      production: { version: 2, operations: [{ id: "logs", kind: "craft", label: "Древесина", enabled: true, visibility: "public",
        minQd: 0, overtimeAllowed: true, finance: { dailyRateCopper: 12, operatingUpkeepCopper: 0 },
        recipe: { outputs: [{ resourceId: "wood", qty: 1 }], workQdTotal: 1 } }] } }] } });

  assert.equal(normalLaborQdPerTenday(), 18);
  for (let daysOff = 0; daysOff <= 5; daysOff += 1) {
    holding.gm.labor = { daysOffPerTenday: daysOff };
    const budget = 18 - 2 * daysOff;
    assert.equal(normalLaborQdPerTenday(holding), budget);
    assert.deepEqual(workforceCapacity(adult, holding), { normalQd: budget, overtimeQd: budget / 2 });
    assert.deepEqual(residentLaborCapacity(child, budget), { normalQd: budget / 2, overtimeQd: 0 });
    assert.deepEqual(residentLaborCapacity({ ...child, age: 11 }, budget), { normalQd: 0, overtimeQd: 0 });
    const cap = plannedWorkerQd(40, { overtime: true, normalQdPerTenday: budget });
    assert.deepEqual(cap, { normalQd: budget, overtimeQd: budget / 2, totalQd: budget * 1.5 });
    const draft = createWorkforceDraft(holding);
    assert.equal(buildWorkforceModel(holding, draft, service, { isGM: true }).free, budget * 2);
    for (const isGM of [true, false]) {
      const proposal = proposeWorkforceAssignments(holding, draft, service, { isGM, taskKeys: ["wood::craft:logs"], qd: "all" });
      assert.ok(proposal.model.people.every((person) => person.normalQd <= budget));
      assert.equal(proposal.model.normalQd, budget * 2);
      assert.equal(workforceDraftError(holding, proposal.draft, { isGM }), "");
    }
  }
  assert.equal(normalLaborQdPerTenday({ daysOffPerTenday: -1 }), 18);
  assert.equal(normalLaborQdPerTenday({ daysOffPerTenday: 6 }), 8);
  assert.equal(normalLaborQdPerTenday({ daysOffPerTenday: NaN }), 18);

  holding.gm.labor.daysOffPerTenday = 1;
  const next = structuredClone(holding);
  const assignment = { id: "logs", sourceId: "wood", functionId: "craft:logs", normalQd: 17, overtimeQd: 8 };
  next.people.list[0].workAllocations = [assignment];
  assert.equal(validateHoldingWorkAllocations(next).ok, false);
  for (const isGM of [true, false]) assert.match(workforceChangeError(holding, next, { isGM }), /16 QD/);
  assignment.normalQd = 16;
  assert.equal(validateHoldingWorkAllocations(next).ok, true);
  assert.equal(buildingActiveWorkerSummary(next, next.buildings.list[0]).qd, 24);
  const labor = planProductionLabor(next, financePeriodIdentity(next));
  const worker = labor.workers.find((row) => row.id === "adult");
  assert.equal(worker.assignments[0].normalQd, 16);
  assert.equal(worker.assignments[0].overtimeQd, 8);
  assert.equal(calculatePlannedWorkerWage(worker).dueCopper, 192, "Days off reduce budget, not the physical QD wage unit");
  const slots = buildPlannedWorkSlots(worker.assignments, 40);
  assert.equal(slots.size, 24);
  assert.ok([...slots.keys()].every((step) => step < 36), "Ordinary work cannot occupy Shadowday");
  const dailyCare = buildPlannedWorkSlots([{ id: "care", sourceId: "herd", functionId: "livestock:herd", normalQd: 10 }], 40);
  assert.equal(new Set([...dailyCare.keys()].map((step) => Math.floor(step / 4))).size, 10, "Livestock care spans all ten days");

  const savedBefore = JSON.stringify(next);
  assert.deepEqual(daysOffConflictSummary(next, 2).conflicts.map(({ personId, maxNormalQd }) => [personId, maxNormalQd]), [["adult", 14]]);
  assert.equal(JSON.stringify(next), savedBefore, "A days-off preview must not erase saved allocations");
  const data = { holdings: [next], meta: { revision: 5 } };
  const previousSnapshot = tendayDependencySnapshot(data, holding.id);
  const prepared = { holdingId: holding.id, dataRevision: 5, dependencyHash: service._tendayDependencyHash(data, holding.id) };
  assert.equal(service._isPreparedTendayCurrent(prepared, data), true);
  next.gm.labor.daysOffPerTenday = 2;
  assert.notEqual(tendayDependencySnapshot(data, holding.id).normalLaborQdPerTenday, previousSnapshot.normalLaborQdPerTenday);
  assert.equal(service._isPreparedTendayCurrent(prepared, data), false, "Days off invalidate a preview even at the same revision");
  assert.equal(buildingActiveWorkerSummary(next, next.buildings.list[0]).qd, 0);
  const cleared = structuredClone(next);
  cleared.people.list[0].workAllocations = [];
  assert.equal(workforceChangeError(next, cleared, { isGM: false }), "");
  console.log("Labor budget: 18 QD, holding days off, child limits, wages, Shadowday, safe removal and stale previews passed.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  checkLaborBudget();
}
