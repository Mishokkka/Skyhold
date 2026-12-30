export const AGRICULTURE_SCHEMA_VERSION = 1;
export const AGRICULTURE_PHASES = Object.freeze(["empty", "sowing", "growing", "ready", "harvesting"]);
export const AGRICULTURE_EXPIRY_RULES = Object.freeze(["never", "qd", "season-end"]);
export const AGRICULTURE_SEASONS = Object.freeze(["spring", "summer", "autumn", "winter"]);

function text(value = "", fallback = "") {
  const normalized = String(value ?? "").trim();
  return normalized || String(fallback ?? "").trim();
}

function whole(value, fallback = 0, maximum = Number.MAX_SAFE_INTEGER) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.min(maximum, Math.max(0, Math.floor(parsed))) : fallback;
}

export function normalizeAgricultureState(value = {}, { activeCropId = "" } = {}) {
  const source = value && typeof value === "object" ? value : {};
  const phase = AGRICULTURE_PHASES.includes(text(source.phase)) ? text(source.phase) : "empty";
  const cropId = phase === "empty" ? "" : text(source.cropId, activeCropId);
  const explicitHarvestTotalQty = whole(source.harvestTotalQty ?? source.yieldQty);
  const rawHarvestedQty = whole(source.harvestedQty);
  const rawReadyQty = whole(source.readyQty);
  const harvestTotalQty = explicitHarvestTotalQty || (rawHarvestedQty + rawReadyQty);
  const harvestedQty = Math.min(harvestTotalQty, rawHarvestedQty);
  const readyQty = phase === "ready" || phase === "harvesting" ? Math.max(0, harvestTotalQty - harvestedQty) : 0;
  return {
    version: AGRICULTURE_SCHEMA_VERSION,
    phase,
    cropId,
    sowingProgressQd: phase === "sowing" ? whole(source.sowingProgressQd) : 0,
    growingElapsedQd: phase === "growing" ? whole(source.growingElapsedQd) : 0,
    readyAgeQd: phase === "ready" || phase === "harvesting" ? whole(source.readyAgeQd) : 0,
    harvestProgressQd: phase === "ready" || phase === "harvesting" ? whole(source.harvestProgressQd) : 0,
    harvestWorkQdTotal: phase === "ready" || phase === "harvesting" ? Math.max(1, whole(source.harvestWorkQdTotal, 1)) : 0,
    harvestTotalQty: phase === "ready" || phase === "harvesting" ? harvestTotalQty : 0,
    harvestedQty: phase === "ready" || phase === "harvesting" ? harvestedQty : 0,
    readyQty,
    sowingSeasonKey: phase === "sowing" ? text(source.sowingSeasonKey) : "",
    readySeasonKey: phase === "ready" || phase === "harvesting" ? text(source.readySeasonKey) : "",
    lastSownSeasonKey: text(source.lastSownSeasonKey),
    harvestYear: text(source.harvestYear),
    harvestsThisYear: whole(source.harvestsThisYear),
    establishedCropId: text(source.establishedCropId),
    lastMissedSowingSeasonKey: text(source.lastMissedSowingSeasonKey),
    lastOperationId: text(source.lastOperationId)
  };
}
