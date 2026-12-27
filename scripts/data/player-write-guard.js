import { AGE_THRESHOLDS, ageGroupFromAge } from "../generators/resident-rules.js";
import { clone, isPlainObject, toNumber } from "./utils.js";
import { isKnownHoldingOperationType } from "./operations.js";
import { storageResourceId } from "../core/resources.js";
import { constructionLeaderQualification } from "../engines/workers/construction-leadership.js";
import { holdingWorkerAdmissionIssues } from "../engines/workers/building-qualification.js";
import {
  MAX_RESOURCE_BATCHES,
  protectedResourceBatchIds,
  reservedResourceBatchQuantities,
  resourceBatchTotal,
  syncResourceRowBatches
} from "../core/resource-batches.js";
import { residentActiveQd } from "./labor-primitives.js";
import { validateHoldingWorkAllocations } from "./work-allocations.js";
import { protectedSpecialRecordFields, specialMoraleModifier } from "../core/special-effects.js";
import { isResidentAway, isResidentRestingOnShip } from "./resident-presence.js";
import { isSheriffAppointment } from "./control-appointments.js";
import { lockedAllocationChangeError, workforceIssueMessage } from "./workforce-plan.js";
import { newLaborIssues, reservedOccupation } from "./labor-model.js";
import { hiddenBuildingIds, residentHasHiddenWork } from "./access-guard.js";

const MAX_PLAYER_CHANGE_PATHS = 250;
const MAX_STORAGE_LOG_ROWS = 250;
const MAX_HOLDING_OPERATION_ROWS = 250;

export function buildPlayerPatch(current, proposed) {
  const baseRevision = Math.max(0, toNumber(current?.meta?.revision, 0));
  const paths = diffPatchPaths(current, proposed).filter((path) => !isIgnorablePlayerDiff(path));
  return {
    baseRevision,
    action: inferPlayerPatchAction(paths),
    changes: paths.map((path) => {
      const value = getByPath(proposed, path);
      const oldValue = getByPath(current, path);
      const base = oldValue === undefined ? { oldMissing: true } : { oldValue: clone(oldValue) };
      const rowIds = indexedRowIds(current, path);
      return value === undefined
        ? { path, delete: true, rowIds, ...base }
        : { path, value: clone(value), rowIds, ...base };
    })
  };
}

export function validatePlayerPatch(current, patch, _userId = null) {
  if (!current || !patch || typeof patch !== "object") return { ok: false, error: "Некорректный patch-запрос игрока." };

  const currentRevision = Math.max(0, toNumber(current?.meta?.revision, 0));
  const baseRevision = Math.max(0, toNumber(patch?.baseRevision, 0));
  if (!Number.isSafeInteger(patch?.baseRevision) || patch.baseRevision < 0 || baseRevision > currentRevision) {
    return { ok: false, error: "Некорректная будущая ревизия patch-запроса игрока." };
  }
  const changes = Array.isArray(patch.changes) ? patch.changes : [];
  if (!changes.length) return { ok: true, changes: [] };
  if (changes.length > MAX_PLAYER_CHANGE_PATHS) return { ok: false, error: "Слишком много изменений за один запрос игрока." };

  const badChange = changes.find((change) => !change || typeof change !== "object" || !change.path || typeof change.path !== "string");
  if (badChange) return { ok: false, error: "Некорректный путь изменения в patch-запросе игрока." };

  const paths = changes.map((change) => change.path).filter((path) => !isIgnorablePlayerDiff(path));
  const unsafePath = paths.find((path) => hasUnsafePathSegment(path));
  if (unsafePath) return { ok: false, error: `Некорректный служебный сегмент пути: ${unsafePath}` };

  if (currentRevision > baseRevision) {
    const baseCheck = validatePatchBaseValues(current, changes);
    if (!baseCheck.ok) return baseCheck;
  }

  const changedHoldings = new Set(paths.map((path) => String(path).match(/^holdings\.(\d+)(?:\.|$)/)?.[1]).filter((value) => value !== undefined));
  if (changedHoldings.size !== 1) return { ok: false, error: "Игрок может менять только одно владение за один запрос." };

  const holdingIndex = Number(Array.from(changedHoldings)[0]);
  const holding = current?.holdings?.[holdingIndex];
  if (!holding || holding.visibility === "gm") return { ok: false, error: "Игрок не имеет доступа к этому владению." };

  const inferredAction = inferPlayerPatchAction(paths);
  const declaredAction = patch.action ? normalizePatchAction(patch.action) : "";
  if (patch.action && declaredAction !== inferredAction) {
    return { ok: false, error: "Заявленный тип действия не соответствует переданным изменениям." };
  }
  const action = declaredAction || inferredAction;
  if (!action) return { ok: false, error: "Не удалось определить действие игрока." };

  const wrongActionPaths = paths.filter((path) => patchActionForPath(path) !== action && !isPlayerActionSideEffect(action, path));
  if (wrongActionPaths.length) {
    const sample = wrongActionPaths.slice(0, 5).join(", ");
    return { ok: false, error: `Изменения смешивают разные действия: ${sample}` };
  }

  if (!isPlayerActionAllowed(action, holding)) return { ok: false, error: `Действие игрока запрещено настройками владения: ${action}.` };

  const denied = paths.filter((path) => !isPlayerWritablePath(path, current, current));
  if (denied.length) {
    const sample = denied.slice(0, 5).join(", ");
    return { ok: false, error: `Игрок не имеет права менять эти данные: ${sample}` };
  }

  const tooLarge = changes.find((change) => change?.value !== undefined && JSON.stringify(change.value).length > 250_000);
  if (tooLarge) return { ok: false, error: `Слишком крупное изменение: ${tooLarge.path}` };

  const proposed = applyPlayerPatch(current, patch);
  const semantic = validatePlayerPatchSemantics(current, proposed, action, holdingIndex, paths);
  if (!semantic.ok) return semantic;

  return { ok: true, action, changes: paths };
}

function validatePatchBaseValues(current, changes = []) {
  for (const change of changes) {
    if (!change?.path || isIgnorablePlayerDiff(change.path) || hasUnsafePathSegment(change.path)) continue;
    const hasOldValue = Object.prototype.hasOwnProperty.call(change, "oldValue");
    const expectsMissing = change.oldMissing === true;
    if (!hasOldValue && !expectsMissing) {
      return { ok: false, error: "Данные владения устарели. Открой окно заново и повтори действие." };
    }

    const rowIds = indexedRowIds(current, change.path);
    if (rowIds.length && !sameJson(rowIds, change.rowIds)) {
      return { ok: false, error: "Редактируемая запись переместилась или была удалена. Обновите окно и повторите действие." };
    }
    const currentValue = getByPath(current, change.path);
    const matches = expectsMissing
      ? currentValue === undefined
      : sameJson(currentValue, change.oldValue);
    if (!matches) {
      return { ok: false, error: `Данные по пути ${change.path} уже изменились. Открой окно заново и повтори действие.` };
    }
  }
  return { ok: true };
}

export function applyPlayerPatch(current, patch) {
  const next = clone(current);
  const changes = Array.isArray(patch?.changes) ? patch.changes : [];
  for (const change of changes) {
    if (!change?.path || isIgnorablePlayerDiff(change.path)) continue;
    if (hasUnsafePathSegment(change.path)) continue;
    if (change.delete === true) deleteByPath(next, change.path);
    else setByPath(next, change.path, clone(change.value));
  }
  return next;
}

export function isPlayerWritablePath(path, current, proposed) {
  const match = String(path ?? "").match(/^holdings\.(\d+)\.(.+)$/);
  if (!match) return false;

  const index = Number(match[1]);
  const rest = match[2];
  const holding = current?.holdings?.[index];
  const nextHolding = proposed?.holdings?.[index] ?? holding;
  if (!holding || !nextHolding) return false;
  if (String(holding.id ?? "") !== String(nextHolding.id ?? "")) return false;
  if (holding.visibility === "gm") return false;

  const canEditOverview = holding?.gm?.playersCanEditOverview === true;
  const canEditBuildings = holding?.gm?.playersCanEditBuildings === true;
  const canUseStorage = holding?.gm?.playersCanUseStorage === true;
  const canEditResidents = holding?.gm?.playersCanEditResidents === true;
  const canEditDefense = holding?.gm?.playersCanEditDefense === true;
  const canEditBattle = holding?.gm?.playersCanEditBattle === true;
  const canEditSpecial = holding?.gm?.playersCanEditSpecial === true;

  if (canEditOverview && isPlayerOverviewPath(rest)) return true;
  if (canEditBuildings && isPlayerAssignmentPath(rest)) return true;
  if (canUseStorage && isPlayerStoragePath(rest)) return true;
  if (canEditResidents && isPlayerResidentPath(rest)) return true;
  if (canEditDefense && isPlayerDefensePath(rest)) return true;
  if (canEditBattle && isPlayerBattlePath(rest)) return true;
  if (canEditSpecial && isPlayerSpecialPath(rest)) return true;
  return false;
}

function inferPlayerPatchAction(paths = []) {
  const actions = new Set();
  for (const path of paths) {
    if (isIgnorablePlayerDiff(path)) continue;
    const action = patchActionForPath(path);
    if (action) actions.add(action);
  }
  if (!actions.size) return "noop";

  // Some UI operations have bookkeeping side effects in other domains. Keep those
  // grouped under the initiating action instead of accepting arbitrary mixed edits.
  if (actions.has("defense") && Array.from(actions).every((action) => ["defense", "buildings", "residents"].includes(action))) return "defense";
  if (actions.has("buildings") && Array.from(actions).every((action) => ["buildings", "residents"].includes(action))) return "buildings";

  return actions.size === 1 ? Array.from(actions)[0] : "mixed";
}

function normalizePatchAction(value = "") {
  const text = String(value ?? "");
  return ["noop", "overview", "buildings", "storage", "residents", "defense", "battle", "special", "mixed"].includes(text) ? text : "";
}

function patchActionForPath(path = "") {
  const rest = String(path ?? "").replace(/^holdings\.\d+\./, "");
  if (isPlayerOverviewPath(rest)) return "overview";
  if (/^gm\.massCombat(\.|$)/.test(rest)) return "battle";
  if (/^gm\.defense(\.|$)/.test(rest)) return "defense";
  if (/^storage\./.test(rest) && isPlayerStoragePath(rest)) return "storage";
  if (/^special\./.test(rest) && isPlayerSpecialPath(rest)) return "special";
  if (/^constructionCrews|^constructionCrewIds(\.\d+)?$/.test(rest) && isPlayerAssignmentPath(rest)) return "buildings";
  if (/^people\.list\.\d+\.(workAssignment|role|home)$/.test(rest)) return "buildings";
  if (/^people\.list\.\d+\.workAllocations(\.|$)/.test(rest)) return "buildings";
  if (/^people\./.test(rest) && isPlayerResidentPath(rest)) return "residents";
  return "";
}

function isPlayerActionSideEffect(action = "", path = "") {
  const rest = String(path ?? "").replace(/^holdings\.\d+\./, "");
  if (action === "defense") {
    return /^people\.list\.\d+\.(workAssignment|role|home)$/.test(rest)
      || /^people\.list\.\d+\.workAllocations(?:\.|$)/.test(rest)
      || /^constructionCrews(\.\d+)?\.(memberIds|leaderId)(\.\d+)?$/.test(rest)
      || /^constructionCrewIds(\.\d+)?$/.test(rest);
  }
  if (action === "buildings") {
    return /^people\.list\.\d+\.(workAssignment|role|home)$/.test(rest)
      || /^people\.list\.\d+\.workAllocations(\.|$)/.test(rest)
      || /^log(?:\.\d+)?(?:\.|$)/.test(rest);
  }
  return false;
}

function isPlayerActionAllowed(action = "", holding = {}) {
  if (action === "noop") return true;
  if (action === "overview") return holding?.gm?.playersCanEditOverview === true;
  if (action === "buildings") return holding?.gm?.playersCanEditBuildings === true;
  if (action === "storage") return holding?.gm?.playersCanUseStorage === true;
  if (action === "residents") return holding?.gm?.playersCanEditResidents === true;
  if (action === "defense") return holding?.gm?.playersCanEditDefense === true;
  if (action === "battle") return holding?.gm?.playersCanEditBattle === true;
  if (action === "special") return holding?.gm?.playersCanEditSpecial === true;
  return false;
}

function isPlayerOverviewPath(rest) {
  const text = String(rest ?? "");
  return /^(overview\.(description|publicNotes))$/.test(text);
}

function isPlayerResidentPath(rest) {
  const text = String(rest ?? "");
  if (text.startsWith("gm.")) return false;
  if (/^people\.list\.\d+\.workAllocations\.\d+\.(volunteer|volunteerReason)$/.test(text)) return false;
  if (text === "people.notes") return true;
  if (/^people\.list\.\d+\.(name|sex|culture|belief|race|raceId|subrace|ageGroup|appearance|notes)$/.test(text)) return true;
  return false;
}

function isPlayerDefensePath(rest) {
  const text = String(rest ?? "");
  if (/^gm\.defense\.(commanderId|notes)$/.test(text)) return true;
  if (/^gm\.defense\.squads(\.\d+)?(\.|$)/.test(text)) return true;
  if (/^people\.list\.\d+\.workAllocations(?:\.|$)/.test(text)) return true;
  if (/^people\.list\.\d+\.(workAssignment|role|home)$/.test(text)) return true;
  if (/^constructionCrews\.\d+\.(memberIds|leaderId)(?:\.\d+)?$/.test(text)) return true;
  if (/^constructionCrewIds(\.\d+)?$/.test(text)) return true;
  return false;
}

function isPlayerBattlePath(rest) {
  const text = String(rest ?? "");
  const allowed = [
    "gm.massCombat.defenseMode",
    "gm.massCombat.useDefenseSquads",
    "gm.massCombat.raiseMilitia",
    "gm.massCombat.useMedicalSupplies",
    "gm.massCombat.useMedicinesForHeavyCasualties",
    "gm.massCombat.defenderPosition",
    "gm.massCombat.defenderHero",
    "gm.massCombat.defenderMorale",
    "gm.massCombat.defenderSpecial",
    "gm.massCombat.defenderStrategy",
    "gm.massCombat.notes"
  ];
  if (allowed.includes(text)) return true;
  if (/^gm\.massCombat\.defender(Infantry|Shooters|Mobile|Heavy|Sappers|Siege|Skirmishers|Monsters|Sacred)$/.test(text)) return true;
  if (/^gm\.massCombat\.defender[A-Z][A-Za-z0-9_]*-[A-Za-z0-9_-]*$/.test(text)) return true;
  return false;
}

function isPlayerSpecialPath(rest) {
  const text = String(rest ?? "");
  if (text.startsWith("gm.")) return false;
  if (text === "special.notes") return true;
  if (/^special\.list(\.\d+)?(\.|$)/.test(text)) return true;
  return false;
}

function isIgnorablePlayerDiff(path) {
  return path === "meta.lastUpdated"
    || path === "meta.revision"
    || path === "meta.schemaVersion"
    || path === "meta.templateCatalogVersion"
    || path === "meta.storageCommit"
    || path.startsWith("meta.storageCommit.");
}

function isPlayerAssignmentPath(rest) {
  const text = String(rest ?? "");
  if (text.startsWith("gm.")) return false;
  if (/^people\.list\.\d+\.(workAssignment|role|home)$/.test(text)) return true;
  if (/^people\.list\.\d+\.workAllocations(\.|$)/.test(text)
    && !/^people\.list\.\d+\.workAllocations\.\d+\.(volunteer|volunteerReason)$/.test(text)) return true;
  if (/^constructionCrews\.\d+\.(name|memberIds|leaderId|distributed|distributedIds|distributedLeaderId)(?:\.\d+)?$/.test(text)) return true;
  if (/^constructionCrewIds(\.\d+)?$/.test(text)) return true;
  if (/^log(?:\.\d+)?(?:\.|$)/.test(text)) return true;
  return false;
}

function isPlayerStoragePath(rest) {
  const text = String(rest ?? "");
  if (text.startsWith("gm.")) return false;
  if (/^storage\.notes$/.test(text)) return true;
  return false;
}

function validatePlayerPatchSemantics(current, proposed, action, holdingIndex, paths = []) {
  const holding = current?.holdings?.[holdingIndex];
  const nextHolding = proposed?.holdings?.[holdingIndex];
  if (!holding || !nextHolding) return { ok: false, error: "Владение игрока не найдено после применения patch." };
  if (String(holding.id ?? "") !== String(nextHolding.id ?? "")) {
    return { ok: false, error: "Игрок не может менять идентификатор владения." };
  }

  const immutablePath = paths.find((path) => isPlayerImmutablePath(path));
  if (immutablePath) return { ok: false, error: `Игрок не может менять служебный идентификатор: ${immutablePath}` };

  const duplicateIdError = validateUniqueRowIds(holding, nextHolding);
  if (duplicateIdError) return { ok: false, error: duplicateIdError };
  const identityError = validateRowIdentityChanges(holding, nextHolding);
  if (identityError) return { ok: false, error: identityError };
  if (["buildings", "defense"].includes(action)) {
    const hidden = hiddenBuildingIds(holding, false);
    if (paths.some((path) => changesHiddenResidentAssignment(path, holding, nextHolding, hidden))) {
      return { ok: false, error: "Назначение недоступно. Обновите окно." };
    }
  }
  for (const person of nextHolding.people?.list ?? []) {
    const original = (holding.people?.list ?? []).find((row) => String(row.id) === String(person.id));
    for (const allocation of person.workAllocations ?? []) {
      if (allocation.volunteer !== true) continue;
      const prior = (original?.workAllocations ?? []).find((row) => String(row.id) === String(allocation.id));
      if (!prior?.volunteer || ["sourceId", "functionId", "volunteerReason"].some((key) => String(prior[key] ?? "") !== String(allocation[key] ?? ""))) {
        return { ok: false, error: "Договорённость о бесплатной работе назначает ведущий; переносить её на другую работу нельзя." };
      }
    }
  }
  const lockError = lockedAllocationChangeError(holding, nextHolding, holding.workforcePlan, { isGM: false });
  if (lockError) return { ok: false, error: lockError };
  const priorPeople = new Map((holding.people?.list ?? []).map((person) => [String(person.id ?? ""), person]));
  const replacedPersonId = (nextHolding.people?.list ?? []).filter((person) => {
    const prior = priorPeople.get(String(person.id ?? ""));
    const priorOccupation = prior && reservedOccupation(holding, prior);
    return priorOccupation && priorOccupation.kind !== "ship" && !reservedOccupation(nextHolding, person);
  }).map((person) => String(person.id ?? ""));
  const workAllocationCheck = validateHoldingWorkAllocations(nextHolding, { previousHolding: holding, replacedPersonId, allowBudgetRepair: action === "buildings" });
  if (!workAllocationCheck.ok) return { ok: false, error: workforceIssueMessage(nextHolding, workAllocationCheck.issues[0]) };
  const admissionIssues = newLaborIssues(holdingWorkerAdmissionIssues(holding), holdingWorkerAdmissionIssues(nextHolding));
  if (admissionIssues.length) return { ok: false, error: workforceIssueMessage(nextHolding, admissionIssues[0]) };

  if (action === "residents") {
    const residentCheck = validatePlayerResidentSemantics(nextHolding, paths);
    if (!residentCheck.ok) return residentCheck;
  }
  if (action === "storage") return validatePlayerStorageSemantics(holding, nextHolding, paths);
  if (action === "special") return validatePlayerSpecialSemantics(holding, nextHolding);
  if (action === "buildings" || action === "defense") {
    const buildingCheck = validatePlayerAssignmentSemantics(holding, nextHolding, paths);
    if (!buildingCheck.ok) return buildingCheck;
    if (action === "buildings" && paths.some((path) => /^holdings\.\d+\.log(?:\.|$)/.test(String(path ?? "")))) {
      return validateHoldingOperationLogAppendOnly(holding?.log, nextHolding?.log, { allowedTypes: new Set(["worker-assignment"]) });
    }
  }
  return { ok: true };
}

function changesHiddenResidentAssignment(path, holding, nextHolding, hidden) {
  const match = path.match(/^holdings\.\d+\.people\.list\.(\d+)\.(workAssignment|workAllocations|role|home)(?:\.|$)/);
  if (!match) return false;
  const before = holding.people?.list?.[Number(match[1])];
  const after = nextHolding.people?.list?.[Number(match[1])];
  if (match[2] !== "home") {
    return residentHasHiddenWork(holding, before, hidden) || residentHasHiddenWork(nextHolding, after, hidden);
  }
  return (holding.buildings?.list ?? []).some((building) => hidden.has(String(building.id))
    && [before?.home, after?.home].some((home) => home && (home === building.id || home === building.name)));
}

function validatePlayerResidentSemantics(nextHolding, paths = []) {
  const checkedIndices = new Set();
  for (const path of paths) {
    const match = String(path ?? "").match(/^holdings\.\d+\.people\.list\.(\d+)\.(raceId|ageGroup)$/);
    if (!match) continue;
    const index = Number(match[1]);
    if (checkedIndices.has(index)) continue;
    checkedIndices.add(index);
    const person = nextHolding?.people?.list?.[index];
    if (!person) return { ok: false, error: "Житель не найден после применения изменений." };
    const raceId = String(person.raceId ?? "").trim();
    if (raceId && !Object.hasOwn(AGE_THRESHOLDS, raceId)) {
      return { ok: false, error: `Некорректный идентификатор расы: ${raceId}` };
    }
    const expectedGroup = ageGroupFromAge(person.age, person.race, person.subrace, raceId);
    if (String(person.ageGroup ?? "") !== expectedGroup) {
      return { ok: false, error: "Возрастная категория не соответствует возрасту и расе жителя." };
    }
  }
  return { ok: true };
}

function validatePlayerSpecialSemantics(holding, nextHolding) {
  const before = new Map((holding.special?.list ?? []).map((row) => [String(row.id), row]));
  const after = new Map((nextHolding.special?.list ?? []).map((row) => [String(row.id), row]));
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const old = before.get(id), next = after.get(id);
    if (sameJson(old, next)) continue;
    if (old?.visibility === "gm" || next?.visibility === "gm"
      || !sameJson(protectedSpecialRecordFields(old), protectedSpecialRecordFields(next))
      || specialMoraleModifier(old) !== specialMoraleModifier(next)) {
      return { ok: false, error: "Игрок может редактировать текст публичных особых записей, но не эффекты и служебные поля." };
    }
    if (next && ["name", "type", "notes"].some((key) => next[key] != null
      && (typeof next[key] !== "string" || next[key].length > 20_000))) {
      return { ok: false, error: "Некорректный текст особой записи." };
    }
  }
  return { ok: true };
}

function validateHoldingOperationLogAppendOnly(beforeRaw = [], afterRaw = [], { allowedTypes = new Set() } = {}) {
  const before = Array.isArray(beforeRaw) ? beforeRaw : [];
  const after = Array.isArray(afterRaw) ? afterRaw : [];
  if (sameJson(before, after)) return { ok: true };
  // appendHoldingOperation retains the latest 250 entries. Allow exactly that
  // one-entry rotation, while still rejecting edits/deletions within the suffix.
  const dropped = Math.max(0, before.length + 1 - MAX_HOLDING_OPERATION_ROWS);
  const retained = before.slice(dropped);
  if (before.length > MAX_HOLDING_OPERATION_ROWS || after.length !== retained.length + 1) {
    return { ok: false, error: "Игрок может только добавить одну запись операции за команду." };
  }
  for (let index = 0; index < retained.length; index += 1) {
    if (!sameJson(retained[index], after[index])) return { ok: false, error: "Игрок не может переписывать журнал операций." };
  }
  const entry = after.at(-1);
  const type = String(entry?.type ?? "");
  const operationId = String(entry?.operationId ?? entry?.id ?? "");
  if (!entry || typeof entry !== "object" || !isKnownHoldingOperationType(type) || !allowedTypes.has(type)) {
    return { ok: false, error: "Недопустимый тип записи операции игрока." };
  }
  if (!operationId || operationId.length > 120 || String(entry.id ?? "") !== operationId) {
    return { ok: false, error: "Некорректный operationId записи операции." };
  }
  if (before.some((row) => String(row?.operationId ?? row?.id ?? "") === operationId)) {
    return { ok: false, error: "Идентификатор записи операции уже использован." };
  }
  if (String(entry.title ?? "").length > 300 || String(entry.summary ?? "").length > 2000) {
    return { ok: false, error: "Слишком длинное описание операции." };
  }
  if (toNumber(entry.assigned, -1) < 0 || toNumber(entry.cleared, -1) < 0) {
    return { ok: false, error: "Некорректные счётчики операции." };
  }
  if (!entry.payload || typeof entry.payload !== "object" || JSON.stringify(entry.payload).length > 20_000) {
    return { ok: false, error: "Некорректные данные операции." };
  }
  return { ok: true };
}

function isPlayerImmutablePath(path = "") {
  const rest = String(path ?? "").replace(/^holdings\.\d+\./, "");
  return /^(buildings\.list|people\.list|special\.list|storage\.resources|storage\.items)\.\d+\.(id|templateId)$/.test(rest);
}

function validateUniqueRowIds(holding, nextHolding) {
  const checks = [
    ["построек", holding.buildings?.list, nextHolding.buildings?.list],
    ["жителей", holding.people?.list, nextHolding.people?.list],
    ["особых записей", holding.special?.list, nextHolding.special?.list],
    ["ресурсов хранилища", holding.storage?.resources, nextHolding.storage?.resources],
    ["предметов хранилища", holding.storage?.items, nextHolding.storage?.items]
  ];
  for (const [label, beforeRows, afterRows] of checks) {
    if (!Array.isArray(afterRows)) continue;
    const byId = new Map();
    for (const row of afterRows) {
      const id = String(row?.id ?? "");
      if (!id) continue;
      if (!byId.has(id)) byId.set(id, []);
      byId.get(id).push(row);
    }
    for (const [id, rows] of byId) {
      if (rows.length < 2) continue;
      const previous = (beforeRows ?? []).filter((row) => String(row?.id ?? "") === id);
      if (!sameJson(previous, rows)) return `Повторяющийся ID в списке ${label}. Требуется проверка сохранения.`;
    }
  }
  return "";
}

function validateRowIdentityChanges(holding = {}, nextHolding = {}) {
  const checks = [
    ["построек", holding?.buildings?.list, nextHolding?.buildings?.list],
    ["жителей", holding?.people?.list, nextHolding?.people?.list],
    ["особых записей", holding?.special?.list, nextHolding?.special?.list],
    ["ресурсов хранилища", holding?.storage?.resources, nextHolding?.storage?.resources],
    ["предметов хранилища", holding?.storage?.items, nextHolding?.storage?.items]
  ];

  for (const [label, beforeRows, afterRows] of checks) {
    if (!Array.isArray(beforeRows) || !Array.isArray(afterRows)) continue;
    const beforeIds = new Set(beforeRows.map((row) => String(row?.id ?? "")).filter(Boolean));
    const afterIds = new Set(afterRows.map((row) => String(row?.id ?? "")).filter(Boolean));
    const removed = [...beforeIds].filter((id) => !afterIds.has(id));
    const added = [...afterIds].filter((id) => !beforeIds.has(id));
    if (removed.length && added.length) {
      return `Игрок не может одновременно удалять и добавлять строки списка ${label} одним patch-запросом.`;
    }
  }
  return "";
}

function storageResourceIdentityForGuard(row = {}) {
  const resourceId = storageResourceId(row);
  if (resourceId !== "custom") return `resource:${resourceId}`;
  return `custom:${String(row?.name ?? row?.label ?? "").trim().toLocaleLowerCase("ru")}`;
}

function validatePlayerResourceBatchContinuity(holding = {}, nextHolding = {}) {
  const beforeRows = Array.isArray(holding?.storage?.resources) ? holding.storage.resources : [];
  const afterRows = Array.isArray(nextHolding?.storage?.resources) ? nextHolding.storage.resources : [];
  const beforeRowsById = new Map(beforeRows.map((row) => [String(row?.id ?? ""), row]));
  const beforeAges = new Map();
  const beforeTotals = new Map();
  const afterTotals = new Map();
  const beforeByIdentity = new Map();
  const afterByIdentity = new Map();

  for (const rawRow of beforeRows) {
    const row = syncResourceRowBatches(clone(rawRow), { compact: false });
    const identity = storageResourceIdentityForGuard(row);
    beforeTotals.set(identity, (beforeTotals.get(identity) ?? 0) + resourceBatchTotal(row.batches));
    if (!beforeByIdentity.has(identity)) beforeByIdentity.set(identity, []);
    beforeByIdentity.get(identity).push(...row.batches);
    for (const batch of row.batches) {
      const key = `${identity}\u0000${batch.id}`;
      beforeAges.set(key, Math.max(beforeAges.get(key) ?? 0, batch.ageQd));
    }

    const reserved = reservedResourceBatchQuantities(holding, rawRow);
    if (reserved.size) {
      const afterRow = afterRows.find((candidate) => String(candidate?.id ?? "") === String(rawRow?.id ?? "")
        && storageResourceIdentityForGuard(candidate) === identity);
      for (const [batchId, reservedQty] of reserved) {
        const afterQty = (afterRow?.batches ?? [])
          .filter((batch) => String(batch?.id ?? "") === batchId)
          .reduce((sum, batch) => sum + Math.max(0, Math.floor(Number(batch?.qty) || 0)), 0);
        if (afterQty < reservedQty) {
          return { ok: false, error: `Партия '${batchId}' зарезервирована для исходящей поставки и не может быть списана игроком.` };
        }
      }
    }
  }

  const introducedByIdentity = new Map();
  for (const rawRow of afterRows) {
    const beforeRow = beforeRowsById.get(String(rawRow?.id ?? ""));
    if (!Array.isArray(rawRow?.batches) && Object.prototype.hasOwnProperty.call(beforeRow ?? {}, "batches")) {
      return { ok: false, error: `Ресурс '${rawRow?.name ?? rawRow?.resourceId ?? "?"}' должен сохранять партии.` };
    }
    const row = Array.isArray(rawRow?.batches) ? rawRow : syncResourceRowBatches(clone(rawRow), { compact: false });
    const identity = storageResourceIdentityForGuard(row);
    afterTotals.set(identity, (afterTotals.get(identity) ?? 0) + resourceBatchTotal(row.batches));
    if (!afterByIdentity.has(identity)) afterByIdentity.set(identity, []);
    afterByIdentity.get(identity).push(...row.batches);
    for (const batch of row.batches) {
      const key = `${identity}\u0000${batch.id}`;
      const previousAge = beforeAges.get(key);
      if (previousAge !== undefined && batch.ageQd < previousAge) {
        return { ok: false, error: `Игрок не может омолаживать партию '${batch.id}'.` };
      }
      if (previousAge === undefined) {
        if (batch.ageQd !== 0) return { ok: false, error: `Новая партия '${batch.id}' должна иметь возраст 0 QD.` };
        introducedByIdentity.set(identity, (introducedByIdentity.get(identity) ?? 0) + batch.qty);
      }
    }
  }

  const identities = new Set([...beforeTotals.keys(), ...afterTotals.keys()]);
  for (const identity of identities) {
    const beforeTotal = beforeTotals.get(identity) ?? 0;
    const afterTotal = afterTotals.get(identity) ?? 0;
    const added = Math.max(0, afterTotal - beforeTotal);
    if ((introducedByIdentity.get(identity) ?? 0) > added) {
      return { ok: false, error: "Новые id партий могут появляться только для фактически добавленного запаса." };
    }
    const removed = Math.max(0, beforeTotal - afterTotal);
    const beforeBatches = beforeByIdentity.get(identity) ?? [];
    const afterBatches = afterByIdentity.get(identity) ?? [];
    const thresholds = new Set(beforeBatches.map((batch) => batch.ageQd).filter((ageQd) => ageQd > 0));
    for (const threshold of thresholds) {
      const beforeOld = beforeBatches.filter((batch) => batch.ageQd >= threshold).reduce((sum, batch) => sum + batch.qty, 0);
      const afterOld = afterBatches.filter((batch) => batch.ageQd >= threshold).reduce((sum, batch) => sum + batch.qty, 0);
      if (afterOld < Math.max(0, beforeOld - removed)) {
        return { ok: false, error: "Игрок не может заменять старый запас новым или уменьшать возраст партий." };
      }
    }
  }
  return { ok: true };
}

function validatePlayerStorageSemantics(holding = {}, nextHolding = {}, paths = []) {
  const storage = nextHolding?.storage ?? {};
  const moneyCopper = toNumber(storage.moneyCopper, 0);
  if (moneyCopper < 0) return { ok: false, error: "Казна хранилища не может быть отрицательной." };

  const resources = Array.isArray(storage.resources) ? storage.resources : [];
  const items = Array.isArray(storage.items) ? storage.items : [];
  for (const row of resources) {
    const qty = Number(row?.qty ?? 0);
    if (!Number.isInteger(qty) || qty < 0) return { ok: false, error: `Ресурс '${row?.name ?? row?.resourceId ?? "?"}' должен иметь целое неотрицательное количество.` };
    if (Object.prototype.hasOwnProperty.call(row ?? {}, "batches")) {
      if (!Array.isArray(row.batches)) {
        return { ok: false, error: "Некорректный список складских партий." };
      }
      if (row.batches.length > MAX_RESOURCE_BATCHES) {
        const protectedIds = protectedResourceBatchIds(nextHolding, row);
        const protectedCount = row.batches.filter((batch) => protectedIds.has(String(batch?.id ?? ""))).length;
        if (row.batches.length > Math.max(MAX_RESOURCE_BATCHES, protectedCount + 1)) {
          return { ok: false, error: `У ресурса '${row?.name ?? row?.resourceId ?? "?"}' слишком много свободных партий.` };
        }
      }
      const ids = new Set();
      for (const batch of row.batches) {
        const id = String(batch?.id ?? "").trim();
        const batchQty = Number(batch?.qty);
        const ageQd = Number(batch?.ageQd);
        if (!id || ids.has(id) || !Number.isInteger(batchQty) || batchQty <= 0 || !Number.isInteger(ageQd) || ageQd < 0) {
          return { ok: false, error: `Партии ресурса '${row?.name ?? row?.resourceId ?? "?"}' имеют недопустимый id, возраст или количество.` };
        }
        ids.add(id);
      }
      if (resourceBatchTotal(row.batches) !== qty) {
        return { ok: false, error: `Количество ресурса '${row?.name ?? row?.resourceId ?? "?"}' не совпадает с суммой его партий.` };
      }
    }
  }
  for (const row of items) {
    const qty = toNumber(row?.qty ?? row?.quantity ?? row?.itemData?.system?.quantity ?? row?.system?.quantity ?? 1, 1);
    if (qty < 0) return { ok: false, error: `Предмет '${row?.name ?? "?"}' не может иметь отрицательное количество.` };
  }

  const batchContinuity = validatePlayerResourceBatchContinuity(holding, nextHolding);
  if (!batchContinuity.ok) return batchContinuity;

  if (paths.some((path) => /^holdings\.\d+\.storage\.log(\.|$)/.test(String(path ?? "")))) {
    const logCheck = validateStorageLogAppendOnly(holding?.storage?.log, storage.log);
    if (!logCheck.ok) return logCheck;
  }

  return { ok: true };
}

function storageLogAppendDelta(beforeRaw = [], afterRaw = []) {
  const before = Array.isArray(beforeRaw) ? beforeRaw : [];
  const after = Array.isArray(afterRaw) ? afterRaw : [];
  if (after.length > MAX_STORAGE_LOG_ROWS) return { ok: false, error: "Лог хранилища превышает допустимый размер." };

  for (let dropped = 0; dropped <= before.length; dropped += 1) {
    const retained = before.slice(dropped);
    if (retained.length > after.length || (before.length && !retained.length)) continue;
    if (retained.some((entry, index) => !sameJson(entry, after[index]))) continue;
    const appended = after.slice(retained.length);
    const expectedDropped = Math.max(0, before.length + appended.length - MAX_STORAGE_LOG_ROWS);
    if (dropped !== expectedDropped) continue;
    for (const entry of appended) {
      if (!entry || typeof entry !== "object") return { ok: false, error: "Некорректная новая запись лога хранилища." };
      if (!String(entry.kind ?? "").trim()) return { ok: false, error: "Запись лога хранилища должна иметь тип." };
      if (!Number.isFinite(Number(entry.qty))) return { ok: false, error: "Запись лога хранилища должна иметь числовое количество." };
    }
    return { ok: true, appended, dropped };
  }
  return { ok: false, error: "Игрок не может очищать, укорачивать или переписывать существующие записи лога хранилища." };
}

function validateStorageLogAppendOnly(beforeRaw = [], afterRaw = []) {
  const result = storageLogAppendDelta(beforeRaw, afterRaw);
  return result.ok ? { ok: true } : result;
}

function validatePlayerAssignmentSemantics(holding = {}, nextHolding = {}, paths = []) {
  const after = holding?.buildings?.list ?? [];
  const residents = Array.isArray(nextHolding?.people?.list) ? nextHolding.people.list : [];
  const residentsById = new Map(residents.map((row) => [String(row?.id ?? ""), row]).filter(([id]) => Boolean(id)));
  const priorAssignments = new Map((holding?.people?.list ?? []).map((row) => [String(row.id ?? ""), String(row.workAssignment ?? "")]));
  const residentIds = new Set(residentsById.keys());
  const explicitResidentIds = new Set(residents.filter((row) => residentActiveQd(row) > 0).map((row) => String(row.id)));
  const crewRows = Array.isArray(nextHolding?.constructionCrews) ? nextHolding.constructionCrews : [];
  const defense = nextHolding?.gm?.defense ?? {};
  const defenseChanged = !sameJson(holding?.gm?.defense, nextHolding?.gm?.defense);
  const defenseResidentIds = new Set();
  const defenseIds = [String(defense?.commanderId ?? "")].filter(Boolean);
  for (const squad of defense?.squads ?? []) {
    if (defenseChanged && (!Array.isArray(squad.memberIds) || squad.memberIds.length > 4)) {
      return { ok: false, error: "В отряде допускается не больше четырёх бойцов и одного старшего." };
    }
    const sergeantId = String(squad?.sergeantId ?? "");
    if (sergeantId) defenseIds.push(sergeantId);
    for (const memberId of Array.isArray(squad?.memberIds) ? squad.memberIds : []) {
      const id = String(memberId ?? "");
      if (id) defenseIds.push(id);
    }
  }
  for (const id of defenseIds) {
    const person = residentsById.get(id);
    if (defenseChanged && (defenseResidentIds.has(id) || !person || person.dead || Number(person.injuredDays ?? 0) > 0
      || isResidentAway(person) || isResidentRestingOnShip(person, nextHolding))) {
      return { ok: false, error: "Состав обороны содержит повторного, отсутствующего или недоступного жителя." };
    }
    defenseResidentIds.add(id);
  }
  const assignmentOwnerByResidentId = new Map(Array.from(defenseResidentIds, (id) => [id, "defense"]));
  const hidden = hiddenBuildingIds(holding, false);
  const touchedPersonIds = new Set(paths.map((path) => {
    const index = String(path ?? "").match(/^holdings\.\d+\.people\.list\.(\d+)\.(?:workAssignment|role)$/)?.[1];
    return index === undefined ? "" : String(residents[Number(index)]?.id ?? "");
  }).filter(Boolean));

  const canReceiveWork = (person = {}) => {
    if (!person || person.dead || Math.max(0, toNumber(person?.injuredDays, 0)) > 0) return false;
    const ageGroup = String(person?.ageGroup ?? "");
    const child = ageGroup === "Ре" || /реб|child/i.test(ageGroup);
    return !child || Math.max(0, toNumber(person?.age, 0)) >= 12;
  };

  const claimAssignment = (personId, owner, label, continuing) => {
    const person = residentsById.get(personId);
    // Injuries interrupt work in the simulation without releasing its slot.
    if (!continuing && !canReceiveWork(person)) return `Нельзя назначить на работу недоступного жителя: ${person?.name ?? personId}`;
    const existing = assignmentOwnerByResidentId.get(personId);
    if (existing && existing !== owner) {
      if (existing.startsWith("building:") && hidden.has(existing.slice("building:".length))) return "Назначение недоступно. Его может проверить ГМ.";
      return `Житель '${person?.name ?? personId}' одновременно назначен в несколько мест (${existing}, ${label}).`;
    }
    assignmentOwnerByResidentId.set(personId, owner);
    return "";
  };

  const beforeCrews = Array.isArray(holding?.constructionCrews) ? holding.constructionCrews : [];
  if (!sameJson(beforeCrews.map((row) => String(row?.id ?? "")), crewRows.map((row) => String(row?.id ?? "")))) {
    return { ok: false, error: "Игрок не может добавлять, удалять или переставлять стройбригады через общий patch." };
  }
  for (const [index, crew] of crewRows.entries()) {
    const crewId = String(crew?.id ?? "");
    const memberIds = Array.isArray(crew?.memberIds) ? crew.memberIds.map((value) => String(value ?? "")).filter(Boolean) : [];
    const distributedIds = Array.isArray(crew?.distributedIds) ? crew.distributedIds.map((value) => String(value ?? "")).filter(Boolean) : [];
    const leaderId = String(crew?.leaderId ?? "");
    const distributedLeaderId = String(crew?.distributedLeaderId ?? "");
    if (memberIds.length !== new Set(memberIds).size || memberIds.some((id) => !residentIds.has(id))) {
      return { ok: false, error: `Стройбригада '${crew?.name ?? crew?.id ?? "?"}' содержит некорректных участников.` };
    }
    if (distributedIds.length !== new Set(distributedIds).size || distributedIds.some((id) => !residentIds.has(id))) {
      return { ok: false, error: `Стройбригада '${crew?.name ?? crew?.id ?? "?"}' содержит некорректное распределение.` };
    }
    if (distributedLeaderId && !distributedIds.includes(distributedLeaderId)) {
      return { ok: false, error: `Распределённый бригадир должен входить в сохранённый состав стройбригады '${crew?.name ?? crew?.id ?? "?"}'.` };
    }
    if (leaderId && memberIds.includes(leaderId)) {
      return { ok: false, error: `Руководитель не может одновременно занимать рабочий слот стройбригады '${crew?.name ?? crew?.id ?? "?"}'.` };
    }
    const old = beforeCrews[index];
    const priorMembers = new Set((old?.memberIds ?? []).map(String));
    for (const memberId of memberIds) {
      if (explicitResidentIds.has(memberId)) return { ok: false, error: "Житель с явным планом QD не может одновременно входить в стройбригаду." };
      const owner = `crew:${crewId}`;
      const assignment = `construction:${crewId}`;
      const continuing = priorMembers.has(memberId) && priorAssignments.get(memberId) === assignment;
      const claimError = claimAssignment(memberId, owner, crew?.name ?? crewId, continuing);
      if (claimError) return { ok: false, error: claimError };
      if (String(residentsById.get(memberId)?.workAssignment ?? "") !== assignment) {
        return { ok: false, error: `Участник '${residentsById.get(memberId)?.name ?? memberId}' не подтверждает назначение в стройбригаду '${crew?.name ?? crewId}'.` };
      }
    }
    if (leaderId) {
      const leader = residentsById.get(leaderId);
      const assignment = `construction-leader:${crewId}`;
      const continuing = String(old?.leaderId ?? "") === leaderId && priorAssignments.get(leaderId) === assignment;
      if (!leader || explicitResidentIds.has(leaderId) || (!continuing && !constructionLeaderQualification(leader).eligible)) {
        return { ok: false, error: `У стройбригады '${crew?.name ?? crewId}' назначен неподходящий руководитель.` };
      }
      const owner = `crew-leader:${crewId}`;
      const claimError = claimAssignment(leaderId, owner, crew?.name ?? crewId, continuing);
      if (claimError) return { ok: false, error: claimError };
      if (String(leader?.workAssignment ?? "") !== assignment) {
        return { ok: false, error: `Руководитель '${leader?.name ?? leaderId}' не подтверждает отдельное назначение в стройбригаду '${crew?.name ?? crewId}'.` };
      }
    }
  }

  const buildingsById = new Map(after.map((row) => [String(row?.id ?? ""), row]));
  const crewsById = new Map(crewRows.map((row) => [String(row?.id ?? ""), row]));
  for (const personId of touchedPersonIds) {
    const person = residentsById.get(personId);
    if (!person) return { ok: false, error: "Изменённый житель не найден." };
    const assignment = String(person?.workAssignment ?? "");
    const role = String(person?.role ?? "");
    const owner = assignmentOwnerByResidentId.get(personId) ?? "";
    if (explicitResidentIds.has(personId)) {
      if (assignment) return { ok: false, error: "Житель с явным планом QD не должен иметь legacy-назначение." };
      continue;
    }
    if (!assignment) {
      if (owner && owner !== "defense") return { ok: false, error: "Освобождённый житель остался в рабочем слоте." };
      if (role && !["Свободен", "Без работы", "Ребенок"].includes(role)) {
        return { ok: false, error: "Свободному жителю передана несогласованная рабочая роль." };
      }
      continue;
    }
    const building = buildingsById.get(assignment);
    if (building) {
      if (owner !== `building:${assignment}`) return { ok: false, error: "Назначение жителя не совпадает с рабочим слотом постройки." };
      const expectedRole = String(building?.workerRole || building?.name || "Работает в здании");
      if (role !== expectedRole) return { ok: false, error: "Рабочая роль жителя не соответствует назначенной постройке." };
      continue;
    }
    if (assignment === "other" && isSheriffAppointment(person) && !owner && canReceiveWork(person)
      && !isResidentAway(person) && !isResidentRestingOnShip(person, nextHolding)) continue;
    if (assignment.startsWith("construction:")) {
      const crewId = assignment.slice("construction:".length);
      const crew = crewsById.get(crewId);
      if (!crew || owner !== `crew:${crewId}`) return { ok: false, error: "Назначение жителя не совпадает с составом стройбригады." };
      const expectedRole = String(crew?.name ?? "Стройбригада");
      if (role !== expectedRole) return { ok: false, error: "Рабочая роль жителя не соответствует стройбригаде." };
      continue;
    }
    if (assignment.startsWith("construction-leader:")) {
      const crewId = assignment.slice("construction-leader:".length);
      const crew = crewsById.get(crewId);
      if (!crew || owner !== `crew-leader:${crewId}` || String(crew?.leaderId ?? "") !== personId) {
        return { ok: false, error: "Назначение руководителя не совпадает с отдельной должностью стройбригады." };
      }
      const expectedRole = `Руководитель: ${String(crew?.name ?? "Стройбригада")}`;
      if (role !== expectedRole) return { ok: false, error: "Рабочая роль руководителя не соответствует стройбригаде." };
      continue;
    }
    if (assignment === "soldier" && defenseResidentIds.has(personId)) continue;
    if (assignment === "defenseCommander" && String(defense?.commanderId ?? "") === personId) continue;
    return { ok: false, error: `Недопустимое или несогласованное назначение жителя: ${assignment}` };
  }

  return { ok: true };
}

function sameJson(left, right) {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

function hasUnsafePathSegment(path = "") {
  return String(path ?? "").split(".").some((part) => ["__proto__", "prototype", "constructor"].includes(part));
}

function diffPatchPaths(left, right, base = "", output = []) {
  if (left === right) return output;

  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) {
      if (base) output.push(base);
      return output;
    }

    if (shouldPatchWholeArray(left, right)) {
      if (base) output.push(base);
      return output;
    }

    for (let index = 0; index < left.length; index += 1) {
      const path = base ? `${base}.${index}` : String(index);
      diffPatchPaths(left[index], right[index], path, output);
    }
    return output;
  }

  const leftObject = isPlainObject(left);
  const rightObject = isPlainObject(right);
  if (!leftObject || !rightObject) {
    if (base) output.push(base);
    return output;
  }

  const keys = new Set([...Object.keys(left ?? {}), ...Object.keys(right ?? {})]);
  for (const key of keys) {
    const path = base ? `${base}.${key}` : String(key);
    diffPatchPaths(left?.[key], right?.[key], path, output);
  }
  return output;
}

function shouldPatchWholeArray(left = [], right = []) {
  if (left.length !== right.length) return true;
  const leftHasIds = left.every((item) => isPlainObject(item) && "id" in item);
  const rightHasIds = right.every((item) => isPlainObject(item) && "id" in item);
  if (leftHasIds || rightHasIds) {
    if (!leftHasIds || !rightHasIds) return true;
    for (let index = 0; index < left.length; index += 1) {
      if (String(left[index]?.id ?? "") !== String(right[index]?.id ?? "")) return true;
    }
  }
  return false;
}

function getByPath(source, path) {
  const parts = String(path ?? "").split(".").filter(Boolean);
  let value = source;
  for (const part of parts) {
    if (value == null) return undefined;
    value = value[part];
  }
  return value;
}

function indexedRowIds(source, path) {
  const ids = [];
  let value = source;
  for (const part of path.split(".")) {
    const indexed = Array.isArray(value) && /^\d+$/.test(part);
    value = value?.[part];
    if (indexed) ids.push(String(value?.id ?? ""));
  }
  return ids;
}

function setByPath(target, path, value) {
  const parts = String(path ?? "").split(".").filter(Boolean);
  if (!parts.length) return target;
  let cursor = target;
  for (let index = 0; index < parts.length - 1; index += 1) {
    const key = parts[index];
    const nextKey = parts[index + 1];
    if (cursor[key] == null || typeof cursor[key] !== "object") cursor[key] = /^\d+$/.test(nextKey) ? [] : {};
    cursor = cursor[key];
  }
  cursor[parts.at(-1)] = value;
  return target;
}

function deleteByPath(target, path) {
  const parts = String(path ?? "").split(".").filter(Boolean);
  if (!parts.length) return false;
  let cursor = target;
  for (let index = 0; index < parts.length - 1; index += 1) {
    cursor = cursor?.[parts[index]];
    if (cursor == null) return false;
  }
  const key = parts.at(-1);
  if (Array.isArray(cursor) && /^\d+$/.test(key)) cursor.splice(Number(key), 1);
  else delete cursor[key];
  return true;
}
