import { AGRICULTURE_SEASONS, AGRICULTURE_PHASES, AGRICULTURE_EXPIRY_RULES } from "../../data/agriculture.js";
import { normalizeStorageRoomId } from "../storage/capacity.js";
import { buildingProductionStatus } from "./building-queries.js";
import { debitProductionInputs, productionOutputRoom, reserveProductionInputs } from "./craft.js";
import { choice, ingredient, list, operationFields, text, whole } from "./operation-fields.js";

export function productionSeasonAtQd(qd) {
  const season = Math.floor(Math.max(0, qd - 1) / 240);
  return { seasonId: AGRICULTURE_SEASONS[season % 4], seasonKey: String(season), yearKey: Math.floor(season / 4) };
}

export function startAgricultureSowing(holding, op, crop, { excludedLotIds, acceptPayment = () => true } = {}) {
  const payment = reserveProductionInputs(holding, { inputs: crop.seeds, fuel: [] }, excludedLotIds);
  if (!payment || !acceptPayment(payment)) return false;
  debitProductionInputs(payment.debits);
  Object.assign(op, { phase: "sowing", phaseProgressQd: 0, seedsPaid: true });
  return true;
}

export function normalizeAgricultureOperation(raw) {
  const op = operationFields(raw, "agriculture");
  const crops = list(raw.crops, "crops").map((crop) => ({
    ...crop, id: text(crop.id, "crop id"), resourceId: text(crop.resourceId, "crop output"),
    outputQty: whole(crop.outputQty, "outputQty", 1),
    seeds: list(crop.seeds ?? [], "seeds").map(ingredient),
    sowingSeasons: [...new Set(list(crop.sowingSeasons, "sowingSeasons")
      .map((season) => choice(season, AGRICULTURE_SEASONS, "sowing season")))],
    sowingWorkQd: whole(crop.sowingWorkQd, "sowingWorkQd"), growingQd: whole(crop.growingQd, "growingQd", 1),
    harvestWorkQd: whole(crop.harvestWorkQd, "harvestWorkQd", 1),
    expiryRule: choice(crop.expiryRule, AGRICULTURE_EXPIRY_RULES, "expiryRule"),
    readyExpiryQd: crop.expiryRule === "qd" ? whole(crop.readyExpiryQd, "readyExpiryQd", 1) : 0,
    annualHarvestLimit: whole(crop.annualHarvestLimit ?? 1, "annualHarvestLimit", 1)
  }));
  if (new Set(crops.map(({ id }) => id)).size !== crops.length || !crops.length) throw new TypeError("Invalid crop IDs");
  if (crops.some((crop) => !crop.sowingSeasons.length)) throw new TypeError("Empty sowing seasons");
  const cropId = choice(raw.cropId ?? crops[0].id, crops.map(({ id }) => id), "cropId");
  const activeCrop = crops.find((crop) => crop.id === cropId);
  const phase = choice(raw.phase ?? "empty", AGRICULTURE_PHASES, "phase");
  const phaseProgressQd = whole(raw.phaseProgressQd ?? 0, "phaseProgressQd");
  const maxProgress = phase === "sowing" ? activeCrop.sowingWorkQd
    : phase === "growing" ? activeCrop.growingQd
      : phase === "harvesting" ? activeCrop.harvestWorkQd : 0;
  if (phaseProgressQd > maxProgress) throw new TypeError("Invalid phaseProgressQd");
  const harvestTotalQty = whole(raw.harvestTotalQty ?? (phase === "ready" ? activeCrop.outputQty : 0), "harvestTotalQty");
  const harvestedQty = whole(raw.harvestedQty ?? 0, "harvestedQty");
  if (harvestedQty > harvestTotalQty) throw new TypeError("Invalid harvestedQty");
  if (phase === "harvesting" && harvestTotalQty > 0
    && harvestedQty !== Math.floor(harvestTotalQty * phaseProgressQd / activeCrop.harvestWorkQd)) {
    throw new TypeError("Invalid harvestedQty for phaseProgressQd");
  }
  return { ...op, crops, cropId, autoSow: choice(raw.autoSow ?? false, [true, false], "autoSow"),
    phase, phaseProgressQd,
    readyAgeQd: whole(raw.readyAgeQd ?? 0, "readyAgeQd"), harvestTotalQty, harvestedQty,
    harvestsThisYear: whole(raw.harvestsThisYear ?? 0, "harvestsThisYear"),
    seedsPaid: choice(raw.seedsPaid ?? false, [true, false], "seedsPaid"),
    preferredRoomId: normalizeStorageRoomId(raw.preferredRoomId) };
}

export function stepAgricultureOperation(holding, building, op, {
  workQd = 0, seasonId, seasonKey = seasonId, yearKey, excludedLotIds, funded = true
}, deps) {
  const crop = op.crops.find((row) => row.id === op.cropId);
  const working = funded && op.enabled && buildingProductionStatus(holding, building).operational;
  const result = { workQdUsed: 0, harvestedQty: 0, spoiledQty: 0 };
  const enter = (phase) => Object.assign(op, { phase, phaseProgressQd: 0 });
  const clearHarvest = () => Object.assign(op, { readyAgeQd: 0, harvestTotalQty: 0, harvestedQty: 0, readySeasonKey: null });
  if (yearKey != null && op.harvestYearKey !== yearKey) {
    op.harvestYearKey = yearKey;
    op.harvestsThisYear = 0;
  }
  if (op.phase === "growing") {
    if (++op.phaseProgressQd >= crop.growingQd) {
      enter("ready");
      op.readySeasonKey = seasonKey;
      op.harvestTotalQty = crop.outputQty;
    }
    return result;
  }
  if (["ready", "harvesting"].includes(op.phase)) {
    op.readySeasonKey ??= seasonKey;
    op.readyAgeQd++;
    if ((crop.expiryRule === "qd" && op.readyAgeQd >= crop.readyExpiryQd)
      || (crop.expiryRule === "season-end" && op.readySeasonKey !== seasonKey)) {
      result.spoiledQty = op.harvestTotalQty - op.harvestedQty;
      clearHarvest();
      enter(crop.perennial ? "growing" : "empty");
      return result;
    }
    if (!working || !workQd || op.harvestsThisYear >= crop.annualHarvestLimit) return result;
    if (op.phase === "ready") enter("harvesting");
    result.workQdUsed = Math.min(workQd, Math.max(0, crop.harvestWorkQd - op.phaseProgressQd));
    op.phaseProgressQd += result.workQdUsed;
    const grown = op.harvestTotalQty || (op.harvestTotalQty = crop.outputQty);
    result.harvestedQty = Math.max(0, Math.floor(grown * op.phaseProgressQd / crop.harvestWorkQd) - op.harvestedQty);
    if (result.harvestedQty) {
      const user = deps.user ?? { isGM: building.visibility === "gm" || op.visibility === "gm" };
      deps.storeOutput(holding, { resourceId: crop.resourceId, name: crop.name,
        roomId: productionOutputRoom(holding, op.preferredRoomId, { ...deps, user }) }, result.harvestedQty);
    }
    op.harvestedQty += result.harvestedQty;
    if (op.phaseProgressQd >= crop.harvestWorkQd) {
      op.harvestsThisYear++;
      clearHarvest();
      enter(crop.perennial ? "growing" : "empty");
    }
    return result;
  }
  if (!working) return result;
  if (!crop.sowingSeasons.includes(seasonId)) return { ...result, blockedReason: "season" };
  if (op.harvestsThisYear >= crop.annualHarvestLimit) return { ...result, blockedReason: "harvestLimit" };
  if (op.phase === "empty" || (op.phase === "sowing" && !op.seedsPaid && !op.phaseProgressQd)) {
    if (op.phase === "empty" && !op.autoSow) return result;
    if (!workQd && crop.sowingWorkQd) return result;
    if (!startAgricultureSowing(holding, op, crop, { excludedLotIds })) return { ...result, blockedReason: "seeds" };
  }
  result.workQdUsed = Math.min(workQd, Math.max(0, crop.sowingWorkQd - op.phaseProgressQd));
  op.phaseProgressQd += result.workQdUsed;
  if (op.phaseProgressQd >= crop.sowingWorkQd) {
    op.seedsPaid = false;
    enter("growing");
  }
  return result;
}
