import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { clone } from "../data/utils.js";
import { mergeHoldingDefaults } from "../data/normalizers.js";
import { SkyholdData } from "../data/store.js";
import { politicsProductionOutcome, setPoliticsRuntimeEffects } from "../engines/politics/runtime-effects.js";
import { cancelCraftBatch, normalizeCraftOperation, stepCraftOperation } from "../engines/production/craft.js";
import { runTendayCycleV74 } from "../engines/production/tenday-v74.js";
import { projectTendayReportV74 } from "../engines/production/projection.js";
import { storeProductionOutput } from "../engines/production/storage.js";
import { createBuildingOperationExecutor } from "../apps/building-operation-executor.js";
import { applyPreparedTenday } from "../apps/domains/events/tenday-preview.js";
import { stableDataHash } from "../data/storage-commit.js";

const quantity = (holding, resourceId) => (holding.storage.resources ?? [])
  .filter((row) => row.resourceId === resourceId)
  .reduce((sum, row) => sum + row.qty, 0);

function craftFixture({ workQdTotal = 2 } = {}) {
  return mergeHoldingDefaults({
    id: "production-politics",
    gm: { calendaria: { lastQd: 0 }, playersCanEditBuildings: true },
    storage: {
      moneyCopper: 100,
      resources: [{
        id: "raw", resourceId: "wood", name: "Дерево", roomId: "outdoors", qty: 100,
        notes: "original metadata", batches: [{ id: "old-wood", qty: 100, ageQd: 10 }]
      }]
    },
    people: { list: [{ id: "worker", name: "Работник", age: 30 }] },
    buildings: {
      list: [{
        id: "mill", name: "Мастерская", constructionStatus: "built", lifecycle: "active", condition: "intact",
        functions: { production: true },
        production: {
          version: 2,
          operations: [{
            id: "line", kind: "craft", label: "Камень", enabled: true, visibility: "public",
            minQd: 0, finance: { dailyRateCopper: 12, operatingUpkeepCopper: 0 },
            recipe: {
              outputs: [{ resourceId: "stone", qty: 1 }],
              inputs: [{ resourceId: "wood", qty: 2 }],
              fuel: [],
              workQdTotal,
              agingQd: 0,
              shelfLifeQd: null
            },
            activeBatches: []
          }]
        }
      }]
    }
  });
}

const line = (holding) => holding.buildings.list[0].production.operations[0];
const noRoll = () => assert.fail("Unexpected production roll");

function step(holding, currentQd, workQd = 1, random = noRoll) {
  const building = holding.buildings.list[0];
  const result = stepCraftOperation(holding, building, line(holding), { currentQd, reservationQd: currentQd - 1, workQd },
    { storeOutput: storeProductionOutput, random });
  building.production.operations[0] = result.operation;
  return result;
}

function checkCraftSettlement() {
  const holding = craftFixture({ workQdTotal: 1 });
  const recipe = line(holding).recipe;
  recipe.inputs[0].qty = 41;
  recipe.fuel = [{ resourceId: "wood", qty: 20 }];
  recipe.outputs = [{ resourceId: "stone", qty: 20 }];
  recipe.agingQd = 3;
  step(holding, 1);
  assert.equal(quantity(holding, "wood"), 39);
  assert.equal(quantity(holding, "stone"), 0);
  setPoliticsRuntimeEffects(holding, { productionPercent: -5 });
  const { losses: [loss] } = step(holding, 4, 0);
  assert.equal(quantity(holding, "stone"), 19);
  assert.equal(quantity(holding, "wood"), 41, "only refundable inputs return, rounded down, never fuel");
  assert.equal(loss.probabilistic, false);
  assert.deepEqual(loss.refunds.map(({ qty, ageQd, lotId }) => [qty, ageQd, lotId]), [[2, 14, "old-wood"]]);
  assert.ok(holding.storage.resources.some((row) => row.batches.some((lot) => lot.qty === 2 && lot.ageQd === 14)));

  const multi = craftFixture({ workQdTotal: 1 });
  line(multi).recipe.outputs = [...line(multi).recipe.outputs, { resourceId: "iron", qty: 20 }];
  line(multi).recipe.inputs[0].qty = 42;
  setPoliticsRuntimeEffects(multi, { productionPercent: -5 });
  const mixed = step(multi, 1, 1, () => 0).losses[0];
  assert.deepEqual([mixed.totalBase, mixed.totalLost, mixed.probabilistic], [21, 2, true]);
  assert.deepEqual(mixed.outcomes.map((row) => row.total), [0, 19]);
  assert.deepEqual([quantity(multi, "stone"), quantity(multi, "iron"), quantity(multi, "wood")], [0, 19, 62]);

  const bonus = craftFixture({ workQdTotal: 1 });
  const normalized = normalizeCraftOperation(line(bonus));
  assert.ok(!Object.hasOwn(normalized, "productionBonusRemainder"));
  assert.deepEqual(normalizeCraftOperation(normalized), normalized);
  assert.deepEqual(normalizeCraftOperation({ ...normalized, productionBonusRemainder: {
    ["__proto__"]: 30, constructor: 50, prototype: 80, stone: 0, iron: 10_000, wood: 1.5, "": 500
  } }), normalized);
  line(bonus).recipe.outputs = [...line(bonus).recipe.outputs, { resourceId: "custom", name: "  Amber  ", qty: 2 }];
  setPoliticsRuntimeEffects(bonus, { productionPercent: 5 });
  for (let currentQd = 1; currentQd <= 19; currentQd++) {
    const result = step(bonus, currentQd);
    bonus.buildings.list[0].production.operations[0] = normalizeCraftOperation(structuredClone(result.operation));
  }
  assert.deepEqual(line(bonus).productionBonusRemainder, { stone: 9500, "custom:amber": 9000 });
  assert.deepEqual([quantity(bonus, "stone"), quantity(bonus, "custom")], [19, 39]);
  step(bonus, 20);
  assert.deepEqual([quantity(bonus, "stone"), quantity(bonus, "custom")], [21, 42]);
  assert.ok(!Object.hasOwn(line(bonus), "productionBonusRemainder"));
}

function assign(holding, functionId, normalQd) {
  const id = `worker-${functionId}`;
  holding.people.list.push({ id, name: id, age: 30, workAllocations: [
    { id: `job-${functionId}`, sourceId: "mill", functionId, normalQd, volunteer: true }
  ] });
}

async function checkPoliticalTenday(percent, visibility = "public", vaultCapacity = null) {
  const holding = craftFixture({ workQdTotal: 1 });
  holding.visibility = "public";
  holding.buildings.list[0].labor = { capacityQd: 100 };
  holding.people.list = [];
  holding.politics.stage = "selfRule";
  holding.politics.system = percent < 0 ? "elected-head" : "guild-council";
  if (percent < 0) holding.politics.directives.labor = "labor-festivals";
  const operation = line(holding);
  operation.visibility = visibility;
  operation.runLimit = 1;
  if (percent < 0) {
    operation.recipe.inputs.push({ resourceId: "custom", name: "Смола", qty: 1 });
    holding.storage.resources.push({ id: "expired", resourceId: "custom", name: "Смола", qty: 1, roomId: "outdoors", shelfLifeQd: 11,
      batches: [{ id: "expired-resin", ageQd: 10, qty: 1 }] });
  } else operation.recipe.outputs = [{ resourceId: "stone", qty: 20 }];
  if (vaultCapacity !== null) {
    holding.buildings.list.push({ id: "vault", visibility: "gm", lifecycle: "active", condition: "intact",
      production: { version: 2, operations: [] }, constructionStatus: "built", functions: { storage: true }, storage: { capacity: vaultCapacity } });
    for (const row of holding.storage.resources) Object.assign(row, { roomId: "vault", notes: "Secret" });
    const wood = holding.storage.resources[0];
    wood.qty = wood.batches[0].qty = 2;
  }
  assign(holding, "craft:line", 1);
  holding.buildings.list[0].production.operations.push(
    { id: "field", kind: "agriculture", phase: "ready", harvestTotalQty: 20, crops: [{
      id: "rye", resourceId: "grain", outputQty: 20, seeds: [{ resourceId: "grain", qty: 1 }],
      sowingSeasons: ["spring"], sowingWorkQd: 1, growingQd: 2, harvestWorkQd: 1, expiryRule: "qd", readyExpiryQd: 40
    }] },
    { id: "goats", kind: "livestock", speciesId: "goats", herd: { adults: 2 }, profile: { milkPerHeadDay: 1, milkPerFullFlockDay: 0 } }
  );
  assign(holding, "agriculture:field", 1);
  assign(holding, "livestock:goats", 10);
  let rolls = 0;
  const { ok, report } = await runTendayCycleV74({ holdings: [holding], meta: {} }, holding, { operationId: "political-craft" }, {
    politicsContext: () => ({ available: true, marketActive: true, technology: 22 }),
    random: () => { rolls++; return 0; }
  });
  assert.equal(ok, true);
  assert.equal(report.politics.effects.productionPercent, percent);
  assert.equal(rolls, percent < 0 ? 1 : 0);
  const produced = (id) => report.production.outputs.filter((row) => row.resourceId === id).reduce((sum, row) => sum + row.qty, 0);
  assert.equal(produced("grain"), 20);
  assert.equal(produced("milk"), 20);
  assert.equal(produced("stone"), percent < 0 ? 0 : 21);
  assert.equal(produced("wood"), 0, "refund is not a second output");
  if (percent > 0) return;
  if (vaultCapacity !== null) {
    const expected = vaultCapacity === 1 ? [["vault", 1], ["outdoors", 1]] : [["vault", 2]];
    const placement = ({ roomId, qty }) => [roomId, qty];
    const wood = holding.storage.resources.filter((row) => row.resourceId === "wood");
    assert.deepEqual(wood.map(placement), expected);
    for (const row of wood) {
      assert.equal(row.notes, "Secret");
      assert.deepEqual(row.batches.map((lot) => lot.ageQd), [50]);
    }
    const [loss] = report.production.losses;
    assert.equal(loss.visibility, "public");
    assert.deepEqual(loss.refunds.map(placement), expected);
    assert.equal(loss.spoiledRefunds.length, 1);
    for (const row of [...loss.refunds, ...loss.spoiledRefunds]) {
      assert.equal(row.sourceRoomId, "vault");
      assert.equal(row.visibility, "gm");
    }
    const refunds = report.ledger.filter((row) => row.note === "Возврат сырья неудавшегося выпуска");
    assert.deepEqual(refunds.map(placement), expected);
    assert.ok(refunds.every((row) => row.visibility === "gm"));
    assert.ok(report.ledger.some((row) => row.status === "expired" && row.name === "Смола" && row.visibility === "gm"));
    const player = projectTendayReportV74(holding, report, { isGM: false });
    assert.doesNotMatch(JSON.stringify([report.work, report.skipped, player]), /vault|Secret|возврат|Смола/iu);
    return;
  }
  assert.equal(quantity(holding, "wood"), 100);
  assert.equal(quantity(holding, "custom"), 0);
  assert.ok(holding.storage.resources.filter((row) => row.resourceId === "wood").every((row) => row.batches.every((lot) => lot.ageQd === 50)));
  const entries = report.ledger.filter((row) => row.functionId === "craft:line" && row.domain === "production");
  assert.ok(entries.every((row) => row.visibility === visibility && row.sourceId === "mill"));
  assert.ok(entries.some((row) => row.kind === "notice" && row.status === "loss" && row.meta.probabilistic));
  assert.ok(entries.some((row) => row.kind === "notice" && row.status === "expired" && row.name === "Смола" && row.meta.spoiledQty === 1));
  assert.equal(entries.filter((row) => row.kind === "resource" && row.qty > 0).length, 1);
  assert.ok(entries.some((row) => row.resourceId === "wood" && row.qty === 2 && row.roomId === "outdoors"
    && row.note === "Возврат сырья неудавшегося выпуска"));
  assert.equal(report.work.some((text) => text.includes("потеряно")), visibility === "public");
  assert.equal(report.work.some((text) => text.includes("возврат сырья")), visibility === "public");
  assert.equal(report.skipped.some((text) => text.includes("испорчено сырьё")), visibility === "public");
  const player = projectTendayReportV74(holding, report, { isGM: false });
  assert.equal(player.ledger.some((row) => row.status === "loss"), visibility === "public");
  if (visibility === "gm") assert.doesNotMatch(JSON.stringify(player), /craft:line|Камень|неудавшегося выпуска|Смола/);
  assert.equal(projectTendayReportV74(holding, report, { isGM: true }).production.losses.length, 1);
}

export async function checkPoliticsProduction() {
  let called = 0;
  assert.deepEqual(politicsProductionOutcome(20, -5, () => { called += 1; return 0; }), { total: 19, lost: 1, probabilistic: false });
  assert.equal(called, 0, "whole penalties do not use random completion loss");
  assert.equal(politicsProductionOutcome(1, -5, () => 0.05).total, 1);
  assert.equal(politicsProductionOutcome(1, -5, () => 0.049).total, 0);
  assert.throws(() => politicsProductionOutcome(1, -5, () => 1), RangeError);
  assert.equal(politicsProductionOutcome(20, 5).total, 21);
  assert.deepEqual(politicsProductionOutcome(10, -90), { total: 1, lost: 9, probabilistic: false },
    "exact scaled percentage math avoids float under-rounding at -90%");

  checkCraftSettlement();
  await checkPoliticalTenday(-5);
  await checkPoliticalTenday(-5, "gm");
  await checkPoliticalTenday(-5, "public", 100);
  await checkPoliticalTenday(-5, "public", 1);
  await checkPoliticalTenday(5);
  for (const [roll, stone, wood] of [[0, 0, 100], [0.05, 1, 98]]) {
    const sourceSnapshot = craftFixture({ workQdTotal: 1 });
    const prepared = clone(sourceSnapshot);
    setPoliticsRuntimeEffects(prepared, { productionPercent: -5 });
    const stepped = step(prepared, 1, 1, () => roll);
    assert.equal(stepped.workQdUsed, 1);
    assert.equal(stepped.completed.length, 1);
    assert.equal(stepped.losses.length, 1 - stone);
    const target = clone(sourceSnapshot);
    const originalRandom = Math.random;
    try {
      Math.random = () => { throw new Error("Apply must not reroll production."); };
      const applied = applyPreparedTenday(target, clone(prepared), stableDataHash(sourceSnapshot), { hash: stableDataHash, clone });
      assert.equal(applied.ok, true);
      assert.equal(quantity(target, "stone"), stone);
      assert.equal(quantity(target, "wood"), wood);
    } finally { Math.random = originalRandom; }
  }

  // v74 craft batch cancellation preserves original input resource & exact age across recipe edits, and never double-refunds.
  {
    const holding = craftFixture({ workQdTotal: 2 });
    const building = holding.buildings.list[0];
    const stepped = stepCraftOperation(holding, building, building.production.operations[0], {
      currentQd: 1, workQd: 1, funded: true, reservationQd: 0
    }, { storeOutput: storeProductionOutput });
    building.production.operations[0] = stepped.operation;
    assert.equal(quantity(holding, "wood"), 98);
    assert.equal(building.production.operations[0].activeBatches.length, 1);
    const batchId = building.production.operations[0].activeBatches[0].batchId;

    // Editing the recipe after batch start cannot fabricate a different refund resource.
    building.production.operations[0].recipe.inputs = [{ resourceId: "iron", qty: 5 }];
    const cancelled = cancelCraftBatch(holding, building.production.operations[0], batchId, { currentQd: 40 }, { storeOutput: storeProductionOutput });
    assert.equal(cancelled.ok, true);
    assert.equal(quantity(cancelled.holding, "wood"), 100);
    assert.equal(quantity(cancelled.holding, "iron"), 0);
    const refundedBatch = cancelled.holding.storage.resources
      .filter((row) => row.resourceId === "wood")
      .flatMap((row) => row.batches ?? [])
      .find((batch) => batch.ageQd === 50);
    assert.ok(refundedBatch, "cancellation preserves input age including elapsed time (10 + 40 = 50)");
    assert.equal(cancelCraftBatch(cancelled.holding, cancelled.operation, batchId, { currentQd: 40 }, { storeOutput: storeProductionOutput }).ok, false,
      "a cancelled batch cannot refund twice");
  }

  // Authority-GM building operation executor: player cancel-batch with replay idempotency & permission gate.
  const oldGame = globalThis.game;
  const oldGet = SkyholdData.get;
  const oldTransaction = SkyholdData.transaction;
  try {
    const gm = { id: "gm", isGM: true, active: true };
    const player = { id: "player", isGM: false, active: true };
    const users = new Map([[gm.id, gm], [player.id, player]]);
    globalThis.game = { user: gm, users: Object.assign([...users.values()], { get: (id) => users.get(id), contents: [...users.values()] }) };
    let data = { meta: { revision: 1 }, catalog: { buildings: [], resources: [] }, holdings: [craftFixture({ workQdTotal: 2 })] };
    const h0 = data.holdings[0];
    const started = stepCraftOperation(h0, h0.buildings.list[0], h0.buildings.list[0].production.operations[0], {
      currentQd: 1, workQd: 1, funded: true, reservationQd: 0
    }, { storeOutput: storeProductionOutput });
    h0.buildings.list[0].production.operations[0] = started.operation;
    const batchId = started.operation.activeBatches[0].batchId;
    SkyholdData.get = () => clone(data);
    SkyholdData.transaction = async (updater) => {
      const draft = clone(data);
      let skipped = false;
      let skippedValue;
      const result = await updater(draft, { skip(value) { skipped = true; skippedValue = value; return value; } });
      if (skipped) return skippedValue;
      draft.meta.revision += 1;
      data = draft;
      return result;
    };
    const execute = createBuildingOperationExecutor({ whisper: async () => {} });
    const baseCommand = {
      type: "production", action: "cancelCraftBatch", operationId: "production-cancel-batch",
      expectedRevision: 1, holdingId: h0.id, buildingId: "mill",
      args: { operationId: "line", batchId }
    };
    const preview = await execute({ ...baseCommand, operationId: "production-cancel-preview", preview: true }, { senderId: player.id, remote: true });
    assert.equal(preview.ok, true);
    assert.equal(preview.requiresConfirmation, true);
    assert.ok(preview.token, "preview must issue a confirmation token");
    assert.equal(quantity(data.holdings[0], "wood"), 98, "unconfirmed preview must not mutate storage");

    const command = { ...baseCommand, confirmed: true, token: preview.token };

    const first = await execute(command, { senderId: player.id, remote: true });
    assert.equal(first.ok, true);
    assert.equal(quantity(data.holdings[0], "wood"), 100);
    assert.equal(data.holdings[0].buildings.list[0].production.operations[0].activeBatches.length, 0);
    const replay = await execute(command, { senderId: player.id, remote: true });
    assert.equal(replay.ok, true);
    assert.equal(data.meta.revision, 2, "authority replay does not refund a cancelled batch twice");

    data.holdings[0].gm.playersCanEditBuildings = false;
    await assert.rejects(execute({ ...command, operationId: "revoked", expectedRevision: 2 }, { senderId: player.id, remote: true }), { code: "forbidden" });
  } finally {
    if (oldGame === undefined) delete globalThis.game; else globalThis.game = oldGame;
    SkyholdData.get = oldGet;
    SkyholdData.transaction = oldTransaction;
  }

  // Split-lot proportional refund aggregates by resource across receipt lots (1+1 wood at 50% loss refunds 1 wood, not 0).
  {
    const splitHolding = craftFixture({ workQdTotal: 1 });
    splitHolding.storage.resources[0].qty = 2;
    splitHolding.storage.resources[0].batches = [{ id: "lot-a", qty: 1, ageQd: 4 }, { id: "lot-b", qty: 1, ageQd: 2 }];
    splitHolding.buildings.list[0].production.operations[0].recipe.outputs = [{ resourceId: "stone", qty: 2 }];
    setPoliticsRuntimeEffects(splitHolding, { productionPercent: -50 });
    const res = stepCraftOperation(splitHolding, splitHolding.buildings.list[0], splitHolding.buildings.list[0].production.operations[0], {
      currentQd: 1, workQd: 1, funded: true, reservationQd: 0
    }, { storeOutput: storeProductionOutput });
    assert.equal(quantity(splitHolding, "stone"), 1, "-50% on 2 outputs produces 1");
    assert.equal(quantity(splitHolding, "wood"), 1, "split 1+1 input lots must refund 1 unit at 50% loss");
    assert.equal(res.losses[0]?.refunds.reduce((sum, row) => sum + row.qty, 0), 1);
  }

  // Refunded custom edible resource preserves foodEdible, foodType and notes in its original storage stack.
  {
    const customHolding = craftFixture({ workQdTotal: 1 });
    customHolding.storage.resources = [{
      id: "custom-honey", resourceId: "custom", name: "Лесной мёд", roomId: "outdoors", qty: 4,
      foodEdible: true, foodType: "raw", notes: "из пасеки",
      batches: [{ id: "honey-lot", qty: 4, ageQd: 5 }]
    }];
    customHolding.buildings.list[0].production.operations[0].recipe = {
      inputs: [{ resourceId: "custom", name: "Лесной мёд", qty: 2 }],
      fuel: [],
      outputs: [{ resourceId: "stone", qty: 2 }],
      workQdTotal: 1, agingQd: 0, shelfLifeQd: null
    };
    setPoliticsRuntimeEffects(customHolding, { productionPercent: -50 });
    stepCraftOperation(customHolding, customHolding.buildings.list[0], customHolding.buildings.list[0].production.operations[0], {
      currentQd: 1, workQd: 1, funded: true, reservationQd: 0
    }, { storeOutput: storeProductionOutput });
    const honeyRows = customHolding.storage.resources.filter((row) => row.resourceId === "custom" && row.name === "Лесной мёд");
    assert.equal(honeyRows.length, 1, "refunded custom food must merge back into its original stack");
    assert.equal(honeyRows[0].qty, 3);
    assert.equal(honeyRows[0].foodEdible, true, "refunded custom food must retain foodEdible: true");
    assert.equal(honeyRows[0].foodType, "raw");
    assert.equal(honeyRows[0].notes, "из пасеки");
  }

  // Refunded perishable catalog resource (milk with row shelfLifeQd=0) merges back into its single original stack.
  {
    const milkHolding = craftFixture({ workQdTotal: 1 });
    milkHolding.storage.resources = [{
      id: "milk-row", resourceId: "milk", name: "Milk", roomId: "outdoors", qty: 10, shelfLifeQd: 0,
      batches: [{ id: "milk-lot", qty: 10, ageQd: 1 }]
    }];
    milkHolding.buildings.list[0].production.operations[0].recipe = {
      inputs: [{ resourceId: "milk", qty: 2 }],
      fuel: [],
      outputs: [{ resourceId: "cheese", qty: 2 }],
      workQdTotal: 1, agingQd: 0, shelfLifeQd: null
    };
    setPoliticsRuntimeEffects(milkHolding, { productionPercent: -50 });
    stepCraftOperation(milkHolding, milkHolding.buildings.list[0], milkHolding.buildings.list[0].production.operations[0], {
      currentQd: 1, workQd: 1, funded: true, reservationQd: 0
    }, { storeOutput: storeProductionOutput });
    const milkRows = milkHolding.storage.resources.filter((row) => row.resourceId === "milk");
    assert.equal(milkRows.length, 1, "refunded perishable catalog resource must merge back into its single original row");
    assert.equal(milkRows[0].qty, 9);
    assert.equal(milkRows[0].shelfLifeQd, 0, "catalog shelf life default must not become a hardcoded row override");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await checkPoliticsProduction();
  console.log("Politics production v74: output, refunds, bonus carry, visibility, Apply, cancellation and authority replay passed.");
}
