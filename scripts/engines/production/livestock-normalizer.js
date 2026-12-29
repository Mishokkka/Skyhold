import { LIVESTOCK_SPECIES_IDS, livestockProfileForSpecies } from "../../data/livestock.js";
import { AGRICULTURE_SEASONS } from "../../data/agriculture.js";
import { normalizeStorageRoomId } from "../storage/capacity.js";
import { normalizeLivestockState } from "../economy/livestock.js";
import { choice, list, operationFields, text, whole } from "./operation-fields.js";

export function normalizeLivestockOperation(raw) {
  const op = operationFields(raw, "livestock");
  const speciesId = choice(raw.speciesId, LIVESTOCK_SPECIES_IDS, "speciesId");
  const defaults = livestockProfileForSpecies(speciesId);
  const suppliedProfile = op.profile && typeof op.profile === "object" ? op.profile : {};
  const profile = { ...structuredClone(defaults), ...suppliedProfile, speciesId };
  if (suppliedProfile.careWorkQdPerTenday === undefined && suppliedProfile.careWorkQdPerDay !== undefined) {
    profile.careWorkQdPerTenday = whole(suppliedProfile.careWorkQdPerDay, "careWorkQdPerDay", 1) * 10;
  }
  if (suppliedProfile.breedingSeasons === undefined) {
    profile.breedingSeasons = suppliedProfile.breedingSeasonId !== undefined
      ? (suppliedProfile.breedingSeasonId ? [suppliedProfile.breedingSeasonId] : [])
      : (defaults.breedingSeasons ? [...defaults.breedingSeasons] : (profile.breedingSeasonId ? [profile.breedingSeasonId] : []));
  }
  const positiveFields = new Set(["capacity", "headsPerFeedUnit", "feedUnitsPerHead", "offspringDenominator", "maturityQd",
    "careWorkQdPerDay", "careWorkQdPerTenday", "milkWorkQdPerHeadDay", "milkBatchWorkQdPerDay",
    "shearWorkQdPerHead", "shearBatchWorkQd", "slaughterWorkQdPerHead", "slaughterHeadsPerQd"]);
  for (const [field, value] of Object.entries(defaults)) {
    if (typeof value === "number") whole(profile[field], field, Number(positiveFields.has(field)));
    if (typeof value === "boolean") choice(profile[field], [true, false], field);
    if (field.endsWith("ResourceId")) text(profile[field], field);
  }
  profile.grazingSeasons = list(profile.grazingSeasons, "grazingSeasons").map((season) => choice(season, AGRICULTURE_SEASONS, "grazing season"));
  profile.breedingSeasons = [...new Set(list(profile.breedingSeasons, "breedingSeasons").map((season) => choice(season, AGRICULTURE_SEASONS, "breeding season")))];
  const herd = raw.herd ?? {};
  const adults = whole(herd.adults ?? 0, "adults");
  if (whole(herd.breedingMales ?? 0, "breedingMales") > adults) throw new TypeError("Invalid breedingMales");
  const young = list(herd.young ?? [], "young");
  for (const cohort of young) {
    whole(cohort.qty, "young qty", 1);
    whole(cohort.ageQd ?? 0, "young ageQd");
  }
  const capacity = whole(profile.capacity, "capacity", 1);
  if (capacity > 100_000 || adults > 100_000) throw new TypeError("Herd exceeds maximum head limit");
  if (adults + young.reduce((sum, cohort) => sum + cohort.qty, 0) > capacity) {
    throw new TypeError("Herd exceeds capacity");
  }
  const orders = Object.fromEntries(["slaughterQty", "slaughterBreedingMales", "shearQty"].map((field) => [field, whole(raw.orders?.[field] ?? 0, field)]));
  if (orders.slaughterBreedingMales > orders.slaughterQty) throw new TypeError("Invalid slaughterBreedingMales");
  if (raw.orders?.allowZeroYieldSlaughter === true && orders.slaughterQty > 0) orders.allowZeroYieldSlaughter = true;
  return { ...op, speciesId, profile, herd: normalizeLivestockState({ ...herd, capacity: profile.capacity }, profile),
    orders, scheduleMode: "daily-4qd", preferredRoomId: normalizeStorageRoomId(raw.preferredRoomId),
    feedingMode: choice(raw.feedingMode ?? "seasonal", ["seasonal", "stored"], "feedingMode"),
    feedPriority: choice(raw.feedPriority ?? "adults", ["adults", "young"], "feedPriority") };
}
