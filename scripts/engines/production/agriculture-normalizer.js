import { progressUnits, WORK_UNITS_PER_QD } from "./effective-work.js";
import { AGRICULTURE_SEASONS, AGRICULTURE_PHASES, AGRICULTURE_EXPIRY_RULES } from "../../data/agriculture.js";
import { normalizeStorageRoomId } from "../storage/capacity.js";
import { choice, ingredient, list, operationFields, text, whole } from "./operation-fields.js";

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
  const laborPhase = phase === "sowing" || phase === "harvesting";
  const phaseWorkUnits = laborPhase ? progressUnits(raw.phaseWorkUnits, raw.phaseProgressQd ?? 0, "phaseWorkUnits") : 0;
  const phaseProgressQd = laborPhase ? phaseWorkUnits / WORK_UNITS_PER_QD : whole(raw.phaseProgressQd ?? 0, "phaseProgressQd");
  const maxProgress = phase === "sowing" ? activeCrop.sowingWorkQd
    : phase === "growing" ? activeCrop.growingQd
      : phase === "harvesting" ? activeCrop.harvestWorkQd : 0;
  if (laborPhase ? phaseWorkUnits > maxProgress * WORK_UNITS_PER_QD : phaseProgressQd > maxProgress) {
    throw new TypeError("Invalid phaseProgressQd");
  }
  const harvestTotalQty = whole(raw.harvestTotalQty ?? (phase === "ready" ? activeCrop.outputQty : 0), "harvestTotalQty");
  const harvestedQty = whole(raw.harvestedQty ?? 0, "harvestedQty");
  if (harvestedQty > harvestTotalQty) throw new TypeError("Invalid harvestedQty");
  if (phase === "harvesting" && harvestTotalQty > 0
    && harvestedQty !== Math.floor(harvestTotalQty * phaseWorkUnits / (activeCrop.harvestWorkQd * WORK_UNITS_PER_QD))) {
    throw new TypeError("Invalid harvestedQty for phaseProgressQd");
  }
  return { ...op, crops, cropId, autoSow: choice(raw.autoSow ?? false, [true, false], "autoSow"),
    useWorkerQualification: choice(raw.useWorkerQualification ?? true, [true, false], "useWorkerQualification"),
    phase, phaseWorkUnits, phaseProgressQd,
    readyAgeQd: whole(raw.readyAgeQd ?? 0, "readyAgeQd"), harvestTotalQty, harvestedQty,
    harvestsThisYear: whole(raw.harvestsThisYear ?? 0, "harvestsThisYear"),
    seedsPaid: choice(raw.seedsPaid ?? false, [true, false], "seedsPaid"),
    preferredRoomId: normalizeStorageRoomId(raw.preferredRoomId) };
}
