import { SETTING_CATALOG, SETTING_DATA, SETTING_HOLDINGS, SETTING_META, MODULE_ID } from "./constants.js";
import { DEFAULT_SKYHOLD_DATA } from "./defaults/default-skyhold-data.js";
import { normalizeSkyholdData } from "./normalizers.js";
import { assertSupportedWorldData, assertSupportedWorldDataVersion } from "./storage-format.js";
import { countSkyholdPerformance, measureSkyholdPerformance } from "./performance-observer.js";
import { inspectStorageCommit, makeStorageCommitMeta, recoverStorageCommit, stableDataHash } from "./storage-commit.js";
import { clone, makeId, toNumber } from "./utils.js";
import { COMMIT_SCOPES, normalizeCommitScope } from "./commit-preparation.js";
import { COMMAND_ERROR } from "./command-result.js";

const blockedMessage = "Сохранение временно заблокировано: ГМу необходимо проверить целостность данных хранилища.";

function storageWarning({ splitRevision, legacyRevision, reason }) {
  return `Skyhold: только чтение (split: ${splitRevision}, резерв: ${legacyRevision}, причина: ${reason}). Сначала сохраните резервную копию, затем выполните явное восстановление через SkyholdData.restoreRollbackSnapshot.`;
}

// World settings are JSON data. Hash their serializable shape so the legacy
// hydration fallback still recognizes untouched defaults containing undefined
// source properties after Foundry has round-tripped them.
const DEFAULT_HOLDINGS_HASH = stableDataHash(clone(DEFAULT_SKYHOLD_DATA.holdings));
const DEFAULT_CATALOG_HASH = stableDataHash(clone(DEFAULT_SKYHOLD_DATA.catalog));

function freezeDataView(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freezeDataView(child);
  return Object.freeze(value);
}

function legacyHasRuntimeData(legacy, { holdingsHash, catalogHash } = {}) {
  if (!Array.isArray(legacy?.holdings) || !legacy?.catalog || typeof legacy.catalog !== "object") return false;
  try {
    return (holdingsHash ?? stableDataHash(legacy?.holdings ?? [])) !== DEFAULT_HOLDINGS_HASH
      || (catalogHash ?? stableDataHash(legacy?.catalog ?? {})) !== DEFAULT_CATALOG_HASH;
  } catch (_error) {
    return true;
  }
}

function isSupportedLegacySnapshot(legacy) {
  if (isEmptySetting(legacy)) return false;
  try {
    assertSupportedWorldData(legacy);
    return true;
  } catch (_error) {
    return false;
  }
}

function isDefaultSplitPayload({ holdingsHash = "", catalogHash = "" } = {}) {
  return holdingsHash === DEFAULT_HOLDINGS_HASH && catalogHash === DEFAULT_CATALOG_HASH;
}

function isEmptySetting(value) {
  return value == null || (typeof value === "object" && Object.keys(value).length === 0);
}

/**
 * Check whether a legacy snapshot carries exactly the currently inspected partition payloads.
 * A pristine snapshot can still restore metadata; its revision must be checked by the caller.
 * @returns {boolean} Whether both hashes match a structurally usable snapshot.
 */
function legacyMatchesPartitionHashes(legacy, { holdings, catalog } = {}) {
  return Boolean(legacy && Array.isArray(legacy.holdings) && legacy.catalog
    && stableDataHash(legacy.holdings) === holdings && stableDataHash(legacy.catalog) === catalog);
}

function completeCommitToken(meta = {}) {
  const revision = Math.max(0, toNumber(meta?.revision, 0));
  const commit = meta?.storageCommit;
  if (!commit || commit.writeComplete !== true || commit.state !== "complete") return "";
  if (Math.max(0, toNumber(commit.revision, 0)) !== revision) return "";
  return [revision, meta.schemaVersion, meta.templateCatalogVersion, commit.writeId, commit.holdingsHash, commit.catalogHash]
    .map((value) => String(value ?? "")).join(":");
}

/** Hash persisted logical metadata while ignoring revision, lastUpdated and commit bookkeeping. */
function logicalMetadataHash(meta = {}) {
  const logicalMeta = { ...meta };
  // Commit bookkeeping alone is a no-op; catalog versions and migration
  // operation markers remain persistent data even without partition changes.
  delete logicalMeta.revision;
  delete logicalMeta.lastUpdated;
  delete logicalMeta.storageCommit;
  return stableDataHash(logicalMeta);
}

/**
 * Create a cached split-settings store with read-only recovery and guarded commit writes.
 * Callers serialize mutations; the supplied authority check runs before each settings write.
 * @param {object} [options={}] Optional settings adapter and write-authority assertion.
 * @returns {object} Cloned/frozen reads, persistence and diagnostic metrics.
 */
export function createSkyholdSplitStorage({ settings = null, assertWriteAuthority = () => {} } = {}) {
  let cachedRevision = null;
  let cachedCommitToken = "";
  let cachedForwardToken = "";
  let cachedData = null;
  let cachedStatus = null;
  let notifiedFallback = "";
  let cachedPartitionHashes = null;
  let persistedPartitionHashes = null;
  let persistedMetaHash = "";
  let warnedCommitProblem = "";
  let observedWrite = null;
  let activeCommitWriteId = "";
  const metrics = {
    cacheHits: 0,
    cacheMisses: 0,
    normalizations: 0,
    settingReads: 0,
    settingWrites: 0,
    noOpWrites: 0,
    verificationHashes: 0,
    hashesByPartition: { holdings: 0, catalog: 0 },
    readsByKey: {},
    writesByKey: {}
  };

  function hashPartition(partition, value) {
    metrics.hashesByPartition[partition] = (metrics.hashesByPartition[partition] ?? 0) + 1;
    return stableDataHash(value);
  }

  function settingsApi() {
    const api = settings ?? globalThis.game?.settings;
    if (!api || typeof api.get !== "function" || typeof api.set !== "function") {
      throw new Error("FBL Skyhold | Foundry settings API is not available.");
    }
    return api;
  }

  function readSetting(key) {
    metrics.settingReads += 1;
    metrics.readsByKey[key] = (metrics.readsByKey[key] ?? 0) + 1;
    countSkyholdPerformance("Foundry.settings.read");
    countSkyholdPerformance(`Foundry.settings.read.${key}`);
    return settingsApi().get(MODULE_ID, key);
  }

  async function writeSetting(key, value, expectedHash = stableDataHash(value)) {
    assertWriteAuthority();
    metrics.settingWrites += 1;
    metrics.writesByKey[key] = (metrics.writesByKey[key] ?? 0) + 1;
    countSkyholdPerformance("Foundry.settings.write");
    countSkyholdPerformance(`Foundry.settings.write.${key}`);
    // An existing Setting can return its old value when Foundry vetoes the update.
    const saved = await settingsApi().set(MODULE_ID, key, value);
    if (stableDataHash(saved) !== expectedHash) {
      throw new Error(`Foundry не подтвердил запись настройки ${key}.`);
    }
  }

  function warnCommitProblem(inspection, splitRevision, legacyRevision, recoveryMode = "") {
    const isGM = globalThis.game?.user?.isGM;
    const { startedAt, writeId, previousRevision, revision } = inspection.commit ?? {};
    const ageMs = Date.now() - Date.parse(startedAt);
    if (isGM === false && inspection.reason === "incomplete" && writeId && Number.isFinite(ageMs)
      && ["forward", "rollback", "legacy-rollback"].includes(recoveryMode)) {
      if (observedWrite?.id !== writeId && cachedStatus?.mode === "healthy" && cachedRevision === previousRevision) {
        observedWrite = { id: writeId, since: Date.now() };
      }
      if (observedWrite?.id === writeId ? Date.now() - observedWrite.since < 15_000 : ageMs >= -5_000 && ageMs < 15_000) return;
    }
    const warningKey = `${inspection.reason}:${inspection.commit?.writeId ?? splitRevision}:${legacyRevision}:${recoveryMode}`;
    if (warningKey === warnedCommitProblem) return;
    warnedCommitProblem = warningKey;
    const recoveryText = recoveryMode ? `; recovery=${recoveryMode}` : "";
    console.warn(`FBL Skyhold | Split data commit is ${inspection.reason}${recoveryText}.`, inspection,
      { ageMs, startedAt, writeId, previousRevision, revision, isGM, recoveryMode });
  }

  /**
   * Read partition hashes and select split data, a recovered root or a legacy snapshot.
   * Recovery never writes settings; unusable commit markers warn before fallback selection.
   * @param {object} [providedMeta] Already-read metadata to avoid another settings read.
   * @returns {object} Selected persisted root and, for forward recovery, the verified commit token.
   */
  function selectPersistedState(rawMeta, verifying = false) {
    if (!isEmptySetting(rawMeta)) assertSupportedWorldDataVersion(rawMeta);
    const rawHoldings = readSetting(SETTING_HOLDINGS);
    const rawCatalog = readSetting(SETTING_CATALOG);
    let legacyRead;
    const getLegacy = () => (legacyRead ??= { value: readSetting(SETTING_DATA) }).value;
    const emptyPartitions = isEmptySetting(rawHoldings) && isEmptySetting(rawCatalog);
    const split = {
      meta: clone(rawMeta ?? {}),
      holdings: clone(rawHoldings ?? []),
      catalog: clone(rawCatalog ?? {})
    };
    function hashStored(partition, value) {
      if (!verifying) return hashPartition(partition, value);
      metrics.verificationHashes += 1;
      return stableDataHash(value);
    }
    persistedPartitionHashes = {
      holdings: hashStored("holdings", split.holdings),
      catalog: hashStored("catalog", split.catalog)
    };
    persistedMetaHash = logicalMetadataHash(split.meta);
    const splitRevision = Math.max(0, toNumber(split?.meta?.revision, 0));
    function select(data, mode, reason = "missing", forwardToken = "") {
      const unverified = mode === "legacy-fallback";
      const status = Object.freeze({ mode, writable: !unverified, unverified, reason, splitRevision,
        legacyRevision: legacyRead ? Math.max(0, toNumber(legacyRead.value?.meta?.revision, 0)) : null,
        effectiveRevision: Math.max(0, toNumber(data?.meta?.revision, 0)), writeId: rawMeta?.storageCommit?.writeId ?? "" });
      return { data, status, unverified, forwardToken };
    }
    if (isEmptySetting(rawMeta) && emptyPartitions) {
      const legacy = getLegacy();
      return isEmptySetting(legacy) ? select(DEFAULT_SKYHOLD_DATA, "healthy") : select(legacy, "legacy-hydration");
    }

    const commitInspection = inspectStorageCommit(split, {
      holdingsHash: persistedPartitionHashes.holdings,
      catalogHash: persistedPartitionHashes.catalog
    });
    if (emptyPartitions && commitInspection.reason === "missing") {
      const legacy = getLegacy();
      const legacyRevision = Math.max(0, toNumber(legacy?.meta?.revision, 0));
      if (isSupportedLegacySnapshot(legacy) && legacyRevision >= splitRevision) {
        return select(legacy, "legacy-hydration");
      }
      if (splitRevision > 0) {
        warnCommitProblem(commitInspection, splitRevision, legacyRevision, "unrecoverable-split");
        if (!isEmptySetting(legacy)) assertSupportedWorldData(legacy);
        throw new Error("FBL Skyhold | Данные разделённого хранилища повреждены и не имеют совместимого резерва.");
      }
    }
    const recovery = commitInspection.ok ? null : recoverStorageCommit(split, {
      inspection: commitInspection,
      holdingsHash: persistedPartitionHashes.holdings,
      catalogHash: persistedPartitionHashes.catalog
    });
    if (recovery?.ok && recovery.mode === "forward") {
      warnCommitProblem(commitInspection, splitRevision, null, recovery.mode);
      const meta = recovery.data.meta;
      const token = completeCommitToken(meta);
      return select(recovery.data, "recovered-forward", commitInspection.reason, token ? `${token}:${stableDataHash(meta)}` : "");
    }
    if (!commitInspection.ok) {
      const legacy = getLegacy();
      const legacyRevision = Math.max(0, toNumber(legacy?.meta?.revision, 0));
      if (recovery.ok) {
        if (legacyRevision === recovery.data?.meta?.revision
          && isSupportedLegacySnapshot(legacy)
          // A pristine snapshot also restores prior metadata when its payload
          // matches both rolled-back partitions; unrelated defaults cannot.
          && (legacyHasRuntimeData(legacy) || legacyMatchesPartitionHashes(legacy, persistedPartitionHashes)
            || (emptyPartitions && !isEmptySetting(legacy)))) {
          warnCommitProblem(commitInspection, splitRevision, legacyRevision, "legacy-rollback");
          return select(legacy, "legacy-rollback", commitInspection.reason);
        }
        warnCommitProblem(commitInspection, splitRevision, legacyRevision, recovery.mode);
        return select(recovery.data, "recovered-rollback", commitInspection.reason);
      }
      if (isSupportedLegacySnapshot(legacy)) {
        warnCommitProblem(commitInspection, splitRevision, legacyRevision, "legacy-fallback");
        return select(legacy, "legacy-fallback", commitInspection.reason);
      }
      warnCommitProblem(commitInspection, splitRevision, legacyRevision, "unrecoverable-split");
      if (!isEmptySetting(legacy)) assertSupportedWorldData(legacy);
      throw new Error("FBL Skyhold | Данные разделённого хранилища повреждены и не имеют совместимого резерва.");
    }

    // A standalone snapshot can still be selected when split settings are untouched.
    assertSupportedWorldData(split);
    const legacy = getLegacy();
    const legacyRevision = Math.max(0, toNumber(legacy?.meta?.revision, 0));
    const defaultSplitPayload = isDefaultSplitPayload({
      holdingsHash: persistedPartitionHashes.holdings,
      catalogHash: persistedPartitionHashes.catalog
    });
    const untouchedDefaultSplit = splitRevision === 0 && defaultSplitPayload;
    if (isSupportedLegacySnapshot(legacy)) {
      if (legacyRevision > splitRevision || (legacyRevision === splitRevision && defaultSplitPayload && legacyHasRuntimeData(legacy))) {
        return select(legacy, "legacy-hydration", commitInspection.reason);
      }
    } else if (commitInspection.reason !== "complete" || untouchedDefaultSplit) {
      if (!isEmptySetting(legacy)) assertSupportedWorldData(legacy);
    }
    return select(split, "healthy", commitInspection.reason);
  }

  function readPersistedState(providedMeta, verifying = false) {
    const selected = selectPersistedState(providedMeta ?? readSetting(SETTING_META), verifying);
    assertSupportedWorldData(selected.data);
    return selected;
  }

  function resolveData({ cloneResult = true, verifying = false } = {}) {
    const rawMeta = readSetting(SETTING_META);
    if (!isEmptySetting(rawMeta)) assertSupportedWorldDataVersion(rawMeta);
    if (!verifying && activeCommitWriteId && rawMeta?.storageCommit?.writeId === activeCommitWriteId
      && rawMeta?.storageCommit?.writeComplete !== true && cachedData) {
      metrics.cacheHits += 1;
      return cloneResult ? clone(cachedData) : cachedData;
    }
    const rawRevision = Math.max(0, toNumber(rawMeta?.revision, 0));
    const rawCommitToken = completeCommitToken(rawMeta);
    const cacheMatch = cachedData && cachedStatus?.mode === "healthy" && cachedRevision === rawRevision
      && rawCommitToken && cachedCommitToken === rawCommitToken;
    if (!verifying && cacheMatch) {
      metrics.cacheHits += 1;
      return cloneResult ? clone(cachedData) : cachedData;
    }
    if (verifying && cacheMatch && rawMeta?.storageCommit?.writeComplete === true) {
      const rawHoldings = readSetting(SETTING_HOLDINGS);
      const rawCatalog = readSetting(SETTING_CATALOG);
      metrics.verificationHashes += 2;
      if (stableDataHash(rawHoldings ?? []) === rawMeta.storageCommit.holdingsHash
        && stableDataHash(rawCatalog ?? []) === rawMeta.storageCommit.catalogHash) {
        metrics.cacheHits += 1;
        return cloneResult ? clone(cachedData) : cachedData;
      }
    }

    const { data: stored, forwardToken, status } = readPersistedState(rawMeta, verifying);
    if (!status.unverified) notifiedFallback = "";
    else if (globalThis.game?.user?.isGM && globalThis.ui?.notifications?.warn) {
      const warning = storageWarning(status);
      if (warning !== notifiedFallback) {
        notifiedFallback = warning;
        globalThis.ui.notifications.warn(warning, { permanent: true });
      }
    }
    // A pending marker alone cannot identify the snapshot. Reuse a recovered view
    // only after both physical partitions have matched its target hashes again.
    if ((cacheMatch && status.mode === "healthy") || (cachedData && forwardToken && cachedForwardToken === forwardToken)) {
      cachedStatus = status;
      metrics.cacheHits += 1;
      return cloneResult ? clone(cachedData) : cachedData;
    }
    metrics.cacheMisses += 1;
    metrics.normalizations += 1;
    const normalized = measureSkyholdPerformance("SkyholdData.normalize", () => normalizeSkyholdData(stored));
    cachedRevision = Math.max(0, toNumber(normalized?.meta?.revision, 0));
    cachedCommitToken = completeCommitToken(normalized?.meta);
    cachedForwardToken = forwardToken;
    // Cache the fresh private root directly and clone only the
    // value crossing the storage boundary instead of cloning the same large
    // settlement twice on every cache miss.
    cachedData = freezeDataView(normalized);
    cachedStatus = status;
    cachedPartitionHashes = {
      holdings: hashPartition("holdings", normalized.holdings),
      catalog: hashPartition("catalog", normalized.catalog)
    };
    return cloneResult ? clone(cachedData) : cachedData;
  }

  function inspectStorageStatus() {
    resolveData({ cloneResult: false, verifying: true });
    return cachedStatus;
  }

  function getStorageStatus({ verify = false } = {}) {
    if (verify || !cachedStatus) return inspectStorageStatus();
    try {
      const rawMeta = readSetting(SETTING_META);
      const rawRevision = Math.max(0, toNumber(rawMeta?.revision, 0));
      const rawCommitToken = completeCommitToken(rawMeta);
      if (cachedStatus.mode === "healthy" && cachedRevision === rawRevision
        && rawCommitToken && cachedCommitToken === rawCommitToken) {
        return cachedStatus;
      }
      return inspectStorageStatus();
    } catch (_error) {
      return cachedStatus;
    }
  }

  function assertStorageWritable({ allowUnverifiedRecovery = false, isGM = globalThis.game?.user?.isGM === true } = {}) {
    const status = inspectStorageStatus();
    if (!status.writable && !(allowUnverifiedRecovery && isGM)) {
      throw Object.assign(new Error(isGM ? storageWarning(status) : blockedMessage), {
        code: COMMAND_ERROR.FORBIDDEN,
        retryable: false,
        playerMessage: blockedMessage,
        ...(isGM ? {} : { userMessage: blockedMessage })
      });
    }
    return status;
  }

  function getData() {
    return resolveData({ cloneResult: true });
  }

  // Read-only view for render and forecast code. Callers must clone any branch
  // before mutating it; writes still go through persistData/transactions.
  function getDataView() {
    return resolveData({ cloneResult: false });
  }

  /**
   * Commit data through rollback snapshot, start marker, dirty partitions and completion marker.
   * No-op writes return the prior root; failures retain recoverable settings and do not advance cache.
   * @param {object} data Proposed root; normalized commits preserve partitions outside the scope.
   * @param {object} [options={}] Normalization, scope, status envelope and forced rollback snapshot.
   * @returns {Promise<object>} Cloned saved data, or a changed/data/scope envelope when withStatus is set.
   */
  async function persistData(data, {
    normalized = false,
    scope = COMMIT_SCOPES.BOTH,
    withStatus = false,
    forceRollbackSnapshot = false,
    allowUnverifiedRecovery = false,
    isGM = globalThis.game?.user?.isGM === true
  } = {}) {
    const commitScope = normalizeCommitScope(scope);
    const status = assertStorageWritable({ allowUnverifiedRecovery, isGM });
    const previous = cachedData;
    const proposed = normalized
      ? {
          ...data,
          meta: clone(data?.meta ?? {}),
          holdings: commitScope === COMMIT_SCOPES.CATALOG ? previous.holdings : clone(data?.holdings ?? []),
          catalog: commitScope === COMMIT_SCOPES.HOLDINGS ? previous.catalog : clone(data?.catalog ?? {})
        }
      : data;
    assertSupportedWorldData(proposed);
    if (!normalized) metrics.normalizations += 1;
    const next = normalized ? proposed : measureSkyholdPerformance("SkyholdData.normalize", () => normalizeSkyholdData(proposed));
    // The shared view is frozen; the previous root is only
    // hashed or cloned for rollback below. Avoid a full eager clone here.
    if (!persistedPartitionHashes) {
      const storedHoldings = readSetting(SETTING_HOLDINGS) ?? DEFAULT_SKYHOLD_DATA.holdings;
      const storedCatalog = readSetting(SETTING_CATALOG) ?? DEFAULT_SKYHOLD_DATA.catalog;
      persistedPartitionHashes = {
        holdings: hashPartition("holdings", storedHoldings),
        catalog: hashPartition("catalog", storedCatalog)
      };
    }
    if (!persistedMetaHash) {
      persistedMetaHash = logicalMetadataHash(readSetting(SETTING_META) ?? DEFAULT_SKYHOLD_DATA.meta);
    }

    const previousRevision = Math.max(0, toNumber(previous?.meta?.revision, 0));
    const logicalPreviousHashes = cachedPartitionHashes ?? {
      holdings: hashPartition("holdings", previous?.holdings ?? []),
      catalog: hashPartition("catalog", previous?.catalog ?? {})
    };
    const nextHashes = {
      holdings: commitScope === COMMIT_SCOPES.CATALOG ? logicalPreviousHashes.holdings : hashPartition("holdings", next.holdings),
      catalog: commitScope === COMMIT_SCOPES.HOLDINGS ? logicalPreviousHashes.catalog : hashPartition("catalog", next.catalog)
    };
    const logicalPreviousMetaHash = logicalMetadataHash(previous.meta);
    const nextMetaHash = logicalMetadataHash(next.meta);
    const holdingsDirty = nextHashes.holdings !== persistedPartitionHashes.holdings;
    const catalogDirty = nextHashes.catalog !== persistedPartitionHashes.catalog;
    const metaDirty = nextMetaHash !== logicalPreviousMetaHash || nextMetaHash !== persistedMetaHash;
    const splitMatchesLogicalPrevious = persistedPartitionHashes.holdings === logicalPreviousHashes.holdings
      && persistedPartitionHashes.catalog === logicalPreviousHashes.catalog
      && persistedMetaHash === logicalPreviousMetaHash;
    if (!status.unverified && !holdingsDirty && !catalogDirty && !metaDirty && splitMatchesLogicalPrevious) {
      metrics.noOpWrites += 1;
      const result = clone(previous);
      return withStatus ? { changed: false, data: result, scope: commitScope } : result;
    }
    const needsRollbackSnapshot = Boolean(forceRollbackSnapshot)
      || (holdingsDirty && catalogDirty)
      || (metaDirty && (holdingsDirty || catalogDirty))
      || !splitMatchesLogicalPrevious;

    // A one-partition write is recoverable from the previous/target hashes in meta.
    // Logical metadata needs its own previous snapshot when a partition also changes;
    // restoring only the previous revision would retain the uncommitted metadata.
    // When both partitions change (or legacy data has not hydrated split settings),
    // preserve the last coherent logical root before starting the commit.
    if (needsRollbackSnapshot) await writeSetting(SETTING_DATA, clone(previous));

    const writeId = makeId("commit");
    const startedAt = new Date().toISOString();
    const startedMeta = makeStorageCommitMeta(next.meta, {
      writeId,
      previousRevision,
      previousHoldingsHash: persistedPartitionHashes.holdings,
      previousCatalogHash: persistedPartitionHashes.catalog,
      holdings: next.holdings,
      catalog: next.catalog,
      holdingsHash: nextHashes.holdings,
      catalogHash: nextHashes.catalog,
      complete: false,
      now: startedAt
    });

    let forwardToken = "";
    activeCommitWriteId = writeId;
    try {
      await writeSetting(SETTING_META, clone(startedMeta));
      if (holdingsDirty) await writeSetting(SETTING_HOLDINGS, clone(next.holdings), nextHashes.holdings);
      if (catalogDirty) await writeSetting(SETTING_CATALOG, clone(next.catalog), nextHashes.catalog);

      next.meta = makeStorageCommitMeta(startedMeta, {
        writeId,
        previousRevision,
        previousHoldingsHash: persistedPartitionHashes.holdings,
        previousCatalogHash: persistedPartitionHashes.catalog,
        holdingsHash: nextHashes.holdings,
        catalogHash: nextHashes.catalog,
        complete: true
      });
      await writeSetting(SETTING_META, clone(next.meta));
    } catch (error) {
      activeCommitWriteId = "";
      // Report the same outcome that a reload will see. A failed final marker
      // must not trigger Actor compensation when both target partitions exist.
      let persisted;
      const uncertain = (partialCommit = false) => Object.assign(new Error("Не удалось подтвердить исход записи настроек.", { cause: error }),
        { code: COMMAND_ERROR.OUTCOME_UNKNOWN, ...(partialCommit ? { partialCommit } : {}) });
      try { persisted = readPersistedState(); }
      catch (_readError) {
        cachedStatus = null;
        throw uncertain();
      }
      const { data: durable } = persisted;
      if (durable.meta?.storageCommit?.writeId !== writeId
        || durable.meta.revision !== next.meta.revision
        || !completeCommitToken(durable.meta)
        || persistedPartitionHashes.holdings !== nextHashes.holdings
        || persistedPartitionHashes.catalog !== nextHashes.catalog) {
        cachedStatus = persisted.status;
        const observedRevision = toNumber(durable.meta?.revision, 0);
        // A partition write can reach Foundry without acknowledging the caller.
        // A fallback snapshot is not evidence that this attempt rolled back.
        if (observedRevision > previousRevision || persisted.unverified) {
          const holdingsApplied = persistedPartitionHashes.holdings === nextHashes.holdings;
          const catalogApplied = persistedPartitionHashes.catalog === nextHashes.catalog;
          throw uncertain(holdingsApplied !== catalogApplied && (holdingsDirty && holdingsApplied || catalogDirty && catalogApplied));
        }
        throw error;
      }
      next.meta = durable.meta;
      forwardToken = persisted.forwardToken ?? "";
    } finally {
      activeCommitWriteId = "";
    }

    persistedPartitionHashes = nextHashes;
    persistedMetaHash = nextMetaHash;
    cachedPartitionHashes = nextHashes;
    cachedRevision = Math.max(0, toNumber(next?.meta?.revision, 0));
    cachedCommitToken = completeCommitToken(next.meta);
    cachedForwardToken = forwardToken;
    cachedData = freezeDataView(next);
    cachedStatus = Object.freeze({ mode: forwardToken ? "recovered-forward" : "healthy", writable: true,
      unverified: false, reason: forwardToken ? "incomplete" : "complete", splitRevision: cachedRevision,
      legacyRevision: needsRollbackSnapshot ? previousRevision : status.legacyRevision, effectiveRevision: cachedRevision, writeId });
    notifiedFallback = "";
    const result = clone(next);
    return withStatus ? { changed: true, data: result, scope: commitScope } : result;
  }

  function getMetrics() {
    return clone(metrics);
  }

  function resetMetrics() {
    metrics.cacheHits = 0;
    metrics.cacheMisses = 0;
    metrics.normalizations = 0;
    metrics.settingReads = 0;
    metrics.settingWrites = 0;
    metrics.noOpWrites = 0;
    metrics.verificationHashes = 0;
    metrics.hashesByPartition = { holdings: 0, catalog: 0 };
    metrics.readsByKey = {};
    metrics.writesByKey = {};
  }

  return {
    getStorageStatus,
    inspectStorageStatus,
    assertStorageWritable,
    getData,
    getDataView,
    getMetrics,
    persistData,
    readSettings: (providedMeta) => readPersistedState(providedMeta).data,
    resetMetrics
  };
}
