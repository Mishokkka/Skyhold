import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  MODULE_ID,
  SETTING_CATALOG,
  SETTING_DATA,
  SETTING_HOLDINGS,
  SETTING_META
} from "../data/constants.js";
import { DEFAULT_SKYHOLD_DATA } from "../data/defaults/default-skyhold-data.js";
import { COMMIT_SCOPES, prepareSkyholdCommit } from "../data/commit-preparation.js";
import { normalizeSkyholdData } from "../data/normalizers.js";
import { createSkyholdSplitStorage } from "../data/split-storage.js";
import { SkyholdData, handleSkyholdSocketPayload } from "../data/store.js";
import { createStorageOperationExecutor } from "../apps/storage-operation-executor.js";
import { UNSUPPORTED_WORLD_DATA } from "../data/storage-format.js";
import { inspectStorageCommit, makeStorageCommitMeta, stableDataHash } from "../data/storage-commit.js";
import { clone } from "../data/utils.js";

function committedRoot({ revision = 1, holdingName = "Committed Holding", catalogName = "" } = {}) {
  const root = normalizeSkyholdData(clone(DEFAULT_SKYHOLD_DATA));
  root.meta.revision = revision;
  root.holdings[0].name = holdingName;
  if (catalogName && root.catalog.buildings[0]) root.catalog.buildings[0].name = catalogName;
  root.meta = makeStorageCommitMeta(root.meta, {
    writeId: `fixture-${revision}`,
    previousRevision: Math.max(0, revision - 1),
    previousHoldingsHash: stableDataHash(root.holdings),
    previousCatalogHash: stableDataHash(root.catalog),
    holdings: root.holdings,
    catalog: root.catalog,
    complete: true,
    now: "2026-07-10T00:00:00.000Z"
  });
  return root;
}

function committedDefaultRoot({ revision = 0 } = {}) {
  const root = clone(DEFAULT_SKYHOLD_DATA);
  root.meta.revision = revision;
  root.meta = makeStorageCommitMeta(root.meta, {
    writeId: `default-fixture-${revision}`,
    previousRevision: Math.max(0, revision - 1),
    previousHoldingsHash: stableDataHash(root.holdings),
    previousCatalogHash: stableDataHash(root.catalog),
    holdingsHash: stableDataHash(root.holdings),
    catalogHash: stableDataHash(root.catalog),
    complete: true,
    now: "2026-07-10T00:00:00.000Z"
  });
  return root;
}

function settingsHarness(root, { legacy = DEFAULT_SKYHOLD_DATA, failWriteKey = "" } = {}) {
  const values = new Map([
    [SETTING_META, clone(root.meta)],
    [SETTING_HOLDINGS, clone(root.holdings)],
    [SETTING_CATALOG, clone(root.catalog)],
    [SETTING_DATA, clone(legacy)]
  ]);
  const writes = [];
  return {
    values,
    writes,
    settings: {
      get(moduleId, key) {
        assert.equal(moduleId, MODULE_ID, "split storage must read only its own module settings");
        return clone(values.get(key));
      },
      async set(moduleId, key, value) {
        assert.equal(moduleId, MODULE_ID, "split storage must write only its own module settings");
        writes.push(key);
        if (key === failWriteKey) throw new Error(`blocked setting write: ${key}`);
        values.set(key, clone(value));
        return clone(value);
      }
    }
  };
}

function interruptedMeta(previous, next, { writeId = "interrupted" } = {}) {
  return makeStorageCommitMeta(next.meta, {
    writeId,
    previousRevision: previous.meta.revision,
    previousHoldingsHash: stableDataHash(previous.holdings),
    previousCatalogHash: stableDataHash(previous.catalog),
    holdings: next.holdings,
    catalog: next.catalog,
    complete: false,
    now: "2026-07-10T00:00:00.000Z"
  });
}

async function checkUnsupportedWorldData(current) {
  const oldSchema = clone(current);
  oldSchema.meta.schemaVersion -= 1;
  const v73 = clone(oldSchema);
  v73.meta.templateCatalogVersion = 20;
  const oldCatalog = clone(current);
  oldCatalog.meta.templateCatalogVersion -= 1;
  const newer = clone(current);
  newer.meta.schemaVersion += 1;
  const oldCombined = { overview: { settlementName: "Old single holding" } };
  const newerCatalog = clone(current);
  newerCatalog.meta.templateCatalogVersion += 1;
  const missingSchema = clone(current);
  delete missingSchema.meta.schemaVersion;
  const missingSharedMarkets = clone(current);
  delete missingSharedMarkets.meta.sharedMarkets;
  const disabledSharedMarkets = clone(current);
  disabledSharedMarkets.meta.sharedMarkets.enabled = false;
  const invalidCatalog = { ...current, catalog: [] };
  for (const unsupported of [oldSchema, oldCatalog, newer, newerCatalog, oldCombined, missingSchema, missingSharedMarkets, disabledSharedMarkets, invalidCatalog]) {
    assert.throws(() => normalizeSkyholdData(unsupported), { code: UNSUPPORTED_WORLD_DATA },
      "Normalization must validate the original root before filling in current defaults");
    for (const scope of Object.values(COMMIT_SCOPES)) {
      assert.throws(() => prepareSkyholdCommit(unsupported, { scope }), { code: UNSUPPORTED_WORLD_DATA },
        `Preparing a ${scope} commit must not produce a writable root from an unsupported source`);
    }
  }
  for (const harness of [
    settingsHarness(oldSchema),
    settingsHarness(v73, { legacy: current }),
    settingsHarness({ meta: {}, holdings: [], catalog: {} }, { legacy: v73 }),
    settingsHarness(oldCatalog),
    settingsHarness(newer),
    settingsHarness(missingSharedMarkets),
    settingsHarness(disabledSharedMarkets),
    settingsHarness(DEFAULT_SKYHOLD_DATA, { legacy: oldCombined })
  ]) {
    const previous = clone([...harness.values]);
    const storage = createSkyholdSplitStorage({ settings: harness.settings });
    assert.throws(() => storage.getData(), { code: UNSUPPORTED_WORLD_DATA });
    assert.equal(storage.getMetrics().normalizations, 0, "Rejected data never reaches normalization");
    await assert.rejects(() => storage.persistData(current), { code: UNSUPPORTED_WORLD_DATA });
    assert.deepEqual(harness.writes, [], "Rejecting an unsupported world must not write settings");
    assert.deepEqual([...harness.values], previous);
  }
  const cached = settingsHarness(current);
  const storage = createSkyholdSplitStorage({ settings: cached.settings });
  storage.getData();
  await assert.rejects(() => storage.persistData(oldSchema), { code: UNSUPPORTED_WORLD_DATA },
    "A direct save cannot normalize an unsupported proposal into the current format");
  assert.deepEqual(cached.writes, []);
  const empty = settingsHarness({ meta: {}, holdings: [], catalog: {} }, { legacy: {} });
  const fresh = createSkyholdSplitStorage({ settings: empty.settings });
  const world = fresh.getData();
  assert.equal(fresh.getStorageStatus().writable, true);
  assert.equal(world.meta.revision, 0);
  world.meta.revision = 1;
  assert.equal(world.meta.schemaVersion, 75);
  assert.equal(world.meta.templateCatalogVersion, 22);
  assert.deepEqual(empty.writes, [], "Reading a fresh world must not write settings");
  await fresh.persistData(world);
  assert.equal(empty.values.get(SETTING_META).revision, 1);
  assert.equal(empty.values.get(SETTING_META).schemaVersion, 75);
  assert.equal(empty.values.get(SETTING_META).templateCatalogVersion, 22);
  cached.values.set(SETTING_META, oldSchema.meta);
  assert.throws(() => storage.getData(), { code: UNSUPPORTED_WORLD_DATA }, "An old format must invalidate an otherwise matching cache token");
  await assert.rejects(() => storage.persistData(current), { code: UNSUPPORTED_WORLD_DATA });
  assert.deepEqual(cached.writes, []);
}

async function checkUnverifiedFallback() {
  const legacy = committedRoot({ revision: 10, holdingName: "Old" });
  const fixture = settingsHarness(committedRoot({ revision: 25 }), { legacy });
  const storage = createSkyholdSplitStorage({ settings: fixture.settings });
  const original = { game: globalThis.game, Hooks: globalThis.Hooks, ui: globalThis.ui };
  const gm = { id: "gm", active: true, isGM: true };
  const warnings = [];
  try {
    const replies = [];
    globalThis.game = { settings: fixture.settings, user: gm, users: { contents: [gm, { id: "player", isGM: false }] },
      socket: { emit: (_channel, payload) => replies.push(payload) } };
    globalThis.Hooks = { callAll() {} };
    globalThis.ui = { notifications: { warn: (...args) => warnings.push(args) } };
    assert.equal(SkyholdData.get().meta.revision, 25);
    fixture.values.get(SETTING_CATALOG).buildings[0].name = "Corrupt";
    const snapshot = storage.getData();
    assert.equal(snapshot.meta.revision, 10);
    assert.equal(storage.getDataView().holdings[0].name, "Old");
    assert.deepEqual(storage.getStorageStatus(), { mode: "legacy-fallback", writable: false, unverified: true,
      splitRevision: 25, legacyRevision: 10, effectiveRevision: 10, reason: "catalog-hash-mismatch", writeId: "fixture-25" });
    const blocked = (error) => error?.retryable === false
      && /25.*10.*hash-mismatch.*restoreRollbackSnapshot/.test(String(error?.message))
      && error?.userMessage === undefined
      && error?.playerMessage === "Сохранение временно заблокировано: ГМу необходимо проверить целостность данных хранилища.";
    let calls = 0;
    const updater = () => { calls += 1; };
    for (const scope of ["both", "holdings", "catalog"]) {
      await assert.rejects(storage.persistData(snapshot, { scope }), blocked);
      await assert.rejects(SkyholdData.transaction(updater, { scope }), blocked);
    }
    assert.equal(SkyholdData.getStorageStatus().writable, false);
    assert.equal(SkyholdData.getStorageStatus({ verify: true }).mode, "legacy-fallback");
    assert.ok(Object.isFrozen(SkyholdData.getStorageStatus()));
    await assert.rejects(SkyholdData.set(snapshot), blocked);
    const holdingId = snapshot.holdings[0].id;
    await assert.rejects(SkyholdData.updateHolding(holdingId, updater), blocked);
    const execute = createStorageOperationExecutor({ getUser: () => gm, getActor: updater,
      logic: { _withdrawResourceToActor: updater }, updateHolding: SkyholdData.updateHolding.bind(SkyholdData) });
    await assert.rejects(execute({ type: "withdrawResource", operationId: "blocked-transfer", holdingId,
      actorId: "actor-1", resourceId: "wood", qty: 1 }, { userId: gm.id }), blocked);
    assert.equal(calls, 0);
    assert.equal(warnings.length, 2, "one persistent warning per independent storage instance");
    assert.equal(warnings[1][1].permanent, true);
    await assert.rejects(storage.persistData(snapshot, { isGM: false }), { retryable: false,
      message: "Сохранение временно заблокировано: ГМу необходимо проверить целостность данных хранилища." });
    await handleSkyholdSocketPayload({ type: "playerDataPatchRequest", userId: "player", targetGmId: gm.id,
      operationId: "blocked-patch", requestId: "blocked-patch", expectedRevision: 10, patch: { baseRevision: 10 } }, "player");
    assert.equal(replies[0].command.retryable, false);
    assert.equal(replies[0].command.message, "Сохранение временно заблокировано: ГМу необходимо проверить целостность данных хранилища.");
    assert.equal((await SkyholdData.restoreRollbackSnapshot({ expectedDataHash: "stale" })).ok, false);
    assert.deepEqual(fixture.writes, []);
    const restored = await SkyholdData.restoreRollbackSnapshot({ expectedDataHash: stableDataHash(legacy) });
    assert.equal(restored.ok, true);
    assert.equal(SkyholdData.getStorageStatus().mode, "healthy");
    assert.equal(SkyholdData.getStorageStatus().writable, true);
    await SkyholdData.updateHolding(holdingId, (holding) => { holding.name = "After recovery"; });
    assert.equal(storage.getData().holdings[0].name, "After recovery");
  } finally {
    Object.assign(globalThis, original);
  }
}

/** Checks partition caching, write scopes and coherent metadata recovery using settings fixtures with injected write failures. */
export async function checkSplitStorageCharacterization() {
  const previousWarn = console.warn;
  console.warn = () => {};
  try {
    const initial = committedRoot({ revision: 7 });
    await checkUnsupportedWorldData(initial);
    await checkUnverifiedFallback();
    const harness = settingsHarness(initial);
    const storage = createSkyholdSplitStorage({ settings: harness.settings });
    const first = storage.getData();
    assert.equal(first.meta.revision, 7, "the split store must load the committed revision");
    const view = storage.getDataView();
    assert.equal(storage.getDataView(), view, "read-only views must reuse the normalized cache root");
    const isolatedRead = storage.getData();
    isolatedRead.holdings[0].name = "Caller mutation";
    assert.equal(view.holdings[0].name, "Committed Holding", "ordinary reads must remain isolated from the internal read-only view");

    const guardedHoldings = [...initial.holdings];
    guardedHoldings[0] = new Proxy(initial.holdings[0], {
      ownKeys() {
        throw new Error("inspectStorageCommit traversed holdings despite receiving their precomputed hash");
      }
    });
    assert.doesNotThrow(() => inspectStorageCommit({
      meta: initial.meta,
      holdings: guardedHoldings,
      catalog: initial.catalog
    }, {
      holdingsHash: stableDataHash(initial.holdings),
      catalogHash: stableDataHash(initial.catalog)
    }), "commit inspection must reuse hashes already computed by split storage");

    storage.resetMetrics();
    const second = storage.getData();
    const cacheMetrics = storage.getMetrics();
    assert.equal(second.meta.revision, 7, "a cache hit must preserve the committed root");
    assert.equal(cacheMetrics.cacheHits, 1, "the second read of a completed revision must hit the revision cache");
    assert.equal(cacheMetrics.normalizations, 0, "a revision cache hit must not normalize the root again");
    assert.equal(cacheMetrics.readsByKey[SETTING_META], 1, "a revision cache hit must read only commit meta");
    assert.equal(cacheMetrics.readsByKey[SETTING_HOLDINGS] ?? 0, 0, "a revision cache hit must not clone holdings settings");
    assert.equal(cacheMetrics.readsByKey[SETTING_CATALOG] ?? 0, 0, "a revision cache hit must not clone catalog settings");
    assert.equal(cacheMetrics.readsByKey[SETTING_DATA] ?? 0, 0, "a revision cache hit must not read the legacy snapshot");

    const holdingsOnly = clone(second);
    holdingsOnly.meta.revision += 1;
    holdingsOnly.holdings[0].name = "Holding-only update";
    storage.resetMetrics();
    await storage.persistData(holdingsOnly);
    const holdingsMetrics = storage.getMetrics();
    assert.equal(holdingsMetrics.writesByKey[SETTING_META], 2, "a commit must bracket partition writes with start and complete meta");
    assert.equal(holdingsMetrics.writesByKey[SETTING_HOLDINGS], 1, "a holding update must write the holdings partition once");
    assert.equal(holdingsMetrics.writesByKey[SETTING_CATALOG] ?? 0, 0, "a holding update must not rewrite an unchanged catalog");
    assert.equal(holdingsMetrics.writesByKey[SETTING_DATA] ?? 0, 0, "a recoverable one-partition update must not rewrite the legacy snapshot");
    assert.equal(inspectStorageCommit({
      meta: harness.values.get(SETTING_META),
      holdings: harness.values.get(SETTING_HOLDINGS),
      catalog: harness.values.get(SETTING_CATALOG)
    }).ok, true, "a dirty-partition commit must preserve commit integrity");

    const destructive = storage.getData();
    const beforeDestructive = clone(destructive);
    destructive.meta.revision += 1;
    destructive.holdings[0].name = "Destructive holding migration";
    storage.resetMetrics();
    await storage.persistData(destructive, { forceRollbackSnapshot: true });
    const destructiveMetrics = storage.getMetrics();
    assert.equal(destructiveMetrics.writesByKey[SETTING_DATA], 1, "an explicitly destructive one-partition commit must preserve a coherent rollback root");
    assert.equal(stableDataHash(harness.values.get(SETTING_DATA)), stableDataHash(beforeDestructive), "the forced rollback root must equal the exact logical state before the destructive commit");

    const catalogOnly = storage.getData();
    catalogOnly.meta.revision += 1;
    catalogOnly.catalog.buildings[0].name = "Catalog-only update";
    storage.resetMetrics();
    await storage.persistData(catalogOnly);
    const catalogMetrics = storage.getMetrics();
    assert.equal(catalogMetrics.writesByKey[SETTING_HOLDINGS] ?? 0, 0, "a catalog update must not rewrite unchanged holdings");
    assert.equal(catalogMetrics.writesByKey[SETTING_CATALOG], 1, "a catalog update must write the catalog partition once");
    assert.equal(catalogMetrics.writesByKey[SETTING_DATA] ?? 0, 0, "a recoverable catalog-only update must not rewrite the legacy snapshot");

    const noOp = storage.getData();
    noOp.meta.revision += 1;
    noOp.meta.lastUpdated = "2026-07-11T00:00:00.000Z";
    storage.resetMetrics();
    const noOpResult = await storage.persistData(noOp, { normalized: true, scope: "holdings", withStatus: true });
    const noOpMetrics = storage.getMetrics();
    assert.equal(noOpResult.changed, false, "a scoped no-op must report that no logical data changed");
    assert.equal(noOpMetrics.settingWrites, 0, "a scoped no-op must not write meta or world partitions");
    assert.equal(noOpMetrics.noOpWrites, 1, "a scoped no-op must remain observable in performance metrics");
    assert.equal(noOpMetrics.hashesByPartition.holdings, 1, "a holdings commit must hash only its declared partition");
    assert.equal(noOpMetrics.hashesByPartition.catalog, 0, "a holdings commit must reuse the cached catalog hash");

    const beforeMetaOnly = storage.getData();
    const metaOnly = clone(beforeMetaOnly);
    metaOnly.meta.revision += 1;
    metaOnly.meta.buildingCatalogMigration = {
      operationId: "metadata-only-migration",
      version: metaOnly.meta.templateCatalogVersion
    };
    storage.resetMetrics();
    const metaOnlyResult = await storage.persistData(metaOnly, {
      normalized: true, scope: "both", withStatus: true, forceRollbackSnapshot: true
    });
    assert.equal(metaOnlyResult.changed, true, "migration metadata must persist even when both world partitions are unchanged");
    assert.deepEqual(harness.values.get(SETTING_META).buildingCatalogMigration, metaOnly.meta.buildingCatalogMigration, "metadata-only commits must preserve the operation marker");
    assert.equal(harness.values.get(SETTING_META).templateCatalogVersion, metaOnly.meta.templateCatalogVersion, "metadata-only commits must preserve the catalog version");
    assert.equal(storage.getMetrics().writesByKey[SETTING_META], 2, "metadata-only commits must retain the start/complete marker protocol");
    assert.equal(storage.getMetrics().writesByKey[SETTING_HOLDINGS] ?? 0, 0, "metadata-only commits must not rewrite holdings");
    assert.equal(storage.getMetrics().writesByKey[SETTING_CATALOG] ?? 0, 0, "metadata-only commits must not rewrite the catalog");
    assert.equal(stableDataHash(harness.values.get(SETTING_DATA)), stableDataHash(beforeMetaOnly), "a metadata-only migration must preserve the exact rollback root when requested");
    const metaOnlyReloaded = createSkyholdSplitStorage({ settings: harness.settings }).getData();
    assert.equal(metaOnlyReloaded.meta.revision, metaOnly.meta.revision, "metadata-only commits must survive a fresh storage instance");
    assert.deepEqual(metaOnlyReloaded.meta.buildingCatalogMigration, metaOnly.meta.buildingCatalogMigration, "a fresh storage instance must retain the migration operation marker");

    const both = storage.getData();
    both.meta.revision += 1;
    both.holdings[0].name = "Dual update";
    both.catalog.buildings[0].name = "Dual catalog update";
    const beforeDual = storage.getData();
    storage.resetMetrics();
    await storage.persistData(both);
    const dualMetrics = storage.getMetrics();
    assert.equal(dualMetrics.writesByKey[SETTING_HOLDINGS], 1, "a dual update must write changed holdings");
    assert.equal(dualMetrics.writesByKey[SETTING_CATALOG], 1, "a dual update must write changed catalog");
    assert.equal(dualMetrics.writesByKey[SETTING_DATA], 1, "a dual-partition update must preserve one coherent rollback snapshot");
    assert.equal(harness.values.get(SETTING_DATA).meta.revision, beforeDual.meta.revision, "the rollback snapshot must preserve the previous committed revision");

    const recoveryPrevious = committedRoot({ revision: 20, holdingName: "Before interrupted write", catalogName: "Before catalog" });
    const recoveryNext = clone(recoveryPrevious);
    recoveryNext.meta.revision = 21;
    recoveryNext.holdings[0].name = "After interrupted write";
    recoveryNext.meta = interruptedMeta(recoveryPrevious, recoveryNext, { writeId: "forward-recovery" });
    const previousGame = globalThis.game;
    const previousNow = Date.now;
    const mutedWarn = console.warn;
    const fixedNow = Date.parse("2026-07-10T12:00:00.000Z");
    try {
      Date.now = () => fixedNow;
      for (const [isGM, age, mode, shouldWarn] of [
        [false, 50, "forward", false], [false, 50, "rollback", false],
        [false, -1, "forward", false], [false, -4999, "rollback", false],
        [false, -5000, "forward", false], [false, -5001, "forward", true],
        [false, NaN, "forward", true], [false, 14999, "forward", false], [false, 15000, "forward", true],
        [false, 16000, "forward", true], [false, 50, "legacy-fallback", true],
        [true, 50, "forward", true]
      ]) {
        globalThis.game = { user: { isGM } };
        const warnings = [];
        console.warn = (...args) => warnings.push(args);
        const pending = clone(recoveryNext);
        pending.meta.storageCommit.startedAt = Number.isNaN(age) ? "invalid" : new Date(fixedNow - age).toISOString();
        if (mode === "rollback") pending.holdings = recoveryPrevious.holdings;
        if (mode === "legacy-fallback") pending.holdings[0].name = "Corrupt";
        const replica = settingsHarness(pending, { legacy: mode === "legacy-fallback" ? recoveryPrevious : DEFAULT_SKYHOLD_DATA });
        const view = createSkyholdSplitStorage({ settings: replica.settings }).getDataView();
        const expected = mode === "forward" ? recoveryNext : recoveryPrevious;
        assert.equal(view.meta.revision, expected.meta.revision);
        assert.equal(view.holdings[0].name, expected.holdings[0].name);
        assert.deepEqual(replica.writes, []);
        assert.equal(warnings.length, Number(shouldWarn), `${mode}, GM=${isGM}, age=${age}`);
        if (shouldWarn) {
          const [message, inspection, diagnostics] = warnings[0];
          assert.ok(message.includes(`recovery=${mode}`));
          const { startedAt, writeId, previousRevision, revision } = pending.meta.storageCommit;
          assert.equal(inspection.commit.writeId, writeId);
          assert.deepEqual(diagnostics, { ageMs: age, startedAt, writeId, previousRevision, revision, isGM, recoveryMode: mode });
        }
      }
      globalThis.game = { user: { isGM: false } };
      const liveWarnings = [];
      console.warn = (...args) => liveWarnings.push(args);
      const live = settingsHarness(recoveryPrevious);
      const reader = createSkyholdSplitStorage({ settings: live.settings });
      reader.getDataView();
      const skewed = clone(recoveryNext.meta);
      skewed.storageCommit.startedAt = new Date(fixedNow - 25_000).toISOString();
      live.values.set(SETTING_META, skewed);
      reader.getDataView();
      live.values.set(SETTING_HOLDINGS, recoveryNext.holdings);
      Date.now = () => fixedNow + 14_999;
      reader.getDataView();
      assert.equal(liveWarnings.length, 0, "a live replica tolerates GM clock skew across partition updates");
      Date.now = () => fixedNow + 15_000;
      reader.getDataView();
      assert.equal(liveWarnings.length, 1, "same write still incomplete after local grace warns");
    } finally {
      Date.now = previousNow;
      globalThis.game = previousGame;
      console.warn = mutedWarn;
    }
    const forwardHarness = settingsHarness({
      meta: recoveryNext.meta,
      holdings: recoveryNext.holdings,
      catalog: recoveryNext.catalog
    });
    const forwardStorage = createSkyholdSplitStorage({ settings: forwardHarness.settings });
    const forwardRecovered = forwardStorage.getDataView();
    assert.equal(forwardStorage.getStorageStatus().mode, "recovered-forward");
    assert.equal(forwardStorage.getStorageStatus().writable, true);
    assert.equal(forwardRecovered.meta.revision, 21, "a completed single partition payload must recover forward after an interrupted final meta write");
    assert.equal(forwardRecovered.holdings[0].name, "After interrupted write", "forward recovery must retain the fully written target partition");
    forwardStorage.resetMetrics();
    assert.equal(forwardStorage.getDataView(), forwardRecovered, "after verifying the same forward commit, reuse its normalized root");
    assert.equal(forwardStorage.getMetrics().normalizations, 0);
    assert.equal(forwardStorage.getMetrics().readsByKey[SETTING_HOLDINGS], 1, "an incomplete marker still requires a fresh partition proof");
    assert.equal(forwardStorage.getMetrics().readsByKey[SETTING_DATA] ?? 0, 0, "a verified target does not need a legacy rollback read");
    assert.deepEqual(forwardHarness.writes, [], "reading a recovered commit must not write a marker");
    forwardHarness.values.set(SETTING_HOLDINGS, clone(recoveryPrevious.holdings));
    const revalidated = forwardStorage.getDataView();
    assert.equal(forwardStorage.getStorageStatus().mode, "recovered-rollback");
    assert.equal(forwardStorage.getStorageStatus().writable, true);
    assert.equal(revalidated.meta.revision, 20, "a change under the same pending marker must fall back to the coherent previous revision");
    assert.equal(revalidated.holdings[0].name, "Before interrupted write");
    forwardHarness.values.set(SETTING_HOLDINGS, clone(recoveryNext.holdings));
    assert.equal(forwardStorage.getDataView().meta.storageCommit.recovered, "forward");
    forwardHarness.values.set(SETTING_META, makeStorageCommitMeta(recoveryNext.meta, {
      writeId: "forward-recovery",
      previousRevision: 20,
      holdings: recoveryNext.holdings,
      catalog: recoveryNext.catalog,
      complete: true,
      now: "2026-07-10T00:01:00.000Z"
    }));
    const completedForward = forwardStorage.getDataView();
    assert.equal(completedForward.meta.storageCommit.recovered, undefined, "a durable completion must replace the cached recovery metadata");
    assert.equal(forwardStorage.getDataView(), completedForward, "the completed marker returns to the normal fast cache path");

    const rollbackNext = clone(recoveryPrevious);
    rollbackNext.meta.revision = 21;
    rollbackNext.holdings[0].name = "Never written";
    const rollbackMeta = interruptedMeta(recoveryPrevious, rollbackNext, { writeId: "rollback-recovery" });
    const rollbackHarness = settingsHarness({
      meta: rollbackMeta,
      holdings: recoveryPrevious.holdings,
      catalog: recoveryPrevious.catalog
    });
    const rolledBack = createSkyholdSplitStorage({ settings: rollbackHarness.settings }).getData();
    assert.equal(rolledBack.meta.revision, 20, "an interrupted commit before its partition write must recover the previous revision");
    assert.equal(rolledBack.holdings[0].name, "Before interrupted write", "rollback recovery must retain the previous partition payload");
    const oldPending = { ...rollbackMeta, schemaVersion: rollbackMeta.schemaVersion - 1 };
    const currentSnapshot = settingsHarness({ meta: oldPending, holdings: recoveryPrevious.holdings, catalog: recoveryPrevious.catalog },
      { legacy: recoveryPrevious });
    const oldPendingStorage = createSkyholdSplitStorage({ settings: currentSnapshot.settings });
    assert.throws(() => oldPendingStorage.getData(), { code: UNSUPPORTED_WORLD_DATA },
      "A current rollback snapshot must not mask incompatible pending split metadata");
    await assert.rejects(() => oldPendingStorage.persistData(recoveryPrevious), { code: UNSUPPORTED_WORLD_DATA });
    assert.deepEqual(currentSnapshot.writes, []);

    const metadataHarness = settingsHarness(recoveryPrevious, { failWriteKey: SETTING_HOLDINGS });
    const metadataStorage = createSkyholdSplitStorage({ settings: metadataHarness.settings });
    const beforeMetadataWrite = metadataStorage.getData();
    const metadataNext = clone(beforeMetadataWrite);
    metadataNext.meta.revision += 1;
    metadataNext.meta.lastImport = { source: "interrupted-import", holdingId: metadataNext.holdings[0].id };
    metadataNext.holdings[0].name = "Import that did not persist";
    await assert.rejects(metadataStorage.persistData(metadataNext, { normalized: true, scope: "holdings" }), /blocked setting write/);
    const metadataRecovered = createSkyholdSplitStorage({ settings: metadataHarness.settings }).getData();
    assert.deepEqual(metadataRecovered.meta.lastImport, beforeMetadataWrite.meta.lastImport,
      "rollback before a single-partition write must not retain logical metadata from the rejected commit");
    assert.equal(metadataRecovered.meta.revision, beforeMetadataWrite.meta.revision);
    assert.equal(metadataRecovered.holdings[0].name, beforeMetadataWrite.holdings[0].name);
    assert.equal(stableDataHash(metadataHarness.values.get(SETTING_DATA)), stableDataHash(beforeMetadataWrite),
      "a partition commit that changes logical metadata must snapshot the complete previous root");

    const partialMetaRoot = committedRoot({ revision: 22 });
    partialMetaRoot.meta.sharedMarkets = { enabled: true };
    const partialMetaHarness = settingsHarness(partialMetaRoot);
    const partialMetaStorage = createSkyholdSplitStorage({ settings: partialMetaHarness.settings });
    const partialNext = partialMetaStorage.getData();
    partialNext.meta.revision += 1;
    partialNext.holdings[0].name = "Updated after read-normalized meta";
    partialMetaStorage.resetMetrics();
    await partialMetaStorage.persistData(partialNext, { normalized: true, scope: "holdings" });
    assert.equal(partialMetaStorage.getMetrics().writesByKey[SETTING_DATA], 1,
      "a single-partition commit after read-time metadata normalization must preserve a rollback snapshot");
    assert.equal(partialMetaHarness.values.get(SETTING_DATA).meta.revision, 22);
    assert.equal(partialMetaHarness.values.get(SETTING_DATA).holdings[0].name, "Committed Holding");

    const pristinePrevious = committedDefaultRoot({ revision: 20 });
    const pristineNext = clone(pristinePrevious);
    pristineNext.meta.revision = 21;
    pristineNext.meta.lastImport = { source: "unwritten-pristine-import" };
    pristineNext.holdings[0].name = "Unwritten pristine holding";
    const pristineMeta = interruptedMeta(pristinePrevious, pristineNext, { writeId: "pristine-metadata-rollback" });
    const pristineHarness = settingsHarness({ meta: pristineMeta,
      holdings: pristinePrevious.holdings, catalog: pristinePrevious.catalog }, { legacy: pristinePrevious });
    const pristineRecovered = createSkyholdSplitStorage({ settings: pristineHarness.settings }).getData();
    assert.equal(pristineRecovered.meta.lastImport, undefined,
      "a matching pristine rollback snapshot must restore previous metadata even without customized partitions");
    assert.equal(pristineRecovered.meta.revision, 20);

    const stalePristine = clone(pristinePrevious);
    stalePristine.meta.revision = 19;
    const stalePristineHarness = settingsHarness({ meta: pristineMeta,
      holdings: pristinePrevious.holdings, catalog: pristinePrevious.catalog }, { legacy: stalePristine });
    assert.equal(createSkyholdSplitStorage({ settings: stalePristineHarness.settings }).getData().meta.revision, 20,
      "a stale pristine snapshot must not replace the rollback revision");
    const unrelatedPristineHarness = settingsHarness({ meta: rollbackMeta,
      holdings: recoveryPrevious.holdings, catalog: recoveryPrevious.catalog }, { legacy: pristinePrevious });
    assert.equal(createSkyholdSplitStorage({ settings: unrelatedPristineHarness.settings }).getData().holdings[0].name,
      recoveryPrevious.holdings[0].name, "same-revision defaults must not replace unrelated non-default rollback partitions");

    const mixedNext = clone(recoveryPrevious);
    mixedNext.meta.revision = 21;
    mixedNext.holdings[0].name = "Mixed holding";
    mixedNext.catalog.buildings[0].name = "Mixed catalog";
    const mixedMeta = interruptedMeta(recoveryPrevious, mixedNext, { writeId: "mixed-recovery" });
    const mixedHarness = settingsHarness({
      meta: mixedMeta,
      holdings: mixedNext.holdings,
      catalog: recoveryPrevious.catalog
    }, { legacy: recoveryPrevious });
    const mixedRecovered = createSkyholdSplitStorage({ settings: mixedHarness.settings }).getData();
    assert.equal(mixedRecovered.meta.revision, 20, "a mixed interrupted dual-partition commit must use the coherent rollback snapshot");
    assert.equal(mixedRecovered.holdings[0].name, "Before interrupted write", "mixed recovery must not expose half of a dual-partition commit");
    const oldSnapshot = clone(recoveryPrevious);
    Object.assign(oldSnapshot.meta, { schemaVersion: 73, templateCatalogVersion: 20 });
    const incompatibleHarness = settingsHarness({ meta: mixedMeta, holdings: mixedNext.holdings, catalog: recoveryPrevious.catalog },
      { legacy: oldSnapshot });
    const incompatibleStorage = createSkyholdSplitStorage({ settings: incompatibleHarness.settings });
    assert.throws(() => incompatibleStorage.getData(), { code: UNSUPPORTED_WORLD_DATA });
    await assert.rejects(() => incompatibleStorage.persistData(mixedNext), { code: UNSUPPORTED_WORLD_DATA });
    assert.deepEqual(incompatibleHarness.writes, [], "An incompatible rollback snapshot cannot be read or overwritten");

    const equalRevisionLegacy = committedDefaultRoot({ revision: 0 });
    delete equalRevisionLegacy.meta.storageCommit;
    equalRevisionLegacy.holdings[0].name = "Used legacy at equal revision";
    const equalRevisionDefaultSplit = committedDefaultRoot({ revision: 0 });
    const equalRevisionHarness = settingsHarness(equalRevisionDefaultSplit, { legacy: equalRevisionLegacy });
    const equalRevisionResult = createSkyholdSplitStorage({ settings: equalRevisionHarness.settings }).getData();
    assert.equal(equalRevisionResult.holdings[0].name, "Used legacy at equal revision", "an untouched default split must defer to used legacy data at the same revision");

    const equalRevisionCustomSplit = committedRoot({ revision: 12, holdingName: "Used split at equal revision" });
    const equalRevisionCustomLegacy = committedRoot({ revision: 12, holdingName: "Stale legacy at equal revision" });
    delete equalRevisionCustomLegacy.meta.storageCommit;
    const equalRevisionCustomHarness = settingsHarness(equalRevisionCustomSplit, { legacy: equalRevisionCustomLegacy });
    const equalRevisionCustomResult = createSkyholdSplitStorage({ settings: equalRevisionCustomHarness.settings }).getData();
    assert.equal(equalRevisionCustomResult.holdings[0].name, "Used split at equal revision", "a valid non-default split must win over used legacy data at the same revision");

    const corruptSplit = committedRoot({ revision: 25, holdingName: "Hash-protected split" });
    corruptSplit.holdings[0].name = "Corrupted after commit";
    const corruptFallback = committedRoot({ revision: 24, holdingName: "Coherent legacy fallback" });
    delete corruptFallback.meta.storageCommit;
    const corruptHarness = settingsHarness(corruptSplit, { legacy: corruptFallback });
    const corruptResult = createSkyholdSplitStorage({ settings: corruptHarness.settings }).getData();
    assert.equal(corruptResult.meta.revision, 24, "a completed split with a corrupt partition hash must fall back to coherent used legacy data");
    assert.equal(corruptResult.holdings[0].name, "Coherent legacy fallback", "hash mismatch recovery must not expose the corrupt split payload");

    const corruptCatalogSplit = committedRoot({ revision: 27, holdingName: "Catalog hash-protected split", catalogName: "Committed catalog" });
    corruptCatalogSplit.catalog.buildings[0].name = "Corrupted catalog after commit";
    const corruptCatalogFallback = committedRoot({ revision: 26, holdingName: "Catalog legacy fallback", catalogName: "Coherent legacy catalog" });
    delete corruptCatalogFallback.meta.storageCommit;
    const corruptCatalogHarness = settingsHarness(corruptCatalogSplit, { legacy: corruptCatalogFallback });
    const corruptCatalogResult = createSkyholdSplitStorage({ settings: corruptCatalogHarness.settings }).getData();
    assert.equal(corruptCatalogResult.meta.revision, 26, "a completed split with a corrupt catalog hash must fall back to coherent used legacy data");
    assert.equal(corruptCatalogResult.catalog.buildings[0].name, "Coherent legacy catalog", "catalog hash mismatch recovery must not expose the corrupt catalog payload");

    const legacyRoot = committedRoot({ revision: 30, holdingName: "Legacy source", catalogName: "Legacy catalog" });
    delete legacyRoot.meta.storageCommit;
    const defaultSplit = committedRoot({ revision: 0 });
    const legacyHarness = settingsHarness(defaultSplit, { legacy: legacyRoot });
    const legacyStorage = createSkyholdSplitStorage({ settings: legacyHarness.settings });
    const migratedLegacy = legacyStorage.getData();
    assert.equal(legacyStorage.getStorageStatus().mode, "legacy-hydration");
    assert.equal(legacyStorage.getStorageStatus().writable, true);
    assert.equal(migratedLegacy.holdings[0].name, "Legacy source", "a newer legacy root must remain readable before split hydration");
    migratedLegacy.meta.revision = 31;
    migratedLegacy.holdings[0].name = "Hydrated split";
    legacyStorage.resetMetrics();
    await legacyStorage.persistData(migratedLegacy);
    assert.equal(legacyStorage.getMetrics().writesByKey[SETTING_DATA], 1, "legacy hydration must preserve its logical source before changing split settings");
    assert.equal(inspectStorageCommit({
      meta: legacyHarness.values.get(SETTING_META),
      holdings: legacyHarness.values.get(SETTING_HOLDINGS),
      catalog: legacyHarness.values.get(SETTING_CATALOG)
    }).ok, true, "legacy hydration must finish as a coherent split commit");

    const blockedHarness = settingsHarness(initial, { failWriteKey: SETTING_DATA });
    const blockedStorage = createSkyholdSplitStorage({ settings: blockedHarness.settings });
    const blockedNext = blockedStorage.getData();
    blockedNext.meta.revision += 1;
    blockedNext.holdings[0].name = "Blocked dual holding";
    blockedNext.catalog.buildings[0].name = "Blocked dual catalog";
    await assert.rejects(blockedStorage.persistData(blockedNext), /blocked setting write/, "a dual commit must stop if its rollback snapshot cannot be preserved");
    assert.deepEqual(blockedHarness.writes, [SETTING_DATA], "a failed rollback snapshot must abort before start meta or partition writes");

    const marketPrevious = committedRoot({ revision: 40 });
    marketPrevious.meta.sharedMarkets = { enabled: true, version: 1, clockTenday: 1,
      stock: { wood: { availableStock: 10 } }, demand: {} };
    marketPrevious.holdings[0].storage.moneyCopper = 100;
    marketPrevious.meta = makeStorageCommitMeta(marketPrevious.meta, {
      writeId: "shared-market-before", previousRevision: 39,
      holdings: marketPrevious.holdings, catalog: marketPrevious.catalog, complete: true
    });
    const marketHarness = settingsHarness(marketPrevious, { failWriteKey: SETTING_HOLDINGS });
    const marketStorage = createSkyholdSplitStorage({ settings: marketHarness.settings });
    const marketNext = marketStorage.getData();
    marketNext.meta.revision += 1;
    marketNext.meta.sharedMarkets.stock.wood.availableStock = 9;
    marketNext.holdings[0].storage.moneyCopper = 90;
    await assert.rejects(marketStorage.persistData(marketNext, { normalized: true, scope: "holdings" }), /blocked setting write/);
    const marketRecovered = createSkyholdSplitStorage({ settings: marketHarness.settings }).getData();
    assert.equal(marketRecovered.meta.revision, 40, "failed purchases must roll back to the previous revision");
    assert.equal(marketRecovered.holdings[0].storage.moneyCopper, 100, "failed purchases must preserve the previous treasury");
    assert.deepEqual(marketRecovered.meta.sharedMarkets, marketPrevious.meta.sharedMarkets,
      "rollback must restore shared stock metadata together with the holding, not retain an uncommitted reservation");

    // Same-client reads during an active persistData() commit must return the coherent pre-commit cache
    // without logging false incomplete-commit warnings, while real write failures still recover and warn.
    {
      const warnings = [];
      console.warn = (...args) => warnings.push(args.map(String).join(" "));
      try {
        const liveBase = committedRoot({ revision: 50, holdingName: "Coherent before commit" });
        const liveHarness = settingsHarness(liveBase);
        let liveStorage = null;
        const midCommitObserved = [];
        const wrappedSettings = {
          get: (moduleId, key) => liveHarness.settings.get(moduleId, key),
          async set(moduleId, key, value) {
            const saved = await liveHarness.settings.set(moduleId, key, value);
            if (liveStorage && (key === SETTING_META || key === SETTING_HOLDINGS) && value?.storageCommit?.writeComplete !== true) {
              const view = liveStorage.getDataView();
              const copy = liveStorage.getData();
              midCommitObserved.push({ key, viewRev: view.meta.revision, viewName: view.holdings[0].name, copyRev: copy.meta.revision });
            }
            return saved;
          }
        };
        liveStorage = createSkyholdSplitStorage({ settings: wrappedSettings });
        const draft = liveStorage.getData();
        draft.meta.revision += 1;
        draft.holdings[0].name = "Committed cleanly";
        await liveStorage.persistData(draft, { normalized: true, scope: "holdings" });
        assert.equal(midCommitObserved.length, 2, "mid-commit hook must have observed both start-meta and holdings stages");
        assert.ok(midCommitObserved.every((row) => row.viewRev === 50 && row.copyRev === 50 && row.viewName === "Coherent before commit"),
          "mid-commit same-client reads must observe the coherent pre-commit snapshot");
        assert.deepEqual(warnings, [], "same-client mid-commit reads must not emit false incomplete-commit warnings");
        assert.equal(liveStorage.getDataView().meta.revision, 51, "after commit finishes, reads must expose the committed revision");
        assert.equal(liveStorage.getDataView().holdings[0].name, "Committed cleanly");

        const failBase = committedRoot({ revision: 60, holdingName: "Before failed commit" });
        const failHarness = settingsHarness(failBase, { failWriteKey: SETTING_HOLDINGS });
        const failStorage = createSkyholdSplitStorage({ settings: failHarness.settings });
        const failDraft = failStorage.getData();
        failDraft.meta.revision += 1;
        failDraft.holdings[0].name = "Uncommitted failure";
        await assert.rejects(() => failStorage.persistData(failDraft, { normalized: true, scope: "holdings" }), /blocked setting write/);
        assert.ok(warnings.some((line) => line.includes("Split data commit is incomplete")),
          "an actual failed commit must still clear the in-flight guard and report recovery");
      } finally {
        console.warn = () => {};
      }
    }
  } finally {
    console.warn = previousWarn;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await checkSplitStorageCharacterization();
  console.log("FBL Skyhold split storage characterization passed.");
}
