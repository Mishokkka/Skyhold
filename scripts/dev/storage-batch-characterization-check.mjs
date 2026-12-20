import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { applyStorageBatchMove, planStorageBatchMove } from "../engines/storage/batch-move.js";
import { reclassifyResourceRow } from "../core/resources.js";
import { FinanceStorageDomain } from "../apps/domains/finance/storage-domain.js";
import { itemQuantity } from "../engines/storage/item-quantity.js";
import { resolveStorageRows } from "../engines/storage/row-identity.js";
import { storageEffectiveRowLoad } from "../engines/storage/specialization.js";
import { createStorageOperationExecutor } from "../apps/storage-operation-executor.js";
import {
  addResourceBatches,
  splitResourceBatchParts,
  takeResourceBatches
} from "../core/resource-batches.js";

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function fixture() {
  return {
    id: "holding-1",
    visibility: "public",
    gm: { playersCanUseStorage: true },
    buildings: { list: [] },
    storage: {
      resources: [
        { id: "res-a", resourceId: "wood", name: "Древесина", qty: 5, roomId: "source", weight: 1 },
        { id: "res-b", resourceId: "stone", name: "Камень", qty: 4, roomId: "source", weight: 1 }
      ],
      items: [
        { id: "item-a", name: "Канат", roomId: "source", weight: 2, system: { quantity: 2 } }
      ],
      log: []
    }
  };
}

function dependencies() {
  const normalizeStorageRoomId = (value) => String(value || "outdoors");
  const storageRowLoad = (row) => Math.max(0, Number(row?.weight ?? row?.load ?? 0) || 0) * Math.max(1, itemQuantity(row));
  const storageRooms = (holding) => {
    const used = { source: 0, target: 0, outdoors: 0 };
    for (const row of [...(holding?.storage?.resources ?? []), ...(holding?.storage?.items ?? [])]) {
      used[normalizeStorageRoomId(row.roomId)] = (used[normalizeStorageRoomId(row.roomId)] ?? 0) + storageRowLoad(row);
    }
    return [
      { id: "source", label: "Исходный", available: true, unlimited: false, free: Math.max(0, 30 - used.source) },
      { id: "target", label: "Целевой", available: true, unlimited: false, free: Math.max(0, 2 - used.target) },
      { id: "outdoors", label: "Снаружи", available: true, unlimited: true, free: Infinity }
    ];
  };
  const findResource = (holding, resource, roomId) => (holding.storage.resources ?? []).find((row) => row.resourceId === resource.resourceId && normalizeStorageRoomId(row.roomId) === roomId);
  return {
    safeNumber: (value, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback,
    normalizeStorageRoomId,
    itemQuantity,
    resolveStorageRows,
    storageRooms,
    storageRowLoad,
    storageEffectiveRowLoad,
    storageRoomLabel: (holding, roomId) => storageRooms(holding).find((room) => room.id === roomId)?.label ?? roomId,
    clone,
    makeId: (prefix = "row") => `${prefix}-split`,
    setItemQuantity: (row, qty) => {
      row.qty = qty;
      if (row.itemData?.system) row.itemData.system.quantity = qty;
      if (row.system) row.system.quantity = qty;
      return row;
    },
    takeResourceRow: (_holding, row, qty) => takeResourceBatches(row, qty),
    addResourceWithOverflow: (holding, resource, qty) => {
      const requested = normalizeStorageRoomId(resource.roomId);
      const requestedRoom = storageRooms(holding).find((room) => room.id === requested);
      const unitLoad = Math.max(0.0001, Number(resource.weight ?? 1) || 1);
      const fit = requestedRoom?.unlimited ? qty : Math.min(qty, Math.floor(Math.max(0, requestedRoom?.free ?? 0) / unitLoad));
      const placements = [];
      let remainingBatches = Array.isArray(resource.batches) ? resource.batches : [];
      const addPart = (row, part) => {
        const split = splitResourceBatchParts(remainingBatches, part);
        remainingBatches = split.remainingBatches;
        addResourceBatches(row, { batches: split.batches });
      };
      if (fit > 0) {
        const row = findResource(holding, resource, requested) ?? { ...resource, id: `${resource.id}-${requested}`, qty: 0, batches: [], roomId: requested };
        if (!holding.storage.resources.includes(row)) holding.storage.resources.push(row);
        addPart(row, fit);
        placements.push({ roomId: requested, qty: fit });
      }
      const rest = qty - fit;
      if (rest > 0) {
        const row = findResource(holding, resource, "outdoors") ?? { ...resource, id: `${resource.id}-outdoors`, qty: 0, batches: [], roomId: "outdoors" };
        if (!holding.storage.resources.includes(row)) holding.storage.resources.push(row);
        addPart(row, rest);
        placements.push({ roomId: "outdoors", qty: rest, overflowFrom: requested });
      }
      return placements;
    },
    appendStorageLog: (holding, entries) => holding.storage.log.push(...entries),
    formatNumber: (value) => String(value)
  };
}

export async function checkStorageBatchCharacterization() {
  const deps = dependencies();
  const holding = fixture();
  const mixed = fixture();
  mixed.storage.resources[0].roomId = "outdoors";
  mixed.storage.resources.push({ id: "live", resourceId: "live-goats", qty: 1, roomId: "outdoors" });
  const before = structuredClone(mixed);
  const move = { holding: mixed, rowIds: ["res-a", "live"], fromRoomId: "outdoors", toRoomId: "target", dependencies: deps };
  assert.match(planStorageBatchMove(move).message, /Живой скот/);
  assert.equal(applyStorageBatchMove(move).ok, false);
  assert.deepEqual(mixed, before);
  const oversized = fixture();
  oversized.storage.items = Array.from({ length: 201 }, (_, index) => ({
    id: `stack-${index}`, roomId: "source", qty: 1, weight: 1
  }));
  const oversizedBefore = clone(oversized);
  const selection = { holding: oversized, rowType: "items", rowIds: oversized.storage.items.map(({ id }) => id),
    fromRoomId: "source", toRoomId: "outdoors", dependencies: deps };
  assert.match(planStorageBatchMove(selection).message, /до 200/);
  assert.equal(applyStorageBatchMove(selection).ok, false);
  assert.deepEqual(oversized, oversizedBefore, "a large batch must fail atomically");
  const rejectsOversized = createStorageOperationExecutor({
    updateHolding: () => assert.fail("the authority must reject the oversize request before opening a draft")
  });
  await assert.rejects(rejectsOversized({ ...selection, type: "batchMove", holdingId: oversized.id, operationId: "too-large",
    expectedRevision: 1 }, { userId: "player", remote: true }), /до 200/);
  const reservedPreview = planStorageBatchMove({ holding, rowIds: ["res-a"], fromRoomId: "source", toRoomId: "target",
    rowQuantities: { "res-a": 2 }, dependencies: { ...deps, resourceAvailableQuantity: () => 3 } });
  assert.equal(reservedPreview.rows[0].load, 2, "reserved units must not inflate the load of a partial move");

  const plan = planStorageBatchMove({
    holding,
    rowType: "resources",
    rowIds: ["res-a"],
    fromRoomId: "source",
    toRoomId: "target",
    dependencies: deps
  });
  assert.equal(plan.ok, true, "selected resource batch must produce a preview");
  assert.deepEqual(plan.rows.map((row) => row.id), ["res-a"], "preview must include only explicitly selected rows");

  const applied = applyStorageBatchMove({
    holding,
    rowType: "resources",
    rowIds: ["res-a"],
    fromRoomId: "source",
    toRoomId: "target",
    operationId: "batch-resource-1",
    dependencies: deps
  });
  assert.equal(applied.ok, true, "selected resource batch must apply");
  assert.equal(holding.storage.resources.find((row) => row.id === "res-a")?.qty, 0, "selected source row must be emptied");
  assert.equal(holding.storage.resources.find((row) => row.id === "res-b")?.qty, 4, "unselected source row must remain unchanged");
  assert.ok(holding.storage.log.some((row) => row.operationId === "batch-resource-1"), "batch apply must leave an idempotency audit marker");

  const partialResourceHolding = fixture();
  const partialResource = applyStorageBatchMove({
    holding: partialResourceHolding,
    rowType: "resources",
    rowIds: ["res-a"],
    rowQuantities: { "res-a": 2 },
    fromRoomId: "source",
    toRoomId: "target",
    operationId: "batch-resource-partial",
    dependencies: deps
  });
  assert.equal(partialResource.ok, true, "a resource stack must support a partial move");
  assert.equal(partialResourceHolding.storage.resources.find((row) => row.id === "res-a")?.qty, 3, "a partial resource move must preserve the source remainder");
  assert.equal(partialResourceHolding.storage.resources.find((row) => row.resourceId === "wood" && row.roomId === "target")?.qty, 2, "a partial resource move must add only the requested quantity to the target");

  const rejectedQuantity = planStorageBatchMove({
    holding: fixture(),
    rowType: "resources",
    rowIds: ["res-a"],
    rowQuantities: { "res-a": 6 },
    fromRoomId: "source",
    toRoomId: "target",
    dependencies: deps
  });
  assert.equal(rejectedQuantity.ok, false, "a move quantity above the available stack must be rejected");

  const itemHolding = fixture();
  const itemApplied = applyStorageBatchMove({
    holding: itemHolding,
    rowType: "items",
    rowIds: ["item-a"],
    fromRoomId: "source",
    toRoomId: "target",
    operationId: "batch-item-1",
    dependencies: deps
  });
  assert.equal(itemApplied.ok, true, "selected item batch must apply");
  assert.equal(itemHolding.storage.items[0].roomId, "outdoors", "an indivisible item stack must use an overflow room when the target cannot fit it");
  assert.equal(itemQuantity(itemHolding.storage.items[0]), 2, "item batch must preserve the system quantity adapter value");

  const partialItemHolding = fixture();
  const partialItem = applyStorageBatchMove({
    holding: partialItemHolding,
    rowType: "items",
    rowIds: ["item-a"],
    rowQuantities: { "item-a": 1 },
    fromRoomId: "source",
    toRoomId: "target",
    operationId: "batch-item-partial",
    dependencies: deps
  });
  assert.equal(partialItem.ok, true, "an item stack must support a partial move");
  assert.equal(itemQuantity(partialItemHolding.storage.items.find((row) => row.id === "item-a")), 1, "a partial item move must preserve the source remainder");
  assert.equal(itemQuantity(partialItemHolding.storage.items.find((row) => row.id === "sitem-split")), 1, "a partial item move must create a target stack with the requested quantity");
  assert.equal(partialItemHolding.storage.items.find((row) => row.id === "sitem-split")?.roomId, "target", "the split item stack must move to the requested room when it fits");

  const limitedHolding = fixture();
  limitedHolding.storage.items = ["first", "second"].map(id => ({ id, name: id, roomId: "outdoors", weight: 2, qty: 1 }));
  const limitedBefore = clone(limitedHolding);
  const limited = {
    holding: limitedHolding, rowType: "items", rowIds: ["first", "second"],
    fromRoomId: "outdoors", toRoomId: "target", operationId: "insufficient-space",
    dependencies: { ...deps, storageRooms: (target) => deps.storageRooms(target).filter(room => room.id !== "source") }
  };
  assert.equal(applyStorageBatchMove(limited).ok, false, "fitting only the first item must reject the entire batch");
  assert.deepEqual(limitedHolding, limitedBefore, "rejection must leave both quantities, rooms and the journal intact");
  assert.equal(planStorageBatchMove(limited).ok, false, "the same capacity failure must be reported during preview");
  const complete = applyStorageBatchMove({ ...limited, operationId: "with-overflow-space", dependencies: deps });
  assert.equal(complete.ok, true, "a complete batch may use an available overflow room");
  assert.deepEqual(complete.placements.map(({ id, roomId }) => [id, roomId]), [["first", "target"], ["second", "source"]]);
  assert.equal(limitedHolding.storage.log.length, 4, "each moved stack produces a paired journal entry");

  const feasible = fixture();
  feasible.storage.items = [
    { id: "small", name: "Малый груз", roomId: "outdoors", weight: 5, qty: 1 },
    { id: "large", name: "Большой груз", roomId: "outdoors", weight: 10, qty: 1 }
  ];
  const alternative = { holding: feasible, rowType: "items", rowIds: ["small", "large"],
    fromRoomId: "outdoors", toRoomId: "target",
    dependencies: { ...deps, storageRooms: () => [
      { id: "outdoors", available: true, unlimited: true },
      { id: "target", available: true, free: 10 },
      { id: "source", available: true, free: 5 }
    ] } };
  const layout = planStorageBatchMove(alternative);
  assert.equal(layout.ok, true, "the smaller stack must yield the only large room to the larger stack");
  assert.deepEqual(layout.rows.map(row => row.roomId), ["source", "target"]);
  assert.deepEqual(feasible.storage.items.map(row => row.roomId), ["outdoors", "outdoors"], "preview must be read-only");
  const movedAlternative = applyStorageBatchMove(alternative);
  assert.equal(movedAlternative.ok, true);
  assert.deepEqual(feasible.storage.items.map(row => row.roomId), ["source", "target"]);

  const crowded = fixture();
  crowded.storage.items = Array.from({ length: 30 }, (_, index) => ({
    id: `stack-${index}`, roomId: "outdoors", qty: 1, weight: index === 29 ? 30 : 1
  }));
  const crowdedLayout = planStorageBatchMove({ ...alternative, holding: crowded,
    rowIds: crowded.storage.items.map(row => row.id),
    dependencies: { ...deps, storageRooms: () => [
      { id: "target", available: true, free: 30 },
      { id: "source", available: true, free: 29 }
    ] } });
  assert.equal(crowdedLayout.ok, true, "stacks with only one fitting room must be considered before numerous interchangeable ones");
  assert.deepEqual(crowdedLayout.rows.map(row => row.roomId), [...Array(29).fill("source"), "target"]);

  const resourceAtSource = fixture();
  resourceAtSource.storage.resources[0].roomId = "outdoors";
  const resourceBefore = clone(resourceAtSource);
  const overflowBack = { holding: resourceAtSource, rowIds: ["res-a"], fromRoomId: "outdoors",
    toRoomId: "target", operationId: "resource-overflow-to-source", dependencies: deps };
  assert.equal(applyStorageBatchMove(overflowBack).ok, false, "a resource batch must not report a move when part goes back to its source");
  assert.deepEqual(resourceAtSource, resourceBefore, "a rejected move must preserve the original resource row, batches and journal");
  assert.equal(planStorageBatchMove(overflowBack).ok, false, "preview reports the same resource overflow refusal");
  assert.equal(applyStorageBatchMove({ ...overflowBack, rowQuantities: { "res-a": 2 } }).ok, true);

  const ambiguousHolding = fixture();
  ambiguousHolding.storage.resources.unshift({ id: "res-a", resourceId: "stone", name: "Камень", qty: 3, roomId: "target" });
  const ambiguousBefore = clone(ambiguousHolding);
  const ambiguous = applyStorageBatchMove({ holding: ambiguousHolding, rowIds: ["res-a"],
    fromRoomId: "source", toRoomId: "target", dependencies: deps });
  assert.equal(ambiguous.ok, false, "the selected ID must be unique even across rooms");
  assert.match(ambiguous.message, /одинаковый ID/);
  assert.deepEqual(ambiguousHolding, ambiguousBefore);

  const world = { meta: { revision: 7 }, holdings: [fixture()] };
  const logic = {
    _applyStorageBatchMove(target, options) {
      return applyStorageBatchMove({ holding: target, ...options, dependencies: deps });
    },
    _applyManualStorageChange(target, options) {
      const row = { id: `added-${options.resourceId}`, resourceId: options.resourceId, name: options.name, qty: options.qty, roomId: options.roomId };
      target.storage.resources.push(row);
      target.storage.log.push({ operationId: options.operationId, kind: options.kind, qty: options.qty });
      return { ok: true, message: `${options.name}: +${options.qty}.` };
    }
  };
  const executor = createStorageOperationExecutor({
    logic,
    updateHolding: async (holdingId, updater) => updater(world.holdings.find((row) => row.id === holdingId), world),
    skipTransaction: (value) => value,
    getUser: (id) => ({ id, isGM: id === "gm-1" }),
    getActor: () => null,
    resolveUuid: async () => null
  });
  const stale = await executor({
    type: "batchMove",
    operationId: "batch-stale",
    holdingId: "holding-1",
    expectedRevision: 6,
    rowType: "resources",
    rowIds: ["res-a"],
    fromRoomId: "source",
    toRoomId: "target"
  }, { userId: "player-1", remote: true });
  assert.equal(stale.stale, true, "authority executor must reject a batch built against an old revision");

  const command = {
    type: "batchMove",
    operationId: "batch-authority-1",
    holdingId: "holding-1",
    expectedRevision: 7,
    rowType: "resources",
    rowIds: ["res-a"],
    fromRoomId: "source",
    toRoomId: "target"
  };
  const first = await executor(command, { userId: "player-1", remote: true });
  const second = await executor(clone(command), { userId: "player-1", remote: true });
  assert.equal(first.ok, true, "authority executor must apply a permitted current batch");
  assert.deepEqual(second, first, "operation id must make repeated batch commands idempotent");

  world.holdings[0] = fixture();
  world.holdings[0].storage.resources[1].id = " res-a ";
  const exactCommand = { ...command, operationId: "batch-exact-id", toRoomId: "outdoors",
    rowIds: [" res-a "], rowQuantities: { " res-a ": 2 } };
  const preview = planStorageBatchMove({ holding: world.holdings[0], ...exactCommand, dependencies: deps });
  assert.deepEqual(preview.rows.map(({ id, qty }) => [id, qty]), [[" res-a ", 2]],
    "preview must select the exact row and its partial quantity even when a trimmed ID also exists");
  const exact = await executor(exactCommand, { userId: "player-1", remote: true });
  assert.equal(exact.ok, true);
  assert.deepEqual(world.holdings[0].storage.resources.slice(0, 2).map(({ id, qty }) => [id, qty]),
    [["res-a", 5], [" res-a ", 2]]);
  assert.deepEqual(exact.placements.map(({ id, qty }) => [id, qty]), [[" res-a ", 2]]);
  const holdingAfterMove = clone(world.holdings[0]);
  assert.deepEqual(await executor(exactCommand, { userId: "player-1", remote: true }), exact);
  assert.deepEqual(world.holdings[0], holdingAfterMove, "retry must not move the remaining part");

  const addition = {
    type: "addResourceRow",
    operationId: "add-resource-authority-1",
    holdingId: "holding-1",
    resourceId: "stone",
    name: "Камень",
    roomId: "target",
    qty: 1
  };
  // Storage use grants movement of existing goods, never minting catalog goods or money.
  await assert.rejects(executor(addition, { userId: "player-1", remote: true }), /Только ГМ/);
  assert.equal(world.holdings[0].storage.resources.some((row) => row.id === "added-stone"), false);
  const added = await executor(addition, { userId: "gm-1" });
  const addedAgain = await executor(addition, { userId: "gm-1" });
  assert.equal(added.ok, true, "a GM must retain manual catalog resource addition");
  assert.deepEqual(addedAgain, added, "catalog resource addition must remain idempotent");
  assert.equal(world.holdings[0].storage.resources.filter((row) => row.id === "added-stone").length, 1, "an operation retry must not add the selected resource twice");

  // CodeRabbit PR #51: reclassifying a light resource in a full indoor room to live-cattle moves replacement to outdoors and passes fit check.
  const fitHost = {
    ...FinanceStorageDomain,
    _safeNumber: (v, d = 0) => Number.isFinite(Number(v)) ? Number(v) : d,
    _normalizeStorageRoomId: (id) => String(id || "outdoors"),
    _storageRowLoad: (row) => (row.resourceId === "live-cattle" ? 10 : 0.5) * (row.qty ?? 0),
    _storageRooms: () => [
      { id: "full-room", available: true, unlimited: false, capacity: 1, used: 1, free: 0 },
      { id: "outdoors", available: true, unlimited: true, capacity: 0, used: 0, free: Infinity }
    ]
  };
  const lightRow = { id: "r-light", resourceId: "straw", name: "Солома", roomId: "full-room", qty: 2, batches: [{ id: "b1", qty: 2, ageQd: 0 }] };
  const reclassified = reclassifyResourceRow(lightRow, "live-cattle");
  assert.equal(reclassified.roomId, "outdoors");
  assert.equal(fitHost._storageRowFitsAfterEdit({}, lightRow, reclassified), true,
    "reclassifying to live-cattle moves to unlimited outdoors and must not fail full indoor room check");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await checkStorageBatchCharacterization();
  console.log("FBL Skyhold storage batch: catalog add, partial moves, stale guard, item quantity and idempotency passed.");
}
