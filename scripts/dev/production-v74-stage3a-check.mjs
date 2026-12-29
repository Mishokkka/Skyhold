import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { BUILDING_FIELD_POLICY } from "../apps/domains/building-commands/field-policy.js";
import { buildingShellPatch } from "../apps/domains/building-commands/building-shell-patch.js";
import { workforceProductionGoalState } from "../apps/domains/workforce-task-state.js";
import { livestockStateSignature } from "../engines/economy/livestock.js";
import { productionStorageRooms, minimumStorageCapacityV74, storeProductionOutput } from "../engines/production/storage.js";
import { readableHeaderHolding } from "../data/access-guard.js";
import { describeBuildingWindowV74 } from "../apps/domains/building/building-window-model-v74.js";
import { describeBuildingCardV74 } from "../apps/domains/building/card-model-v74.js";
import { describeBuildingsTabV74 } from "../apps/domains/building/tab-model-v74.js";
import { createBuildingOperationExecutor } from "../apps/building-operation-executor.js";
import { canReadWorkTarget } from "../data/access-guard.js";
import { COMMAND_ERROR } from "../data/command-result.js";
import { SETTING_CATALOG, SETTING_DATA, SETTING_HOLDINGS, SETTING_META } from "../data/constants.js";
import { LABOR_WITHDRAWAL_UNAVAILABLE } from "../data/labor-mutations.js";
import { normalizeHoldingsPartition, normalizeSkyholdData } from "../data/normalizers.js";
import { appendHoldingOperation } from "../data/operations.js";
import { createSkyholdSplitStorage } from "../data/split-storage.js";
import { makeStorageCommitMeta } from "../data/storage-commit.js";
import { BUILDING_CATALOG_V74, instantiateBuildingV74 } from "../data/v74/building-catalog.js";
import { LAPUTA_IMPORT, RESTORATION_SETTLEMENT_PRESET, MAGNIFIC_PRESET } from "../data/v74/presets.js";
import { personnelOfficeCashback } from "../engines/economy/personnel-office.js";
import { prepareConstructionCrewV74 } from "../engines/production/construction.js";
import { stepAgricultureOperation } from "../engines/production/agriculture.js";
import { buildingConfirmedSocialStatus } from "../engines/economy/building-service.js";
import { planProductionLabor } from "../engines/production/labor.js";
import { functionDailyRate, validateHoldingWorkAllocations } from "../data/work-allocations.js";
import { stepCraftOperation } from "../engines/production/craft.js";
import { planBuildingDemolitionV74 } from "../engines/production/demolition.js";
import { normalizeBuildingProduction } from "../engines/production/operations.js";
import { projectStorageLogV74 } from "../engines/production/projection.js";
import { livestockProfileForSpecies } from "../data/livestock.js";
import { planLivestockTenday } from "../engines/economy/livestock.js";
import { prepareSingleTendayV74, prepareTendaysV74 } from "../engines/production/tenday-v74.js";
import { describeBuildingWorkTargets } from "../engines/production/work-targets.js";

const users = { gm: { id: "gm", isGM: true }, gm2: { id: "gm2", isGM: true },
  player: { id: "player", isGM: false }, other: { id: "other", isGM: false } };
const expected = (code) => ({ code });
const forbidden = { code: COMMAND_ERROR.FORBIDDEN, message: LABOR_WITHDRAWAL_UNAVAILABLE };
const conflict = expected(COMMAND_ERROR.CONFLICT);
const invalid = expected(COMMAND_ERROR.INVALID);
const building = (id, operations = [], fields = {}) => {
  const shell = { id, name: id, lifecycle: "active", condition: "intact", visibility: "public", labor: { version: 2, capacityQd: 100 },
    production: { version: 2, operations }, ...fields };
  shell.production = normalizeBuildingProduction(shell);
  return shell;
};
const stock = (id, resourceId, qty, roomId = "outdoors") => ({ id, resourceId, name: resourceId, qty, roomId,
  batches: [{ id: `${id}-lot`, qty, ageQd: 0 }] });
const person = (id, fields = {}) => ({ id, name: id, age: 30, ...fields });
const work = (sourceId, functionId, normalQd) => ({ id: `${sourceId}-${functionId}`, sourceId, functionId, normalQd });
const service = (id, extra = {}) => ({ id, kind: "service", minQd: 2, revenueMode: "none", ...extra });
const craft = (id, extra = {}) => ({ id, kind: "craft", recipe: { inputs: [{ resourceId: "wood", qty: 3 }],
  fuel: [{ resourceId: "fuel-solid", qty: 2 }], outputs: [{ resourceId: "planks", qty: 1 }], workQdTotal: 4 }, ...extra });
const holding = (list = [], people = [], resources = [], moneyCopper = 0) => ({ id: "test", name: "Fixture", visibility: "public",
  gm: { calendaria: { lastQd: 0 }, playersCanEditBuildings: true }, buildings: { list }, people: { list: people },
  storage: { resources, items: [], log: [], moneyCopper }, workforcePlan: { locks: [], productionGoals: [] } });
{
  const room = building("store", [], { functions: { storage: true }, storage: { capacity: 2 } });
  const owner = holding([room, building("secret", [], { visibility: "gm" })], [person("private", { visibility: "gm" })],
    [stock("seed", "grain", 4, room.id)]);
  owner.gm.modifiers = { reputation: 5, morale: 2 };
  const visible = readableHeaderHolding(owner, users.player);
  assert.deepEqual(visible.gm.modifiers, {});
  assert.deepEqual(visible.people.list, []);
  assert.deepEqual(visible.buildings.list.map((row) => row.id), [room.id]);
  assert.equal(readableHeaderHolding(owner, users.gm), owner);
  assert.equal(productionStorageRooms(owner).find((row) => row.id === room.id).used, 1);
  assert.equal(minimumStorageCapacityV74(owner, room.id), 1);
  assert.equal(storeProductionOutput(owner, { resourceId: "grain", roomId: room.id }, 5)[0].qty, 4);

  const itemRoom = building("item-store", [], { functions: { storage: true }, storage: { capacity: 2 } });
  const itemOwner = holding([itemRoom], [], []);
  itemOwner.storage.items = [{ id: "heavy-wood-item", name: "Wood", qty: 1, weight: "heavy", roomId: itemRoom.id }];
  assert.equal(productionStorageRooms(itemOwner).find((row) => row.id === itemRoom.id).used, 2,
    "storage items without resourceId must preserve Foundry item weight instead of resource name lookup");
  assert.equal(storeProductionOutput(itemOwner, { resourceId: "wood", roomId: itemRoom.id }, 1)[0].roomId, "outdoors");

  assert.deepEqual(describeBuildingsTabV74({ holding: null, user: users.player }).cards, [],
    "describeBuildingsTabV74 must tolerate null holding during refresh");

  const splitBld = building("split-bld", [
    craft("secret-op", { visibility: "gm", minQd: 0, maxQd: 20, finance: { dailyRateCopper: 12 } }),
    craft("public-op", { visibility: "public", minQd: 0, maxQd: 20, overtimeAllowed: true, finance: { dailyRateCopper: 12 } })
  ], { overtimeAllowed: true });
  const splitWorker = person("split-worker", {
    workAllocations: [
      { sourceId: splitBld.id, functionId: "craft:secret-op", normalQd: 16, overtimeQd: 0 },
      { sourceId: splitBld.id, functionId: "craft:public-op", normalQd: 2, overtimeQd: 2 }
    ]
  });
  const splitHolding = holding([splitBld], [splitWorker]);
  const splitPlayerCard = describeBuildingCardV74(splitHolding, splitBld, users.player);
  assert.equal(splitPlayerCard.targets.length, 1);
  assert.equal(splitPlayerCard.targets[0].allocatedQd, 4,
    "public allocations must remain counted when the worker's normal budget is completed on a hidden operation");
  assert.equal(describeBuildingCardV74(splitHolding, splitBld, users.gm).targets.length, 2);
}

function fixture(owner, catalog, rollDice = (count) => Array(count).fill(6), extra = {}) {
  let data = { meta: { revision: 10 }, holdings: [owner], ...(catalog ? { catalog: structuredClone(catalog) } : {}) };
  let writes = 0;
  let nextError;
  let id = 0;
  const whispers = [];
  const chats = [];
  const execute = createBuildingOperationExecutor({ userById: (sender) => users[sender], rollDice,
    whisper: (...args) => { whispers.push(args); },
    postChat: (...args) => { chats.push(args); },
    ...(extra.seasonAtQd ? { seasonAtQd: extra.seasonAtQd } : {}),
    ...(extra.now ? { now: extra.now } : {}),
    transaction: async (update, options) => {
      assert.equal(options.localAuthority, true);
      assert.ok(["holdings", "catalog"].includes(options.scope));
      const draft = structuredClone(data);
      let skipped = false;
      const result = await update(draft, { skip: (value) => { skipped = true; return value; } });
      if (!skipped) {
        if (nextError) throw nextError;
        if (options.scope === "catalog") assert.deepEqual(draft.holdings, data.holdings);
        else assert.deepEqual(draft.catalog, data.catalog);
        draft.meta.revision++;
        data = draft;
        writes++;
      }
      return result;
    } });
  return { get owner() { return data.holdings[0]; }, get catalog() { return data.catalog; },
    get meta() { return data.meta; }, get writes() { return writes; }, whispers, chats,
    failWith(error) { nextError = error; },
    command(type, action, buildingId, args = {}, fields = {}) {
      return { type, action, ...(buildingId ? { buildingId } : {}), args, operationId: `action-${++id}`,
        expectedRevision: data.meta.revision, holdingId: owner.id, ...fields };
    },
    run: (command, senderId = "player") => execute(command, { senderId, remote: true }) };
}
const confirm = (command, preview) => ({ ...command, confirmed: true, token: preview.token });
const operation = (fixture, buildingId, id) => fixture.owner.buildings.list.find((row) => row.id === buildingId)
  .production.operations.find((row) => row.id === id);
for (const [actor, type] of [["player", "instance-edit"], ["gm", "instance-edit"], ["gm", "gm-building-modify"]]) {
  const place = building("shop", [service("work"), service("off", { overtimeAllowed: false }), service("never", { overtimeKind: "none" })]);
  const test = fixture(holding([place], [person("staff", { volunteerLabor: true })]));
  const toggle = (overtimeAllowed) => test.command(type, "patch", place.id, { overtimeAllowed });
  const targets = () => describeBuildingWorkTargets(test.owner, test.owner.buildings.list[0]).map((row) => row.overtimeAllowed);
  assert.deepEqual(targets(), [false, false, false]);
  await test.run(toggle(true), actor);
  assert.deepEqual(targets(), [true, false, false]);
  const job = { ...work(place.id, "service:work", 6), overtimeQd: 2 };
  test.owner.people.list[0].workAllocations = [job];
  test.owner.workforcePlan.locks.push({ sourceId: place.id, functionId: job.functionId, personId: "staff" });
  const request = toggle(false);
  const prompt = await test.run(request, actor);
  assert.equal(prompt.requiresConfirmation, true);
  assert.equal(prompt.preview.labor[0].trims[0].overtimeAfter, 0);
  assert.equal(test.writes, 1);
  await assert.rejects(test.run({ ...request, confirmed: true, token: "stale" }, actor), conflict);
  await test.run(confirm(request, prompt), actor);
  assert.deepEqual(targets(), [false, false, false]);
  assert.deepEqual(test.owner.people.list[0].workAllocations, [{ ...job, overtimeQd: 0 }]);
  assert.equal(test.owner.workforcePlan.locks.length, 1);
}

{
  // Audit fix 3: overtimeOnly trimming an OT-only locked row reports the dropped lock in preview.removedLocks.
  const placeA = building("shop-a", [service("main")], { overtimeAllowed: true });
  const placeB = building("shop-b", [service("extra")], { overtimeAllowed: true });
  const owner = holding([placeA, placeB], [person("staff", {
    volunteerLabor: true,
    workAllocations: [work(placeA.id, "service:main", 6), { ...work(placeB.id, "service:extra", 0), overtimeQd: 2 }]
  })]);
  owner.workforcePlan.locks.push({ sourceId: placeB.id, functionId: "service:extra", personId: "staff" });
  const test = fixture(owner);
  const req = test.command("instance-edit", "patch", placeB.id, { overtimeAllowed: false });
  const edit = { operationId: "extra", patch: { enabled: false } };
  for (const operations of [null, [edit, edit], [{ ...edit, unexpected: true }], [{ ...edit, patch: { enabled: 123 } }]]) {
    const preview = test.command("instance-edit", "patch", placeB.id, { overtimeAllowed: false, operations });
    await assert.rejects(test.run({ ...preview, preview: true }, "player"), invalid);
  }
  assert.equal(test.writes, 0);
  const prompt = await test.run(req, "player");
  assert.equal(prompt.requiresConfirmation, true);
  assert.equal(prompt.preview.labor[0].removedLocks.length, 1);
  await test.run(confirm(req, prompt), "player");
  assert.equal(test.owner.workforcePlan.locks.length, 0);

  // Audit fix 7: spentWorkQd in cancelAllCraftBatches has no float drift (0.1 + 0.2 === 0.3).
  const batch = (id, units) => ({
    batchId: id, startedAtQd: 0, workUnitsDone: units, finishedAtQd: null,
    recipeSnapshot: { outputs: [{ resourceId: "wood", qty: 1 }], workQdTotal: 3, agingQd: 0, shelfLifeQd: null },
    inputReceipt: { refundableInputs: [{ resourceId: "stone", qty: 1, lotId: `l-${id}`, sourceRoomId: "outdoors", originalAgeQd: 0, shelfLifeQd: null }], fuelConsumedOnStart: [] }
  });
  const shop = building("float-shop", [{ id: "brew", kind: "craft", enabled: true, visibility: "public",
    recipe: { outputs: [{ resourceId: "wood", qty: 1 }], workQdTotal: 3, inputs: [{ resourceId: "stone", qty: 1 }], fuel: [] },
    activeBatches: [batch("b1", 1000), batch("b2", 2000)] }]);
  const testFloat = fixture(holding([shop], []));
  const cancelPrompt = await testFloat.run(testFloat.command("production", "cancelAllCraftBatches", shop.id, { operationId: "brew" }), "gm");
  assert.equal(cancelPrompt.preview.spentWorkQd, 0.3);
}

for (const hidden of ["worker", "operation", "lock"]) {
  const place = building("shop", [service("work", { visibility: hidden === "operation" ? "gm" : "public" })], { overtimeAllowed: true });
  const owner = holding([place], [person("staff", { visibility: hidden === "worker" ? "gm" : "public",
    workAllocations: [{ ...work(place.id, "service:work", 6), overtimeQd: 2 }] })]);
  if (hidden === "lock") owner.workforcePlan.locks.push({ sourceId: place.id, functionId: "service:work", personId: "staff", visibility: "gm" });
  const test = fixture(owner);
  await assert.rejects(test.run(test.command("instance-edit", "patch", place.id, { overtimeAllowed: false })), forbidden);
  assert.equal(test.writes, 0);
}

function addCrew(owner, members = [person("one"), person("two")], leader = person("boss", { traitsText: "Лидер", attributes: { wits: 4 } })) {
  owner.constructionCrews = [{ id: "crew", name: "Бригада", memberIds: members.map(({ id }) => id), leaderId: leader.id }];
  owner.people.list.push(...members, leader);
}

{
  const basePlan = building("shed", [], { lifecycle: "planned", buildTarget: 1, buildProgress: 0 });
  const prerequisites = building("needs-hall", [], { requiredBuildingIds: ["hall"] });
  const repair = building("repair", [], { condition: "damaged", buildTarget: 6, constructionCrewId: "crew" });
  const owner = holding([prerequisites, repair]);
  addCrew(owner);
  const test = fixture(owner, { buildings: [basePlan, prerequisites, building("private-plan", [], { visibility: "gm" })] });
  await assert.rejects(test.run(test.command("construction", "plan", null, { templateId: "needs-hall" })), conflict);
  await assert.rejects(test.run(test.command("construction", "plan", null, { templateId: "private-plan" })), forbidden);
  await assert.rejects(test.run(test.command("construction", "plan", null, { templateId: "shed", buildProgress: 4 })), invalid);
  const request = test.command("construction", "plan", null, { templateId: "shed" });
  const planned = await test.run(request);
  assert.equal(test.owner.buildings.list.at(-1).lifecycle, "planned");
  assert.deepEqual(await test.run(request), planned, "exact replay bypasses stale revision");
  assert.equal(test.writes, 1);
  test.owner.buildings.list.at(-1).visibility = "gm";
  await assert.rejects(test.run(request), forbidden);
  test.owner.buildings.list.at(-1).visibility = "public";
  const cancel = test.command("construction", "cancel", planned.buildingId);
  const preview = await test.run(cancel);
  const cancelled = await test.run(confirm(cancel, preview));
  assert.equal(test.owner.buildings.list.some((row) => row.id === planned.buildingId), false);
  assert.deepEqual(await test.run(confirm(cancel, preview)), cancelled, "removal can be replayed after the project is gone");
  const start = test.command("construction", "startRepair", "repair");
  await assert.rejects(test.run(start), forbidden);
  await test.run(start, "gm");
  assert.equal(test.owner.buildings.list.find((row) => row.id === "repair").repair.target, 2);
  const report = await test.run(test.command("construction", "roll", "repair", { crewId: "crew" }));
  assert.equal(report.completed, true);
  assert.equal(test.owner.buildings.list.find((row) => row.id === "repair").condition, "intact");
}

{
  const shop = building("shop", [craft("saw"), craft("secret", { visibility: "gm" }), service("orders")]);
  const warehouse = building("warehouse", [], { functions: { storage: true }, storage: { capacity: 100 } });
  const vault = building("vault", [], { visibility: "gm", functions: { storage: true }, storage: { capacity: 100 } });
  const owner = holding([shop, warehouse, vault], [], [stock("wood", "wood", 3), stock("fuel", "fuel-solid", 2)]);
  shop.production.operations[0] = stepCraftOperation(owner, shop, shop.production.operations[0], { currentQd: 0, workQd: 1 }).operation;
  const test = fixture(owner);
  for (const [mode, enabled, runLimit, drainOnly] of [["paused", false, null, false], ["runLimit", true, 3, false],
    ["drainOnly", true, null, true], ["continuous", true, null, false]]) {
    const args = { operationId: "saw", mode, ...(mode === "runLimit" ? { runLimit } : {}) };
    await test.run(test.command("production", "setCraftMode", "shop", args));
    const op = operation(test, "shop", "saw");
    assert.deepEqual([op.enabled, op.runLimit, op.drainOnly], [enabled, runLimit, drainOnly]);
  }
  const hidden = test.command("production", "configure", "shop", { operationId: "secret", patch: { enabled: false } });
  await assert.rejects(test.run(hidden), forbidden);
  await test.run(hidden, "gm");
  await assert.rejects(test.run(test.command("instance-edit", "patch", "shop", { name: "No partial write", operations: [
    { operationId: "saw", patch: { recipe: { inputs: [] } } }
  ] })), invalid);
  assert.equal(test.owner.buildings.list[0].name, "shop");
  const setRoom = (preferredRoomId) => test.command("instance-edit", "patch", "shop", { operations: [{ operationId: "saw", patch: { preferredRoomId } }] });
  await assert.rejects(test.run(setRoom("vault")), forbidden);
  const roomChange = setRoom("warehouse");
  await test.run(roomChange);
  test.owner.buildings.list.find((row) => row.id === "warehouse").visibility = "gm";
  await assert.rejects(test.run(roomChange), forbidden);
  await test.run(test.command("instance-edit", "patch", "shop", { name: "Пилорама" }), "gm");
  const serviceEdit = test.command("production", "configure", "shop", { operationId: "orders", patch: { enabled: false } });
  await test.run(serviceEdit);
  assert.equal(operation(test, "shop", "orders").enabled, false);
  await assert.rejects(test.run(test.command("production", "configure", "shop", { operationId: "orders", patch: { revenueMode: "fixed" } })), invalid);
  const batchId = operation(test, "shop", "saw").activeBatches[0].batchId;
  const cancel = test.command("production", "cancelCraftBatch", "shop", { operationId: "saw", batchId });
  const preview = await test.run(cancel);
  assert.equal(preview.preview.consumedFuelQty, 2);
  assert.equal(preview.preview.refunds[0].qty, 3);
  await assert.rejects(test.run({ ...cancel, confirmed: true, token: "outdated" }), conflict);
  const result = await test.run(confirm(cancel, preview));
  assert.deepEqual(await test.run(confirm(cancel, preview)), result);
  assert.equal(operation(test, "shop", "saw").activeBatches.length, 0);
  await assert.rejects(test.run({ ...cancel, args: { operationId: "saw", batchId: "different" } }), conflict);
  await assert.rejects(test.run(confirm(cancel, preview), "other"), conflict);
  await assert.rejects(test.run(test.command("instance-edit", "patch", "shop", { name: "T" }, { expectedRevision: 10 })), conflict);
  test.owner.gm.playersCanEditBuildings = false;
  await assert.rejects(test.run(test.command("instance-edit", "patch", "shop", { name: "T" })), forbidden);
}

{
  const farm = building("farm", [{ id: "field", kind: "agriculture", crops: [{ id: "grain", resourceId: "grain", outputQty: 4,
    seeds: [{ resourceId: "grain", qty: 2 }], sowingSeasons: ["spring"], sowingWorkQd: 2, growingQd: 4, harvestWorkQd: 2, expiryRule: "never" }] },
  { id: "herd", kind: "livestock", speciesId: "goats", herd: { adults: 2 } }]);
  const test = fixture(holding([farm], [], [stock("seed", "grain", 3)]));
  const herdSettings = (patch) => test.command("production", "configure", farm.id, { operationId: "herd", patch });
  await assert.rejects(test.run(herdSettings({ orders: { slaughterBreedingMales: 1 } })), invalid);
  await assert.rejects(test.run(herdSettings({ herd: { adults: 50 } })), invalid);
  await test.run(herdSettings({ feedingMode: "stored", orders: { slaughterQty: 1, shearQty: 1 } }));
  const herd = operation(test, farm.id, "herd");
  assert.equal(herd.feedingMode, "stored");
  assert.equal(herd.orders.slaughterQty, 1);
  assert.equal(herd.herd.adults, 2);
  await test.run(test.command("production", "startSowing", farm.id, { operationId: "field" }));
  assert.equal(operation(test, farm.id, "field").phase, "sowing");
  assert.equal(test.owner.storage.resources[0].qty, 1);
  await assert.rejects(test.run(test.command("production", "startSowing", farm.id, { operationId: "field" })), invalid);
  assert.equal(test.owner.storage.resources[0].qty, 1);
}

{
  const barracks = building("barracks", [service("work")], { functions: { storage: true, housing: true },
    storage: { capacity: 100 }, housing: { capacity: 10 } });
  const owner = holding([barracks], [person("p1", { home: "barracks", workAllocations: [work("barracks", "service:work", 4)] }),
    person("p2", { home: "barracks" })], [stock("timber", "wood", 2, "barracks")]);
  const withoutReservation = minimumStorageCapacityV74(owner, barracks.id);
  owner.special = { transportV2: { orders: [{ direction: "outbound", status: "scheduled",
    cargo: [{ rowId: "timber", lotId: "cargo-lot", batchId: "timber-lot", qty: 8 }] }] } };
  assert.ok(minimumStorageCapacityV74(owner, barracks.id) > withoutReservation);
  const test = fixture(owner);
  const patch = (args) => test.command("gm-building-modify", "patch", "barracks", args);
  await assert.rejects(test.run(patch({ labor: { capacityQd: 0 } })), forbidden);
  await assert.rejects(test.run(patch({ housing: { capacity: 1 } }), "gm"), conflict);
  await assert.rejects(test.run(patch({ storage: { capacity: Math.ceil(withoutReservation) } }), "gm"), conflict);
  const command = patch({ storage: { capacity: 0 }, housing: { capacity: 0 }, labor: { capacityQd: 0 } });
  const preview = await test.run(command, "gm");
  assert.equal(test.writes, 0);
  assert.equal(preview.requiresConfirmation, true);
  await test.run(confirm(command, preview), "gm");
  const updated = test.owner.buildings.list[0];
  assert.deepEqual([updated.storage.capacity, updated.housing.capacity, updated.labor.capacityQd], [0, 0, 0]);
  assert.equal(test.owner.people.list[0].workAllocations.length, 0);
  assert.equal(test.owner.people.list[0].home, "barracks");
  assert.equal(test.owner.storage.resources[0].qty, 2);
}

{
  const store = building("barn", [service("work")]);
  const owner = holding([store]);
  const goal = { sourceId: store.id, functionId: "service:work", preparedUnits: 1, visibility: "gm" };
  owner.workforcePlan.productionGoals.push(goal);
  const test = fixture(owner);
  const command = test.command("demolition", "demolish", store.id);
  await assert.rejects(test.run(command), forbidden);
  const gmPreview = await test.run(command, "gm");
  assert.equal(gmPreview.preview.labor.removedGoals.length, 1);
  assert.deepEqual(gmPreview.preview.labor.removedAllocations, []);
  assert.deepEqual(gmPreview.preview.labor.removedLocks, []);
  assert.equal(test.writes, 0);
  await assert.rejects(test.run(confirm(command, gmPreview)), forbidden);
  goal.visibility = "public";
  const preview = await test.run(command);
  assert.notEqual(preview.token, gmPreview.token);
  await assert.rejects(test.run(confirm(command, gmPreview)), conflict);
  const receipt = await test.run(confirm(command, preview));
  assert.equal(test.owner.workforcePlan.productionGoals.length, 0);
  assert.equal(test.owner.buildings.list.length, 0);
  assert.deepEqual(await test.run(confirm(command, preview)), receipt);
}

{
  const vault = building("secret-store", [craft("secret-mill", { visibility: "gm" })], { visibility: "gm", functions: { storage: true }, storage: { capacity: 20 } });
  const owner = holding([vault], [], [stock("wood", "wood", 10, vault.id), stock("coal", "fuel-solid", 2)]);
  vault.production.operations[0] = stepCraftOperation(owner, vault, vault.production.operations[0], { currentQd: 0, workQd: 1 }).operation;
  owner.storage.log.push({ id: "v73", kind: "note", resourceId: "wood", roomId: "outdoors", name: "Legacy", note: "Legacy" });
  const test = fixture(owner);
  const cancel = test.command("production", "cancelAllCraftBatches", vault.id, { operationId: "secret-mill" });
  const cancellation = await test.run(cancel, "gm");
  await test.run(confirm(cancel, cancellation), "gm");
  const demolition = test.command("demolition", "demolish", vault.id);
  await test.run(confirm(demolition, await test.run(demolition, "gm")), "gm");
  const saved = normalizeHoldingsPartition([test.owner], {});
  const reloaded = normalizeHoldingsPartition(JSON.parse(JSON.stringify(saved)), {})[0];
  assert.deepEqual(projectStorageLogV74(reloaded, users.player).map(({ id }) => id), ["v73"]);
  const log = projectStorageLogV74(reloaded, users.gm);
  assert.ok(log.some((row) => row.sourceId === vault.id && row.functionId === "craft:secret-mill" && row.visibility === "gm"));
  assert.ok(log.some((row) => row.operationId === demolition.operationId && row.sourceId === vault.id && row.visibility === "gm"));
  for (const key of ["sourceId", "functionId", "visibility"]) assert.equal(Object.hasOwn(log.find(({ id }) => id === "v73"), key), false);
}

{
  const test = fixture(holding([building("workshop")]));
  const command = test.command("instance-edit", "patch", "workshop", { notes: "Draft only" });
  test.failWith(Object.assign(new Error("GM diagnostic is private"), { code: COMMAND_ERROR.OUTCOME_UNKNOWN }));
  await assert.rejects(test.run(command), expected(COMMAND_ERROR.OUTCOME_UNKNOWN));
  assert.equal(test.whispers.length, 0);
  test.failWith(Object.assign(new Error("GM diagnostic is private"), { partialCommit: true }));
  await assert.rejects(test.run(command), (error) => error.code === COMMAND_ERROR.OUTCOME_UNKNOWN && !error.message.includes("GM diagnostic"));
  assert.equal(test.whispers.length, 1);
  assert.equal(test.whispers[0][2].gmOnly, true);
  assert.equal(test.writes, 0);
}

const runTenday = (owner, deps) => prepareTendaysV74({ data: { holdings: [owner], meta: {} }, holdingId: owner.id,
  qd: 40, operationId: "stage-3a" }, deps);

{
  const obligations = [{ id: "wage", kind: "wage", dueCopper: 300, meta: { assignments: [
    { sourceId: "office", normalQd: 2, effectiveDailyRateCopper: 10 },
    { sourceId: "external", overtimeQd: 2, effectiveDailyRateCopper: 10 }
  ] } }, { id: "operate", kind: "building-operating-upkeep", recipientId: "external" },
  { id: "internal", kind: "building-operating-upkeep", recipientId: "office" },
  { id: "base", kind: "building-base-upkeep", recipientId: "external" }];
  const finance = { finance: { obligations }, allocation: { payments: [["wage", 90], ["operate", 31], ["internal", 7], ["base", 80]]
    .map(([obligationId, amountCopper]) => ({ obligationId, amountCopper })) } };
  assert.deepEqual(personnelOfficeCashback(finance, ["office"], true), { copper: 9, baseCopper: 91, officePaidCopper: 37, officeIds: ["office"] });
  assert.equal(personnelOfficeCashback(finance, ["office"], false).copper, 0);
  const office = building("office", [service("hire", { fulfillsFunctions: ["income"], finance: { dailyRateCopper: 8, operatingUpkeepCopper: 3 } })],
    { templateId: "personnel-office" });
  const external = building("external", [service("work", { finance: { dailyRateCopper: 60, operatingUpkeepCopper: 10 } })], { baseUpkeepMonthlyCopper: 90 });
  const owner = holding([office, external], [person("manager", { workAllocations: [work("office", "service:hire", 4)] }),
    person("worker", { workAllocations: [work("external", "service:work", 4)] })], [], 500);
  const result = await runTenday(owner);
  assert.equal(result.ok, true);
  assert.equal(result.report.finance.personnelOfficeCashbackBaseCopper, 130);
  assert.equal(result.report.finance.personnelOfficeCashbackCopper, 13);
  assert.equal(result.report.finance.personnelOfficeCostCopper, 19);
  assert.equal(result.preparedHolding.storage.moneyCopper, 334);
}

{
  const project = building("private-wall", [], { lifecycle: "planned", visibility: "gm", buildTarget: 1, buildProgress: 0,
    constructionCrewId: "crew", materialCosts: [{ resourceId: "wood", qty: 3 }] });
  const wood = stock("timber", "wood", 4);
  wood.batches = [{ id: "old-timber", qty: 2, ageQd: 0 }, { id: "new-timber", qty: 2, ageQd: 0 }];
  const owner = holding([project], [], [wood], 500);
  addCrew(owner);
  const test = fixture(owner);
  const command = test.command("construction", "roll", project.id, { crewId: "crew" });
  await assert.rejects(test.run(command), forbidden);
  assert.equal((await test.run(command, "gm")).completed, true);
  assert.equal(test.owner.storage.resources[0].qty, 1);
  assert.ok(test.owner.storage.log.some((row) => row.sourceId === project.id && row.qty === -3 && row.visibility === "gm"));
  const tenday = await runTenday(owner, { rollConstructionDice: () => [6] });
  assert.equal(tenday.preparedHolding.storage.resources[0].qty, 1);
  assert.ok(tenday.preparedHolding.storage.log.some((row) => row.sourceId === project.id && row.qty === -3 && row.visibility === "gm"));
  assert.deepEqual(projectStorageLogV74(tenday.preparedHolding, users.player), []);
}

{
  const project = building("wall", [], { lifecycle: "planned", buildTarget: 20, buildProgress: 0, constructionCrewId: "crew" });
  const owner = holding([project], [], [], 388);
  addCrew(owner, [person("one"), person("two"), person("old", { traitsText: "Крепкий" }),
    person("z-current", { traitsText: "Мастеровой" }),
    person("vol", { traitsText: "Крепкий", volunteerLabor: true })]);
  const debt = (id, periodIndex, dueCopper = 5) => ({ id: `wage-${id}`, kind: "wage", recipientKind: "resident", recipientId: id, sourceId: id,
    periodIndex, periodKey: `tenday:${periodIndex}`, dueCopper, paidCopper: 0, status: "unpaid" });
  owner.finance = { obligations: [debt("old", 0), debt("z-current", 1, 500), debt("vol", 0)] };
  const expectedCrew = prepareConstructionCrewV74(owner, "crew", { blockedWorkerIds: new Set(["old", "z-current"]) });
  assert.deepEqual(expectedCrew.members.map(({ id }) => id), ["one", "two", "vol"]);
  assert.equal(expectedCrew.leader.id, "boss");
  assert.ok(expectedCrew.dice < prepareConstructionCrewV74(owner, "crew").dice);
  const pools = [];
  const rollConstructionDice = (pool) => { pools.push(pool); return [6]; };
  const result = await runTenday(owner, { rollConstructionDice });
  assert.deepEqual(pools, [expectedCrew.dice], "paid workers with old or unpaid current wage debt are excluded, while explicit volunteers with old debt still participate");
  assert.equal(result.preparedHolding.finance.obligations.find((row) => row.id === "wage-old").paidCopper, 5);
  assert.equal(result.preparedHolding.finance.obligations.find((row) => row.id === "wage-z-current").paidCopper, 0);
  assert.equal(result.preparedHolding.buildings.list[0].buildProgress, 1);
  assert.equal(result.report.construction.attempts, 1);
  owner.finance.obligations.push(debt("boss", 0));
  const blocked = await runTenday(owner, { rollConstructionDice });
  assert.equal(blocked.report.construction.attempts, 0);
  assert.equal(pools.length, 1, "raw crew lookup must not reintroduce a blocked leader");
}

{
  const project = building("paid-wall", [], { lifecycle: "planned", buildTarget: 20, buildProgress: 0, constructionCrewId: "crew" });
  const owner = holding([project]);
  addCrew(owner);
  let rolls = 0;
  const rollConstructionDice = () => { rolls++; return [6]; };
  const wages = (holding) => Object.fromEntries(holding.finance.obligations.filter(({ kind }) => kind === "wage")
    .map(({ recipientId, dueCopper, paidCopper }) => [recipientId, [dueCopper, paidCopper]]));
  const unpaid = await runTenday(owner, { rollConstructionDice });
  assert.deepEqual(wages(unpaid.preparedHolding), { one: [108, 0], two: [108, 0], boss: [162, 0] });
  assert.deepEqual([unpaid.report.construction.attempts, unpaid.preparedHolding.buildings.list[0].buildProgress, rolls], [0, 0, 0]);
  owner.constructionCrews[0].wageDailyCopper = 20;
  owner.people.list[0].financePriority = true;
  owner.people.list[1].wageDailyOverrideCopper = 7;
  owner.people.list[1].volunteerLabor = true;
  owner.storage.moneyCopper = 180;
  const partial = await runTenday(owner, { rollConstructionDice });
  assert.deepEqual(wages(partial.preparedHolding), { one: [180, 180], boss: [162, 0] });
  assert.equal(partial.report.construction.attempts, 0, "an unpaid foreman cannot lead paid workers and volunteers");
  owner.people.list[1].volunteerLabor = false;
  owner.storage.moneyCopper = 500;
  const paid = await runTenday(owner, { rollConstructionDice });
  assert.deepEqual(wages(paid.preparedHolding), { one: [180, 180], two: [63, 63], boss: [162, 162] });
  assert.deepEqual([paid.report.construction.attempts, paid.preparedHolding.buildings.list[0].buildProgress, rolls], [1, 1, 1]);
  owner.people.list[1].wageDailyOverrideCopper = 0;
  await assert.rejects(runTenday(owner, { rollConstructionDice }), /финансирования v74/);
  assert.equal(rolls, 1, "an invalid wage does not turn a builder into a volunteer");
}

{
  const op = service("collect", { revenueMode: "fixed", fixedIncomeCopper: 21, finance: { dailyRateCopper: 100 } });
  const owner = holding([building("tax", [op])], [person("collector", { workAllocations: [work("tax", "service:collect", 4)] })], [], 500);
  const first = await runTenday(owner);
  assert.equal(first.preparedHolding.storage.moneyCopper, 321);
  const prepared = structuredClone(first.preparedHolding);
  prepared.storage.moneyCopper = 534;
  const replay = (source, operationId = first.operationId) => prepareSingleTendayV74({ data: { holdings: [source], meta: {} },
    holdingId: source.id, operationId }, { projectTransport: () => assert.fail("repeat reached transport before checking the receipt") });
  const snapshot = structuredClone(prepared);
  const repeated = await replay(prepared, ` ${first.operationId} `);
  assert.equal(repeated.conflict, true);
  assert.equal(repeated.preparedHolding, undefined);
  assert.deepEqual(prepared, snapshot, "repeat preserves the 534 treasury, clock, service state and obligations");
  assert.equal(prepared.gm.calendaria.lastQd, 40);
  prepared.finance.settlementRuns = [];
  appendHoldingOperation(prepared, { type: "tenday", operationId: first.operationId });
  assert.equal((await replay(prepared)).conflict, true, "the holding operation log independently blocks a replay");
}

{
  for (const patch of [{ maxQd: 1 }, { enabled: false }, { minQd: 5 }, { overtimeAllowed: false }, null]) {
    const shop = building("workshop", [service("work", { maxQd: 4, minQd: 1, overtimeAllowed: true }), service("other")]);
    const job = { ...work(shop.id, "service:work", 4), ...(patch?.overtimeAllowed === false ? { normalQd: 3, overtimeQd: 1 } : {}) };
    const other = work(shop.id, "service:other", 2);
    const owner = holding([shop], [person("worker", { workAllocations: [job, other] })]);
    const goal = { sourceId: shop.id, functionId: job.functionId, preparedUnits: 1 };
    owner.workforcePlan.productionGoals.push(goal);
    owner.workforcePlan.locks.push({ sourceId: shop.id, functionId: job.functionId, personId: "worker" });
    const test = fixture(owner);
    const request = test.command("gm-building-modify", "patch", shop.id,
      { operations: [...(patch ? [{ ...shop.production.operations[0], ...patch }] : []), shop.production.operations[1]] });
    const preview = await test.run(request, "gm");
    assert.equal(preview.requiresConfirmation, true);
    const trimOnly = patch?.overtimeAllowed === false;
    assert.deepEqual(preview.preview.labor[0].removedAllocations, trimOnly ? [] : [job]);
    assert.deepEqual(preview.preview.labor[0].removedGoals, trimOnly ? [] : [goal]);
    assert.equal(preview.preview.labor[0].removedLocks.length, trimOnly ? 0 : 1);
    assert.equal(test.writes, 0);
    await assert.rejects(test.run({ ...request, confirmed: true, token: "stale" }, "gm"), conflict);
    await test.run(confirm(request, preview), "gm");
    assert.deepEqual(test.owner.people.list[0].workAllocations, trimOnly ? [{ ...job, overtimeQd: 0 }, other] : [other]);
    assert.deepEqual(test.owner.workforcePlan.productionGoals, trimOnly ? [goal] : []);
    assert.deepEqual(test.owner.workforcePlan.locks, trimOnly ? owner.workforcePlan.locks : []);
    assert.equal(operation(test, shop.id, "work")?.maxQd, patch ? patch.maxQd ?? 4 : undefined);
  }
}

{
  const warehouse = building("warehouse", [], { functions: { storage: true }, storage: { capacity: 100 } });
  const row = stock("booked-wood", "wood", 2, warehouse.id);
  const owner = holding([warehouse], [], [row]);
  const cargo = { rowId: row.id, batchId: row.batches[0].id, qty: 12 };
  owner.special = { market: { outbound: { orders: [{ status: "scheduled", cargoReservations: [cargo] }] } } };
  const test = fixture(owner);
  const shrink = (capacity) => test.command("gm-building-modify", "patch", warehouse.id, { storage: { capacity } });
  const unitLoad = minimumStorageCapacityV74(holding([warehouse], [], [row]), warehouse.id) / 2;
  assert.equal(minimumStorageCapacityV74(owner, warehouse.id), 12 * unitLoad);
  await assert.rejects(test.run(shrink(2), "gm"), conflict);
  await test.run(shrink(Math.ceil(12 * unitLoad)), "gm");
  const stored = test.owner.storage.resources[0];
  stored.qty += 4;
  stored.batches.push({ id: "unreserved-lot", qty: 4, ageQd: 0 });
  assert.equal(minimumStorageCapacityV74(test.owner, warehouse.id), 16 * unitLoad, "an unrelated lot cannot cover the reserved lot's shortfall");
  await assert.rejects(test.run(shrink(Math.ceil(12 * unitLoad)), "gm"), conflict);
}

{
  const room = building("receiving", [service("warehouse-operation", { fulfillsFunctions: ["storage"] })],
    { functions: { storage: true }, storage: { capacity: 100 } });
  const factory = building("mill", [craft("saw", { preferredRoomId: room.id })]);
  const owner = holding([factory, room], [], [stock("wood", "wood", 3), stock("fuel", "fuel-solid", 2)]);
  const test = fixture(owner);
  const edit = (type) => {
    const settings = { operationId: "saw", patch: { preferredRoomId: room.id } };
    return type === "production" ? test.command(type, "configure", factory.id, settings)
      : test.command(type, "patch", factory.id, { operations: [settings] });
  };
  const place = () => {
    const locations = [];
    const result = stepCraftOperation(structuredClone(test.owner), factory, factory.production.operations[0], { workQd: 4, currentQd: 1 },
      { storeOutput: (_draft, row) => { locations.push(row.roomId); } });
    assert.equal(result.completed.length, 1);
    return locations;
  };
  assert.deepEqual(place(), [room.id]);
  const requests = [edit("production")];
  await test.run(requests[0]);
  requests.push(edit("instance-edit"));
  await test.run(requests[1]);
  for (const patch of [{ enabled: false, visibility: "public" }, { enabled: true, visibility: "gm" }]) {
    Object.assign(operation(test, room.id, "warehouse-operation"), patch);
    assert.deepEqual(place(), ["outdoors"]);
    for (const type of ["production", "instance-edit"]) await assert.rejects(test.run(edit(type)), forbidden);
    for (const request of requests) await assert.rejects(test.run(request), forbidden);
  }
  await test.run(edit("production"), "gm");
}

{
  for (const requirement of ["prerequisites", "prerequisitesAny", "requiredBuildingIds", "requiredAnyBuildingIds"]) {
    const support = building("support-instance", [], { templateId: "support-template" });
    const shell = requirement.startsWith("required");
    const consumer = building("public-consumer", [service("hidden-service", shell ? {} : { visibility: "gm",
      [requirement]: [{ buildingId: support.templateId }] })], shell ? { visibility: "gm", [requirement]: [support.templateId] } : {});
    const owner = holding([support, consumer]);
    assert.deepEqual(planBuildingDemolitionV74(owner, support.id, { user: users.player }), { ok: false, blocked: true });
    const test = fixture(owner);
    const request = test.command("demolition", "demolish", support.id);
    await assert.rejects(test.run(request), forbidden);
    const gm = await test.run(request, "gm");
    assert.deepEqual(gm.preview.affected.dependents, [{ sourceId: consumer.id, ...(shell ? {} : { functionId: "service:hidden-service" }) }]);
    await assert.rejects(test.run(confirm(request, gm)), forbidden);
    assert.equal(test.writes, 0);
  }
}

{
  for (const [extra, expectedWarning] of [[{ prerequisites: [{ buildingId: "missing" }] }, "prerequisites"],
    [{ consumables: [{ resourceId: "wood", qty: 1 }] }, "consumables"],
    [{ consumables: [{ resourceId: "wood", qty: 1 }], prerequisites: [{ buildingId: "supplier" }] }, null]]) {
    const offices = ["office-a", "office-b"].map((id) => building(id, [service("hire", { fulfillsFunctions: ["income"],
      finance: { dailyRateCopper: 8, operatingUpkeepCopper: 3 }, ...extra })], { templateId: "personnel-office", baseUpkeepMonthlyCopper: 15 }));
    const external = building("supplier", [service("work", { finance: { dailyRateCopper: 60, operatingUpkeepCopper: 10 } })],
      { baseUpkeepMonthlyCopper: 90 });
    const workers = offices.map(({ id }) => person(`${id}-clerk`, { workAllocations: [work(id, "service:hire", 4)] }));
    const owner = holding([...offices, external], [...workers, person("external", { workAllocations: [work(external.id, "service:work", 4)] })],
      expectedWarning ? [] : [stock("supplies", "wood", 2)], 500);
    const result = await runTenday(owner);
    const operating = result.report.production.operations.filter(({ functionId }) => functionId === "service:hire");
    assert.deepEqual(operating.map(({ workQd }) => workQd), expectedWarning ? [0, 0] : [4, 4]);
    assert.deepEqual(operating.map(({ warnings }) => warnings), expectedWarning ? [[expectedWarning], [expectedWarning]] : [[], []]);
    assert.equal(result.report.finance.personnelOfficeCashbackCopper, expectedWarning ? 0 : 13);
    assert.equal(result.report.finance.personnelOfficeCashbackBaseCopper, expectedWarning ? 0 : 130);
    assert.equal(result.report.finance.personnelOfficeCostCopper, 48, "only actually paid costs are counted and both offices are excluded from the base");
    assert.equal(result.preparedHolding.storage.moneyCopper, expectedWarning ? 292 : 305);
  }
}

{
  const house = building("house-id", [], { name: "Old House", functions: { housing: true }, housing: { capacity: 2 } });
  const owner = holding([house], [person("legacy", { home: house.name, workAssignment: house.name }),
    person("stable", { homeBuildingId: house.id, home: "Stale label", workAssignment: house.id })]);
  const test = fixture(owner);
  const shrink = () => test.command("gm-building-modify", "patch", house.id, { housing: { capacity: 1 } });
  await assert.rejects(test.run(shrink(), "gm"), conflict, "the stable ID counts even with a stale legacy label");
  for (const [type, name, actor] of [["instance-edit", "New House", "player"], ["gm-building-modify", "Newest House", "gm"]]) {
    await test.run(test.command(type, "patch", house.id, { name }), actor);
    assert.deepEqual(test.owner.people.list.map(({ homeBuildingId, home, workAssignment }) => [homeBuildingId, home, workAssignment]),
      [[house.id, name, name], [house.id, name, house.id]]);
    assert.equal(test.owner.buildings.list[0].name, name);
    await assert.rejects(test.run(shrink(), "gm"), conflict);
    assert.equal(test.owner.buildings.list[0].housing.capacity, 2);
  }
  // CodeRabbit PR #36 regression checks
  // 1. Renaming one of two same-named buildings does not steal residents or workers of the sibling building
  const houseA = building("house-a", [], { name: "Дом", functions: { housing: true }, housing: { capacity: 4 } });
  const houseB = building("house-b", [], { name: "Дом", functions: { housing: true }, housing: { capacity: 4 } });
  const dupOwner = holding([houseA, houseB], [
    person("in-a", { homeBuildingId: houseA.id, home: "Дом", workAssignment: houseA.id }),
    person("in-b", { homeBuildingId: houseB.id, home: "Дом", workAssignment: "Дом" }),
    person("legacy-ambiguous", { home: "Дом", workAssignment: "Дом" })
  ]);
  const dupTest = fixture(dupOwner);
  await dupTest.run(dupTest.command("instance-edit", "patch", houseA.id, { name: "Северный дом" }));
  assert.deepEqual(dupTest.owner.people.list.map(({ homeBuildingId, home, workAssignment }) => [homeBuildingId ?? null, home, workAssignment]), [
    [houseA.id, "Северный дом", houseA.id],
    [houseB.id, "Дом", "Дом"],
    [null, "Дом", "Дом"]
  ]);

  // 2. Construction crew labor respects holdingNormalLaborQd / options.baseNormalQd (including 0)
  const site = building("site-budget", [], { lifecycle: "planned", buildTarget: 2, buildProgress: 0, constructionCrewId: "crew" });
  const shop = building("shop-budget", [craft("saw")]);
  const budgetOwner = holding([site, shop], []);
  addCrew(budgetOwner, [person("builder", { workAllocations: [work("shop-budget", "craft:saw", 4)] })],
    person("foreman", { traitsText: "Лидер", attributes: { wits: 4 } }));
  const reduced = planProductionLabor(budgetOwner, { baseNormalQd: 10 });
  assert.deepEqual(reduced.constructionWorkers.map((row) => [row.id, row.assignments[0].normalQd]), [["builder", 10], ["foreman", 10]]);
  const zeroBudget = planProductionLabor(budgetOwner, { baseNormalQd: 0 });
  assert.deepEqual(zeroBudget.constructionWorkers, []);
  assert.deepEqual(zeroBudget.workers, []);

  // 3. Invalid livestock order returns clear COMMAND_ERROR.INVALID message without mutating orders
  const pen = building("pen-order", [{ id: "goats", kind: "livestock", speciesId: "goats",
    herd: { adults: 4, breedingMales: 2 }, orders: { slaughterQty: 2, slaughterBreedingMales: 2, shearQty: 0 } }]);
  const penTest = fixture(holding([pen]));
  await assert.rejects(
    penTest.run(penTest.command("production", "configure", pen.id, { operationId: "goats", patch: { orders: { slaughterQty: 1 } } })),
    { code: COMMAND_ERROR.INVALID, message: "Недопустимые параметры заказа скота." }
  );
  assert.equal(operation(penTest, pen.id, "goats").orders.slaughterQty, 2);

  // 4. Zero-yield horse slaughter is rejected for players and requires GM confirmation for culling.
  const stables = building("stables-guard", [{ id: "horses", kind: "livestock", speciesId: "horses",
    herd: { adults: 3, breedingMales: 0 }, orders: { slaughterQty: 0, slaughterBreedingMales: 0, shearQty: 0 } }]);
  const horseTest = fixture(holding([stables]));
  await assert.rejects(
    horseTest.run(horseTest.command("production", "configure", stables.id, { operationId: "horses", patch: { orders: { slaughterQty: 1 } } }), "player"),
    { code: COMMAND_ERROR.INVALID, message: /не даёт мяса/ }
  );
  assert.equal(operation(horseTest, stables.id, "horses").orders.slaughterQty, 0);
  const gmHorsePreview = await horseTest.run(horseTest.command("production", "configure", stables.id, { operationId: "horses", patch: { orders: { slaughterQty: 1 } } }), "gm");
  assert.equal(gmHorsePreview.requiresConfirmation, true, "GM zero-yield horse culling requires explicit confirmation");
  assert.equal(gmHorsePreview.preview?.kind, "zero-yield-slaughter");
  assert.equal(operation(horseTest, stables.id, "horses").orders.slaughterQty, 0);
  const gmHorseConfirmed = await horseTest.run({
    ...horseTest.command("production", "configure", stables.id, { operationId: "horses", patch: { orders: { slaughterQty: 1 } } }),
    confirmed: true, token: gmHorsePreview.token
  }, "gm");
  assert.equal(gmHorseConfirmed.ok, true);
  assert.equal(operation(horseTest, stables.id, "horses").orders.slaughterQty, 1);
  assert.equal(operation(horseTest, stables.id, "horses").orders.allowZeroYieldSlaughter, true);

  // Astra review regressions:
  // 4b. Unconfirmed zero-yield order must not become authorized via unrelated configure field edits,
  //     and instance-edit.patch must require confirmation before authorizing zero-yield horse culling.
  const unapprovedStables = building("stables-unapproved", [{ id: "horses", kind: "livestock", speciesId: "horses",
    herd: { adults: 3, breedingMales: 0 }, orders: { slaughterQty: 1, slaughterBreedingMales: 0, shearQty: 0 } }]);
  const unapprovedTest = fixture(holding([unapprovedStables]));
  await unapprovedTest.run(unapprovedTest.command("production", "configure", unapprovedStables.id,
    { operationId: "horses", patch: { feedingMode: "stored" } }), "gm");
  assert.equal(operation(unapprovedTest, unapprovedStables.id, "horses").orders.allowZeroYieldSlaughter, undefined,
    "changing feedingMode alone must never silently approve an unconfirmed zero-yield horse slaughter order");

  const patchStables = building("stables-instance-patch", [{ id: "horses", kind: "livestock", speciesId: "horses",
    herd: { adults: 3, breedingMales: 0 }, orders: { slaughterQty: 0, slaughterBreedingMales: 0, shearQty: 0 } }]);
  const patchTest = fixture(holding([patchStables]));
  const patchCmd = patchTest.command("instance-edit", "patch", patchStables.id, {
    operations: [{ operationId: "horses", patch: { orders: { slaughterQty: 1 } } }]
  });
  const patchPrompt = await patchTest.run(patchCmd, "gm");
  assert.equal(patchPrompt.requiresConfirmation, true, "instance-edit.patch must require confirmation for zero-yield horse culling");
  assert.equal(patchPrompt.preview?.zeroYieldSlaughter?.[0]?.speciesId, "horses");
  assert.equal(operation(patchTest, patchStables.id, "horses").orders.slaughterQty, 0);
  const patchDone = await patchTest.run({ ...patchCmd, confirmed: true, token: patchPrompt.token }, "gm");
  assert.equal(patchDone.ok, true);
  assert.equal(operation(patchTest, patchStables.id, "horses").orders.slaughterQty, 1);
  assert.equal(operation(patchTest, patchStables.id, "horses").orders.allowZeroYieldSlaughter, true);

  // 4c. Full herd transfer to an empty pen moves and resets prepaid periodic careCreditNumerator.
  const penSrc = building("rabbit-src", [{ id: "herd", kind: "livestock", speciesId: "rabbits",
    herd: { adults: 6, breedingMales: 1, feedCreditNumerator: 12, careCreditNumerator: 8 } }]);
  const penDst = building("rabbit-dst", [{ id: "herd", kind: "livestock", speciesId: "rabbits",
    herd: { adults: 0, breedingMales: 0, feedCreditNumerator: 0, careCreditNumerator: 0 } }]);
  const transferTest = fixture(holding([penSrc, penDst]));
  const moved = await transferTest.run(transferTest.command("production", "transferLivestock", penSrc.id, {
    operationId: "herd", adults: 6, breedingMales: 1, targetBuildingId: penDst.id, targetOperationId: "herd"
  }), "gm");
  assert.equal(moved.ok, true);
  assert.equal(operation(transferTest, penDst.id, "herd").herd.careCreditNumerator, 8,
    "full transfer to an empty pen preserves prepaid careCreditNumerator");
  assert.equal(operation(transferTest, penSrc.id, "herd").herd.careCreditNumerator, 0,
    "full transfer to an empty pen resets careCreditNumerator on the emptied source");

  // PR #84 deep audit regressions:
  // 4d. Player saving feedingMode alongside visible orders.shearQty on Horse Stable must succeed when GM has active approved slaughter.
  const playerHorseSave = await horseTest.run(horseTest.command("production", "configure", stables.id, {
    operationId: "horses", patch: { feedingMode: "stored", orders: { shearQty: 0 } }
  }), "player");
  assert.equal(playerHorseSave.ok, true, "player must not be blocked from saving feedingMode when form includes orders.shearQty alongside GM-approved horse slaughter");
  assert.equal(operation(horseTest, stables.id, "horses").feedingMode, "stored");
  assert.equal(operation(horseTest, stables.id, "horses").orders.slaughterQty, 1);
  assert.equal(operation(horseTest, stables.id, "horses").orders.allowZeroYieldSlaughter, true);

  // 4e. GM production.configure must validate invalid horse orders before prompting for zero-yield confirmation.
  await assert.rejects(
    horseTest.run(horseTest.command("production", "configure", stables.id, {
      operationId: "horses", patch: { orders: { slaughterQty: 2, slaughterBreedingMales: 5 } }
    }), "gm"),
    { code: COMMAND_ERROR.INVALID },
    "invalid slaughterBreedingMales > slaughterQty must reject immediately instead of showing confirmation dialog"
  );

  // 4f. Settling livestock into an empty pen clears leftover prepaid care/feed credits from any prior slaughtered herd.
  const emptyPen = building("rabbit-stale", [{ id: "herd", kind: "livestock", speciesId: "rabbits",
    herd: { adults: 0, breedingMales: 0, feedCreditNumerator: 15, careCreditNumerator: 8, productionRemainders: { eggs: 0, milk: 50 } } }]);
  const settleTest = fixture(holding([emptyPen], [], [stock("live-rab", "live-rabbits", 4, "outdoors")]));
  const settled = await settleTest.run(settleTest.command("production", "settleLivestock", emptyPen.id, {
    operationId: "herd", speciesId: "rabbits", adults: 4, breedingMales: 1
  }), "gm");
  assert.equal(settled.ok, true);
  assert.equal(operation(settleTest, emptyPen.id, "herd").herd.careCreditNumerator, 0);
  assert.equal(operation(settleTest, emptyPen.id, "herd").herd.feedCreditNumerator, 0);

  // 4g. Partial transfer into an empty pen clears stale destination care/feed credit instead of letting new animals inherit old credit.
  const partialSrc = building("rabbit-psrc", [{ id: "herd", kind: "livestock", speciesId: "rabbits",
    herd: { adults: 6, breedingMales: 1, feedCreditNumerator: 12, careCreditNumerator: 8 } }]);
  const partialDst = building("rabbit-pdst", [{ id: "herd", kind: "livestock", speciesId: "rabbits",
    herd: { adults: 0, breedingMales: 0, feedCreditNumerator: 15, careCreditNumerator: 6 } }]);
  const partialTransferTest = fixture(holding([partialSrc, partialDst]));
  const partialMoved = await partialTransferTest.run(partialTransferTest.command("production", "transferLivestock", partialSrc.id, {
    operationId: "herd", adults: 2, breedingMales: 0, targetBuildingId: partialDst.id, targetOperationId: "herd"
  }), "gm");
  assert.equal(partialMoved.ok, true);
  assert.equal(operation(partialTransferTest, partialDst.id, "herd").herd.careCreditNumerator, 0,
    "partial transfer into an empty pen must clear stale destination careCreditNumerator");
  assert.equal(operation(partialTransferTest, partialDst.id, "herd").herd.feedCreditNumerator, 0,
    "partial transfer into an empty pen must clear stale destination feedCreditNumerator");
  assert.equal(operation(partialTransferTest, partialSrc.id, "herd").herd.careCreditNumerator, 8,
    "partial transfer leaves remaining source herd's own careCreditNumerator intact");
}

const profile = (minimum) => ({ source: "custom", admission: { hard: true, clauses: [[{ attribute: "strength", minimum }]] } });

{
  const place = building("complete-shell", [service("visits")], { functions: { storage: true, housing: true } });
  const test = fixture(holding([place]));
  const patch = {
    name: "Дом совета", notes: "Заметки", description: "Описание", icon: "fa-solid fa-house", img: "house.webp",
    operations: [service("guests")], visibility: "gm", audioTrack: "song.ogg", audio: { mode: "file", src: "song.ogg" }, medical: { maxPatients: 3 },
    contents: [{ id: "banner", name: "Знамя", qty: 1, capacity: 2, notes: "В зале" }],
    constructionCrewId: "crew", hiringProfile: "workers", overtimeAllowed: true, repeatSettlementEffects: true, lifecycle: "disabled", condition: "damaged",
    buildProgress: 2, buildTarget: 6, buildDifficulty: 3, materialCosts: [{ resourceId: "wood", qty: 1 }],
    repair: { active: false, fromCondition: "damaged", progress: 1, target: 3, startedAt: "date" },
    baseUpkeepMonthlyCopper: 3, operatingUpkeepMonthlyCopper: 2, wageDailyCopper: 1, bonuses: { food: 1 },
    requirements: { war: 2 }, requiredBuildingIds: ["well"], requiredAnyBuildingIds: ["wall"],
    prerequisiteModes: { well: "construction", wall: "service" }, defense: { base: 2, workerStep: 1 },
    storage: { profileId: "food", shelfLifeMultiplier: 2, capacity: 40 }, housing: { capacity: 5, quality: 2, comfort: 1 },
    functions: { defense: true, storage: true, housing: true }, activation: { minOperationalQd: 2, anyWorkingFunction: true },
    workerProfile: profile(2), workerAdmissionOverrideIds: ["worker"], special: { kind: "fasti-shop", data: { custom: true } },
    labor: { capacityQd: 80 }, service: { leisure: { functionId: "culture", kind: "hospitality", capacity: 15, qdPerCapacity: 1, maxBonus: 6 } }
  };
  assert.deepEqual(Object.keys(patch).sort(), [...BUILDING_FIELD_POLICY.gm.gmInstance].sort());
  const edit = (args, fields) => test.command("gm-building-modify", "patch", place.id, args, fields);
  await assert.rejects(test.run(edit(patch)), forbidden);
  await assert.rejects(test.run(edit({ storage: { capacity: -1 } }), "gm"), invalid);
  await assert.rejects(test.run(edit({ templateId: "replacement" }), "gm"), invalid);
  await test.run(edit(patch), "gm");
  const changed = test.owner.buildings.list[0];
  for (const [field, value] of Object.entries(patch)) {
    if (field === "operations") assert.deepEqual(changed.production, normalizeBuildingProduction({ production: { version: 2, operations: value } }));
    else if (field === "workerProfile") assert.deepEqual(changed.workerProfile.admission.clauses, value.admission.clauses);
    else if (field === "labor") assert.deepEqual(changed.labor, { version: 2, ...value });
    else assert.deepEqual(changed[field], value, field);
  }
}

for (const patch of [{ lifecycle: "disabled" }, { condition: "destroyed" }, { repair: { active: true, target: 3, fromCondition: "damaged" } },
  { functions: { defense: false } }, { labor: { capacityQd: 0 } }]) {
  const place = building("post", [], { functions: { defense: true } });
  const allocation = work(place.id, "defense", 2);
  const owner = holding([place], [person("guard", { workAllocations: [allocation] })]);
  owner.workforcePlan.productionGoals = [{ sourceId: place.id, functionId: "defense", preparedUnits: 1 }];
  const test = fixture(owner);
  const request = test.command("gm-building-modify", "patch", place.id, patch);
  const preview = await test.run({ ...request, preview: true }, "gm");
  assert.equal(preview.requiresConfirmation, true);
  assert.deepEqual(preview.preview.labor[0].removedAllocations, [allocation]);
  assert.equal(preview.preview.labor[0].removedGoals.length, 1);
  assert.deepEqual(await test.run({ ...request, confirmed: true }, "gm"), preview);
  await assert.rejects(test.run({ ...request, confirmed: true, token: "stale" }, "gm"), conflict);
  assert.equal(test.writes, 0);
  assert.deepEqual(test.owner, owner);
  await test.run(confirm(request, preview), "gm");
  assert.deepEqual(test.owner.people.list[0].workAllocations, []);
  assert.deepEqual(test.owner.workforcePlan.productionGoals, []);
}

for (const target of ["building", "operation", "override"]) {
  const sourceId = "shop";
  const functionId = "service:help";
  const place = building(sourceId, [service("help")],
    target === "override" ? { workerProfile: profile(4), workerAdmissionOverrideIds: ["rookie"] } : {});
  const owner = holding([place], [person("rookie", { attributes: { strength: 2 }, workAllocations: [work(sourceId, functionId, 2)] }),
    person("expert", { attributes: { strength: 5 }, workAllocations: [work(sourceId, functionId, 2)] })]);
  owner.workforcePlan.locks = ["rookie", "expert"].map((personId) => ({ personId, sourceId, functionId }));
  owner.workforcePlan.productionGoals = [{ sourceId, functionId, preparedUnits: 3 }];
  const test = fixture(owner);
  const patch = { building: { workerProfile: profile(4) }, operation: { operations: [service("help", { admissionProfile: profile(4) })] },
    override: { workerAdmissionOverrideIds: [] } }[target];
  const request = test.command("gm-building-modify", "patch", sourceId, patch);
  const prompt = await test.run(request, "gm");
  assert.equal(prompt.requiresConfirmation, true);
  assert.deepEqual(prompt.preview.labor[0].personIds, ["rookie"]);
  assert.deepEqual(prompt.preview.labor[0].removedLocks.map((row) => row.personId), ["rookie"]);
  assert.deepEqual(prompt.preview.labor[0].removedGoals, []);
  assert.deepEqual(test.owner, owner);
  const applied = await test.run(confirm(request, prompt), "gm");
  assert.deepEqual(await test.run(confirm(request, prompt), "gm"), applied);
  assert.deepEqual(test.owner.people.list.map((row) => row.workAllocations.length), [0, 1]);
  assert.deepEqual(test.owner.workforcePlan.locks.map((row) => row.personId), ["expert"]);
  assert.equal(test.owner.workforcePlan.productionGoals.length, 1);
}

{
  const owner = holding(["a", "secret", "b", "vault", "c"].map((id) =>
    building(id, [], { visibility: ["secret", "vault"].includes(id) ? "gm" : "public" })));
  const test = fixture(owner);
  const reorder = (buildingIds, fields) => test.command("instance-edit", "reorder", null, { buildingIds }, fields);
  const order = () => test.owner.buildings.list.map(({ id }) => id);
  for (const id of ["secret", "absent"]) await assert.rejects(test.run(reorder(["a", "b", id])), forbidden);
  await assert.rejects(test.run(reorder(["a", "b", "secret"], { expectedRevision: 9 })), forbidden);
  await assert.rejects(test.run(reorder(["a", "b", "b"])), invalid);
  const request = reorder(["c", "a", "b"]);
  const result = await test.run(request);
  assert.deepEqual(result.buildingIds, ["c", "a", "b"]);
  assert.deepEqual(order(), ["c", "secret", "a", "vault", "b"]);
  assert.deepEqual(await test.run(request), result);
  await assert.rejects(test.run({ ...request, args: { buildingIds: ["c", "b", "a"] } }), conflict);
  await assert.rejects(test.run(request, "other"), conflict);
  test.owner.buildings.list[2].visibility = "gm";
  await assert.rejects(test.run(request), forbidden);
  test.owner.buildings.list[2].visibility = "public";
  const removed = test.owner.buildings.list.pop();
  await assert.rejects(test.run(request), forbidden);
  test.owner.buildings.list.push(removed);
  test.owner.gm.playersCanEditBuildings = false;
  await assert.rejects(test.run(reorder(["c", "a", "b"])), forbidden);
  const gmOrder = ["vault", "b", "c", "a", "secret"];
  const gmRequest = reorder(gmOrder);
  const gmResult = await test.run(gmRequest, "gm");
  assert.deepEqual(await test.run(gmRequest, "gm"), gmResult);
  assert.deepEqual(order(), gmOrder);
  assert.equal(test.writes, 2);
}

{
  const owner = holding([building("untouched")]);
  const test = fixture(owner, { buildings: [building("other-template")], resources: [] });
  const issue = (action, args, fields = {}) => {
    const { holdingId: _holdingId, ...command } = test.command("gm-template-modify", action, null, args, fields);
    return command;
  };
  const template = { id: "plan", name: "Новый чертёж", production: { version: 2, operations: [service("hall")] } };
  const create = issue("create", { template });
  for (const action of ["create", "patch", "delete", "toggleUnlock"]) await assert.rejects(test.run(issue(action, {})), forbidden);
  await assert.rejects(test.run(issue("create", { template }, { expectedRevision: 9 }), "gm"), conflict);
  for (const legacy of ["productionLines", "income", "agriculture", "livestock"]) {
    await assert.rejects(test.run(issue("create", { template: { ...template, [legacy]: {} } }), "gm"), /устаревшие поля/);
  }
  const duplicateOps = [service("same"), service("same")];
  const duplicateFunctions = [service("same", { fulfillsFunctions: ["income"] }), service("other", { fulfillsFunctions: ["income"] })];
  for (const operations of [duplicateOps, duplicateFunctions, [service("same", { fulfillsFunctions: ["income", "income"] })]]) {
    const bad = { ...template, production: { version: 2, operations } };
    await assert.rejects(test.run(issue("create", { template: bad }), "gm"), invalid);
  }
  assert.equal(test.writes, 0);
  const created = await test.run(create, "gm");
  assert.deepEqual(await test.run(create, "gm"), created);
  await assert.rejects(test.run(create, "gm2"), conflict);
  await assert.rejects(test.run({ ...create, args: { template: { ...template, name: "Другое" } } }, "gm"), conflict);
  await assert.rejects(test.run(issue("create", { template }), "gm"), conflict);
  await assert.rejects(test.run(issue("patch", { templateId: template.id, patch: { productionLines: [] } }), "gm"), invalid);
  const edits = issue("patch", { templateId: template.id, patch: { name: "Приёмная", requiredBuildingIds: ["other-template"] } });
  const patched = await test.run(edits, "gm");
  assert.deepEqual(await test.run(edits, "gm"), patched);
  const access = issue("toggleUnlock", { templateId: template.id, unlocked: false, visibility: "gm" });
  const toggled = await test.run(access, "gm");
  assert.deepEqual(await test.run(access, "gm"), toggled);
  assert.deepEqual(test.catalog.buildings.at(-1), {
    ...template, name: "Приёмная", unlocked: false, visibility: "gm", requiredBuildingIds: ["other-template"],
    production: normalizeBuildingProduction(template)
  });
  const remove = issue("delete", { templateId: template.id });
  const prompt = await test.run({ ...remove, preview: true }, "gm");
  assert.equal(prompt.requiresConfirmation, true);
  assert.deepEqual(prompt.preview, { templateId: template.id, name: "Приёмная" });
  assert.deepEqual(await test.run({ ...remove, confirmed: true }, "gm"), prompt);
  await assert.rejects(test.run({ ...remove, confirmed: true, token: "old" }, "gm"), conflict);
  assert.equal(test.writes, 3);
  const deleted = await test.run(confirm(remove, prompt), "gm");
  assert.deepEqual(await test.run(confirm(remove, prompt), "gm"), deleted);
  assert.deepEqual(test.catalog.buildings.map(({ id }) => id), ["other-template"]);
  assert.deepEqual(test.owner, owner);
  assert.equal(test.writes, 4);
  assert.equal(test.meta.catalogOperations.length, 4);
  test.meta.catalogOperations = Array.from({ length: 250 }, (_, index) => ({ operationId: `older-${index}` }));
  await test.run(issue("create", { template }), "gm");
  assert.equal(test.meta.catalogOperations.length, 250);
  assert.equal(test.meta.catalogOperations[0].operationId, "older-1");
  test.failWith(Object.assign(new Error("private diagnostic"), { partialCommit: true }));
  await assert.rejects(test.run(issue("toggleUnlock", { templateId: template.id, visibility: "gm" }), "gm"), expected(COMMAND_ERROR.OUTCOME_UNKNOWN));
  assert.equal(test.whispers.length, 1);
  const [whisperHolding, message, options] = test.whispers[0];
  assert.equal(whisperHolding, undefined);
  assert.match(message.content, /каталога/);
  assert.deepEqual(options, { gmOnly: true });

  const liveExecutor = createBuildingOperationExecutor({ userById: (id) => users[id] });
  const previousGame = globalThis.game;
  const settingsAccesses = [];
  try {
    globalThis.game = { user: users.player, users: [{ ...users.gm, active: true }], settings: {
      get: (_module, key) => settingsAccesses.push(["get", key]),
      set: (_module, key) => settingsAccesses.push(["set", key])
    } };
    await assert.rejects(liveExecutor(create, { senderId: users.player.id, remote: true }), forbidden);
    await assert.rejects(liveExecutor(create, { senderId: "gm", remote: true }), { code: "execution-failed" });
    assert.deepEqual(settingsAccesses, [], "Even a GM request delivered to a player client must stop at the local authority boundary");
  } finally {
    if (previousGame === undefined) delete globalThis.game;
    else globalThis.game = previousGame;
  }
}

{
  const root = normalizeSkyholdData();
  root.catalog.buildings = [];
  root.meta = makeStorageCommitMeta(root.meta, { writeId: "before-catalog-edit", holdings: root.holdings, catalog: root.catalog, complete: true });
  const settingsRows = new Map([[SETTING_META, root.meta], [SETTING_CATALOG, root.catalog], [SETTING_HOLDINGS, root.holdings], [SETTING_DATA, root]]);
  const written = [];
  const settings = {
    get: (_moduleId, key) => structuredClone(settingsRows.get(key)),
    set: async (_moduleId, key, value) => {
      written.push(key);
      settingsRows.set(key, JSON.parse(JSON.stringify(value)));
      return settingsRows.get(key);
    }
  };
  const executor = (storage) => createBuildingOperationExecutor({
    userById: (id) => users[id],
    transaction: async (update, { scope }) => {
      const draft = storage.getData();
      let skipped = false;
      const result = await update(draft, { skip: (value) => { skipped = true; return value; } });
      if (!skipped) {
        draft.meta.revision = result.revision;
        // The Stage 3C normalizer will supply this already validated v74 partition.
        await storage.persistData(draft, { scope, normalized: true });
      }
      return result;
    }
  });
  const request = { operationId: "durable-catalog-edit", type: "gm-template-modify", action: "create", expectedRevision: root.meta.revision,
    args: { template: { id: "blueprint", name: "Чертёж", production: { version: 2, operations: [service("host")] } } } };
  const gm = { remote: true, senderId: "gm" };
  const created = await executor(createSkyholdSplitStorage({ settings }))(request, gm);
  assert.deepEqual(written, [SETTING_DATA, SETTING_META, SETTING_CATALOG, SETTING_META]);
  assert.deepEqual(settingsRows.get(SETTING_HOLDINGS), root.holdings);
  assert.equal(settingsRows.get(SETTING_CATALOG).buildings[0].production.version, 2);
  assert.equal(settingsRows.get(SETTING_META).catalogOperations[0].operationId, request.operationId);
  assert.deepEqual(await executor(createSkyholdSplitStorage({ settings }))(request, gm), created);
  assert.equal(written.length, 4);
}

{
  const recipe = { ...craft("saw").recipe, id: "approved" };
  const crop = { id: "grain", resourceId: "grain", outputQty: 3, sowingSeasons: ["spring"], sowingWorkQd: 2,
    growingQd: 15, harvestWorkQd: 2, expiryRule: "qd", readyExpiryQd: 5 };
  const place = building("workshop", [craft("saw", { allowedRecipes: [recipe] }),
    { id: "field", kind: "agriculture", crops: [crop] },
    { id: "pen", kind: "livestock", speciesId: "goats", herd: { adults: 2, breedingMales: 1 } }, service("desk")]);
  const fixtures = {
    craft: { id: "saw", values: { enabled: false, preferredRoomId: "outdoors", recipeId: "approved", runLimit: 3, drainOnly: true } },
    agriculture: { id: "field", values: { enabled: false, preferredRoomId: "outdoors", cropId: "grain", autoSow: true } },
    livestock: { id: "pen", values: { enabled: false, preferredRoomId: "outdoors", orders: { slaughterQty: 1, shearQty: 0 },
      feedingMode: "stored", feedPriority: "young" } },
    service: { id: "desk", values: { enabled: false } }
  };
  const fields = { name: "Имя", notes: "Заметки", description: "Описание", icon: "fa-solid fa-tools", img: "shop.webp",
    constructionCrewId: "", hiringProfile: "any", overtimeAllowed: true, operations: [{ operationId: "desk", patch: { enabled: false } }] };
  const extraInstanceFields = ["id", "templateId", "visibility", "special", "serviceState", "production",
    ...BUILDING_FIELD_POLICY.gm.gmInstance.filter((field) => !BUILDING_FIELD_POLICY.player.instance.includes(field))];
  for (const role of ["player", "gm"]) {
    const policy = BUILDING_FIELD_POLICY[role];
    const test = fixture(holding([structuredClone(place)]));
    const edit = (args) => test.run(test.command("instance-edit", "patch", place.id, args), role);
    assert.deepEqual(Object.keys(fields).sort(), [...policy.instance].sort());
    await edit(fields);
    assert.equal(test.owner.buildings.list[0].name, fields.name);
    for (const field of extraInstanceFields) await assert.rejects(edit({ [field]: "forbidden" }), invalid, field);
    for (const [kind, { id, values: defaults }] of Object.entries(fixtures)) {
      const qualified = role === "gm" && ["craft", "agriculture"].includes(kind);
      const values = qualified ? { ...defaults, useWorkerQualification: false } : defaults;
      const patch = (value) => test.run(test.command("production", "configure", place.id, { operationId: id, patch: value }), role);
      assert.deepEqual(Object.keys(values).sort(), [...policy.operation[kind]].sort());
      if (!qualified) await assert.rejects(patch({ useWorkerQualification: false }), invalid);
      await patch(values);
      const saved = operation(test, place.id, id);
      for (const [field, value] of Object.entries(values)) {
        if (field !== "orders") assert.deepEqual(saved[field], value, `${kind}.${field}`);
      }
      for (const field of ["id", "kind", "visibility", "activeBatches", "herd", "phase", "phaseProgressQd", "recipe",
        "admissionProfile", "finance", "fulfillsFunctions", "revenueMode"]) await assert.rejects(patch({ [field]: true }), invalid);
      if (kind === "livestock") {
        const orders = { ...values.orders, ...(role === "gm" ? { slaughterBreedingMales: 1 } : {}) };
        assert.deepEqual(Object.keys(orders).sort(), [...policy.livestockOrders].sort());
        await patch({ orders });
        if (role === "player") await assert.rejects(patch({ orders: { slaughterBreedingMales: 1 } }), invalid);
      }
    }
  }
}

for (const [name, preset] of Object.entries({ Laputa: LAPUTA_IMPORT.holding, Restoration: RESTORATION_SETTLEMENT_PRESET, Magnific: MAGNIFIC_PRESET })) {
  const simulate = (owner) => prepareTendaysV74({ data: { holdings: [owner], meta: {} }, holdingId: owner.id, qd: 40, operationId: name });
  let run = await simulate(preset);
  assert.ok(run.ok, name);
  if (!preset.buildings.list.length) {
    assert.deepEqual(run.preparedHolding.buildings.list, []);
    assert.deepEqual(run.report.production.operations, []);
    const owner = structuredClone(preset);
    owner.buildings.list.push(instantiateBuildingV74(name === "Restoration" ? "inn" : "apothecary",
      { id: `${name}-fixture`, lifecycle: "active", condition: "intact" }));
    run = await simulate(owner);
    assert.ok(run.ok, name);
  }
  const owner = run.preparedHolding;
  const allTargets = owner.buildings.list.flatMap((place) => describeBuildingWorkTargets(owner, place));
  const reportTargets = run.report.production.operations;
  assert.ok(reportTargets.length > 0, name);
  let described = 0;
  for (const place of owner.buildings.list) {
    const gm = describeBuildingCardV74(owner, place, users.gm, { workTargets: allTargets, lastReport: run.report });
    const player = describeBuildingCardV74(owner, place, users.player, { lastReport: run.report });
    assert.equal(gm.name, place.name);
    if (place.visibility === "gm") assert.equal(player, null);
    else {
      assert.ok(player);
      for (const target of player.targets) assert.ok(canReadWorkTarget(owner, { ...target, sourceId: place.id }, users.player));
    }
    for (const row of reportTargets.filter((target) => target.sourceId === place.id)) {
      const cardTarget = gm.targets.find(({ functionId }) => functionId === row.functionId);
      assert.equal(cardTarget?.workedQd, row.workQd, `${name} ${place.id} ${row.functionId}`);
      assert.equal(typeof cardTarget.worked, "boolean");
      assert.ok(cardTarget.label);
      described++;
    }
  }
  assert.equal(described, reportTargets.length, name);
}

{
  const slow = craft("slow", { recipe: { ...craft("slow").recipe, inputs: [], fuel: [], agingQd: 100 } });
  const place = building("public-workshop", [slow, service("public-desk"),
    service("secret-deal", { label: "PRIVATE-NAME", visibility: "gm", fulfillsFunctions: ["income"] })],
  { functions: { income: true, production: true }, wageDailyCopper: 0 });
  const hidden = building("hidden-building", [], { visibility: "gm" });
  const owner = holding([place, hidden], [
    person("visible-worker", { volunteerLabor: true, workAllocations: [work(place.id, "craft:slow", 4), work(place.id, "service:public-desk", 1),
      work(place.id, "service:secret-deal", 2)] }),
    person("hidden-worker", { visibility: "gm", volunteerLabor: true, workAllocations: [work(place.id, "service:public-desk", 3)] })
  ]);
  owner.workforcePlan.productionGoals = [
    { sourceId: place.id, functionId: "service:public-desk", preparedUnits: 999, visibility: "gm" },
    { sourceId: place.id, functionId: "service:secret-deal", preparedUnits: 777, visibility: "gm" },
    { sourceId: place.id, functionId: "service:public-desk", preparedUnits: 2, visibility: "public" }
  ];
  const run = await prepareTendaysV74({ data: { holdings: [owner], meta: {} }, holdingId: owner.id, qd: 80, operationId: "card-visibility" });
  assert.ok(run.ok);
  const current = run.preparedHolding;
  const updated = current.buildings.list[0];
  const before = structuredClone(current);
  const last = structuredClone(run.report);
  const options = { lastReport: run.report, workTargets: describeBuildingWorkTargets(current, updated) };
  const gm = describeBuildingCardV74(current, updated, users.gm, options);
  const player = describeBuildingCardV74(current, updated, users.player, options);
  assert.equal(describeBuildingCardV74(current, current.buildings.list[1], users.player), null);
  assert.equal(describeBuildingCardV74({ ...current, visibility: "gm" }, updated, users.player), null);
  assert.equal(gm.targets.length, 3);
  assert.equal(player.targets.length, 2);
  assert.ok(gm.badges.includes("Доход"));
  assert.ok(!player.badges.includes("Доход"));
  assert.doesNotMatch(JSON.stringify(player), /PRIVATE-NAME|secret-deal|hidden-worker|777|999/);
  const [craftRow, serviceRow] = player.targets;
  assert.equal(craftRow.activity, "Выполняется сейчас");
  assert.equal(craftRow.worked, true);
  assert.equal(craftRow.nextDeadline.qd, Math.min(...updated.production.operations[0].activeBatches
    .map((batch) => batch.finishedAtQd + batch.recipeSnapshot.agingQd)));
  assert.equal(serviceRow.activity, "В плане на десятник");
  assert.equal(serviceRow.plannedUnits, 2);
  assert.equal(serviceRow.allocatedQd, 1);
  assert.equal(serviceRow.missingQd, 1);
  assert.equal(serviceRow.idleReason, "Не хватает 1 QD");
  assert.ok(player.actions.some(({ type, action }) => type === "instance-edit" && action === "reorder"));
  assert.ok(gm.actions.some(({ type }) => type === "gm-building-modify"));
  assert.ok(player.actions.every(({ type }) => type !== "gm-building-modify"));
  assert.ok(craftRow.actions.some(({ action }) => action === "cancelCraftBatch"));
  assert.deepEqual(structuredClone(current), before);
  assert.deepEqual(run.report, last);
  current.gm.playersCanEditBuildings = false;
  const readOnly = describeBuildingCardV74(current, updated, users.player, options);
  assert.deepEqual(readOnly.actions, []);
  assert.ok(readOnly.targets.every(({ actions }) => !actions.length));
  const staleReport = { production: { operations: [{ ...run.report.production.operations[0], visibility: "gm", workQd: 666 }] } };
  assert.equal(describeBuildingCardV74(current, updated, users.player, { lastReport: staleReport }).targets[0].workedQd, null);
}

{
  const pending = [new URL("../apps/domains/building/card-model-v74.js", import.meta.url)];
  const seen = new Set();
  while (pending.length) {
    const file = pending.pop();
    if (seen.has(file.href)) continue;
    seen.add(file.href);
    assert.doesNotMatch(file.pathname, /\/(?:tenday-v74|cycle|craft|livestock|agriculture|building-operation-executor)\.js$/);
    const source = readFileSync(file, "utf8");
    const imports = source.matchAll(/(?:import|export)\s+(?:[^"']*?\s+from\s+)?["']([^"']+)["']/g);
    pending.push(...[...imports].map(([, specifier]) => specifier).filter((specifier) => specifier.startsWith("."))
      .map((specifier) => new URL(specifier, file)));
  }
}

{
  // Stage 3A+ orchestrator audit regressions:
  // 1. All 126 catalog templates' GM-editable fields (including negative/zero buildDifficulty, full storage & activation) pass buildingShellPatch
  const gmKeys = new Set(BUILDING_FIELD_POLICY.gm.gmInstance);
  for (const tpl of BUILDING_CATALOG_V74) {
    for (const [key, value] of Object.entries(tpl)) {
      if (!gmKeys.has(key) || key === "operations" || key === "name" || value === undefined) continue;
      if (key === "service" && !value?.leisure) continue;
      const input = key === "labor" ? { capacityQd: value.capacityQd ?? null }
        : key === "service" ? { leisure: structuredClone(value.leisure) } : structuredClone(value);
      buildingShellPatch(tpl, { [key]: input }, BUILDING_FIELD_POLICY.gm.gmSections);
    }
  }
  assert.equal(buildingShellPatch({}, { buildDifficulty: -3 }, BUILDING_FIELD_POLICY.gm.gmSections).buildDifficulty, -3);
  assert.equal(buildingShellPatch({}, { buildDifficulty: 0 }, BUILDING_FIELD_POLICY.gm.gmSections).buildDifficulty, 0);

  // 2. Raising storage.profileCapacityMultiplier re-checks minimum storage capacity against nextBuilding
  const cellar = building("specialized-cellar", [], {
    functions: { storage: true },
    storage: { capacity: 12, profileResourceIds: ["wood"], profileCapacityMultiplier: 0.5 }
  });
  const cellarOwner = holding([cellar], [], [stock("timber", "wood", 20, cellar.id)]);
  const cellarTest = fixture(cellarOwner);
  await assert.rejects(
    cellarTest.run(cellarTest.command("gm-building-modify", "patch", cellar.id, { storage: { profileCapacityMultiplier: 1 } }), "gm"),
    conflict,
    "tightening effective storage load via profileCapacityMultiplier must enforce capacity"
  );

  // 3. startRepair card action requires lifecycle === "active" (matches construction.js)
  const pausedDamaged = building("paused-damaged", [], { lifecycle: "disabled", condition: "damaged" });
  const activeDamaged = building("active-damaged", [], { lifecycle: "active", condition: "damaged" });
  const repairOwner = holding([pausedDamaged, activeDamaged]);
  const pausedCard = describeBuildingCardV74(repairOwner, pausedDamaged, users.gm);
  const activeCard = describeBuildingCardV74(repairOwner, activeDamaged, users.gm);
  assert.equal(pausedCard.actions.some(({ type, action }) => type === "construction" && action === "startRepair"), false);
  assert.equal(activeCard.actions.some(({ type, action }) => type === "construction" && action === "startRepair"), true);

  // CodeRabbit PR #37 regression checks:
  // 1. Disabling functions.storage on a non-empty warehouse is rejected with CONFLICT
  await assert.rejects(
    cellarTest.run(cellarTest.command("gm-building-modify", "patch", cellar.id, { functions: { storage: false } }), "gm"),
    conflict,
    "non-empty warehouse cannot have functions.storage disabled"
  );

  // 2. Deleting a catalog template still referenced by another template is rejected with CONFLICT
  const baseTpl = { id: "base-tpl", name: "Основа", production: { version: 2, operations: [] } };
  const depTpl = { id: "dep-tpl", name: "Зависимый", requiredBuildingIds: ["base-tpl"], production: { version: 2, operations: [] } };
  const catTest = fixture(holding([]), { buildings: [baseTpl, depTpl], resources: [] });
  const { holdingId: _h, ...delBase } = catTest.command("gm-template-modify", "delete", null, { templateId: "base-tpl" });
  await assert.rejects(catTest.run(delBase, "gm"), conflict, "template with incoming requiredBuildingIds cannot be deleted");

  // 3. GM reorder replay returns saved receipt even after one of the reordered buildings is deleted
  const gmReorderOwner = holding([building("r-a"), building("r-b")]);
  const gmReorderTest = fixture(gmReorderOwner);
  const gmReorderCmd = gmReorderTest.command("instance-edit", "reorder", null, { buildingIds: ["r-b", "r-a"] });
  const gmReorderReceipt = await gmReorderTest.run(gmReorderCmd, "gm");
  gmReorderTest.owner.buildings.list.shift(); // delete r-b
  assert.deepEqual(await gmReorderTest.run(gmReorderCmd, "gm"), gmReorderReceipt);

  // 4. Passive growth (agriculture) and passive aging (craft) do not report missingQd
  const passiveCrop = { id: "wheat", resourceId: "grain", outputQty: 4, sowingSeasons: ["spring"],
    sowingWorkQd: 2, growingQd: 45, harvestWorkQd: 2, expiryRule: "qd", readyExpiryQd: 5 };
  const passiveBld = building("passive-bld", [
    { id: "field", kind: "agriculture", minQd: 4, crops: [passiveCrop], phase: "growing", phaseProgressQd: 5 },
    craft("cheese", { minQd: 4, activeBatches: [{ batchId: "cheese:1:1", startedAtQd: 0, workQdDone: 4, finishedAtQd: 4,
      recipeSnapshot: { outputs: [{ resourceId: "planks", qty: 1 }], workQdTotal: 4, agingQd: 20, shelfLifeQd: null },
      inputReceipt: { refundableInputs: [], fuelConsumedOnStart: [] } }] })
  ]);
  for (const stale of [...passiveBld.production.operations,
    { id: "pen", kind: "livestock", speciesId: "sheep", herd: { adults: 2 } }]) {
    const empty = { ...stale, activeBatches: [], phase: "empty", phaseProgressQd: 0, herd: {} };
    for (const operations of [[], [empty]]) {
      const cleared = fixture(holding([building("cleared", operations)]));
      const restore = cleared.command("gm-building-modify", "patch", "cleared", { operations: [stale] });
      await assert.rejects(cleared.run(restore, "gm"), /Нельзя изменить или восстановить/);
      assert.equal(cleared.writes, 0);
    }
  }
  const passiveCard = describeBuildingCardV74(holding([passiveBld]), passiveBld, users.player);
  assert.equal(passiveCard.targets[0].missingQd, 0, "growing field does not need labor");
  assert.equal(passiveCard.targets[0].idleReason, "");
  assert.equal(passiveCard.targets[1].missingQd, 0, "aging craft batch does not need labor");
  passiveBld.production.operations[0].phaseProgressQd++;
  assert.equal(describeBuildingCardV74(holding([passiveBld]), passiveBld, users.player).targets[0].missingQd, 4);
  assert.equal(workforceProductionGoalState(passiveBld, "craft:cheese", 1).effectiveNeed, 0);
  assert.equal(workforceProductionGoalState(passiveBld, "craft:cheese", 2).effectiveNeed, 4);

  // 5. Empty field with autoSow: false emits no spurious season/harvestLimit blockedReason
  const idleFieldBld = building("idle-field", [{ id: "field", kind: "agriculture", crops: [passiveCrop], phase: "empty", autoSow: false }]);
  const idleFieldOp = idleFieldBld.production.operations[0];
  const offSeasonStep = stepAgricultureOperation(holding([idleFieldBld]), idleFieldBld, idleFieldOp,
    { seasonId: "winter", workQd: 2 }, { storeOutput: () => [] });
  assert.equal(offSeasonStep.blockedReason, undefined, "empty field without autoSow must not warn about season");
  idleFieldOp.harvestsThisYear = 1;
  const limitStep = stepAgricultureOperation(holding([idleFieldBld]), idleFieldBld, idleFieldOp,
    { seasonId: "spring", workQd: 2 }, { storeOutput: () => [] });
  assert.equal(limitStep.blockedReason, undefined, "empty field without autoSow must not warn about harvestLimit");

  // PR #39 audit regression checks:
  // A. Player can plan -> assign visible construction crew -> roll construction; hidden-member crew rejected
  const crewOwner = holding([], [], [stock("logs", "wood", 20)], 100);
  crewOwner.people.list.push(
    person("lead", { name: "Бригадир", traitsText: "Лидер, Builder", attributes: { strength: 4, wits: 4 }, skills: { crafting: 3, lore: 2 } }),
    person("hand", { name: "Плотник", attributes: { strength: 4 }, skills: { crafting: 2 } }),
    person("hand2", { name: "Каменщик", attributes: { strength: 4 }, skills: { crafting: 2 } }),
    person("ghost", { name: "Тайный строитель", visibility: "gm", attributes: { strength: 4 }, skills: { crafting: 2 } })
  );
  crewOwner.constructionCrews = [
    { id: "pub-crew", name: "Первая бригада", leaderId: "lead", memberIds: ["hand", "hand2"] },
    { id: "gm-crew", name: "Тайная бригада", leaderId: "ghost", memberIds: [] }
  ];
  crewOwner.gm.calendaria.lastDateKey = "1165-04-01";
  let rollCall = 0;
  const rollsSeq = [[1], [6, 6, 1], [1]];
  const planTpl = { id: "shed", name: "Сарай", visibility: "public", buildTarget: 4, buildDifficulty: 0,
    materialCosts: [{ resourceId: "wood", qty: 1 }], production: { version: 2, operations: [] } };
  const crewTest = fixture(crewOwner, { buildings: [planTpl], resources: [] }, (count) => {
    const picked = rollsSeq[rollCall++] ?? Array(count).fill(1);
    return Array.from({ length: count }, (_, idx) => picked[idx] ?? picked.at(-1) ?? 1);
  });
  const planned = await crewTest.run(crewTest.command("construction", "plan", null, { templateId: "shed" }));
  assert.ok(planned.buildingId);
  await assert.rejects(
    crewTest.run(crewTest.command("instance-edit", "patch", planned.buildingId, { constructionCrewId: "gm-crew" })),
    forbidden,
    "player must not assign a construction crew containing GM-only residents"
  );
  await crewTest.run(crewTest.command("instance-edit", "patch", planned.buildingId, { constructionCrewId: "pub-crew" }));
  assert.equal(crewTest.owner.buildings.list[0].constructionCrewId, "pub-crew");
  // B. Builder leader rerolls once per month and posts exactly one chat card (not on replay)
  const rollCmd = crewTest.command("construction", "roll", planned.buildingId, { crewId: "pub-crew" });
  const rollResult = await crewTest.run(rollCmd);
  assert.equal(rollResult.nextProgress, 2, "Builder reroll must keep higher second roll (2 successes vs 0)");
  assert.match(rollResult.rerollNote, /Builder/);
  assert.equal(crewTest.owner.constructionCrews[0].builderRerollMonth, "1165-04");
  assert.equal(crewTest.chats.length, 1, "committed construction roll posts one chat card");
  assert.equal(crewTest.chats[0][2].gmOnly, false);
  // Exact replay returns saved receipt without posting another chat card
  assert.deepEqual(await crewTest.run(rollCmd), rollResult);
  assert.equal(crewTest.chats.length, 1, "replay must not duplicate construction chat card");
  for (const user of [users.gm, users.player]) {
    const card = describeBuildingCardV74(crewTest.owner, crewTest.owner.buildings.list[0], user);
    assert.match(card.actions.find((entry) => entry.action === "roll").disabledReason, /уже делала строительный бросок/);
  }
  await assert.rejects(crewTest.run(crewTest.command("construction", "roll", planned.buildingId, { crewId: "pub-crew" })),
    (error) => error.code === COMMAND_ERROR.CONFLICT && /уже делала строительный бросок/.test(error.message));
  assert.equal(crewTest.chats.length, 1);
  // Second roll in same month (different tenday clock) does NOT reroll again
  crewTest.owner.gm.calendaria.lastQd = 40;
  const secondRoll = await crewTest.run(crewTest.command("construction", "roll", planned.buildingId, { crewId: "pub-crew" }));
  assert.equal(secondRoll.nextProgress, 2, "second roll in same month must not trigger Builder reroll again");
  assert.match(secondRoll.rerollNote, /уже использован/);
  // Player construction roll must not consume GM-only storage rows in outdoors
  const gmWoodOwner = holding([building("gm-wood-proj", [], { lifecycle: "planned", buildTarget: 2, buildProgress: 0,
    constructionCrewId: "crew", materialCosts: [{ resourceId: "wood", qty: 2 }] })], [],
  [{ ...stock("secret-logs", "wood", 4), visibility: "gm" }]);
  addCrew(gmWoodOwner);
  const gmWoodTest = fixture(gmWoodOwner);
  const playerRoll = await gmWoodTest.run(gmWoodTest.command("construction", "roll", "gm-wood-proj", { crewId: "crew" }));
  assert.equal(playerRoll.appliedStages, 0, "player construction roll must ignore GM-only wood rows");
  assert.equal(gmWoodTest.owner.storage.resources[0].qty, 4);
  gmWoodTest.owner.gm.calendaria.lastQd = 40;
  const gmRoll = await gmWoodTest.run(gmWoodTest.command("construction", "roll", "gm-wood-proj", { crewId: "crew" }), "gm");
  assert.equal(gmRoll.appliedStages, 2, "GM construction roll may consume GM-only wood rows");
  assert.equal(gmWoodTest.owner.storage.resources[0].qty, 2);

  // C. preferredRoomId: "auto" accepted in production.configure
  const autoShop = building("auto-shop", [craft("saw", { preferredRoomId: "outdoors" })]);
  const autoTest = fixture(holding([autoShop]));
  await autoTest.run(autoTest.command("production", "configure", autoShop.id, { operationId: "saw", patch: { preferredRoomId: "auto" } }));
  assert.equal(operation(autoTest, autoShop.id, "saw").preferredRoomId, "auto");

  // D. production.startSowing honors Calendaria season (lastDateText) over raw lastQd fallback
  const seasonCrop = { id: "wheat", resourceId: "grain", outputQty: 4, sowingSeasons: ["spring"],
    sowingWorkQd: 2, growingQd: 4, harvestWorkQd: 2, expiryRule: "never", seeds: [{ resourceId: "grain", qty: 1 }] };
  const seasonFarm = building("season-farm", [{ id: "field", kind: "agriculture", crops: [seasonCrop], cropId: "wheat", phase: "empty" }]);
  for (const [lastQd, season] of [[240, "summer"], [960, "spring"]]) {
    const field = structuredClone(seasonFarm);
    field.production.operations[0].crops[0].sowingSeasons = [season];
    const owner = holding([field], [], [stock("seed", "grain", 5)]);
    owner.gm.calendaria.lastQd = lastQd;
    const test = fixture(owner);
    await test.run(test.command("production", "startSowing", field.id, { operationId: "field" }));
    assert.equal(operation(test, field.id, "field").phase, "sowing");
  }
  const winterQdHolding = holding([seasonFarm], [], [stock("seeds", "grain", 5)]);
  winterQdHolding.gm.calendaria.lastQd = 720; // raw fallback would be winter
  winterQdHolding.gm.calendaria.lastDateText = "Теплорост, 3 день";
  const seasonTest = fixture(winterQdHolding);
  await seasonTest.run(seasonTest.command("production", "startSowing", seasonFarm.id, { operationId: "field" }));
  assert.equal(operation(seasonTest, seasonFarm.id, "field").phase, "sowing", "startSowing must honor Calendaria spring month even when lastQd is 720");
  const springQdWinterCalendaria = holding([structuredClone(seasonFarm)], [], [stock("seeds", "grain", 5)]);
  springQdWinterCalendaria.gm.calendaria.lastQd = 0; // raw fallback would be spring
  springQdWinterCalendaria.gm.calendaria.lastDateText = "Хладорост, 3 день";
  const winterCalTest = fixture(springQdWinterCalendaria);
  await assert.rejects(
    winterCalTest.run(winterCalTest.command("production", "startSowing", seasonFarm.id, { operationId: "field" })),
    { code: COMMAND_ERROR.INVALID, message: /сезон/i },
    "startSowing must reject with an explicit season reason when Calendaria month is winter even if lastQd is 0"
  );

  // E. GM special.kind can be cleared back to empty string -> special: null
  const specBld = building("spec-bld", [], { special: { kind: "fasti-shop", data: { a: 1 } } });
  const specTest = fixture(holding([specBld]));
  await specTest.run(specTest.command("gm-building-modify", "patch", specBld.id, { special: { kind: "", data: {} } }), "gm");
  assert.equal(specTest.owner.buildings.list[0].special, null, "empty special.kind must clear building.special to null");

  // F. Personnel-office cashback ledger row carries roomId, source, note and visibility: "gm"
  const poOffice = building("office-meta", [service("hire", { fulfillsFunctions: ["income"], minQd: 1, finance: { dailyRateCopper: 1, operatingUpkeepCopper: 0 } })],
    { templateId: "personnel-office", baseUpkeepMonthlyCopper: 0, operatingUpkeepMonthlyCopper: 0 });
  const poExt = building("ext-meta", [service("work", { finance: { dailyRateCopper: 20, operatingUpkeepCopper: 0 } })]);
  const poOwner = holding([poOffice, poExt], [
    { id: "clerk-m", name: "clerk", age: 30, workAllocations: [{ id: "m1", sourceId: poOffice.id, functionId: "service:hire", normalQd: 2 }] },
    { id: "labor-m", name: "labor", age: 30, workAllocations: [{ id: "m2", sourceId: poExt.id, functionId: "service:work", normalQd: 18 }] }
  ], [stock("food-m", "preserved-meat", 40)], 500);
  const poRes = await runTenday(poOwner);
  const cashbackRow = poRes.report.ledger.find((row) => row.domain === "treasury" && row.source === "Бюро кадров");
  assert.ok(cashbackRow, "personnel-office cashback must emit ledger row with source metadata");
  assert.equal(cashbackRow.roomId, "treasury");
  assert.equal(cashbackRow.visibility, "gm");
  assert.ok(cashbackRow.note.length > 0);

  // G. Over-budget worker plans pause (both operation and shell targets) until corrected, then resume
  const pauseOpBld = building("pause-op", [craft("plank", { finance: { dailyRateCopper: 10, operatingUpkeepCopper: 0 } })]);
  const pauseShellBld = building("pause-shell", [], {
    functions: { storage: true }, wageDailyCopper: 10, labor: { version: 2, capacityQd: 40 }
  });
  const pauseOwner = holding([pauseOpBld, pauseShellBld], [
    { id: "over-op", name: "OverOp", age: 30, workAllocations: [{ id: "oo1", sourceId: pauseOpBld.id, functionId: "craft:plank", normalQd: 18, overtimeQd: 0 }] },
    { id: "over-shell", name: "OverShell", age: 30, workAllocations: [{ id: "os1", sourceId: pauseShellBld.id, functionId: "storage", normalQd: 18, overtimeQd: 0 }] }
  ], [stock("food-p", "preserved-meat", 40)], 500);
  pauseOwner.gm.labor = { daysOffPerTenday: 1 }; // budget drops to 16 QD
  const pausedLabor = planProductionLabor(pauseOwner, { periodKey: "tenday:1", periodIndex: 1 });
  assert.deepEqual(pausedLabor.workers, [], "over-budget worker plans must pause rather than truncate");
  const pausedRun = await runTenday(structuredClone(pauseOwner));
  assert.equal(pausedRun.report.finance.paidCopper, 0, "paused over-budget workers must not be paid");
  assert.equal(pausedRun.preparedHolding.buildings.list[1].serviceState, undefined, "paused shell worker must not record service work");
  pauseOwner.people.list[0].workAllocations[0].normalQd = 16;
  pauseOwner.people.list[1].workAllocations[0].normalQd = 16;
  const resumedLabor = planProductionLabor(pauseOwner, { periodKey: "tenday:1", periodIndex: 1 });
  assert.deepEqual(resumedLabor.workers.map((row) => [row.id, row.assignments[0].normalQd]), [["over-op", 16], ["over-shell", 16]]);

  // H. Zero daily wage without volunteer flag skips unpaid assignment instead of crashing tenday finance
  const unpaidShell = building("unpaid-shell", [], {
    functions: { storage: true }, wageDailyCopper: 0, labor: { version: 2, capacityQd: 40 }
  });
  const unpaidOp = building("unpaid-op", [service("duty", { finance: { dailyRateCopper: 0, operatingUpkeepCopper: 0 } })]);
  const unpaidOwner = holding([unpaidShell, unpaidOp], [
    { id: "nonvol-shell", name: "NonVolShell", age: 30, workAllocations: [{ id: "us1", sourceId: unpaidShell.id, functionId: "storage", normalQd: 4 }] },
    { id: "nonvol-op", name: "NonVolOp", age: 30, workAllocations: [{ id: "uo1", sourceId: unpaidOp.id, functionId: "service:duty", normalQd: 4 }] },
    { id: "vol-shell", name: "VolShell", age: 30, volunteerLabor: true, workAllocations: [{ id: "vs1", sourceId: unpaidShell.id, functionId: "storage", normalQd: 4 }] }
  ], [stock("food-u", "preserved-meat", 40)], 200);
  const unpaidRun = await runTenday(unpaidOwner);
  assert.equal(unpaidRun.ok, true, "unpaid non-volunteer assignments must not crash tenday finance preparation");
  assert.deepEqual(unpaidRun.preparedHolding.buildings.list[0].serviceState?.activeWorkerIdsByFunction?.storage, ["vol-shell"]);

  // I. anyWorkingFunction sums funded shell work across functions against building minOperationalQd
  const anyShell = building("any-shell", [], {
    functions: { storage: true, defense: true }, wageDailyCopper: 6, labor: { version: 2, capacityQd: 40 },
    activation: { minOperationalQd: 4, anyWorkingFunction: true }
  });
  const anyOwner = holding([anyShell], [
    { id: "split-worker", name: "SplitWorker", age: 30, workAllocations: [
      { id: "sw1", sourceId: anyShell.id, functionId: "storage", normalQd: 2 },
      { id: "sw2", sourceId: anyShell.id, functionId: "defense", normalQd: 2 }
    ] }
  ], [stock("food-a", "preserved-meat", 40)], 200);
  const anyRun = await runTenday(anyOwner);
  const anyAfter = anyRun.preparedHolding.buildings.list[0];
  assert.deepEqual(anyAfter.serviceState?.workedQdByFunction, { defense: 2, storage: 2 });
  assert.equal(buildingConfirmedSocialStatus(anyRun.preparedHolding, anyAfter).active, true,
    "combined 2+2 QD across shell functions must satisfy anyWorkingFunction threshold 4");
  const underOwner = structuredClone(anyOwner);
  underOwner.people.list[0].workAllocations[1].normalQd = 1; // 2 + 1 = 3 < 4
  const underRun = await runTenday(underOwner);
  assert.equal(underRun.preparedHolding.buildings.list[0].serviceState, undefined,
    "combined work below anyWorkingFunction threshold must not confirm");

  const mixed = building("mixed", [craft("mill", { finance: { dailyRateCopper: 6 } })], {
    functions: { storage: true }, wageDailyCopper: 6, activation: { minOperationalQd: 6, anyWorkingFunction: true }
  });
  const owner = holding([mixed], [person("miller", { workAllocations: [work(mixed.id, "craft:mill", 4), work(mixed.id, "storage", 2)] })],
    [stock("logs", "wood", 3), stock("fuel", "fuel-solid", 2), stock("food", "preserved-meat", 40)], 200);
  const { preparedHolding } = await runTenday(owner);
  const after = preparedHolding.buildings.list[0];
  assert.deepEqual(after.serviceState?.workedQdByWorkerAndFunction, { miller: { "craft:mill": 4, storage: 2 } });
  assert.equal(buildingConfirmedSocialStatus(preparedHolding, after).active, true);

  underOwner.buildings.list[0].storage = { minQd: 1 };
  underOwner.people.list[0].workAllocations = [work(anyShell.id, "storage", 1)];
  const below = (await runTenday(underOwner)).preparedHolding;
  assert.equal(below.buildings.list[0].serviceState, undefined);
  assert.equal(buildingConfirmedSocialStatus(below, below.buildings.list[0]).active, false);

  mixed.production.operations[0].finance.dailyRateCopper = 0;
  owner.people.list[0].workAllocations = [work(mixed.id, "craft:mill", 4)];
  assert.equal(functionDailyRate(mixed, "craft:mill"), 0);
  assert.ok(validateHoldingWorkAllocations(owner).issues.some(({ code }) => code === "work-target-unpaid"));
  assert.deepEqual(planProductionLabor(owner).workers, []);
}

{
  for (const species of ["cattle", "horses", "goats", "sheep", "poultry", "pigs", "rabbits"]) {
    const profile = livestockProfileForSpecies(species);
    assert.equal(profile.feedResourceId, "animal-feed");
    for (const seasonId of ["spring", "summer", "autumn", "winter"]) {
      const { feeding } = planLivestockTenday({ profile, seasonId, state: { adults: 2 } });
      const grazing = seasonId !== "winter" && ["cattle", "horses", "goats", "sheep"].includes(species);
      assert.equal(feeding.feedRequired === 0, grazing, `${species}: ${seasonId}`);
    }
  }
  for (const seasonId of ["summer", "winter"]) {
    const result = await runTenday(holding([], [], [stock("cows", "live-cattle", 2), stock("pigs", "live-pigs", 3)]),
      { seasonAtQd: () => ({ seasonId, seasonKey: seasonId }) });
    const warning = result.report.skipped.join(" ");
    assert.match(warning, /Свиньи/);
    assert.equal(warning.includes("Крупный рогатый скот"), seasonId === "winter");
    assert.deepEqual(result.preparedHolding.storage.resources.map((row) => row.qty), [2, 3]);
  }
  // CodeRabbit PR #51: at lastQd = 960, tenday processes spring QDs 961..1000 — no false winter warning for grazing cattle.
  const springBoundary = holding([], [], [stock("cows", "live-cattle", 2)]);
  springBoundary.gm.calendaria = { lastQd: 960 };
  const boundaryResult = await runTenday(springBoundary);
  assert.equal(boundaryResult.report.skipped.join(" ").includes("Крупный рогатый скот"), false,
    "tenday 961..1000 is spring and must not emit a winter feed warning for outdoors cattle");
}

{
  const pen = (id, fields = {}) => building(id, [{ id: "pen", kind: "livestock", speciesId: "goats",
    speciesOptions: ["goats", "sheep"], ...fields }]);
  const privateStock = holding([pen("pasture", { label: "Старый вид", speciesId: "sheep", herd: { adults: 1 } }),
    pen("other", { label: "Старый вид" })], [], [{ ...stock("secret-sheep", "live-sheep", 2), visibility: "gm" }]);
  const privateTest = fixture(privateStock);
  const pasture = (user) => describeBuildingWindowV74({ holding: privateStock, user }, "pasture", "production").sections[0].rows[0];
  assert.equal(pasture(users.player).title, operation(privateTest, "pasture", "pen").profile.label);
  assert.doesNotMatch(JSON.stringify(pasture(users.player).herdForms), /Старый вид|settleLivestock/);
  assert.match(JSON.stringify(pasture(users.player).herdForms), /Вывести взрослых на склад/);
  assert.match(JSON.stringify(pasture(users.gm).herdForms), /settleLivestock/);
  const settlePrivate = () => privateTest.command("production", "settleLivestock", "pasture", { operationId: "pen", adults: 1 });
  await assert.rejects(privateTest.run(settlePrivate()), invalid);
  await privateTest.run(settlePrivate(), "gm");
  assert.equal(operation(privateTest, "pasture", "pen").herd.adults, 2);
  for (const key of ["birthProcessedSeasonKey", "birthProcessedFemales", "woolProcessedSeasonKey", "woolProcessedAdults"]) {
    assert.notEqual(livestockStateSignature({}), livestockStateSignature({ [key]: 1 }));
  }
  const cohort = { id: "lambs", ageQd: 27, qty: 2, bornSeasonKey: "0" };
  const owner = holding([pen("source", { speciesId: "sheep", herd: { adults: 2, breedingMales: 1,
    lastWoolSeasonKey: "0", lastBirthSeasonKey: "0", woolReady: 1, young: [cohort] } }), pen("second"),
  pen("hidden", { visibility: "gm" })], [], [stock("flock", "live-sheep", 5)]);
  owner.special = { transportV2: { orders: [{ direction: "outbound", status: "scheduled",
    cargo: [{ rowId: "flock", lotId: "reserved", batchId: "flock-lot", qty: 3 }] }] } };
  const test = fixture(owner);
  const request = (action, fields, id = "source") => test.command("production", action, id, { operationId: "pen", ...fields });
  const view = (user) => describeBuildingWindowV74({ holding: owner, user }, "source", "production").sections[0].rows[0];
  const { herdSummary, herdForms } = view(users.player);
  assert.match(herdSummary, /Взрослые: 2.*Молодняк: 2.*Готовая шерсть: 1/);
  assert.deepEqual(herdForms.map((form) => form.action).sort(), ["releaseLivestock", "settleLivestock", "transferLivestock"]);
  assert.match(JSON.stringify(herdForms), /доступно: 2/);
  assert.doesNotMatch(JSON.stringify(herdForms), /hidden/);
  assert.match(JSON.stringify(view(users.gm).herdForms), /hidden/);
  const settle = (adults, fields = {}) => request("settleLivestock", { adults, ...fields });
  const move = (fields = {}) => request("transferLivestock", { targetBuildingId: "second", targetOperationId: "pen",
    adults: 2, breedingMales: 1, youngIndices: [0], ...fields });
  const get = (id) => operation(test, id, "pen").herd;
  const total = () => test.owner.storage.resources.reduce((sum, row) => sum + row.qty, 0);
  for (const bad of [settle(3), settle(1.5), settle(1, { breedingMales: 2 }), settle(1, { speciesId: "goats" }),
    move({ youngIndices: [0, 0] }), move({ youngIndices: [1] }), move({ targetBuildingId: "source" }),
    move({ adults: 0, breedingMales: 0, youngIndices: [] })]) await assert.rejects(test.run(bad), invalid);
  await assert.rejects(test.run(move({ targetBuildingId: "hidden" })), forbidden);
  assert.equal(test.writes, 0);
  const buy = settle(2);
  await test.run(buy);
  await test.run(buy);
  assert.equal(test.writes, 1);
  assert.equal(total(), 3);
  const transfer = move();
  await test.run(transfer);
  await test.run(transfer);
  assert.equal(get("source").adults, 2);
  assert.equal(get("source").breedingMales, 0);
  assert.deepEqual(get("source").young, []);
  const target = get("second");
  assert.equal(operation(test, "second", "pen").label, "Овцы");
  assert.deepEqual(target.young, [cohort]);
  assert.deepEqual([target.speciesId, target.adults, target.breedingMales, target.lastBirthSeasonKey,
    target.lastWoolSeasonKey, target.woolReady], ["sheep", 2, 1, "0", "0", 1]);
  // Partial youngCount transfer splits cohort without duplicating cohort id.
  await test.run(request("transferLivestock", { targetBuildingId: "source", targetOperationId: "pen",
    adults: 0, youngCount: 1 }, "second"));
  assert.equal(get("second").young[0].qty, 1);
  assert.equal(get("source").young[0].qty, 1);
  assert.notEqual(get("source").young[0].id, get("second").young[0].id);
  await test.run(request("transferLivestock", { targetBuildingId: "second", targetOperationId: "pen",
    adults: 0, youngCount: 1 }, "source"));
  assert.equal(get("second").young.reduce((sum, row) => sum + row.qty, 0), 2);
  assert.equal(new Set(get("second").young.map((row) => row.id)).size, get("second").young.length);
  await assert.rejects(test.run(request("releaseLivestock", { adults: 3 }, "second")), invalid);
  const release = request("releaseLivestock", { adults: 1 }, "second");
  await test.run(release);
  await test.run(release);
  assert.equal(get("second").breedingMales, 1);
  assert.equal(total(), 4);
  const demolition = test.command("demolition", "demolish", "second", { herdDisposition: "release" });
  const preview = await test.run(demolition);
  assert.equal(total(), 4);
  assert.equal(preview.preview.herds[0].lostYoungHeads, 2);
  assert.equal(preview.preview.herds[0].releasedAdults, 1);
  const confirmed = confirm(demolition, preview);
  await test.run(confirmed);
  await test.run(confirmed);
  assert.equal(total(), 5);
  assert.equal(test.owner.storage.log.filter((row) => row.operationId === demolition.operationId).length, 1);
  assert.ok(test.owner.storage.resources.every((row) => row.roomId === "outdoors"));

  // CodeRabbit PR #51: young-only transfer does not poison destination's seasonal markers; mixed adult transfer preserves
  // untreated destination animals while excluding already-processed incoming adults; full transfer to empty pen moves credit/remainders.
  const seasonalOwner = holding([
    pen("treated", { speciesId: "sheep", herd: { adults: 2, breedingMales: 1, lastBirthSeasonKey: "0", lastWoolSeasonKey: "0",
      woolReady: 1, young: [{ id: "y-1", ageQd: 10, qty: 1, bornSeasonKey: "0" }], feedCreditNumerator: 15, productionRemainders: { eggs: 2500, milk: 5000 } } }),
    pen("untreated", { speciesId: "sheep", herd: { adults: 3, breedingMales: 1, lastBirthSeasonKey: "", lastWoolSeasonKey: "", woolReady: 0, young: [] } }),
    pen("empty-dest", { speciesId: "sheep", herd: { adults: 0, breedingMales: 0, young: [] } })
  ]);
  const sTest = fixture(seasonalOwner);
  // 1) Young-only transfer from treated -> untreated must leave untreated's seasonal keys intact.
  await sTest.run(sTest.command("production", "transferLivestock", "treated", {
    operationId: "pen", targetBuildingId: "untreated", targetOperationId: "pen", adults: 0, youngIndices: [0]
  }));
  assert.equal(operation(sTest, "untreated", "pen").herd.lastBirthSeasonKey, "");
  assert.equal(operation(sTest, "untreated", "pen").herd.lastWoolSeasonKey, "");
  // 2) Transfer 2 already-treated adults (1 male, 1 female, 1 woolReady) into untreated (3 adults: 1 male, 2 females).
  await sTest.run(sTest.command("production", "transferLivestock", "treated", {
    operationId: "pen", targetBuildingId: "untreated", targetOperationId: "pen", adults: 2, breedingMales: 1
  }));
  const mixedPlan = planLivestockTenday({
    profile: livestockProfileForSpecies("sheep"),
    state: operation(sTest, "untreated", "pen").herd,
    seasonId: "spring", seasonKey: "0", availableFeedUnits: 10, availableWorkQd: 20, elapsedQd: 4
  });
  assert.equal(mixedPlan.born, 2, "only the 2 untreated destination females breed, not the already-bred incoming female");
  assert.equal(mixedPlan.stateAfter.woolReady, 4, "1 carried woolReady + 3 newly grown wool on untreated destination sheep");
  // 3) Full transfer into an empty pen carries feedCreditNumerator & productionRemainders and clears source.
  const creditOwner = holding([
    pen("full-src", { speciesId: "goats", herd: { adults: 2, breedingMales: 1, feedCreditNumerator: 17, productionRemainders: { eggs: 0, milk: 4000 }, young: [] } }),
    pen("empty-dst", { speciesId: "goats", herd: { adults: 0, breedingMales: 0, young: [] } })
  ]);
  const cTest = fixture(creditOwner);
  await cTest.run(cTest.command("production", "transferLivestock", "full-src", {
    operationId: "pen", targetBuildingId: "empty-dst", targetOperationId: "pen", adults: 2, breedingMales: 1
  }));
  assert.equal(operation(cTest, "empty-dst", "pen").herd.feedCreditNumerator, 17);
  assert.equal(operation(cTest, "empty-dst", "pen").herd.productionRemainders.milk, 4000);
  assert.equal(operation(cTest, "full-src", "pen").herd.feedCreditNumerator, 0);
  assert.equal(operation(cTest, "full-src", "pen").herd.productionRemainders.milk, 0);
}

console.log("Production v74 stages 3A and 3A+: commands, labor, catalog, card projection and static imports passed.");
