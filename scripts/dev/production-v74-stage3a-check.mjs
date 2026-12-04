import assert from "node:assert/strict";
import { createBuildingOperationExecutor } from "../apps/building-operation-executor.js";
import { COMMAND_ERROR } from "../data/command-result.js";
import { LABOR_WITHDRAWAL_UNAVAILABLE } from "../data/labor-mutations.js";
import { normalizeHoldingsPartition } from "../data/normalizers.js";
import { appendHoldingOperation } from "../data/operations.js";
import { personnelOfficeCashback } from "../engines/economy/personnel-office.js";
import { prepareConstructionCrewV74 } from "../engines/production/construction.js";
import { planProductionLabor } from "../engines/production/labor.js";
import { stepCraftOperation } from "../engines/production/craft.js";
import { planBuildingDemolitionV74 } from "../engines/production/demolition.js";
import { normalizeBuildingProduction } from "../engines/production/operations.js";
import { projectStorageLogV74 } from "../engines/production/projection.js";
import { minimumStorageCapacityV74 } from "../engines/production/storage.js";
import { prepareSingleTendayV74, prepareTendaysV74 } from "../engines/production/tenday-v74.js";

const users = { gm: { id: "gm", isGM: true }, player: { id: "player", isGM: false }, other: { id: "other", isGM: false } };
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
function fixture(owner, catalog, rollDice = (count) => Array(count).fill(6)) {
  let data = { meta: { revision: 10 }, holdings: [owner], ...(catalog ? { catalog } : {}) };
  let writes = 0;
  let nextError;
  let id = 0;
  const whispers = [];
  const execute = createBuildingOperationExecutor({ userById: (sender) => users[sender], rollDice,
    whisper: (...args) => { whispers.push(args); }, transaction: async (update, options) => {
      assert.equal(options.localAuthority, true);
      assert.equal(options.scope, "holdings");
      const draft = structuredClone(data);
      let skipped = false;
      const result = await update(draft, { skip: (value) => { skipped = true; return value; } });
      if (!skipped) {
        if (nextError) throw nextError;
        draft.meta.revision++;
        data = draft;
        writes++;
      }
      return result;
    } });
  return { get owner() { return data.holdings[0]; }, get writes() { return writes; }, whispers,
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
  const owner = holding([project], [], [], 383);
  addCrew(owner, [person("one"), person("two"), person("old", { traitsText: "Крепкий" }),
    person("current", { traitsText: "Мастеровой", volunteerLabor: true })]);
  const debt = (id, periodIndex, dueCopper = 5) => ({ id: `wage-${id}`, kind: "wage", recipientKind: "resident", recipientId: id, sourceId: id,
    periodIndex, periodKey: `tenday:${periodIndex}`, dueCopper, paidCopper: 0, status: "unpaid" });
  owner.finance = { obligations: [debt("old", 0), debt("current", 1, 500)] };
  const expectedCrew = prepareConstructionCrewV74(owner, "crew", { blockedWorkerIds: new Set(["old", "current"]) });
  assert.deepEqual(expectedCrew.members.map(({ id }) => id), ["one", "two"]);
  assert.equal(expectedCrew.leader.id, "boss");
  assert.ok(expectedCrew.dice < prepareConstructionCrewV74(owner, "crew").dice);
  const pools = [];
  const rollConstructionDice = (pool) => { pools.push(pool); return [6]; };
  const result = await runTenday(owner, { rollConstructionDice });
  assert.deepEqual(pools, [expectedCrew.dice], "old wage debt, even repaid in this period, and unpaid current debt are excluded before the pool");
  assert.equal(result.preparedHolding.finance.obligations.find((row) => row.id === "wage-old").paidCopper, 5);
  assert.equal(result.preparedHolding.finance.obligations.find((row) => row.id === "wage-current").paidCopper, 0);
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
    assert.deepEqual(preview.preview.labor[0].removedAllocations, [job]);
    assert.deepEqual(preview.preview.labor[0].removedGoals, [goal]);
    assert.equal(preview.preview.labor[0].removedLocks.length, 1);
    assert.equal(test.writes, 0);
    await assert.rejects(test.run({ ...request, confirmed: true, token: "stale" }, "gm"), conflict);
    await test.run(confirm(request, preview), "gm");
    assert.deepEqual(test.owner.people.list[0].workAllocations, [other]);
    assert.deepEqual(test.owner.workforcePlan.productionGoals, []);
    assert.deepEqual(test.owner.workforcePlan.locks, []);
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
}

console.log("Production v74 stage 3A: five command contracts and eleven audit/review regressions passed.");
