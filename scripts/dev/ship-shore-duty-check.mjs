import assert from "node:assert/strict";
import { isResidentPresent, isResidentInPopulation, isResidentRestingOnShip, hasResidentSettlementWork } from "../data/resident-presence.js";
import { embarkShipCrew, disembarkShipCrew } from "../engines/ships/crew.js";
import { ResidentDomain } from "../apps/domains/resident-domain.js";
import { createShipOperationExecutor } from "../apps/ship-operation-executor.js";
import { prepareShipsContext, prepareShipWindowContext } from "../apps/ships-context.js";
import { worldMarketFixture } from "./world-ship-market-characterization-check.mjs";

const fixture = worldMarketFixture();
let data = fixture.data;
const gm = { id: "gm", isGM: true }, player = { id: "player", isGM: false };
data.holdings[0].gm.playersCanEditResidents = true;
data.holdings[0].gm.playersCanManageShips = false;
data.holdings[0].visibility = "public";
const read = () => ({ holding: data.holdings[0], ship: data.holdings[0].special.ships.list[0], person: data.holdings[0].people.list[0] });
let { holding, ship, person } = read();
assert.equal(isResidentPresent(person), true);
assert.equal(isResidentRestingOnShip(person, holding), true, "crew membership suffices before the first voyage marker exists");
assert.equal(isResidentInPopulation(person, holding), false);
assert.deepEqual(ResidentDomain._preparePeopleTabs.call({ activePeopleTab: "ship-crew" }, holding).map((row) => [row.id, row.count, row.active]), [["living", 0, false], ["ship-crew", 1, true]]);
assert.equal(ResidentDomain._calculatePersonMorale(person, holding).total, 0);
person.home = "house";
holding.buildings.list = [{ id: "house", name: "Дом", functions: { housing: true }, housing: { capacity: 1 } }];
const housingMethods = { ...ResidentDomain };
assert.equal(housingMethods._residentHousingIndex(holding).occupantsByBuildingKey.size, 0, "a stale home must not occupy housing while aboard");
assert.equal(housingMethods._housingOccupants(holding, holding.buildings.list[0]).length, 0);
assert.equal(hasResidentSettlementWork({ id: "test", workAllocationMode: "explicit", workAllocations: [{ normalQd: 2 }] }, holding), true);

const skipToken = Symbol("skip");
let commits = 0;
const execute = createShipOperationExecutor({
  getUser: (id) => id === "gm" ? gm : player,
  skip: (value) => ({ [skipToken]: true, value }),
  updateHolding: async (_id, updater) => {
    const draft = structuredClone(data);
    const result = await updater(draft.holdings[0], draft);
    if (result?.[skipToken]) return result.value;
    draft.meta.revision += 1; data = draft; commits += 1; return result;
  }
});
const operation = { type: "shore-duty", operationId: "shore-test", expectedRevision: 1, holdingId: holding.id, shipId: ship.id, residentId: person.id };
const original = JSON.stringify(data);
await assert.rejects(execute({ ...operation, residentId: "unknown" }, { userId: "gm" }), /составе/);
assert.equal(JSON.stringify(data), original);
data.holdings[0].gm.playersCanEditResidents = false;
await assert.rejects(execute(operation, { userId: "player", remote: true }), /Нет права/);
data.holdings[0].gm.playersCanEditResidents = true;
data.holdings[0].visibility = "gm";
await assert.rejects(execute(operation, { userId: "player", remote: true }), /Нет права/);
data.holdings[0].visibility = "public";
assert.equal((await execute(operation, { userId: "player", remote: true })).shoreDuty, true);
assert.equal((await execute(operation, { userId: "player", remote: true })).replay, true);
assert.equal(commits, 1, "retry never enrolls or bills twice");
({ holding, ship, person } = read());
assert.equal(isResidentInPopulation(person, holding), true);
assert.equal(isResidentRestingOnShip(person, holding), false);
assert.equal(housingMethods._housingOccupants(holding, holding.buildings.list[0]).length, 1);
const returnOperation = { type: "return-to-ship", operationId: "return-test", expectedRevision: 2, holdingId: holding.id, shipId: ship.id, residentId: person.id };
const confirmedReturnOperation = { ...returnOperation, confirmedLaborWithdrawal: true };
person.home = "house";
await assert.rejects(execute(confirmedReturnOperation, { userId: "player", remote: true }), /Нельзя освободить назначения экипажа/, "a home alone requires building edit permission");
assert.equal(read().person.home, "house");

const secretHome = { id: "secret-home", name: "Секретный дом", visibility: "gm", functions: { housing: true }, housing: { capacity: 1 } };
holding.buildings.list.push(secretHome);
holding.gm.playersCanEditBuildings = true;
for (const home of [secretHome.id, secretHome.name]) {
  person.home = home;
  await assert.rejects(execute(confirmedReturnOperation, { userId: "player", remote: true }), /Нельзя освободить назначения экипажа/, `player cannot clear hidden housing referenced by ${home}`);
  assert.equal(read().person.home, home);
}
assert.equal(commits, 1, "denied withdrawals must not commit");
holding.gm.playersCanEditBuildings = false;
person.home = "house";
person.workAssignment = "house";
person.workAllocations = [{ sourceId: "house", functionId: "housing", normalQd: 2, overtimeQd: 1 }];
holding.buildings.list[0].workerAdmissionOverrideIds = [person.id];
holding.constructionCrews = [{
  id: "crew", memberIds: [person.id], distributedIds: [person.id], leaderId: person.id, distributedLeaderId: person.id
}];
holding.constructionCrewIds = [person.id];
holding.gm.defense = { commanderId: person.id, squads: [{ memberIds: [person.id], sergeantId: person.id }] };
const crewBeforeReturn = [...ship.crewResidentIds];
holding.gm.playersCanEditResidents = false;
await assert.rejects(execute(returnOperation, { userId: "player", remote: true }), /Нет права/);
holding.gm.playersCanEditResidents = true;
ship.location.kind = "market";
await assert.rejects(execute(returnOperation, { userId: "gm" }), /только когда корабль дома/);
ship.location.kind = "home";
await assert.rejects(execute(returnOperation, { userId: "player", remote: true }), /Нельзя освободить назначения экипажа/, "player without building/defense edit permission cannot clear settlement work via return-to-ship");
holding.gm.playersCanEditBuildings = true;
await assert.rejects(execute(returnOperation, { userId: "player", remote: true }), /Нельзя освободить назначения экипажа/, "player without defense edit permission cannot clear defense command/squads via return-to-ship");
holding.gm.playersCanEditDefense = true;
holding.buildings.list.push({ id: "secret-post", name: "Секретный пост", visibility: "gm", functions: { defense: true } });
person.workAllocations.push({ sourceId: "secret-post", functionId: "defense", normalQd: 2, overtimeQd: 0 });
holding.workforcePlan = { version: 2, locks: [{ personId: person.id, sourceId: "secret-post", functionId: "defense", visibility: "gm" }], productionGoals: [] };
await assert.rejects(execute(returnOperation, { userId: "player", remote: true }), /Нельзя освободить назначения экипажа/, "player cannot clear hidden GM work or hidden GM locks via return-to-ship");
assert.equal(person.workAllocations.length, 2, "rejected hidden-work return must leave resident allocations untouched");
assert.equal(holding.workforcePlan.locks.length, 1, "rejected hidden-work return must leave GM locks untouched");
person.workAllocations = [{ sourceId: "house", functionId: "housing", normalQd: 2, overtimeQd: 1 }];
holding.workforcePlan = { version: 2, locks: [{ personId: person.id, sourceId: "house", functionId: "housing" }], productionGoals: [] };
await assert.rejects(execute(returnOperation, { userId: "player", remote: true }), (error) => error?.code === "crew-labor-confirmation-required", "visible locks require explicit confirmation before return-to-ship");
const returnedToShip = await execute(confirmedReturnOperation, { userId: "player", remote: true });
assert.equal(returnedToShip.shoreDuty, false);
assert.equal(returnedToShip.clearedAssignments, 11, "all active settlement assignments are cleared on confirmed return to ship");
assert.equal((await execute(confirmedReturnOperation, { userId: "player", remote: true })).replay, true);
assert.equal(commits, 2, "return retry never clears or bills twice");
({ holding, ship, person } = read());
assert.deepEqual(holding.workforcePlan.locks, [], "confirmed return-to-ship removes the visible lock");
assert.deepEqual(ship.crewResidentIds, crewBeforeReturn, "returning one resident does not change the crew roster");
assert.equal(person.shipAssignment.shoreDuty, undefined);
assert.equal(person.shipAssignment.away, false);
assert.equal(person.home, "");
assert.equal(person.workAssignment, "");
assert.deepEqual(person.workAllocations, []);
assert.deepEqual(holding.buildings.list[0].workerAdmissionOverrideIds, [person.id], "GM admission overrides survive return-to-ship");
assert.deepEqual(holding.constructionCrews[0].memberIds, []);
assert.deepEqual(holding.constructionCrews[0].distributedIds, []);
assert.equal(holding.constructionCrews[0].leaderId, "");
assert.equal(holding.constructionCrews[0].distributedLeaderId, "");
assert.deepEqual(holding.constructionCrewIds, []);
assert.equal(holding.gm.defense.commanderId, "");
assert.deepEqual(holding.gm.defense.squads[0].memberIds, [""]);
assert.equal(holding.gm.defense.squads[0].sergeantId, "");
assert.equal(isResidentRestingOnShip(person, holding), true);

person.shipAssignment.shoreDuty = true;
person.home = "house";
person.workAllocations = [{ sourceId: "house", functionId: "housing", normalQd: 4, overtimeQd: 0 }];
holding.constructionCrews = [{ id: "crew", memberIds: [person.id], leaderId: person.id }];
holding.gm.defense = { commanderId: person.id, squads: [{ memberIds: [person.id], sergeantId: person.id }] };
person.workAssignment = "";
assert.equal(isResidentInPopulation(person, holding), true, "shore duty survives a vacancy until departure");
embarkShipCrew(holding, ship, 4);
assert.equal(person.home, "");
assert.equal(person.shipAssignment.shoreDuty, undefined);
assert.equal(isResidentInPopulation(person, holding), false);
assert.deepEqual(person.workAllocations, []);
assert.deepEqual(holding.constructionCrews[0].memberIds, []);
assert.equal(holding.gm.defense.commanderId, "");
assert.deepEqual(holding.gm.defense.squads[0].memberIds, [""]);
await assert.rejects(execute({ ...operation, operationId: "shore-while-away", expectedRevision: 3 }, { userId: "gm" }), /составе/);
await assert.rejects(execute({ type: "crew", operationId: "remove-away-crew", holdingId: holding.id, shipId: ship.id, crewResidentIds: [], expectedRevision: 3 }, { userId: "gm" }), /вне поселения/);
disembarkShipCrew(holding, ship, 8);
assert.equal(isResidentRestingOnShip(person, holding), true);
assert.equal(person.home, "");
assert.equal(person.workAssignment, "");
const noMembership = structuredClone(holding);
noMembership.special.ships.list[0].crewResidentIds = [];
assert.equal(isResidentInPopulation(person, noMembership), true, "a historic marker is not current membership");

// H1: GM can confirm withdrawal even when hidden GM work & locks are attached.
person.shipAssignment.shoreDuty = true;
person.home = secretHome.id;
person.workAllocations = [{ sourceId: "secret-post", functionId: "defense", normalQd: 4, overtimeQd: 0 }];
holding.workforcePlan = { version: 2, locks: [{ personId: person.id, sourceId: "secret-post", functionId: "defense", visibility: "gm" }], productionGoals: [] };
const gmReturnOp = { type: "return-to-ship", operationId: "gm-return-hidden", expectedRevision: data.meta.revision, holdingId: holding.id, shipId: ship.id, residentId: person.id };
await assert.rejects(execute(gmReturnOp, { userId: "gm" }), (error) => error?.code === "crew-labor-confirmation-required", "GM return-to-ship with locks still requires explicit confirmation");
const gmReturned = await execute({ ...gmReturnOp, confirmedLaborWithdrawal: true }, { userId: "gm" });
assert.equal(gmReturned.shoreDuty, false);
({ holding, ship, person } = read());
assert.equal(person.home, "", "GM may clear a hidden home");
assert.deepEqual(person.workAllocations, []);
assert.deepEqual(holding.workforcePlan.locks, []);

// H2: Player ship detail context must not disclose GM-only crew members or hidden commanders.
const hiddenSailor = {
  id: "gm-spy-sailor",
  name: "Тайный агент",
  visibility: "gm",
  injuredDays: 5,
  shipCrewRank: "Капитан",
  shipCrewDuty: "Навигатор",
  shipAssignment: { shipId: ship.id, away: false }
};
holding.people.list.push(hiddenSailor);
ship.crewResidentIds = [...new Set([...(ship.crewResidentIds ?? []), hiddenSailor.id])];
ship.commanderResidentId = hiddenSailor.id;
ship.commanderName = hiddenSailor.name;
const priorGame = globalThis.game;
let gmShipRow;
let playerShipRow;
try {
  globalThis.game = { user: gm };
  gmShipRow = prepareShipWindowContext(holding, { revision: data.meta.revision, data, shipId: ship.id }).rows[0];
  globalThis.game = { user: player };
  playerShipRow = prepareShipWindowContext(holding, { revision: data.meta.revision, data, shipId: ship.id }).rows[0];
  person.name = hiddenSailor.name;
  ship.commanderResidentId = person.id;
  const shipWindowOptions = { revision: data.meta.revision, data, shipId: ship.id };
  assert.equal(prepareShipWindowContext(holding, shipWindowOptions).rows[0].commanderName, person.name,
    "the public commander remains visible by ID when a GM-only resident has the same name");
  person.name = "Новое имя командира";
  assert.equal(prepareShipWindowContext(holding, shipWindowOptions).rows[0].commanderName, person.name,
    "the ship window shows the linked resident's current name instead of the hidden name saved on the ship");
  assert.equal(prepareShipsContext(holding, shipWindowOptions).rows[0].commanderName, person.name,
    "the fleet overview also shows the linked resident's current name");
  for (const commanderId of ["", "missing-commander"]) {
    ship.commanderResidentId = commanderId;
    assert.equal(prepareShipWindowContext(holding, shipWindowOptions).rows[0].commanderName, "",
      "the name fallback still conceals a GM-only name when the ID cannot be resolved");
  }
} finally {
  if (priorGame === undefined) delete globalThis.game;
  else globalThis.game = priorGame;
}
assert.equal(gmShipRow.crewRoster.some((row) => row.id === hiddenSailor.id), true, "GM sees hidden crew in ship roster");
assert.equal(gmShipRow.commanderName, hiddenSailor.name, "GM sees hidden commander name");
assert.equal(playerShipRow.crewRoster.some((row) => row.id === hiddenSailor.id || row.name === hiddenSailor.name), false, "player ship roster must omit GM-only crew members");
assert.equal(JSON.stringify(playerShipRow).includes(hiddenSailor.name), false, "player ship detail context must not leak hidden crew or commander names");
assert.equal(playerShipRow.commanderName, "", "player ship context must hide GM-only commander name");
assert.equal(playerShipRow.crewResidentIds, undefined, "player ship context must strip raw crewResidentIds");

console.log("FBL Skyhold ship shore duty check passed.");
