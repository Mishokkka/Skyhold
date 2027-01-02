import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { handleSkyholdSocketPayload, registerStorageOperationExecutor, SkyholdData } from "../data/store.js";
import { stableDataHash } from "../data/storage-commit.js";
import { deleteCollectionRow } from "../data/collection-operations.js";
import { mergeHoldingDefaults } from "../data/normalizers.js";
import { FinanceStorageDomain } from "../apps/domains/finance/storage-domain.js";
import { FinanceTreasuryDomain } from "../apps/domains/finance/treasury-domain.js";
import { prepareMarketOutboundContext } from "../apps/market/outbound-context.js";
import { normalizeStorageItemRow } from "../data/normalizers/storage.js";
import { normalizeStorageRoomId } from "../engines/storage/capacity.js";
import { economyLedgerStorageRows } from "../engines/economy/ledger.js";
import { buildTendayOperationPayload } from "../engines/tenday/operation-payload.js";
import { ResidentDomain } from "../apps/domains/resident-domain.js";
import { AssignmentDomain } from "../apps/domains/assignment-domain.js";
import { BuildingDomain } from "../apps/domains/building-domain.js";
import { resourceUnitLoad } from "../core/resources.js";
import { appendHoldingOperation } from "../data/operations.js";
import { COMMAND_ERROR } from "../data/command-result.js";
import { buildPlayerPatch, validatePlayerPatch } from "../data/player-write-guard.js";
import { getSkyholdWorkflowService } from "../workflows/skyhold-workflow-service.js";

globalThis.foundry = { applications: { api: { ApplicationV2: class {}, HandlebarsApplicationMixin: Base => Base } } };
const { StorageEventDomain, StorageEventActions } = await import("../apps/domains/events/storage-events.js");
const { createStorageOperationExecutor } = await import("../apps/storage-operation-executor.js");
const { SkyholdStorageActionDialog } = await import("../apps/storage-action-dialog.js");
const { NavigationEventDomain } = await import("../apps/domains/events/navigation-events.js");
const { GmEventDomain } = await import("../apps/domains/events/gm-events.js");
const { ResidentEventDomain } = await import("../apps/domains/events/resident-events.js");
const { createBuildingOperationExecutor } = await import("../apps/building-operation-executor.js");
const { createBuildingCommandClient } = await import("../apps/buildings/command-client.js");
const { SkyholdResourceCatalogEditor } = await import("../apps/editors/resource-catalog-editor.js");

class Element {
  constructor(tag) { this.tag = tag; this.dataset = {}; this.style = {}; this.children = []; this.classList = { add() {} }; }
  setAttribute() {}
  append(...children) { this.children.push(...children); }
  appendChild(child) { this.children.push(child); }
  addEventListener() {}
  focus() {}
  querySelectorAll() { return this.children.filter(child => child.tag === "button"); }
}
const body = new Element("body");
globalThis.document = { body, createElement: tag => new Element(tag), addEventListener() {}, removeEventListener() {} };
globalThis.window = { innerWidth: 1000, innerHeight: 800 };
let warnings = 0;
globalThis.ui = { notifications: { warn: () => warnings++, info() {} } };
globalThis.game = { user: { id: "player", isGM: false } };
const app = { ...StorageEventDomain, _closeStorageContextMenu() {}, _canUseStorage: () => true,
  _storageContextRow: () => { throw new Error("a denied player action must stop before opening a dialog"); } };
await app._showStorageContextMenu();
assert.deepEqual(body.children.at(-1).children.map(button => button.dataset.action), ["move"],
  "player menu must offer only the operation accepted by authority-GM");
for (const method of ["_openStorageGiveDialog", "_openStorageNoteDialog", "_openStorageDeleteDialog"]) await app[method]();
await app._onStorageDrop({ preventDefault() {}, stopPropagation() {}, currentTarget: { classList: { remove() {} } },
  dataTransfer: { getData: () => { throw new Error("player drop must not read/resolve Foundry items"); } } });
await app._setStorageMoneyFromUi({ changedField: { closest: () => { throw new Error("player money controls must stop before editing"); } } });
assert.equal(warnings, 4, "denied dialogs and drop explain the GM requirement locally");

globalThis.game.user = { id: "gm", isGM: true };
await app._showStorageContextMenu();
assert.deepEqual(body.children.at(-1).children.map(button => button.dataset.action), ["move", "give", "note", "delete"]);
let writes = 0;
const executor = createStorageOperationExecutor({ getUser: () => ({ id: "player", isGM: false }),
  updateHolding: () => { writes++; throw new Error("permission denial must precede writes"); } });
for (const type of ["depositItem", "withdrawResource", "giveStoredItem"]) {
  await assert.rejects(executor({ type, operationId: type, holdingId: "holding" }, { userId: "player", remote: true }), /directly by a GM/);
}
assert.equal(writes, 0, "UI alignment preserves server permission checks");

const wood = { id: "wood-row", resourceId: "wood", name: "Дерево", roomId: "outdoors", qty: 6,
  batches: [{ id: "wood-batch", qty: 6, ageQd: 4 }], notes: "" };
const order = { id: "order", status: "booked", direction: "outbound",
  cargo: [{ lotId: "lot", rowId: wood.id, batchId: "wood-batch", qty: 4 }] };
const data = { meta: { revision: 4 }, holdings: ["a", "b"].map(id => mergeHoldingDefaults({
  id, visibility: "public", gm: { playersCanUseStorage: true },
  storage: { resources: [wood], items: [], moneyCopper: 0, log: [] },
  special: { transportV2: { version: 2, orders: [order] } }
})) };
const skip = Symbol("skip");
SkyholdData.get = () => structuredClone(data);
SkyholdData.view = () => data;
SkyholdData.skipTransaction = (value) => ({ [skip]: true, value });
SkyholdData.updateHolding = async (id, updater) => {
  const index = data.holdings.findIndex(holding => holding.id === id);
  assert.ok(index >= 0);
  const draft = structuredClone(data.holdings[index]);
  const result = await updater(draft, data);
  if (result?.[skip]) return result.value;
  data.holdings[index] = mergeHoldingDefaults(draft);
  data.meta.revision++;
  return result;
};
globalThis.HTMLTextAreaElement = class {};
const manager = { ...BuildingDomain, ...FinanceStorageDomain, ...StorageEventDomain, ...NavigationEventDomain, activeHoldingId: "a",
  _onDefenseFieldChange: GmEventDomain._onDefenseFieldChange,
  _safeNumber: (value, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback,
  _normalizeStorageRoomId: normalizeStorageRoomId,
  _formatNumber: String, _moneyContext: () => ({}), _resourcePriceCopper: () => 1, _itemPriceCopper: () => 1,
  _canPlayerWriteFieldPath: () => game.user.isGM, _sanitizeTextBlock: value => value,
  _activeWritableHoldingId() { return this.activeHoldingId; },
  _canUseStorage: () => true, _warnNoActiveHolding: () => ui.notifications.warn("Владение недоступно."),
  requestRender() {}, _storageDefaultActor: () => ({ id: "actor" }) };
assert.ok(StorageEventActions.publicClick.includes("toggle-storage-room-rail"));
{
  const owner = structuredClone(data.holdings[0]);
  owner.special.transportV2.orders = [];
  owner.buildings.list = [{ id: "shed", name: "Сарай", constructionStatus: "built",
    functions: { storage: true }, storage: { capacity: 20 * resourceUnitLoad("wood") } }];
  owner.storage.resources = [{ ...wood, roomId: "shed", visibility: "gm" }];
  const physical = manager._storageRooms(owner).find((room) => room.id === "shed");
  assert.ok(physical.used > 0);
  for (const isGM of [false, true]) {
    game.user.isGM = isGM;
    const room = manager._storageContext(owner, false, "shed").rooms.rows.find((row) => row.id === "shed");
    assert.equal(room.used, isGM ? physical.used : 0);
    assert.equal(room.free, isGM ? physical.free : physical.capacity);
    assert.equal(manager._storageRooms(owner).find((row) => row.id === "shed").used, physical.used);
  }
  const bank = { kind: "bank", resourceId: "money", name: "Комиссия банка", source: "Банк", qty: -10 };
  owner.storage.log = [{ ...bank, roomId: "" }, { ...bank, roomId: "treasury" }, { ...bank, roomId: "treasury", visibility: "gm" }];
  for (const isGM of [false, true]) {
    game.user.isGM = isGM;
    const rows = manager._storageLogRows(owner, []);
    assert.equal(rows.length, isGM ? 3 : 2);
    for (const row of rows) assert.deepEqual([row.kindLabel, row.source, row.name, row.roomLabel], ["Банк", "Банк", bank.name, ""]);
  }
  for (const visibility of ["public", "gm"]) {
    const building = { id: "shop", templateId: "fasti-shop", name: "Редкости", visibility, special: { kind: "fasti-shop", data: { unlockCostCopper: 100 } } };
    owner.buildings.list = [building];
    owner.storage.moneyCopper = 100;
    building.special.data.contributionLog = [{ id: "legacy", operationId: "legacy" }];
    owner.storage.log = [{ operationId: "legacy", kind: "expense", resourceId: "money", qty: -1, source: "Лавка Фасти ди Ото" }];
    const contribute = createStorageOperationExecutor({ getUser: () => game.user, updateHolding: (_id, update) => update(owner, data) });
    await contribute({ type: "contributeUniqueBuilding", holdingId: owner.id, buildingId: building.id,
      operationId: `contribute-${visibility}`, qty: 5 }, { userId: game.user.id });
    const row = owner.storage.log.at(-1);
    assert.deepEqual([row.sourceId, row.source, row.roomId, row.visibility], ["shop", building.name, "", visibility === "gm" ? "gm" : undefined]);
    const snapshot = structuredClone(owner.storage.log);
    for (const isGM of [false, true]) {
      game.user.isGM = isGM;
      const rows = manager._storageLogRows(owner, []);
      assert.equal(rows.length, isGM || visibility === "public" ? 2 : 0);
      if (!isGM) for (const entry of rows) assert.equal(entry.source, building.name);
      assert.deepEqual(owner.storage.log, snapshot);
    }
  }
}

{
  const owner = structuredClone(data.holdings[0]);
  const legacy = { source: "Лавка Фасти ди Ото", kind: "expense", resourceId: "money", qty: -1 };
  owner.storage.log = [{ ...legacy, operationId: "b" }, { ...legacy, operationId: "unknown" }];
  const first = { id: "a", templateId: "fasti-shop", name: "Первая" };
  const second = { id: "b", templateId: "laputa-fasti-shop", name: "Вторая",
    special: { data: { contributionLog: [{ operationId: "b" }] } } };
  owner.buildings.list = [first, second];
  game.user.isGM = false;
  const sources = () => manager._storageLogRows(owner, []).map((row) => row.source);
  assert.deepEqual(sources(), ["Вторая"]);
  second.special.data.contributionLog = [{ id: "b" }];
  assert.deepEqual(sources(), ["Вторая"]);
  second.visibility = "gm";
  assert.deepEqual(sources(), []);
  owner.buildings.list = [second, { id: "hall", name: "Зал", notes: "Фасти" }];
  assert.deepEqual(sources(), []);
  game.user.isGM = true;
  assert.equal(sources().length, 2);

  // The storage journal can retain contributions after the shop's shorter history rolls over.
  owner.storage.log = [{ ...legacy, operationId: "expired-contribution" }];
  const contributionLog = Array.from({ length: 100 }, (_, index) => ({ operationId: `newer-${index}` }));
  const hidden = { id: "hidden", visibility: "gm", special: { kind: "fasti-shop", data: { contributionLog } } };
  for (const buildings of [[first, hidden], [first]]) {
    owner.buildings.list = buildings;
    game.user.isGM = false;
    assert.deepEqual(sources(), [], "truncation or demolition cannot transfer a hidden contribution to the public shop");
    game.user.isGM = true;
    assert.deepEqual(sources(), [legacy.source]);
  }
}

const qtyChange = (value, defaultValue) => manager._onFieldChange({
  preventDefault() {},
  currentTarget: { value: String(value), defaultValue, dataset: { type: "number", field: "holdings.0.storage.resources.0.qty" },
    closest: () => ({ dataset: { storageHoldingId: "a", storageRowId: wood.id, storageRowRoomId: "outdoors", storageResourceId: "wood" } }) }
});
const row = (index) => data.holdings[index].storage.resources.find(resource => resource.id === wood.id);
const originalHolding = data.holdings[0];
data.holdings[0] = mergeHoldingDefaults({
  ...originalHolding,
  storage: { ...originalHolding.storage, resources: [wood, { ...wood, resourceId: "stone", name: "Камень", batches: [] }] }
});
const ambiguousHolding = structuredClone(data.holdings[0]);
assert.equal(ambiguousHolding.storage.resources.length, 2, "old duplicate IDs can survive holding normalization");
await qtyChange(9);
assert.deepEqual(data.holdings[0], ambiguousHolding, "an inline edit cannot choose the first of two matching storage IDs");
data.holdings[0] = originalHolding;

const saleChange = (index, checked) => manager._onFieldChange({
  preventDefault() {},
  currentTarget: { checked, dataset: { type: "checkbox", field: `holdings.0.storage.items.${index}.forSale` },
    closest: () => ({ dataset: { storageHoldingId: "a", storageRowId: "sale-item", storageRowRoomId: "outdoors" } }) }
});
const item = { id: "sale-item", name: "Канат", roomId: "outdoors", qty: 1, forSale: false };
data.holdings[0].storage.items = [item];
await saleChange(0, true);
assert.equal(data.holdings[0].storage.items[0].forSale, true, "a unique item still supports the sale toggle");
data.holdings[0].storage.items.push({ ...item, name: "Сундук" });
await saleChange(1, true);
assert.equal(data.holdings[0].storage.items[0].forSale, true, "editing a duplicate item must leave the other sale flag intact");
assert.equal(data.holdings[0].storage.items[1].forSale, false);
data.holdings[0].storage.items = [];
manager._onSelectHolding({ preventDefault() {}, currentTarget: { value: "b" } });
await qtyChange(9);
assert.equal(row(1).qty, 6, "the form rendered for A cannot edit an identically named row in B");
assert.equal(row(0).qty, 9, "the rendered holding ID remains authoritative during a switch");
manager.activeHoldingId = "a";
assert.deepEqual(row(0).batches.find(batch => batch.id === "wood-batch"), wood.batches[0]);
assert.equal(row(0).batches.find(batch => batch.ageQd === 0).qty, 3);
const afterIncrease = structuredClone(data);
await qtyChange(3);
assert.deepEqual(data, afterIncrease, "the inline editor must not lower stock beneath accepted cargo");
await qtyChange(5);
assert.equal(row(0).qty, 5);
assert.equal(row(0).batches.find(batch => batch.id === "wood-batch").qty, 4);
const afterOtherEdit = structuredClone(data);
await qtyChange(8, "6");
assert.deepEqual(data, afterOtherEdit, "an absolute edit in a stale field must not overwrite a newer balance");

{
  const holding = data.holdings[0];
  const actor = { id: "retry-recipient", uuid: "Actor.retry-recipient" };
  let command;
  let writes = 0;
  registerStorageOperationExecutor(async (operation) => {
    command = operation;
    writes++;
    throw Object.assign(new Error("Ответ потерян"), { code: COMMAND_ERROR.TIMEOUT });
  });
  const issue = () => manager._withdrawStoredResource({ holdingId: holding.id, expectedRevision: data.meta.revision,
    row: row(0), qty: 1, actor });
  const previousError = console.error;
  const confirm = manager._confirmAction;
  try {
    console.error = () => {};
    await issue();
    await issue();
    assert.equal(writes, 1, "the ordinary action cannot start another transfer while the same inventory result is unknown");
    const event = { preventDefault() {}, stopPropagation() {}, currentTarget: { dataset: { storageHoldingId: holding.id } } };
    manager._confirmAction = async () => false;
    await manager._onCheckStorageTransfer(event);
    assert.equal(manager._pendingStorageTransfer(holding.id), command.operationId, "a missing receipt keeps the pending exchange visible");
    appendHoldingOperation(holding, { type: "system", operationId: command.operationId,
      payload: { userId: game.user.id, result: { ok: true, message: "Выдана одна единица" } } });
    game.user.isGM = false;
    await manager._onCheckStorageTransfer(event);
    game.user.isGM = true;
    assert.equal(manager._pendingStorageTransfer(holding.id), command.operationId, "players cannot clear a GM's reconciliation");
    await manager._onCheckStorageTransfer(event);
    assert.equal(manager._pendingStorageTransfer(holding.id), "");
    assert.equal(writes, 1, "reconciliation reads the late receipt without running another Actor mutation");
  } finally {
    console.error = previousError;
    manager._confirmAction = confirm;
    holding.log = holding.log.filter(entry => entry.operationId !== command?.operationId);
  }
}

{
  const saved = structuredClone(data);
  try {
    const holding = data.holdings[0];
    holding.buildings.list.push({ id: "small-room", name: "Кладовая", constructionStatus: "built",
      functions: { storage: true }, storage: { capacity: 10 * resourceUnitLoad("wood") } });
    holding.storage.resources = [{ ...wood, roomId: "small-room", qty: 6 }];
    holding.special.transportV2.orders = [];
    const edit = (value, defaultValue) => manager._onFieldChange({
      preventDefault() {},
      currentTarget: { value: String(value), defaultValue: String(defaultValue),
        dataset: { type: "number", field: "holdings.0.storage.resources.0.qty" },
        closest: () => ({ dataset: { storageHoldingId: "a", storageRowId: wood.id,
          storageRowRoomId: "small-room", storageResourceId: "wood" } }) }
    });
    const before = structuredClone(data);
    await edit(11, 6);
    assert.deepEqual(data, before, "an absolute increase cannot overfill the rendered room or record a false credit");
    await edit(10, 6);
    assert.equal(row(0).qty, 10);
    assert.equal(data.holdings[0].storage.log.at(-1).qty, 4);
    const pick = SkyholdResourceCatalogEditor.pick;
    let select;
    try {
      SkyholdResourceCatalogEditor.pick = options => { select = options.onSelect; };
      const open = () => manager._onPickStorageResource({ preventDefault() {}, currentTarget: {
        dataset: { storagePickerScope: "row", resourceId: row(0).resourceId },
        closest: () => ({ dataset: { storageHoldingId: "a", storageRowId: wood.id, storageRowRoomId: "small-room" } })
      } });
      open();
      const full = structuredClone(data);
      await select({ id: "marble" });
      assert.deepEqual(data, full, "the heavier material cannot double effective load through the picker");
      await edit(9, 10);
      open();
      data.holdings[0].storage.resources[0].roomId = "outdoors";
      await select({ id: "stone" });
      assert.equal(row(0).resourceId, "wood", "the picker cannot change a row transferred from its rendered room");
      data.holdings[0].storage.resources[0].roomId = "small-room";
      open();
      row(0).batches[0].ageQd = 16;
      const aged = structuredClone(data);
      await select({ id: "stone" });
      assert.deepEqual(data, aged, "a changed batch needs a new material selection");
      open();
      await select({ id: "milk" });
      assert.deepEqual(data, aged, "correcting material identity cannot introduce stock at its expiry boundary");
      row(0).batches[0].ageQd = 4;
      const room = data.holdings[0].buildings.list.find(entry => entry.id === "small-room");
      room.storage.profileResourceIds = ["wood", "marble"];
      room.storage.profileCapacityMultiplier = 0.5;
      open();
      await select({ id: "marble" });
      assert.equal(row(0).resourceId, "marble");
      assert.equal(row(0).qty, 9, "reclassification uses the effective load of the selected material");
      assert.deepEqual(row(0).batches.map(({ qty, ageQd }) => [qty, ageQd]), [[5, 4], [4, 0]]);
      assert.ok(manager._storageRooms(data.holdings[0]).find(entry => entry.id === "small-room").used <= room.storage.capacity);
    } finally {
      SkyholdResourceCatalogEditor.pick = pick;
    }
  } finally {
    Object.assign(data, saved);
  }
}

{
  const savedHoldings = structuredClone(data.holdings);
  const panel = { dataset: { storageHoldingId: "a", roomId: "outdoors" }, classList: { remove() {} } };
  const eventFor = (currentTarget) => ({ currentTarget, preventDefault() {}, stopPropagation() {} });
  const control = (dataset = {}, extra = {}) => ({
    dataset, closest: (selector) => selector === "[data-storage-drop-zone]" ? panel : null, ...extra
  });
  const requests = [];
  registerStorageOperationExecutor(request => { requests.push(request); return { ok: true }; });
  let finishDrop;
  foundry.utils = { fromUuid: () => new Promise(resolve => { finishDrop = resolve; }) };
  const dropping = manager._onStorageDrop({ ...eventFor(panel), dataTransfer: { getData: () => '{"uuid":"Item.dropped"}' } });
  manager._onSelectHolding(eventFor({ value: "b" }));
  finishDrop({ documentName: "Item", id: "dropped", uuid: "Item.dropped", type: "gear" });
  await dropping;
  assert.equal(requests[0].holdingId, "a", "an asynchronous Foundry drop stays in its rendered holding");
  assert.equal(manager.activeTab, "overview", "a completed drop cannot navigate a different holding's window");

  manager._moneyCopper = holding => holding.storage.moneyCopper;
  manager._setMoneyCopper = (holding, total) => { holding.storage.moneyCopper = total; };
  data.holdings[0].storage.moneyCopper = 120;
  data.holdings[1].storage.moneyCopper = 70;
  const moneyCounter = { dataset: { storageMoneyTotal: "100" } };
  const moneyControl = (dataset, value) => control(dataset, {
    value, closest: (selector) => selector === ".fbls-storage-money-counter" ? moneyCounter : panel
  });
  await manager._onStorageMoneyChange(eventFor(moneyControl({ storageMoneyField: "copper" }, "5")));
  assert.deepEqual(data.holdings.map(holding => holding.storage.moneyCopper), [120, 70], "a stale absolute treasury edit must be refused");
  await manager._onAdjustStorageMoney(eventFor(moneyControl({ moneyDenom: "silver", moneyOp: "plus" })));
  assert.deepEqual(data.holdings.map(holding => holding.storage.moneyCopper), [130, 70], "a treasury delta uses the rendered holding's current total");

  const logEntry = { id: "new-log", kind: "note", qty: 0, name: "Новая запись" };
  manager._confirmAction = async () => { data.holdings[0].storage.log.push(logEntry); return true; };
  await manager._onClearStorageLog(eventFor(control()));
  assert.ok(data.holdings[0].storage.log.some(entry => entry.id === logEntry.id), "new journal entries survive an older confirmation");
  data.holdings[1].storage.log.push(logEntry);
  manager._confirmAction = async () => true;
  await manager._onClearStorageLog(eventFor(control()));
  assert.equal(data.holdings[0].storage.log.length, 0);
  manager._confirmAction = async () => assert.fail("empty history must not prompt or write");
  await manager._onClearStorageLog(eventFor(control()));
  assert.ok(data.holdings[1].storage.log.some(entry => entry.id === logEntry.id), "clear log acts only on the rendered holding");

  const shown = [];
  globalThis.CONFIG = { Item: { documentClass: class {
    constructor(data) { this.sheet = { render: () => shown.push(data.name) }; }
  } } };
  data.holdings[0].storage.items = [{ id: "other", name: "Другая строка", roomId: "outdoors" },
    { id: "shared", name: "Канат из A", roomId: "outdoors" }];
  data.holdings[1].storage.items = [{ id: "shared", name: "Сундук из B", roomId: "outdoors" }];
  const itemButton = { dataset: { index: "0" }, closest: () => ({ dataset: { storageHoldingId: "a", storageRowId: "shared" } }) };
  game.user.isGM = false;
  await manager._onOpenStorageItem(eventFor(itemButton));
  assert.deepEqual(shown, ["Канат из A"], "a player opens the rendered item by its ID after reordering and navigation");
  data.holdings[0].visibility = "gm";
  await manager._onOpenStorageItem(eventFor(itemButton));
  assert.deepEqual(shown, ["Канат из A"], "a stale item card rechecks the current visibility");
  game.user.isGM = true;
  delete globalThis.CONFIG;

  data.holdings[0].visibility = "public";
  const savedRooms = manager._storageRooms;
  manager._storageRooms = () => [{ id: "outdoors", label: "Улица", available: true }, { id: "shed", label: "Сарай", available: true }];
  data.holdings[0].storage.resources.push({ ...wood, id: "shed-wood", roomId: "shed" });
  manager._onStorageBatchSelectionChange(eventFor(control({ storageBatchSelect: "shed-wood" }, { checked: true })));
  manager._onStorageBatchSelectionChange(eventFor(control({ storageBatchSelect: wood.id }, { checked: true })));
  assert.equal(manager._storageContext(data.holdings[1], true).batchSelection.selectedCount, 0,
    "matching row IDs in another holding never inherit the active batch selection");
  let moveDialogs = 0;
  SkyholdStorageActionDialog.open = async (config) => {
    moveDialogs++;
    assert.match(config.description, /Улица/);
    assert.equal(config.max, 1, "the only selection in the rendered room is movable");
    return null;
  };
  await manager._onStorageSelectionMove(eventFor(control({ storageBatchKind: "resources" })));
  assert.equal(moveDialogs, 1);
  game.user.isGM = false;
  game.users = [{ id: "gm", active: true, isGM: true }];
  game.socket = { emit() { throw new Error("a cancelled dialog cannot send a write"); } };
  await manager._onStorageSelectionMove(eventFor(control({ storageBatchKind: "resources" })));
  assert.equal(moveDialogs, 2, "a permitted player can preview the same rendered selection");
  data.holdings[0].gm.playersCanUseStorage = false;
  await manager._onStorageSelectionMove(eventFor(control({ storageBatchKind: "resources" })));
  assert.equal(moveDialogs, 2, "a stale player control rechecks access to the holding it represents");
  game.user.isGM = true;

  for (const holding of data.holdings) {
    holding.gm.defense.squads = [{ id: "shared", name: `Отряд ${holding.id}`, equipped: true,
      armamentResourceId: "armament-simple", armamentSourceRoomId: "outdoors" }];
  }
  const authority = { id: "gm", active: true, isGM: true };
  const player = { id: "player", active: true, isGM: false };
  game.user = authority;
  game.users = { contents: [authority, player] };
  const defenseExecutor = () => createStorageOperationExecutor({
    updateHolding: async (holdingId, updater, options) => {
      assert.equal(game.user.id, authority.id);
      assert.equal(options.localAuthority, true);
      return SkyholdData.updateHolding(holdingId, updater);
    }
  });
  registerStorageOperationExecutor(defenseExecutor());
  const defenseButton = (holding, choice) => {
    const squad = holding.gm.defense.squads[0];
    const card = { dataset: { holdingId: holding.id, squadId: squad.id, squadHash: stableDataHash(squad) },
      querySelector: () => ({ value: choice }) };
    return { closest: (selector) => selector === ".fbls-defense-squad" ? card : { dataset: { defenseHoldingId: holding.id } } };
  };
  manager._confirmAction = async () => { manager.activeHoldingId = "b"; return true; };
  manager.activeHoldingId = "a";
  const staleButton = defenseButton(data.holdings[0]);
  staleButton.closest(".fbls-defense-squad").dataset.squadHash = "outdated";
  const refreshes = [];
  await GmEventDomain._onDeleteDefenseSquad.call({ ...manager, requestRender: options => refreshes.push(options) }, eventFor(staleButton));
  assert.deepEqual(refreshes, [{ focus: false }]);
  assert.equal(data.holdings[0].gm.defense.squads.length, 1);
  // While an editable field inside the window holds focus, a DEFENSE_SQUAD_CHANGED conflict must defer rerender until focusout.
  const prevDocument = globalThis.document;
  try {
    const noteField = { tagName: "TEXTAREA", matches: (sel) => sel.includes("textarea") };
    const focusListeners = [];
    const root = {
      contains: (node) => node === noteField,
      addEventListener: (type, fn, opts) => {
        const entry = { type, fn, aborted: false };
        opts?.signal?.addEventListener?.("abort", () => { entry.aborted = true; });
        focusListeners.push(entry);
      }
    };
    globalThis.document = { activeElement: noteField };
    const deferredRefreshes = [];
    const focusedApp = { ...manager, element: root, requestRender: options => deferredRefreshes.push(options) };
    await GmEventDomain._onDeleteDefenseSquad.call(focusedApp, eventFor(staleButton));
    assert.deepEqual(deferredRefreshes, [], "stale squad conflict must not clobber an actively edited note");
    for (const entry of [...focusListeners]) {
      if (entry.type === "focusout" && !entry.aborted) entry.fn({ relatedTarget: null });
    }
    assert.deepEqual(deferredRefreshes, [{ focus: false }], "deferred conflict refresh flushes on focusout");
  } finally {
    globalThis.document = prevDocument;
  }
  await GmEventDomain._onDeleteDefenseSquad.call(manager, eventFor(defenseButton(data.holdings[0])));
  assert.deepEqual(data.holdings.map(holding => holding.gm.defense.squads.length), [0, 1]);
  const kits = (holding, resourceId) => holding.storage.resources.filter(row => row.resourceId === resourceId)
    .reduce((sum, row) => sum + row.qty, 0);
  assert.deepEqual(data.holdings.map(holding => kits(holding, "armament-simple")), [1, 0],
    "disbanding a squad returns the kit to the same holding that was confirmed");

  const sent = [];
  game.socket = { emit: (_channel, message) => sent.push(message) };
  game.user = player;
  const deliverToAuthority = async (request) => {
    assert.equal(request.type, "playerStorageOperationRequest");
    assert.equal(request.targetGmId, authority.id);
    game.user = authority;
    await handleSkyholdSocketPayload(request, player.id);
    game.user = player;
    const response = sent.shift();
    assert.equal(response.requestId, request.requestId);
    await handleSkyholdSocketPayload(response, authority.id);
    return response.result;
  };
  const finishPlayerDefense = async (pending) => {
    await Promise.resolve();
    const request = sent.shift();
    assert.ok(request, "the player action reaches the socket through the rendered card");
    const result = await deliverToAuthority(request);
    await pending;
    assert.equal(sent.length, 0);
    return { request, result };
  };
  const playerDefense = (method, button) => finishPlayerDefense(GmEventDomain[method].call(manager, eventFor(button)));
  const playerDefenseField = (field) => finishPlayerDefense(manager._onFieldChange(eventFor(field)));
  data.holdings[1].gm.playersCanEditDefense = true;
  data.holdings[1].gm.playersCanUseStorage = false;
  data.holdings[1].buildings.list.push({ id: "secret", name: "Скрытый арсенал", visibility: "gm" });
  data.holdings[1].storage.resources.push(
    { id: "hidden-complex", resourceId: "armament-complex", qty: 1, roomId: "secret" },
    { id: "hidden-elite", resourceId: "armament-elite", qty: 1, roomId: "secret" },
    { id: "private-elite", resourceId: "armament-elite", qty: 1, roomId: "outdoors", visibility: "gm" },
    { id: "visible-complex", resourceId: "armament-complex", qty: 1, roomId: "outdoors" }
  );
  const buttonBeforeAssignment = defenseButton(data.holdings[1], "armament-complex");
  const { request: assigned, result: assignedResult } = await playerDefense("_onAssignDefenseArmament", buttonBeforeAssignment);
  assert.equal(assignedResult.ok, true, "defense permission authorizes a narrowly scoped issue without warehouse write rights");
  assert.equal(data.holdings[1].gm.defense.squads[0].armamentResourceId, "armament-complex");
  assert.equal(data.holdings[1].storage.resources.find(row => row.id === "hidden-complex").qty, 1, "a player cannot consume hidden inventory");
  assert.equal(kits(data.holdings[1], "armament-complex"), 1);
  assert.equal(kits(data.holdings[1], "armament-simple"), 1, "the previous kit is returned atomically");
  assert.equal(data.holdings[1].storage.log.filter(row => row.operationId === assigned.requestId).length, 2);
  const { result: hiddenOnly } = await playerDefense("_onAssignDefenseArmament", defenseButton(data.holdings[1], "armament-elite"));
  assert.equal(hiddenOnly.ok, false);
  assert.doesNotMatch(hiddenOnly.message, /арсенал|secret/iu);
  const afterAssignment = structuredClone(data);
  registerStorageOperationExecutor(defenseExecutor());
  assert.equal((await deliverToAuthority(assigned)).replay, true, "the same request replays from the persisted receipt after executor restart");
  assert.deepEqual(data, afterAssignment);
  assert.equal((await playerDefense("_onUnassignDefenseArmament", buttonBeforeAssignment)).result.ok, false,
    "a stale card cannot return a newly assigned kit");
  assert.equal((await playerDefense("_onUnassignDefenseArmament", defenseButton(data.holdings[1]))).result.ok, true);
  assert.equal(kits(data.holdings[1], "armament-complex"), 2);

  data.holdings[1].people.list = [
    { id: "captain", name: "Капитан", age: 35, workAssignment: "soldier", background: "Солдат", attributes: { wits: 5, strength: 5 } },
    { id: "recruit", name: "Новобранец", age: 25, background: "Солдат", attributes: { wits: 4, strength: 5, agility: 5 } },
    { id: "closed-job", name: "Работник закрытого здания", age: 25, workAssignment: "",
      workAllocations: [{ id: "sec-work", sourceId: "secret", functionId: "production:main", normalQd: 6, overtimeQd: 0 }],
      attributes: { strength: 6, agility: 6 } },
    { id: "sailor", name: "Матрос", age: 25, workAssignment: "soldier", background: "Солдат",
      attributes: { strength: 5, agility: 5 }, shipAssignment: { shipId: "expedition", away: true } }
  ];
  data.holdings[1] = mergeHoldingDefaults(data.holdings[1]);
  const commander = await playerDefenseField({ dataset: { field: "holdings.1.gm.defense.commanderId", defenseExpected: "" },
    value: "captain", closest: (selector) => selector === "[data-defense-holding-id]" ? { dataset: { defenseHoldingId: "b" } } : null });
  assert.equal(commander.result.ok, true);
  assert.equal(data.holdings[1].people.list[0].workAssignment, "defenseCommander");
  const beforeAbsent = structuredClone(data.holdings[1]);
  const absent = await playerDefenseField({ ...defenseButton(data.holdings[1]), value: "sailor",
    dataset: { field: "holdings.1.gm.defense.squads.0.memberIds.0" } });
  assert.equal(absent.result.ok, false, "the authority rechecks physical presence even with a current squad hash");
  assert.deepEqual(data.holdings[1], beforeAbsent, "rejected enlistment must not change staffing or wages");
  assert.equal((await playerDefense("_onFillDefenseSquadBest", defenseButton(data.holdings[1]))).result.ok, true,
    "the player can fill the squad and the authority owns the derived wages");
  assert.equal(data.holdings[1].gm.defense.squads[0].sergeantId, "recruit");
  assert.equal(data.holdings[1].people.list.find(row => row.id === "closed-job").workAllocations[0]?.sourceId, "secret",
    "the player cannot clear a hidden worker's assignment through squad autofill");
  assert.equal(data.holdings[1].people.list[1].workAssignment, "soldier");
  data.holdings[1].people.list.push({ id: "recovering", age: 25, injuredDays: 3, workAssignment: "soldier",
    role: "Солдат: Другой отряд (Линейная пехота)", wageDailyOverrideCopper: 12, attributes: { strength: 3, agility: 3 } });
  const otherSquad = { id: "other-squad", name: "Другой отряд", type: "line", sergeantId: "",
    memberIds: ["recovering", "", "", ""] };
  data.holdings[1].gm.defense.squads.push(otherSquad);
  const edit = await playerDefenseField({ ...defenseButton(data.holdings[1]), value: "Караул",
    dataset: { field: "holdings.1.gm.defense.squads.0.name" } });
  assert.equal(edit.result.ok, true);
  assert.match(data.holdings[1].people.list[1].role, /Караул/);
  assert.equal(data.holdings[1].gm.defense.commanderId, "captain", "recalculating a different squad must preserve the acting commander");
  assert.deepEqual(data.holdings[1].gm.defense.squads[1].memberIds, otherSquad.memberIds);
  const recovering = data.holdings[1].people.list.find(row => row.id === "recovering");
  assert.equal(recovering.workAssignment, "soldier", "injury changes readiness without releasing an unrelated assignment");
  assert.equal(recovering.wageDailyOverrideCopper, 12);
  data.holdings[1].gm.defense.squads.pop();

  manager._confirmAction = async () => { data.holdings[1].gm.playersCanEditDefense = false; return true; };
  assert.equal((await playerDefense("_onDeleteDefenseSquad", defenseButton(data.holdings[1]))).result.ok, false);
  assert.equal(data.holdings[1].gm.defense.squads.length, 1, "a player's confirmation cannot outlive revoked defense access");
  data.holdings[1].gm.playersCanEditDefense = true;
  assert.equal((await playerDefense("_onAssignDefenseArmament", defenseButton(data.holdings[1], "armament-simple"))).result.ok, true);
  manager._confirmAction = async () => true;
  assert.equal((await playerDefense("_onDeleteDefenseSquad", defenseButton(data.holdings[1]))).result.ok, true);
  assert.equal(data.holdings[1].gm.defense.squads.length, 0);
  assert.equal(kits(data.holdings[1], "armament-simple"), 1, "armed disband returns a kit exactly once for a permitted player");
  assert.equal(data.holdings[1].people.list[1].workAssignment, "");
  assert.equal(data.holdings[1].people.list[1].role, "Свободен");
  delete game.users;
  delete game.socket;
  game.user = authority;

  for (const holding of data.holdings) holding.people.list = [{ id: "resident", name: `Житель ${holding.id}` }];
  const residentMenu = { ...ResidentEventDomain, activeHoldingId: "a", _canReturnResidentToShip: () => false, _closeResidentContextMenu() {} };
  game.user = player;
  await residentMenu._showResidentActionMenu("resident");
  assert.deepEqual(body.children.at(-1).children.map(button => button.dataset.action), ["edit"]);
  await ResidentEventDomain._onDeleteRow.call(manager,
    eventFor({ dataset: { holdingId: "a", collection: "holdings.0.people.list", id: "resident" } }));
  assert.equal(data.holdings[0].people.list.length, 1, "player profile permission cannot remove a resident");
  game.user = authority;
  await residentMenu._showResidentActionMenu("resident");
  assert.deepEqual(body.children.at(-1).children.map(button => button.dataset.action), ["edit", "mark-dead", "delete"]);
  foundry.utils.getProperty = (root, path) => path.split(".").reduce((node, key) => node?.[key], root);
  foundry.utils.setProperty = (root, path, value) => {
    const keys = path.split(".");
    const leaf = keys.pop();
    keys.reduce((node, key) => node[key], root)[leaf] = value;
  };
  SkyholdData.transaction = async (updater) => {
    const draft = structuredClone(data);
    const result = await updater(draft, { skip: SkyholdData.skipTransaction });
    if (result?.[skip]) return result.value;
    data.holdings = draft.holdings;
    return result;
  };
  manager._confirmAction = async () => { data.holdings.reverse(); return true; };
  await ResidentEventDomain._onDeleteRow.call(manager,
    eventFor({ dataset: { holdingId: "a", collection: "holdings.0.people.list", id: "resident" } }));
  assert.deepEqual(data.holdings.map(holding => [holding.id, holding.people.list.length]), [["b", 1], ["a", 0]],
    "a destructive confirmation resolves the holding again by ID after the array is reordered");
  manager._storageRooms = savedRooms;
  manager.storageBatchSelection.clear();
  data.holdings = savedHoldings;
  manager.activeHoldingId = "a";
}

const action = { rowId: wood.id, roomId: "outdoors" };
SkyholdStorageActionDialog.open = async () => {
  manager.activeHoldingId = "b";
  return "Заметка к первому складу";
};
await manager._openStorageNoteDialog(action);
assert.equal(row(0).notes, "Заметка к первому складу");
assert.equal(row(1).notes, "");

manager.activeHoldingId = "a";
SkyholdStorageActionDialog.open = async (config) => {
  assert.equal(config.max, 1, "the quantity dialog shows only available cargo");
  manager.activeHoldingId = "b";
  return 1;
};
manager._withdrawStoredResource = (request) => {
  assert.equal(request.holdingId, "a");
  assert.equal(request.expectedRevision, data.meta.revision);
  assert.equal(request.row.id, wood.id);
};
await manager._openStorageGiveDialog(action);

manager.activeHoldingId = "a";
data.holdings[0].special.transportV2.orders = [];
SkyholdStorageActionDialog.open = async () => {
  data.holdings[0].special.transportV2.orders.push(order);
  return true;
};
await manager._openStorageDeleteDialog(action);
assert.equal(row(0).qty, 5, "deleting must recheck reservations accepted during the dialog");
data.holdings[0].special.transportV2.orders = [];
SkyholdStorageActionDialog.open = async () => {
  manager.activeHoldingId = "b";
  return true;
};
await manager._openStorageDeleteDialog(action);
assert.equal(row(0), undefined);
assert.equal(row(1).qty, 6, "the confirmation stays bound to its original holding");

const warehouse = mergeHoldingDefaults({
  id: "warehouse", gm: { playersCanUseStorage: true },
  buildings: { list: [{ id: "hidden", name: "Тайная кладовая", visibility: "gm", constructionStatus: "built",
    functions: { storage: true }, storage: { capacity: 10 } }] },
  storage: {
    resources: [{ ...wood, forSale: true }, { ...wood, id: "hidden-wood", roomId: "hidden", forSale: true }],
    items: [{ id: "hidden-item", roomId: "hidden", name: "Тайный жетон", qty: 1 }],
    log: [
      { kind: "move-out", roomId: "hidden", qty: -1, operationId: "hidden-move" },
      { kind: "move-in", roomId: "outdoors", qty: 1, operationId: "hidden-move", note: "из Тайная кладовая" },
      { kind: "manual-add", roomId: "outdoors", qty: 1, operationId: "public" }
    ]
  }
});
warehouse.storage.log.push({ kind: "note", roomId: "outdoors", qty: 0, source: "Пакетное перемещение",
  note: "Предмет → Тайная кладовая", operationId: "legacy-overflow" });
warehouse.storage.log.push({ kind: "note", roomId: "outdoors", qty: 0, source: "Пакетное перемещение",
  note: "Старый предмет → Тайная кладовая", operationId: "expired-receipt" });
warehouse.storage.log.push({ kind: "move-in", roomId: "outdoors", qty: 1,
  note: "из Тайная кладовая", operationId: "trimmed-source" });
warehouse.storage.log.push({ kind: "note", roomId: "outdoors", qty: 0, source: "Пакетное перемещение",
  note: "Ящик → Открытый склад", operationId: "public-item-move" });
const movementReceipt = (operationId, fromRoomId, toRoomId, actualRoomId) => ({
  operationId, type: "system",
  payload: { signature: JSON.stringify({ type: "batchMove", fromRoomId, toRoomId }),
    result: { rowType: "items", placements: [{ roomId: actualRoomId, label: "Ящик" }] } }
});
warehouse.log.push(movementReceipt("legacy-overflow", "shed", "outdoors", "hidden"),
  movementReceipt("public-item-move", "shed", "outdoors", "outdoors"));
manager._storageRooms = () => [{ id: "outdoors", label: "Открытый склад", available: true },
  { id: "shed", label: "Обычная кладовая", available: true },
  { id: "hidden", label: "Тайная кладовая", available: true }];
manager.activeStorageTab = "log";
const quote = { marketId: "market", outboundOffers: [{ resourceId: "wood", demand: 20, unitPriceCopper: 1 }] };
const privateWarehouse = structuredClone(warehouse);
const privateItem = normalizeStorageItemRow({ id: "private-item", name: "Тайный предмет", gmOnly: true });
assert.equal(normalizeStorageItemRow(privateItem).visibility, "gm");
privateWarehouse.storage.items.unshift(privateItem);
privateWarehouse.storage.resources.unshift({ ...wood, id: "private-wood", visibility: "gm", forSale: true });
const saleHolding = structuredClone(privateWarehouse);
saleHolding.storage.items = saleHolding.storage.items.map(item => ({ ...item, forSale: true, qty: 2 }));
saleHolding.storage.items.push({ id: "visible", roomId: "outdoors", itemData: { system: { quantity: 3 } }, forSale: true });
saleHolding.storage.resources.push({ id: "legacy-money", resourceId: "money", qty: 100, forSale: true });
const navigation = { ...manager, storageSearchQuery: "visible" };
navigation._onStorageSearchResult({
  preventDefault() {}, stopPropagation() {},
  currentTarget: { dataset: { storageSubtab: "items", roomId: "outdoors", storageTargetId: "visible" } }
});
assert.equal(navigation.storageSearchQuery, "");
assert.deepEqual(navigation._pendingStorageSearchTarget, { type: "items", id: "visible" });
const totals = { salaryMonth: 0, upkeepMonth: 0, incomeTenDay: 0 };
for (const isGM of [true, false]) {
  game.user.isGM = isGM;
  const summary = FinanceTreasuryDomain._financeSummary.call(manager, saleHolding, totals);
  assert.deepEqual([summary.saleResourceLots, summary.saleItemLots, summary.saleStockCopper],
    isGM ? [3, 3, 25] : [1, 1, 9], "sale totals must exclude private rows and hidden rooms for players");
  manager.activeStorageTab = "resources";
  const filtered = manager._storageContext(privateWarehouse, true, "outdoors");
  assert.equal(filtered.resourceRooms.find(room => room.active).itemCount, filtered.activeRoomCount, "room count must match the resource list");
  manager.activeStorageTab = "items";
  const itemsTab = manager._storageContext(saleHolding, true, "outdoors");
  assert.equal(JSON.stringify(itemsTab.searchRows).includes("legacy-money"), false);
  assert.equal(itemsTab.resourceRooms.find(room => room.active).itemCount, isGM ? 2 : 1, "count visible item rows, not resource rows or units");
  manager.activeStorageTab = "log";
  assert.equal(filtered.visibleCount, isGM ? 3 : 1);
  assert.equal(filtered.itemCount, isGM ? 2 : 0);
  assert.equal(filtered.activeRoomRows.find(row => row.id === wood.id)._index, 1);
  assert.equal(JSON.stringify(filtered.searchRows).includes("private-wood"), isGM);
  assert.equal(JSON.stringify(filtered.searchRows).includes("private-item"), isGM);
  assert.equal(prepareMarketOutboundContext({ holding: privateWarehouse, quote, isGM }).offers[0].availableStock, isGM ? 18 : 6);
  const context = manager._storageContext(warehouse, true, "hidden");
  assert.equal(context.activeRoomId, isGM ? "hidden" : "outdoors");
  manager.activeStorageTab = "accounting";
  const accounting = manager._storageContext(warehouse, true, "hidden");
  manager.activeStorageTab = "log";
  assert.equal(accounting.visibleCount, context.visibleCount);
  assert.equal(accounting.activeRoomId, context.activeRoomId);
  assert.equal(accounting.itemCount, context.itemCount);
  assert.equal(context.visibleCount, isGM ? 2 : 1);
  assert.equal(context.itemCount, isGM ? 1 : 0);
  assert.equal(context.logRows.length, isGM ? 7 : 3);
  assert.ok(context.logRows.some(entry => entry.note.includes("Ящик → Открытый склад")));
  assert.equal(/Тайная кладовая|Тайный жетон/.test(JSON.stringify(context)), isGM);
  const outbound = prepareMarketOutboundContext({ holding: warehouse, quote, isGM });
  assert.equal(outbound.offers[0].availableStock, isGM ? 12 : 6);
}

const actorJournal = structuredClone(warehouse);
actorJournal.storage.log.push(
  { kind: "manual-spend", source: "Выдача Foundry", roomId: "outdoors", qty: -1,
    note: "получатель: Скрытый персонаж", operationId: "private-withdraw" },
  { kind: "manual-add", source: "Предмет Foundry", roomId: "outdoors", qty: 1,
    note: "из Скрытый персонаж · переполнение: Тайная кладовая", operationId: "private-deposit" }
);
for (const isGM of [true, false]) {
  game.user.isGM = isGM;
  const visible = manager._storageLogRows(actorJournal).filter(row => row.operationId.startsWith("private-"));
  assert.equal(visible.length, 2, "the shared warehouse still shows the receipt and expense");
  assert.equal(JSON.stringify(visible).includes("Скрытый персонаж"), isGM, "a public warehouse cannot reveal a private Foundry Actor");
  assert.match(visible.find(row => row.operationId === "private-deposit").note, /переполнение/);
}

const ambiguousExport = structuredClone(warehouse);
ambiguousExport.storage.resources[1].id = ambiguousExport.storage.resources[0].id;
for (const isGM of [true, false]) {
  assert.equal(prepareMarketOutboundContext({ holding: ambiguousExport, quote, isGM }).offers.length, 0,
    "a duplicate ID across rooms must not be offered for a new export, even if only one row is visible");
}

const rooms = [{ id: "outdoors", label: "Открытый склад", available: true, unlimited: true },
  { id: "full", label: "Заполненный склад", available: true, free: 0 },
  { id: "hidden", label: "Тайная кладовая", available: true, free: 10 }];
manager._storageRooms = () => rooms;
const overflowHolding = structuredClone(warehouse);
overflowHolding.gm.calendaria = { lastDateText: "Сегодня" };
const manual = manager._applyManualStorageChange(overflowHolding, { resourceId: "wood", qty: 2, roomId: "hidden",
  note: "Получено за день", operationId: "manual-overflow" });
assert.equal(manual.ok, true);
overflowHolding.storage.log.push({ kind: "collect", roomId: "outdoors", qty: 1,
  note: "Ручной сбор, переполнение: Тайная кладовая", operationId: "collect-overflow" });
for (const isGM of [true, false]) {
  game.user.isGM = isGM;
  const entry = manager._storageLogRows(overflowHolding, rooms).find(row => row.operationId === "manual-overflow");
  assert.equal(entry.qty, 2, "visible stock received by overflow remains in the player's journal");
  assert.match(entry.note, /Получено за день/);
  assert.equal(entry.note.includes("Тайная кладовая"), isGM, "an overflow note must not disclose the intended hidden room");
  const collected = manager._storageLogRows(overflowHolding, rooms).find(row => row.operationId === "collect-overflow");
  assert.equal(collected.qty, 1);
  assert.equal(collected.laputaDateText, "", "undated history must not inherit the current settlement date");
  assert.match(collected.note, /Ручной сбор, переполнение/);
  assert.equal(collected.note.includes("Тайная кладовая"), isGM, "manual collection uses a comma in the legacy overflow note");
}

const production = structuredClone(warehouse);
production.buildings.list.push(
  { id: "public-producer", name: "Новая вывеска", visibility: "public" },
  { id: "hidden-producer", name: "Закрытая мастерская", visibility: "gm" },
  { id: "public-lookalike", name: "Старая тайная кузница", visibility: "public" }
);
const output = (sourceId, source, qty) => ({ domain: "production", kind: "resource",
  resourceId: "wood", qty, roomId: "outdoors", sourceId, source });
const productionReceipt = (operationId, ledger, ledgerTruncated = false) => {
  manager._appendStorageLog(production, economyLedgerStorageRows(ledger, { operationId }));
  production.log.push({ operationId, type: "tenday", payload: buildTendayOperationPayload({ report: { ledger, ledgerTruncated } }) });
};
productionReceipt("production-names", [
  output("public-producer", "Прежняя открытая мастерская", 1),
  output("hidden-producer", "Старая тайная кузница", 2),
  output("deleted-producer", "Снесённый тайный цех", 3),
  output("public-producer", "Совпавшее имя", 4),
  output("hidden-producer", "Совпавшее имя", 4)
]);
productionReceipt("truncated-production", [output("public-producer", "Неполная квитанция", 5)], true);
manager._appendStorageLog(production, [{ kind: "collect", resourceId: "wood", roomId: "outdoors",
  source: "Старая тайная кузница", qty: 6, operationId: "legacy-collection" }]);
manager._appendStorageLog(production, [{ kind: "production", resourceId: "wood", roomId: "outdoors",
  source: "Мастерская", qty: 2, note: "собрано у Старая тайная кузница; переполнение: Тайная кладовая",
  operationId: "legacy-worker-collection" }]);
for (const isGM of [true, false]) {
  game.user.isGM = isGM;
  const journal = manager._storageLogRows(production, rooms);
  const labels = journal.filter(row => row.operationId === "production-names").map(row => row.source);
  assert.deepEqual(labels, isGM
    ? ["Совпавшее имя", "Совпавшее имя", "Снесённый тайный цех", "Старая тайная кузница", "Прежняя открытая мастерская"]
    : ["Новая вывеска", "Источник недоступен", "Новая вывеска"]);
  assert.equal(journal.find(row => row.operationId === "truncated-production").source, isGM ? "Неполная квитанция" : "Новая вывеска");
  const legacy = journal.find(row => row.operationId === "legacy-collection");
  assert.equal(legacy.source, isGM ? "Старая тайная кузница" : "Источник недоступен",
    "a public building with the same name cannot identify an old collection entry");
  assert.equal(legacy.qty, 6, "redaction must retain the amount stored in a public room");
  const workerCollection = journal.find(row => row.operationId === "legacy-worker-collection");
  assert.equal(workerCollection.qty, 2);
  assert.equal(workerCollection.note.includes("Старая тайная кузница"), isGM);
  assert.equal(workerCollection.note.includes("Тайная кладовая"), isGM);
}

// 3C-3: hidden GM operation inside a public building stays hidden in storage log (even after deletion and >80 hidden rows) and in Treasury totals.
{
  const mixed = mergeHoldingDefaults({
    id: "mixed-v74",
    visibility: "public",
    gm: { playersCanEditBuildings: true },
    buildings: { list: [
      {
        id: "public-mill",
        name: "Публичная мельница",
        visibility: "public",
        constructionStatus: "built",
        lifecycle: "active",
        condition: "intact",
        labor: { version: 2, capacityQd: 72 },
        baseUpkeepMonthlyCopper: 30,
        functions: { production: true, income: true },
        production: {
          version: 2,
          operations: [
            {
              id: "public-flour", kind: "craft", label: "Мука", enabled: true, visibility: "public", minQd: 0,
              finance: { dailyRateCopper: 10, operatingUpkeepCopper: 5 },
              recipe: { outputs: [{ resourceId: "flour", qty: 2 }], workQdTotal: 2 }
            },
            {
              id: "secret-mint", kind: "service", label: "Тайная чеканка", enabled: true, visibility: "gm",
              fulfillsFunctions: ["income"], minQd: 4, revenueMode: "fixed", fixedIncomeCopper: 50,
              finance: { dailyRateCopper: 20, operatingUpkeepCopper: 15 }
            }
          ]
        }
      }
    ] },
    people: { list: [
      {
        id: "miller", name: "Мельник", age: 30, visibility: "public",
        workAllocations: [
          { id: "pub-shift", sourceId: "public-mill", functionId: "craft:public-flour", normalQd: 4, overtimeQd: 0 },
          { id: "sec-shift", sourceId: "public-mill", functionId: "service:secret-mint", normalQd: 6, overtimeQd: 0 }
        ]
      }
    ] },
    storage: { moneyCopper: 500, resources: [], items: [], log: [] }
  });
  manager._appendStorageLog(mixed, [
    { kind: "production", resourceId: "flour", qty: 2, roomId: "outdoors", sourceId: "public-mill", functionId: "craft:public-flour", visibility: "public", source: "Публичная мельница", operationId: "v74-public-op" },
    ...Array.from({ length: 85 }, (_, index) => ({
      kind: "income", resourceId: "money", qty: 5, roomId: "outdoors",
      sourceId: "public-mill", functionId: "service:secret-mint", visibility: "gm",
      source: "Публичная мельница", operationId: `v74-secret-op-${index}`
    }))
  ]);
  for (const isGM of [true, false]) {
    game.user.isGM = isGM;
    const logRows = manager._storageLogRows(mixed, rooms);
    assert.equal(logRows.some((row) => row.operationId === "v74-public-op"), !isGM,
      "player sees the public row even behind >80 hidden GM-operation entries because projection runs before slicing");
    assert.equal(logRows.some((row) => row.operationId?.startsWith("v74-secret-op-")), isGM);
  }
  // Delete the hidden GM operation; historical visibility:"gm" must keep entries hidden from players.
  mixed.buildings.list[0].production.operations = mixed.buildings.list[0].production.operations.filter((op) => op.id !== "secret-mint");
  game.user.isGM = false;
  assert.equal(manager._storageLogRows(mixed, rooms).some((row) => row.operationId?.startsWith("v74-secret-op-")), false,
    "deleted hidden GM operation logs must remain hidden from players");

  // Re-add hidden GM operation to verify Treasury totals exclude its wage, upkeep and fixed income for players.
  mixed.buildings.list[0].production.operations.push({
    id: "secret-mint", kind: "service", label: "Тайная чеканка", enabled: true, visibility: "gm",
    fulfillsFunctions: ["income"], minQd: 4, revenueMode: "fixed", fixedIncomeCopper: 50,
    finance: { dailyRateCopper: 20, operatingUpkeepCopper: 15 }
  });
  const treasuryService = getSkyholdWorkflowService();
  const gmTotals = treasuryService._prepareTotals(mixed, null, { publicOnly: false });
  const playerTotals = treasuryService._prepareTotals(mixed, null, { publicOnly: true });
  assert.equal(gmTotals.salaryTenDay, 80); // 4*10/2 + 6*20/2 = 20 + 60
  assert.equal(playerTotals.salaryTenDay, 20, "player Treasury wage excludes hidden GM operation inside public building");
  assert.equal(gmTotals.upkeepMonth, 90); // 30 + 5*3 + 15*3 = 30 + 15 + 45
  assert.equal(playerTotals.upkeepMonth, 45, "player Treasury upkeep excludes hidden GM operation inside public building");
  assert.equal(gmTotals.incomeTenDay, 50);
  assert.equal(playerTotals.incomeTenDay, 0, "player Treasury fixed income excludes hidden GM operation inside public building");

  const withSecondMill = structuredClone(mixed);
  withSecondMill.buildings.list.push({ id: "extra-mill", name: "Extra Mill", visibility: "public", constructionStatus: "built",
    lifecycle: "active", condition: "intact", labor: { version: 2, capacityQd: 36 }, baseUpkeepMonthlyCopper: 12,
    functions: { production: true }, production: { version: 2, operations: [{ id: "grind", kind: "craft", label: "Помол",
      enabled: true, visibility: "public", minQd: 0, finance: { dailyRateCopper: 11, operatingUpkeepCopper: 2 },
      recipe: { outputs: [{ resourceId: "flour", qty: 1 }], workQdTotal: 2 } }] } });
  withSecondMill.people.list[0].workAllocations.push({ id: "extra-shift", sourceId: "extra-mill", functionId: "craft:grind", normalQd: 2, overtimeQd: 0 });
  const bothGM = treasuryService._prepareTotals(withSecondMill, null, { publicOnly: false });
  const bothPlayer = treasuryService._prepareTotals(withSecondMill, null, { publicOnly: true });
  assert.deepEqual([bothGM.incomeTenDay, bothPlayer.incomeTenDay], [50, 0], "multi-building holdings keep the staffed v74 income GM-only");
  assert.deepEqual([bothGM.salaryTenDay, bothPlayer.salaryTenDay], [91, 31], "one worker earns both rates, scoped by operation visibility");
  assert.deepEqual([bothGM.upkeepMonth, bothPlayer.upkeepMonth], [108, 63], "multi-building holdings sum upkeep across all public and GM-visible buildings");
  assert.deepEqual(bothGM.financeProjection.paidWorkerIds, ["miller"], "the shared worker is not recorded twice");
}

const staffing = mergeHoldingDefaults({
  id: "staffing", visibility: "public", gm: { playersCanEditBuildings: true },
  buildings: { list: [
    { id: "secret-work", name: "Закрытый арсенал", visibility: "gm", constructionStatus: "built",
      lifecycle: "active", condition: "intact", labor: { version: 2, capacityQd: 36 }, wageDailyCopper: 12,
      functions: { production: true },
      production: { version: 2, operations: [{ id: "main", kind: "craft", label: "Основная", enabled: true, visibility: "public", minQd: 0,
        finance: { dailyRateCopper: 12, operatingUpkeepCopper: 0 }, recipe: { outputs: [{ resourceId: "wood", qty: 1 }], workQdTotal: 2 } }] } },
    { id: "public-work", name: "Открытая мастерская", constructionStatus: "built",
      lifecycle: "active", condition: "intact", labor: { version: 2, capacityQd: 36 }, wageDailyCopper: 12,
      functions: { production: true },
      production: { version: 2, operations: [{ id: "main", kind: "craft", label: "Основная", enabled: true, visibility: "public", minQd: 0,
        finance: { dailyRateCopper: 12, operatingUpkeepCopper: 0 }, recipe: { outputs: [{ resourceId: "wood", qty: 1 }], workQdTotal: 2 } }] } }
  ] },
  people: { list: [
    { id: "keeper", name: "Хранитель", age: 30, workAssignment: "", role: "План QD",
      workAllocations: [{ id: "keep-sec", sourceId: "secret-work", functionId: "craft:main", normalQd: 6, overtimeQd: 0 }] },
    { id: "available", name: "Подмастерье", age: 30 }
  ] }
});
const residents = { ...ResidentDomain, _constructionCrews: () => [], _safeNumber: manager._safeNumber,
  _workMorale: () => ({ value: 1, conditions: 1, reason: "условия: +1 (Закрытый арсенал +1 × 20 QD)" }),
  _personMatchesResidentFilters: () => true };
for (const isGM of [true, false]) {
  game.user.isGM = isGM;
  const rows = residents._prepareRows(staffing, false, "people", { canEditBuildings: true });
  assert.equal(rows.residentWorkOptionCatalog.some((option) => option.value === "secret-work"), isGM);
  assert.ok(rows.residentWorkOptionCatalog.some((option) => option.value === "public-work"));
  assert.equal(rows.people[0].workLabel, isGM ? "Закрытый арсенал" : "Назначение скрыто");
  assert.equal(rows.people[0].workInlineValue, isGM ? "secret-work" : undefined);
  assert.equal(rows.people[0].moraleTooltip.includes("Закрытый арсенал"), isGM, "the player tooltip must not disclose a prior workplace");
}
const crewApp = { ...residents, ...AssignmentDomain, _personMatchesResidentFilters: ResidentDomain._personMatchesResidentFilters };
const crewHolding = structuredClone(staffing);
crewHolding.constructionCrews = [
  { id: "private", name: "Каменщики", visibility: "gm", memberIds: ["builder"] },
  { id: "mixed", name: "Зодчие", memberIds: ["secret"], leaderId: "leader" },
  { id: "mixed-lead", name: "Плотники", memberIds: ["member"], leaderId: "secret-lead" },
  { id: "open", name: "Маляры", memberIds: [] }
];
crewHolding.people.list = [
  { id: "builder", workAssignment: "construction:private", role: "Каменщики" },
  { id: "leader", workAssignment: "construction-leader:mixed", role: "Зодчие" },
  { id: "member", workAssignment: "construction:mixed-lead", role: "Плотники" },
  { id: "secret", visibility: "gm" }, { id: "secret-lead", visibility: "gm" },
  { id: "sheriff", workAssignment: "sheriff" }, { id: "injured", injuredDays: 2 }, { id: "child", age: 8 },
  { id: "absent", absent: true }
].map((person) => ({ age: 30, name: person.id, ...person }));
for (const [isGM, canEditBuildings] of [[true, true], [false, false], [false, true]]) {
  game.user.isGM = isGM;
  crewHolding.gm.playersCanEditBuildings = canEditBuildings;
  const rows = crewApp._prepareRows(crewHolding, false, "people", { canEditBuildings });
  const context = crewApp._residentWorkOptionsContext(crewHolding);
  const options = crewApp._workOptions(crewHolding, { age: 30 }, context);
  assert.ok(options.some((entry) => entry.label === "Маляры"));
  assert.equal(rows.residentWorkOptionCatalog.some((entry) => entry.label === "Маляры"), canEditBuildings);
  for (const person of crewHolding.people.list.slice(0, 3)) {
    const row = rows.people.find((entry) => entry.id === person.id);
    assert.equal(row.workHidden, !isGM);
    for (const label of [row.workLabel, row.workTooltip]) {
      if (isGM) assert.ok(label.includes(person.role));
      else assert.equal(label, "Назначение скрыто");
    }
    assert.equal(row.searchText.includes(person.role.toLowerCase()), isGM);
    if (isGM) assert.ok(row.workInlineLabel.includes(person.role));
    else assert.equal(row.workInlineLabel, undefined);
    for (const list of [options, rows.residentWorkOptionCatalog]) {
      assert.equal(list.some((entry) => entry.label === person.role), isGM);
    }
  }
}
for (const work of ["assigned", "free"]) {
  crewApp.residentFilters = { work };
  const ids = crewApp._prepareRows(crewHolding, false, "people").people.map((row) => row.id);
  assert.equal(ids.includes("sheriff"), work === "assigned");
  for (const id of ["injured", "child", "absent"]) assert.equal(ids.includes(id), work === "free");
}
const visibleAtRender = { meta: { revision: 1 }, holdings: [structuredClone(staffing)] };
visibleAtRender.holdings[0].buildings.list[0].visibility = "public";
const playerDraft = structuredClone(visibleAtRender);
playerDraft.holdings[0].people.list[1].workAssignment = "secret-work";
const afterGmChange = { meta: { revision: 2 }, holdings: [staffing] };
const deniedAssignment = validatePlayerPatch(afterGmChange, buildPlayerPatch(visibleAtRender, playerDraft), "player");
assert.equal(deniedAssignment.ok, false, "the authority must reject a now-hidden workplace even when resident fields have not changed");
assert.doesNotMatch(deniedAssignment.error, /secret-work|Закрытый арсенал/);

const recovering = structuredClone(afterGmChange);
const recoveringHolding = recovering.holdings[0];
recoveringHolding.people.list[0].injuredDays = 3;
recoveringHolding.people.list[1].injuredDays = 2;
recoveringHolding.constructionCrews.push({ id: "crew", name: "Бригада", leaderId: "recovering-leader", memberIds: ["recovering-builder"] });
recoveringHolding.people.list.push(
  { id: "recovering-leader", age: 30, injuredDays: 1, workAssignment: "construction-leader:crew" },
  { id: "recovering-builder", age: 30, injuredDays: 1, workAssignment: "construction:crew" }
);
const renamed = structuredClone(recovering);
renamed.holdings[0].buildings.list[1].name = "Открытая мастерская";
assert.equal(validatePlayerPatch(recovering, buildPlayerPatch(recovering, renamed), "player").ok, true,
  "an existing injury in a hidden building or a construction crew must not block unrelated public edits");
const assigning = structuredClone(recovering);
const newBuilding = assigning.holdings[0].buildings.list[1];
assigning.holdings[0].people.list[1].workAllocations = [
  { id: "injured-shift", sourceId: newBuilding.id, functionId: "craft:main", normalQd: 6, overtimeQd: 0 }
];
const newlyInjured = validatePlayerPatch(recovering, buildPlayerPatch(recovering, assigning), "player");
assert.equal(newlyInjured.ok, false, "a new injured worker must still be refused at the authority");
assert.match(newlyInjured.error, /Житель ранен/);

const playerProfile = structuredClone(visibleAtRender);
playerProfile.holdings[0].gm.playersCanEditResidents = true;
const editedProfile = structuredClone(playerProfile);
editedProfile.holdings[0].people.list[1].background = "Офицер";
assert.equal(validatePlayerPatch(playerProfile, buildPlayerPatch(playerProfile, editedProfile), "player").ok, false,
  "editing residents and buildings must not grant the right to change military background");
const residentTemplate = readFileSync("templates/parts/skyhold-resident-editor.hbs", "utf8");
assert.match(residentTemplate, /<select data-field="[^"]+\.background" {{#unless @root\.isGM}}disabled\b/,
  "the resident card must not offer a writable background control to a player");

let movementHolding = structuredClone(warehouse);
movementHolding.storage.items.push({ id: "public-item", name: "Предмет", roomId: "outdoors", qty: 1 });
const move = createStorageOperationExecutor({
  logic: manager,
  getUser: id => ({ id, isGM: id === "gm" }),
  skipTransaction: SkyholdData.skipTransaction,
  async updateHolding(_id, updater) {
    const draft = structuredClone(movementHolding);
    const result = await updater(draft, { meta: { revision: 1 } });
    if (result?.[skip]) return result.value;
    movementHolding = draft;
    return result;
  }
});
const movement = { type: "batchMove", holdingId: warehouse.id, rowType: "items", rowIds: ["public-item"],
  fromRoomId: "outdoors", toRoomId: "full", expectedRevision: 1 };
const movementBefore = structuredClone(movementHolding);
const player = { userId: "player", remote: true };
const deniedTransfer = { requester: { isGM: false }, actor: {} };
assert.equal((await manager._withdrawResourceToActor(privateWarehouse, { ...deniedTransfer,
  storageRowId: "private-wood", resourceId: "wood" })).ok, false);
assert.equal((await manager._giveStoredItemToActor(privateWarehouse, { ...deniedTransfer, itemId: privateItem.id })).ok, false);
manager._storageRooms = () => [...rooms, { id: "shed", available: true, free: 20 }];
for (const rowType of ["items", "resources"]) {
  movementHolding = structuredClone(privateWarehouse);
  movementHolding.storage[rowType][0].roomId = "shed";
  const before = structuredClone(movementHolding);
  const rowIds = [movementHolding.storage[rowType][0].id];
  const request = { ...movement, rowType, rowIds, fromRoomId: "shed", toRoomId: "outdoors", operationId: "private-" + rowType };
  assert.equal((await move(request, player)).ok, false);
  assert.deepEqual(movementHolding, before);
  const privateMove = await move({ ...request, operationId: "gm-private-" + rowType }, { userId: "gm" });
  assert.equal(privateMove.ok, true, rowType + ": " + privateMove.message);
}
manager._storageRooms = () => rooms;
movementHolding = structuredClone(movementBefore);
assert.equal((await move({ ...movement, operationId: "player-hidden", toRoomId: "hidden" }, player)).ok, false);
assert.equal((await move({ ...movement, operationId: "player-full" }, player)).ok, false,
  "player overflow cannot use a hidden room or create another stack in its source");
assert.deepEqual(movementHolding, movementBefore);
const gmMove = await move({ ...movement, operationId: "gm-overflow" }, { userId: "gm" });
assert.equal(gmMove.placements[0].roomId, "hidden", "GM can use the physical capacity of the hidden warehouse");
assert.deepEqual(movementHolding.storage.log.filter(entry => entry.operationId === "gm-overflow")
  .map(({ roomId, qty }) => [roomId, qty]), [["outdoors", -1], ["hidden", 1]]);
assert.equal(manager._storageLogRows(movementHolding, rooms).some(entry => entry.operationId === "gm-overflow"), false,
  "player history hides both records of a GM move to a hidden overflow room");

const movedOut = await move({ ...movement, operationId: "removed-room", fromRoomId: "hidden", toRoomId: "outdoors" }, { userId: "gm" });
assert.equal(movedOut.ok, true);
assert.equal(manager._storageLogRows(movementHolding, rooms).some(row => row.operationId === "removed-room"), false);
const savedMovement = { holdings: [movementHolding] };
deleteCollectionRow(savedMovement, "holdings.0.buildings.list", "hidden");
const afterRemoval = mergeHoldingDefaults(savedMovement.holdings[0]);
const currentRooms = rooms.filter(room => room.id !== "hidden");
assert.ok(!afterRemoval.storage.items.some(row => row.roomId === "hidden"),
  "deleting the last hidden room must not strand its items outside every room tab");
const recoveredWood = afterRemoval.storage.resources.find(row => row.id === "hidden-wood");
assert.equal(recoveredWood.roomId, "outdoors");
assert.deepEqual(recoveredWood.batches, wood.batches, "relocation preserves the lots used by existing bookings");
manager._storageRooms = () => currentRooms;
const publicItemContext = manager._storageContext(afterRemoval, true, "outdoors");
assert.equal(publicItemContext.visibleCount, afterRemoval.storage.resources.filter(row => row.qty > 0).length);
manager.activeStorageTab = "items";
assert.ok(manager._storageContext(afterRemoval, true, "outdoors").activeItemRows.some(row => row.id === "hidden-item"));
manager.activeStorageTab = "log";
manager._storageRooms = () => rooms;
const history = manager._storageLogRows(afterRemoval, currentRooms).filter(row => row.operationId === "removed-room");
assert.deepEqual(history.map(row => [row.qty, row.note]), [[1, "Открытый склад"]],
  "after the last hidden room was deleted the player sees the public credit without historical room text");
game.user.isGM = true;
assert.ok(manager._storageLogRows(afterRemoval, currentRooms)
  .some(row => row.operationId === "removed-room" && row.note.includes("Тайная кладовая")), "the GM retains the original detail");
game.user.isGM = false;

{
  const saved = structuredClone(data);
  try {
    const cold = { id: "cold", production: { version: 2, operations: [] }, name: "Закрытый погреб", visibility: "gm", constructionStatus: "built",
      functions: { storage: true }, storage: { capacity: 50, shelfLifeMultiplier: 3 } };
    const milk = ageQd => ({ id: "milk-stock", resourceId: "milk", qty: 2, roomId: "cold",
      batches: [{ id: "milk-batch", qty: 2, ageQd }] });
    const reset = resources => {
      data.holdings[0] = mergeHoldingDefaults({
        ...saved.holdings[0], buildings: { list: [cold] },
        storage: { resources, items: [], moneyCopper: 0, log: [] },
        special: { transportV2: { version: 2, orders: [] } }
      });
    };
    const demolition = { ...manager };
    const dispatch = createBuildingOperationExecutor({ userById: () => game.user,
      transaction: async (update) => {
        const draft = structuredClone(data);
        let skipped = false;
        const result = await update(draft, { skip(value) { skipped = true; return value; } });
        if (!skipped) Object.assign(data, draft);
        return result;
      } });
    const client = createBuildingCommandClient({ dispatch: command => dispatch(command, { senderId: "tester", remote: true }),
      refresh: () => {}, user: () => game.user, confirm: preview => demolition._confirmAction(preview) });
    const remove = () => client.run({ type: "demolition", action: "demolish", args: {}, buildingId: "cold",
      holdingId: data.holdings[0].id, expectedRevision: data.meta.revision });
    reset([]);
    let confirmation = "";
    demolition._confirmAction = async (text) => {
      confirmation = text;
      data.holdings[0].storage.resources.push(milk(16));
      return true;
    };
    game.user.isGM = true;
    await remove();
    assert.equal(confirmation.moved.length, 0);
    assert.equal(data.holdings[0].buildings.list.length, 1, "a later deposit invalidates the earlier empty-room confirmation");
    assert.equal(data.holdings[0].storage.resources[0].roomId, "cold");
    assert.deepEqual(data.holdings[0].storage.log, []);
    demolition._confirmAction = async (text) => { confirmation = text; return true; };
    for (const ageQd of [15, 16, 17]) {
      reset([milk(ageQd)]);
      await remove();
      const holding = data.holdings[0], stored = holding.storage.resources[0], expired = ageQd >= 16;
      assert.equal(holding.buildings.list.length, 0);
      assert.equal(stored.roomId, "outdoors");
      assert.equal(stored.qty, expired ? 0 : 2);
      assert.deepEqual(stored.batches, expired ? [] : milk(ageQd).batches);
      assert.equal(confirmation.spoiledQty === 2, expired);
      assert.deepEqual(holding.storage.log.map(row => [row.kind, row.qty]), expired ? [["food", -2]] : [["move-out", -2], ["move-in", 2]]);
      game.user.isGM = false;
      const publicRows = demolition._storageLogRows(holding, [{ id: "outdoors", label: "Двор" }]);
      assert.deepEqual(publicRows.map(row => row.qty), [], "v74 projectStorageLogV74 hides demolition logs of a hidden building from players");
      assert.doesNotMatch(JSON.stringify(publicRows), /Закрытый погреб/);
      game.user.isGM = true;
      const gmRows = demolition._storageLogRows(holding, [{ id: "outdoors", label: "Двор" }]);
      assert.equal(gmRows.length, expired ? 1 : 2);
    }
    reset([milk(7)]);
    game.user.isGM = false;
    const before = structuredClone(data);
    await remove();
    assert.deepEqual(data, before, "the ordinary demolition handler must refuse player calls before confirmation");
  } finally {
    Object.assign(data, saved);
    game.user.isGM = false;
  }
}

{
  const saved = structuredClone(data);
  const pick = SkyholdResourceCatalogEditor.pick, dialog = SkyholdStorageActionDialog.open, storageRooms = manager._storageRooms;
  let choose, amount = 7, switchHolding = false;
  const commands = [];
  const execute = createStorageOperationExecutor({ getUser: () => game.user });
  registerStorageOperationExecutor((operation, sender) => {
    commands.push(operation);
    return execute(operation, sender);
  });
  try {
    game.user.isGM = true;
    manager.activeHoldingId = "a";
    manager._storageRooms = FinanceStorageDomain._storageRooms;
    const roomId = "new-stockroom";
    const holding = data.holdings[0];
    holding.buildings.list = [{ id: roomId, name: "Малая кладовая", constructionStatus: "built",
      functions: { storage: true }, storage: { capacity: 5 * resourceUnitLoad("wood") } }];
    holding.storage.resources = [];
    holding.storage.log = [];
    holding.special.transportV2.orders = [];
    const open = () => manager._onAddStorageResource({ preventDefault() {}, stopPropagation() {},
      currentTarget: { closest: () => ({ dataset: { storageHoldingId: holding.id, roomId } }) } });
    const material = { id: "wood", label: "Дерево" };
    const stock = () => data.holdings[0].storage.resources.map(row => [row.roomId, row.qty]).sort();
    SkyholdResourceCatalogEditor.pick = options => { choose = options.onSelect; };
    SkyholdStorageActionDialog.open = async (config) => {
      assert.match(config.description, /Малая кладовая/);
      if (switchHolding) manager.activeHoldingId = "b";
      return amount;
    };
    open();
    await choose(material);
    assert.equal(manager.activeStorageRoomId, roomId);
    assert.deepEqual(stock(), [[roomId, 5], ["outdoors", 2]], "the chosen amount is stored and excess appears outside");
    assert.deepEqual(data.holdings[0].storage.log.map(row => [row.roomId, row.qty]),
      [[roomId, 5], ["outdoors", 2]], "the journal reflects both actual placements");
    assert.equal(commands[0].qty, 7);
    const stored = structuredClone(data.holdings[0]);
    const replay = await execute(commands[0], { userId: game.user.id });
    assert.equal(replay.roomId, roomId);
    assert.deepEqual(data.holdings[0], stored, "replay returns the original placement without adding another batch");

    amount = 3;
    open();
    await choose(material);
    assert.equal(manager.activeStorageRoomId, "outdoors", "show the actual room if nothing fit in the selected one");
    assert.deepEqual(stock(), [[roomId, 5], ["outdoors", 5]]);
    amount = null;
    open();
    await choose(material);
    assert.equal(commands.length, 2, "cancelling the quantity prompt never issues a write");
    amount = 1; switchHolding = true;
    const other = structuredClone(data.holdings[1]);
    open();
    await choose(material);
    assert.equal(commands.at(-1).holdingId, "a", "the dialog is tied to the holding it opened from");
    assert.deepEqual(data.holdings[1], other);
    assert.equal(manager.activeHoldingId, "b");

    game.user.isGM = false;
    choose = null;
    open();
    assert.equal(choose, null, "players cannot open the add-resource picker");
    assert.equal(commands.length, 3);
  } finally {
    Object.assign(data, saved);
    SkyholdResourceCatalogEditor.pick = pick;
    SkyholdStorageActionDialog.open = dialog;
    manager._storageRooms = storageRooms;
    game.user.isGM = false;
  }
}

{
  // PR #68 DOT smoke T3 fix: ship remittance delivery shows "Пересылка с корабля" + ship name to both player and GM,
  // generic transfers show "Перевод", and hidden buildings remain masked as "Источник недоступен".
  const saved = structuredClone(data);
  try {
    data.holdings[0].special.ships = {
      list: [{ id: "ship-mag", name: "Магнифик" }],
      offers: [], offerPeriod: null, history: []
    };
    data.holdings[0].storage.log = [
      {
        id: "slog-remit", ts: "2026-12-26T12:00:00.000Z", kind: "transfer", resourceId: "money",
        name: "Пересылка денег с корабля", qty: 3000, roomId: "", sourceId: "ship-mag", source: "Магнифик",
        operationId: "op-remit-1:deliver", note: "Посыльный: внутренний перевод с борта (комиссия 150 ММ оплачена с борта)."
      },
      {
        id: "slog-transfer", ts: "2026-12-26T12:01:00.000Z", kind: "transfer", resourceId: "money",
        name: "Возврат бортовой казны", qty: 500, roomId: "", sourceId: "ship-mag", source: "Магнифик",
        operationId: "op-voyage-1:return", note: "Остаток бортовой казны переведён домой."
      },
      {
        id: "slog-secret", ts: "2026-12-26T12:02:00.000Z", kind: "income", resourceId: "money",
        name: "Доход", qty: 100, roomId: "", sourceId: "secret-bldg", source: "Тайный притон",
        operationId: "op-secret-1", note: ""
      }
    ];
    for (const isGM of [false, true]) {
      game.user.isGM = isGM;
      const rows = manager._storageLogRows(data.holdings[0]);
      const remitRow = rows.find((r) => r.id === "slog-remit");
      assert.equal(remitRow?.kindLabel, "Пересылка с корабля", `remittance kindLabel (isGM=${isGM})`);
      assert.equal(remitRow?.source, "Магнифик", `remittance source resolves ship name (isGM=${isGM})`);
      const genericTransfer = rows.find((r) => r.id === "slog-transfer");
      assert.equal(genericTransfer?.kindLabel, "Перевод");
      assert.equal(genericTransfer?.source, "Магнифик");
      const secretRow = rows.find((r) => r.id === "slog-secret");
      assert.equal(secretRow?.source, isGM ? "Тайный притон" : "Источник недоступен");
    }
  } finally {
    Object.assign(data, saved);
    game.user.isGM = false;
  }
}

const skyholdAppSource = readFileSync("scripts/apps/skyhold-app.js", "utf8");
assert.match(skyholdAppSource, /\bisGM:\s*canEdit\b/, "SkyholdApp._prepareContext must expose isGM for GM-gated storage and manager templates");
for (const file of ["resources", "items", "tabs", "log"]) {
  const template = readFileSync(`templates/parts/storage/${file}.hbs`, "utf8");
  const stack = [];
  for (const match of template.matchAll(/{{#(if|unless|each)\s+([^}]+)}}|{{\/(if|unless|each)}}|<input\b[^>]*>|<button\b[^>]*>/g)) {
    if (match[1]) stack.push(match[2]);
    else if (match[3]) stack.pop();
    else if (/data-field=|data-storage-money-field=|data-action="(?:add-storage-resource|adjust-storage-money|clear-storage-log|pick-storage-resource|check-storage-transfer)"/.test(match[0])) {
      assert.ok(stack.some(condition => /^(?:\.\.\/)?isGM$/.test(condition)), `${file}: a GM-only control must be gated by GM permissions`);
    }
  }
}
console.log("Storage UI: GM/player permissions, batch quantity, protected cargo, dialog targets and hidden-room views passed.");
