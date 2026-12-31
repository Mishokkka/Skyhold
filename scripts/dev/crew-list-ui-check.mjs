import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import Handlebars from "handlebars";
import { focusReturnSelector, rememberApplicationFocusReturn, restoreApplicationFocus } from "../apps/common/window-focus-keeper.js";
import { ResidentDomain } from "../apps/domains/resident-domain.js";
import { ResidentEventDomain } from "../apps/domains/events/resident-events.js";
import { SkyholdData } from "../data/store.js";
import { worldMarketFixture } from "./world-ship-market-characterization-check.mjs";

const { data, holding, ship } = worldMarketFixture();
const sailor = holding.people.list[0];
holding.people.list.push({ id: "resident", name: "Житель" }, { id: "dead", dead: true });
const tabs = () => ResidentDomain._preparePeopleTabs.call({ activePeopleTab: "ship-crew" }, holding);
assert.deepEqual(tabs().map(({ id, count }) => [id, count]), [["living", 1], ["ship-crew", 1]]);
assert.equal(ResidentDomain._homeLabel(sailor, holding), ship.name);
const ui = { ...ResidentEventDomain, _canManagePeople: () => true, activeHoldingId: holding.id };
const renderPeople = Handlebars.compile(readFileSync(new URL("../../templates/parts/skyhold-tab-people.hbs", import.meta.url), "utf8"));
const context = { active: { people: true }, holding, rows: { people: [sailor] } };
assert.match(renderPeople({ ...context, canManagePeople: true }), /data-action="open-resident-card"/);
assert.doesNotMatch(renderPeople({ ...context, canManagePeople: false }), /data-action="open-resident-card"/);
function nameButton(holdingId, id, name) {
  const html = renderPeople({ ...context, canManagePeople: true, holding: { id: holdingId }, rows: { people: [{ id, name }] } });
  const tag = html.match(/<button[^>]+data-action="open-resident-card"[^>]*>/)[0];
  const attributes = Object.fromEntries([...tag.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, key, value]) => [key, value]));
  return { tagName: "BUTTON", getAttribute: key => attributes[key] ?? null };
}
const editor = {};
rememberApplicationFocusReturn(editor, nameButton("home", "first", "Old"));
const renamed = nameButton("home", "first", "New");
const candidates = [nameButton("ship", "first", "New"), nameButton("home", "second", "New"), renamed];
let focused;
for (const candidate of candidates) candidate.focus = () => { focused = candidate; };
const root = { querySelector: selector => candidates.find(candidate => focusReturnSelector(candidate) === selector) };
assert.equal(restoreApplicationFocus(editor, { root }), true);
assert.equal(focused, renamed);
const row = { dataset: { id: sailor.id, holdingId: holding.id } };
const button = { dataset: { action: "open-resident-card" }, closest: selector => selector === ".fbls-person-row" ? row : null };
const opened = [];
const manager = { ...ui, _openResidentEditor: (...args) => opened.push(args) };
manager._onOpenResidentCard({ currentTarget: button });
manager.activeHoldingId = ship.id;
manager._onOpenResidentCard({ currentTarget: button });
assert.deepEqual(opened, [[sailor.id, button]]);
assert.equal(await ui._onOpenResidentCard.call({ ...ui, _canManagePeople: () => false }, { currentTarget: button }), null);
const menus = [];
for (const control of [button, { dataset: { action: "crew-shore-duty" } }]) {
  await ui._onResidentContextMenu.call({ ...ui, _showResidentActionMenu: id => menus.push(id) }, {
    currentTarget: row, target: { closest: () => control }, preventDefault() {}, stopPropagation() {}
  });
}
assert.deepEqual(menus, [sailor.id]);
assert.equal(ui._canReturnResidentToShip(sailor, holding), false, "resting crew is already aboard");
sailor.shipAssignment = { shipId: ship.id, away: false, shoreDuty: true };
assert.deepEqual(tabs().map(({ id, count }) => [id, count]), [["living", 2]]);
assert.equal(ui._canReturnResidentToShip(sailor, holding), true, "shore-duty crew can return even before receiving a job");
assert.equal(ui._canReturnResidentToShip(holding.people.list[1], holding), false);
assert.equal(ui._canReturnResidentToShip({ ...sailor, dead: true }, holding), false);
assert.equal(ui._canReturnResidentToShip({ ...sailor, shipAssignment: { shipId: ship.id, away: true } }, holding), false);
ship.activeVoyage = { id: "flight" };
assert.equal(ui._canReturnResidentToShip(sailor, holding), false);
ship.activeVoyage = null;
ship.transportOrderId = "transport-returned-awaiting-payment";
assert.equal(ui._canReturnResidentToShip(sailor, holding), false, "a physically returned ship still needs to complete its transport assignment");
delete ship.transportOrderId;
ui._canManagePeople = () => false;
assert.equal(ui._canReturnResidentToShip(sailor, holding), false);
ui._canManagePeople = () => true;

const previousGet = SkyholdData.get;
let forwarded = null;
try {
  SkyholdData.get = () => data;
  const contextOpened = [];
  const rowWithButton = { querySelector: selector => selector === '[data-action="open-resident-card"]' ? button : null };
  await ui._executeResidentContextAction.call({
    ...ui,
    element: { querySelector: selector => selector === `.fbls-person-row[data-id="${sailor.id}"]` ? rowWithButton : null },
    _openResidentEditor: (...args) => contextOpened.push(args)
  }, sailor.id, "edit");
  assert.deepEqual(contextOpened, [[sailor.id, button]]);
  ui._onCrewShoreDuty = async (event, type) => { forwarded = { ...event.currentTarget.dataset, type }; };
  await ui._executeResidentContextAction(sailor.id, "return-to-ship");
  assert.deepEqual(forwarded, { residentId: sailor.id, shipId: ship.id, holdingId: holding.id, revision: data.meta.revision, type: "return-to-ship" });
} finally { SkyholdData.get = previousGet; }
console.log("Crew list: counts, ship housing label, return action eligibility and authority command routing passed.");
