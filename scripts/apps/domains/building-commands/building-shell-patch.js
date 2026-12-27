import { BUILDING_CONDITIONS, BUILDING_LIFECYCLES, normalizeBuildingOperationalState } from "../../../core/building-state.js";
import { normalizeBuildingWorkerProfile } from "../../../engines/workers/building-qualification.js";
import { choice, list, text, whole } from "../../../engines/production/operation-fields.js";
import { exactFields } from "./contract.js";
import { HIRING_AGENCY_PROFILES } from "../../../data/hiring-profiles.js";

const projectFields = ["lifecycle", "condition", "buildProgress", "buildTarget", "repair"];
const string = (value, field) => typeof value === "string" ? value : invalid(field);
const boolean = (value, field) => choice(value, [true, false], field);
const integer = (value, field) => Number.isSafeInteger(value) ? value : invalid(field);
const finite = (value, field) => Number.isFinite(value) ? value : invalid(field);
const nonnegative = (value, field) => finite(value, field) >= 0 ? value : invalid(field);
const positive = (value, field) => finite(value, field) > 0 ? value : invalid(field);
const capacityMultiplier = (value, field) => finite(value, field) > 0 && value <= 1 ? value : invalid(field);
const idList = (value, field) => [...new Set(list(value, field).map((id) => text(id, field)))];
const invalid = (field) => { throw new TypeError(`Invalid ${field}`); };

function record(value, field) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) invalid(field);
  return value;
}

export function validateLeisure(value) {
  return section(value, { functionId: "linkedFunction", kind: "string", capacity: "whole", qdPerCapacity: "positive",
    minWorkers: "whole", maxBonus: "nullableNonnegative" });
}

const fieldTypes = {
  leisure: validateLeisure,
  linkedFunction: (value) => choice(value, ["culture", "income", "production", "defense", "storage"], "functionId"),
  string, boolean, whole, text, nonnegative, positive, capacityMultiplier, idList, record, number: finite,
  optionalThresholdMode: (value) => choice(value, [null, "calendar", "fixed"], "thresholdMode"),
  thresholdMode: (value) => choice(value, ["calendar", "fixed"], "thresholdMode"),
  condition: (value) => choice(value, BUILDING_CONDITIONS, "condition"),
  nullableWhole: (value, field) => value === null ? null : whole(value, field),
  nullableNonnegative: (value, field) => value === null ? null : nonnegative(value, field)
};

function section(value, fields) {
  return Object.fromEntries(Object.entries(exactFields(value, Object.keys(fields)))
    .map(([key, entry]) => [key, fieldTypes[fields[key]](entry, key)]));
}

function rows(rules, required) {
  return (value, field) => list(value, field).map((row) => {
    const result = section(row, rules);
    if (required.some((key) => !Object.hasOwn(result, key))) invalid(field);
    return result;
  });
}

const fieldRules = {
  visibility: (value) => choice(value, ["public", "gm"], "visibility"),
  hiringProfile: (value) => choice(value, HIRING_AGENCY_PROFILES, "hiringProfile"),
  notes: string, description: string, icon: string, img: string, audioTrack: string, constructionCrewId: string,
  contents: rows({ id: "text", name: "text", qty: "whole", capacity: "nonnegative", notes: "string" }, ["name", "qty"]),
  overtimeAllowed: boolean, repeatSettlementEffects: boolean,
  lifecycle: (value) => choice(value, BUILDING_LIFECYCLES, "lifecycle"),
  condition: (value) => choice(value, BUILDING_CONDITIONS, "condition"),
  buildProgress: whole, buildTarget: (value, field) => whole(value, field, 1),
  buildDifficulty: integer,
  materialCosts: rows({ id: "text", resourceId: "text", resourceGroup: "string", name: "string", qty: "whole" }, ["qty"]),
  baseUpkeepMonthlyCopper: whole, operatingUpkeepMonthlyCopper: whole, wageDailyCopper: whole,
  requiredBuildingIds: idList, requiredAnyBuildingIds: idList, workerAdmissionOverrideIds: idList,
  prerequisiteModes: (value, field) => Object.fromEntries(Object.entries(record(value, field))
    .map(([id, mode]) => [text(id, field), choice(mode, ["construction", "service"], field)]))
};

export function buildingShellPatch(building, args, sections) {
  const patch = {};
  for (const [field, value] of Object.entries(args)) {
    if (Object.hasOwn(fieldRules, field)) patch[field] = fieldRules[field](value, field);
    else if (field === "special") {
      if (value === null) patch.special = null;
      else {
        const nextSpecial = { ...building[field], ...section(value, sections[field]) };
        const kind = String(nextSpecial.kind ?? "").trim();
        patch.special = kind ? { ...nextSpecial, kind } : null;
      }
    }
    else if (field === "service") {
      const { leisure } = section(value, sections.service);
      if (!leisure) invalid(field);
      const nextLeisure = { ...building.service?.leisure, ...leisure };
      if (nextLeisure.maxBonus === null) delete nextLeisure.maxBonus;
      patch.service = { ...building.service, leisure: nextLeisure };
    }
    else if (Object.hasOwn(sections, field)) patch[field] = { ...building[field], ...section(value, sections[field]) };
  }
  if (Object.hasOwn(args, "labor")) {
    if (!Object.hasOwn(args.labor, "capacityQd")) invalid("capacityQd");
    patch.labor = { version: 2, capacityQd: patch.labor.capacityQd };
  }
  if (Object.hasOwn(patch, "activation")) patch.minOperationalQd = patch.activation.minOperationalQd ?? building.minOperationalQd ?? 0;
  if (Object.hasOwn(args, "workerProfile")) {
    const value = args.workerProfile === null ? null : record(args.workerProfile, "workerProfile");
    patch.workerProfile = normalizeBuildingWorkerProfile(value, building);
  }
  if (projectFields.some((field) => Object.hasOwn(patch, field))) {
    const state = normalizeBuildingOperationalState({ ...building, ...patch });
    for (const field of [...projectFields, "constructionStatus", "repairOf", "repairProgress", "repairTarget"]) {
      if (state[field] !== undefined) patch[field] = state[field];
    }
  }
  return patch;
}
