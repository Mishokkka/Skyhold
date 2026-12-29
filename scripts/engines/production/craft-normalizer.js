import { materialGroup } from "../../core/material-groups.js";
import { normalizedOperationCopy } from "./operation-fields.js";
import { progressUnits, WORK_UNITS_PER_QD } from "./effective-work.js";
import { normalizeStorageRoomId } from "../storage/capacity.js";

const say = (field) => new TypeError(`Invalid craft ${field}.`);

function whole(value, field, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) throw say(field);
  return value;
}

function text(value, field) {
  if (typeof value !== "string" || !value.trim()) throw say(field);
  return value.trim();
}

function rows(value, field) {
  if (!Array.isArray(value)) throw say(field);
  return value;
}

function flag(value, field) {
  if (typeof value !== "boolean") throw say(field);
  return value;
}

const reservedKeys = new Set(["__proto__", "prototype", "constructor"]);

function bonusRemainder(value) {
  if (value == null) return;
  if (typeof value !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw say("productionBonusRemainder");
  const entries = [];
  for (const [rawKey, units] of Object.entries(value)) {
    let key = rawKey.trim();
    if (key.startsWith("custom:")) key = `custom:${key.slice(7).trim().toLowerCase()}`;
    if (!key || key === "custom:" || key === "custom" || reservedKeys.has(key)) continue;
    if (Number.isSafeInteger(units) && units > 0 && units < 10_000) entries.push([key, units]);
  }
  if (entries.length) return Object.fromEntries(entries);
}

function ingredient(row, field) {
  if (Array.isArray(row?.alternatives) && row.alternatives.length) throw say(`${field}.alternatives`);
  const resourceId = text(row?.resourceId, `${field}.resourceId`);
  if (resourceId.startsWith("group:") && !materialGroup(resourceId.slice(6))) throw say(`${field}.resourceGroup`);
  if (field === "output" && (reservedKeys.has(resourceId) || resourceId.startsWith("group:"))) throw say("output.resourceId");
  const qty = whole(row?.qty, `${field}.qty`, 1);
  const name = resourceId === "custom" ? text(row?.name, `${field}.name`)
    : (row.name ? text(row.name, `${field}.name`) : "");
  return { resourceId, qty, ...(name ? { name } : {}) };
}

function recipeSnapshot(recipe) {
  const outputs = rows(recipe?.outputs, "outputs").map((row) => Object.freeze(ingredient(row, "output")));
  if (!outputs.length) throw say("outputs");
  return Object.freeze({ outputs: Object.freeze(outputs), workQdTotal: whole(recipe.workQdTotal, "workQdTotal", 1),
    agingQd: whole(recipe.agingQd ?? 0, "agingQd"), shelfLifeQd: whole(recipe.shelfLifeQd ?? 0, "shelfLifeQd") || null });
}

const RECEIPT_STRING_META = Object.freeze(["img", "itemUuid", "itemId", "itemType", "cost", "notes", "foodType", "categoryTag", "visibility"]);
const RECEIPT_BOOL_META = Object.freeze(["forSale", "noAutoConsume", "foodEdible"]);

function receiptRowMeta(value) {
  if (value == null) return;
  if (typeof value !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw say("receipt meta");
  const meta = {};
  for (const key of RECEIPT_STRING_META) {
    if (value[key] === undefined || value[key] === null || value[key] === "") continue;
    if (typeof value[key] !== "string") throw say(`receipt meta.${key}`);
    meta[key] = value[key];
  }
  for (const key of RECEIPT_BOOL_META) {
    if (value[key] !== true) continue;
    meta[key] = true;
  }
  if (value.shelfLifeQd !== undefined && value.shelfLifeQd !== null && value.shelfLifeQd !== 0) {
    meta.shelfLifeQd = whole(value.shelfLifeQd, "receipt meta.shelfLifeQd", 1);
  }
  return Object.keys(meta).length ? Object.freeze(meta) : undefined;
}

function inputReceipt(receipt) {
  const lots = (field) => Object.freeze(rows(receipt?.[field], field).map((row) => {
    const ageDelayQd = whole(row?.ageDelayQd ?? 0, "ageDelayQd");
    const meta = receiptRowMeta(row?.meta);
    return Object.freeze({
      ...ingredient(row, field), lotId: text(row?.lotId, "lotId"), sourceRoomId: text(row?.sourceRoomId, "sourceRoomId"),
      originalAgeQd: whole(row?.originalAgeQd, "originalAgeQd"), ...(ageDelayQd ? { ageDelayQd } : {}),
      shelfLifeQd: whole(row?.shelfLifeQd ?? 0, "shelfLifeQd") || null,
      ...(meta ? { meta } : {})
    });
  }));
  return Object.freeze({ refundableInputs: lots("refundableInputs"), fuelConsumedOnStart: lots("fuelConsumedOnStart") });
}

function normalizeBatch(batch) {
  const snapshot = recipeSnapshot(batch?.recipeSnapshot);
  const startedAtQd = whole(batch?.startedAtQd, "startedAtQd");
  const workUnitsDone = progressUnits(batch?.workUnitsDone, batch?.workQdDone ?? 0, "workUnitsDone");
  const goalUnits = snapshot.workQdTotal * WORK_UNITS_PER_QD;
  const workQdDone = workUnitsDone / WORK_UNITS_PER_QD;
  const finishedAtQd = batch?.finishedAtQd == null ? null : whole(batch.finishedAtQd, "finishedAtQd", startedAtQd);
  if (workUnitsDone > goalUnits || (workUnitsDone === goalUnits) !== (finishedAtQd !== null)) throw say("batch progress");
  return { batchId: text(batch?.batchId, "batchId"), startedAtQd, recipeSnapshot: snapshot,
    inputReceipt: inputReceipt(batch?.inputReceipt), workUnitsDone, workQdDone, finishedAtQd };
}

export function normalizeCraftOperation(raw) {
  if (raw?.kind !== "craft") throw say("kind");
  const visibility = raw.visibility ?? "public";
  if (visibility !== "public" && visibility !== "gm") throw say("visibility");
  const rawFuelMode = raw.recipe.fuelMode;
  if (rawFuelMode !== undefined && rawFuelMode !== "and" && rawFuelMode !== "or") throw say("fuelMode");
  const fuelMode = rawFuelMode === "or" ? "or" : "and";
  const recipe = {
    ...recipeSnapshot(raw.recipe),
    inputs: rows(raw.recipe.inputs ?? [], "inputs").map((row) => ingredient(row, "input")),
    fuel: rows(raw.recipe.fuel ?? [], "fuel").map((row) => ingredient(row, "fuel")),
    ...(fuelMode === "or" ? { fuelMode } : {})
  };
  const activeBatches = rows(raw.activeBatches ?? [], "activeBatches").map(normalizeBatch);
  if (new Set(activeBatches.map((batch) => batch.batchId)).size !== activeBatches.length) throw say("duplicate batchId");
  const operation = { ...normalizedOperationCopy(raw, "craft"), id: text(raw.id, "id"), kind: "craft", enabled: flag(raw.enabled ?? true, "enabled"),
    useWorkerQualification: flag(raw.useWorkerQualification ?? true, "useWorkerQualification"),
    visibility, recipe, runLimit: raw.runLimit == null ? null : whole(raw.runLimit, "runLimit"),
    drainOnly: flag(raw.drainOnly ?? false, "drainOnly"), activeBatches, preferredRoomId: normalizeStorageRoomId(raw.preferredRoomId) };
  const remainder = bonusRemainder(raw.productionBonusRemainder);
  if (remainder) operation.productionBonusRemainder = remainder;
  else delete operation.productionBonusRemainder;
  return operation;
}

export { say as craftError, whole as craftWhole, text as craftText, recipeSnapshot, inputReceipt };
