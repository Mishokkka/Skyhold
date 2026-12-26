import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { applyWorkforceDraft, buildWorkforceModel, createWorkforceDraft, proposeWorkforceAssignments, workforceCandidate } from "../apps/domains/workforce-planner.js";
import { getSkyholdWorkflowService } from "../workflows/skyhold-workflow-service.js";
import { buildWorkforceCommand, workforceCommandProblem } from "../data/workforce-socket.js";
import { executeWorkforcePlan } from "../apps/workforce-plan-executor.js";
import { buildingWorkerIds } from "../data/work-allocations.js";
import { appendHoldingOperation } from "../data/operations.js";
import { buildPlayerPatch, validatePlayerPatch } from "../data/player-write-guard.js";

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function holdingFixture() {
  return {
    id: "holding-1",
    visibility: "public",
    overview: { development: { food: 2, technology: 2, culture: 2, war: 2 } },
    gm: {
      playersCanEditBuildings: true,
      defense: { commanderId: "soldier", squads: [] }
    },
    buildings: {
      list: [
        { id: "workshop", name: "Мастерская", status: "built", constructionStatus: "built", workersMax: 2,
          wageDailyCopper: 12, labor: { version: 2, capacityQd: 36 }, functions: { culture: true } },
        { id: "ruin", name: "Руины", status: "planned", constructionStatus: "planned", workersMax: 5 }
      ]
    },
    constructionCrews: [],
    constructionCrewIds: [],
    people: {
      list: [
        { id: "alice", name: "Алиса", role: "Свободен", workAssignment: "", age: 30, ageGroup: "Вз", aptitude: 3 },
        { id: "boris", name: "Борис", role: "Свободен", workAssignment: "", age: 28, ageGroup: "Вз", aptitude: 2 },
        { id: "soldier", name: "Страж", role: "Солдат", workAssignment: "soldier", age: 32, ageGroup: "Вз", aptitude: 5 }
      ]
    },
    storage: { resources: [], items: [], log: [], moneyCopper: 0 },
    special: { list: [] },
    log: []
  };
}

function manualAssignmentDraft(holding) {
  const service = getSkyholdWorkflowService();
  const initial = createWorkforceDraft(holding);
  const proposal = proposeWorkforceAssignments(holding, initial, service, { taskKeys: ["workshop::culture"], qd: "all" });
  return { initial, ...proposal };
}

export async function checkWorkerPlannerCharacterization() {
  const original = holdingFixture();
  const service = getSkyholdWorkflowService();
  const model = buildWorkforceModel(original, createWorkforceDraft(original), service, { isGM: true });
  const workshopTask = model.taskMap.get("workshop::culture");
  assert.ok(workshopTask?.assignable, "built buildings with labor capacity accept workers");
  const planned = clone(original);
  Object.assign(planned.buildings.list[0], { status: "planned", constructionStatus: "planned", lifecycle: "planned" });
  const plannedModel = buildWorkforceModel(planned, createWorkforceDraft(planned), service, { isGM: true });
  assert.ok(!plannedModel.taskMap.get("workshop::culture")?.assignable, "planned buildings cannot accept workers");
  const noCapacity = clone(original);
  noCapacity.buildings.list[0].labor = { version: 2, capacityQd: 0 };
  const noSlots = buildWorkforceModel(noCapacity, createWorkforceDraft(noCapacity), service, { isGM: true });
  assert.equal(noSlots.taskMap.has("workshop::culture"), false, "zero labor capacity must remove the staffing target");
  const candidateFor = (changes) => {
    const holding = clone(original);
    Object.assign(holding.people.list.find((person) => person.id === "alice"), changes);
    const rebuilt = buildWorkforceModel(holding, createWorkforceDraft(holding), service, { isGM: true });
    const person = rebuilt.people.find((row) => row.id === "alice");
    if (!person) return null;
    const task = rebuilt.taskMap.get("workshop::culture");
    return { person, reason: workforceCandidate(rebuilt, person, task, service).reason };
  };
  assert.ok(workforceCandidate(model, model.people.find((p) => p.id === "soldier"), workshopTask, service).reason,
    "military workers cannot fill civilian jobs");
  assert.equal(candidateFor({ dead: true }), null);
  assert.equal(candidateFor({ shipAssignment: { shipId: "away", away: true } }), null);
  const injured = candidateFor({ injuredDays: 1 });
  assert.equal(injured.reason, "Житель ранен.");
  assert.equal(injured.person.free, 0);
  const young = candidateFor({ age: 11, ageGroup: "Ре" });
  assert.equal(young.reason, "Житель не может работать по возрасту.");
  assert.deepEqual(young.person.capacity, { normalQd: 0, overtimeQd: 0 });
  const eligible = candidateFor({ age: 12, ageGroup: "Ре" });
  assert.equal(eligible.reason, "", "the existing twelve-year eligibility boundary must remain intact");
  assert.deepEqual(eligible.person.capacity, { normalQd: 9, overtimeQd: 0 });
  assert.equal(eligible.person.free, 9);
  const previewHolding = clone(original);
  const preview = manualAssignmentDraft(previewHolding);
  assert.equal(preview.changes.length, 2, "the scoped assignment must fill two normal QD budgets");
  assert.deepEqual(preview.changes.map(({ personId, after }) => [personId, after]), [["alice", 18], ["boris", 18]]);
  assert.deepEqual(previewHolding, original, "preview must not mutate the input holding");
  applyWorkforceDraft(previewHolding, preview.draft);
  const assignedIds = buildingWorkerIds(previewHolding, "workshop");
  assert.equal(new Set(assignedIds).size, preview.changes.length, "the proposal must not assign one resident twice");
  assert.deepEqual(buildingWorkerIds(previewHolding, "ruin"), [], "manual assignment leaves non-operational buildings untouched");
  assert.equal(previewHolding.gm.defense.commanderId, "soldier", "manual assignment must retain defense leadership");

  const operationId = "worker-plan-1";
  const firstLog = appendHoldingOperation(previewHolding, {
    operationId,
    type: "worker-assignment",
    createdAt: "2026-07-12T12:00:00.000Z",
    title: "План работников",
    summary: "36 QD",
    assigned: preview.changes.length,
    cleared: 0
  });
  const secondLog = appendHoldingOperation(previewHolding, { operationId, type: "worker-assignment" });
  assert.equal(firstLog, secondLog, "operation log must make planner audit entries idempotent");
  assert.equal(previewHolding.log.length, 1, "repeated operation id must not append a second audit row");

  const current = { meta: { revision: 4 }, holdings: [original], catalog: { buildings: [] } };
  const command = buildWorkforceCommand({ operationId: "worker-plan-player", holdingId: original.id,
    expectedRevision: current.meta.revision, holding: original, draft: preview.draft, initial: preview.initial, isGM: false });
  assert.equal(workforceCommandProblem(command), "");
  assert.deepEqual(command.allocationsByPersonId, { alice: [["workshop", "culture", 18, 0]], boris: [["workshop", "culture", 18, 0]] });
  const saved = clone(current);
  const store = {
    skipTransaction: (result) => ({ skipped: true, result }),
    async updateHolding(id, mutate, options) {
      assert.equal(id, original.id);
      assert.equal(options.localAuthority, true);
      const result = mutate(saved.holdings[0], saved);
      if (result.skipped) return result.result;
      saved.meta.revision += 1;
      return result;
    }
  };
  const previousGame = globalThis.game;
  try {
    globalThis.game = { users: new Map([["player", { id: "player", isGM: false }]]) };
    const receipt = await executeWorkforcePlan(command, { senderId: "player", store });
    assert.equal(receipt.ok, true);
    assert.deepEqual(buildingWorkerIds(saved.holdings[0], "workshop"), ["alice", "boris"]);
    assert.deepEqual(await executeWorkforcePlan(command, { senderId: "player", store }), receipt);
    assert.equal(saved.meta.revision, 5);
    assert.equal(saved.holdings[0].operations.length, 1);
  } finally {
    globalThis.game = previousGame;
  }
  const proposed = clone(current);
  proposed.holdings[0].constructionCrewIds = ["alice"];
  appendHoldingOperation(proposed.holdings[0], {
    operationId: "worker-audit",
    type: "worker-assignment",
    createdAt: "2026-07-12T12:05:00.000Z",
    title: "План работников",
    summary: "36 QD",
    assigned: preview.changes.length,
    cleared: 0
  });
  const patch = buildPlayerPatch(current, proposed);
  assert.equal(validatePlayerPatch(current, patch).ok, true, "the generic authority guard still accepts an append-only audit row");

  const tampered = clone(proposed);
  tampered.holdings[0].log[0].summary = "переписано";
  const tamperedPatch = buildPlayerPatch(proposed, tampered);
  assert.equal(validatePlayerPatch(proposed, tamperedPatch).ok, false, "authority guard must reject rewriting an existing operation audit row");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await checkWorkerPlannerCharacterization();
  console.log("FBL Skyhold worker assignment: eligibility/scoring, scoped QD draft, socket command and audit guard passed.");
}
