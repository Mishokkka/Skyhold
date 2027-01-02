import { buildPlannedWorkSlots } from "../data/work-allocations.js";
import { buildProductionWorkSchedule } from "../engines/production/labor.js";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULT_BUILDING_TEMPLATES } from "../data/building-templates.js";
import { mergeHoldingDefaults } from "../data/normalizers.js";
import { getSkyholdWorkflowService } from "../workflows/skyhold-workflow-service.js";
import { workforceCandidate, createWorkforceDraft, buildWorkforceModel, setWorkforceAllocation, reviseWorkforceAssignment, workforceDraftError, proposeWorkforceAssignments, applyWorkforceDraft, proposeWorkforceIdleReview } from "../apps/domains/workforce-planner.js";
import { workforceTaskGroups, workforceBuildingRequirement } from "../apps/domains/workforce-planner-view.js";
import { workforceChangeError } from "../data/workforce-plan.js";
import { buildPlayerPatch, validatePlayerPatch } from "../data/player-write-guard.js";
import { planBuildingLaborWithdrawal } from "../data/labor-mutations.js";
import { buildBuildingLaborWithdrawalCommand, buildWorkforceCommand } from "../data/workforce-socket.js";
import { executeWorkforcePlan } from "../apps/workforce-plan-executor.js";
import { buildingCompositionStatus } from "../engines/workers/building-qualification.js";
import { setPoliticsRuntimeEffects } from "../engines/politics/runtime-effects.js";
import { stepCraftOperation } from "../engines/production/craft.js";
import { livestockProfileForSpecies } from "../data/livestock.js";

const clone = (value) => structuredClone(value);
const template = (id) => clone(DEFAULT_BUILDING_TEMPLATES.find((row) => row.id === id));
const resident = (id) => ({ id, name: id, age: 30, ageGroup: "Вз", race: "Человек", workAssignment: "", workAllocations: [],
  attributes: { strength: 4, agility: 4, wits: 4, empathy: 4 }, visibility: "public" });
function fixture(count = 3) {
  const building = { id: "wood", name: "Лесоповал", status: "built", lifecycle: "active", constructionStatus: "built", condition: "intact",
    labor: { version: 2, capacityQd: 216 }, workersMax: 12, workersMin: 1, wageDailyCopper: 12, functions: { production: true },
    production: { version: 2, operations: [{ id: "logs", kind: "craft", label: "Древесина", enabled: true, visibility: "public", minQd: 0,
      overtimeAllowed: true, finance: { dailyRateCopper: 12, operatingUpkeepCopper: 0 },
      recipe: { outputs: [{ resourceId: "wood", qty: 2 }], workQdTotal: 2 } }] } };
  return mergeHoldingDefaults({ id: "test", name: "Тест", visibility: "public", buildings: { list: [building] }, people: { list: Array.from({ length: count }, (_, index) => resident(`p-${index}`)) }, gm: { playersCanEditBuildings: true } });
}
export function checkEffectiveWorkforce() {
  const service = getSkyholdWorkflowService();
  const owner = fixture();
  const building = owner.buildings.list[0];
  building.workerProfile = { production: {}, optimalSelectors: ["СИЛ"] };
  owner.people.list[2].attributes.strength = 5;
  const line = building.production.operations[0];
  const draft = createWorkforceDraft(owner, service);
  draft.plan.productionGoals = [{ sourceId: "wood", functionId: "craft:logs", preparedUnits: 12 }];
  const proposal = proposeWorkforceAssignments(owner, draft, service, { isGM: true });
  assert.equal(proposal.changes[0].personId, "p-2");
  assert.equal(proposal.model.normalQd, 8);
  const task = proposal.model.taskMap.get("wood::craft:logs");
  assert.deepEqual([task.effectiveQd, task.effectiveRemaining], [12, 0]);
  for (const [kind, enabled, expected] of [["craft", true, 1.5], ["craft", false, 1], ["service", true, 1],
    ["agriculture", true, 1.5], ["agriculture", false, 1], ["livestock", true, 1]]) {
    const operation = { ...line, kind, useWorkerQualification: enabled };
    const target = { ...task, building: { ...building, production: { version: 2, operations: [operation] } }, functionId: `${kind}:logs` };
    const candidate = workforceCandidate(proposal.model, proposal.model.people.find((row) => row.id === "p-2"), target, service);
    assert.deepEqual([candidate.effectiveLabor, candidate.efficiencyText], [expected, `${expected * 100}%`]);
  }
  const zeroOwner = fixture(1);
  zeroOwner.buildings.list[0].workerProfile = {
    modifiers: { types: [], backgrounds: [], traits: [{ match: "слабый", percent: -100 }] }
  };
  zeroOwner.people.list[0].traitsText = "Слабый";
  const zeroDraft = createWorkforceDraft(zeroOwner, service);
  zeroDraft.plan.productionGoals = [{ sourceId: "wood", functionId: "craft:logs", preparedUnits: 12 }];
  const zeroProposal = proposeWorkforceAssignments(zeroOwner, zeroDraft, service, { isGM: true });
  assert.equal(zeroProposal.changes.length, 0, "0%-efficiency worker must not be auto-assigned for effective production goal");
}

export async function checkWorkforcePlanner() {
checkEffectiveWorkforce();
{
  const assignments = [["A", 0, 1], ["B", 8, 3]].map(([sourceId, normalQd, overtimeQd]) =>
    ({ sourceId, functionId: "livestock:herd", scheduleMode: "daily-4qd", normalQd, overtimeQd }));
  const schedule = buildProductionWorkSchedule([{ id: "worker", assignments }]);
  const slots = buildPlannedWorkSlots(assignments);
  assert.equal(slots.get(2).sourceId, "A");
  schedule.forEach((step, index) => {
    const row = slots.get(index);
    assert.deepEqual([...step.keys()], row ? [`${row.sourceId}::${row.functionId}`] : []);
  });
}
for (const budgets of [[[9, 1]], [[9, 1], [6, 3], [4, 2]]]) {
  const workers = budgets.map(([normalQd, overtimeQd], index) => ({ id: String(index),
    assignments: [{ sourceId: "pen", functionId: "livestock:goats", scheduleMode: "daily-4qd", normalQd, overtimeQd }] }));
  const schedule = buildProductionWorkSchedule(workers);
  const coverage = new Map();
  for (const worker of workers) {
    const slots = buildPlannedWorkSlots(worker.assignments, 40, { coverage });
    const steps = schedule.flatMap((day, step) => [...day.values()].some((row) => row.workerIds.has(worker.id)) ? [step] : []);
    assert.deepEqual([...slots.keys()].sort((a, b) => a - b), steps);
    if (worker.id === "0") assert.equal(slots.get(38).overtime, true);
  }
}
const service = getSkyholdWorkflowService();
const holding = fixture(), original = JSON.stringify(holding), draft = createWorkforceDraft(holding, service);
let model = buildWorkforceModel(holding, draft, service, { isGM: true });
const task = model.taskMap.get("wood::craft:logs");
assert.ok(task?.assignable);
assert.equal(model.free, 54);
assert.equal(task.need, 0, "capacity must not become required work");
assert.equal(proposeWorkforceAssignments(holding, draft, service, { isGM: true }).changes.length, 0);
const optionalTaskProposal = proposeWorkforceAssignments(holding, draft, service, { isGM: true, taskKeys: [task.key] });
assert.equal(optionalTaskProposal.changes.length, 0, "selecting an optional task must not turn minimum staffing into demand");
assert.ok(optionalTaskProposal.skipped.some((reason) => reason.includes("цель")));
assert.equal(JSON.stringify(holding), original, "reading and preview must be pure");

// Explicit selection may close an operational minimum; the global helper never opens optional buildings.
for (const isGM of [true, false]) {
  const operating = fixture();
  operating.buildings.list[0].activation = { minOperationalQd: 12, minWorkers: 0, anyWorkingFunction: true };
  const operatingDraft = createWorkforceDraft(operating, service);
  assert.equal(proposeWorkforceAssignments(operating, operatingDraft, service, { isGM }).changes.length, 0);
  const filled = proposeWorkforceAssignments(operating, operatingDraft, service, { isGM, taskKeys: [task.key], useBuildingMinimum: true });
  assert.equal(filled.model.normalQd, 12);
  assert.equal(filled.draft.plan.productionGoals.length, 0, "temporary minimum selection must not invent a persistent production goal");
  assert.equal(workforceDraftError(operating, filled.draft, { isGM }), "");
  const covered = proposeWorkforceAssignments(operating, filled.draft, service, { isGM, taskKeys: [task.key], useBuildingMinimum: true });
  assert.equal(covered.changes.length, 0);
  assert.ok(covered.skipped.some(reason => reason.includes("уже обеспечены")));
  assert.equal(operatingDraft.edited.length, 0, "proposal leaves the user's draft untouched");
}
{
  const operating = fixture();
  const building = operating.buildings.list[0];
  const operation = (id, minQd) => ({ id, kind: "service", label: id, minQd, enabled: true, finance: { dailyRateCopper: 12 } });
  building.production.operations = [operation("main", 12), operation("side", 4)];
  delete building.activation;
  operating.people.list[0].workAllocations = [{ id: "side-row", sourceId: building.id, functionId: "service:side", normalQd: 6, overtimeQd: 0 }];
  const initial = createWorkforceDraft(operating, service);
  for (const isGM of [true, false]) {
    const model = buildWorkforceModel(operating, initial, service, { isGM });
    const requirement = workforceBuildingRequirement(building, model.tasks);
    assert.deepEqual([requirement.minQd, requirement.qd, requirement.scopeLabel], [12, 0, "main"],
      "labor in the sibling operation does not count towards the building card threshold");
    const filled = proposeWorkforceAssignments(operating, initial, service, { isGM, taskKeys: ["wood::service:main"], useBuildingMinimum: true });
    assert.equal(filled.model.taskMap.get("wood::service:main").totalQd, 12);
    const covered = proposeWorkforceAssignments(operating, initial, service, { isGM, taskKeys: ["wood::service:side"], useBuildingMinimum: true });
    assert.equal(covered.changes.length, 0);
    assert.ok(covered.skipped.some((reason) => reason.includes("уже обеспечены")), "the already staffed sibling uses its own 4 QD threshold");
  }
}
const occupied = fixture(2); occupied.buildings.list.push({ ...clone(occupied.buildings.list[0]), id: "other" });
const occupiedDraft = createWorkforceDraft(occupied, service);
for (const p of occupied.people.list) setWorkforceAllocation(occupiedDraft, p.id, { ...task, sourceId: "other", key: "other::craft:logs" }, 18);
occupiedDraft.plan.productionGoals = [{ sourceId: "wood", functionId: "craft:logs", preparedUnits: 20 }];
const occupiedProposal = proposeWorkforceAssignments(occupied, occupiedDraft, service, { isGM: true });
assert.equal(occupiedProposal.changes.length, 0);
assert.deepEqual(occupiedProposal.draft.allocations, occupiedDraft.allocations, "automatic fill cannot steal occupied time");
assert.ok(occupiedProposal.skipped.some(reason => reason.includes("обычные QD заняты")));
draft.plan.productionGoals.push({ sourceId: "wood", functionId: "craft:logs", preparedUnits: 24 });
const proposal = proposeWorkforceAssignments(holding, draft, service, { isGM: true });
assert.equal(proposal.model.taskMap.get(task.key).normalQd, 24);
assert.equal(proposal.model.free, 30);
assert.equal(proposal.model.wage, 144, "quote uses 12 MM/day at two QD/day");
assert.equal(workforceDraftError(holding, proposal.draft, { isGM: true }), "");
const unpaid = fixture(); unpaid.buildings.list[0].wageDailyCopper = 0; unpaid.buildings.list[0].production.operations[0].finance.dailyRateCopper = 0;
const unpaidDraft = createWorkforceDraft(unpaid, service); unpaidDraft.plan.productionGoals = clone(draft.plan.productionGoals);
assert.equal(proposeWorkforceAssignments(unpaid, unpaidDraft, service, { isGM: true }).changes.length, 0, "a zero rate is not implicit volunteering");
assert.ok(proposeWorkforceAssignments(unpaid, unpaidDraft, service, { isGM: true }).skipped.some(reason => reason.includes("Нужна ставка")), "explain missing pay, not only an unavailable minimum team");
unpaid.people.list[0].volunteerLabor = true; unpaid.people.list[0].volunteerReason = "Спасён поселением";
const volunteerProposal = proposeWorkforceAssignments(unpaid, createWorkforceDraft(unpaid, service), service, { isGM: true, taskKeys: [task.key], personIds: ["p-0"], qd: 10 });
assert.equal(volunteerProposal.changes.length, 1); assert.equal(volunteerProposal.model.wage, 0);
assert.equal(applyWorkforceDraft(clone(unpaid), volunteerProposal.draft).people.list[0].volunteerReason, "Спасён поселением");
const next = applyWorkforceDraft(clone(holding), proposal.draft);
assert.deepEqual(mergeHoldingDefaults(next).workforcePlan, proposal.draft.plan, "safe loading preserves new metadata");
const beforeData = { holdings: [holding], meta: { revision: 7 } }, nextData = { holdings: [next], meta: { revision: 7 } };
assert.equal(validatePlayerPatch(beforeData, buildPlayerPatch(beforeData, nextData)).ok, false,
  "workforcePlan changes must go through the dedicated workforce command channel, not generic playerDataPatch");
const allocationsOnly = clone(next);
allocationsOnly.workforcePlan = clone(holding.workforcePlan);
assert.equal(validatePlayerPatch(beforeData, buildPlayerPatch(beforeData, { holdings: [allocationsOnly], meta: { revision: 7 } })).ok, true,
  "direct allocation edits still save through buildings permission");
const over = clone(proposal.draft);
over.allocations["p-0"][0].normalQd = 19;
assert.ok(workforceDraftError(holding, over, { isGM: true }));
const locked = clone(proposal.draft);
locked.plan.locks.push({ personId: "p-0", sourceId: task.sourceId, functionId: task.functionId });
assert.throws(() => setWorkforceAllocation(locked, "p-0", task, 1), /закрепление/);
const clearedGoal = clone(proposal.draft); clearedGoal.plan.productionGoals = [];
assert.deepEqual(clearedGoal.allocations, proposal.draft.allocations);
const hidden = clone(holding); hidden.people.list[0].visibility = "gm"; hidden.buildings.list[0].visibility = "gm";
const hiddenModel = buildWorkforceModel(hidden, createWorkforceDraft(hidden, service), service);
assert.equal(hiddenModel.people.length, 2); assert.ok(!hiddenModel.taskMap.has(task.key));
assert.ok(workforceChangeError(hidden, applyWorkforceDraft(clone(hidden), proposal.draft)));
const reserve = fixture(); reserve.people.list[0].workAssignment = "soldier"; reserve.people.list[1].injuredDays = 3;
model = buildWorkforceModel(reserve, createWorkforceDraft(reserve, service), service, { isGM: true });
assert.equal(model.free, 18, "unavailable people cannot create a free budget");
const ledCrew = fixture();
ledCrew.constructionCrews = [{ id: "crew", name: "Каменщики", memberIds: [], leaderId: "p-0" }];
ledCrew.people.list[0].workAssignment = "construction-leader:crew";
model = buildWorkforceModel(ledCrew, createWorkforceDraft(ledCrew, service), service, { isGM: true });
assert.equal(model.people.find(row => row.id === "p-0").free, 0, "construction leadership must reserve the worker in the planner");
assert.ok(model.people.find(row => row.id === "p-0").unavailable);
assert.equal(model.free, 36);
const moving = fixture();
moving.buildings.list.push({ ...clone(moving.buildings.list[0]), id: "quarry", name: "Каменоломня" });
moving.people.list[0].workAllocations = [{ id: "mv-0", sourceId: "wood", functionId: "craft:logs", normalQd: 18, overtimeQd: 2 }];
const movingDraft = createWorkforceDraft(moving, service), movingSnapshot = JSON.stringify(movingDraft);
const transfer = { personId: "p-0", fromKey: "wood::craft:logs", targetKey: "quarry::craft:logs", normalQd: 8, isGM: true };
const moved = reviseWorkforceAssignment(moving, movingDraft, service, transfer);
assert.equal(JSON.stringify(movingDraft), movingSnapshot, "a transfer is an isolated atomic draft change");
assert.deepEqual(moved.allocations["p-0"].map(row => row.normalQd), [10, 8]);
assert.equal(workforceDraftError(moving, moved, { isGM: true }), "");
const movedAll = reviseWorkforceAssignment(moving, movingDraft, service, { ...transfer, normalQd: 18, overtimeQd: movingDraft.allocations["p-0"][0].overtimeQd });
assert.equal(movedAll.allocations["p-0"].length, 1);
assert.equal(movedAll.allocations["p-0"][0].sourceId, "quarry", "a full transfer must not retain a stale busy state");
const released = clone(movingDraft);
setWorkforceAllocation(released, "p-0", { sourceId: "wood", functionId: "craft:logs", key: "wood::craft:logs" }, 0);
const releasedPerson = buildWorkforceModel(moving, released, service, { isGM: true }).people.find(row => row.id === "p-0");
assert.equal(releasedPerson.unavailable, ""); assert.equal(releasedPerson.free, 18, "removing an assignment frees time immediately");
const freshAssignment = reviseWorkforceAssignment(moving, released, service, { ...transfer, fromKey: "", add: true, normalQd: 6 });
assert.equal(freshAssignment.allocations["p-0"][0].normalQd, 6);
assert.throws(() => reviseWorkforceAssignment(moving, movingDraft, service, { ...transfer, normalQd: 19 }), /не хватает/);
assert.throws(() => reviseWorkforceAssignment(moving, movingDraft, service, { ...transfer, targetKey: transfer.fromKey }), /другую/);
const fixed = clone(movingDraft); fixed.plan.locks.push({ personId: "p-0", sourceId: "wood", functionId: "craft:logs" });
assert.throws(() => reviseWorkforceAssignment(moving, fixed, service, transfer), /закрепление/);
const fixedTarget = clone(moved); fixedTarget.plan.locks.push({ personId: "p-0", sourceId: "quarry", functionId: "craft:logs" });
assert.throws(() => reviseWorkforceAssignment(moving, fixedTarget, service, transfer), /закреплено/);
const noOvertimeDestination = clone(moving); noOvertimeDestination.buildings.list[1].production.operations[0].overtimeAllowed = false;
assert.throws(() => reviseWorkforceAssignment(noOvertimeDestination, movingDraft, service, { ...transfer, normalQd: 0, overtimeQd: 1 }), /Эта функция не разрешает переработку/);
const departed = clone(moving); departed.people.list[0].shipAssignment = { shipId: "away", away: true };
assert.throws(() => reviseWorkforceAssignment(moving, movingDraft, service, { ...transfer, presenceHolding: departed }), /недоступен/);
const fullDestination = clone(moving); fullDestination.buildings.list[1].labor.capacityQd = 18;
fullDestination.people.list[1].workAllocations = [{ id: "q-1", sourceId: "quarry", functionId: "craft:logs", normalQd: 18, overtimeQd: 0 }];
assert.throws(() => reviseWorkforceAssignment(fullDestination, createWorkforceDraft(fullDestination, service), service, transfer), /предел|мест|QD/i);
const privateDestination = clone(moving); privateDestination.buildings.list[1].visibility = "gm";
assert.throws(() => reviseWorkforceAssignment(privateDestination, movingDraft, service, { ...transfer, isGM: false }), /недоступна/);
assert.equal(JSON.stringify(movingDraft), movingSnapshot, "rejected transfers must not remove the original assignment");
assert.equal(validatePlayerPatch({ holdings: [moving], meta: { revision: 1 } }, buildPlayerPatch(
  { holdings: [moving], meta: { revision: 1 } }, { holdings: [applyWorkforceDraft(clone(moving), moved)], meta: { revision: 1 } })).ok, true,
"a transfer remains one permitted player patch");

const minBuilding = { workersMin: 0, functions: { culture: true, production: true }, activation: { minOperationalQd: 36, anyWorkingFunction: true } };
const minTasks = [
  { kind: "culture", functionId: "culture", functionName: "Услуги", assignable: true, normalQd: 10, assignments: [{ personId: "a" }] },
  { kind: "production", functionId: "production:meal", functionName: "Кухня", assignable: true, normalQd: 21, overtimeQd: 5, assignments: [{ personId: "a" }, { personId: "b" }] }
];
assert.deepEqual([workforceBuildingRequirement(minBuilding, minTasks).qd, workforceBuildingRequirement(minBuilding, minTasks).workers], [36, 2],
  "building minimum counts each QD and worker once");
const scopedMinimum = workforceBuildingRequirement({ ...minBuilding, activation: { minOperationalQd: 36 } }, minTasks);
assert.equal(scopedMinimum.qd, 10, "another function cannot satisfy a function-specific minimum");
assert.equal(scopedMinimum.gap, 26);
assert.equal(workforceBuildingRequirement({ workersMin: 0, workersMax: 12 }, []).minQd, 0, "capacity never invents a mandatory QD obligation");
const multi = fixture(); multi.buildings.list[0].production.operations.push({ ...clone(multi.buildings.list[0].production.operations[0]), id: "planks", label: "Доски" });
const multiModel = buildWorkforceModel(multi, createWorkforceDraft(multi, service), service, { isGM: true });
const groups = workforceTaskGroups(multiModel);
assert.equal(groups.filter(group => group.id === "wood").length, 1);
assert.equal(groups.find(group => group.id === "wood").taskCount, 2);
const filteredGroups = workforceTaskGroups(multiModel, multiModel.tasks.filter(row => row.functionId === "craft:planks"));
assert.equal(filteredGroups.length, 1); assert.equal(filteredGroups[0].tasks.length, 1);
assert.equal(filteredGroups[0].taskCount, 2, "search narrows children without duplicating or splitting the building");
const crossLineDraft = createWorkforceDraft(multi, service);
crossLineDraft.plan.productionGoals.push({ sourceId: "wood", functionId: "craft:logs", preparedUnits: 4 });
setWorkforceAllocation(crossLineDraft, "p-0", { sourceId: "wood", functionId: "craft:planks", key: "wood::craft:planks" }, 4);
const crossLineGroup = workforceTaskGroups(buildWorkforceModel(multi, crossLineDraft, service, { isGM: true })).find(group => group.id === "wood");
assert.equal(crossLineGroup.normalQd, 4);
assert.match(crossLineGroup.preparationText, /4 ЕД/);
assert.equal(crossLineGroup.tasks.find(t => t.functionId === "craft:logs").normalQd, 0, "work on another line must not count toward a sibling line's production goal");
const presence = fixture(6), presenceBaseline = clone(presence);
presence.people.list[0].dead = true;
presence.people.list[1].shipAssignment = { shipId: "voyager", away: true };
presence.people.list[2].injuredDays = 3;
presence.special.ships.list = [{ id: "docked", crewResidentIds: ["p-3", "p-4"], location: { kind: "home" } }];
presence.people.list[3].shipAssignment = { shipId: "docked", away: false };
presence.people.list[4].shipAssignment = { shipId: "docked", away: false, shoreDuty: true };
const presenceOriginal = JSON.stringify(presence), presenceDraft = createWorkforceDraft(presence, service);
for (const isGM of [true, false]) {
  const presenceModel = buildWorkforceModel(presence, presenceDraft, service, { isGM });
  assert.deepEqual(presenceModel.people.map((person) => person.id), ["p-2", "p-4", "p-5"], "only living settlement residents appear, including injured residents and crew on shore duty");
  assert.equal(presenceModel.free, 36);
  const staleDraft = createWorkforceDraft(presenceBaseline, service);
  staleDraft.plan.productionGoals = [{ sourceId: "wood", functionId: "craft:logs", preparedUnits: 18 }];
  const liveOptions = { isGM, presenceHolding: presence };
  assert.deepEqual(buildWorkforceModel(presenceBaseline, staleDraft, service, liveOptions).people.map((person) => person.id), ["p-2", "p-4", "p-5"], "a stale draft cannot restore dead or absent people");
  const staleProposal = proposeWorkforceAssignments(presenceBaseline, staleDraft, service, { ...liveOptions,
    taskKeys: [task.key], personIds: ["p-0", "p-1", "p-3", "p-5"], qd: 4 });
  assert.deepEqual(staleProposal.changes.map((change) => change.personId), ["p-5"], "even an old bulk selection cannot assign dead or absent residents");
}
assert.equal(JSON.stringify(presence), presenceOriginal, "excluding absent residents does not rewrite world data");
presence.people.list[1].shipAssignment.away = false;
assert.ok(buildWorkforceModel(presence, presenceDraft, service).people.some((person) => person.id === "p-1"), "a returned resident becomes available again");
const children = fixture(); children.people.list[0].ageGroup = "Ре"; children.people.list[0].age = 12;
const childDraft = createWorkforceDraft(children, service);
assert.equal(buildWorkforceModel(children, childDraft, service, { isGM: true }).free, 45);
setWorkforceAllocation(childDraft, "p-0", task, 10);
assert.ok(workforceDraftError(children, childDraft, { isGM: true }), "working child's normal cap is 9 QD");
const overrideHolding = fixture();
overrideHolding.people.list[0].workAllocations = [{ id: "ov-0", sourceId: "wood", functionId: "craft:logs", normalQd: 18, overtimeQd: 0 }];
overrideHolding.buildings.list[0].workerAdmissionOverrideIds = ["p-0"];
const overrideDraft = createWorkforceDraft(overrideHolding, service);
setWorkforceAllocation(overrideDraft, "p-0", task, 12, 0);
const overrideApplied = applyWorkforceDraft(clone(overrideHolding), overrideDraft);
assert.deepEqual(overrideApplied.buildings.list[0].workerAdmissionOverrideIds, ["p-0"], "draft apply preserves GM exceptions");

const large = fixture(200); large.buildings.list[0].labor.capacityQd = 3600;
const largeDraft = createWorkforceDraft(large, service), start = performance.now();
for (const person of large.people.list) setWorkforceAllocation(largeDraft, person.id, task, 9);
const largeModel = buildWorkforceModel(large, largeDraft, service, { isGM: true });
assert.equal(largeModel.free, 1800); assert.equal(largeModel.normalQd, 1800);
const largeBefore = { holdings: [large], meta: { revision: 1 } }, largeAfter = { holdings: [applyWorkforceDraft(clone(large), largeDraft)], meta: { revision: 1 } };
const largePatch = buildPlayerPatch(largeBefore, largeAfter);
assert.ok(largePatch.changes.length >= 200);
assert.equal(validatePlayerPatch(largeBefore, largePatch).ok, true, "200-resident plan must remain one atomic patch");
console.log(`Workforce model + player patch for 200 residents: ${Math.round(performance.now() - start)} ms.`);
const bulkStart = performance.now();
const largeBulk = proposeWorkforceAssignments(large, createWorkforceDraft(large, service), service, {
  isGM: true, taskKeys: [task.key], personIds: large.people.list.map((row) => row.id), qd: 4
});
assert.equal(largeBulk.changes.length, 200); assert.equal(largeBulk.model.normalQd, 800);
console.log(`Bulk preview for 200 residents: ${Math.round(performance.now() - bulkStart)} ms.`);
const capHolding = fixture(20); capHolding.buildings.list[0].labor.capacityQd = 12;
const capDraft = createWorkforceDraft(capHolding, service);
const capBulk = proposeWorkforceAssignments(capHolding, capDraft, service, { isGM: true, taskKeys: [task.key], personIds: capHolding.people.list.map((row) => row.id), qd: 1 });
for (const isGM of [true, false]) {
  const full = buildWorkforceModel(capHolding, capBulk.draft, service, { isGM });
  assert.equal(full.taskMap.get(task.key).capacityMessage, "Достигнут лимит здания: 12/12 QD");
}
assert.equal(capBulk.changes.length, 12); assert.equal(capBulk.skipped.length, 8, "bulk respects building capacityQd");
assert.throws(() => proposeWorkforceAssignments(holding, draft, service, { qd: -2 }), /от 1 до 18/);

const herd = fixture();
herd.buildings.list = [{ ...template("pasture"), id: "cows", templateId: "pasture", lifecycle: "active", constructionStatus: "built", condition: "intact" }];
const emptyHerdModel = buildWorkforceModel(herd, createWorkforceDraft(herd, service), service, { isGM: true });
assert.equal(emptyHerdModel.taskMap.get("cows::livestock:herd").need, 0);
herd.buildings.list[0].production.operations[0].herd.adults = 2;
let herdDraft = createWorkforceDraft(herd, service);
let herdModel = buildWorkforceModel(herd, herdDraft, service, { isGM: true });
let herdTask = herdModel.taskMap.get("cows::livestock:herd");
assert.equal(herdTask.need, 0, "Daily care specifies productive work, not an unqualified physical-time requirement");
assert.equal(herdTask.effectiveNeed, 10);
assert.equal(workforceTaskGroups(herdModel).find(group => group.id === "cows").remaining, 10);
const careProposal = proposeWorkforceAssignments(herd, herdDraft, service, { isGM: true });
assert.equal(careProposal.model.taskMap.get(herdTask.key).missedDays, 0);
assert.equal(careProposal.model.normalQd, 10, "care uses one QD each calendar day of the tenday");
setWorkforceAllocation(herdDraft, "p-0", herdTask, 5); setWorkforceAllocation(herdDraft, "p-1", herdTask, 5);
herdModel = buildWorkforceModel(herd, herdDraft, service, { isGM: true });
assert.equal(herdModel.taskMap.get(herdTask.key).missedDays, 0, "two workers coordinate daily care across the tenday");
assert.equal(herdModel.taskMap.get(herdTask.key).careGap, 0);
assert.deepEqual(herdModel.taskMap.get(herdTask.key).daily, Array(10).fill(1));
assert.equal(proposeWorkforceAssignments(herd, herdDraft, service, { isGM: true }).model.taskMap.get(herdTask.key).missedDays, 0);

{
  const field = fixture(1);
  const crop = field.buildings.list[0].production.operations[0];
  Object.assign(crop, { kind: "agriculture", phase: "growing", phaseProgressQd: 1, cropId: "grain",
    crops: [{ id: "grain", growingQd: 40, harvestWorkQd: 2 }] });
  const plan = createWorkforceDraft(field, service);
  const options = { isGM: true };
  const harvest = buildWorkforceModel(field, plan, service, options).taskMap.get("wood::agriculture:logs");
  assert.equal(harvest.effectiveStartStep, 39);
  assert.equal(proposeWorkforceAssignments(field, plan, service, { ...options, taskKeys: [harvest.key] }).changes.length, 0);
  setWorkforceAllocation(plan, "p-0", harvest, 18);
  const earlyHarvest = buildWorkforceModel(field, plan, service, options);
  assert.equal(earlyHarvest.taskMap.get(harvest.key).effectiveRemaining, 2);
  assert.equal(earlyHarvest.chosenGap, 2, "time assigned before ripening cannot close the harvest goal");
  assert.equal(workforceTaskGroups(earlyHarvest).find(group => group.id === "wood").remaining, 2);

  // CodeRabbit PR #50: growing field preserves building minimum (effectGap) and required specialist composition (coreIds).
  const minField = fixture(2);
  minField.buildings.list[0].activation = { minOperationalQd: 12, anyWorkingFunction: true };
  Object.assign(minField.buildings.list[0].production.operations[0], { kind: "agriculture", phase: "growing", phaseProgressQd: 39, cropId: "grain",
    crops: [{ id: "grain", growingQd: 40, harvestWorkQd: 2 }] });
  const minDraft = createWorkforceDraft(minField, service);
  const minProposal = proposeWorkforceAssignments(minField, minDraft, service, { ...options, taskKeys: [harvest.key], useBuildingMinimum: true });
  assert.equal(minProposal.model.taskMap.get(harvest.key).normalQd, 12, "growing harvest must not drop explicit building minimum");

  const teamField = fixture(2);
  teamField.people.list[0].background = "Жнец";
  teamField.people.list[1].background = "Агроном";
  teamField.buildings.list[0].workerProfile = { version: 1, composition: [{ count: 1, backgrounds: ["Жнец"] }, { count: 1, backgrounds: ["Агроном"] }] };
  Object.assign(teamField.buildings.list[0].production.operations[0], { kind: "agriculture", phase: "growing", phaseProgressQd: 39, cropId: "grain",
    crops: [{ id: "grain", growingQd: 40, harvestWorkQd: 2 }] });
  const teamDraft = createWorkforceDraft(teamField, service);
  const teamProposal = proposeWorkforceAssignments(teamField, teamDraft, service, { ...options, taskKeys: [harvest.key] });
  assert.deepEqual(teamProposal.model.taskMap.get(harvest.key).assignments.map((row) => row.personId).sort(), ["p-0", "p-1"],
    "growing harvest must still assign all required specialists after harvest need is covered");
}

const waiting = fixture();
const op = waiting.buildings.list[0].production.operations[0];
Object.assign(op, { drainOnly: true, activeBatches: [{ batchId: "batch-1", startedAtQd: 0, workQdDone: 2, finishedAtQd: 0,
  recipeSnapshot: { outputs: [{ resourceId: "wood", qty: 2 }], workQdTotal: 2, agingQd: 80, shelfLifeQd: null, inputs: [], fuel: [] },
  inputReceipt: { refundableInputs: [], fuelConsumedOnStart: [] } }] });
const waitingDraft = createWorkforceDraft(waiting, service); setWorkforceAllocation(waitingDraft, "p-0", task, 10);
const waitingModel = buildWorkforceModel(waiting, waitingDraft, service, { isGM: true });
assert.equal(waitingModel.taskMap.get(task.key).idle, true, "drainOnly operation with only aging batch has no craft work");
const idleReview = proposeWorkforceIdleReview(waiting, waitingDraft, service, { isGM: true });
assert.equal(idleReview.model.normalQd, 0); assert.equal(waitingDraft.allocations["p-0"][0].normalQd, 10);
waitingDraft.plan.locks.push({ personId: "p-0", sourceId: task.sourceId, functionId: task.functionId });
assert.equal(proposeWorkforceIdleReview(waiting, waitingDraft, service, { isGM: true }).changes.length, 0);
const preparing = fixture();
preparing.buildings.list[0].production.operations[0].activeBatches = [{ batchId: "batch-open", startedAtQd: 0, workQdDone: 1, finishedAtQd: null,
  recipeSnapshot: { outputs: [{ resourceId: "wood", qty: 2 }], workQdTotal: 2, agingQd: 120, shelfLifeQd: null, inputs: [], fuel: [] },
  inputReceipt: { refundableInputs: [], fuelConsumedOnStart: [] } }];
assert.equal(buildWorkforceModel(preparing, createWorkforceDraft(preparing, service), service, { isGM: true }).taskMap.get(task.key).effectiveNeed, 1, "remaining preparation comes from the funded open batch");
const farm = fixture(); farm.buildings.list = [{ ...template("grain-field"), id: "field", templateId: "grain-field", lifecycle: "active", condition: "intact", constructionStatus: "built" }];
Object.assign(farm.buildings.list[0].production.operations[0], { phase: "sowing", cropId: "grain", phaseProgressQd: 8 });
const springService = Object.create(service); springService._agricultureCalendarContext = () => ({ seasonId: "spring", seasonKey: "2026:spring" });
const farmTask = buildWorkforceModel(farm, createWorkforceDraft(farm, springService), springService, { isGM: true }).taskMap.get("field::agriculture:field");
assert.equal(farmTask.effectiveNeed, 16, "24-QD sowing stage preserves 8 QD already done");

const noInputs = fixture(); noInputs.buildings.list[0].production.operations[0].recipe.inputs = [{ resourceId: "grain", qty: 10 }];
const noInputDraft = createWorkforceDraft(noInputs, service); noInputDraft.plan.productionGoals = clone(draft.plan.productionGoals);
assert.equal(proposeWorkforceAssignments(noInputs, noInputDraft, service, { isGM: true }).changes.length, 0, "helper cannot presume absent inputs");
const specialist = fixture(); specialist.buildings.list[0].workerProfile = { composition: [{ count: 1, group: "МЕДИЦИНА" }] };
specialist.people.list[2].background = "Лекарь";
const specialistDraft = createWorkforceDraft(specialist, service); specialistDraft.plan.productionGoals = [{ sourceId: "wood", functionId: "craft:logs", preparedUnits: 24 }];
const specialistProposal = proposeWorkforceAssignments(specialist, specialistDraft, service, { isGM: true });
assert.equal(specialistProposal.changes[0].personId, "p-2", "required specialists come before generic cheap labor");
assert.equal(specialistProposal.changes.length, 2);
specialist.people.list[2].background = "";
assert.equal(proposeWorkforceAssignments(specialist, specialistDraft, service, { isGM: true }).changes.length, 0, "helper explains missing team instead of funding unusable work");
const overlapping = { workerProfile: { composition: [{ count: 1, backgrounds: ["А", "Б"] }, { count: 1, backgrounds: ["А"] }] } };
assert.equal(buildingCompositionStatus(overlapping, [{ id: "a", background: "А" }, { id: "b", background: "Б" }]).met, true, "matching must reassign a versatile person when necessary");
assert.equal(buildingCompositionStatus(overlapping, [{ id: "a", background: "А" }]).met, false, "one person cannot fill two mandatory slots");
const missingSpecialist = { workerProfile: { composition: [{ count: 5, backgrounds: ["А"] }, { count: 1, backgrounds: ["Б"] }] } };
assert.equal(buildingCompositionStatus(missingSpecialist, Array.from({ length: 200 }, (_, index) => ({ id: String(index), background: "А" }))).met, false);

const disabled = fixture(); disabled.buildings.list[0].production.operations[0].enabled = false;
assert.equal(buildWorkforceModel(disabled, createWorkforceDraft(disabled, service), service, { isGM: true }).taskMap.get(task.key)?.assignable, false);
for (const id of ["lazaret", "hospital"]) {
  const medical = fixture(); medical.buildings.list = [{ ...template(id), id, lifecycle: "active", condition: "intact", constructionStatus: "built" }];
  const medicalModel = buildWorkforceModel(medical, createWorkforceDraft(medical, service), service, { isGM: true });
  assert.ok(!medicalModel.taskMap.has(`${id}::culture`)); assert.ok(medicalModel.taskMap.has(`${id}::service:care`));
}

// 3C-3: hidden GM operation inside a public building is hidden from players and preserved on player apply.
{
  const mixed = fixture(2);
  mixed.buildings.list[0].production.operations.push({
    id: "secret-logs", kind: "craft", label: "Тайная вырубка", enabled: true, visibility: "gm", minQd: 0,
    finance: { dailyRateCopper: 20, operatingUpkeepCopper: 0 }, recipe: { outputs: [{ resourceId: "rare-wood", qty: 1 }], workQdTotal: 2 }
  });
  mixed.people.list[0].workAllocations = [
    { id: "pub-1", sourceId: "wood", functionId: "craft:logs", normalQd: 4, overtimeQd: 0 },
    { id: "sec-1", sourceId: "wood", functionId: "craft:secret-logs", normalQd: 6, overtimeQd: 0 }
  ];
  const gmMixed = buildWorkforceModel(mixed, createWorkforceDraft(mixed, service), service, { isGM: true });
  const playerDraft = createWorkforceDraft(mixed, service);
  const playerMixed = buildWorkforceModel(mixed, playerDraft, service, { isGM: false });
  assert.equal(gmMixed.taskMap.has("wood::craft:secret-logs"), true);
  assert.equal(playerMixed.taskMap.has("wood::craft:secret-logs"), false, "player model hides GM operation inside public building");
  setWorkforceAllocation(playerDraft, "p-0", task, 8);
  const applied = applyWorkforceDraft(clone(mixed), playerDraft, { isGM: false });
  assert.ok(applied.people.list[0].workAllocations.some((row) => row.functionId === "craft:secret-logs" && row.normalQd === 6),
    "player apply preserves hidden GM operation allocation inside public building");
}

// All templates must produce a model without making optional capacity mandatory.
for (const row of DEFAULT_BUILDING_TEMPLATES) {
  const catalogHolding = fixture();
  catalogHolding.buildings.list = [{ ...clone(row), id: row.id, templateId: row.id, lifecycle: "active", condition: "intact", constructionStatus: "built" }];
  const catalogModel = buildWorkforceModel(catalogHolding, createWorkforceDraft(catalogHolding, service), service, { isGM: true });
  for (const entry of catalogModel.tasks.filter((entry) => entry.kind === "production")) assert.equal(entry.need, 0, `${row.id}: empty production is optional`);
}
assert.ok(template("inn"));

let data = clone(beforeData), commits = 0;
const store = { skipTransaction: (result) => ({ skip: true, result }), updateHolding: async (_id, mutate) => {
  const proposed = clone(data), result = mutate(proposed.holdings[0], proposed);
  if (result?.skip) return result.result;
  data = proposed; data.meta.revision += 1; commits += 1; return result;
} };
const priorGame = globalThis.game;
const usersMap = new Map([["gm", { id: "gm", isGM: true }], ["player", { id: "player", isGM: false }]]);
globalThis.game = { users: { get: (id) => usersMap.get(id) } };
try {
  const initialDraft = createWorkforceDraft(holding, service);
  const command = buildWorkforceCommand({
    operationId: "save-1", holdingId: "test", expectedRevision: 7,
    draft: proposal.draft, initial: initialDraft, holding, isGM: true
  });
  const saved = await executeWorkforcePlan(command, { store, senderId: "player" });
  assert.equal(saved.ok, true, "player with buildings permission saves workforce plan via executeWorkforcePlan");
  const replayed = await executeWorkforcePlan(command, { store, senderId: "player" });
  assert.equal(replayed.ok, true);
  assert.equal(commits, 1);
  await assert.rejects(executeWorkforcePlan({ ...command, operationId: "save-2" }, { store, senderId: "gm" }), (err) => err?.code === "conflict");
  data.holdings[0].gm.playersCanEditBuildings = false;
  await assert.rejects(executeWorkforcePlan({ ...command, operationId: "save-3", expectedRevision: 8 }, { store, senderId: "player" }),
    (err) => err?.code === "forbidden", "player without buildings permission must be rejected");

  // M1: Saving one active planner edit must preserve untouched zero-QD draft rows (with or without explicit IDs).
  // M2: Player planner save removing the last allocation at a building must preserve GM-owned admission overrides,
  //     while GM planner save still cleans them up.
  {
    const m12Holding = fixture(2);
    m12Holding.id = "m12";
    m12Holding.gm.playersCanEditBuildings = true;
    m12Holding.buildings.list[0].workerAdmissionOverrideIds = ["p-0", "p-1"];
    m12Holding.buildings.list.push({
      ...clone(m12Holding.buildings.list[0]),
      id: "inn",
      name: "Таверна",
      workerAdmissionOverrideIds: [],
      functions: { culture: true, production: false },
      production: { version: 2, operations: [] }
    });
    m12Holding.people.list[0].workAllocations = [
      { id: "active-wood", sourceType: "building", sourceId: "wood", functionId: "craft:logs", normalQd: 4, overtimeQd: 0 },
      { id: "draft-keep-id", sourceType: "building", sourceId: "inn", functionId: "culture", normalQd: 0, overtimeQd: 0 },
      { sourceType: "building", sourceId: "wood", functionId: "craft:other", normalQd: 0, overtimeQd: 0 }
    ];
    m12Holding.people.list[1].workAllocations = [
      { id: "active-p1", sourceType: "building", sourceId: "wood", functionId: "craft:logs", normalQd: 4, overtimeQd: 0 }
    ];
    let m12Data = { meta: { revision: 1 }, holdings: [m12Holding] };
    const m12Store = {
      skipTransaction: (result) => ({ skip: true, result }),
      updateHolding: async (_id, mutate) => {
        const proposed = clone(m12Data);
        const result = mutate(proposed.holdings[0], proposed);
        if (result?.skip) return result.result;
        m12Data = proposed;
        m12Data.meta.revision += 1;
        return result;
      }
    };
    const beforeM1 = createWorkforceDraft(m12Data.holdings[0], service);
    const afterM1 = clone(beforeM1);
    const innTask = buildWorkforceModel(m12Data.holdings[0], afterM1, service, { isGM: false }).taskMap.get("inn::culture");
    setWorkforceAllocation(afterM1, "p-0", task, 0);
    setWorkforceAllocation(afterM1, "p-0", innTask, 2);
    // Keep one zero-QD draft on wood::production:other while activating inn::culture and removing wood::production:logs
    const m1PlayerCmd = buildWorkforceCommand({
      operationId: "m12-player-save", holdingId: "m12", expectedRevision: 1,
      draft: afterM1, initial: beforeM1, holding: m12Data.holdings[0], isGM: false
    });
    const m1PlayerRes = await executeWorkforcePlan(m1PlayerCmd, { store: m12Store, senderId: "player" });
    assert.equal(m1PlayerRes.ok, true);
    const p0After = m12Data.holdings[0].people.list[0].workAllocations;
    assert.equal(p0After.some((row) => row.id === "draft-keep-id" && row.sourceId === "inn" && row.normalQd === 2), true,
      "M1: activating an existing draft target must preserve its row id");
    assert.equal(p0After.some((row) => row.sourceId === "wood" && row.functionId === "craft:other" && row.normalQd === 0), true,
      "M1: untouched zero-QD draft rows (even without an explicit id) must survive planner saves");
    assert.deepEqual(m12Data.holdings[0].buildings.list[0].workerAdmissionOverrideIds, ["p-0", "p-1"],
      "M2: player planner save removing last allocation at a building must preserve GM admission overrides");

    const beforeM2Gm = createWorkforceDraft(m12Data.holdings[0], service);
    const afterM2Gm = clone(beforeM2Gm);
    setWorkforceAllocation(afterM2Gm, "p-1", task, 0);
    const m2GmCmd = buildWorkforceCommand({
      operationId: "m12-gm-save", holdingId: "m12", expectedRevision: 2,
      draft: afterM2Gm, initial: beforeM2Gm, holding: m12Data.holdings[0], isGM: true
    });
    const m2GmRes = await executeWorkforcePlan(m2GmCmd, { store: m12Store, senderId: "gm" });
    assert.equal(m2GmRes.ok, true);
    assert.deepEqual(m12Data.holdings[0].buildings.list[0].workerAdmissionOverrideIds, ["p-0"],
      "M2: GM planner save removing last allocation at a building still cleans up that resident's override");
  }

  for (const functionId of ["", "craft:logs"]) {
    for (const senderId of ["player", "gm"]) {
      const current = fixture(1);
      const wood = current.buildings.list[0];
      wood.workerAdmissionOverrideIds = ["p-0", "keep"];
      current.buildings.list.push({ ...clone(wood), id: "public-overtime", workerAdmissionOverrideIds: ["p-0"] },
        { ...clone(wood), id: "hidden-building", visibility: "gm", workerAdmissionOverrideIds: ["p-0", "keep"] });
      current.people.list[0].workAllocations = [
        { id: "normal", sourceId: "wood", functionId: "craft:logs", normalQd: 4, overtimeQd: 0 },
        { id: "overtime", sourceId: "public-overtime", functionId: "craft:logs", normalQd: 0, overtimeQd: 2 }
      ];
      data = { meta: { revision: 7 }, holdings: [current] };
      const preview = planBuildingLaborWithdrawal(current, wood.id, functionId);
      assert.deepEqual(preview.trims.map(({ sourceId, overtimeBefore, overtimeAfter }) => [sourceId, overtimeBefore, overtimeAfter]),
        [["public-overtime", 2, 0]]);
      const withdrawal = buildBuildingLaborWithdrawalCommand({
        operationId: "withdraw-with-admissions", expectedRevision: 7, holdingId: current.id,
        buildingId: wood.id, functionId, token: preview.token
      });
      assert.equal((await executeWorkforcePlan(withdrawal, { store, senderId })).ok, true);
      const saved = data.holdings[0];
      assert.deepEqual(saved.people.list[0].workAllocations, []);
      assert.deepEqual(saved.buildings.list.map((row) => row.workerAdmissionOverrideIds),
        senderId === "player" ? [["p-0", "keep"], ["p-0"], ["p-0", "keep"]] : [["keep"], [], ["keep"]],
        "player withdrawal preserves GM admissions and GM withdrawal cleans up unused admissions");
    }
  }
  // 3C-3: player save-plan command excludes hidden GM operations inside public buildings and preserves them on authority commit.
  {
    const mixedCmdHolding = fixture(2);
    mixedCmdHolding.buildings.list[0].production.operations.push({
      id: "secret-logs", kind: "craft", label: "Тайная вырубка", enabled: true, visibility: "gm", minQd: 0,
      finance: { dailyRateCopper: 20, operatingUpkeepCopper: 0 }, recipe: { outputs: [{ resourceId: "rare-wood", qty: 1 }], workQdTotal: 2 }
    });
    mixedCmdHolding.people.list[0].workAllocations = [
      { id: "pub-1", sourceId: "wood", functionId: "craft:logs", normalQd: 4, overtimeQd: 0 },
      { id: "sec-1", sourceId: "wood", functionId: "craft:secret-logs", normalQd: 6, overtimeQd: 0 }
    ];
    data = { meta: { revision: 11 }, holdings: [mixedCmdHolding] };
    const initialMixed = createWorkforceDraft(mixedCmdHolding, service);
    const editedMixed = clone(initialMixed);
    setWorkforceAllocation(editedMixed, "p-0", task, 8);
    const mixedCmd = buildWorkforceCommand({
      operationId: "mixed-public-op-save", holdingId: mixedCmdHolding.id, expectedRevision: 11,
      draft: editedMixed, initial: initialMixed, holding: mixedCmdHolding, isGM: false
    });
    assert.deepEqual(mixedCmd.allocationsByPersonId["p-0"], [["wood", "craft:logs", 8, 0]],
      "buildWorkforceCommand must omit hidden GM operations inside public buildings for players");
    assert.equal((await executeWorkforcePlan(mixedCmd, { store, senderId: "player" })).ok, true);
    const savedRows = data.holdings[0].people.list[0].workAllocations;
    assert.ok(savedRows.some((row) => row.functionId === "craft:logs" && row.normalQd === 8));
    assert.ok(savedRows.some((row) => row.functionId === "craft:secret-logs" && row.normalQd === 6),
      "authority executeWorkforcePlan must preserve hidden GM operations inside public buildings");
  }
  // PR #68: volunteer residents remain assignable in workforce planner even with old wage debt blockers.
  {
    const debtHolding = fixture(2);
    debtHolding.gm = { ...(debtHolding.gm ?? {}), calendaria: { lastQd: 40 } };
    debtHolding.people.list[0].volunteerLabor = true;
    debtHolding.people.list[1].volunteerLabor = false;
    debtHolding.finance = {
      ...(debtHolding.finance ?? {}),
      obligations: [
        { id: "wage-p0", kind: "wage", recipientKind: "worker", recipientId: "p-0", periodKey: "tenday:0", periodIndex: 0, dueCopper: 20, paidCopper: 0, waivedCopper: 0, outstandingCopper: 20, status: "unpaid" },
        { id: "wage-p1", kind: "wage", recipientKind: "worker", recipientId: "p-1", periodKey: "tenday:0", periodIndex: 0, dueCopper: 20, paidCopper: 0, waivedCopper: 0, outstandingCopper: 20, status: "unpaid" }
      ]
    };
    const debtDraft = createWorkforceDraft(debtHolding, service);
    const debtModel = buildWorkforceModel(debtHolding, debtDraft, service, { isGM: true });
    const volunteer = debtModel.people.find((person) => person.id === "p-0");
    const paid = debtModel.people.find((person) => person.id === "p-1");
    assert.equal(volunteer?.unavailable, "", "volunteer with old wage debt must remain available in workforce planner");
    assert.equal(paid?.unavailable, "Долг по оплате труда", "paid resident with old wage debt stays blocked in workforce planner");
    const assigned = reviseWorkforceAssignment(debtHolding, debtDraft, service, {
      personId: "p-0", fromKey: "", targetKey: task.key, add: true, normalQd: 6, overtimeQd: 0, isGM: true
    });
    assert.equal(assigned.allocations["p-0"][0].normalQd, 6, "volunteer with old wage debt can receive new planner assignments");
    assert.throws(() => reviseWorkforceAssignment(debtHolding, debtDraft, service, {
      personId: "p-1", fromKey: "", targetKey: task.key, add: true, normalQd: 6, overtimeQd: 0, isGM: true
    }), /Долг по оплате труда/, "paid resident with old wage debt cannot be assigned in planner");
  }
  // PR #84 audit regressions:
  // 1. Craft speed scaling in workforce planner (GM uses frozen moraleSnapshot + politics; player never leaks gm.moraleSnapshot).
  {
    const slowHolding = fixture(1);
    slowHolding.gm.moraleSnapshot = { rawMorale: -30 }; // -30% craft speed
    slowHolding.buildings.list[0].production.operations[0].recipe = {
      inputs: [], fuel: [], outputs: [{ resourceId: "wood", qty: 1 }], workQdTotal: 1
    };
    const slowDraft = createWorkforceDraft(slowHolding, service);
    slowDraft.plan.productionGoals = [{ sourceId: "wood", functionId: "craft:logs", preparedUnits: 1 }];
    const gmProposal = proposeWorkforceAssignments(slowHolding, slowDraft, service, { isGM: true });
    assert.equal(gmProposal.model.normalQd, 2, "at -30% craft speed a 1-QD batch requires 2 QD (14,000 >= 10,000 workUnits)");
    const gmTask = gmProposal.model.taskMap.get("wood::craft:logs");
    assert.equal(gmTask.effectiveRemaining, 0);
    const gmCand = workforceCandidate(gmProposal.model, gmProposal.model.people[0], gmTask, service);
    assert.deepEqual([gmCand.efficiency, gmCand.efficiencyText, gmCand.effectiveLabor], [1, "100%", 0.7],
      "qualification stays 100% while effectiveLabor reflects -30% craft speed");
    const craftRun = stepCraftOperation(structuredClone(slowHolding), slowHolding.buildings.list[0], slowHolding.buildings.list[0].production.operations[0],
      { currentQd: 1, workQd: gmProposal.model.normalQd }, { storeOutput: () => [{ roomId: "outdoors", qty: 1 }] });
    assert.equal(craftRun.completed.length, 1, "auto-assigned QD under -30% craft speed actually completes the batch");

    // Player must NOT see GM's hidden moraleSnapshot (-30%), only public forecast + politics.
    const playerModelNoPublic = buildWorkforceModel(slowHolding, slowDraft, service, { isGM: false });
    const playerTask = playerModelNoPublic.taskMap.get("wood::craft:logs");
    const playerCandNoPublic = workforceCandidate(playerModelNoPublic, playerModelNoPublic.people[0], playerTask, service);
    assert.equal(playerCandNoPublic.effectiveLabor, 1, "player view must not leak gm.moraleSnapshot");
    setPoliticsRuntimeEffects(slowHolding, { productionPercent: -20 });
    const playerModelPublic = buildWorkforceModel(slowHolding, slowDraft, service, { isGM: false, publicCraftMoralePercent: -10 });
    const playerCandPublic = workforceCandidate(playerModelPublic, playerModelPublic.people[0], playerModelPublic.taskMap.get("wood::craft:logs"), service);
    assert.equal(playerCandPublic.effectiveLabor, 0.7, "player view combines public morale forecast (-10%) + public politics (-20%)");

    // At -100% craft speed, auto-assign does not wastefully allocate labor (even when mandatory composition is configured).
    setPoliticsRuntimeEffects(slowHolding, { productionPercent: -70 });
    const haltedProposal = proposeWorkforceAssignments(slowHolding, slowDraft, service, { isGM: true });
    assert.equal(haltedProposal.changes.length, 0, "-100% craft speed must not assign dead labor");
    slowHolding.buildings.list[0].workerProfile = { composition: [{ count: 1, backgrounds: ["Кузнец"] }] };
    slowHolding.people.list[0].background = "Кузнец";
    const haltedWithComposition = proposeWorkforceAssignments(slowHolding, slowDraft, service, { isGM: true });
    assert.equal(haltedWithComposition.changes.length, 0, "-100% craft speed with mandatory specialist composition must not assign dead labor");
    assert.ok(haltedWithComposition.skipped.some((line) => line.includes("0%")));
    // Also skip when filling building activation minimum on a halted craft line (craft at 0% credits 0 QD toward activation).
    slowHolding.buildings.list[0].activation = { minOperationalQd: 2, minWorkers: 0, anyWorkingFunction: true };
    const haltedMinimum = proposeWorkforceAssignments(slowHolding, slowDraft, service, {
      isGM: true, taskKeys: ["wood::craft:logs"], useBuildingMinimum: true
    });
    assert.equal(haltedMinimum.changes.length, 0, "-100% craft speed must not assign dead labor even with useBuildingMinimum: true");
  }
  // 2. Periodic required livestock care (rabbits: 2 QD/tenday, dailyNeed=0) reports careGap, requiredGap, warnings and auto-assigns cleanly.
  {
    const rabbitHolding = fixture(1);
    const rabbitProfile = livestockProfileForSpecies("rabbits");
    rabbitHolding.buildings.list = [{
      id: "rabbit-pen", name: "Крольчатник", status: "built", lifecycle: "active", constructionStatus: "built", condition: "intact",
      labor: { version: 2, capacityQd: 18 }, workersMax: 2, wageDailyCopper: 8, functions: { production: true },
      production: { version: 2, operations: [{
        id: "herd", kind: "livestock", label: "Кролики", enabled: true, visibility: "public", minQd: 0,
        speciesId: "rabbits", speciesOptions: ["rabbits"], profile: rabbitProfile,
        herd: { adults: 6, breedingMales: 1, young: [] }, orders: { slaughterQty: 0, slaughterBreedingMales: 0, shearQty: 0 },
        finance: { dailyRateCopper: 8, operatingUpkeepCopper: 0 }
      }] }
    }];
    const rabbitDraft = createWorkforceDraft(rabbitHolding, service);
    const before = buildWorkforceModel(rabbitHolding, rabbitDraft, service, { isGM: true });
    const rabbitTask = before.taskMap.get("rabbit-pen::livestock:herd");
    assert.equal(rabbitTask.periodicCare, true, "periodic rabbit care must be marked separately from effective-QD goals");
    assert.equal(rabbitTask.careGap, 2, "unassigned periodic rabbit care must report careGap=2");
    assert.equal(before.requiredGap, 2, "model.requiredGap must include missing periodic rabbit care");
    assert.ok(rabbitTask.warnings.some((w) => w.includes("0 из 2 QD")), "unassigned periodic rabbit care must warn");
    const groupsBefore = workforceTaskGroups(before);
    assert.equal(groupsBefore[0].requiredGap, true);
    assert.equal(groupsBefore[0].remaining, 2, "periodic rabbit care group remaining must use careGap");
    assert.match(groupsBefore[0].requiredText, /0 \/ 2 QD/);
    const filled = proposeWorkforceAssignments(rabbitHolding, rabbitDraft, service, { isGM: true });
    assert.equal(filled.model.normalQd, 2);
    assert.equal(filled.model.requiredGap, 0);
    assert.equal(filled.model.taskMap.get("rabbit-pen::livestock:herd").careGap, 0);
    assert.equal(workforceTaskGroups(filled.model)[0].remaining, 0);
    assert.match(filled.changes[0].reason, /периодического ухода/);
  }
} finally {
  if (priorGame === undefined) delete globalThis.game;
  else globalThis.game = priorGame;
}
console.log(`Workforce planner: optional capacity, shared budgets, wages, locks, hidden data, ${DEFAULT_BUILDING_TEMPLATES.length} templates, 200-resident authority patch and replay passed.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await checkWorkforcePlanner();
}
