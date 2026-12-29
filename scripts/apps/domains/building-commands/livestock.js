import { availableResourceBatchInventory, takeResourceBatchById } from "../../../core/resource-batches.js";
import { liveLivestockResourceId, resourceLabel, storageResourceId } from "../../../core/resources.js";
import { canReadStorageRow, productionOperationFunctionId } from "../../../data/access-guard.js";
import { livestockProfileForSpecies } from "../../../data/livestock.js";
import { appendStorageLogEntries } from "../../../data/storage-log.js";
import { livestockHeadcount } from "../../../engines/economy/livestock.js";
import { buildingProductionStatus } from "../../../engines/production/building-queries.js";
import { normalizeLivestockOperation } from "../../../engines/production/livestock.js";
import { list, whole } from "../../../engines/production/operation-fields.js";
import { storeProductionOutput } from "../../../engines/production/storage.js";
import { exactFields, reject, requireBuilding, requireTarget, unavailable } from "./contract.js";

function checkOpen(holding, building, op) {
  if (!op.enabled || !buildingProductionStatus(holding, building).operational) reject("Загон сейчас не работает.");
}

function receivingHerd(op, speciesId, count) {
  const current = livestockHeadcount(op.herd);
  if (op.speciesId !== speciesId) {
    if (current || !op.speciesOptions?.includes(speciesId)) reject("Вид не подходит для этого загона.");
    const nextProfile = livestockProfileForSpecies(speciesId);
    const label = !op.label || op.label === op.profile?.label ? nextProfile.label : op.label;
    op = normalizeLivestockOperation({ ...op, speciesId, label, profile: nextProfile, herd: {} });
  }
  if (current + count > op.profile.capacity) reject("В загоне недостаточно места.");
  return structuredClone(op);
}

function takeStock(holding, resourceId, qty, user) {
  const lots = holding.storage.resources
    .filter((row) => storageResourceId(row) === resourceId && (row.roomId ?? row.storageRoomId ?? "outdoors") === "outdoors"
      && canReadStorageRow(holding, row, user))
    .flatMap((row) => availableResourceBatchInventory(row, holding).map((lot) => ({ row, lot })))
    .sort((left, right) => right.lot.ageQd - left.lot.ageQd);
  if (lots.reduce((sum, { lot }) => sum + lot.qty, 0) < qty) reject("Не хватает незарезервированного скота под открытым небом.");
  for (const { row, lot } of lots) {
    const amount = Math.min(qty, lot.qty);
    if (takeResourceBatchById(row, lot.id, amount, { holding })?.qty !== amount) reject("Партия скота изменилась.");
    qty -= amount;
    if (!qty) break;
  }
}

function selectedYoung(young, args) {
  if (args.youngIndices !== undefined) {
    const indices = list(args.youngIndices, "youngIndices");
    if (args.youngCount !== undefined || new Set(indices).size !== indices.length
      || indices.some((index) => whole(index, "young index") >= young.length)) reject("Неверный выбор молодняка.");
    return young.map((row, index) => indices.includes(index) ? row.qty : 0);
  }
  let count = args.youngCount === undefined ? 0 : whole(args.youngCount, "youngCount");
  const amounts = young.map((row) => {
    const qty = Math.min(count, row.qty);
    count -= qty;
    return qty;
  });
  if (count) reject("Недостаточно молодняка.");
  return amounts;
}

function transfer({ holding, user, command }, op, adults, males, seasonKey) {
  const args = command.args;
  const building = holding.buildings.list.find((row) => row.id === args.targetBuildingId);
  requireBuilding(building);
  const destination = building.production.operations.find((row) => row.id === args.targetOperationId);
  if (destination?.kind !== "livestock") unavailable();
  const target = { sourceId: building.id, functionId: productionOperationFunctionId(destination) };
  requireTarget(holding, user, target.sourceId, target.functionId);
  if (destination === op) reject("Выберите другой загон.");
  checkOpen(holding, building, destination);
  const source = op.herd;
  const quantities = selectedYoung(source.young, args);
  const count = quantities.reduce((total, qty) => total + qty, adults);
  if (!count) reject("Выберите хотя бы одно животное.");
  const destBeforeHeadcount = livestockHeadcount(destination.herd);
  const destBeforeAdults = destination.herd.adults;
  const sourceBeforeHeadcount = livestockHeadcount(source);
  const next = receivingHerd(destination, op.speciesId, count);
  const herd = next.herd;
  herd.adults += adults;
  herd.breedingMales += males;
  for (const [index, qty] of quantities.entries()) {
    if (!qty) continue;
    const cohort = source.young[index];
    const moved = { ...cohort, qty };
    if (qty < cohort.qty) delete moved.id;
    herd.young.push(moved);
  }
  const wool = Math.min(adults, source.woolReady);
  herd.woolReady += wool;
  if (adults > 0) {
    const movedFemales = Math.max(0, adults - males);
    const sourceBirthDone = source.lastBirthSeasonKey === seasonKey;
    const sourceBirthExcluded = sourceBirthDone
      ? movedFemales
      : (source.birthProcessedSeasonKey === seasonKey ? Math.min(movedFemales, source.birthProcessedFemales ?? 0) : 0);
    if (destBeforeAdults === 0) {
      if (sourceBirthDone) herd.lastBirthSeasonKey = seasonKey;
      else if (sourceBirthExcluded > 0) {
        herd.birthProcessedSeasonKey = seasonKey;
        herd.birthProcessedFemales = sourceBirthExcluded;
      }
    } else if (herd.lastBirthSeasonKey !== seasonKey && sourceBirthExcluded > 0) {
      const prior = herd.birthProcessedSeasonKey === seasonKey ? (herd.birthProcessedFemales ?? 0) : 0;
      herd.birthProcessedSeasonKey = seasonKey;
      herd.birthProcessedFemales = prior + sourceBirthExcluded;
    }
    if (!sourceBirthDone && source.birthProcessedSeasonKey === seasonKey && sourceBirthExcluded > 0) {
      source.birthProcessedFemales = Math.max(0, (source.birthProcessedFemales ?? 0) - sourceBirthExcluded);
    }

    const sourceWoolDone = source.lastWoolSeasonKey === seasonKey;
    const sourceWoolExcluded = sourceWoolDone
      ? adults
      : (source.woolProcessedSeasonKey === seasonKey ? Math.min(adults, source.woolProcessedAdults ?? 0) : 0);
    if (destBeforeAdults === 0) {
      if (sourceWoolDone) herd.lastWoolSeasonKey = seasonKey;
      else if (sourceWoolExcluded > 0) {
        herd.woolProcessedSeasonKey = seasonKey;
        herd.woolProcessedAdults = sourceWoolExcluded;
      }
    } else if (herd.lastWoolSeasonKey !== seasonKey && sourceWoolExcluded > 0) {
      const prior = herd.woolProcessedSeasonKey === seasonKey ? (herd.woolProcessedAdults ?? 0) : 0;
      herd.woolProcessedSeasonKey = seasonKey;
      herd.woolProcessedAdults = prior + sourceWoolExcluded;
    }
    if (!sourceWoolDone && source.woolProcessedSeasonKey === seasonKey && sourceWoolExcluded > 0) {
      source.woolProcessedAdults = Math.max(0, (source.woolProcessedAdults ?? 0) - sourceWoolExcluded);
    }
  }
  const fullTransferToEmpty = destBeforeHeadcount === 0 && count === sourceBeforeHeadcount;
  if (destBeforeHeadcount === 0) {
    herd.feedCreditNumerator = fullTransferToEmpty ? (source.feedCreditNumerator ?? 0) : 0;
    herd.careCreditNumerator = fullTransferToEmpty ? (source.careCreditNumerator ?? 0) : 0;
    herd.productionRemainders = fullTransferToEmpty
      ? structuredClone(source.productionRemainders ?? { eggs: 0, milk: 0 })
      : { eggs: 0, milk: 0 };
  }
  const normalized = normalizeLivestockOperation(next);
  if (normalized.herd.young.length !== herd.young.length) reject("В загоне слишком много возрастных групп.");
  Object.assign(destination, normalized);
  source.woolReady -= wool;
  if (fullTransferToEmpty) {
    source.feedCreditNumerator = 0;
    source.careCreditNumerator = 0;
    source.productionRemainders = { eggs: 0, milk: 0 };
  }
  source.young = source.young.map((row, index) => ({ ...row, qty: row.qty - quantities[index] })).filter((row) => row.qty);
  return target;
}

export function livestockCommand(context, op, target, seasonKey) {
  const { command, holding, building, user } = context;
  const { args, action, operationId } = command;
  const moving = action === "transferLivestock";
  const settling = action === "settleLivestock";
  const extra = moving ? ["targetBuildingId", "targetOperationId", "youngIndices", "youngCount"] : settling ? ["speciesId"] : [];
  exactFields(args, ["operationId", "adults", "breedingMales", ...extra]);
  const adults = whole(args.adults, "adults", moving ? 0 : 1);
  const herd = op.herd;
  const minimum = settling ? 0 : Math.max(0, herd.breedingMales - (herd.adults - adults));
  const males = args.breedingMales === undefined ? minimum : whole(args.breedingMales, "breedingMales", minimum);
  if (males > adults || (!settling && (adults > herd.adults || males > herd.breedingMales))) reject("Неверный состав стада.");
  const targets = [target];
  const speciesId = args.speciesId === undefined ? op.speciesId : args.speciesId;
  const resourceId = liveLivestockResourceId(speciesId);
  if (!moving && !resourceId) reject("Этот вид не продаётся живым.");
  if (moving || settling) checkOpen(holding, building, op);
  if (settling) {
    const emptyBefore = livestockHeadcount(op.herd) === 0;
    const next = receivingHerd(op, speciesId, adults);
    if (emptyBefore) {
      next.herd.feedCreditNumerator = 0;
      next.herd.careCreditNumerator = 0;
      next.herd.productionRemainders = { eggs: 0, milk: 0 };
    }
    next.herd.adults += adults;
    next.herd.breedingMales += males;
    takeStock(holding, resourceId, adults, user);
    Object.assign(op, normalizeLivestockOperation(next));
  } else {
    if (moving) targets.push(transfer(context, op, adults, males, seasonKey));
    else storeProductionOutput(holding, { resourceId, roomId: "outdoors" }, adults);
    herd.adults -= adults;
    herd.breedingMales -= males;
    Object.assign(op, normalizeLivestockOperation(op));
  }
  if (!moving) appendStorageLogEntries(holding, [{ ...target, operationId, resourceId, name: resourceLabel(resourceId),
    visibility: building.visibility === "gm" || op.visibility === "gm" ? "gm" : "public", roomId: "outdoors",
    kind: "production", source: settling ? "Заселение скота" : "Выпуск скота", qty: settling ? -adults : adults }]);
  return { targets };
}
