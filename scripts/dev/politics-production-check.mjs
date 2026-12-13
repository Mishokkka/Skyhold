import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { clone } from "../data/utils.js";
import { mergeHoldingDefaults } from "../data/normalizers.js";
import { SkyholdData } from "../data/store.js";
import { politicsProductionOutcome } from "../engines/politics/runtime-effects.js";
import { cancelCraftBatch, stepCraftOperation } from "../engines/production/craft.js";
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

export async function checkPoliticsProduction() {
  let called = 0;
  assert.deepEqual(politicsProductionOutcome(20, -5, () => { called += 1; return 0; }), { total: 19, lost: 1, probabilistic: false });
  assert.equal(called, 0, "whole penalties do not use random completion loss");
  assert.equal(politicsProductionOutcome(1, -5, () => 0.05).total, 1);
  assert.equal(politicsProductionOutcome(1, -5, () => 0.049).total, 0);
  assert.throws(() => politicsProductionOutcome(1, -5, () => 1), RangeError);
  assert.equal(politicsProductionOutcome(20, 5).total, 21);

  // Pure politicsProductionOutcome math is preserved as a contract here; v74 craft.js
  // does not yet wire politics productionPercent (multi-output input refunds and persistent
  // fractional bonus remainders require a dedicated design/schema follow-up outside Stage 4A-2).
  // Prepared tenday Apply preserves deterministic snapshot without rerolling.
  {
    const sourceSnapshot = craftFixture({ workQdTotal: 1 });
    const prepared = clone(sourceSnapshot);
    const op = prepared.buildings.list[0].production.operations[0];
    const stepped = stepCraftOperation(prepared, prepared.buildings.list[0], op, {
      currentQd: 1, workQd: 1, funded: true, reservationQd: 0
    }, { storeOutput: storeProductionOutput });
    prepared.buildings.list[0].production.operations[0] = stepped.operation;
    const target = clone(sourceSnapshot);
    const originalRandom = Math.random;
    try {
      Math.random = () => { throw new Error("Apply must not reroll production."); };
      const applied = applyPreparedTenday(target, clone(prepared), stableDataHash(sourceSnapshot), { hash: stableDataHash, clone });
      assert.equal(applied.ok, true);
      assert.equal(quantity(target, "stone"), 1);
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
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await checkPoliticsProduction();
  console.log("Politics production v74: completion math, craft cancellation age/refund, authority replay and permissions passed.");
}
