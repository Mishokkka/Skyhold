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
  // Politics productionPercent modifies craft labor speed in workBudget:
  // negative politics slows work without destroying completed output or burning raw materials;
  // positive politics speeds work and pays real inputs for every additional batch.
  const holding = craftFixture({ workQdTotal: 1 });
  const recipe = line(holding).recipe;
  recipe.inputs[0].qty = 2;
  recipe.fuel = [{ resourceId: "wood", qty: 1 }];
  recipe.outputs = [{ resourceId: "stone", qty: 20 }];
  recipe.agingQd = 3;
  step(holding, 1);
  assert.equal(quantity(holding, "wood"), 97);
  assert.equal(quantity(holding, "stone"), 0);
  setPoliticsRuntimeEffects(holding, { productionPercent: -5 });
  const aged = step(holding, 4, 0);
  assert.equal(quantity(holding, "stone"), 20, "already-completed aging batch settles with full exact output under negative politics");
  assert.equal(aged.losses.length, 0, "negative politics must not trigger RNG destruction on craft settlement");

  // Negative politics (-5%): 20 QD of work yields 20 * 9,500 = 190,000 workUnits = 19 exact batches, zero raw waste.
  const slow = craftFixture({ workQdTotal: 1 });
  setPoliticsRuntimeEffects(slow, { productionPercent: -5 });
  for (let currentQd = 1; currentQd <= 20; currentQd++) {
    const res = step(slow, currentQd, 1);
    assert.equal(res.losses.length, 0);
    assert.equal(res.workUnitsUsed, 9500);
  }
  assert.equal(quantity(slow, "stone"), 19, "-5% craft speed over 20 QD completes 19 exact batches");
  assert.equal(quantity(slow, "wood"), 62, "19 batches consume exact 38 wood (no phantom loss or wasted inputs)");
  assert.equal(line(slow).activeBatches.length, 0);

  // Positive politics (+5%): 20 QD of work yields 20 * 10,500 = 210,000 workUnits = 21 exact batches paid with real inputs.
  const fast = craftFixture({ workQdTotal: 1 });
  const normalized = normalizeCraftOperation(line(fast));
  assert.ok(!Object.hasOwn(normalized, "productionBonusRemainder"));
  assert.deepEqual(normalizeCraftOperation(normalized), normalized);
  setPoliticsRuntimeEffects(fast, { productionPercent: 5 });
  for (let currentQd = 1; currentQd <= 20; currentQd++) {
    const res = step(fast, currentQd, 1);
    fast.buildings.list[0].production.operations[0] = normalizeCraftOperation(structuredClone(res.operation));
  }
  assert.equal(quantity(fast, "stone"), 21, "+5% craft speed over 20 QD completes 21 exact batches");
  assert.equal(quantity(fast, "wood"), 58, "21 batches consume exact 42 wood (no printing out of thin air)");
  assert.equal(line(fast).activeBatches.length, 0);

  // Combined morale (-30%) + politics (-70%) = -100% speed halts craft without consuming inputs.
  const halted = craftFixture({ workQdTotal: 1 });
  halted.gm.moraleSnapshot = { rawMorale: -30 };
  setPoliticsRuntimeEffects(halted, { productionPercent: -70 });
  const haltedRes = step(halted, 1, 1);
  assert.equal(haltedRes.workUnitsAvailable, 0);
  assert.equal(haltedRes.workQdUsed, 0);
  assert.equal(quantity(halted, "wood"), 100, "zero effective craft speed must not start batches or consume inputs");
}

function assign(holding, functionId, normalQd) {
  const id = `worker-${functionId}`;
  holding.people.list.push({ id, name: id, age: 30, workAllocations: [
    { id: `job-${functionId}`, sourceId: "mill", functionId, normalQd, volunteer: true }
  ] });
}

async function checkPoliticalTenday(percent, visibility = "public") {
  const holding = craftFixture({ workQdTotal: 1 });
  holding.visibility = "public";
  holding.buildings.list[0].labor = { capacityQd: 100 };
  holding.people.list = [];
  holding.politics.stage = "selfRule";
  holding.politics.system = percent < 0 ? "elected-head" : "guild-council";
  if (percent < 0) holding.politics.directives.labor = "labor-festivals";
  const operation = line(holding);
  operation.visibility = visibility;
  operation.recipe.outputs = [{ resourceId: "stone", qty: 1 }];
  assign(holding, "craft:line", 18);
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
  assert.equal(rolls, 0, "craft speed scaling must never roll RNG on craft batches");
  const produced = (id) => report.production.outputs.filter((row) => row.resourceId === id).reduce((sum, row) => sum + row.qty, 0);
  assert.equal(produced("grain"), 20);
  assert.equal(produced("milk"), 20);
  // 18 QD at -5% = 171,000 units = 17 batches + 1,000 carried; at +5% = 189,000 units = 18 batches + 9,000 carried.
  assert.equal(produced("stone"), percent < 0 ? 17 : 18);
  assert.equal(report.production.losses.length, 0);
  const player = projectTendayReportV74(holding, report, { isGM: false });
  if (visibility === "gm") assert.doesNotMatch(JSON.stringify(player), /craft:line|Камень/);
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
  await checkPoliticalTenday(5);
  {
    const sourceSnapshot = craftFixture({ workQdTotal: 1 });
    const prepared = clone(sourceSnapshot);
    setPoliticsRuntimeEffects(prepared, { productionPercent: -5 });
    const stepped = step(prepared, 1, 1);
    assert.equal(stepped.workQdUsed, 1);
    assert.equal(stepped.workUnitsUsed, 9500);
    assert.equal(stepped.completed.length, 0);
    assert.equal(stepped.losses.length, 0);
    const target = clone(sourceSnapshot);
    const originalRandom = Math.random;
    try {
      Math.random = () => { throw new Error("Apply must not reroll production."); };
      const applied = applyPreparedTenday(target, clone(prepared), stableDataHash(sourceSnapshot), { hash: stableDataHash, clone });
      assert.equal(applied.ok, true);
      assert.equal(quantity(target, "stone"), 0);
      assert.equal(quantity(target, "wood"), 98);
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

  // Cancellation refund preserves custom food metadata and merges catalog perishables cleanly.
  {
    const customHolding = craftFixture({ workQdTotal: 2 });
    customHolding.storage.resources = [{
      id: "custom-honey", resourceId: "custom", name: "Лесной мёд", roomId: "outdoors", qty: 4,
      foodEdible: true, foodType: "raw", notes: "из пасеки",
      batches: [{ id: "honey-lot", qty: 4, ageQd: 5 }]
    }];
    customHolding.buildings.list[0].production.operations[0].recipe = {
      inputs: [{ resourceId: "custom", name: "Лесной мёд", qty: 2 }],
      fuel: [],
      outputs: [{ resourceId: "stone", qty: 2 }],
      workQdTotal: 2, agingQd: 0, shelfLifeQd: null
    };
    const started = stepCraftOperation(customHolding, customHolding.buildings.list[0], customHolding.buildings.list[0].production.operations[0], {
      currentQd: 1, workQd: 1, funded: true, reservationQd: 0
    }, { storeOutput: storeProductionOutput });
    const cancelled = cancelCraftBatch(customHolding, started.operation, started.operation.activeBatches[0].batchId, {
      currentQd: 1
    }, { storeOutput: storeProductionOutput });
    const honeyRows = cancelled.holding.storage.resources.filter((row) => row.resourceId === "custom" && row.name === "Лесной мёд");
    assert.equal(honeyRows.length, 1, "refunded custom food must merge back into its original stack");
    assert.equal(honeyRows[0].qty, 4);
    assert.equal(honeyRows[0].foodEdible, true, "refunded custom food must retain foodEdible: true");
    assert.equal(honeyRows[0].foodType, "raw");
    assert.equal(honeyRows[0].notes, "из пасеки");
  }

  {
    const milkHolding = craftFixture({ workQdTotal: 2 });
    milkHolding.storage.resources = [{
      id: "milk-row", resourceId: "milk", name: "Milk", roomId: "outdoors", qty: 10, shelfLifeQd: 0,
      batches: [{ id: "milk-lot", qty: 10, ageQd: 1 }]
    }];
    milkHolding.buildings.list[0].production.operations[0].recipe = {
      inputs: [{ resourceId: "milk", qty: 2 }],
      fuel: [],
      outputs: [{ resourceId: "cheese", qty: 2 }],
      workQdTotal: 2, agingQd: 0, shelfLifeQd: null
    };
    const started = stepCraftOperation(milkHolding, milkHolding.buildings.list[0], milkHolding.buildings.list[0].production.operations[0], {
      currentQd: 1, workQd: 1, funded: true, reservationQd: 0
    }, { storeOutput: storeProductionOutput });
    const cancelled = cancelCraftBatch(milkHolding, started.operation, started.operation.activeBatches[0].batchId, {
      currentQd: 1
    }, { storeOutput: storeProductionOutput });
    const milkRows = cancelled.holding.storage.resources.filter((row) => row.resourceId === "milk");
    assert.equal(milkRows.length, 1, "refunded perishable catalog resource must merge back into its single original row");
    assert.equal(milkRows[0].qty, 10);
    assert.equal(milkRows[0].shelfLifeQd, 0, "catalog shelf life default must not become a hardcoded row override");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await checkPoliticsProduction();
  console.log("Politics production v74: output, refunds, bonus carry, visibility, Apply, cancellation and authority replay passed.");
}
