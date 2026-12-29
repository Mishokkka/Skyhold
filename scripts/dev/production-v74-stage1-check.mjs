import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { executeWorkforcePlan } from "../apps/workforce-plan-executor.js";
import { buildBuildingLaborWithdrawalCommand } from "../data/workforce-socket.js";
import { workforceProductionGoalState } from "../apps/domains/workforce-task-state.js";
import { buildWorkforceModel, createWorkforceDraft } from "../apps/domains/workforce-planner.js";
import { TEMPLATE_CATALOG_VERSION } from "../data/building-template-version.js";
import { COMMAND_ERROR } from "../data/command-result.js";
import { applyBuildingLaborWithdrawal, canReadBuildingLaborWithdrawal, LABOR_WITHDRAWAL_UNAVAILABLE, planBuildingLaborWithdrawal } from "../data/labor-mutations.js";
import { assertSupportedWorldData } from "../data/storage-format.js";
import { SKYHOLD_SCHEMA_VERSION } from "../data/schema-version.js";
import { advanceTendayClock, TENDAY_QD } from "../engines/tenday/clock.js";
import { buildingProductionOperations, canReadWorkTarget,
  hasConfirmedWorkedFunction, hasOperationalBuildingFunction, resolveCanonicalFunctionProvider } from "../engines/production/building-queries.js";
import { advanceCraftOperation, cancelAllCraftBatches, cancelCraftBatch, normalizeCraftOperation } from "../engines/production/craft.js";
import { describeBuildingWorkTargets } from "../engines/production/work-targets.js";
import { prepareSequentialTendays } from "../engines/tenday/sequential.js";
import { prepareSingleTenday, prepareTenday } from "../workflows/tenday/prepare-single.js";

const gm = { id: "gm", isGM: true }, player = { id: "player", isGM: false };

async function checkWithdrawal() {
  const building = { id: "mill", name: "Mill", production: { version: 2, operations: [{ id: "flour", kind: "craft" }] } };
  const target = { sourceId: building.id, functionId: "craft:flour" };
  const goal = { ...target, visibility: "gm", preparedUnits: 7 };
  const holding = { id: "home", buildings: { list: [building] }, people: { list: [] },
    workforcePlan: { version: 2, productionGoals: [goal], locks: [] }, gm: { playersCanEditBuildings: true }, log: [] };
  const preview = planBuildingLaborWithdrawal(holding, target.sourceId, target.functionId);
  assert.deepEqual(preview.removedGoals, [goal]);
  assert.deepEqual(preview.personIds, []);
  assert.deepEqual(preview.removedLocks, []);
  assert.equal(applyBuildingLaborWithdrawal(holding, preview).requiresConfirmation, true);
  const before = structuredClone(holding);
  assert.deepEqual(applyBuildingLaborWithdrawal(holding, preview, { confirmed: true, isGM: false }),
    { ok: false, forbidden: true, message: LABOR_WITHDRAWAL_UNAVAILABLE });
  assert.deepEqual(holding, before);

  const originalGame = globalThis.game;
  globalThis.game = { user: gm, users: new Map([[gm.id, gm], [player.id, player]]) };
  const command = buildBuildingLaborWithdrawalCommand({ operationId: "withdraw-flour", expectedRevision: 4,
    holdingId: holding.id, buildingId: building.id, functionId: target.functionId, token: preview.token });
  const store = { updateHolding: (_id, update) => update(holding, { meta: { revision: 4 } }), skipTransaction: result => result };
  const request = (user, payload = command) => executeWorkforcePlan(payload, { senderId: user.id, store });
  try {
    await assert.rejects(request(player), { code: COMMAND_ERROR.FORBIDDEN, message: LABOR_WITHDRAWAL_UNAVAILABLE });
    assert.deepEqual(holding, before);
    holding.workforcePlan.productionGoals = [{ ...goal, preparedUnits: 8 }];
    const updated = planBuildingLaborWithdrawal(holding, target.sourceId, target.functionId);
    assert.notEqual(updated.token, preview.token);
    await assert.rejects(request(gm, { ...command, token: "" }), { code: COMMAND_ERROR.INVALID });
    await assert.rejects(request(gm), { code: COMMAND_ERROR.CONFLICT });
    assert.equal(holding.workforcePlan.productionGoals.length, 1);
    assert.equal((await request(gm, { ...command, token: updated.token })).ok, true);
    assert.deepEqual(holding.workforcePlan.productionGoals, []);
    assert.equal(building.production.operations[0].id, "flour");
    assert.equal((await request(gm, { ...command, token: updated.token })).ok, true);
  } finally {
    globalThis.game = originalGame;
  }

  const publicRow = { ...target, normalQd: 2, overtimeQd: 0 };
  const overtimeRow = { sourceId: "other", functionId: "craft:secret", normalQd: 0, overtimeQd: 1 };
  const withOvertime = { buildings: { list: [building, { id: "other" }] },
    people: { list: [{ id: "worker", workAllocations: [publicRow, overtimeRow] }] }, workforcePlan: { locks: [
      { ...overtimeRow, personId: "worker", visibility: "gm" }
    ], productionGoals: [] } };
  const trim = planBuildingLaborWithdrawal(withOvertime, target.sourceId, target.functionId);
  assert.equal(trim.trimsHiddenLock, true);
  assert.equal(applyBuildingLaborWithdrawal(withOvertime, trim, { confirmed: true, isGM: false }).forbidden, true);
  assert.equal(withOvertime.people.list[0].workAllocations.length, 2);

  const v1HiddenLineHolding = {
    id: "home",
    buildings: { list: [{ id: "lab", name: "Lab", productionLines: [{ id: "secret-line", visibility: "gm" }] }] },
    people: { list: [] },
    workforcePlan: { version: 2, productionGoals: [{ sourceId: "lab", functionId: "production:secret-line", preparedUnits: 3 }], locks: [] }
  };
  const wholeBuildingPlan = planBuildingLaborWithdrawal(v1HiddenLineHolding, "lab");
  assert.equal(wholeBuildingPlan.removedGoals.length, 1);
  assert.equal(canReadBuildingLaborWithdrawal(v1HiddenLineHolding, wholeBuildingPlan, player), false);
  assert.equal(canReadBuildingLaborWithdrawal(v1HiddenLineHolding, wholeBuildingPlan, gm), true);
  assert.deepEqual(applyBuildingLaborWithdrawal(v1HiddenLineHolding, wholeBuildingPlan, { confirmed: true, isGM: false }),
    { ok: false, forbidden: true, message: LABOR_WITHDRAWAL_UNAVAILABLE });
  assert.equal(v1HiddenLineHolding.workforcePlan.productionGoals.length, 1);
}

function checkWorkTargets() {
  const building = { id: "inn", functions: { culture: true, housing: true }, labor: { capacityQd: 12 }, production: { version: 2, operations: [
    { id: "host", kind: "service", fulfillsFunctions: ["income", "culture"], minQd: 2, maxQd: 20, visibility: "gm",
      finance: { dailyRateCopper: 5, operatingUpkeepCopper: 7 } }, { id: "brew", kind: "craft" }
  ] } };
  const holding = { id: "home", buildings: { list: [building] }, gm: { calendaria: { lastQd: 40 } } };
  const target = { sourceId: building.id, functionId: "service:host" };
  assert.equal(buildingProductionOperations(building).length, 2);
  assert.deepEqual(buildingProductionOperations({ production: { version: 1, operations: building.production.operations } }), []);
  assert.equal(buildingProductionOperations(building)[0].visibility, "gm");
  assert.equal(canReadWorkTarget(holding, target, player), false);
  assert.equal(canReadWorkTarget(holding, target, gm), true);
  assert.equal(canReadWorkTarget({ ...holding, visibility: "gm" }, { ...target, functionId: "craft:brew" }, player), false);
  assert.deepEqual(describeBuildingWorkTargets(holding, building, { user: player }).map((row) => row.functionId), ["craft:brew", "housing"]);
  const host = describeBuildingWorkTargets(holding, building, { user: gm })[0];
  assert.equal(host.maxQd, 12);
  assert.deepEqual(host.finance, { dailyRateCopper: 5, operatingUpkeepCopper: 7, upkeepScope: "operation" });
  assert.equal(resolveCanonicalFunctionProvider(building, "culture").id, "host");
  building.serviceState = { periodKey: "tenday:1", workedQdByFunction: { culture: 20 } };
  assert.equal(hasConfirmedWorkedFunction(holding, building, "culture"), false);
  building.serviceState.workedQdByFunction["service:host"] = 2;
  assert.equal(hasConfirmedWorkedFunction(holding, building, "culture"), true);
  building.production.operations[0].enabled = false;
  assert.equal(hasOperationalBuildingFunction(holding, building, "culture"), false);
  assert.ok(!describeBuildingWorkTargets(holding, building).some((row) => row.functionId === "culture"));

  holding.workforcePlan = { productionGoals: [{ ...target, preparedUnits: 1 }], locks: [{ ...target, personId: "worker" }] };
  const model = buildWorkforceModel(holding, createWorkforceDraft(holding), {}, { isGM: false });
  assert.ok(!model.tasks.some(row => row.functionId === target.functionId));
  assert.deepEqual(workforceProductionGoalState(building, "craft:missing", 10), { allowed: false, effectiveNeed: 0, warning: "" });
  building.production.operations.push({ id: "other", kind: "service", fulfillsFunctions: ["culture"] });
  assert.throws(() => describeBuildingWorkTargets(holding, building), /Duplicate provider/);
  assert.throws(() => resolveCanonicalFunctionProvider(building, "culture"), /Duplicate provider/);
  const clinic = { id: "clinic", functions: { medical: true }, labor: { capacityQd: 18 }, production: { version: 2, operations: [
    { id: "ward", kind: "service", fulfillsFunctions: ["medical"] }
  ] } };
  const ward = describeBuildingWorkTargets({ id: "home", buildings: { list: [clinic] } }, clinic)[0];
  assert.equal(ward.overtimeKind, "medical");
  assert.equal(ward.overtimeAllowed, true);
}

async function checkTendays() {
  const data = { holdings: [{ id: "home", constructionCrews: [{ id: "crew" }],
    gm: { calendaria: { lastQd: 0 } }, storage: { moneyCopper: 0 } }],
    meta: { revision: 3, transportV2: { version: 2, clockQd: 0, runs: [] } } };
  const input = { data, holdingId: "home", operationId: "batch", preparedAt: "2026-10-24T00:00:00.000Z" };
  const deps = {
    checkCalendar: () => ({ ok: true }), dependencyHash: (_data, id) => id,
    readiness: () => ({}), schoolContext: () => ({}), advanceRecovery: () => ({ recovered: 0 }), advanceCalendar: () => ({}),
    appendStorageLog: (_holding, report) => report, normalizeHolding: (holding) => holding,
    isFoodResource: () => false, roomLabel: (_holding, id) => id,
    safeNumber: (value, fallback) => value ?? fallback, formatCurrency: String, formatNumber: String,
    runCycle: (draftData, holding) => {
      draftData.meta.transportV2.clockQd += TENDAY_QD;
      holding.storage.moneyCopper += TENDAY_QD;
      return { ok: true, report: { work: [], treasury: { spent: 4 } }, clock: advanceTendayClock(holding, TENDAY_QD) };
    }
  };
  const original = structuredClone(data);
  let eventData;
  await prepareSingleTenday({ ...input, operationId: "draft-events" }, {
    ...deps,
    prepareEvents: (_holding, options) => {
      eventData = options.data;
      return { events: [], entries: [], warnings: [] };
    }
  });
  assert.equal(eventData.meta.transportV2.clockQd, 40, "events receive the execution draft, not the initial world");
  const first = await prepareSingleTenday({ ...input, operationId: "batch-p1" }, deps);
  const secondData = { ...data, holdings: [first.preparedHolding], meta: { ...data.meta, transportV2: first.preparedSharedTransport } };
  const second = await prepareSingleTenday({ ...input, data: secondData, operationId: "batch-p2" }, deps);
  assert.deepEqual((await prepareTenday({ ...input, operationId: "batch-p1", qd: 40 }, deps)), first);
  const batch = await prepareTenday({ ...input, qd: 80 }, deps);
  assert.deepEqual(batch.preparedHolding, second.preparedHolding);
  assert.deepEqual(batch.preparedSharedTransport, second.preparedSharedTransport);
  assert.equal(batch.report.treasury.spent, 8);
  assert.equal(batch.clock.after, 80);
  assert.deepEqual(data, original);

  const blocked = await prepareSequentialTendays({ ...input, qd: 80, prepareSingle: async (period) => {
    if (period.operationId === "batch-p1") return prepareSingleTenday(period, deps);
    assert.equal(period.data.holdings[0].gm.calendaria.lastQd, 40);
    assert.equal(period.data.meta.transportV2.clockQd, 40);
    return { ok: false, blocked: true, message: "Review required", transportReview: [] };
  } });
  assert.equal(blocked.ok, false);
  assert.ok(blocked.transportReview);
  assert.match(blocked.message, /2\/2/);
  assert.equal(blocked.preparedHolding, undefined);
  assert.deepEqual(data, original);

  // PR #68: treasury-debt-block warning handles paid-off debt, empty skippedWorkers Set, and volunteer fallback exclusion.
  const debtData = structuredClone(data);
  debtData.holdings[0].people = { list: [
    { id: "vol", name: "Доброволец", volunteerLabor: true },
    { id: "paid", name: "Наёмный", volunteerLabor: false }
  ] };
  const financeCycle = (report) => async (_data, holding) => ({ ok: true, report, clock: advanceTendayClock(holding, TENDAY_QD) });
  const paidOff = await prepareSingleTenday({ ...input, data: debtData, operationId: "debt-paid-off" }, {
    ...deps,
    runCycle: financeCycle({
      work: [], treasury: { spent: 0, deficit: 0 },
      finance: { unpaidTotalCopper: 0, skippedWorkers: new Set(["paid"]), blockers: { workers: { paid: { blocked: true } } } }
    })
  });
  const paidOffWarn = paidOff.warnings.find((w) => w.key === "treasury-debt-block");
  assert.ok(paidOffWarn && /Долг погашен/.test(paidOffWarn.text), "paid-off debt must explain recovery instead of asking to pay again");

  const emptySkipped = await prepareSingleTenday({ ...input, data: debtData, operationId: "debt-empty-set" }, {
    ...deps,
    runCycle: financeCycle({
      work: [], treasury: { spent: 0, deficit: 20 },
      finance: { unpaidTotalCopper: 20, skippedWorkers: new Set(), blockers: { workers: { paid: { blocked: true }, vol: { blocked: true } } } }
    })
  });
  assert.equal(emptySkipped.warnings.some((w) => w.key === "treasury-debt-block"), false, "empty skippedWorkers Set must not fall back to blockers.workers");

  const volunteerFallback = await prepareSingleTenday({ ...input, data: debtData, operationId: "debt-vol-fallback" }, {
    ...deps,
    runCycle: financeCycle({
      work: [], treasury: { spent: 0, deficit: 20 },
      finance: { unpaidTotalCopper: 20, blockers: { workers: { vol: { blocked: true } } } }
    })
  });
  assert.equal(volunteerFallback.warnings.some((w) => w.key === "treasury-debt-block"), false, "blockers.workers fallback must exclude volunteerLabor residents");
}

function checkStorageFormat() {
  const source = readFileSync(new URL("../data/storage-format.js", import.meta.url), "utf8");
  const versionSource = readFileSync(new URL("../data/building-template-version.js", import.meta.url), "utf8");
  assert.match(source, /from "\.\/building-template-version\.js"/);
  assert.doesNotMatch(source, /building-templates\.js/);
  assert.doesNotMatch(versionSource, /\bimport\b|\bfrom\b/);
  assert.equal(TEMPLATE_CATALOG_VERSION, 22);
  assert.equal(SKYHOLD_SCHEMA_VERSION, 75);
  const world = { meta: { schemaVersion: 75, templateCatalogVersion: 22, sharedMarkets: { enabled: true } }, holdings: [], catalog: {} };
  assert.doesNotThrow(() => assertSupportedWorldData(world));
  for (const meta of [{ schemaVersion: 73, templateCatalogVersion: 20 }, { schemaVersion: 74, templateCatalogVersion: 21 }, { schemaVersion: 76 }]) {
    assert.throws(() => assertSupportedWorldData({ ...world, meta: { ...world.meta, ...meta } }), { code: "unsupported-world-data" });
  }
}

function checkCraft() {
  const building = { id: "mill" };
  const room = { id: "sealed-room", visibility: "gm", functions: { storage: true } };
  const lot = (id, resourceId, roomId, qty, ageQd) => ({ id, resourceId, roomId, qty, batches: [{ id: `${id}-lot`, qty, ageQd }] });
  const holding = { buildings: { list: [building, room] }, storage: { resources: [
    lot("early", "grain", "outdoors", 4, 9), lot("input", "grain", room.id, 4, 7), lot("fuel", "wood", "outdoors", 2, 0)
  ] } };
  const craft = { id: "grind", kind: "craft", runLimit: 2, preferredRoomId: room.id, recipe: {
    inputs: [{ resourceId: "grain", qty: 2 }], fuel: [{ resourceId: "wood", qty: 1 }],
    outputs: [{ resourceId: "flour", qty: 3 }], workQdTotal: 2, agingQd: 3, shelfLifeQd: 4
  } };
  assert.throws(() => normalizeCraftOperation({ ...craft, runLimit: -1 }), /runLimit/);
  const placements = [];
  const deps = { user: player, expiresIn: (_holding, _row, age) => Math.max(0, 12 - age),
    storeOutput: (draft, row, qty) => {
      placements.push(row);
      draft.storage.resources.push({ ...row, qty });
      return [{ roomId: row.roomId, qty }];
    } };
  const before = structuredClone(holding);
  const shortFuel = structuredClone(holding);
  shortFuel.storage.resources.pop();
  const noStart = advanceCraftOperation(shortFuel, building, craft, { currentQd: 5, workQd: 1 }, deps);
  assert.deepEqual(noStart.holding, shortFuel);
  assert.equal(noStart.operation.runLimit, 2);
  const result = advanceCraftOperation(holding, building, craft, { currentQd: 5, workQd: 1, excludedLotIds: ["early-lot"] }, deps);
  const batch = result.operation.activeBatches[0];
  assert.equal(batch.inputReceipt.refundableInputs[0].lotId, "input-lot");
  assert.equal(batch.inputReceipt.fuelConsumedOnStart[0].qty, 1);
  assert.ok(Object.isFrozen(batch.recipeSnapshot.outputs[0]));
  assert.ok(Object.isFrozen(batch.inputReceipt.refundableInputs[0]));
  assert.deepEqual(result.holding.storage.resources.map((row) => row.qty), [4, 2, 1]);
  assert.equal(result.operation.runLimit, 1);
  assert.deepEqual(holding, before);

  const paused = [{ ...building, condition: "heavilyDamaged" }, { ...building, condition: "destroyed" }, { ...building, repair: { active: true } }];
  const mothballed = { ...result.holding, finance: { buildingStates: { mill: { mothballed: true } } } };
  const draining = { ...result.operation, drainOnly: true, recipe: { ...craft.recipe, outputs: [{ resourceId: "bread", qty: 30 }] } };
  for (const [draft, pausedBuilding] of [...paused.map((entry) => [result.holding, entry]), [mothballed, building]]) {
    const step = advanceCraftOperation(draft, pausedBuilding, draining, { currentQd: 6, workQd: 9 }, deps);
    assert.equal(step.workQdUsed, 0);
    assert.equal(step.operation.activeBatches[0].workQdDone, 1);
  }
  const aged = advanceCraftOperation(result.holding, building, draining, { currentQd: 6, workQd: 9 }, deps);
  assert.deepEqual(aged.started, []);
  assert.equal(aged.workQdUsed, 1);
  const ready = advanceCraftOperation({ ...aged.holding, finance: mothballed.finance }, building, aged.operation, { currentQd: 9, workQd: 9 }, deps);
  assert.deepEqual(ready.completed, [batch.batchId]);
  assert.deepEqual(placements.map((row) => [row.resourceId, row.qty, row.roomId]), [["flour", 3, "outdoors"]]);
  const gmPlacements = [];
  const gmReady = advanceCraftOperation(aged.holding, building, aged.operation, { currentQd: 9, workQd: 9 }, {
    ...deps, user: { isGM: true }, storeOutput: (_draft, row, qty) => { gmPlacements.push([row.resourceId, qty, row.roomId]); return [{ roomId: row.roomId, qty }]; }
  });
  assert.deepEqual(gmReady.completed, [batch.batchId]);
  assert.deepEqual(gmPlacements, [["flour", 3, room.id]]);
  const spoiled = advanceCraftOperation(aged.holding, paused[1], aged.operation, { currentQd: 13 }, deps);
  assert.deepEqual(spoiled.spoiled, [batch.batchId]);
  assert.equal(placements.length, 1);

  const cancelled = cancelCraftBatch(result.holding, result.operation, batch.batchId, { currentQd: 9 }, deps);
  assert.deepEqual(cancelled.refunds, [{ resourceId: "grain", qty: 2, roomId: "outdoors" }]);
  assert.deepEqual(placements.at(-1).batches[0], { id: "input-lot", qty: 2, ageQd: 11 });
  assert.equal(cancelled.operation.runLimit, 1);
  const expired = cancelAllCraftBatches(result.holding, result.operation, { currentQd: 10 }, deps);
  assert.equal(expired.discardedQty, 2);
  assert.deepEqual(expired.refunds, []);
  assert.deepEqual(expired.operation.activeBatches, []);
  assert.equal(expired.operation.runLimit, 1);
  assert.deepEqual(result.holding.storage.resources.map((row) => row.qty), [4, 2, 1]);
  const badReceipt = { ...batch, batchId: "broken", inputReceipt: { refundableInputs: [] } };
  const writes = placements.length;
  assert.throws(() => cancelAllCraftBatches(result.holding, { ...result.operation, activeBatches: [batch, badReceipt] }, { currentQd: 9 }, deps), /fuelConsumedOnStart/);
  assert.equal(placements.length, writes);

  const customCraft = { id: "alch", kind: "craft", recipe: {
    inputs: [{ resourceId: "custom", name: "Эфир", qty: 2 }],
    outputs: [{ resourceId: "custom", name: "Эликсир", qty: 1 }], workQdTotal: 1
  } };
  assert.throws(() => normalizeCraftOperation({ ...customCraft, recipe: { ...customCraft.recipe, inputs: [{ resourceId: "custom", qty: 1 }] } }), /input\.name/);
  const customHolding = { buildings: { list: [building] }, storage: { resources: [
    { id: "c1", resourceId: "custom", name: "Яд", roomId: "outdoors", qty: 5, batches: [{ id: "poison-lot", qty: 5, ageQd: 10 }] },
    { id: "c2", resourceId: "custom", name: "эфир", roomId: "outdoors", qty: 3, batches: [{ id: "ether-lot", qty: 3, ageQd: 1 }] }
  ] } };
  const customRun = advanceCraftOperation(customHolding, building, customCraft, { currentQd: 20, workQd: 1 }, deps);
  assert.equal(customRun.completed.length, 1);
  assert.equal(customRun.holding.storage.resources[0].qty, 5);
  assert.equal(customRun.holding.storage.resources[1].qty, 1);
}

await checkWithdrawal();
checkWorkTargets();
await checkTendays();
checkStorageFormat();
checkCraft();
console.log("Production v74 stage 1: labor visibility, detached tendays, catalog boundary and craft passed.");
